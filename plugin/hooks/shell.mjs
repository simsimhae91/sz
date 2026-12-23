// What the guards share: whether a call is made inside a project of the owner's, reading the command of a shell
// call, and telling what a shell would run from the text it only carries.

import { statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** Whether this folder, or one above it, holds a .sz folder. */
export function inProject(from) {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    try {
      if (statSync(join(dir, '.sz')).isDirectory()) return true;
    } catch {
      // Not here: look one folder up.
    }
    if (dirname(dir) === dir) return false;
  }
}

/** A word written so that a shell reads it back as that one word: bare when it is plain, else in single quotes. */
const quoted = (word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);

/** A command given as a line, or as the words of a program and its arguments, as a line. */
function asLine(command) {
  if (typeof command === 'string') return command;
  if (Array.isArray(command) && command.every((word) => typeof word === 'string')) return command.map(quoted).join(' ');
  return null;
}

/**
 * The command of the shell call on stdin as a line, or null when there is none to judge. Claude Code and Codex
 * (0.177.4) give it as `tool_input.command`, a line; it is also read as a list of words, and from `cmd`. A call in no
 * shape read here goes through like any input this cannot read, but then no guard has looked at it: inside a
 * project of the owner's, the guard asked to `tell` says so.
 */
export async function readCommand({ tell = false } = {}) {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  let call;
  try {
    call = JSON.parse(input);
  } catch {
    return null;
  }
  if (typeof call !== 'object' || call === null) return null;
  const line = asLine(call.tool_input?.command) ?? asLine(call.tool_input?.cmd);
  if (line === null) {
    const cwd = call.cwd ?? process.cwd();
    if (tell && typeof cwd === 'string' && inProject(cwd)) {
      process.stdout.write(`${JSON.stringify({ systemMessage: 'sz guard: 셸 도구 입력 모양을 읽지 못해 안전 가드를 건너뛰었습니다.' })}\n`);
    }
    return null;
  }
  return line.trim() === '' ? null : line;
}

/** A shell fed a here-document: a shell by its name or by a path to it, as a word of its own. */
const SHELL = /(^|[\s;&|(])(\S*\/)?(ba|z|da|k)?sh(?=[\s;&|()<>'"]|$)/;
/** What ends a word that is not quoted, and what of that also ends a command. */
const BREAK = /[\s;&|()<>`]/;
const SEPARATOR = /[\n;&|()`]/;

/** Where a command word may begin. */
export const START = '(^|[\\s;&|(`])';

/**
 * What a shell would run, without the text it only carries: a here-document that is not fed to a shell (a commit
 * message, a file being written) and quoted words with no command inside them. A commit that says "not with
 * pkill" is not a pkill; a quoted option ('--linked') is still an option. A script handed to `sh -c` or `eval` is a
 * command line of its own and is read as one.
 */
export function runs(text, depth = 0) {
  const bare = text.replace(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, (whole, _quote, _tag, at) => {
    const before = text.slice(text.lastIndexOf('\n', at - 1) + 1, at);
    return new RegExp(`${SHELL.source}[^|;&]*$`).test(before) ? whole : whole.slice(0, whole.indexOf('\n'));
  });
  let kept = '';
  // The word being read, unquoted (null between words), and whether it is a script: it comes after `eval`, or after a
  // shell's `-c` with only the shell's other options and their values between them. A script word may be several
  // pieces with no space between them ('echo '\''hi'\''; pkill node') and is read whole when it ends. Four scripts
  // deep, the rest is kept with its quotes taken out.
  let word = null;
  let script = false;
  // The command so far: its last two words, whether every word since a shell's name is an option or its value, and
  // whether `eval` was one of its words.
  let last = null;
  let previous = null;
  let options = false;
  let evaluated = false;
  const end = () => {
    if (word === null) return;
    if (script) kept += ` ${depth < 4 ? runs(word, depth + 1) : word.replace(/['"\\]/g, ' ')} `;
    options = /(^|\/)(ba|z|da|k)?sh$/.test(word) || (options && (word.startsWith('-') || last?.startsWith('-') === true));
    evaluated ||= word === 'eval';
    [previous, last] = [last, word];
    word = null;
    script = false;
  };
  const handsOn = () => evaluated || (options && /^-\w*c$/.test((last === '--' ? previous : last) ?? ''));
  for (let i = 0; i < bare.length; i++) {
    const char = bare[i];
    if (char === '\\' && bare[i + 1] === '\n') {
      i += 1;
      continue;
    }
    if (BREAK.test(char)) {
      end();
      if (SEPARATOR.test(char)) [previous, last, options, evaluated] = [null, null, false, false];
      kept += char;
      continue;
    }
    if (word === null && char === '#') {
      // A comment: nothing in it is run, and a quote in it opens nothing.
      while (i + 1 < bare.length && bare[i + 1] !== '\n') i += 1;
      continue;
    }
    if (word === null) {
      word = '';
      script = handsOn();
    }
    if (char === '\\' && i + 1 < bare.length) {
      word += bare[++i];
      if (!script) kept += bare[i];
      continue;
    }
    if (char !== "'" && char !== '"') {
      // $'…' and $"…" are quoted pieces.
      if (char === '$' && (bare[i + 1] === "'" || bare[i + 1] === '"')) continue;
      word += char;
      if (!script) kept += char;
      continue;
    }
    let close = i + 1;
    while (close < bare.length && bare[close] !== char) close += char === '"' && bare[close] === '\\' ? 2 : 1;
    const inside = bare.slice(i + 1, close);
    word += char === '"' ? inside.replace(/\\(["\\$`])/g, '$1') : inside;
    // Kept when a shell will run it or it is an option: a string with a command in it, or one word that starts with
    // a dash. A script is read when its word ends.
    if (!script && ((char === '"' && /\$\(|`/.test(inside)) || /^-\S*$/.test(inside))) kept += ` ${inside} `;
    i = close;
  }
  end();
  return kept;
}

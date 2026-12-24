// sz-said: what the person typed in this project, word for word, from the records Claude Code keeps of its sessions.
// A conversation that has just begun does not know what the person said in the ones before it, and that is where their
// words help most. Nothing is stored here and nothing leaves the computer: the
// words are already on disk, and are read again each time.
//
// Exit 0 ok · 1 nothing found or bad input (the message says which)

import { execFileSync } from 'node:child_process';
import { closeSync, fstatSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { typedIn } from '../engine/core.mjs';

const MOST = 8_000; // characters in all, the newest kept: at the start of a conversation three times as much helped no more
const EACH = 1_200; // of one message: a page pasted in is told by how it begins
const BLOCK = 16 * 1024 * 1024; // bytes of a record read at a time
const MARKS = ['"type":"user"', '"queued_command"']; // in every row that may hold typed words; the others are the agent's own, and nearly all of the file
const START = '이 사람이 이 프로젝트의 지난 대화에서 한 말이다 (오래된 것부터). 이 사람을 알려고 보는 것이고, 지금 하라는 말이 아니다. 더 앞선 말은 `sz-said <단어>` 로 찾는다.';
const USAGE = `사용법
  sz-said [단어…] [--most <글자 수>] [--start]
      이 프로젝트에서 사용자가 Claude Code 에 직접 친 말을, 지난 세션들까지 모아 오래된 것부터 그대로 보여 준다.
      단어를 주면 그 단어가 모두 든 말만. 기본은 최근 ${MOST.toLocaleString('en')}자까지이고, 한 번에 친 말이 ${EACH.toLocaleString('en')}자를 넘으면 앞부분만 보여 준다.
      --start 는 세션이 시작할 때 훅이 쓴다: 무엇인지 한 줄을 앞에 붙이고, 없으면 아무 말도 하지 않는다`;

/** The project a folder belongs to: a worktree's words belong to the repository it was cut from. */
function projectOf(folder) {
  try {
    const git = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: folder, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (git.endsWith('/.git')) return dirname(git);
  } catch {
    // not a repository: the folder itself
  }
  return folder;
}

/** The records of the project's sessions, the one written to last first. */
function records(project) {
  const slug = (path) => path.replace(/[^A-Za-z0-9]/g, '-'); // how Claude Code names the folder of a project's sessions
  const homes = new Set([process.env.CLAUDE_CONFIG_DIR, join(homedir(), '.claude')].filter(Boolean).map((home) => resolve(home)));
  const found = new Map();
  for (const home of homes) {
    let folders = [];
    try {
      folders = readdirSync(join(home, 'projects'));
    } catch {
      continue;
    }
    for (const folder of folders) {
      if (folder !== slug(project) && !folder.startsWith(`${slug(project)}-`)) continue;
      for (const name of readdirSync(join(home, 'projects', folder))) {
        const path = join(home, 'projects', folder, name);
        if (name.endsWith('.jsonl')) found.set(name, { path, writtenAt: statSync(path).mtimeMs }); // two homes may show the same records
      }
    }
  }
  return [...found.values()].sort((a, b) => b.writtenAt - a.writtenAt);
}

/** The rows of a record that may hold typed words, a block at a time from its end: a long session's record is hundreds of megabytes, and what was said last is what is wanted. */
function* rowsFromTheEnd(path) {
  const record = openSync(path, 'r');
  try {
    let rest = Buffer.alloc(0); // the end of a row that begins further ahead
    for (let end = fstatSync(record).size; end > 0; ) {
      const from = Math.max(0, end - BLOCK);
      const read = Buffer.alloc(end - from);
      readSync(record, read, 0, read.length, from);
      const block = Buffer.concat([read, rest]);
      const whole = from === 0 ? 0 : block.indexOf('\n') + 1; // where the first whole row begins
      end = from;
      if (from > 0 && whole === 0) {
        rest = block;
        continue;
      }
      rest = block.subarray(0, whole);
      const rows = new Map();
      for (const mark of MARKS) {
        for (let at = block.indexOf(mark, whole); at !== -1; ) {
          const start = block.lastIndexOf('\n', at) + 1;
          const stop = block.indexOf('\n', at) === -1 ? block.length : block.indexOf('\n', at);
          const row = block.subarray(start, stop);
          if (mark !== MARKS[0] || !row.includes('"tool_result"')) rows.set(start, row.toString('utf8'));
          at = block.indexOf(mark, stop);
        }
      }
      yield [...rows].toSorted(([a], [b]) => a - b).map(([, row]) => row).join('\n');
    }
  } finally {
    closeSync(record);
  }
}

/** The newest messages that fit in `most` characters, oldest first, and whether any had to be left out. */
function newest(messages, most) {
  const kept = [];
  let length = 0;
  for (const { text, heardAt } of messages.toSorted((a, b) => (a.heardAt < b.heardAt ? 1 : -1))) {
    const words = text.trim();
    const line = `[${new Date(heardAt).toLocaleString('sv').slice(0, 16)}] ${words.length > EACH ? `${words.slice(0, EACH)} … (${words.length - EACH}자 더)` : words}`;
    if (kept.length > 0 && length + line.length > most) return { kept: kept.toReversed(), more: true };
    kept.push({ line, heardAt });
    length += line.length + 1;
  }
  return { kept: kept.toReversed(), more: false };
}

function main() {
  let options;
  try {
    options = parseArgs({ allowPositionals: true, options: { most: { type: 'string' }, start: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    return 1;
  }
  const { values, positionals } = options;
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const most = values.most === undefined ? MOST : Number(values.most);
  if (!Number.isInteger(most) || most < 1) {
    console.error(`--most 는 1 이상의 정수다: ${values.most}`);
    return 1;
  }
  const project = projectOf(process.cwd());
  const said = new Map();
  let shown = newest([], most);
  for (const { path, writtenAt } of records(project)) {
    if (shown.more && writtenAt < Date.parse(shown.kept[0].heardAt)) break; // all it holds was said before what is already shown
    for (const rows of rowsFromTheEnd(path)) {
      const { typed } = typedIn(rows, project);
      for (const one of typed) if (positionals.every((word) => one.text.includes(word))) said.set(`${one.heardAt}\n${one.text}`, one); // a resumed session holds its words again
      shown = newest([...said.values()], most);
      if (shown.more && typed[0]?.heardAt < shown.kept[0].heardAt) break; // what this record holds further ahead is older still
    }
  }
  if (shown.kept.length === 0) {
    if (values.start) return 0;
    console.error(`${project} 에서 ${positionals.length > 0 ? `"${positionals.join(' ')}" 이 든 ` : ''}말을 찾지 못했다`);
    return 1;
  }
  if (values.start) console.log(START);
  else if (shown.more) console.log('(더 앞선 말은 뺐다: --most 를 늘리거나 단어로 찾는다)');
  console.log(shown.kept.map(({ line }) => line).join('\n'));
  return 0;
}

process.exitCode = main();

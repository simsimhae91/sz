#!/usr/bin/env node
// Before a shell command runs: this machine is the owner's, and other work of theirs is running on it (other
// projects' servers, their simulators, their containers). A piece of work ends only what it started, by the
// process id it kept. "Whatever listens on this port" and "everything named node" are somebody else's work as
// often as a leftover of one's own: in the first long run a builder chose a port number, found a server
// answering there, took pictures of it as its own, and then ended it. It belonged to another project.
// Exit 2 refuses the command and says what to do instead.

import { readCommand, runs, START } from './shell.mjs';

// guard-live runs on the same call; this guard is the one that tells the owner when the call could not be read.
const command = await readCommand({ tell: true });
if (command === null) process.exit(0);

// `sz judge` and `sz wait` may be exempted from the command sandbox. Allowing shell chaining,
// redirection, or command substitution on those lines would let arbitrary commands ride outside the sandbox.
const standalone = /^\s*sz\s+(judge|wait)\b/.exec(command);
if (standalone && (/[;|&<>`\r\n]/.test(command) || /\$\(/.test(command))) {
  const sub = standalone[1];
  const flags = sub === 'judge' ? '--with, --model, --effort, --help' : '--timeout, --once, --help';
  process.stderr.write(
    `\`sz ${sub}\` must run as a standalone command with only line ids and its own flags (${flags}): no shell chaining, redirection, or command substitution (\`;\`, \`|\`, \`&\`, \`>\`, \`<\`, \`$(\`, backticks, newlines).\nRun \`sz ${sub} <id>…\` by itself.\n`,
  );
  process.exit(2);
}

// What stands in quotes is taken for words and dropped, so an id in quotes is read as the id it is.
const text = runs(command.replace(/(\s-P\s*)"(\$\w+|\$\{\w+\}|\$\$|\$!|\d+)"/g, '$1$2'));
// What a kill can be fed: everything up to the last one. What comes after it only looks.
const fed = /^[\s\S]*\bp?kill\b(?:[^;&|\n]|\|(?!\|))*/.exec(text)?.[0] ?? '';

// Where a command word stands: the start of the line or of a command after a separator, a substitution, or a loop's body.
const AT = '(^|[;&|(`\\n]|\\$\\(|\\b(do|then|else|eval)\\s|\\s-\\w*c\\s)\\s*(sudo\\s+)?';
/**
 * `-P <id>` of pkill and pgrep: the children of one process, which are what it started. Of process 1 they are every app,
 * and every server whose session has ended; of a parent they are the owner's own session. So the id is one, written
 * down, this shell's, or in a variable, and a variable this command fills holds what this command started.
 */
function ownChildren(args, line) {
  if (/\s(-[a-zA-Z]*v[a-zA-Z]*|--inverse)(\s|$)/.test(args)) return false;
  const ids = [...args.matchAll(/\s-P\s*(\S*)/g)].map((found) => found[1]);
  const id = ids.length === 1 ? /^(?:[2-9]|[1-9]\d+|\$\$|\$!|\$(\w+)|\$\{(\w+)\})$/.exec(ids[0]) : null;
  if (!id) return false;
  const name = id[1] ?? id[2];
  if (name === undefined) return true;
  return name !== 'PPID' && [...line.matchAll(new RegExp(`(?:^|[\\s;&|(])${name}=(\\S*)`, 'g'))].every(([, value]) => /^(\$!|\$\$|[2-9]|[1-9]\d+)$/.test(value.replace(/[;&|)].*$/, '')));
}
const pkills = (line) => [...line.matchAll(new RegExp(`${START}(sudo\\s+)?pkill\\b([^;&|\\n)>]*)`, 'g'))].some((found) => !ownChildren(found.at(-1), line));
/**
 * Process ids picked out by a name or a pattern (pgrep, pidof, or a listing of every process by ps or jps) in a
 * command that also kills: piped to it, put inside it, or kept in a variable or a file it reads. A pkill by another
 * way. A pgrep of the children (`-P`) of what this work started and a ps of one process id pick nothing by name.
 */
function byName(line) {
  if (!new RegExp(`${AT}p?kill\\b|\\bxargs\\b[^;&|\\n]*\\bkill\\b`).test(line)) return false;
  for (const [, , , , tool, args] of line.matchAll(new RegExp(`${AT}(pgrep|pidof|ps|jps)\\b([^;&|\\n)\`]*)`, 'g'))) {
    if (tool === 'pidof') return true;
    if (tool === 'pgrep' && !ownChildren(args, line)) return true;
    if ((tool === 'ps' || tool === 'jps') && !/(^|\s)(-\w*[pq]\b|--pid\b|\d+(\s|$)|\$\{?\w+\}?(\s|$))/.test(args)) return true;
  }
  return false;
}
/**
 * The parent of a process, looked up and ended in one command: nobody has read what it is, and the parent of what a
 * session started is the session itself.
 */
const PARENT = new RegExp(`${AT}kill\\b[^;&|\\n]*\\$\\{?PPID\\b`);
const parentOf = (line) => PARENT.test(line) || (/\bp?kill\b/.test(line) && new RegExp(`${AT}ps\\b[^;&|\\n)\`]*\\s-o\\s*ppid=?(?![\\w,])`).test(line));
const which = [
  [new RegExp(`${START}(sudo\\s+)?killall\\b`), 'every process a name or a pattern fits'],
  [/\bkill\b[^;&\n]*(\$\(|`)\s*(sudo\s+)?fuser\b/, 'whatever is listening on a port'],
  [/\blsof\b[^;\n]*\|[^;\n]*\bkill\b/, 'whatever is listening on a port'],
  [/\bkill\b[^;\n]*(\$\(|`)\s*lsof\b/, 'whatever is listening on a port'],
  [/\bfuser\b[^;\n]*\s-\w*k/, 'whatever is listening on a port'],
  [new RegExp(`${START}(npx\\s+(-\\S+\\s+)*)?kill-port\\b`), 'whatever is listening on a port'],
  [/\bdocker\s+(container\s+)?(kill|stop|rm|restart|pause)\b[^;\n]*(\$\(|`)\s*docker\s+(container\s+)?(ps|ls)\b/, 'every container on this machine'],
  [/\bdocker\s+(container\s+)?(ps|ls)\b[^;\n]*\|[^;\n]*\bdocker\s+(container\s+)?(kill|stop|rm|restart|pause)\b/, 'every container on this machine'],
  [/\bdocker\s+(system|container|volume|network|image|builder)\s+prune\b/, 'everything Docker holds on this machine that is not in use right now'],
  [/\bsimctl\s+(shutdown|erase|delete)\s+all\b/, 'every simulator on this machine'],
].find(([pattern]) => pattern.test(text))?.[1]
  ?? (pkills(text) || byName(fed) ? 'every process a name or a pattern fits' : null)
  ?? (parentOf(fed) ? "the parent of a process, which is often the owner's own session" : null)
  // The ids `lsof -t` prints, handed to a kill later in the same command.
  ?? (/\blsof\b[^;&|\n]*\s-[a-hj-su-zA-Z]*t|(\$\(|`)\s*(sudo\s+)?lsof\b[^;&|\n]*\s-\w*i/.test(fed) ? 'whatever is listening on a port' : null);
if (!which) process.exit(0);

process.stderr.write(`This would end ${which}: things this work did not start. Other work of the owner's runs on this machine (other projects' servers, their simulators and containers), and a server answering on a port you wanted is theirs, not a leftover of yours.
End only what you started, by the id you kept:
  <the command that starts it, on a port the system gave it (port 0, or the tool's own "any free port")> & pid=$!
  ...
  kill $pid
A container or a simulator you started is ended by its own name or id. If a port you expected is taken, take another; do not free it. If something of yours is left over from before and you no longer have its id, find the one process (\`lsof -nP -iTCP:<port> -sTCP:LISTEN\`, \`ps -o pid,lstart,command -p <pid>\`; both outside the session's command sandbox if it has one, because inside they do not see what an earlier command started), make sure from its command and folder that it is yours, and end that id.
If the owner asked for exactly this command, show it to them: they run it themselves.
`);
process.exit(2);

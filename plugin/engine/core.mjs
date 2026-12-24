// The engine. It reads a lifecycle file and a ledger, hashes what each condition looked at, and says what still
// stands between the work and done. It holds no knowledge of any domain: every sentence it prints comes from the
// lifecycle file, from the ledger, or from the fixed words below.
//
// Two files on the project's side:
//   .sz/lifecycle.md   the project's copy of a lifecycle (what is made, and what has to be true of it)
//   .sz/ledger.jsonl   what was seen, by whom, of which version. Lines are only ever added.
//
// A pass is never written by the session that did the work. `check` is written by `sz gate`, which runs the
// command; `judge` by the hook that reads the judge's last message; `ask` by `sz answer`, which attaches the
// words the owner typed, as the hook kept them.

import { execFileSync } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, globSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

// Node 22 before 22.17 warns on stderr the first time fs.globSync runs, and whoever runs a hook takes stderr as a
// failure. Only that one warning is kept out; every other goes on as it was.
const emitWarning = process.emitWarning;
process.emitWarning = (warning, ...rest) => {
  if (!/^globSync is an experimental feature/.test(String(warning?.message ?? warning))) emitWarning.call(process, warning, ...rest);
};

const KINDS = ['check', 'judge', 'ask'];
export const ASKED = { id: 'asked', key: 'asked', kind: 'judge', text: '주인이 이번 일에 맡긴 것이 작업물에 다 있다' };
export const MUSTS = { id: 'musts', key: 'musts', kind: 'ask', text: '필수 목록이 주인이 마지막으로 확인한 것과 같다' };
const FORMAT = { id: 'format', key: 'format', kind: 'check', text: '.sz/lifecycle.md 를 읽을 수 있다' };

// How many versions of the work a judge line is looked at before more looks are the owner's to ask for.
export const LOOKS = 5;
// A check that failed this many times in a row of the same version, in this work: the session is running in place. It
// is said, not held: what to change is the session's to choose, or the owner's to be asked.
export const STALL_FAILS = 4;
// The same list told this many times in a row, with nothing passing between: shown, and never part of the list.
export const STALL_TELLS = 4;
// What a judge found is weighed by what happens if it is left: it blocks, or it is noted and handed on.
export const WEIGHTS = ['blocks', 'noted'];

const sha = (text) => createHash('sha256').update(text).digest('hex');

// What looking at the files cost: lists of paths gathered, patterns walked for them, files statted, files read.
// `SZ_STATS=1` prints them when the process ends.
export const counts = { lists: 0, walks: 0, stat: 0, read: 0 };
if (process.env.SZ_STATS === '1') process.on('exit', () => process.stderr.write(`sz stats: lists ${counts.lists} · stat ${counts.stat} · read ${counts.read} · walks ${counts.walks}\n`));
const splitList = (value) => value.split(/,(?![^{]*\})/).map((part) => part.trim()).filter(Boolean);

// ---------------------------------------------------------------------------------------------------------------
// The lifecycle file

/**
 * Reads a lifecycle. Every line it cannot place is an error with its line number: a stage has room for a goal,
 * an artifact, conditions and pointers to facts, and for nothing else.
 */
export function parse(text) {
  const life = { name: '', about: '', runs: '', must: [], stages: [], errors: [] };
  const wrong = (line, message) => life.errors.push({ line, message });
  let block = null; // null: the head. 'must': the block of conditions that hold whatever the stage. Else a stage.
  let list = null; // where a condition line goes
  let last = null; // the condition a following `on:` belongs to
  let sawMust = false;

  text.split(/\r?\n/).forEach((raw, index) => {
    const at = index + 1;
    const row = raw.replace(/\s+$/, '');
    if (row.trim() === '' || /^\s*<!--.*-->$/.test(row)) return;
    let found;
    if ((found = /^# (.+)$/.exec(row))) {
      if (life.name) wrong(at, '이름 줄(# …)이 두 번 있다');
      else life.name = found[1].trim();
      return;
    }
    if (!life.name) return wrong(at, '첫 줄은 "# <이름>"이다');
    if ((found = /^## (.+)$/.exec(row))) {
      const id = found[1].trim();
      last = null;
      list = null;
      if (id === 'must') {
        if (sawMust) wrong(at, '## must 가 두 번 있다');
        sawMust = true;
        block = 'must';
        list = life.must;
        return;
      }
      if (!/^[^\s.:@,]+$/.test(id) || [ASKED.id, MUSTS.id, FORMAT.id].includes(id)) wrong(at, `단계 이름으로 쓸 수 없다: ${id}`);
      if (life.stages.some((stage) => stage.id === id)) wrong(at, `단계 이름이 두 번 나온다: ${id}`);
      block = { id, goal: '', artifact: [], refs: [], must: [], done: [], src: at };
      life.stages.push(block);
      return;
    }
    if (block === null) {
      if ((found = /^runs:\s*(.*)$/.exec(row))) life.runs = found[1].trim();
      else if (/^\s*(- \w+:|(goal|artifact|refs|must|done|on):)/.test(row)) wrong(at, `이 줄은 단계나 ## must 아래에 온다: ${row.trim().slice(0, 60)}`);
      else if (!life.about) life.about = row.trim();
      return;
    }
    if ((found = /^- (\w+):\s*(.*)$/.exec(row))) {
      const [, kind, value] = found;
      if (!KINDS.includes(kind)) return wrong(at, `조건은 check, judge, ask 중 하나로 시작한다: ${kind}`);
      if (!list) return wrong(at, '조건 줄은 must: 나 done: 아래에 온다');
      if (value.trim() === '') return wrong(at, `${kind}: 뒤가 비어 있다`);
      last = { kind, text: value.trim(), on: null, src: at };
      list.push(last);
      return;
    }
    if ((found = /^\s+on:\s*(.*)$/.exec(row))) {
      if (!last) return wrong(at, 'on: 은 조건 줄 바로 아래에 온다');
      if (last.on) wrong(at, '한 조건에 on: 이 두 번 있다. 쉼표로 이어 한 줄에 쓴다');
      last.on = splitList(found[1]);
      if (last.on.length === 0) wrong(at, 'on: 뒤가 비어 있다');
      return;
    }
    if (block !== 'must' && (found = /^(goal|artifact|refs|must|done):\s*(.*)$/.exec(row))) {
      const [, key, value] = found;
      last = null;
      list = null;
      if (key === 'must' || key === 'done') {
        if (value.trim() !== '') return wrong(at, `${key}: 뒤는 비우고, 조건은 아래 줄에 "- check|judge|ask: …"로 쓴다`);
        list = block[key];
      } else if (key === 'goal') {
        if (block.goal) wrong(at, 'goal 이 두 번 있다');
        block.goal = value.trim();
      } else {
        if (block[key].length > 0) wrong(at, `${key} 이 두 번 있다. 쉼표로 이어 한 줄에 쓴다`);
        block[key] = splitList(value);
      }
      return;
    }
    wrong(at, `읽을 수 없는 줄: ${row.trim().slice(0, 60)}`);
  });

  if (!life.name) wrong(1, '첫 줄은 "# <이름>"이다');
  if (life.stages.length === 0) wrong(1, '단계(## <이름>)가 하나도 없다');
  for (const stage of life.stages) {
    if (!stage.goal) wrong(stage.src, `${stage.id}: goal 이 없다`);
    if (stage.artifact.length === 0) wrong(stage.src, `${stage.id}: artifact 가 없다`);
  }
  const seen = new Map();
  const place = (line, id, stage, force) => {
    line.id = id;
    line.key = sha(`${line.kind}\n${line.text}`).slice(0, 12);
    line.stage = stage?.id ?? null;
    line.force = force; // 'must' blocks; 'done' is the recommended path and only ever reports
    line.globs = line.on ?? stage?.artifact ?? null; // null: everything the stages name
    if (seen.has(line.key)) wrong(line.src, `같은 조건이 ${seen.get(line.key)} 에도 있다`);
    else seen.set(line.key, id);
  };
  life.must.forEach((line, index) => place(line, `must.${index + 1}`, null, 'must'));
  for (const stage of life.stages) {
    stage.must.forEach((line, index) => place(line, `${stage.id}.m${index + 1}`, stage, 'must'));
    stage.done.forEach((line, index) => place(line, `${stage.id}.d${index + 1}`, stage, 'done'));
  }
  life.lines = [...life.must, ...life.stages.flatMap((stage) => [...stage.must, ...stage.done])];
  return life;
}

/** What the owner last confirmed is compared with: each blocking line, with what it looks at and when it applies. */
export function baselineOf(life) {
  const everything = life.stages.flatMap((stage) => stage.artifact);
  return life.lines
    .filter((line) => line.force === 'must')
    .map((line) => {
      const stage = life.stages.find((one) => one.id === line.stage);
      const scope = stage ? `when ${stage.artifact.join(', ')}` : 'always';
      const on = (line.globs ?? everything).join(', ');
      return { sig: sha(`${line.kind}\n${line.text}\n${on}\n${scope}`).slice(0, 12), kind: line.kind, text: line.text, on, scope };
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Files and their hashes

const LEDGER = join('.sz', 'ledger.jsonl');
const BUILD_OUTPUTS = '.sz/build-outputs';
const NEVER = new Set(['.git', 'node_modules', '.DS_Store']);

// What a project keeps out of its own history (what its tools build, what it installs, what stays on one machine) is
// not the work. The project's own list says which that is; a folder git does not know has no such list.
const keptOut = new Map();
function leftOut(root) {
  if (!keptOut.has(root)) {
    let listed = '';
    try {
      listed = execFileSync('git', ['-C', root, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024 });
    } catch {
      listed = '';
    }
    keptOut.set(root, new Set(listed.split('\0').filter(Boolean).map((name) => name.replace(/\/+$/, ''))));
  }
  return keptOut.get(root);
}
/** After a command ran in the project: what it made may be what the project keeps out. */
export const forget = (root) => keptOut.delete(root);
const isUnder = (paths, rel) => rel.split(sep).some((_, at, parts) => paths.has(parts.slice(0, at + 1).join('/')));

/**
 * The files a list of globs names under root, sorted. A folder stands for everything in it, and a pattern that
 * begins with `!` takes away what it names (so one stage can be "everything but what the other stages make").
 * When `kept` is true, paths the project ignores in git are left out; when false, those paths stay so the engine
 * can still tell whether a stage's folder holds anything on disk.
 */
const newMemo = () => ({ lists: new Map(), walks: new Map(), shas: new Map(), versions: new Map() });
function walk(root, globs, memo, kept) {
  // Within one look, lines that name the same list share one walk of it (kept and on-disk walks stay separate).
  const id = `${kept ? '1' : '0'}:${JSON.stringify(globs)}`;
  if (memo?.lists.has(id)) return memo.lists.get(id);
  if (globs.length > 0) counts.lists += 1;
  const found = new Set();
  const not = new Set();
  for (const glob of globs) {
    const away = glob.startsWith('!');
    const into = away ? not : found;
    for (const file of named(root, (away ? glob.slice(1) : glob).trim().replace(/\/+$/, ''), memo, kept)) into.add(file);
  }
  const files = [...found].filter((file) => !not.has(file)).sort();
  memo?.lists.set(id, files);
  return files;
}

/** The files one pattern names. Lists that differ in one name share the walk of all the others. */
function named(root, pattern, memo, kept) {
  const id = `${kept ? '1' : '0'}:${pattern}`;
  if (memo?.walks.has(id)) return memo.walks.get(id);
  counts.walks += 1;
  const files = [];
  const out = kept ? leftOut(root) : null;
  // The engine's own folder is named by the lifecycle, file by file; everything else goes by the project's list.
  const inside = pattern.startsWith('.sz');
  const at = (entry) => relative(root, join(entry.parentPath, entry.name));
  const skip = (entry) => NEVER.has(entry.name) || (!inside && (entry.name === '.sz' || (out !== null && out.has(at(entry).split(sep).join('/')))));
  // As far as folders are there under exactly the names the pattern gives, it means those, whatever a glob would read
  // in their letters ([id], or a dot for the folder itself). Only what is left is a pattern.
  let from = root;
  const left = pattern.split('/').filter((part) => part !== '.' && part !== '');
  while (left.length > 0 && left[0] !== '..' && existsSync(join(from, left[0])) && statSync(join(from, left[0])).isDirectory()) from = join(from, left.shift());
  if (pattern !== '' && left.length === 0) left.push('**');
  if (left.length === 1 && existsSync(join(from, left[0]))) left[0] = left[0].replace(/[[\]{}*?(]/g, '[$&]');
  const rest = left.join('/');
  for (const entry of globSync(rest, { cwd: from, withFileTypes: true, exclude: skip })) {
    const rel = at(entry);
    if (rel === '' || rel === LEDGER || rel.split(sep).some((part) => NEVER.has(part))) continue;
    if (!inside && out !== null && isUnder(out, rel)) continue;
    if (entry.isFile()) files.push(rel);
    else if (entry.isDirectory() && !rest.endsWith('**')) for (const file of named(root, `${rel}/**`, memo, kept)) files.push(file);
  }
  memo?.walks.set(id, files);
  return files;
}

export const filesOf = (root, globs, memo) => walk(root, globs, memo, true);
export const filesOnDisk = (root, globs, memo) => walk(root, globs, memo, false);

/** Whether a positive glob matches across the repository root rather than a named path or folder. */
export function isCatchAllGlob(glob) {
  let pattern = String(glob ?? '').trim().replace(/^(?:\.\/)+/, '');
  if (pattern.endsWith('/')) pattern = `${pattern.replace(/\/+$/, '')}/**`;
  if (pattern === '' || pattern === '.' || pattern === '*' || pattern === '**' || pattern === '**/*') return true;
  const slash = pattern.indexOf('/');
  if (slash === -1) return /[*?]/.test(pattern);
  const first = pattern.slice(0, slash);
  const rest = pattern.slice(slash + 1);
  if (first === '*' || first === '**') return /[*?]/.test(rest);
  return false;
}

/** Disk walk restricted to globs that name at least one specific path, preventing root catch-alls from hashing .venv/ or target/. */
export function specificDiskFiles(root, globs, memo) {
  if (!Array.isArray(globs) || globs.length === 0) return [];
  let hasSpecific = false;
  const filtered = [];
  for (const glob of globs) {
    if (glob.startsWith('!')) filtered.push(glob);
    else if (!isCatchAllGlob(glob)) {
      hasSpecific = true;
      filtered.push(glob);
    }
  }
  return hasSpecific ? filesOnDisk(root, filtered, memo) : [];
}

const hasCatchAll = (globs) => Array.isArray(globs) && globs.some((glob) => !glob.startsWith('!') && isCatchAllGlob(glob));

/** Reads optional `.sz/build-outputs` globs (one per line, `#` comments and `!` exclusions allowed), memoized per look. */
function buildOutputsOf(root, memo) {
  if (memo && 'buildOutputs' in memo) return memo.buildOutputs;
  const file = join(root, BUILD_OUTPUTS);
  let result = { present: false, globs: [] };
  if (existsSync(file)) {
    try {
      const globs = readFileSync(file, 'utf8')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== '' && !line.startsWith('#') && (!line.startsWith('!') || line.slice(1).trim() !== ''));
      result = { present: true, globs };
    } catch {
      result = { present: false, globs: [] };
    }
  }
  if (memo) memo.buildOutputs = result;
  return result;
}

/** Merges declared `.sz/build-outputs` paths (plus `.sz/build-outputs` itself) for catch-all globs only. */
function declaredBuildFiles(root, globs, memo) {
  if (!hasCatchAll(globs)) return [];
  const decl = buildOutputsOf(root, memo);
  if (!decl.present) return [];
  const out = new Set([BUILD_OUTPUTS]);
  if (decl.globs.length > 0) {
    const negs = globs.filter((glob) => glob.startsWith('!'));
    for (const file of specificDiskFiles(root, [...decl.globs, ...negs], memo)) out.add(file);
  }
  return [...out];
}

function stageOrDisk(root, globs, memo) {
  const files = filesOf(root, globs, memo);
  const base = files.length > 0 ? files : specificDiskFiles(root, globs, memo);
  const extra = declaredBuildFiles(root, globs, memo);
  return extra.length === 0 ? base : [...new Set([...base, ...extra])].sort();
}

/** Every file the stages name, each stage's set joined (a stage's `!` takes away from that stage only), and more. */
export function workFiles(root, life, more = [], memo) {
  const all = new Set(life.stages.flatMap((stage) => stageOrDisk(root, stage.artifact, memo)));
  // Each path a look saw on its own: a tracked file beside an ignored one must not hide the ignored one.
  for (const glob of more) if (!glob.startsWith('!')) for (const file of stageOrDisk(root, [glob], memo)) all.add(file);
  return [...all].sort();
}

// Many lines look at the same files. Within one look a file is statted once, and it is read once for as long as it
// stays the same file: in this process, and in the ones after it, because a hook is a new process at every stop and a
// project can hold gigabytes.
const read = new Map();
const earlier = new Map(); // what a process before this one read, from the file the hook keeps
const recalled = new Set();
// A file that changed this shortly before it was read could change again within the same tick of a file system's clock
// (two seconds on the coarsest). It is not kept for the next process.
const SETTLED_MS = 2_000;
const readsFile = (root) => join(projectRunDir(root), 'reads');

function recallReads(root) {
  if (recalled.has(root)) return;
  recalled.add(root);
  try {
    for (const [file, [version, inside]] of Object.entries(JSON.parse(readFileSync(readsFile(root), 'utf8')))) earlier.set(join(root, file), { version, sha: inside, settled: true });
  } catch {
    // none kept, or not readable: every file is read
  }
}

/**
 * Keeps what this process read for the next one. The hook calls it as it ends; a command the session runs does not,
 * because in the session's sandbox it may not write here.
 */
export function keepReads() {
  for (const root of recalled) {
    const files = {};
    let fresh = false;
    for (const [path, one] of read) {
      if (!one.settled || !path.startsWith(root + sep)) continue;
      files[relative(root, path)] = [one.version, one.sha];
      if (earlier.get(path) !== one) fresh = true;
    }
    if (!fresh) continue;
    const file = readsFile(root);
    const tmp = `${file}.${process.pid}`;
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(tmp, JSON.stringify(files));
      renameSync(tmp, file);
    } catch {
      // the next process reads them again
    }
  }
}

function shaOfFile(path, memo) {
  if (memo?.shas.has(path)) return memo.shas.get(path);
  const inside = readSha(path);
  memo?.shas.set(path, inside);
  return inside;
}
const stampOf = (stat) => `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
function readSha(path) {
  const now = Date.now();
  let version;
  let settled;
  try {
    counts.stat += 1;
    const stat = statSync(path);
    version = stampOf(stat);
    settled = Math.max(stat.mtimeMs, stat.ctimeMs) < now - SETTLED_MS;
  } catch {
    return 'unreadable';
  }
  const kept = read.get(path) ?? earlier.get(path);
  if (kept?.version === version) {
    read.set(path, kept);
    return kept.sha;
  }
  let inside;
  try {
    counts.read += 1;
    inside = sha(readFileSync(path));
  } catch {
    inside = 'unreadable';
    settled = false;
  }
  read.set(path, { version, sha: inside, settled });
  return inside;
}

/** A copy just made holds what the original held: a file that has not changed since it was read there is not read again. */
export function carryReads(from, to) {
  for (const [path, one] of [...read]) {
    if (!one.settled || !path.startsWith(from + sep)) continue;
    const copy = join(to, relative(from, path));
    try {
      if (stampOf(statSync(path)) === one.version) read.set(copy, { version: stampOf(statSync(copy)), sha: one.sha, settled: false });
    } catch {
      // gone, or not in the copy
    }
  }
}

/** What was read under `root`, by path from it. */
export const readsOf = (root) => Object.fromEntries([...read].filter(([path]) => path.startsWith(root + sep)).map(([path, one]) => [relative(root, path), one.sha]));

// A judge gets a copy (engine/judge.mjs) whose env files are emptied, and it runs the work there, which writes files.
// What it is told of versions stays that of the copy as it was made: this names a file that lists what each file held
// then, by hash, and a file that is not on the list was made since. Heeded only inside such a copy.
export const HELD_ENV = 'SZ_HELD';
let heldThere;
function heldIn(root) {
  if (heldThere === undefined) {
    try {
      const { dir, files } = JSON.parse(readFileSync(process.env[HELD_ENV], 'utf8'));
      heldThere = /[\\/]\.?sz-judge-[^\\/]+[\\/]work$/.test(dir) ? { dir: real(dir), files } : null;
    } catch {
      heldThere = null;
    }
  }
  return heldThere && heldThere.dir === real(root) ? heldThere.files : null;
}

/** One hash for a set of files (their paths and what is in them), and each file's own. */
export function versionOf(root, files, memo) {
  // Lines that name the same list hold the same array of its files (walk), so its version is worked out once.
  if (memo?.versions.has(files)) return memo.versions.get(files);
  const held = heldIn(root);
  const each = new Map(held ? files.filter((file) => Object.hasOwn(held, file)).map((file) => [file, held[file]]) : files.map((file) => [file, shaOfFile(join(root, file), memo)]));
  if (each.size === 0) return { hash: 'none', each };
  const all = createHash('sha256');
  for (const [file, inside] of each) all.update(`${file}\0${inside}\n`);
  const version = { hash: all.digest('hex').slice(0, 12), each };
  memo?.versions.set(files, version);
  return version;
}
export const hashOf = (root, files, memo) => versionOf(root, files, memo).hash;

function lineTarget(root, life, line, memo) {
  if (!line.globs) {
    const tracked = new Set(life.stages.flatMap((stage) => filesOf(root, stage.artifact, memo)));
    const files = workFiles(root, life, [], memo);
    return { files, ignored: tracked.size === 0 && files.length > 0 };
  }
  const tracked = filesOf(root, line.globs, memo);
  const extra = declaredBuildFiles(root, line.globs, memo);
  if (tracked.length > 0 || extra.length > 0) {
    const files = extra.length === 0 ? tracked : [...new Set([...tracked, ...extra])].sort();
    return { files, ignored: false };
  }
  const onDisk = specificDiskFiles(root, line.globs, memo);
  return { files: onDisk, ignored: onDisk.length > 0 };
}

/** What a list of globs covers now, read afresh: for a line after its command ran. */
export function filesOfLine(root, life, line, memo) {
  return lineTarget(root, life, line, memo ?? newMemo()).files;
}

function newestChange(root, files) {
  let newest = 0;
  let which = null;
  for (const file of files) {
    try {
      const changed = statSync(join(root, file)).mtimeMs;
      if (changed > newest) [newest, which] = [changed, file];
    } catch {
      // gone since it was listed
    }
  }
  return { at: newest, file: which };
}

// ---------------------------------------------------------------------------------------------------------------
// The ledger

/** The nearest folder at or above `from` that holds a lifecycle, or null. */
export function findRoot(from) {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.sz', 'lifecycle.md'))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

function readLedger(root) {
  const records = [];
  let unread = 0;
  let text = '';
  try {
    text = readFileSync(join(root, LEDGER), 'utf8');
  } catch {
    return { records, unread };
  }
  for (const row of text.split('\n')) {
    if (row.trim() === '') continue;
    try {
      const record = JSON.parse(row);
      if (record && typeof record.type === 'string') records.push(record);
      else unread += 1;
    } catch {
      unread += 1;
    }
  }
  return { records, unread };
}

/** Whether a work is open here, from the ledger alone: what a hook asks before it looks at any file. */
export function openWork(root) {
  if (!existsSync(join(root, '.sz', 'lifecycle.md'))) return false;
  const { records } = readLedger(root);
  const started = records.findLastIndex((record) => record.type === 'start');
  return started !== -1 && records.findLastIndex((record) => record.type === 'done') < started;
}

/** Whether the file ends in the middle of a line: one that was being written when something stopped it. */
function cutShort(file) {
  let fd = null;
  try {
    fd = openSync(file, 'r');
    const { size } = statSync(file);
    const end = Buffer.alloc(1);
    return size > 0 && readSync(fd, end, 0, 1, size - 1) === 1 && end[0] !== 10;
  } catch {
    return false; // no ledger yet
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export function append(root, record) {
  mkdirSync(join(root, '.sz'), { recursive: true });
  const whole = { t: new Date().toISOString(), ...record };
  appendFileSync(join(root, LEDGER), `${cutShort(join(root, LEDGER)) ? '\n' : ''}${JSON.stringify(whole)}\n`);
  return whole;
}

// ---------------------------------------------------------------------------------------------------------------
// The owner's words, kept by the hook before any work exists to keep them in

const heardDir = () => (process.env.SZ_HEARD_DIR ? resolve(process.env.SZ_HEARD_DIR) : join(homedir(), '.studio-zero', 'heard'));
const safe = (id) => String(id ?? '').replace(/[^A-Za-z0-9_-]/g, '');

export function heardFile(session) {
  return join(heardDir(), `${safe(session) || 'unknown'}.json`);
}

// How many of a session's messages are kept for a work that has not started yet.
export const HEARD_KEPT = 20;
// How much of a session transcript tail is read, and how much of the preceding assistant turn is kept as reference.
const CONTEXT_TAIL_BYTES = 512 * 1024;
export const CONTEXT_MAX_CHARS = 6000;

export const validContext = (ctx) => (ctx && ctx.by === 'assistant' && typeof ctx.text === 'string' && ctx.text.trim() !== '' ? ctx : null);

const runDir = (env = process.env) => (env.SZ_RUN_DIR ? resolve(env.SZ_RUN_DIR) : join(homedir(), '.studio-zero', 'running'));
const projectRunDir = (root, env = process.env) => join(runDir(env), sha(real(root)).slice(0, 12));

/**
 * Records an in-flight `sz judge` process outside the project tree so Stop knows which lines are already being
 * judged without touching any project files or hashes. Fails open if the marker cannot be written.
 */
export function startJudgeMarker(root, targets, timeoutMs, env = process.env) {
  const realRoot = real(root);
  const dir = projectRunDir(realRoot, env);
  const nonce = randomBytes(4).toString('hex');
  const tmp = join(dir, `.${process.pid}-${nonce}.tmp`);
  const file = join(dir, `${process.pid}-${nonce}.json`);
  const payload = {
    pid: process.pid,
    root: realRoot,
    startedAt: new Date().toISOString(),
    timeoutMs: Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 900_000,
    targets: targets.map((line) => ({ key: line.key, id: line.id, at: line.key === ASKED.key ? line.at : line.hash })),
  };
  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    for (const path of [file, tmp]) {
      try {
        unlinkSync(path);
      } catch {
        // gone already
      }
    }
  };
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(payload)}\n`);
    renameSync(tmp, file);
  } catch {
    remove();
    return { file: null, remove: () => {} };
  }
  return { file, remove };
}

function isJudgeAlive(entry, realRoot) {
  if (!entry || !Number.isInteger(entry.pid) || entry.pid <= 0 || entry.root !== realRoot || !Array.isArray(entry.targets)) return false;
  const started = Date.parse(entry.startedAt);
  const limit = (Number.isInteger(entry.timeoutMs) && entry.timeoutMs > 0 ? entry.timeoutMs : 900_000) + 60_000;
  if (Number.isNaN(started) || Date.now() - started > limit) return false;
  try {
    process.kill(entry.pid, 0);
  } catch {
    // ESRCH (gone) or EPERM (owned by another user, so not our judge)
    return false;
  }
  try {
    const out = execFileSync('ps', ['-o', 'stat=,command=', '-p', String(entry.pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (out === '') return false;
    const match = /^(\S+)\s+([\s\S]+)$/.exec(out);
    if (!match) return false;
    const [, stat, cmd] = match;
    if (stat.startsWith('Z')) return false;
    if (!/(^|[\s/])(sz|cli\.mjs)\s+judge(\s|$)/.test(cmd)) return false;
  } catch (err) {
    if (typeof err?.status === 'number' && err.status !== 0) return false;
  }
  return true;
}

/** Live judge targets currently running for `root`; dead or expired marker files are removed on sight. */
export function activeJudges(root, env = process.env) {
  const realRoot = real(root);
  const dir = projectRunDir(realRoot, env);
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const live = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = join(dir, name);
    let entry = null;
    try {
      entry = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      entry = null;
    }
    if (!isJudgeAlive(entry, realRoot)) {
      try {
        unlinkSync(file);
      } catch {
        // best-effort prune
      }
      continue;
    }
    for (const target of entry.targets) {
      if (target && typeof target.key === 'string' && typeof target.at === 'string') {
        live.push({ key: target.key, id: String(target.id ?? ''), at: target.at, pid: entry.pid, startedAt: entry.startedAt });
      }
    }
  }
  return live;
}

/** A session's kept messages, oldest first. A file an older engine wrote holds one message, not a list. */
export function heardOf(file) {
  try {
    const kept = JSON.parse(readFileSync(file, 'utf8'));
    return (Array.isArray(kept) ? kept : [kept]).filter((heard) => typeof heard?.text === 'string' && typeof heard?.t === 'string');
  } catch {
    return [];
  }
}

export const real = (path) => {
  try {
    return realpathSync(path);
  } catch {
    // A file or folder that is gone since: its nearest parent that is still there, with the rest as written.
    const parent = dirname(resolve(path));
    return parent === resolve(path) ? resolve(path) : join(real(parent), basename(resolve(path)));
  }
};
/** Whether `where` is the folder `root` or inside it, the same folder however it is spelled. */
export function inFolder(root, where) {
  if (typeof where !== 'string' || where === '') return false;
  const rel = relative(real(root), real(where));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** A path as the ledger keeps it: relative to the project when it is in it (through a link too), else whole. */
export function placeIn(root, path, base = root) {
  const whole = real(resolve(base, path));
  return inFolder(root, whole) ? relative(real(root), whole) : whole;
}

/**
 * What the owner typed in this folder or below it, in the order typed: in this session, or, where the session is not
 * known, in the session that was last typed in here. A request is often more than one message.
 */
export function heardIn(root, session) {
  const here = (file) => heardOf(file).filter((heard) => inFolder(root, heard.cwd));
  // This session's own words count from this folder, below it, or above it (a session opened in the folder that
  // holds the project); never from a folder beside it.
  if (safe(session)) return heardOf(heardFile(session)).filter((heard) => inFolder(root, heard.cwd) || (typeof heard.cwd === 'string' && heard.cwd !== '' && inFolder(heard.cwd, root)));
  let best = [];
  try {
    for (const entry of globSync('*.json', { cwd: heardDir() })) {
      const kept = here(join(heardDir(), entry));
      if (kept.length > 0 && (best.length === 0 || kept.at(-1).t > best.at(-1).t)) best = kept;
    }
  } catch {
    // nothing kept yet
  }
  return best;
}

// What the harness puts where the owner's message would be: a background task's report, a reminder, a command's
// echo, another session's note, a question one of the session's own agents sent it. Those are a tool's words, not
// the owner's. The hook is handed the text and nothing about who sent it, so the wrapper is all there is to go by.
export const NOT_THE_OWNER = /^\s*(<(task-notification|system-reminder|local-command-|command-(name|message|args)|bash-(input|stdout|stderr)|teammate-message|agent-message|cross-session-message|channel)|Another Claude session sent a message:|\[Request interrupted by user|\[SYSTEM NOTIFICATION)/;

// The owner's own words sit in two kinds of row: a prompt they sent, and a message they typed while the session was
// busy, which Claude Code hands to the session as a queued command. Anything else in a record is not theirs.
// A message may come with parts an editor or the harness put beside the words: a file that is open, a reminder.
const PUT_BESIDE = /^\s*<(ide_[a-z_]+|system-reminder)>[\s\S]*<\/\1>\s*$/;
function typedText(record) {
  const textOf = (content) => (typeof content === 'string' ? content : Array.isArray(content) ? content.filter((part) => part?.type === 'text' && !PUT_BESIDE.test(part.text)).map((part) => part.text).join('\n') : '');
  if (record?.type === 'attachment') {
    const queued = record.attachment;
    if (queued?.type !== 'queued_command' || (queued.commandMode ?? 'prompt') !== 'prompt' || (queued.origin?.kind ?? 'human') !== 'human') return null;
    return textOf(queued.prompt);
  }
  if (record?.type !== 'user' || record.isMeta || record.isCompactSummary || record.toolUseResult != null || (record.origin?.kind ?? 'human') !== 'human') return null;
  const content = record.message?.content;
  if (Array.isArray(content) && content.some((part) => part?.type === 'tool_result')) return null;
  return textOf(content);
}

// Where a person types to Claude Code. A session opened anywhere else was opened by a program, and a prompt a program
// sent is the program's, whoever it serves. An editor may send what a person typed in the same way: such a row says
// that a person is where it came from.
export const TYPED_AT = new Set(['cli', 'claude-vscode', 'claude-desktop', 'claude-desktop-3p', 'ssh-remote']);
const isByProgram = ({ entrypoint, promptSource, turnOrigin, origin, attachment }) => (origin ?? attachment?.origin)?.kind !== 'human' && (['sdk', 'system'].includes(promptSource) || turnOrigin === 'sdk' || (entrypoint != null && !TYPED_AT.has(entrypoint)));

/**
 * Each message a person typed, read from a Claude Code session's own record (its .jsonl), with the folder it was
 * typed in: no tool's result, no summary the harness wrote. A command they typed counts with what they typed after it.
 */
export function* typedRows(log) {
  for (const row of String(log).split('\n')) {
    let record;
    try {
      record = JSON.parse(row);
    } catch {
      continue;
    }
    let text = record?.isSidechain ? null : typedText(record);
    if (text === null) continue;
    const command = text.match(/<command-name>(\/[^<\s]+)<\/command-name>/);
    if (command) {
      const after = text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim() ?? '';
      if (after === '') continue;
      text = `${command[1]} ${after}`;
    } else if (NOT_THE_OWNER.test(text)) continue;
    const heardAt = [record.attachment?.timestamp, record.timestamp].find((at) => !Number.isNaN(Date.parse(at)));
    if (text.trim() === '' || heardAt === undefined) continue;
    yield { text, heardAt, from: typeof record.sessionId === 'string' ? record.sessionId : null, cwd: record.cwd, byProgram: isByProgram(record) };
  }
}

/**
 * What the owner typed where this work is, and nothing typed in another folder. A work that began before this folder
 * had a ledger has the owner's words only in the session's record.
 */
export function typedIn(log, root) {
  const typed = [];
  let elsewhere = 0;
  let programs = 0;
  for (const { cwd, byProgram, ...said } of typedRows(log)) {
    if (byProgram) programs += 1;
    else if (!inFolder(root, cwd)) elsewhere += 1;
    else if (typed.at(-1)?.text !== said.text) typed.push(said); // the record holds a typed command twice
  }
  return { typed, elsewhere, byProgram: programs };
}

function humanPromptText(record) {
  if (record?.isSidechain) return null;
  const raw = typedText(record);
  if (raw === null) return null;
  const command = raw.match(/<command-name>(\/[^<\s]+)<\/command-name>/);
  if (command) {
    const after = raw.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim() ?? '';
    return after === '' ? null : `${command[1]} ${after}`;
  }
  if (NOT_THE_OWNER.test(raw) || /^\s*Stop hook feedback:/i.test(raw)) return null;
  return raw.trim() === '' ? null : raw;
}

function assistantTextsOf(record) {
  if (record?.isSidechain || record?.message?.role !== 'assistant') return [];
  const content = record.message.content;
  if (typeof content === 'string') return content.trim() === '' ? [] : [content.trim()];
  if (!Array.isArray(content)) return [];
  return content.filter((part) => part?.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '').map((part) => part.text.trim());
}

/**
 * Reads the tail of a Claude Code session transcript and collects the assistant text shown since the previous
 * human prompt, capped to the last `CONTEXT_MAX_CHARS` characters. Always fails open and returns null on error.
 */
export function lastAssistantContext(transcriptPath, currentPrompt = '') {
  if (typeof transcriptPath !== 'string' || transcriptPath.trim() === '') return null;
  let raw = '';
  let fd = null;
  try {
    const size = statSync(transcriptPath).size;
    if (size <= 0) return null;
    const offset = Math.max(0, size - CONTEXT_TAIL_BYTES);
    const length = size - offset;
    const buf = Buffer.allocUnsafe(length);
    fd = openSync(transcriptPath, 'r');
    const readBytes = readSync(fd, buf, 0, length, offset);
    raw = buf.subarray(0, readBytes).toString('utf8');
    if (offset > 0) {
      const nl = raw.indexOf('\n');
      if (nl === -1) return null;
      raw = raw.slice(nl + 1);
    }
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
  const rows = raw.split('\n');
  const trimmedCurrent = String(currentPrompt ?? '').trim();
  const chunks = [];
  let skippedCurrent = false;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i].trim();
    if (row === '') continue;
    let record;
    try {
      record = JSON.parse(row);
    } catch {
      continue;
    }
    if (record?.type === 'system' && record?.subtype === 'compact_boundary') break;
    const human = humanPromptText(record);
    if (human !== null) {
      if (chunks.length === 0 && !skippedCurrent && trimmedCurrent !== '' && human.trim() === trimmedCurrent) {
        skippedCurrent = true;
        continue;
      }
      break;
    }
    const texts = assistantTextsOf(record);
    for (let j = texts.length - 1; j >= 0; j -= 1) {
      if (chunks.at(-1) !== texts[j]) chunks.push(texts[j]);
    }
  }
  if (chunks.length === 0) return null;
  const joined = chunks.reverse().join('\n\n').trim();
  if (joined === '') return null;
  if (joined.length <= CONTEXT_MAX_CHARS) return { by: 'assistant', text: joined };
  return { by: 'assistant', text: joined.slice(-CONTEXT_MAX_CHARS), truncated: true, totalLength: joined.length };
}


// ---------------------------------------------------------------------------------------------------------------
// Where the work is

const DO = 'do'; // the session can move it: run the gate, call the judge, mend what is wrong
const OWNER = 'owner'; // only words the owner types can move it
const CANNOT = 'cannot'; // somebody tried to look and could not
const LATER = 'later'; // the last look: it waits while anything else still blocks

/**
 * What stands for a line at one version of the work. A judge that found the sentence false of this version is not
 * overruled by another look at the same version: a pass has to be of work that changed. The owner's own word on the
 * version, said in this work (since `from`), stands over whatever a judge says of it. Their word from an earlier
 * work stands until a judge of this work finds that version false. Otherwise the last look counts.
 */
function standing(mine, hash, from) {
  const here = mine.filter((record) => record.hash === hash);
  const owner = here.findLast((record) => record.by === 'owner');
  if (owner && owner.t >= from) return owner;
  const judged = owner ? here.filter((record) => record.t >= from) : here;
  return judged.findLast((record) => record.by === 'judge' && record.result === 'fail') ?? owner ?? here.at(-1) ?? null;
}

const nothing = (hash) => /(^|\.)none$/.test(String(hash));

/**
 * A check line's unbroken chain of failures in this work's records, counted back from the last: how many runs failed
 * without the session changing what the line looks at between them, and the oldest version in the chain (for
 * `view.at`). Each failing run's `was` links back to the version left by the run before it, so a check that rewrites
 * its own output still forms one chain. A pass, a run that could not be made, a change made between runs, or the
 * owner's word on the line or on the list ends it.
 */
export function failChain(since, line) {
  let fails = 0;
  let base = line.hash;
  for (let at = since.length - 1; at >= 0; at -= 1) {
    const record = since[at];
    if (record.type === 'musts' || (record.type === 'again' && record.key === line.key)) break;
    if (record.type !== 'result' || record.key !== line.key) continue;
    if (record.result !== 'fail' || record.hash !== base) break;
    fails += 1;
    base = record.was ?? record.hash;
  }
  return { fails, base };
}

/**
 * How many versions of the work a judge found a line false of, since the line last passed, since the owner last
 * spoke to it (to keep looking, or to let it through), or since this work began; and when that came to as many as a
 * line is looked at. A judge's pass counts as the line passing when it was of the version the line was at, and no
 * judge found that version false. A look at nothing (no file to look at yet) is not counted either way. `mine` is
 * the line's results as its state is read from. `reached` is how many times, since this work began, the count came
 * to as many as a line is looked at.
 */
export function failedVersions(records, key, mine) {
  let rows = [];
  for (const record of records) {
    if (record.type === 'start') rows = [];
    else if (record.key === key && (record.type === 'result' || record.type === 'again')) rows.push(record);
  }
  const refuted = (hash) => mine.some((record) => record.hash === hash && record.by === 'judge' && record.result === 'fail');
  let seen = new Set();
  let since = null;
  let reached = 0;
  for (const record of rows) {
    const passed = record.result === 'pass' && (record.by === 'owner' || (!record.late && !nothing(record.hash) && !refuted(record.hash)));
    if (record.type === 'again' || passed) {
      seen = new Set();
      since = null;
    } else if (record.by === 'judge' && record.result === 'fail' && !nothing(record.hash)) {
      seen.add(record.hash);
      if (seen.size >= LOOKS && since === null) {
        since = record.t;
        reached += 1;
      }
    }
  }
  return { looks: seen.size, since, reached };
}

export function stopFingerprint(mine, held) {
  return {
    sig: sha([...mine.map((line) => `${line.key}:${line.state}${line.stall ? ':stall' : ''}`), ...held.map((line) => `${line.key}:looks`)].sort().join('\n')).slice(0, 12),
    at: sha(mine.map((line) => `${line.key}@${line.key === ASKED.key ? line.filesHash : line.base ?? line.hash ?? ''}`).sort().join('\n')).slice(0, 12),
  };
}

export function circlingFor(ours, sig) {
  const tells = ours.filter((record) => record.type === 'told');
  let same = 0;
  while (same < tells.length && tells.at(-1 - same).sig === sig) same += 1;
  if (same >= STALL_TELLS) {
    const first = tells.at(-same).t;
    if (!ours.some((record) => record.type === 'result' && record.result === 'pass' && record.t >= first)) return { tells: same };
  }
  return null;
}

/**
 * Everything the commands and the hook say comes from this. Nothing is stored about "the current stage": what
 * blocks is worked out, each time, from the lifecycle file, the ledger and the files as they are now.
 */
export function look(root) {
  const file = join(root, '.sz', 'lifecycle.md');
  if (!existsSync(file)) return { root, status: 'none' };
  recallReads(root);
  const life = parse(readFileSync(file, 'utf8'));
  const { records, unread } = readLedger(root);
  const view = { root, life, records, unread, errors: life.errors };
  const memo = newMemo();

  const lastOf = (type) => records.findLastIndex((record) => record.type === type);
  const started = lastOf('start');
  view.open = started !== -1 && lastOf('done') < started;
  view.source = started === -1 ? null : records[started].source ?? null;
  // In the order they were typed: words taken in from an earlier session's record are older than the row they sit in.
  const typedAt = (said) => Date.parse(said.heardAt ?? said.t);
  // A row an older engine kept from one of the session's own agents is in the ledger for good, and is not read.
  view.words = view.open ? records.slice(started).filter((record) => record.type === 'said' && typeof record.text === 'string' && !NOT_THE_OWNER.test(record.text)).sort((one, other) => typedAt(one) - typedAt(other)) : [];
  // What the session was last told when it tried to stop: which list, and for which version of the work.
  view.told = view.open ? records.slice(started).findLast((record) => record.type === 'told') ?? null : null;

  view.stages = life.stages.map((stage) => {
    const tracked = filesOf(root, stage.artifact, memo);
    const extra = declaredBuildFiles(root, stage.artifact, memo);
    const files = extra.length === 0 ? tracked : [...new Set([...tracked, ...extra])].sort();
    const hash = hashOf(root, files, memo);
    const onDisk = files.length > 0 ? files : specificDiskFiles(root, stage.artifact, memo);
    const diskHash = files.length > 0 ? hash : hashOf(root, onDisk, memo);
    return { ...stage, files, hash, seen: onDisk.length, diskHash };
  });
  const stageOf = (stageId) => view.stages.find((stage) => stage.id === stageId);
  const has = (stageId) => {
    const stage = stageOf(stageId);
    return stage.files.length > 0 || stage.seen > 0;
  };
  // A stage this work has made or changed. What was already here when the work started, and nobody has looked at
  // under this line, is not this work's to answer for: the owner's request says how much of the path is taken.
  const before = started === -1 ? null : records[started].stages ?? null;
  const onDiskBefore = started === -1 ? null : records[started].disk ?? null;
  const touched = (stageId) => !before || before[stageId] !== stageOf(stageId).hash || (onDiskBefore !== null && onDiskBefore[stageId] !== stageOf(stageId).diskHash);

  const results = records.filter((record) => record.type === 'result');
  // When this work began: a word the owner said of a version before then is of an earlier work.
  const from = started >= 0 ? records[started].t : '';
  // This work's records: what was looked at and told since it began.
  const ours = view.open ? records.slice(started) : [];
  const hasAgainAfter = (key, t) => ours.some((record) => record.type === 'again' && record.key === key && record.t > t);
  view.lines = life.lines.map((line) => {
    const { files, ignored } = lineTarget(root, life, line, memo);
    const hash = hashOf(root, files, memo);
    const mine = results.filter((record) => record.key === line.key);
    const valid = standing(mine, hash, from);
    const last = mine.at(-1) ?? null;
    const state = valid ? valid.result : last ? 'stale' : 'unseen';
    const blocks = line.force === 'must' && (line.stage === null || (has(line.stage) && (touched(line.stage) || last !== null)));
    const { looks, since } = line.kind === 'judge' ? failedVersions(records, line.key, mine) : { looks: 0, since: null };
    const chain = line.kind === 'check' ? failChain(ours, { key: line.key, hash }) : { fails: 0, base: hash };
    const stall = chain.fails >= STALL_FAILS ? { fails: chain.fails } : null;
    const waived = line.kind === 'judge' && state === 'stale' && last?.by === 'owner' && last.result === 'pass' && last.t >= from && !hasAgainAfter(line.key, last.t);
    return { ...line, files, ignored, hash, base: chain.base, state, valid, last, blocks, looks, capped: state !== 'pass' && looks >= LOOKS, heldSince: since, stall, waived };
  });

  // What the owner entrusted in this work: judged from their words and the work itself.
  const wordsHash = view.words.length === 0 ? 'none' : sha(view.words.map((said) => said.text).join('\n\0\n')).slice(0, 12);
  const lastAsked = view.open ? records.slice(started).findLast((record) => record.type === 'result' && record.key === ASKED.key) ?? null : null;
  const askedFiles = workFiles(root, life, lastAsked?.saw ?? [], memo);
  const askedFilesHash = hashOf(root, askedFiles, memo);
  const askedHash = `${wordsHash}.${askedFilesHash}`;
  const askedMine = view.open ? records.slice(started).filter((record) => record.type === 'result' && record.key === ASKED.key) : [];
  const askedValid = standing(askedMine, askedHash, from);
  const askedLooks = failedVersions(records, ASKED.key, askedMine);
  const askedState = askedValid ? askedValid.result : lastAsked ? 'stale' : 'unseen';
  const askedWaived = askedState === 'stale' && lastAsked?.by === 'owner' && lastAsked.result === 'pass' && lastAsked.t >= from && !hasAgainAfter(ASKED.key, lastAsked.t);
  view.asked = {
    ...ASKED,
    force: 'must',
    blocks: view.open,
    files: askedFiles,
    hash: askedHash,
    // The version a judge names: the owner's words and the files as they are when it starts to look.
    at: askedHash,
    wordsHash,
    filesHash: askedFilesHash,
    last: lastAsked,
    valid: askedValid,
    state: askedState,
    looks: askedLooks.looks,
    capped: askedValid?.result !== 'pass' && askedLooks.looks >= LOOKS,
    heldSince: askedLooks.since,
    waived: askedWaived,
  };

  // The blocking lines the owner last confirmed, against the ones in the file now.
  const confirmed = records.findLast((record) => Array.isArray(record.baseline))?.baseline ?? null;
  const now = baselineOf(life);
  view.baseline = now;
  view.mustChange = null;
  if (confirmed) {
    const removed = confirmed.filter((old) => !now.some((line) => line.sig === old.sig));
    const added = now.filter((line) => !confirmed.some((old) => old.sig === line.sig));
    if (removed.length + added.length > 0) view.mustChange = { removed, added };
  }

  view.blocking = [];
  if (view.open) {
    // What the owner entrusted is the last look. While a line still waits for the session or for the owner, the work
    // is not whole and a look could only say so: it is not yet the session's to do, and a session that waits for the
    // owner is not held for it. A line nobody had the means to look at does not make it wait: the work is as whole
    // as it can be made here. A look of this version that found something missing is the session's to mend. Once it has
    // been looked at in this work, a mended version is looked at once and not three times in a row: where all that is
    // left are lines a judge has passed in an earlier version, they and it go together, whatever their stage. Beside a
    // line last seen failing it would only use up its looks.
    const open = view.lines.filter((line) => line.blocks && line.state !== 'pass' && line.state !== 'cannot');
    const together = lastAsked !== null && open.every((line) => line.kind === 'judge' && line.state === 'stale' && line.last?.result === 'pass');
    const more = (open.length > 0 && !together) || view.mustChange !== null || life.errors.length > 0;
    // While an earlier touched stage still has an open blocking line, later stages still block completion (`blocks: true`)
    // but wait as `later` instead of pulling the session ahead before the earlier stage passes. Untouched earlier stages
    // do not block, so skipping stages stays free.
    const stageIndex = new Map(life.stages.map((stage, idx) => [stage.id, idx]));
    const earliestOpenStage = view.lines.reduce((min, line) => {
      if (!line.blocks || line.stage == null || line.state === 'pass' || line.state === 'cannot') return min;
      const idx = stageIndex.get(line.stage);
      return idx < min ? idx : min;
    }, Infinity);
    for (const line of [...view.lines, view.asked]) {
      if (!line.blocks || line.state === 'pass') continue;
      let who = DO;
      if (line.state === 'cannot') who = CANNOT;
      else if (line.key === ASKED.key && view.words.length === 0) who = OWNER;
      else if (line.key === ASKED.key && line.state !== 'fail' && more) who = LATER;
      // Looked at as often as a line is looked at without the owner: whether to go on looking is theirs to say.
      else if (line.capped) who = OWNER;
      else if (line.kind === 'ask' && line.state !== 'fail' && line.files.length > 0) who = OWNER;
      else if (line.stage != null && line.state !== 'fail' && !together && stageIndex.get(line.stage) > earliestOpenStage) who = LATER;
      view.blocking.push({ ...line, who });
    }
    if (view.mustChange) view.blocking.push({ ...MUSTS, state: 'changed', who: OWNER, files: [], blocks: true });
    if (life.errors.length > 0) view.blocking.push({ ...FORMAT, state: 'fail', who: DO, files: [], blocks: true, last: null, valid: null });
  }
  view.status = !view.open
    ? started === -1
      ? 'none'
      : 'closed'
    : view.blocking.length === 0
        ? 'done'
        : view.blocking.some((line) => line.who === DO)
          ? 'going'
          : 'stopped';
  // The list that is the session's to do, and the version of the work it is about. A telling is of a version, as a
  // look is: the same list over changed work is no longer what the session was told. What the owner said since is
  // not a new version of the work.
  const mine = view.blocking.filter((line) => line.who === DO);
  // A line that has reached its looks is said once too: the session has to put it to the owner.
  const held = view.blocking.filter((line) => line.capped && line.who === OWNER);
  // A line running in place is a new thing to say: once, and again when it has stopped and started again.
  const { sig, at } = stopFingerprint(mine, held);
  view.sig = sig;
  view.at = at;
  // The same list told again and again over changing work, with nothing passing between: shown, never part of the list.
  view.circling = circlingFor(ours, view.sig);
  return view;
}

// ---------------------------------------------------------------------------------------------------------------
// What the engine says

const STATE = {
  pass: '통과',
  fail: '통과 못 함',
  cannot: '확인 못 함',
  unseen: '본 적 없음',
  stale: '이전 버전에서 봄',
  changed: '주인 확인 없이 바뀜',
};
const STATUS = { none: '시작 안 함', closed: '완료 (진행 중인 일 없음)', done: '완료', going: '진행 중', stopped: '멈춤' };

const two = (number) => String(number).padStart(2, '0');
const when = (iso) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : `${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
};
const clip = (text, most = 160) => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > most ? `${flat.slice(0, most - 1)}…` : flat;
};

// A long paste is said once, not every time the status is asked for: the ledger keeps the whole of it.
const LONG = 2000;
const shown = (said) =>
  said.text.length <= LONG
    ? JSON.stringify(said.text)
    : `${JSON.stringify(`${said.text.slice(0, LONG)}…`)} (${said.text.length}자 가운데 앞 ${LONG}자. 전체는 .sz/ledger.jsonl 에서 heardAt 이 ${said.heardAt ?? said.t} 인 said 줄의 text)`;

const contextNote = (said) => {
  const ctx = validContext(said.context);
  if (!ctx) return '';
  const len = ctx.truncated && Number.isInteger(ctx.totalLength) ? `${ctx.totalLength}자 가운데 뒤 ${ctx.text.length}자` : `${ctx.text.length}자`;
  return `  (직전 세션 발화 ${len}: .sz/ledger.jsonl heardAt ${said.heardAt ?? said.t} 의 context — 주인의 말 아님)`;
};

function stateWords(line) {
  if (line.state === 'stale') return `${STATE.stale}(그때 ${STATE[line.last.result]})`;
  // A judge line the owner let through in their own words is not a line a judge found true.
  if (line.state === 'pass' && line.kind === 'judge' && line.valid?.by === 'owner') return LET_THROUGH;
  return STATE[line.state];
}

const LET_THROUGH = '주인이 넘김';
const WEIGHT = { blocks: '막는 것', noted: '넘긴 것' };

/** What the look a line's state comes from found, every one of them: this is the list the work is mended from. */
function foundOf(line) {
  const found = (line.valid ?? line.last)?.findings;
  return Array.isArray(found) ? found : [];
}
function foundRows(line, indent, fold = false) {
  const found = foundOf(line);
  const out = [];
  for (const weight of WEIGHTS) {
    const these = found.filter((one) => one.weight === weight);
    if (these.length === 0) continue;
    // Folded: what a passed line handed on is counted, not listed. What blocks is always listed.
    if (fold && weight === 'noted' && line.state === 'pass') {
      out.push(`${indent}${WEIGHT[weight]} ${these.length}건 · \`sz status\` 로 상세 보기`);
      continue;
    }
    out.push(`${indent}${WEIGHT[weight]} ${these.length}`);
    for (const one of these) out.push(`${indent}  - ${one.where ? `${clip(one.where, 200)} — ` : ''}${clip(one.what, 600)}`);
  }
  return out;
}
const foundCount = (line) => {
  const found = foundOf(line);
  if (found.length === 0) return '';
  return WEIGHTS.map((weight) => [weight, found.filter((one) => one.weight === weight).length]).filter(([, count]) => count > 0).map(([weight, count]) => `${WEIGHT[weight]} ${count}`).join(' · ');
};
/** Said under a judge line that has been looked at as often as a line is looked at without the owner. */
const heldWords = (line) => `서로 다른 버전 ${line.looks}개를 잇달아 봤고 모두 통과하지 못했다. 판정자를 더 부르지 않는다. 마지막 판정이 찾은 것을 주인에게 그대로 보여 주고 묻는다. 주인이 친 말이 있은 뒤에 붙인다: 더 보라고 했으면 \`sz answer no ${line.id}\`, 이대로 넘기라고 했으면 \`sz answer yes ${line.id}\``;

/**
 * Which judge lines a judge may be sent to now, for `sz judge` and for the hook before a judge is started. A line that
 * has had its looks waits for the owner: named among others, it stops the call, and the rest are to be named again
 * without it. Named none, a judge takes what is the session's to have looked at now, and is stopped only when all of
 * that waits for the owner.
 */
export function judgeTargets(view, named) {
  const open = named.length > 0 ? named : view.blocking.filter((line) => line.kind === 'judge' && (line.who === DO || (line.who === OWNER && line.capped)));
  const held = open.filter((line) => line.capped);
  const free = open.filter((line) => !line.capped);
  if (held.length === 0 || (named.length === 0 && free.length > 0)) return { targets: free, refusal: null };
  const again = free.length > 0 ? `\n다른 줄은 그 id 만 주어 다시 부른다: ${free.map((line) => line.id).join(', ')}` : '';
  return { targets: [], refusal: `판정자를 부르지 않았다.\n${held.map((line) => `  ${line.id}: ${heldWords(line)}`).join('\n')}${again}` };
}

/** What made a record: the command and the end of its output, the judge's reason, or the owner's own words. */
function because(record) {
  if (!record) return '';
  if (record.by === 'owner') return ` — 주인 ${when(record.saidAt)}: "${clip(record.words, 120)}"`;
  if (record.by === 'gate') return ` — ${record.exit === null ? '실행 못 함' : `exit ${record.exit}`}${record.out ? `: ${clip(record.out, 120)}` : ''}`;
  const who = record.runner ? `[${record.runner}${record.model ? ` ${record.model}` : ''}] ` : '';
  // Why a line did not pass is what it is mended from, and is said whole.
  return record.why || who ? ` — ${who}${clip(record.why, record.result === 'pass' ? 160 : Infinity)}` : '';
}

function lineRow(line) {
  const what = line.kind === 'check' ? `check \`${line.text}\`` : `${line.kind} ${line.text}`;
  const at = line.kind === 'judge' ? ` @${line.key === ASKED.key ? line.at : line.hash}` : '';
  return `${stateWords(line)} · ${line.id}${at} · ${what}${because(line.valid ?? line.last)}`;
}

function refPath(view, ref) {
  if (isAbsolute(ref)) return ref;
  if (existsSync(join(view.root, ref))) return ref;
  const beside = view.source ? join(dirname(view.source), ref) : null;
  return beside && existsSync(beside) ? beside : `${ref} (없음)`;
}

function mustChangeRows(change) {
  return [...change.removed.map((line) => `    빠짐: ${line.kind} ${line.text} (on ${line.on}; ${line.scope})`), ...change.added.map((line) => `    더해짐: ${line.kind} ${line.text} (on ${line.on}; ${line.scope})`)];
}

// How many of the owner's words the status shows by default, and in front of a new or compacted session.
export const WORDS_SHOWN = 10;
export const WORDS_SHOWN_COMPACT = 5;

/**
 * The whole picture: for the session, for the judge, and for the owner. `ids` narrows it to those lines (and to the
 * owner's words when `asked` is among them); `allWords` shows every word the owner typed; `compact` is for the
 * session-start hook: fewer words, and what a passed line handed on counted instead of listed.
 */
export function renderStatus(view, { ids = null, allWords = false, compact = false } = {}) {
  if (view.status === 'none' && !view.life) return 'sz: 이 폴더에는 시작한 일이 없다. `sz list` 가 고를 수 있는 절차를 보여 주고, `sz start <이름>` 이 시작한다.';
  const { life } = view;
  const out = [`sz · ${life.name} · ${STATUS[view.status]}`];
  if (life.about) out.push(life.about);
  for (const error of view.errors) out.push(`형식 오류 ${error.line}번 줄: ${error.message}`);
  if (view.unread > 0) out.push(`장부에서 읽지 못한 줄: ${view.unread}`);

  const ignoredNote = (line) => (line.ignored && line.globs
    ? `이 줄이 보는 경로가 모두 프로젝트의 무시 목록에 있다: \`${line.globs.join(', ')}\` — 보는 경로가 모두 무시 목록일 때는 디스크 파일 내용으로 버전을 따르지만 git 에 기록되지 않는 경로다(추적 파일과 섞이면 무시된 쪽은 버전에 들지 않는다). 검사가 쓰는 파일이 검사 대상이 아니면 \`on:\` 을 좁힌다.`
    : null);
  const only = Array.isArray(ids) && ids.length > 0 ? new Set(ids) : null;
  const picked = (line) => !only || only.has(line.id);
  const blocking = [...view.lines.filter((line) => line.blocks), ...(view.open ? [view.asked] : [])].filter(picked);
  const namedOther = only ? view.lines.filter((line) => !line.blocks && only.has(line.id)) : [];
  if (!only || blocking.length > 0 || namedOther.length === 0) {
    out.push('', '완료를 막는 것');
    if (blocking.length === 0 && (only || !view.mustChange)) out.push('  (없음)');
    for (const line of blocking) {
      out.push(`  ${lineRow(line)}`, ...foundRows(line, '    ', compact));
      if (view.blocking.some((left) => left.key === line.key && left.who === LATER)) out.push(`    ${laterWords(line)}`);
      if (view.blocking.some((left) => left.key === line.key && left.capped && left.who === OWNER)) out.push(`    ${heldWords(line)}`);
      if (line.stall) out.push(`    ${stallWords(line)}`);
      const note = ignoredNote(line);
      if (note) out.push(`    ${note}`);
    }
    if (view.circling && !only) out.push(`  ${circlingWords(view)}`);
    if (view.mustChange && !only) out.push(`  ${STATE.changed} · ${MUSTS.id} · 필수 목록이 주인이 마지막으로 확인한 것과 다르다`, ...mustChangeRows(view.mustChange));
  }

  if (only) {
    if (namedOther.length > 0) out.push('', '지정한 줄 (완료를 막지 않음)');
    for (const line of namedOther) {
      out.push(`  ${lineRow(line)}`, ...foundRows(line, '    ', compact));
      if (line.capped) out.push(`    ${heldWords(line)}`);
      if (line.stall) out.push(`    ${stallWords(line)}`);
      const note = ignoredNote(line);
      if (note) out.push(`    ${note}`);
    }
    if (only.has(ASKED.id) || allWords) out.push(...wordsRows(view, Infinity));
    return out.join('\n');
  }

  out.push('', '권장 경로 (순서와 범위는 일에 맞게 고른다)');
  for (const stage of view.stages) {
    const shown = stage.files.length > 0 ? `있음(${stage.files.length})` : stage.seen > 0 ? `있음(${stage.seen}, 무시됨)` : '없음';
    out.push(`  ${stage.id} · ${shown} · ${stage.artifact.join(', ')} · ${stage.goal}`);
    for (const line of view.lines.filter((one) => one.stage === stage.id && !one.blocks)) out.push(`      ${line.force === 'must' ? '(이 단계를 만들거나 바꾸면 필수) ' : ''}${lineRow(line)}`);
    if (stage.refs.length > 0) out.push(`      refs: ${stage.refs.map((ref) => refPath(view, ref)).join(', ')}`);
  }

  // A line that passed with something handed on is shown here too: what was handed on is for whoever makes next.
  const seen = view.lines.filter((line) => !line.blocks && line.last && (line.state !== 'pass' || foundOf(line).length > 0));
  if (seen.length > 0) {
    out.push('', '관찰 (권장 줄의 결과. 완료를 막지 않는다)');
    for (const line of seen) {
      const label = line.state === 'stale' ? (line.last.result === 'fail' ? '고쳤지만 다시 안 봄' : '이전 버전에서만 봄') : line.state === 'fail' ? '지금 버전에서 통과 못 함' : stateWords(line);
      out.push(`  ${label} · ${line.id} · ${line.kind === 'check' ? `\`${line.text}\`` : line.text}${because(line.valid ?? line.last)}`, ...foundRows(line, '    ', compact));
      if (line.capped) out.push(`    ${heldWords(line)}`);
      if (line.stall) out.push(`    ${stallWords(line)}`);
    }
  }

  out.push(...wordsRows(view, allWords ? Infinity : compact ? WORDS_SHOWN_COMPACT : WORDS_SHOWN));
  return out.join('\n');
}

/** One thing the owner entrusted, as a judge saw it. What is missing is what the work is mended from, and is said whole. */
function itemRow(item) {
  const most = item.result === 'present' ? 100 : Infinity;
  return `${clip(item.item, most)}${item.where ? ` — ${clip(item.where, most)}` : ''}`;
}

/** The owner's words in this work, the last `most` of them. */
function saidRows(view, most) {
  const out = ['', '주인이 이번 일에 한 말 (친 그대로. 훅이 받아 적었고, "기록에서"는 sz 를 시작하기 전 세션의 기록에서 가져온 것)'];
  if (view.words.length === 0) out.push('  (없음)');
  const left = Math.max(0, view.words.length - most);
  if (left > 0) out.push(`  앞 ${left}개 생략 · 전체는 \`sz status --words\``);
  for (const said of view.words.slice(left)) out.push(`  ${when(said.heardAt ?? said.t)}${said.from ? ' 기록에서' : ''}  ${shown(said)}${contextNote(said)}`);
  return out;
}

/** The owner's words, and the last look at what they entrusted. */
function wordsRows(view, most) {
  if (!view.open) return [];
  const out = saidRows(view, most);
  const items = view.asked.last?.items;
  if (Array.isArray(items) && items.length > 0) {
    out.push('', `맡긴 일에 대한 마지막 판정 (${stateWords(view.asked)})`);
    for (const item of items) out.push(`  ${item.result} · ${itemRow(item)}`);
  }
  return out;
}

const stallWords = (line) => `정체: ${line.id} — 같은 버전으로 같은 명령이 ${line.stall.fails}번 실패했다. 명령이나 검사 대상을 바꾸거나, 주인에게 묻는다.`;
export const circlingWords = (view) => `같은 남은 목록으로 멈추려 한 것이 ${view.circling.tells}번이고, 그 사이 통과한 줄이 없다. 같은 방법을 되풀이하지 말고 방법을 바꾸거나, 무엇이 막혔는지 주인에게 말한다.`;
const LAST_LOOK = '마지막에 보는 줄이다. 다른 막는 줄이 모두 통과한 뒤에 본다';
const LATER_STAGE = '앞선 단계의 막는 줄이 통과한 뒤에 본다';
/** Who can still look at a line a judge had no means to look at. What codex's sandbox lacks, a judge outside it has. */
export const cannotWords = (id, runner) => [
  '판정자가 확인하지 못했다.',
  ...(runner === 'codex' ? ['앱 창이나 인터넷처럼 codex 의 샌드박스에 없는 것이 필요하면, 프로젝트에서 바로 보는 서브에이전트 `sz:judge` 에 이 줄의 id 만 주어 보게 한다.'] : []),
  `환경을 고쳐 \`sz judge ${id}\` 로 다시 보거나, 주인이 직접 확인하고 친 말이 있은 뒤에 \`sz answer yes ${id}\` 로 넘긴다`,
].join(' ');
const laterWords = (line) => (line.key === ASKED.key ? LAST_LOOK : LATER_STAGE);
const WHOLE = '맡긴 것이 작업물에 다 있다고 볼 때 `sz judge asked` 로 본다(Codex 를 못 쓸 때만 `sz:judge`). 빠진 것이 있으면 그것부터 만든다';
const HOW = {
  check: '`sz gate` 가 명령을 돌려서 적는다',
  judge: '이 줄이 보는 것을 다 만들었으면 id 를 주어 `sz judge <id>` 로 본다(Codex 를 못 쓸 때만 `sz:judge`). 만드는 중이면 부르지 않고, 판정자가 보는 동안에는 그 줄이 보는 파일을 고치지 않는다',
  ask: '주인이 친 말이 있어야 한다. 그 뒤 `sz answer yes|no <id>`',
};

/** What is left, grouped by who can move it. Used by the gate and by the hook when the session tries to stop. */
export function renderLeft(view) {
  const out = [];
  const group = (who, title) => {
    const lines = view.blocking.filter((line) => line.who === who);
    if (lines.length === 0) return;
    out.push(title);
    for (const line of lines) {
      if (line.key === MUSTS.key) out.push(`  ${STATE.changed} · ${MUSTS.id} · 필수 목록이 주인이 마지막으로 확인한 것과 다르다`, ...mustChangeRows(view.mustChange), '    주인이 이 변경을 말했다면 `sz answer yes musts`, 아니면 줄을 되돌린다');
      else if (line.key === ASKED.key && view.words.length === 0) out.push(`  ${lineRow(line)}`, '    주인이 이번 일에 친 말이 장부에 없다');
      else if (line.key === FORMAT.key) out.push(`  ${STATE.fail} · ${FORMAT.id} · ${FORMAT.text}`, ...view.errors.map((error) => `    ${error.line}번 줄: ${error.message}`));
      else {
        out.push(`  ${lineRow(line)}`);
        const found = foundCount(line);
        if (found) out.push(`    ${found} (\`sz status\` 가 하나씩 보여 준다)`);
        if (line.stall) out.push(`    ${stallWords(line)}`);
        if (who === DO) out.push(`    ${line.kind === 'ask' ? (line.files.length === 0 ? '주인이 볼 것이 아직 없다' : '주인이 아니라고 했다. 고친 뒤 다시 묻는다') : line.waived ? `이전 버전에서 주인이 넘긴 줄이다. \`sz judge ${line.id}\` 로 다시 보거나, 주인이 지금 버전을 보고 친 말이 있은 뒤에 \`sz answer yes ${line.id}\` 로 다시 넘긴다` : line.key === ASKED.key ? WHOLE : HOW[line.kind]}`);
        else if (who === OWNER) out.push(`    ${line.capped ? heldWords(line) : HOW.ask}`);
        else if (who === CANNOT && line.kind === 'judge') out.push(`    ${cannotWords(line.id, line.last?.runner)}`);
        else if (who === LATER) out.push(`    ${laterWords(line)}`);
      }
    }
  };
  group(DO, '세션이 할 수 있는 것');
  group(OWNER, '주인의 말이 필요한 것');
  group(CANNOT, '확인하지 못한 것');
  group(LATER, '다른 줄이 통과한 뒤에 볼 것');
  if (view.circling) out.push(circlingWords(view));
  return out.join('\n');
}

// A hook's text reaches the model whole up to 10,000 characters. Of a longer one it is given the first 2,000 and the
// name of a file: so it was in 140 real starts, and after 105 of them nothing opened the file or asked for the status.
const START_MAX = 9_800;
const START_WORDS_MAX = 3_000;
const START_NOTE = '(sz 가 이 폴더의 진행 중인 일을 줄여 알려 준 것이다. `sz status` 가 자세히 보여 준다.)';

/**
 * What a new or compacted session is told of an open work: the whole picture while that fits, and else what it cannot
 * go on without, in the order it matters: the owner's last words, what is left, what blocks, and only then the path.
 */
export function renderStart(view) {
  const whole = `${renderStatus(view, { compact: true })}\n\n${START_NOTE}`;
  if (whole.length <= START_MAX) return whole;

  const head = [`sz · ${view.life.name} · ${STATUS[view.status]}`, ''];
  let most = WORDS_SHOWN_COMPACT;
  while (most > 1 && saidRows(view, most).join('\n').length > START_WORDS_MAX) most -= 1;
  const tail = [...saidRows(view, most), '', START_NOTE];
  let room = START_MAX - [...head, ...tail].join('\n').length;
  const fit = (rows) => {
    const out = [];
    for (const [at, row] of rows.entries()) {
      const rest = `  … ${rows.length - at}줄 더 · \`sz status\``;
      if (row.length + rest.length + 2 > room) {
        out.push(rest);
        room = 0;
        break;
      }
      out.push(row);
      room -= row.length + 1;
    }
    return out;
  };
  const blocks = view.blocking.flatMap((line) => foundOf(line).filter((one) => one.weight === 'blocks').map((one) => `  ${line.id} · ${one.where ? `${one.where} — ` : ''}${one.what}`));
  const passed = view.lines.filter((line) => line.blocks && line.state === 'pass').map((line) => line.id);
  const refs = [...new Set(view.stages.flatMap((stage) => stage.refs.map((ref) => refPath(view, ref))))];
  const body = fit([
    ...renderLeft(view).split('\n'),
    ...(blocks.length > 0 ? ['', '마지막 판정이 찾은 막는 것', ...blocks] : []),
    ...(passed.length > 0 ? ['', `통과한 줄: ${passed.join(', ')}`] : []),
    '',
    `권장 경로: ${view.stages.map((stage) => `${stage.id} ${stage.files.length + stage.seen > 0 ? '있음' : '없음'}`).join(' · ')}`,
    ...(refs.length > 0 ? [`refs: ${refs.join(', ')}`] : []),
  ]);
  return [...head, ...body, ...tail].join('\n');
}

/** Said once, when everything that blocks has passed: what was skipped is part of the report. */
export function renderDone(view) {
  const out = [`sz · ${view.life.name} · 완료`];
  const passed = [...view.lines.filter((line) => line.blocks), view.asked];
  out.push(`필수 ${passed.length}줄 통과`);
  for (const line of passed) out.push(`  ${lineRow(line)}`, ...foundRows(line, '    '));
  // What the owner let through of what they had entrusted is said with the report, not left for them to recall.
  const left = view.asked.valid?.by === 'owner' ? (view.asked.valid.items ?? []).filter((item) => item.result !== 'present') : [];
  if (left.length > 0) out.push(`    맡긴 것 가운데 없는 채로 넘긴 것 ${left.length}`, ...left.map((item) => `      - ${itemRow(item)}`));
  const skipped = view.stages.filter((stage) => stage.files.length === 0 && stage.seen === 0).map((stage) => stage.id);
  if (skipped.length > 0) out.push(`만들지 않은 단계: ${skipped.join(', ')}`);
  const unseen = view.lines.filter((line) => !line.blocks && line.force === 'done' && line.state !== 'pass');
  if (unseen.length > 0) {
    out.push('통과로 확인되지 않은 권장 줄');
    for (const line of unseen) out.push(`  ${lineRow(line)}`);
  }
  return out.join('\n');
}

export { DO, OWNER, CANNOT, LATER, newestChange, sha };

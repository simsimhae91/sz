// sz: start · status · gate · judge · answer · heard · list. Nothing here writes a pass on the session's word: `gate`
// writes what a command's exit code said, `judge` runs an independent judge in a temporary copy and writes its verdict,
// `answer` writes the words the owner typed, as the hook kept them (to a line that asks them, and to a judge line that
// has had its looks), and `heard` takes in what they typed before the work had a ledger, from Claude Code's own record
// of the session.

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ASKED, LATER, LOOKS, MUSTS, append, baselineOf, filesOfLine, findRoot, forget, heardIn, look, newestChange, parse, renderDone, renderLeft, renderStatus, typedIn, validContext, versionOf } from './core.mjs';
import { judge } from './judge.mjs';
import { wait } from './notify.mjs';

const SHELF = join(dirname(fileURLToPath(import.meta.url)), '..', 'lifecycles');
const say = (text) => process.stdout.write(`${text}\n`);
const refuse = (text, code = 2) => {
  process.stderr.write(`${text}\n`);
  process.exit(code);
};

/** The lifecycles this plugin ships: every lower-case .md file on the shelf. */
function shelf() {
  let names = [];
  try {
    names = readdirSync(SHELF).filter((name) => /^[a-z0-9][a-z0-9-]*\.md$/.test(name));
  } catch {
    // an empty shelf
  }
  return names.sort().map((name) => ({ file: join(SHELF, name), life: parse(readFileSync(join(SHELF, name), 'utf8')) }));
}

function formatErrors(file, life) {
  return [`${file} 는 lifecycle 형식이 아니다:`, ...life.errors.map((error) => `  ${error.line}번 줄: ${error.message}`)].join('\n');
}

/** Closes the work when nothing blocks any more, and says so once with what was skipped. */
function closeIfDone(root) {
  const view = look(root);
  if (view.status !== 'done') return view;
  append(root, { type: 'done' });
  say(renderDone(view));
  return { ...view, closed: true };
}

function list() {
  const all = shelf();
  if (all.length === 0) return say(`절차가 없다: ${SHELF}`);
  say(`고를 수 있는 절차 (${SHELF})`);
  for (const { file, life } of all) {
    const broken = life.errors.length > 0 ? ' · 형식 오류' : '';
    say(`  ${basename(file, '.md')} · ${life.about || '(설명 없음)'}${broken}\n      runs: ${life.runs || '기록 없음'}`);
  }
  say('시작: `sz start <이름>` (형식: LIFECYCLE.md)');
}

function start(name) {
  const root = findRoot(process.cwd()) ?? process.cwd();
  const mine = join(root, '.sz', 'lifecycle.md');
  let source = null;
  if (name) {
    const given = existsSync(name) && name.endsWith('.md');
    source = given ? resolve(name) : join(SHELF, `${name}.md`);
    if (!existsSync(source)) refuse(`그런 절차가 없다: ${name}\n\`sz list\` 가 고를 수 있는 것을 보여 준다.`);
    const life = parse(readFileSync(source, 'utf8'));
    if (life.errors.length > 0) refuse(formatErrors(source, life));
    const had = existsSync(mine) ? readFileSync(mine, 'utf8') : null;
    const other = had === null || parse(had).name !== life.name;
    // A shelf name keeps the project's own copy. A path names a file of the owner's: what it says now is what they mean.
    const changed = !other && given && had !== readFileSync(source, 'utf8');
    if (changed && look(root).open) say(`진행 중인 일의 절차(.sz/lifecycle.md)가 ${name} 과 다르다. 진행 중인 것을 그대로 두었다.`);
    else if (other || changed) {
      mkdirSync(dirname(mine), { recursive: true });
      if (had !== null) {
        // The project may have changed its copy: it is set aside, never written over.
        const aside = join(dirname(mine), `lifecycle.${new Date().toISOString().replace(/[-:.]/g, '')}.md`);
        renameSync(mine, aside);
        say(`이 프로젝트가 쓰던 절차를 옮겨 두었다: ${relative(root, aside)}`);
      }
      copyFileSync(source, mine);
    }
  } else if (!existsSync(mine)) refuse('이 폴더에는 시작한 절차가 없다. `sz start <이름>` 으로 시작한다 (`sz list`).');

  const life = parse(readFileSync(mine, 'utf8'));
  if (life.errors.length > 0) refuse(formatErrors(mine, life));
  const before = look(root);
  if (!before.open) {
    const first = !before.records.some((record) => Array.isArray(record.baseline));
    // What each stage's artifact was when this work began: a stage's must lines are this work's to answer for
    // once it makes or changes that artifact.
    const stages = Object.fromEntries(before.stages.map((stage) => [stage.id, stage.hash]));
    const disk = Object.fromEntries(before.stages.map((stage) => [stage.id, stage.diskHash]));
    append(root, { type: 'start', lifecycle: life.name, source: source ?? before.source, stages, disk, ...(first ? { baseline: baselineOf(life) } : {}) });
    // The words that asked for this work were typed before the work existed, often in more than one message. The hook
    // kept them; those typed since the ledger last moved, and not in it already, go in here in the order typed.
    const since = before.records.at(-1)?.t ?? '';
    const known = new Set(before.records.filter((record) => record.type === 'said').map((record) => `${record.heardAt}\n${record.text}`));
    for (const heard of heardIn(root, process.env.CLAUDE_CODE_SESSION_ID)) {
      if (heard.t > since && !known.has(`${heard.t}\n${heard.text}`)) {
        const context = validContext(heard.context);
        append(root, { type: 'said', text: heard.text, heardAt: heard.t, ...(context ? { context } : {}) });
      }
    }
  }
  say(renderStatus(look(root)));
}

function status(argv) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { words: { type: 'boolean' }, all: { type: 'boolean' }, id: { type: 'string', multiple: true } } }));
  } catch (err) {
    refuse(`인자를 읽지 못했다: ${err.message}\n쓰는 법: sz status [--words] [<id> …]`);
  }
  const ids = [...new Set([...(values.id ?? []), ...positionals].map((id) => id.trim()).filter(Boolean))];
  const root = findRoot(process.cwd());
  const view = root ? look(root) : { status: 'none' };
  if (ids.length > 0 && view.life) {
    const known = new Set([...view.lines.map((line) => line.id), ASKED.id]);
    const unknown = ids.filter((id) => !known.has(id));
    if (unknown.length > 0) refuse(`그런 줄이 없다: ${unknown.join(', ')}`);
  }
  say(renderStatus(view, { ids, allWords: Boolean(values.words || values.all) }));
}

/**
 * Runs one check line where the project is and writes down what its exit code said, of the version the command
 * left: a command that writes into what its line looks at would otherwise pass only a version that is already gone.
 */
function run(root, life, line) {
  const was = versionOf(root, filesOfLine(root, life, line));
  const limit = Number(process.env.SZ_CHECK_TIMEOUT_MS) || 600_000;
  // The shell takes no command that holds a NUL.
  const ran = line.text.includes('\0') ? { status: null, error: new Error('명령에 NUL 글자가 있다') } : spawnSync('/bin/sh', ['-c', line.text], { cwd: root, encoding: 'utf8', timeout: limit, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, SZ_ROOT: root } });
  const out = `${ran.stdout ?? ''}${ran.stderr ?? ''}`.trim().slice(-1500);
  const timedOut = ran.error?.code === 'ETIMEDOUT';
  // A command the shell could not find or start, or one that ran out of time, looked at nothing.
  const cannot = Boolean(ran.error) || ran.status === null || ran.status === 126 || ran.status === 127;
  const result = cannot ? 'cannot' : ran.status === 0 ? 'pass' : 'fail';
  const note = timedOut ? `${Math.round(limit / 1000)}초 안에 끝나지 않았다` : ran.error ? String(ran.error.message) : '';
  forget(root);
  const now = versionOf(root, filesOfLine(root, life, line));
  const record = append(root, { type: 'result', key: line.key, id: line.id, kind: 'check', result, hash: now.hash, ...(now.hash !== was.hash ? { was: was.hash } : {}), by: 'gate', cmd: line.text, exit: ran.status, out: [note, out].filter(Boolean).join(' · ') });
  const moved = [...new Set([...was.each.keys(), ...now.each.keys()])].filter((file) => was.each.get(file) !== now.each.get(file)).sort();
  return { record, moved };
}

function gate(ids) {
  const root = findRoot(process.cwd());
  if (!root) refuse('이 폴더에는 시작한 절차가 없다.');
  const view = look(root);
  if (!view.open) return say(renderStatus(view));
  if (view.errors.length > 0) {
    say(renderLeft(view));
    process.exitCode = 1; // not exit(): a pipe takes 64 kB at a time, and what is still to go out would be lost
    return;
  }
  let targets;
  if (ids.length > 0) {
    targets = ids.map((id) => view.lines.find((line) => line.id === id) ?? refuse(`그런 줄이 없다: ${id}`));
    const notChecks = targets.filter((line) => line.kind !== 'check');
    if (notChecks.length > 0) refuse(`gate 는 check 줄만 돌린다: ${notChecks.map((line) => `${line.id}(${line.kind})`).join(', ')}`);
  } else {
    const laterKeys = new Set(view.blocking.filter((line) => line.who === LATER).map((line) => line.key));
    targets = view.lines.filter((line) => line.kind === 'check' && line.blocks && line.state !== 'pass' && !laterKeys.has(line.key));
  }
  for (const line of targets) {
    const { record, moved } = run(root, view.life, line);
    say(`${record.result === 'pass' ? '통과' : record.result === 'fail' ? '통과 못 함' : '확인 못 함'} · ${line.id} · \`${line.text}\` — exit ${record.exit}${record.out ? `\n${record.out.split('\n').slice(-12).map((row) => `    ${row}`).join('\n')}` : ''}`);
    if (moved.length > 0) say(`    검사가 도는 동안 이 줄이 보는 파일이 바뀌었다: ${moved[0]}${moved.length > 1 ? ` 외 ${moved.length - 1}개` : ''}. 결과는 끝난 뒤의 버전에 적었다. 검사 명령이 쓴 파일이 아니면 검사는 그 내용을 보지 못했으니 아무것도 바꾸지 않는 동안 \`sz gate ${line.id}\` 로 다시 돌린다. 검사가 쓰는 파일이 이 검사가 볼 것이 아니면 on: 을 좁힌다.`);
  }
  const after = closeIfDone(root);
  if (after.closed) return;
  say(`sz · ${after.life.name} · ${after.status === 'going' ? '할 일 남음' : '멈춤'}`);
  say(renderLeft(after));
  process.exitCode = after.status === 'going' ? 1 : 3;
}

function answer(word, ids) {
  if (word !== 'yes' && word !== 'no') refuse('쓰는 법: sz answer yes|no [<id> …]');
  const root = findRoot(process.cwd());
  if (!root) refuse('이 폴더에는 시작한 절차가 없다.');
  const view = look(root);
  if (!view.open) refuse('진행 중인 일이 없다.');
  const said = view.words.at(-1);
  if (!said) refuse('주인이 이번 일에 친 말이 장부에 없다. 주인이 직접 답한 뒤에 다시 부른다.');
  // A judge line waits for the owner when it has had its looks or when a judge could not check it; a line the owner
  // already let through in this work can also be named directly to reconfirm after a file change.
  const canAnswerJudge = (line) => line.kind === 'judge' && (line.capped || line.state === 'cannot' || line.waived);
  const held = [...view.lines, view.asked].filter((line) => line.kind === 'judge' && (line.capped || line.state === 'cannot'));
  const waiting = [...view.lines.filter((line) => line.kind === 'ask' && line.state !== 'pass' && line.files.length > 0), ...held, ...(view.mustChange ? [{ ...MUSTS }] : [])];
  let targets;
  if (ids.length === 0) {
    const blocking = waiting.filter((line) => line.key === MUSTS.key || line.blocks);
    if (blocking.length !== 1) refuse(`어느 줄에 대한 답인지 적는다: ${waiting.map((line) => line.id).join(', ') || '(답을 기다리는 줄이 없다)'}`);
    targets = blocking;
  } else {
    targets = ids.map((id) => {
      if (id === MUSTS.id) return view.mustChange ? { ...MUSTS } : refuse('필수 목록은 주인이 확인한 것과 같다.');
      const line = (id === ASKED.id ? view.asked : view.lines.find((one) => one.id === id)) ?? refuse(`그런 줄이 없다: ${id}`);
      if (line.kind === 'judge' && !canAnswerJudge(line)) refuse(`${id} 는 판정자가 보는 줄이다. 주인이 답하는 것은 서로 다른 버전 ${LOOKS}개를 잇달아 보고도 통과하지 못한 줄, 판정자가 확인하지 못한 줄, 또는 이번 일에서 주인이 이미 넘겼던 줄뿐이다 (지금 ${line.looks}개).`);
      if (line.kind !== 'ask' && line.kind !== 'judge') refuse(`${id} 는 주인에게 묻는 줄이 아니다 (${line.kind}).`);
      return line;
    });
  }
  const owner = { words: said.text, saidAt: said.heardAt ?? said.t };
  const saidAt = Date.parse(owner.saidAt);
  // Every line is checked before anything is written: an answer that is refused for one line leaves the ledger as it was.
  const rows = targets.map((line) => {
    if (line.key === MUSTS.key) {
      if (word !== 'yes') return null;
      const confirmed = view.records.findLast((record) => Array.isArray(record.baseline));
      if (confirmed && Date.parse(confirmed.t) >= saidAt) refuse('musts: 주인이 마지막으로 말한 것은 막는 줄의 목록을 마지막으로 확인한 때보다 앞이다. 바뀐 줄을 주인에게 보여 주고 답을 받는다.');
      return { type: 'musts', baseline: view.baseline, ...owner };
    }
    // The owner's word on a line that has had its looks is a word about what the last look found: typed after it.
    if (line.kind === 'judge' && line.last?.by === 'judge' && Date.parse(line.last.t) > saidAt) refuse(`${line.id}: 주인이 마지막으로 말한 것은 이 줄의 마지막 판정보다 앞이다. 그 판정이 찾은 것을 주인에게 보여 주고 답을 받는다.`);
    // Keep looking: the count starts again from here.
    if (line.kind === 'judge' && word === 'no') return { type: 'again', key: line.key, id: line.id, ...owner };
    if (line.files.length === 0) refuse(`${line.id}: 주인이 볼 것이 아직 없다 (${(line.globs ?? []).join(', ')}).`);
    // A yes is a yes to what was there when it was said.
    const changed = newestChange(root, line.files);
    if (changed.at > saidAt) refuse(`${line.id}: 주인이 마지막으로 말한 뒤에 ${changed.file} 이 바뀌었다. 지금 버전을 본 주인의 말이 없다. 주인에게 지금 것을 보여 주고 답을 받는다.`);
    if (line.kind === 'judge' && line.last?.by === 'owner' && Date.parse(line.last.t) > saidAt) refuse(`${line.id}: 주인이 마지막으로 말한 것은 이전에 넘겼을 때보다 앞이다. 바뀐 지금 버전을 주인에게 보여 주고 답을 받는다.`);
    if (line.kind === 'ask') return { type: 'result', key: line.key, id: line.id, kind: 'ask', result: word === 'yes' ? 'pass' : 'fail', hash: line.hash, by: 'owner', ...owner };
    // Let through as it is, in the owner's words. What the last look found stays on the record with it.
    const found = (line.valid ?? line.last)?.findings;
    return { type: 'result', key: line.key, id: line.id, kind: 'judge', result: 'pass', hash: line.hash, by: 'owner', ...owner, ...(Array.isArray(found) ? { findings: found } : {}), ...(line.key === ASKED.key ? { items: line.last?.items ?? [], saw: line.last?.saw ?? [] } : {}) };
  });
  if (rows.includes(null)) say('필수 목록을 주인이 확인한 것으로 되돌린다:\n' + renderLeft({ ...view, blocking: view.blocking.filter((one) => one.key === MUSTS.key) }));
  for (const row of rows) if (row) append(root, row);
  const after = closeIfDone(root);
  if (!after.closed) say(renderStatus(after));
}

/**
 * A work that was under way before this folder had a ledger: the owner's words for it are in the session records
 * Claude Code kept, and nowhere the engine believes. This takes them in, as typed, with when and in which session.
 */
function heard(files) {
  if (files.length === 0) refuse('쓰는 법: sz heard <Claude Code 세션 기록(.jsonl)> …');
  const root = findRoot(process.cwd());
  if (!root) refuse('이 폴더에는 시작한 절차가 없다.');
  const view = look(root);
  if (!view.open) refuse('진행 중인 일이 없다.');
  const logs = files.map((file) => {
    try {
      return { file, log: readFileSync(file, 'utf8') };
    } catch {
      return refuse(`읽을 수 없다: ${file}`);
    }
  });
  const have = new Set(view.words.map((said) => `${said.heardAt ?? said.t}\n${said.text}`));
  for (const { file, log } of logs) {
    const { typed, elsewhere, byProgram } = typedIn(log, root);
    // The hook stamps a message a moment after the session's record does.
    const heardHere = (said) => view.words.some((one) => !one.from && one.text === said.text && Math.abs(Date.parse(one.heardAt ?? one.t) - Date.parse(said.heardAt)) < 10_000);
    const fresh = typed.filter((said) => !have.has(`${said.heardAt}\n${said.text}`) && !heardHere(said));
    for (const said of fresh) {
      have.add(`${said.heardAt}\n${said.text}`);
      append(root, { type: 'said', ...said });
    }
    const already = typed.length - fresh.length;
    say(`${basename(file)}: 주인이 이 폴더에서 친 말 ${typed.length}개 가운데 ${fresh.length}개를 장부에 넣었다${already > 0 ? ` (${already}개는 이미 있었다)` : ''}${elsewhere > 0 ? `. 다른 폴더에서 친 말 ${elsewhere}개는 넣지 않았다` : ''}${byProgram > 0 ? `. 프로그램이 연 세션이 받은 말 ${byProgram}개는 넣지 않았다` : ''}`);
  }
}

const [command, ...rest] = process.argv.slice(2);
if (Number(process.versions.node.split('.')[0]) < 22) refuse('sz 는 Node 22 이상에서 돈다 (fs.globSync).');
if (command === 'start') start(rest[0]);
else if (command === 'status') status(rest);
else if (command === 'gate') gate(rest);
else if (command === 'judge') process.exitCode = await judge(rest);
else if (command === 'wait') process.exitCode = await wait(rest, { closeIfDone });
else if (command === 'answer') answer(rest[0], rest.slice(1));
else if (command === 'heard') heard(rest);
else if (command === 'list') list();
else {
  say(`sz <명령>
  list                 고를 수 있는 절차
  start [<이름|파일>]   이 폴더에서 일을 시작한다. 이름 없이 부르면 이 폴더의 절차로 새 일을 시작한다
  status [--words] [<id> …]  무엇이 완료를 막는지, 무엇을 봤는지, 주인이 한 말(최근 10개, --words 는 전부). id 를 주면 그 줄만
  gate [<id> …]        필수 check 중 지금 버전에서 통과가 없는 것을 돌린다. id 를 주면 그 check 를 돌린다
  judge [<id> …]       임시 사본에서 독립 판정자(codex)를 돌려 결과를 장부에 적는다 (--model, --effort)
  wait [<id> …]        5회 실패 알림이 나간 막는 judge 줄의 ntfy 답장을 받아 장부에 반영한다 (--timeout, --once; 샌드박스 밖)
  answer yes|no [<id>] 주인이 친 말을 묻는 줄에 붙인다. 여러 번 보고도 통과하지 못했거나 확인하지 못했거나 이전에 주인이 넘긴 judge 줄에는 yes 가 넘김, no 가 더 봄이다
  heard <세션 기록…>   sz 를 시작하기 전에 주인이 이 폴더에서 친 말을 Claude Code 의 세션 기록(.jsonl)에서 장부로 가져온다`);
  if (command && command !== 'help' && command !== '--help') process.exit(2);
}

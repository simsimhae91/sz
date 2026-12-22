// A check that fails, again and again, of the same version: the session is running in place. It is said, once, and it
// blocks nothing: whether to change the command, what it checks, or to ask the owner is the session's to choose.

import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { look, renderLeft, renderStatus, STALL_FAILS, STALL_TELLS } from '../engine/core.mjs';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..');

// The check's exit code is read from a file outside what the line looks at, so a test can make it fail, pass, or be
// unable to run (127) without changing the version the line is at.
const LIFE = `# stall
정체 시험
runs: 없음

## make
goal: out/ 에 파일이 있다
artifact: out/**
must:
- check: node -e "process.exit(Number(require('fs').readFileSync('exit.txt','utf8')))"
  on: out/**
`;

function project() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sz-stall-')));
  const env = { ...process.env, SZ_HEARD_DIR: join(root, '.heard'), SZ_RUN_DIR: join(root, '.running'), CLAUDE_CODE_SESSION_ID: 'stall' };
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const sz = (...args) => {
    const ran = spawnSync(process.execPath, [join(PLUGIN, 'bin', 'sz'), ...args], { cwd: root, encoding: 'utf8', env });
    return `${ran.stdout}${ran.stderr}`;
  };
  const stop = () => {
    const call = { session_id: 'stall', cwd: root, hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: '다 됐다' };
    const ran = spawnSync(process.execPath, [join(PLUGIN, 'hooks', 'gate.mjs')], { cwd: root, encoding: 'utf8', env, input: JSON.stringify(call) });
    return ran.stdout.trim() === '' ? null : JSON.parse(ran.stdout);
  };
  write('shelf/stall.md', LIFE);
  write('exit.txt', '1');
  sz('start', 'shelf/stall.md');
  write('out/a.txt', 'v1');
  const gate = (times = 1, exit = '1') => {
    write('exit.txt', exit);
    for (let i = 0; i < times; i += 1) sz('gate', 'make.m1');
  };
  const line = () => look(root).lines.find((one) => one.id === 'make.m1');
  return { root, write, sz, stop, gate, line, done: () => rmSync(root, { recursive: true, force: true }) };
}

const STALL = (n) => `정체: make.m1 — 같은 버전으로 같은 명령이 ${n}번 실패했다. 명령이나 검사 대상을 바꾸거나, 주인에게 묻는다.`;

test('the same check failing four times of the same version is said, with how many times', () => {
  assert.equal(STALL_FAILS, 4);
  const p = project();
  p.gate(4);
  assert.ok(p.sz('status').includes(STALL(4)), p.sz('status'));
  assert.ok(renderLeft(look(p.root)).includes(STALL(4)));
  p.gate(1);
  assert.ok(p.sz('status').includes(STALL(5)));
  assert.ok(!p.sz('status').includes(STALL(4)));
  p.done();
});

test('three failures are not running in place', () => {
  const p = project();
  p.gate(3);
  assert.equal(p.line().stall, null);
  assert.ok(!p.sz('status').includes('정체:'));
  p.done();
});

test('a new version counts afresh, and a new work does not carry the failures of the one before', () => {
  const p = project();
  p.gate(4);
  p.write('out/a.txt', 'v2');
  p.gate(1);
  assert.equal(p.line().stall, null, 'failures of the version before are not counted');
  p.gate(3);
  assert.deepEqual(p.line().stall?.fails, 4);

  // The work is closed and the next one starts over the same files: what failed before it is not this work's.
  appendFileSync(join(p.root, '.sz', 'ledger.jsonl'), `${JSON.stringify({ t: new Date().toISOString(), type: 'done' })}\n`);
  p.sz('start');
  assert.equal(p.line().stall, null);
  p.gate(3);
  assert.equal(p.line().stall, null);
  p.gate(1);
  assert.equal(p.line().stall?.fails, 4, 'four of this work, not eight');
  p.done();
});

test('a pass or a check that could not run, after three failures, ends the count', () => {
  for (const exit of ['0', '127']) {
    const p = project();
    p.gate(3);
    p.gate(1, exit);
    assert.equal(p.line().last.result, exit === '0' ? 'pass' : 'cannot');
    p.gate(3);
    assert.equal(p.line().stall, null, `after ${exit}: three failures since`);
    p.done();
  }
});

test('the hook says it when the session stops, once', () => {
  const p = project();
  p.gate(3);
  assert.equal(p.stop()?.decision, 'block', 'the failing line is said');
  assert.notEqual(p.stop()?.decision, 'block', 'the same list over the same work is not said twice');
  p.gate(1);
  const said = p.stop();
  assert.equal(said?.decision, 'block');
  assert.ok(said.reason.includes(STALL(4)), said.reason);
  assert.notEqual(p.stop()?.decision, 'block', 'the same stall over the same work is not said again');
  p.done();
});

test('running in place blocks nothing more and nothing less', () => {
  const p = project();
  p.gate(3);
  const before = look(p.root);
  p.gate(1);
  const after = look(p.root);
  assert.ok(after.lines.find((one) => one.id === 'make.m1').stall);
  assert.deepEqual(after.blocking.map((one) => [one.id, one.who]), before.blocking.map((one) => [one.id, one.who]));
  assert.deepEqual(after.lines.map((one) => one.blocks), before.lines.map((one) => one.blocks));
  assert.equal(after.status, before.status);
  p.done();
});

test('told the same list four times with nothing passing between is shown once at the fifth stop, then moving work is not held again', () => {
  assert.equal(STALL_TELLS, 4);
  const p = project();
  const ledger = () => readFileSync(join(p.root, '.sz', 'ledger.jsonl'), 'utf8').trim().split('\n').map((row) => JSON.parse(row));
  // Each round changes the work and fails again: never the same version twice, so never a stall of the line.
  for (let round = 1; round <= STALL_TELLS; round += 1) {
    p.write('out/a.txt', `round ${round}`);
    p.gate(1);
    const said = p.stop();
    assert.equal(said?.decision, 'block', `round ${round} is told`);
    assert.ok(!said.reason.includes('같은 남은 목록으로 멈추려 한 것이'), `round ${round} is not circling yet`);
  }
  const view = look(p.root);
  assert.equal(view.lines.find((one) => one.id === 'make.m1').stall, null);
  const tells = ledger().filter((row) => row.type === 'told');
  assert.equal(tells.length, STALL_TELLS);
  assert.ok(tells.every((told) => told.sig === view.sig), 'the signal does not change the list');
  assert.ok(renderStatus(view).includes('같은 남은 목록으로 멈추려 한 것이 4번이고'), renderStatus(view));
  assert.ok(renderLeft(view).includes('같은 남은 목록으로 멈추려 한 것이 4번이고'));
  // The session hears it from the hook: the same list over changed work is said in the short telling, so it is there.
  p.write('out/a.txt', 'round 5');
  p.gate(1);
  const said = p.stop();
  assert.equal(said?.decision, 'block');
  assert.ok(said.reason.includes('같은 남은 목록으로 멈추려 한 것이 4번이고'), said.reason);
  // Said once: from then on, the same list over work that keeps moving does not wake the session again.
  for (const round of [6, 7]) {
    p.write('out/a.txt', `round ${round}`);
    p.gate(1);
    const quiet = p.stop();
    assert.equal(quiet?.decision, undefined, `round ${round} is not held`);
    assert.match(quiet?.systemMessage ?? '', /^sz stall: /, `round ${round} still shows one line`);
  }
  assert.equal(ledger().filter((row) => row.type === 'told').length, STALL_TELLS + 1, 'nothing more is told');

  // Something passing between starts it over: the list over moving work is said again.
  appendFileSync(join(p.root, '.sz', 'ledger.jsonl'), `${JSON.stringify({ t: new Date().toISOString(), type: 'result', key: 'other', id: 'other', kind: 'check', result: 'pass', hash: 'x', by: 'gate' })}\n`);
  p.write('out/a.txt', 'round 8');
  p.gate(1);
  assert.equal(p.stop()?.decision, 'block', 'a pass between ends the circling');
  p.done();
});

test('after circling is said, another list is a new list and is told', () => {
  const p = project();
  for (let round = 1; round <= STALL_TELLS + 1; round += 1) {
    p.write('out/a.txt', `round ${round}`);
    p.gate(1);
    p.stop();
  }
  p.write('out/a.txt', 'round 6');
  p.gate(1);
  assert.equal(p.stop()?.decision, undefined, 'circling already said');
  // The check now fails four times of one version: the line runs in place, and the list is another.
  p.write('out/a.txt', 'round 7');
  p.gate(STALL_FAILS);
  const told = p.stop();
  assert.equal(told?.decision, 'block', 'a changed list is told');
  assert.ok(told.reason.includes(STALL(4)), told.reason);
  p.done();
});

function selfWritingProject() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sz-stall-self-')));
  const env = { ...process.env, SZ_HEARD_DIR: join(root, '.heard'), SZ_RUN_DIR: join(root, '.running'), CLAUDE_CODE_SESSION_ID: 'stall-self' };
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const sz = (...args) => {
    const ran = spawnSync(process.execPath, [join(PLUGIN, 'bin', 'sz'), ...args], { cwd: root, encoding: 'utf8', env });
    return `${ran.stdout}${ran.stderr}`;
  };
  const stop = () => {
    const call = { session_id: 'stall-self', cwd: root, hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: '했다' };
    const ran = spawnSync(process.execPath, [join(PLUGIN, 'hooks', 'gate.mjs')], { cwd: root, encoding: 'utf8', env, input: JSON.stringify(call) });
    return ran.stdout.trim() === '' ? null : JSON.parse(ran.stdout);
  };
  const life = `# buildish\n빌드 정체 시험\nruns: 없음\n\n## make\ngoal: out/ 이 선다\nartifact: out/**\nmust:\n- check: "${process.execPath}" make.mjs\n  on: out/**\n`;
  write('shelf/stall.md', life);
  write('make.mjs', `import { writeFileSync } from 'node:fs';\nwriteFileSync(\`out/app-\${Date.now()}-\${Math.random().toString(36).slice(2, 7)}.js\`, 'bundle');\nprocess.exit(1);\n`);
  sz('start', 'shelf/stall.md');
  write('out/a.txt', 'v1');
  const gate = (times = 1) => {
    for (let i = 0; i < times; i += 1) sz('gate', 'make.m1');
  };
  const line = () => look(root).lines.find((one) => one.id === 'make.m1');
  return { root, write, sz, stop, gate, line, done: () => rmSync(root, { recursive: true, force: true }) };
}

test('a failing check that rewrites its own output still stalls at 4 and resets when the session edits a file', () => {
  const p = selfWritingProject();
  p.gate(3);
  assert.equal(p.line().stall, null);
  p.gate(1);
  assert.equal(p.line().stall?.fails, 4);
  p.gate(1);
  assert.equal(p.line().stall?.fails, 5);

  p.write('out/a.txt', 'v2');
  p.gate(1);
  assert.equal(p.line().stall, null, 'editing a watched file breaks the chain');
  p.gate(3);
  assert.equal(p.line().stall?.fails, 4);
  p.done();
});

test('Stop stays quiet across a self-writing failing check except on the first turn and when stall begins', () => {
  const p = selfWritingProject();
  const decisions = [];
  let stallReason = '';
  for (let turn = 1; turn <= 6; turn += 1) {
    p.gate(1);
    const out = p.stop();
    decisions.push(out?.decision ?? 'quiet');
    if (turn === 4) stallReason = out?.reason ?? '';
  }
  assert.deepEqual(decisions, ['block', 'quiet', 'quiet', 'block', 'quiet', 'quiet']);
  assert.ok(stallReason.includes('정체: make.m1 — 같은 버전으로 같은 명령이 4번 실패했다'), stallReason);
  const tells = readFileSync(join(p.root, '.sz', 'ledger.jsonl'), 'utf8').trim().split('\n').map((row) => JSON.parse(row)).filter((row) => row.type === 'told');
  assert.equal(tells.length, 2);
  p.done();
});

test('the failure chain is followed all the way back past 50 runs without drifting view.at', () => {
  const p = selfWritingProject();
  p.gate(1);
  const firstBase = p.line().base;
  const firstAt = look(p.root).at;
  p.gate(54);
  const after = p.line();
  assert.equal(after.stall?.fails, 55);
  assert.equal(after.base, firstBase);
  assert.equal(look(p.root).at, firstAt);
  p.done();
});

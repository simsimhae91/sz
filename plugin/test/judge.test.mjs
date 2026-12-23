// `sz judge`, run through `plugin/bin/sz` against a fake `codex` put first on PATH: no real codex, no network.
// CODEX_HOME, SZ_HEARD_DIR and SZ_JUDGE_TMPDIR are each test's own, so ~/.codex and real projects are never touched.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { activeJudges, filesOf, look, workFiles } from '../engine/core.mjs';
import { parseCodexEvents } from '../tools/codex.mjs';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..');
const SZ = join(PLUGIN, 'bin', 'sz');
const HOOK = join(PLUGIN, 'hooks', 'gate.mjs');
const KEYS = { OPENAI_API_KEY: 'sk-proj-test', CODEX_API_KEY: 'sk-codex-test', ANTHROPIC_API_KEY: 'sk-ant-test', GITHUB_TOKEN: 'gh-test', DATABASE_URL: 'postgres://u:p@db/app' };

const LIFE = `# t
하나 만든다.
runs: 없음

## make
goal: 결과물이 있다
artifact: out/**
must:
- check: test -f out/a.txt
- judge: 결과물을 처음 보는 사람이 쓸 수 있다
`;

function fakeCodex(root, mode, opts = {}) {
  const dir = mkdtempSync(join(root, `fake-${mode}-`));
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const record = join(dir, 'calls.jsonl');
  const pid = join(dir, 'codex.pid');
  writeFileSync(
    join(bin, 'codex'),
    `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const MODE = ${JSON.stringify(mode)};
const OPTS = ${JSON.stringify(opts)};
const args = process.argv.slice(2);
if (args[0] === 'features') { process.stdout.write('hooks  stable  true\\n' + (OPTS.oldCodex ? '' : 'network_proxy  experimental  false\\n')); process.exit(0); }
let input = '';
if (args.at(-1) === '-') for await (const chunk of process.stdin) input += chunk;
const copyDir = args.includes('-C') ? args[args.indexOf('-C') + 1] : null;
const addDir = args.includes('--add-dir') ? args[args.indexOf('--add-dir') + 1] : null;
const outFile = args.includes('-o') ? args[args.indexOf('-o') + 1] : null;
appendFileSync(${JSON.stringify(record)}, JSON.stringify({ args, cwd: process.cwd(), copyDir, addDir, tmpdir: process.env.TMPDIR, tmp: process.env.TMP, temp: process.env.TEMP, env: Object.keys(process.env), input }) + '\\n');
if (args[0] === 'login') {
  if (MODE === 'apikey') { process.stderr.write('Logged in using an API key - sk-proj-***ABCD\\n'); process.exit(0); }
  if (MODE === 'none') { process.stderr.write('Not logged in\\n'); process.exit(1); }
  process.stderr.write('Logged in using ChatGPT\\n');
  process.exit(0);
}
const say = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
say({ type: 'thread.started', thread_id: 'thread-1' });
for (const text of OPTS.says ?? []) say({ type: 'item.completed', item: { id: 's', type: 'agent_message', text } });
if (MODE === 'no-such-effort') {
  // As the service answered codex 0.177.4 on 2026-12-23, with no token spent.
  const message = "Invalid value: 'most'. Supported values are: 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', and 'max'.";
  say({ type: 'error', message });
  say({ type: 'turn.failed', error: { message } });
  process.exit(1);
}
if (MODE === 'hang') { writeFileSync(${JSON.stringify(pid)}, String(process.pid)); await new Promise((end) => setTimeout(end, 60_000)); process.exit(1); }
if (OPTS.build) writeFileSync(join(copyDir, OPTS.build), 'built by the judge');
if (OPTS.probe) {
  const { spawnSync } = await import('node:child_process');
  const held = Object.fromEntries(OPTS.probe.map((file) => [file, existsSync(join(copyDir, file)) ? readFileSync(join(copyDir, file), 'utf8') : null]));
  const status = spawnSync('sz', ['status', 'make.m2'], { cwd: copyDir, encoding: 'utf8' });
  appendFileSync(${JSON.stringify(record)}, JSON.stringify({ held, status: status.stdout + status.stderr }) + '\\n');
}
// Mutate a file inside the temporary copy to prove the real project stays untouched.
if (copyDir && existsSync(join(copyDir, 'out', 'a.txt'))) {
  writeFileSync(join(copyDir, 'out', 'a.txt'), 'mutated-by-judge');
  writeFileSync(join(copyDir, 'out', 'scratch.tmp'), 'left-in-copy');
}
if (process.env.TMPDIR && existsSync(process.env.TMPDIR)) {
  writeFileSync(join(process.env.TMPDIR, 'judge-scratch.png'), 'scratch-artifact');
}
if (OPTS.rewrite) writeFileSync(OPTS.rewrite.file, OPTS.rewrite.text);
if (OPTS.mutateReal) {
  writeFileSync(OPTS.mutateReal, 'changed-while-judging');
}
say({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'sz status', exit_code: 0 } });
say({ type: 'item.completed', item: { id: 'c2', type: 'command_execution', command: 'cat out/a.txt', exit_code: 0 } });
let reply = '판정 요약\\n\\n\`\`\`json\\n' + JSON.stringify(OPTS.verdict) + '\\n\`\`\`\\n';
if (MODE === 'no-verdict') reply = '그냥 좋았습니다.';
if (outFile) writeFileSync(outFile, reply);
say({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: reply } });
say({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 40 } });
`,
  );
  chmodSync(join(bin, 'codex'), 0o755);
  return {
    bin,
    pid,
    calls: () => (existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n').map((row) => JSON.parse(row)) : []),
  };
}

function setup(life = LIFE) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sz-judge-test-')));
  const dirs = {
    root,
    project: join(root, 'project'),
    codexHome: join(root, 'codex-home'),
    heard: join(root, 'heard'),
    running: join(root, 'running'),
    stageTmp: join(root, 'stage-tmp'),
  };
  for (const dir of [dirs.project, dirs.codexHome, dirs.heard, dirs.running, dirs.stageTmp]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(dirs.project, 'life.md'), life);
  const session = 'judge-test-session';
  const baseEnv = {
    ...process.env,
    SZ_HEARD_DIR: dirs.heard,
    SZ_RUN_DIR: dirs.running,
    CLAUDE_CODE_SESSION_ID: session,
    CODEX_HOME: dirs.codexHome,
    SZ_JUDGE_TMPDIR: dirs.stageTmp,
    SZ_NTFY_DISABLE: '1',
  };
  const here = {
    ...dirs,
    write(rel, text) {
      mkdirSync(dirname(join(dirs.project, rel)), { recursive: true });
      writeFileSync(join(dirs.project, rel), text);
    },
    hook(event, more = {}) {
      const call = { session_id: session, transcript_path: join(root, 'none.jsonl'), cwd: dirs.project, hook_event_name: event, ...more };
      const ran = spawnSync(process.execPath, [HOOK], { cwd: dirs.project, encoding: 'utf8', env: baseEnv, input: JSON.stringify(call) });
      let said = null;
      try {
        said = ran.stdout.trim() === '' ? null : JSON.parse(ran.stdout);
      } catch {
        said = { unreadable: ran.stdout };
      }
      return { code: ran.status, out: ran.stdout, err: ran.stderr, said };
    },
    spawnJudge(codexBinDir, args, extraEnv = {}) {
      const env = {
        ...baseEnv,
        ...KEYS,
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: '32000',
        PATH: `${codexBinDir}:${process.env.PATH || ''}`,
        ...extraEnv,
      };
      delete env.SZ_CODEX_BIN;
      return spawn(process.execPath, [SZ, 'judge', ...args], { cwd: dirs.project, env });
    },
    markers() {
      const found = [];
      for (const sub of readdirSync(dirs.running)) {
        const full = join(dirs.running, sub);
        try {
          for (const file of readdirSync(full)) if (file.endsWith('.json')) found.push(join(full, file));
        } catch {
          // ignore
        }
      }
      return found;
    },
    szSync(...args) {
      const ran = spawnSync(process.execPath, [SZ, ...args], { cwd: dirs.project, encoding: 'utf8', env: baseEnv });
      return { code: ran.status, out: ran.stdout, err: ran.stderr, text: `${ran.stdout}${ran.stderr}` };
    },
    szJudge(codexBinDir, args, extraEnv = {}) {
      const env = {
        ...baseEnv,
        ...KEYS,
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: '32000',
        PATH: `${codexBinDir}:${process.env.PATH || ''}`,
        ...extraEnv,
      };
      delete env.SZ_CODEX_BIN;
      return new Promise((done) => {
        const child = spawn(process.execPath, [SZ, 'judge', ...args], { cwd: dirs.project, env });
        let out = '';
        let err = '';
        child.stdout.on('data', (chunk) => (out += chunk));
        child.stderr.on('data', (chunk) => (err += chunk));
        child.once('close', (code) => done({ code, out, err, text: out + err }));
      });
    },
    ledger() {
      const file = join(dirs.project, '.sz', 'ledger.jsonl');
      return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((row) => JSON.parse(row)) : [];
    },
    view: () => look(dirs.project),
    line: (id) => look(dirs.project).lines.find((one) => one.id === id),
    done: () => rmSync(root, { recursive: true, force: true }),
  };
  here.hook('UserPromptSubmit', { prompt: 'out/a.txt 하나 만들어 줘' });
  assert.equal(here.szSync('start', 'life.md').code, 0);
  here.write('out/a.txt', 'hello world');
  return here;
}

test('sz judge runs codex in an isolated copy with pinned model/effort, strips keys, and records verdict', async () => {
  const p = setup();
  try {
    const at = p.line('make.m2').hash;
    const codex = fakeCodex(p.root, 'ok', {
      verdict: { sz: 'verdict', lines: [{ id: 'make.m2', at, result: 'pass', why: '직접 열어 확인했다', findings: [] }] },
    });
    const run = await p.szJudge(codex.bin, ['make.m2']);
    assert.equal(run.code, 0, run.text);
    assert.match(run.out, /통과 · make\.m2 · codex\(gpt-6\.2-sol, medium,/);

    // Original project files stay untouched despite fake codex mutating its copy, and the copy is cleaned up.
    assert.equal(readFileSync(join(p.project, 'out', 'a.txt'), 'utf8'), 'hello world');
    assert.equal(existsSync(join(p.project, 'out', 'scratch.tmp')), false);
    assert.deepEqual(readdirSync(p.stageTmp), []);

    // Verify flags, ChatGPT-only ordering, and credential stripping.
    const [status, exec] = codex.calls();
    assert.deepEqual(status.args, ['login', 'status']);
    assert.equal(exec.args[0], 'exec');
    assert.ok(exec.args.includes('--ignore-user-config'));
    // The owner's own allow rules (~/.codex/rules) run a command outside the sandbox: a judge must not inherit them.
    assert.ok(exec.args.includes('--ignore-rules'));
    assert.ok(exec.args.includes('--ephemeral'));
    assert.ok(exec.args.includes('forced_login_method="chatgpt"'));
    assert.equal(exec.args[exec.args.indexOf('-m') + 1], 'gpt-6.2-sol');
    assert.ok(exec.args.includes('model_reasoning_effort="medium"'));
    assert.equal(exec.args[exec.args.indexOf('-s') + 1], 'workspace-write');
    assert.notEqual(exec.copyDir, p.project);
    assert.equal(exec.tmpdir, exec.addDir, 'TMPDIR is explicitly granted via --add-dir');
    assert.equal(exec.tmp, exec.tmpdir);
    assert.equal(exec.temp, exec.tmpdir);
    assert.ok(exec.tmpdir.startsWith(p.stageTmp), 'TMPDIR sits inside the staged run folder');
    assert.equal(existsSync(exec.tmpdir), false, 'scratch TMPDIR and everything written to it are cleaned up');
    for (const key of Object.keys(KEYS)) assert.ok(!exec.env.includes(key), `${key} leaked to codex`);
    assert.ok(exec.env.includes('CLAUDE_CODE_MAX_OUTPUT_TOKENS'));
    assert.match(exec.input, /Look at this line id only: make\.m2/);
    assert.match(exec.input, /isolated disposable copy/);
    assert.match(exec.input, /\$TMPDIR/);

    // Verify ledger metadata & status output.
    const row = p.ledger().findLast((r) => r.type === 'result' && r.id === 'make.m2');
    assert.equal(row.result, 'pass');
    assert.equal(row.by, 'judge');
    assert.equal(row.runner, 'codex');
    assert.equal(row.model, 'gpt-6.2-sol');
    assert.equal(row.effort, 'medium');
    assert.equal(row.commands, 2);
    assert.deepEqual(row.usage, { input_tokens: 100, output_tokens: 40 });
    assert.equal(typeof row.began, 'string');
    assert.equal(row.read, undefined);
    assert.match(p.szSync('status').out, /\[codex gpt-6\.2-sol\] 직접 열어 확인했다/);
  } finally {
    p.done();
  }
});

test('the judge can run a server of its own and the internet stays closed; a codex that cannot keep it closed opens nothing', async () => {
  const p = setup();
  try {
    const verdict = { sz: 'verdict', lines: [{ id: 'make.m2', at: p.line('make.m2').hash, result: 'pass', why: '띄워서 눌러 봤다', findings: [] }] };
    const network = (exec) => exec.args.filter((arg) => /network/.test(arg));

    const codex = fakeCodex(p.root, 'ok', { verdict });
    const run = await p.szJudge(codex.bin, ['make.m2']);
    assert.equal(run.code, 0, run.text);
    const exec = codex.calls().find((call) => call.args[0] === 'exec');
    const [open, proxy] = network(exec);
    assert.equal(open, 'sandbox_workspace_write.network_access=true');
    assert.match(proxy, /^features\.network_proxy=\{enabled=true,allow_local_binding=true,domains=\{(.+)\}\}$/);
    const allowed = [...proxy.matchAll(/"([^"]+)"="allow"/g)].map((found) => found[1]);
    assert.deepEqual(allowed.sort(), ['127.0.0.1', '::1', 'localhost'], 'only this machine');
    assert.equal(exec.args[exec.args.indexOf('-s') + 1], 'workspace-write');
    assert.match(exec.input, /open it on localhost/);
    // An app that dies in the sandbox puts a crash window on the owner's screen: the judge is told which browser is not one.
    if (process.platform === 'darwin') assert.match(exec.input, /No browser app starts here[\s\S]+`chrome-headless-shell`/);

    const old = fakeCodex(p.root, 'ok', { verdict, oldCodex: true });
    p.write('out/a.txt', 'hello again');
    verdict.lines[0].at = p.line('make.m2').hash;
    const closed = await p.szJudge(old.bin, ['make.m2']);
    const oldExec = old.calls().find((call) => call.args[0] === 'exec');
    assert.deepEqual(network(oldExec), [], 'the switch is never on without the proxy that keeps it to this machine');
    assert.doesNotMatch(oldExec.input, /open it on localhost/);
    assert.match(closed.err, /network_proxy/);
  } finally {
    p.done();
  }
});

test('a codex fail with --effort high overrules an earlier Claude pass on the same version', async () => {
  const p = setup();
  try {
    const at = p.line('make.m2').hash;
    // Earlier Claude judge passes make.m2.
    p.hook('SubagentStop', {
      agent_id: 'c1',
      agent_type: 'sz:judge',
      stop_hook_active: false,
      last_assistant_message: `\`\`\`json\n${JSON.stringify({ sz: 'verdict', lines: [{ id: 'make.m2', at, result: 'pass', why: '클로드 통과', findings: [] }] })}\n\`\`\``,
    });
    assert.equal(p.line('make.m2').state, 'pass');

    const codex = fakeCodex(p.root, 'ok', {
      verdict: {
        sz: 'verdict',
        lines: [{
          id: 'make.m2',
          at,
          result: 'fail',
          why: '중복 집계 결함 발견',
          findings: [{ weight: 'blocks', where: 'out/a.txt:1', what: '실제 결함' }],
        }],
      },
    });
    const run = await p.szJudge(codex.bin, ['make.m2', '--effort', 'high', '--model', 'gpt-6.2-astra']);
    assert.equal(run.code, 1, run.text);
    assert.equal(p.line('make.m2').state, 'fail');
    const [, exec] = codex.calls();
    assert.equal(exec.args[exec.args.indexOf('-m') + 1], 'gpt-6.2-astra');
    assert.ok(exec.args.includes('model_reasoning_effort="high"'));
  } finally {
    p.done();
  }
});

test('a verdict is of what the copy held, whatever the judge writes as its version', async () => {
  const p = setup();
  try {
    const last = () => p.ledger().findLast((row) => row.type === 'result' && row.id === 'make.m2');
    const pass = (more) => ({ sz: 'verdict', lines: [{ id: 'make.m2', result: 'pass', why: '봤다', findings: [], ...more }] });
    const file = join(p.project, 'out', 'a.txt');

    // The work changes while the judge looks, and the judge names no version, or the one the work moved on to.
    let began = p.line('make.m2').hash;
    let run = await p.szJudge(fakeCodex(p.root, 'ok', { verdict: pass(), mutateReal: file }).bin, ['make.m2']);
    assert.equal(run.code, 1, run.text);
    assert.deepEqual([last().hash, last().late], [began, true]);
    assert.notEqual(p.line('make.m2').state, 'pass');

    const movedOn = p.line('make.m2').hash;
    p.write('out/a.txt', 'third');
    began = p.line('make.m2').hash;
    run = await p.szJudge(fakeCodex(p.root, 'ok', { verdict: pass({ at: movedOn }), mutateReal: file }).bin, ['make.m2']);
    assert.equal(p.line('make.m2').hash, movedOn);
    assert.deepEqual([last().hash, last().late], [began, true]);
    assert.notEqual(p.line('make.m2').state, 'pass');

    // Nothing changed: a verdict without a version is a verdict of what was there.
    p.write('out/a.txt', 'fourth');
    run = await p.szJudge(fakeCodex(p.root, 'ok', { verdict: pass() }).bin, ['make.m2']);
    assert.equal(run.code, 0, run.text);
    assert.equal(p.line('make.m2').state, 'pass');
  } finally {
    p.done();
  }
});

const TWO_LINES = LIFE.replace('- judge: 결과물을 처음 보는 사람이 쓸 수 있다', '- judge: 결과물을 처음 보는 사람이 쓸 수 있다\n- judge: 결과물의 부분들이 서로 어긋나지 않는다');

test('which efforts there are is the model\'s to say: a word this harness never heard of goes to codex, and its refusal is shown', async () => {
  const p = setup();
  try {
    const verdict = { sz: 'verdict', lines: [{ id: 'make.m2', result: 'pass', why: '봤다', findings: [] }] };
    const codex = fakeCodex(p.root, 'ok', { verdict });
    assert.equal((await p.szJudge(codex.bin, ['make.m2', '--effort', 'max'])).code, 0);
    assert.ok(codex.calls().find((call) => call.args[0] === 'exec').args.includes('model_reasoning_effort="max"'));
    assert.equal(p.ledger().findLast((row) => row.id === 'make.m2').effort, 'max');

    p.write('out/a.txt', 'again');
    const refused = await p.szJudge(fakeCodex(p.root, 'no-such-effort').bin, ['make.m2', '--effort', 'most']);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /Supported values are/);
  } finally {
    p.done();
  }
});

test('what codex could not look at in its sandbox is pointed to the judge that is not in one, and that judge is not pointed to itself', async () => {
  const p = setup();
  try {
    const cannot = { sz: 'verdict', lines: [{ id: 'make.m2', at: p.line('make.m2').hash, result: 'cannot', why: '앱 창을 띄울 수 없다', findings: [] }] };
    const run = await p.szJudge(fakeCodex(p.root, 'ok', { verdict: cannot }).bin, ['make.m2']);
    assert.equal(run.code, 1);
    assert.match(run.out, /`sz:judge`/);
    assert.match(p.szSync('gate').text.split('확인하지 못한 것')[1], /make\.m2[\s\S]*`sz:judge`/);

    p.hook('SubagentStop', { agent_id: 'c1', agent_type: 'sz:judge', stop_hook_active: false, last_assistant_message: `\`\`\`json\n${JSON.stringify(cannot)}\n\`\`\`` });
    assert.equal(p.line('make.m2').state, 'cannot');
    const unseen = p.szSync('gate').text.split('확인하지 못한 것')[1];
    assert.match(unseen, /make\.m2/);
    assert.doesNotMatch(unseen, /`sz:judge`/);
  } finally {
    p.done();
  }
});

test("the project's own instructions to an agent are part of what is judged, not the judge's instructions", async () => {
  const p = setup();
  try {
    const codex = fakeCodex(p.root, 'ok', { verdict: { sz: 'verdict', lines: [{ id: 'make.m2', result: 'pass', why: '봤다', findings: [] }] } });
    await p.szJudge(codex.bin, ['make.m2']);
    // codex 0.177.4 reads AGENTS.md in its folder as instructions; with this it reads none of it (seen 2026-12-23).
    assert.ok(codex.calls().find((call) => call.args[0] === 'exec').args.includes('project_doc_max_bytes=0'));
  } finally {
    p.done();
  }
});

test('a look has thirty minutes, and one that is cut off leaves all that was said along the way', async () => {
  const p = setup();
  try {
    const says = ['합계가 흰 바탕에 흰 글씨다.', '좁은 화면에서 안내가 단추를 덮는다.', '이제 결제 화면을 본다.'];
    const codex = fakeCodex(p.root, 'hang', { says });
    const child = p.spawnJudge(codex.bin, ['make.m2']);
    while (!existsSync(codex.pid)) await new Promise((next) => setTimeout(next, 50));
    assert.equal(JSON.parse(readFileSync(p.markers()[0], 'utf8')).timeoutMs, 1_800_000);
    child.kill('SIGTERM');
    await new Promise((ended) => child.once('close', ended));

    const cut = await p.szJudge(codex.bin, ['make.m2'], { SZ_JUDGE_TIMEOUT_MS: '3000' });
    assert.equal(cut.code, 1, cut.text);
    for (const one of says) assert.ok(cut.err.includes(one), one);
    assert.equal(p.ledger().some((row) => row.type === 'result'), false, 'words are not a verdict');
  } finally {
    p.done();
  }
});

test('a line that was asked about and not answered is named, and is not a pass', async () => {
  const p = setup(TWO_LINES);
  try {
    const codex = fakeCodex(p.root, 'ok', { verdict: { sz: 'verdict', lines: [{ id: 'make.m2', at: 'x', result: 'pass', why: '봤다', findings: [] }] } });
    const run = await p.szJudge(codex.bin, ['make.m2', 'make.m3']);
    assert.equal(p.line('make.m2').state, 'pass', 'what was answered is kept');
    assert.equal(run.code, 1, run.text);
    assert.match(run.err, /make\.m3/);
  } finally {
    p.done();
  }
});

test('nobody can be asked again after codex has ended: a finding in an odd shape and a fail that lists nothing are kept as they came', async () => {
  const p = setup(TWO_LINES);
  try {
    const codex = fakeCodex(p.root, 'ok', {
      verdict: { sz: 'verdict', lines: [{ id: 'make.m2', result: 'fail', why: '합계가 틀렸다', findings: ['합계 21000 대신 18000'] }, { id: 'make.m3', result: 'fail', why: '표와 글의 값이 다르다', findings: [] }] },
    });
    const run = await p.szJudge(codex.bin, ['make.m2', 'make.m3']);
    assert.equal(run.code, 1, run.text);
    assert.equal(p.line('make.m2').state, 'fail');
    assert.deepEqual(p.ledger().findLast((row) => row.id === 'make.m2').findings, [{ weight: 'blocks', where: '', what: '합계 21000 대신 18000' }]);
    assert.equal(p.line('make.m3').state, 'fail');
    assert.equal(p.ledger().findLast((row) => row.id === 'make.m3').why, '표와 글의 값이 다르다');
  } finally {
    p.done();
  }
});

test('lines nobody asked about take nothing away: asked written in both places, and a check named beside the answer', async () => {
  const p = setup();
  try {
    const items = [{ item: 'out/a.txt 하나', result: 'present', where: 'out/a.txt' }];
    const codex = fakeCodex(p.root, 'ok', {
      verdict: { sz: 'verdict', lines: [{ id: 'make.m2', result: 'pass', why: '봤다', findings: [] }, { id: 'make.m1', result: 'pass', why: '파일이 있다' }, { id: 'asked', result: 'pass', why: '다 있다' }], asked: { items, saw: [] } },
    });
    const run = await p.szJudge(codex.bin, ['make.m2', 'asked']);
    assert.equal(p.view().asked.state, 'pass');
    assert.notEqual(p.view().status, 'closed', 'the check has not been run');
    assert.equal(run.code, 0, run.text);
    assert.doesNotMatch(run.err, /asked/);
    assert.match(run.err, /make\.m1/, 'that it was not written is said');
  } finally {
    p.done();
  }
});

test('a line reworded while the judge looks does not take the verdict of the sentence it had', async () => {
  const p = setup();
  try {
    const at = p.line('make.m2').hash;
    const life = join(p.project, '.sz', 'lifecycle.md');
    const codex = fakeCodex(p.root, 'ok', {
      verdict: { sz: 'verdict', lines: [{ id: 'make.m2', at, result: 'pass', why: '봤다', findings: [] }] },
      rewrite: { file: life, text: readFileSync(life, 'utf8').replace('결과물을 처음 보는 사람이 쓸 수 있다', '결과물을 처음 보는 사람이 돈을 낸다') },
    });
    const run = await p.szJudge(codex.bin, ['make.m2']);
    assert.match(p.line('make.m2').text, /돈을 낸다/);
    assert.equal(run.code, 1, run.text);
    assert.notEqual(p.line('make.m2').state, 'pass');
    assert.match(run.err, /make\.m2/);
  } finally {
    p.done();
  }
});

test('what the judge does to its copy does not change the version its own sz status shows', async () => {
  const p = setup();
  try {
    const at = p.line('make.m2').hash;
    const codex = fakeCodex(p.root, 'ok', { probe: ['out/a.txt'], build: 'out/built.txt', verdict: { sz: 'verdict', lines: [{ id: 'make.m2', at, result: 'pass', why: '봤다', findings: [] }] } });
    await p.szJudge(codex.bin, ['make.m2']);
    const { status } = codex.calls().find((call) => call.status);
    assert.match(status, new RegExp(`make\\.m2 @${at}\\b`));
  } finally {
    p.done();
  }
});

test('a blocks finding forces pass to fail and a concurrent live edit marks the verdict late', async () => {
  const p = setup();
  try {
    const at = p.line('make.m2').hash;
    const codex1 = fakeCodex(p.root, 'ok', {
      verdict: {
        sz: 'verdict',
        lines: [{
          id: 'make.m2',
          at,
          result: 'pass',
          why: '통과라고 적었지만 막는 게 있다',
          findings: [{ weight: 'blocks', where: 'out/a.txt:1', what: '막는 결함' }],
        }],
      },
    });
    const run1 = await p.szJudge(codex1.bin, ['make.m2']);
    assert.equal(run1.code, 1);
    const row1 = p.ledger().findLast((r) => r.type === 'result' && r.id === 'make.m2');
    assert.equal(row1.result, 'fail');
    assert.equal(row1.gave, 'pass');

    p.write('out/a.txt', 'fixed v2');
    const v2 = p.line('make.m2').hash;
    const codex2 = fakeCodex(p.root, 'ok', {
      mutateReal: join(p.project, 'out', 'a.txt'),
      verdict: { sz: 'verdict', lines: [{ id: 'make.m2', at: v2, result: 'pass', why: 'v2 통과', findings: [] }] },
    });
    const run2 = await p.szJudge(codex2.bin, ['make.m2']);
    assert.equal(run2.code, 1, run2.text);
    const row2 = p.ledger().findLast((r) => r.type === 'result' && r.id === 'make.m2');
    assert.equal(row2.late, true);
    assert.equal(p.line('make.m2').state, 'stale');
  } finally {
    p.done();
  }
});

test('auth refusal, sandbox EPERM, bad flags, non-judge line, and capped line stop before codex runs', async () => {
  const p = setup();
  try {
    for (const mode of ['apikey', 'none']) {
      const codex = fakeCodex(p.root, mode);
      const run = await p.szJudge(codex.bin, ['make.m2']);
      assert.equal(run.code, 1, `${mode}: ${run.text}`);
      assert.equal(codex.calls().length, 1, `${mode}: only login status runs`);
    }

    // Bad flags & non-judge line: exit 2 before login check.
    const codexOk = fakeCodex(p.root, 'ok', { verdict: { sz: 'verdict', lines: [] } });
    assert.equal((await p.szJudge(codexOk.bin, ['make.m2', '--effort', 'high" -c x="'])).code, 2, 'an effort is one word');
    assert.equal((await p.szJudge(codexOk.bin, ['make.m2', '--with', 'other'])).code, 2);
    assert.equal((await p.szJudge(codexOk.bin, ['make.m1'])).code, 2);
    assert.equal(codexOk.calls().length, 0);

    // Sandbox EPERM on CODEX_HOME: exit 3.
    const locked = join(p.root, 'locked-codex-home');
    mkdirSync(locked, { recursive: true });
    chmodSync(locked, 0o555);
    try {
      const run = await p.szJudge(codexOk.bin, ['make.m2'], { CODEX_HOME: locked });
      assert.ok(run.code === 1 || run.code === 3, run.text);
      assert.match(run.err, /쓸 수 없습니다/);
      assert.equal(codexOk.calls().length, 1, 'login checked, exec never started');
    } finally {
      chmodSync(locked, 0o755);
    }

    // Five failed versions cap the line: sz judge refuses with exit 2.
    for (let i = 1; i <= 5; i += 1) {
      p.write('out/a.txt', `attempt ${i}`);
      const at = p.line('make.m2').hash;
      p.hook('SubagentStop', {
        agent_id: `c${i}`,
        agent_type: 'sz:judge',
        stop_hook_active: false,
        last_assistant_message: `\`\`\`json\n${JSON.stringify({ sz: 'verdict', lines: [{ id: 'make.m2', at, result: 'fail', why: '실패', findings: [{ weight: 'blocks', where: 'out/a.txt', what: '부족' }] }] })}\n\`\`\``,
      });
    }
    assert.equal(p.line('make.m2').capped, true);
    const cappedRun = await p.szJudge(codexOk.bin, ['make.m2']);
    assert.equal(cappedRun.code, 2, cappedRun.text);
    assert.match(cappedRun.err, /판정자를 부르지 않았다/);
    // Named none, and every judge line open to the session waits for the owner: no judge either.
    const unnamed = await p.szJudge(codexOk.bin, []);
    assert.equal(unnamed.code, 2, unnamed.text);
    assert.match(unnamed.err, /sz judge: 판정자를 부르지 않았다\.\n {2}make\.m2: 서로 다른 버전 5개를 잇달아 봤고/);
    assert.equal(codexOk.calls().length, 1, 'still only the login check from before');
  } finally {
    p.done();
  }
});

test('timeout stops codex and cleans up the temporary copy; passing asked closes the work', async () => {
  const p = setup();
  try {
    const hang = fakeCodex(p.root, 'hang');
    const timed = await p.szJudge(hang.bin, ['make.m2'], { SZ_JUDGE_TIMEOUT_MS: '800' });
    assert.equal(timed.code, 1, timed.text);
    assert.match(timed.err, /끝나지 않아 중단/);
    assert.deepEqual(readdirSync(p.stageTmp), []);

    // Pass check, judge make.m2, then judge asked to close the work.
    assert.equal(p.szSync('gate', 'make.m1').code, 1); // still going until judge + asked
    const at = p.line('make.m2').hash;
    const codex1 = fakeCodex(p.root, 'ok', {
      verdict: { sz: 'verdict', lines: [{ id: 'make.m2', at, result: 'pass', why: '좋다', findings: [] }] },
    });
    assert.equal((await p.szJudge(codex1.bin, ['make.m2'])).code, 0);

    const askedAt = p.view().asked.at;
    const codex2 = fakeCodex(p.root, 'ok', {
      verdict: { sz: 'verdict', asked: { at: askedAt, items: [{ item: 'out/a.txt 하나', result: 'present', where: 'out/a.txt' }], saw: ['out/a.txt'] } },
    });
    const closed = await p.szJudge(codex2.bin, ['asked']);
    assert.equal(closed.code, 0, closed.text);
    assert.match(closed.out, /완료/);
    assert.equal(p.view().status, 'closed');
    // `asked` automatically upgrades to high effort when --effort is omitted.
    const [, askedExec] = codex2.calls();
    assert.ok(askedExec.args.includes('model_reasoning_effort="high"'));
    assert.equal(p.ledger().findLast((r) => r.type === 'result' && r.id === 'asked').effort, 'high');
  } finally {
    p.done();
  }
});

test('a line re-opened after five failed versions automatically runs at high effort, while explicit --effort overrides', async () => {
  const p = setup();
  try {
    for (let i = 1; i <= 5; i += 1) {
      p.write('out/a.txt', `attempt ${i}`);
      const at = p.line('make.m2').hash;
      p.hook('SubagentStop', {
        agent_id: `c${i}`,
        agent_type: 'sz:judge',
        stop_hook_active: false,
        last_assistant_message: `\`\`\`json\n${JSON.stringify({ sz: 'verdict', lines: [{ id: 'make.m2', at, result: 'fail', why: '실패', findings: [{ weight: 'blocks', where: 'out/a.txt', what: '부족' }] }] })}\n\`\`\``,
      });
    }
    assert.equal(p.line('make.m2').capped, true);
    // Owner says keep looking (`sz answer no make.m2`), clearing cap with an `again` record.
    p.hook('UserPromptSubmit', { prompt: '다시 봐줘' });
    assert.equal(p.szSync('answer', 'no', 'make.m2').code, 0);
    assert.equal(p.line('make.m2').capped, false);

    p.write('out/a.txt', 'attempt 6');
    const at = p.line('make.m2').hash;
    const codexHigh = fakeCodex(p.root, 'ok', {
      verdict: { sz: 'verdict', lines: [{ id: 'make.m2', at, result: 'pass', why: '고쳐짐', findings: [] }] },
    });
    const run = await p.szJudge(codexHigh.bin, ['make.m2']);
    assert.equal(run.code, 0, run.text);
    assert.ok(codexHigh.calls()[1].args.includes('model_reasoning_effort="high"'));
    assert.equal(p.ledger().findLast((r) => r.type === 'result' && r.id === 'make.m2').effort, 'high');

    // Explicit --effort low overrides automatic high on `asked`.
    const askedAt = p.view().asked.at;
    const codexLow = fakeCodex(p.root, 'ok', {
      verdict: { sz: 'verdict', asked: { at: askedAt, items: [{ item: 'out/a.txt 하나', result: 'present', where: 'out/a.txt' }], saw: ['out/a.txt'] } },
    });
    const override = await p.szJudge(codexLow.bin, ['asked', '--effort', 'low']);
    assert.equal(override.code, 0, override.text);
    assert.ok(codexLow.calls()[1].args.includes('model_reasoning_effort="low"'));
    assert.equal(p.ledger().findLast((r) => r.type === 'result' && r.id === 'asked').effort, 'low');
  } finally {
    p.done();
  }
});

async function waitFor(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('timed out waiting for condition');
}

function waitClose(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('close', () => resolve());
  });
}

test('background sz judge suppresses Stop block, told, and circling while running; partial coverage, edits, and SIGKILL still alert', async () => {
  const p = setup();
  const children = [];
  try {
    writeFileSync(join(p.project, '.sz', 'lifecycle.md'), `# t
하나 만든다.
runs: 없음

## make
goal: 결과물이 있다
artifact: out/**
must:
- judge: 결과물을 처음 보는 사람이 쓸 수 있다
- judge: 결과물의 부분들이 서로 어긋나지 않는다
`);
    p.hook('UserPromptSubmit', { prompt: '두 줄로 바꿉니다' });
    assert.equal(p.szSync('answer', 'yes', 'musts').code, 0);

    const hang = fakeCodex(p.root, 'hang');
    const both = p.spawnJudge(hang.bin, ['make.m1', 'make.m2']);
    children.push(both);
    await waitFor(() => p.markers().length === 1);

    // Marker lives outside project: zero contamination of filesOf / workFiles / .sz/**.
    assert.deepEqual(filesOf(p.project, ['**']), ['life.md', 'out/a.txt']);
    assert.deepEqual(filesOf(p.project, ['.sz/**']), ['.sz/lifecycle.md']);
    assert.deepEqual(workFiles(p.project, p.view().life), ['out/a.txt']);

    // Repeated Stop hooks while all DO lines are judging never block, write told, or trigger circling.
    for (let i = 0; i < 5; i += 1) {
      const stopped = p.hook('Stop', { stop_hook_active: false, last_assistant_message: '판정 기다리는 중' });
      assert.equal(stopped.said.decision, undefined);
      assert.match(stopped.said.systemMessage, /sz t: 판정 중 — make\.m1\(판정 중\), make\.m2\(판정 중\)/);
    }
    assert.equal(p.ledger().filter((row) => row.type === 'told').length, 0);
    assert.equal(p.view().circling, null);

    // SIGTERM cleans up marker cleanly.
    both.kill('SIGTERM');
    await waitClose(both);
    assert.equal(p.markers().length, 0);

    // Partial coverage: only make.m1 is judging, make.m2 is uncovered -> Stop still alerts make.m2.
    const one = p.spawnJudge(hang.bin, ['make.m1']);
    children.push(one);
    await waitFor(() => p.markers().length === 1);
    const partial = p.hook('Stop', { stop_hook_active: false, last_assistant_message: '기다림' });
    assert.equal(partial.said.decision, 'block');
    assert.match(partial.said.reason, /make\.m2/);
    assert.match(partial.said.reason, /\(판정 중이라 제외한 줄: make\.m1\)/);
    assert.doesNotMatch(partial.said.reason.split('(판정 중이라 제외한 줄')[0], /make\.m1/);
    assert.equal(p.hook('Stop', { stop_hook_active: true, last_assistant_message: '기다림' }).said.decision, undefined);

    // SIGKILL leaves marker file behind; Stop detects dead PID, prunes it, and alerts make.m1 again.
    one.kill('SIGKILL');
    await waitClose(one);
    assert.equal(p.markers().length, 1, 'SIGKILL cannot run cleanup');
    const afterKill = p.hook('Stop', { stop_hook_active: false, last_assistant_message: '기다림' });
    assert.equal(p.markers().length, 0, 'dead marker pruned automatically');
    assert.equal(afterKill.said.decision, 'block');
    assert.match(afterKill.said.reason, /make\.m1/);

    // Parallel sz judge runs hold separate markers; editing watched files invalidates stale marker coverage.
    const p1 = p.spawnJudge(hang.bin, ['make.m1']);
    const p2 = p.spawnJudge(hang.bin, ['make.m2']);
    children.push(p1, p2);
    await waitFor(() => p.markers().length === 2);
    assert.equal(p.hook('Stop', { stop_hook_active: false }).said.decision, undefined);

    p1.kill('SIGTERM');
    await waitClose(p1);
    assert.equal(p.markers().length, 1, 'remaining parallel judge keeps its own marker');
    const oneLeft = p.hook('Stop', { stop_hook_active: false });
    assert.equal(oneLeft.said.decision, 'block');
    assert.match(oneLeft.said.reason, /\(판정 중이라 제외한 줄: make\.m2\)/);

    // Mutating watched files invalidates the running judge's hash -> Stop no longer treats make.m2 as covered.
    p.write('out/a.txt', 'changed-while-running');
    const edited = p.hook('Stop', { stop_hook_active: false });
    assert.equal(edited.said.decision, 'block');
    assert.doesNotMatch(edited.said.reason, /판정 중이라 제외한 줄/);
    assert.match(edited.said.reason, /make\.m2/);

    p2.kill('SIGTERM');
    await waitClose(p2);
    assert.equal(p.markers().length, 0);

    // Early return paths (login failure, sandbox EPERM) leave zero markers behind.
    const badLogin = fakeCodex(p.root, 'apikey');
    assert.equal((await p.szJudge(badLogin.bin, ['make.m1'])).code, 1);
    assert.equal(p.markers().length, 0);

    const locked = join(p.root, 'locked-home-early');
    mkdirSync(locked, { recursive: true });
    chmodSync(locked, 0o555);
    try {
      const okCodex = fakeCodex(p.root, 'ok', { verdict: { sz: 'verdict', lines: [] } });
      const res = await p.szJudge(okCodex.bin, ['make.m1'], { CODEX_HOME: locked });
      assert.ok(res.code === 1 || res.code === 3);
      assert.equal(p.markers().length, 0);
    } finally {
      chmodSync(locked, 0o755);
    }

    // Expired TTL markers are always pruned; live non-judge PID reuse is also pruned when `ps` is permitted.
    const liveReused = p.spawnJudge(hang.bin, ['make.m1']);
    children.push(liveReused);
    await waitFor(() => p.markers().length === 1);
    const realMarkerDir = dirname(p.markers()[0]);
    liveReused.kill('SIGTERM');
    await waitClose(liveReused);
    assert.equal(p.markers().length, 0);
    const expiredFile = join(realMarkerDir, `${process.pid}-expired.json`);
    writeFileSync(expiredFile, JSON.stringify({
      pid: process.pid,
      root: p.project,
      startedAt: new Date(Date.now() - 2_000_000).toISOString(),
      timeoutMs: 60_000,
      targets: [{ key: p.line('make.m2').key, id: 'make.m2', at: p.line('make.m2').hash }],
    }));
    assert.deepEqual(activeJudges(p.project, { ...process.env, SZ_RUN_DIR: p.running }), []);
    assert.equal(existsSync(expiredFile), false, 'expired TTL marker pruned');

    if (spawnSync('ps', ['-o', 'pid=', '-p', String(process.pid)]).status === 0) {
      const reusedFile = join(realMarkerDir, `${process.pid}-reused.json`);
      writeFileSync(reusedFile, JSON.stringify({
        pid: process.pid,
        root: p.project,
        startedAt: new Date().toISOString(),
        timeoutMs: 900_000,
        targets: [{ key: p.line('make.m1').key, id: 'make.m1', at: p.line('make.m1').hash }],
      }));
      assert.deepEqual(activeJudges(p.project, { ...process.env, SZ_RUN_DIR: p.running }), []);
      assert.equal(existsSync(reusedFile), false, 'reused non-judge PID marker pruned');
      // A folder called sz with a file called judge in it is not a judge.
      const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20_000)', '/home/me/sz/test/judge.test.mjs'], { stdio: 'ignore' });
      children.push(other);
      writeFileSync(reusedFile, JSON.stringify({ pid: other.pid, root: p.project, startedAt: new Date().toISOString(), timeoutMs: 900_000, targets: [{ key: p.line('make.m1').key, id: 'make.m1', at: p.line('make.m1').hash }] }));
      assert.deepEqual(activeJudges(p.project, { ...process.env, SZ_RUN_DIR: p.running }), []);
    }
  } finally {
    for (const child of children) {
      try {
        child.kill('SIGKILL');
      } catch {
        // already closed
      }
    }
    p.done();
  }
});

test('parseCodexEvents normalizes numeric usage, accumulates multiple turns, and keeps turn.failed usage', () => {
  const events = [
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 120, output_tokens: 30, bad: 'str', nan: null } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 80, output_tokens: 20, cached_input_tokens: 50 } }),
    JSON.stringify({ type: 'turn.failed', error: { message: 'stopped' }, usage: { input_tokens: 10, output_tokens: 5 } }),
  ].join('\n');
  const parsed = parseCodexEvents(events);
  assert.deepEqual(parsed.usage, { input_tokens: 210, output_tokens: 55, cached_input_tokens: 50 });
  assert.equal(parsed.failed, 'stopped');
  assert.equal(parseCodexEvents(JSON.stringify({ type: 'turn.completed', usage: { note: 'none' } })).usage, null);
});

test('re-judge injects only prior blocks findings and why, excludes noted, and skips first-time looks and asked', async () => {
  const p = setup();
  try {
    const at1 = p.line('make.m2').hash;
    // First-time look: no Re-judge focus block.
    const first = fakeCodex(p.root, 'ok', {
      verdict: {
        sz: 'verdict',
        lines: [{
          id: 'make.m2',
          at: at1,
          result: 'fail',
          why: '핵심 출력이 비어 있다',
          findings: [
            { weight: 'blocks', where: 'out/a.txt:1', what: '출력 누락' },
            { weight: 'noted', where: 'out/a.txt:2', what: '사소한 여백 차이' },
          ],
        }],
      },
    });
    assert.equal((await p.szJudge(first.bin, ['make.m2'])).code, 1);
    assert.doesNotMatch(first.calls()[1].input, /Re-judge focus/);

    // Edit file so version changes; record an intervening `cannot` so line.last is not fail.
    p.write('out/a.txt', 'revised content');
    const at2 = p.line('make.m2').hash;
    p.hook('SubagentStop', {
      agent_id: 'c-cannot',
      agent_type: 'sz:judge',
      stop_hook_active: false,
      last_assistant_message: `\`\`\`json\n${JSON.stringify({ sz: 'verdict', lines: [{ id: 'make.m2', at: at2, result: 'cannot', why: '임시 오류', findings: [] }] })}\n\`\`\``,
    });

    // Re-judge still finds the most recent judge fail, attaches blocks + why + version-changed note, and omits noted.
    const second = fakeCodex(p.root, 'ok', {
      verdict: { sz: 'verdict', lines: [{ id: 'make.m2', at: at2, result: 'pass', why: '고쳐짐', findings: [] }] },
    });
    assert.equal((await p.szJudge(second.bin, ['make.m2'])).code, 0);
    const rejudgePrompt = second.calls()[1].input;
    assert.match(rejudgePrompt, /Re-judge focus/);
    assert.match(rejudgePrompt, /out\/a\.txt:1 — 출력 누락/);
    assert.match(rejudgePrompt, /why: 핵심 출력이 비어 있다/);
    assert.match(rejudgePrompt, /version changed/);
    assert.doesNotMatch(rejudgePrompt, /사소한 여백 차이/);

    // `asked` never receives Re-judge focus even after an earlier asked fail.
    const askedAt = p.view().asked.at;
    const askedFail = fakeCodex(p.root, 'ok', {
      verdict: { sz: 'verdict', asked: { at: askedAt, items: [{ item: 'out/a.txt 하나', result: 'absent', where: '없음' }], saw: ['out/a.txt'] } },
    });
    assert.equal((await p.szJudge(askedFail.bin, ['asked'])).code, 1);
    const askedRetry = fakeCodex(p.root, 'ok', {
      verdict: { sz: 'verdict', asked: { at: p.view().asked.at, items: [{ item: 'out/a.txt 하나', result: 'present', where: 'out/a.txt' }], saw: ['out/a.txt'] } },
    });
    await p.szJudge(askedRetry.bin, ['asked']);
    assert.doesNotMatch(askedRetry.calls()[1].input, /Re-judge focus/);
  } finally {
    p.done();
  }
});

test('done-only targets default to low effort, respect explicit --effort, and still upgrade on needsHigh', async () => {
  const p = setup();
  try {
    writeFileSync(join(p.project, '.sz', 'lifecycle.md'), `# t
하나 만든다.
runs: 없음

## make
goal: 결과물이 있다
artifact: out/**
must:
- judge: 결과물을 처음 보는 사람이 쓸 수 있다
done:
- judge: 전후 비교가 적혀 있다
`);
    p.hook('UserPromptSubmit', { prompt: 'done 줄 추가' });
    assert.equal(p.szSync('answer', 'yes', 'musts').code, 0);

    const at = p.line('make.d1').hash;
    const lowCodex = fakeCodex(p.root, 'ok', {
      verdict: { sz: 'verdict', lines: [{ id: 'make.d1', at, result: 'pass', why: '관찰 완료', findings: [] }] },
    });
    assert.equal((await p.szJudge(lowCodex.bin, ['make.d1'])).code, 0);
    assert.ok(lowCodex.calls()[1].args.includes('model_reasoning_effort="low"'));
    assert.equal(p.ledger().findLast((r) => r.id === 'make.d1').effort, 'low');

    // Explicit --effort medium overrides low default on done line.
    p.write('out/a.txt', 'updated for medium');
    const at2 = p.line('make.d1').hash;
    const medCodex = fakeCodex(p.root, 'ok', {
      verdict: { sz: 'verdict', lines: [{ id: 'make.d1', at: at2, result: 'pass', why: 'medium 확인', findings: [] }] },
    });
    assert.equal((await p.szJudge(medCodex.bin, ['make.d1', '--effort', 'medium'])).code, 0);
    assert.ok(medCodex.calls()[1].args.includes('model_reasoning_effort="medium"'));
    assert.equal(p.ledger().findLast((r) => r.id === 'make.d1').effort, 'medium');

    // Mixed must + done defaults to medium (not low).
    p.write('out/a.txt', 'updated for mixed');
    const mixCodex = fakeCodex(p.root, 'ok', {
      verdict: {
        sz: 'verdict',
        lines: [
          { id: 'make.m1', at: p.line('make.m1').hash, result: 'pass', why: 'ok', findings: [] },
          { id: 'make.d1', at: p.line('make.d1').hash, result: 'pass', why: 'ok', findings: [] },
        ],
      },
    });
    assert.equal((await p.szJudge(mixCodex.bin, ['make.m1', 'make.d1'])).code, 0);
    assert.ok(mixCodex.calls()[1].args.includes('model_reasoning_effort="medium"'));
  } finally {
    p.done();
  }
});

test('bare sz judge skips cannot lines with a notice while named sz judge retries them, and warns on freshly edited files', async () => {
  const p = setup();
  try {
    writeFileSync(join(p.project, '.sz', 'lifecycle.md'), `# t
하나 만든다.
runs: 없음

## make
goal: 결과물이 있다
artifact: out/**
must:
- judge: 첫 번째 조건
- judge: 두 번째 조건
`);
    p.hook('UserPromptSubmit', { prompt: '두 줄로 바꿉니다' });
    assert.equal(p.szSync('answer', 'yes', 'musts').code, 0);

    // Mark make.m1 as cannot; leave make.m2 unseen.
    const at1 = p.line('make.m1').hash;
    p.hook('SubagentStop', {
      agent_id: 'c-cannot',
      agent_type: 'sz:judge',
      stop_hook_active: false,
      last_assistant_message: `\`\`\`json\n${JSON.stringify({ sz: 'verdict', lines: [{ id: 'make.m1', at: at1, result: 'cannot', why: 'GUI 불가', findings: [] }] })}\n\`\`\``,
    });
    assert.equal(p.line('make.m1').state, 'cannot');

    // Bare sz judge skips make.m1, prints notice, judges only make.m2, and warns because out/a.txt was just written.
    const codex1 = fakeCodex(p.root, 'ok', {
      verdict: { sz: 'verdict', lines: [{ id: 'make.m2', at: p.line('make.m2').hash, result: 'pass', why: '좋다', findings: [] }] },
    });
    const bare = await p.szJudge(codex1.bin, []);
    assert.equal(bare.code, 0, bare.text);
    assert.match(bare.err, /확인 못 함\(cannot\)이라 제외한 줄: make\.m1/);
    assert.match(bare.err, /주의: 방금 바뀐 파일이 있다\(out\/a\.txt\)\. 다른 일꾼이 편집 중이면 판정이 LATE 로 버려진다\./);
    assert.match(codex1.calls()[1].input, /Look at this line id only: make\.m2/);
    assert.doesNotMatch(codex1.calls()[1].input, /make\.m1/);

    // Now make.m2 passed; make.m1 is still cannot and asked is DO. Pass asked first so only cannot remains.
    const oldTime = new Date(Date.now() - 30_000);
    utimesSync(join(p.project, 'out', 'a.txt'), oldTime, oldTime);
    const codexAsked = fakeCodex(p.root, 'ok', {
      verdict: { sz: 'verdict', asked: { at: p.view().asked.at, items: [{ item: 'out/a.txt 하나', result: 'present', where: 'out/a.txt' }], saw: ['out/a.txt'] } },
    });
    const askedRun = await p.szJudge(codexAsked.bin, ['asked']);
    assert.equal(askedRun.code, 0, askedRun.text);
    assert.doesNotMatch(askedRun.err, /주의: 방금 바뀐 파일이 있다/, 'no warning when target files are older than the edit window');

    // Only cannot remains: bare sz judge exits 0 without launching codex, printing the notice.
    const unused = fakeCodex(p.root, 'ok', { verdict: { sz: 'verdict', lines: [] } });
    const bareOnlyCannot = await p.szJudge(unused.bin, []);
    assert.equal(bareOnlyCannot.code, 0, bareOnlyCannot.text);
    assert.match(bareOnlyCannot.err, /확인 못 함\(cannot\)이라 제외한 줄: make\.m1/);
    assert.equal(unused.calls().length, 0, 'codex is not called when only cannot lines remain');

    // Named sz judge retries the cannot line directly without the skip notice.
    const retry = fakeCodex(p.root, 'ok', {
      verdict: { sz: 'verdict', lines: [{ id: 'make.m1', at: p.line('make.m1').hash, result: 'pass', why: '환경 복구 후 통과', findings: [] }] },
    });
    const namedRun = await p.szJudge(retry.bin, ['make.m1']);
    assert.equal(namedRun.code, 0, namedRun.text);
    assert.doesNotMatch(namedRun.err, /확인 못 함\(cannot\)이라 제외한 줄/);
    assert.equal(p.view().status, 'closed');
  } finally {
    p.done();
  }
});

test('env files reach the judge empty, the version stays that of the real project, and templates are left as they are', async () => {
  const p = setup();
  try {
    const secret = {
      'out/.env': 'DB_PASSWORD=real-1\n',
      '.env': 'API=real-2\n',
      'app/.env.local': 'API=real-3\n',
      'app/prod.env': 'API=real-4\n',
      '.envrc': 'export API=real-5\n',
      '.dev.vars': 'API=real-6\n',
      'out/prod.env': 'API=real-8\n',
      '.envrc.local': 'export API=real-9\n',
      'app/prod.env.local': 'API=real-10\n',
      '.flaskenv': 'API=real-11\n',
      'upper/.ENV': 'API=real-12\n',
    };
    for (const [file, text] of Object.entries(secret)) p.write(file, text);
    p.write('.env.example', 'API=\n# fill me\n');
    // Source and prose with `.env.` in the name are the work itself: emptied, they would be judged as missing.
    const kept = { 'app/config.env.ts': 'export const port = 1;\n', 'types/process.env.d.ts': 'declare const x: 1;\n', 'docs/setup.env.md': '# how\n' };
    for (const [file, text] of Object.entries(kept)) p.write(file, text);
    writeFileSync(join(p.root, 'shared-secrets'), 'API=real-7\n');
    symlinkSync(join(p.root, 'shared-secrets'), join(p.project, '.env.shared'));

    // out/prod.env is among the files the line looks at (`out/**` leaves dotfiles out), so its content is part of the version.
    const at = p.line('make.m2').hash;
    const codex = fakeCodex(p.root, 'ok', {
      probe: [...Object.keys(secret), '.env.shared', '.env.example', ...Object.keys(kept)],
      verdict: { sz: 'verdict', lines: [{ id: 'make.m2', at, result: 'pass', why: '봤다', findings: [] }] },
    });
    const run = await p.szJudge(codex.bin, ['make.m2']);
    assert.equal(run.code, 0, run.text);

    const probe = codex.calls().find((call) => call.held);
    for (const file of [...Object.keys(secret), '.env.shared']) assert.equal(probe.held[file], '', `${file} is empty in the copy`);
    assert.equal(probe.held['.env.example'], 'API=\n# fill me\n');
    for (const [file, text] of Object.entries(kept)) assert.equal(probe.held[file], text, `${file} stays as it is`);
    assert.ok(probe.status.includes(`@${at}`), `the judge sees the real version @${at}:\n${probe.status}`);

    const exec = codex.calls().find((call) => call.args?.[0] === 'exec');
    assert.match(exec.input, /emptied on purpose[^\n]*out\/\.env/);
    assert.match(run.text, /비운 파일[^\n]*\.env/);
    assert.doesNotMatch(exec.input + run.text, /real-\d/);

    for (const [file, text] of Object.entries(secret)) assert.equal(readFileSync(join(p.project, file), 'utf8'), text, `${file} is untouched`);
    assert.equal(readFileSync(join(p.root, 'shared-secrets'), 'utf8'), 'API=real-7\n', 'what a link points at is untouched');
    const row = p.ledger().findLast((r) => r.type === 'result' && r.id === 'make.m2');
    assert.equal(row.result, 'pass');
    assert.equal(row.late, undefined);
  } finally {
    p.done();
  }
});

// The ledger stats count what the engine said: a work counts as stalled when `sz status` said a check was running in
// place, and as held when a judge line waited for the owner. The ledgers here are written by the engine itself.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { look } from '../engine/core.mjs';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..');

function project(life) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sz-stats-')));
  const env = { ...process.env, SZ_HEARD_DIR: join(root, '.heard'), SZ_RUN_DIR: join(root, '.running'), CLAUDE_CODE_SESSION_ID: 'stats', SZ_NTFY_DISABLE: '1' };
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const run = (file, args, input) => spawnSync(process.execPath, [join(PLUGIN, file), ...args], { cwd: root, encoding: 'utf8', env, input });
  const hook = (call) => run('hooks/gate.mjs', [], JSON.stringify({ session_id: 'stats', cwd: root, ...call }));
  const stats = () => JSON.parse(run('eval/stats.mjs', [root, '--json']).stdout)[0];
  write('shelf/life.md', life);
  hook({ hook_event_name: 'UserPromptSubmit', prompt: '만들어 줘' });
  run('bin/sz', ['start', 'shelf/life.md']);
  return { root, write, run, hook, stats, done: () => rmSync(root, { recursive: true, force: true }) };
}

test('a check that rewrites its own output and fails four times is counted as a stall, as sz status says', () => {
  const p = project(`# build\nruns: 없음\n\n## make\ngoal: out/ 이 있다\nartifact: out/**\nmust:\n- check: "${process.execPath}" make.mjs\n  on: out/**\n`);
  p.write('make.mjs', `import { writeFileSync } from 'node:fs';\nwriteFileSync(\`out/app-\${Date.now()}-\${Math.random().toString(36).slice(2, 7)}.js\`, 'bundle');\nprocess.exit(1);\n`);
  p.write('out/a.txt', 'v1');
  for (let run = 1; run <= 3; run += 1) p.run('bin/sz', ['gate', 'make.m1']);
  assert.equal(p.stats().stalls, 0, 'three failing runs are not yet a stall');
  p.run('bin/sz', ['gate', 'make.m1']);
  assert.equal(look(p.root).lines[0].stall?.fails, 4, 'the engine says the line is running in place');
  assert.equal(p.stats().stalls, 1);
  p.done();
});

test('a judge line found false of five versions in one work is counted as held once', () => {
  const p = project('# t\n## make\ngoal: 결과물이 있다\nartifact: out/**\nmust:\n- judge: 결과물을 처음 보는 사람이 쓸 수 있다\n');
  for (let n = 1; n <= 6; n += 1) {
    p.write('out/a.txt', `v${n}`);
    const at = look(p.root).lines[0].hash;
    const verdict = { sz: 'verdict', lines: [{ id: 'make.m1', at, result: 'fail', why: '봤다', findings: [{ weight: 'blocks', where: 'out/a.txt', what: `빠진 것 ${n}` }] }] };
    p.hook({ hook_event_name: 'SubagentStop', agent_id: `j${n}`, agent_type: 'sz:judge', stop_hook_active: false, last_assistant_message: `\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\`` });
    if (n === 4) assert.equal(p.stats().held, 0, 'four versions are not yet held');
  }
  assert.equal(look(p.root).lines[0].capped, true);
  assert.equal(p.stats().held, 1);
  p.done();
});

test('stats deduplicates usage and commands by began, excludes asked from run totals, maps done ratio, and breaks down by runner', () => {
  const p = project(`# t
runs: 없음

## make
goal: 결과물이 있다
artifact: out/**
must:
- judge: 첫 필수 조건
- judge: 둘째 필수 조건
done:
- judge: 권장 관찰 조건
`);
  try {
    p.write('out/a.txt', 'v1');
    const view = look(p.root);
    const [m1, m2, d1] = view.lines;
    const ledger = join(p.root, '.sz', 'ledger.jsonl');
    const began1 = '2026-12-10T01:00:00.000Z';
    const began2 = '2026-12-10T01:05:00.000Z';

    // Bundled Codex run with two lines + asked sharing one `began`: usage & commands must count ONCE, asked excluded.
    const rows = [
      { t: '2026-12-10T01:01:00.000Z', type: 'result', key: m1.key, id: m1.id, kind: 'judge', result: 'fail', hash: m1.hash, by: 'judge', runner: 'codex', model: 'gpt-6.2-sol', began: began1, commands: 7, usage: { input_tokens: 1000, output_tokens: 200 }, findings: [{ weight: 'blocks', where: 'a', what: 'b1' }, { weight: 'noted', where: 'a', what: 'n1' }] },
      { t: '2026-12-10T01:01:00.005Z', type: 'result', key: m2.key, id: m2.id, kind: 'judge', result: 'pass', hash: m2.hash, by: 'judge', runner: 'codex', model: 'gpt-6.2-sol', began: began1, commands: 7, usage: { input_tokens: 1000, output_tokens: 200 }, findings: [] },
      { t: '2026-12-10T01:01:00.010Z', type: 'result', key: 'asked', id: 'asked', kind: 'judge', result: 'pass', hash: view.asked.at, by: 'judge', runner: 'codex', model: 'gpt-6.2-sol', began: began1, commands: 7, usage: { input_tokens: 1000, output_tokens: 200 }, items: [{ item: '만들어 줘', result: 'present', where: 'out/a.txt' }] },
      // Second Codex run on a `done:` line with no usage (legacy shape).
      { t: '2026-12-10T01:06:00.000Z', type: 'result', key: d1.key, id: d1.id, kind: 'judge', result: 'cannot', hash: d1.hash, by: 'judge', runner: 'codex', model: 'gpt-6.2-sol', began: began2, commands: 3 },
      // Unmapped legacy key (not in current lifecycle.md) with no runner and no read/agent -> force unknown, runner unknown.
      { t: '2026-12-10T01:07:00.000Z', type: 'result', key: 'deadbeef0000', id: 'old.m1', kind: 'judge', result: 'pass', hash: 'abc', by: 'judge' },
    ];
    for (const row of rows) appendFileSync(ledger, `${JSON.stringify(row)}\n`);

    // Claude SubagentStop verdict records runner: 'claude' and is counted under byRunner.claude.
    const claudeVerdict = { sz: 'verdict', lines: [{ id: m1.id, at: m1.hash, result: 'pass', why: 'ok', findings: [{ weight: 'noted', where: 'out/a.txt', what: 'minor' }] }] };
    p.hook({ hook_event_name: 'SubagentStop', agent_id: 'claude-1', agent_type: 'sz:judge', stop_hook_active: false, last_assistant_message: `\`\`\`json\n${JSON.stringify(claudeVerdict)}\n\`\`\`` });

    const s = p.stats();
    assert.equal(s.verdicts, 5);
    assert.deepEqual(s.results, { pass: 3, fail: 1, cannot: 1 });
    assert.deepEqual(s.asked, { total: 1, pass: 1, fail: 0, cannot: 0 });
    assert.deepEqual(s.findings, { blocks: 1, noted: 2 });
    assert.deepEqual(s.force, { must: 3, done: 1, unknown: 1, doneRatio: 0.2 });
    assert.equal(s.runs, 4);
    assert.equal(s.commands, 10);
    assert.deepEqual(s.usage, { input_tokens: 1000, output_tokens: 200, runsWithUsage: 1, usageRate: 0.25 });
    assert.deepEqual(s.byRunner.codex, { verdicts: 3, pass: 1, fail: 1, cannot: 1, blocks: 1, noted: 1, avgBlocks: 0.33 });
    assert.deepEqual(s.byRunner.claude, { verdicts: 1, pass: 1, fail: 0, cannot: 0, blocks: 0, noted: 1, avgBlocks: 0 });
    assert.deepEqual(s.byRunner.unknown, { verdicts: 1, pass: 1, fail: 0, cannot: 0, blocks: 0, noted: 0, avgBlocks: 0 });

    // Table output reflects the exact same figures.
    const table = p.run('eval/stats.mjs', [p.root]).stdout;
    assert.match(table, /5 \(3\/1\/1\)/);
    assert.match(table, /1 \(1\/0\/0\)/);
    assert.match(table, /1\/5 \(20\.0%, 미상 1\)/);
    assert.match(table, /4\/10/);
    assert.match(table, /1000\/200 \(1\/4 25\.0%\)/);
    assert.match(table, /codex\s+3\s+1\s+1\s+1\s+1\s+0\.33/);
    assert.match(table, /claude\s+1\s+1\s+0\s+0\s+0\s+0\.00/);
  } finally {
    p.done();
  }
});

test('run through a link to the plugin, it still prints', () => {
  const p = project('# t\n## make\ngoal: 있다\nartifact: out/**\n');
  symlinkSync(PLUGIN, join(p.root, 'link'));
  const ran = spawnSync(process.execPath, [join(p.root, 'link', 'eval', 'stats.mjs'), p.root, '--json'], { encoding: 'utf8' });
  assert.equal(ran.status, 0);
  assert.equal(JSON.parse(ran.stdout || '[]').length, 1);
  p.done();
});

test('a failing verdict of the older shape lists no findings, and is not averaged in as one that found none', () => {
  const p = project('# t\n## make\ngoal: 있다\nartifact: out/**\nmust:\n- judge: 쓸 수 있다\n');
  const { key } = look(p.root).lines[0];
  const row = (more) => appendFileSync(join(p.root, '.sz', 'ledger.jsonl'), `${JSON.stringify({ t: new Date().toISOString(), type: 'result', key, id: 'make.m1', kind: 'judge', by: 'judge', result: 'fail', agent: 'a', ...more })}\n`);
  row({ hash: 'aaaaaaaaaaaa', why: '빠진 것이 있다' });
  row({ hash: 'bbbbbbbbbbbb', findings: [{ weight: 'blocks', where: 'a', what: '하나' }, { weight: 'blocks', where: 'b', what: '둘' }] });
  assert.equal(p.stats().byRunner.claude.avgBlocks, 2);
  p.done();
});

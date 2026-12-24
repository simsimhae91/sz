// What can be used here has to reach a session in any directory, not only in the one that holds the record.
// Run as Claude Code runs a hook: a process, the call on stdin, the answer on stdout.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = join(PLUGIN, 'hooks', 'tools.mjs');
const OURS = readFileSync(join(PLUGIN, 'lifecycles', 'refs', 'tools.md'), 'utf8');
const dir = mkdtempSync(join(tmpdir(), 'sz-tools-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const HERE = join(dir, 'here.md');

const start = (call, { file = HERE, home = dir, input = JSON.stringify({ cwd: dir, ...call }) } = {}) => {
  const run = spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', cwd: dir, env: { ...process.env, HOME: home, SZ_TOOLS_FILE: file } });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout === '' ? null : JSON.parse(run.stdout).hookSpecificOutput;
};

test('a session in a directory that is no sz project is told what can be used here', () => {
  writeFileSync(HERE, '## 이 컴퓨터\n\n- plotter: 도면을 뽑는다. `/opt/plotter/bin/plotter`\n');
  const told = start({ hook_event_name: 'SessionStart', source: 'startup' });
  assert.equal(told.hookEventName, 'SessionStart');
  assert.match(told.additionalContext, /`sz-image make`/);
  assert.match(told.additionalContext, /`\/opt\/plotter\/bin\/plotter`/);
});

test('the paths in what is told are paths from any directory', () => {
  const { additionalContext: text } = start({ hook_event_name: 'SessionStart' });
  assert.doesNotMatch(text, /`refs\//);
  const named = [...text.matchAll(/`(\/[^`]*\/lifecycles\/refs\/[^`]+)`/g)].map(([, path]) => path);
  assert.ok(named.length > 0);
  for (const path of named) assert.ok(readFileSync(path, 'utf8').length > 0, path);
  assert.ok(text.includes(HERE), 'names the page of this computer where it really is');
});

test('the page of this computer is the one in the home folder, and a computer without one still gets the commands of the plugin', () => {
  const home = join(dir, '한글 $& 집');
  const page = join(home, '.studio-zero', 'tools.md');
  mkdirSync(dirname(page), { recursive: true });
  const before = start({ hook_event_name: 'SessionStart' }, { file: '', home }).additionalContext;
  assert.match(before, /`sz-keys`/);
  assert.ok(before.includes(`\`${page}\``), 'says where the page is to be written');
  writeFileSync(page, '- plotter: 도면을 뽑는다. 원본은 `refs/heads/main`');
  assert.match(start({ hook_event_name: 'SessionStart' }, { file: '', home }).additionalContext, /\n- plotter: 도면을 뽑는다\. 원본은 `refs\/heads\/main`$/);
});

test('a page that is there and cannot be read is said to be so', () => {
  assert.ok(start({ hook_event_name: 'SessionStart' }, { file: dir }).additionalContext.endsWith(`${dir} 를 읽지 못했다 (EISDIR)`));
});

test('a page too long to be shown whole is cut at a line and says where the rest is', () => {
  const long = join(dir, 'long.md');
  writeFileSync(long, Array.from({ length: 400 }, (_, n) => `- tool${n}: 하는 일 ${'가'.repeat(30)}`).join('\n'));
  const { additionalContext: text } = start({ hook_event_name: 'SessionStart' }, { file: long });
  assert.ok(text.length < 10_000, `${text.length} characters, Claude Code shows at most 10,000`);
  assert.match(text, /`sz-image make`/);
  const [, shown] = text.split('\n').at(-2).match(/^- tool(\d+): 하는 일 가{30}$/);
  assert.equal(text.split('\n').at(-1), `… ${400 - 1 - Number(shown)}줄 더: ${long}`);
});

test('a call it cannot read stops nothing', () => {
  for (const input of ['', 'no json', 'null', '[]']) assert.equal(start({}, { input }), null, input);
});

test('what every session reads stays short, and says that a limit may be out of date', () => {
  assert.ok(OURS.length <= 2_000, `refs/tools.md: ${OURS.length} characters, at most 2,000`);
  assert.match(OURS, /낡았을 수 있다/);
});

test('every command the page names says how it is used when asked with --help', () => {
  const named = [...OURS.matchAll(/^- `(sz(?:-[a-z]+)?(?: [a-z]+)?)`/gm)].map(([, name]) => name);
  assert.ok(named.length >= 7, named.join(', '));
  for (const name of named) {
    const [command, ...words] = name.split(' ');
    const run = spawnSync(process.execPath, [join(PLUGIN, 'bin', command), ...words, '--help'], { encoding: 'utf8', cwd: dir });
    assert.equal(run.status, 0, `${name} --help: ${run.stderr.split('\n')[0]}`);
    assert.ok(run.stdout.includes(name), name);
  }
});

test('the agents the page names are agents of this plugin, and start without skills and connections', () => {
  const named = [...OURS.matchAll(/`sz:([a-z]+)` \(Claude Code\)/g)].map(([, name]) => name);
  assert.deepEqual(named, ['worker', 'receiver']);
  for (const name of named) assert.match(readFileSync(join(PLUGIN, 'agents', `${name}.md`), 'utf8'), /^disallowedTools: Skill, mcp__\*$/m, name);
});

// What a person typed in a project, brought back word for word from the records Claude Code keeps.
// Run as it is run: a process in the project's folder, with the records under a home of the test's own.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SAID = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'sz-said');
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sz-said-')));
after(() => rmSync(dir, { recursive: true, force: true }));
const HOME = join(dir, 'home');
const PROFILE = join(dir, 'profile');
const WORK = join(dir, 'work');
mkdirSync(WORK, { recursive: true });

const said = (args = [], { cwd = WORK, env = {} } = {}) => spawnSync(process.execPath, [SAID, ...args], { cwd, encoding: 'utf8', env: { ...process.env, HOME, CLAUDE_CONFIG_DIR: PROFILE, TZ: 'UTC', ...env } });
const typed = (text, at, more = {}) => ({ type: 'user', timestamp: at, cwd: WORK, sessionId: 's', message: { role: 'user', content: text }, ...more });
/** One session's record, as Claude Code keeps it for the folder the session was started in. */
const record = (home, folder, name, rows) => {
  const place = join(home, 'projects', folder.replace(/[^A-Za-z0-9]/g, '-'));
  mkdirSync(place, { recursive: true });
  writeFileSync(join(place, `${name}.jsonl`), rows.map((row) => JSON.stringify(row)).join('\n'));
};

test('a project nobody has typed in is said to be so', () => {
  const run = said();
  assert.equal(run.status, 1);
  assert.match(run.stderr, /말을 찾지 못했다/);
});

test('what was typed comes back word for word, oldest first, from every session and both homes', () => {
  record(PROFILE, WORK, 'b', [typed('둘째: 표는 첫 화면에서 접어 둔다', '2026-02-02T10:00:00Z')]);
  record(join(HOME, '.claude'), WORK, 'a', [typed('첫째: 색은 하나만 쓴다', '2026-02-01T09:30:00Z')]);
  const run = said();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '[2026-02-01 09:30] 첫째: 색은 하나만 쓴다\n[2026-02-02 10:00] 둘째: 표는 첫 화면에서 접어 둔다\n');
});

test('only the person’s own words: no answer, no result of a tool, nothing a program or an agent sent', () => {
  record(PROFILE, WORK, 'c', [
    { type: 'assistant', timestamp: '2026-02-03T10:00:00Z', cwd: WORK, message: { role: 'assistant', content: [{ type: 'text', text: '만드는 쪽의 대답' }] } },
    typed([{ type: 'tool_result', tool_use_id: 't', content: '명령의 결과' }], '2026-02-03T10:01:00Z'),
    typed('작업자에게 보낸 말', '2026-02-03T10:02:00Z', { isSidechain: true }),
    typed('프로그램이 시킨 말', '2026-02-03T10:03:00Z', { entrypoint: 'sdk-cli' }),
    typed('<command-name>/look</command-name><command-args>첫 화면만</command-args>', '2026-02-03T10:04:00Z'),
  ]);
  const { stdout } = said();
  assert.match(stdout, /\/look 첫 화면만/);
  assert.doesNotMatch(stdout, /대답|결과|작업자|프로그램/);
});

test('a session taken up again does not say everything twice', () => {
  const row = typed('한 번만 한 말', '2026-02-04T10:00:00Z');
  record(PROFILE, WORK, 'd', [row]);
  record(PROFILE, WORK, 'e', [row, typed('이어서 한 말', '2026-02-04T11:00:00Z')]);
  assert.equal(said().stdout.split('한 번만 한 말').length - 1, 1);
});

test('words given pick the messages that hold them all', () => {
  const { stdout } = said(['표', '접어']);
  assert.match(stdout, /둘째/);
  assert.doesNotMatch(stdout, /첫째/);
  assert.equal(said(['아무도 하지 않은 말']).status, 1);
});

test('the newest are kept when there is not room for all, and it says that earlier ones were left out', () => {
  const { stdout } = said(['--most', '40']);
  assert.match(stdout, /이어서 한 말/);
  assert.doesNotMatch(stdout, /첫째/);
  assert.match(stdout, /^\(더 앞선 말은 뺐다/);
  assert.equal(said(['--most', 'x']).status, 1);
});

test('a long page pasted in is told by its beginning, and says how much is missing', () => {
  record(PROFILE, WORK, 'f', [typed(`붙여 넣은 글 ${'가'.repeat(3000)}`, '2026-02-05T10:00:00Z')]);
  const { stdout } = said(['붙여']);
  assert.ok(stdout.length < 1400);
  assert.match(stdout, /… \(\d+자 더\)/);
});

test('a session that starts is told whose words these are and that they are no order, and nothing where nobody has spoken', () => {
  const run = said(['--start']);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^이 사람이 이 프로젝트의 지난 대화에서 한 말이다.*지금 하라는 말이 아니다.*\n\[/);
  assert.match(run.stdout, /이어서 한 말/);
  assert.ok(run.stdout.length < 10_000, 'Claude Code shows no more of what a hook says');
  const empty = join(dir, 'empty');
  mkdirSync(empty);
  assert.deepEqual([said(['--start'], { cwd: empty }).status, said(['--start'], { cwd: empty }).stdout], [0, '']);
});

test('words come back from anywhere in a record of many megabytes, in the order they were said', () => {
  const long = join(dir, 'long');
  mkdirSync(long);
  const shown = (size) => ({ type: 'user', timestamp: '2026-02-07T10:30:00Z', cwd: long, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'x'.repeat(size) }] } });
  const at = (text, time) => typed(text, `2026-02-07T${time}:00Z`, { cwd: long });
  record(PROFILE, long, 'j', [at('맨 처음', '10:00'), shown(9e6), at('가운데', '11:00'), shown(35e6), at('그다음', '12:00'), shown(9e6), at('맨 끝', '13:00')]);
  assert.equal(said([], { cwd: long }).stdout, '[2026-02-07 10:00] 맨 처음\n[2026-02-07 11:00] 가운데\n[2026-02-07 12:00] 그다음\n[2026-02-07 13:00] 맨 끝\n');
});

test('a worktree’s words belong to its repository, and another project’s words do not', () => {
  const repo = join(dir, 'repo');
  const tree = join(repo, '.claude', 'worktrees', 'side');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { cwd: repo, stdio: 'pipe' });
  mkdirSync(repo);
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'one');
  git('worktree', 'add', '-q', tree);
  record(PROFILE, repo, 'g', [typed('저장소에서 한 말', '2026-02-06T10:00:00Z', { cwd: repo })]);
  record(PROFILE, tree, 'h', [typed('작업 나무에서 한 말', '2026-02-06T11:00:00Z', { cwd: tree })]);
  record(PROFILE, `${repo}-other`, 'i', [typed('이름만 닮은 프로젝트에서 한 말', '2026-02-06T12:00:00Z', { cwd: `${repo}-other` })]);
  for (const cwd of [repo, tree]) {
    const { stdout } = said([], { cwd });
    assert.match(stdout, /저장소에서 한 말/);
    assert.match(stdout, /작업 나무에서 한 말/);
    assert.doesNotMatch(stdout, /닮은/);
  }
});

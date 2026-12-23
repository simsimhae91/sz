// The engine, driven the way a session drives it: the `sz` command in a project folder, and the hook fed the
// inputs Claude Code 2.1.335 was seen to hand it on 2026-12-03 (session_id, cwd, hook_event_name, and for each
// event: prompt / source / agent_type + last_assistant_message / stop_hook_active).

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CONTEXT_MAX_CHARS, counts, filesOf, forget, hashOf, isCatchAllGlob, judgeTargets, look, parse, specificDiskFiles, startJudgeMarker, workFiles } from '../engine/core.mjs';
import { readVerdict } from '../hooks/gate.mjs';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..');
const SZ = join(PLUGIN, 'bin', 'sz');
const HOOK = join(PLUGIN, 'hooks', 'gate.mjs');

/** A scratch project with its own place for the owner's kept words. */
function project(lifecycle) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sz-test-')));
  const heard = join(root, '.heard');
  const running = join(root, '.running');
  const session = 'test-session';
  const env = { ...process.env, SZ_HEARD_DIR: heard, SZ_RUN_DIR: running, CLAUDE_CODE_SESSION_ID: session, SZ_NTFY_DISABLE: '1' };
  const here = {
    root,
    /**
     * Writes a file now, and says so: where a kernel stamps files with the time of its last tick, a file written right
     * after the owner spoke could carry a time from before they did.
     */
    write(path, text) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
      const now = new Date();
      utimesSync(join(root, path), now, now);
    },
    /** Writes a file as it would have been before the owner next spoke. */
    writeEarlier(path, text, secondsAgo = 60) {
      here.write(path, text);
      const then = new Date(Date.now() - secondsAgo * 1000);
      utimesSync(join(root, path), then, then);
    },
    sz(...args) {
      const ran = spawnSync(process.execPath, [SZ, ...args], { cwd: root, encoding: 'utf8', env });
      return { code: ran.status, out: `${ran.stdout}${ran.stderr}` };
    },
    hook(event, more = {}) {
      const call = { session_id: session, transcript_path: join(root, 'none.jsonl'), cwd: root, hook_event_name: event, ...more };
      const ran = spawnSync(process.execPath, [HOOK], { cwd: root, encoding: 'utf8', env, input: JSON.stringify(call) });
      let said = null;
      try {
        said = ran.stdout.trim() === '' ? null : JSON.parse(ran.stdout);
      } catch {
        said = { unreadable: ran.stdout };
      }
      return { code: ran.status, said, ...(ran.stderr ? { err: ran.stderr } : {}) };
    },
    owner(text, more = {}) {
      return here.hook('UserPromptSubmit', { prompt: text, ...more });
    },
    judge(verdict, more = {}) {
      const message = typeof verdict === 'string' ? verdict : `본 것을 적는다.\n\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``;
      return here.hook('SubagentStop', { agent_id: 'a1', agent_type: 'sz:judge', stop_hook_active: false, last_assistant_message: message, ...more });
    },
    stop(more = {}) {
      return here.hook('Stop', { stop_hook_active: false, last_assistant_message: '다 됐습니다. 완료입니다.', ...more });
    },
    ledger() {
      try {
        return readFileSync(join(root, '.sz', 'ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((row) => JSON.parse(row));
      } catch {
        return [];
      }
    },
    view: () => look(root),
    line: (id) => look(root).lines.find((line) => line.id === id),
    done: () => rmSync(root, { recursive: true, force: true }),
  };
  if (lifecycle) here.write('shelf/thing.md', lifecycle);
  return here;
}

/** The judge says every entrusted thing is there. */
const present = (view, items = ['맡긴 것']) => ({ sz: 'verdict', asked: { at: view.asked.at, items: items.map((item) => ({ item, result: 'present', where: 'out/a.txt' })), saw: [] } });

const THING = `# thing
무엇이든 하나 만든다.
runs: 없음

## must
- check: test -f out/a.txt
  on: out/**

## draft
goal: 초안이 있다
artifact: draft.md
must:
- ask: 주인이 초안을 보고 이대로 가자고 했다
done:
- check: grep -q 제목 draft.md

## make
goal: 결과물이 있다
artifact: out/**
must:
- judge: 결과물을 처음 보는 사람이 쓸 수 있다
refs: refs/facts.md
`;

// ---------------------------------------------------------------------------------------------------------------

test('a lifecycle is read into stages and lines, each with an id, a force and what it looks at', () => {
  const life = parse(THING);
  assert.deepEqual(life.errors, []);
  assert.equal(life.name, 'thing');
  assert.equal(life.about, '무엇이든 하나 만든다.');
  assert.equal(life.runs, '없음');
  assert.deepEqual(life.stages.map((stage) => stage.id), ['draft', 'make']);
  assert.deepEqual(life.lines.map((line) => [line.id, line.kind, line.force, line.globs]), [
    ['must.1', 'check', 'must', ['out/**']],
    ['draft.m1', 'ask', 'must', ['draft.md']],
    ['draft.d1', 'check', 'done', ['draft.md']],
    ['make.m1', 'judge', 'must', ['out/**']],
  ]);
});

test('a line the format has no place for is refused with its line number', () => {
  const errors = (text) => parse(text).errors.map((error) => `${error.line}: ${error.message}`);
  assert.match(errors('## a\ngoal: x\nartifact: y')[0], /^1: 첫 줄은/);
  assert.match(errors('# t\n\n## a\ngoal: x\nartifact: y\n먼저 이것을 하고 그다음 저것을 한다')[0], /^6: 읽을 수 없는 줄/);
  assert.match(errors('# t\n## a\nartifact: y')[0], /^2: a: goal 이 없다/);
  assert.match(errors('# t\n## a\ngoal: x')[0], /^2: a: artifact 가 없다/);
  assert.match(errors('# t\n## a\ngoal: x\nartifact: y\ndone:\n- look: 본다')[0], /^6: 조건은 check, judge, ask/);
  assert.match(errors('# t\n## a\ngoal: x\nartifact: y\n- check: true')[0], /^5: 조건 줄은 must: 나 done: 아래/);
  assert.match(errors('# t\n## a\ngoal: x\nartifact: y\ndone: 다 됐다')[0], /^5: done: 뒤는 비우고/);
  assert.match(errors('# t\n## a\ngoal: x\nartifact: y\n## a\ngoal: x\nartifact: z')[0], /^5: 단계 이름이 두 번/);
  assert.match(errors('# t\n## a\ngoal: x\nartifact: y\ndone:\n- check: true\nmust:\n- check: true')[0], /^6: 같은 조건이 a\.m1 에도 있다/);
  assert.match(errors('# t\n설명')[0], /단계\(## <이름>\)가 하나도 없다/);
  assert.match(errors('# t\n## asked\ngoal: x\nartifact: y')[0], /^2: 단계 이름으로 쓸 수 없다/);
});

test('files: a folder stands for what is in it, and the ledger, .git and node_modules are never part of the work', () => {
  const p = project();
  for (const path of ['src/a.js', 'src/deep/b.js', 'src/node_modules/x/index.js', '.git/config', '.DS_Store', '.sz/ledger.jsonl', '.sz/brief.md', '.sz/spike/.DS_Store', 'README.md']) p.write(path, path);
  assert.deepEqual(filesOf(p.root, ['src']), ['src/a.js', 'src/deep/b.js']);
  assert.deepEqual(filesOf(p.root, ['src/**']), ['src/a.js', 'src/deep/b.js']);
  assert.deepEqual(filesOf(p.root, ['.sz/brief.md']), ['.sz/brief.md']);
  assert.deepEqual(filesOf(p.root, ['.sz/**']), ['.sz/brief.md']);
  assert.deepEqual(filesOf(p.root, ['**']), ['README.md', 'src/a.js', 'src/deep/b.js']);
  assert.deepEqual(filesOf(p.root, ['nothing/**', 'missing.md']), []);
  const before = hashOf(p.root, filesOf(p.root, ['src']));
  utimesSync(join(p.root, 'src/a.js'), new Date(), new Date());
  assert.equal(hashOf(p.root, filesOf(p.root, ['src'])), before, 'the same content is the same version');
  p.write('src/a.js', 'changed');
  assert.notEqual(hashOf(p.root, filesOf(p.root, ['src'])), before);
  assert.equal(hashOf(p.root, []), 'none');
  p.done();
});

test("what a project keeps out of its own history is not the work: a build folder is neither counted nor read", () => {
  const p = project(`# made\n만든 것\n\n## build\ngoal: 돌아간다\nartifact: **, .sz/kept/**\nmust:\n- judge: 켜진다\n`);
  if (spawnSync('git', ['init', '-q'], { cwd: p.root }).status !== 0) return p.done(); // no git here: there is no list to go by
  p.write('.gitignore', 'out/\n*.log\n.sz/kept/\n');
  p.write('src/app.js', 'run()');
  p.write('out/bundle.js', 'built');
  p.write('src/run.log', 'ran');
  p.write('.sz/kept/note.md', '적어 둔 것');
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  const files = p.view().stages[0].files;
  assert.ok(files.includes('src/app.js'));
  assert.ok(!files.includes('out/bundle.js') && !files.includes('src/run.log'), files.join(', '));
  assert.ok(files.includes('.sz/kept/note.md'), "the engine's own folder goes by what the lifecycle names");
  assert.ok(!p.view().asked.files.includes('out/bundle.js'), 'nor is it part of what the owner entrusted');
  const before = p.line('build.m1').hash;
  p.write('out/bundle.js', 'built again');
  assert.equal(p.line('build.m1').hash, before, 'building again is not a change to the work');
  p.write('src/app.js', 'run(2)');
  assert.notEqual(p.line('build.m1').hash, before);
  p.done();
});

test('a stage whose artifact is ignored by git still blocks once this work builds into it, even before gate is named', () => {
  const p = project(`# shipit\n빌드해서 내보낸다\n\n## build\ngoal: dist/ 에 번들이 있다\nartifact: dist/**\nmust:\n- check: "${process.execPath}" build.mjs\n`);
  if (spawnSync('git', ['init', '-q'], { cwd: p.root }).status !== 0) return p.done();
  p.write('.gitignore', 'node_modules\ndist/\n');
  p.write('src.js', '원본\n');
  p.write('build.mjs', `import { mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync('dist', { recursive: true });\nwriteFileSync('dist/app.js', 'built ' + Date.now());\nconsole.log('빌드 실패: 3 errors');\nprocess.exit(1);\n`);
  p.owner('빌드해 줘');
  p.sz('start', 'shelf/thing.md');
  assert.equal(p.view().stages[0].seen, 0);
  assert.equal(p.line('build.m1').blocks, false);

  // Session runs the build itself before ever calling `sz gate`.
  assert.equal(spawnSync(process.execPath, ['build.mjs'], { cwd: p.root }).status, 1);
  forget(p.root);
  const view = p.view();
  assert.equal(view.stages[0].files.length, 0);
  assert.equal(view.stages[0].seen, 1);
  assert.notEqual(p.line('build.m1').hash, 'none');
  assert.equal(p.line('build.m1').blocks, true);
  assert.equal(view.status, 'going');

  const status = p.sz('status');
  assert.match(status.out, /build · 있음\(1, 무시됨\)/);
  assert.match(status.out, /이 줄이 보는 경로가 모두 프로젝트의 무시 목록에 있다: `dist\/\*\*`/);

  const gated = p.sz('gate');
  assert.equal(gated.code, 1);
  assert.match(gated.out, /통과 못 함 · build\.m1/);
  p.done();
});

test('an ignored artifact already on disk before start does not block until this work changes it', () => {
  const p = project(`# shipit\n빌드해서 내보낸다\n\n## build\ngoal: dist/ 에 번들이 있다\nartifact: dist/**\nmust:\n- check: "${process.execPath}" build.mjs\n`);
  if (spawnSync('git', ['init', '-q'], { cwd: p.root }).status !== 0) return p.done();
  p.write('.gitignore', 'dist/\n');
  p.write('dist/app.js', 'already here');
  p.write('build.mjs', `import { writeFileSync } from 'node:fs';\nwriteFileSync('dist/app.js', 'changed ' + Date.now());\nprocess.exit(1);\n`);
  p.owner('문서만 손봐 줘');
  p.sz('start', 'shelf/thing.md');
  assert.equal(p.view().stages[0].seen, 1);
  assert.equal(p.line('build.m1').blocks, false);
  const idle = p.sz('gate');
  assert.doesNotMatch(idle.out, /통과 못 함|통과 ·/);

  p.write('dist/app.js', 'rebuilt by this work');
  forget(p.root);
  assert.equal(p.line('build.m1').blocks, true);
  const gated = p.sz('gate');
  assert.equal(gated.code, 1);
  assert.match(gated.out, /통과 못 함 · build\.m1/);
  p.done();
});

test('a passing build into an ignored artifact folder clears the blocking check and is not reported as skipped', () => {
  const p = project(`# shipit\n빌드해서 내보낸다\n\n## build\ngoal: dist/ 에 번들이 있다\nartifact: dist/**\nmust:\n- check: "${process.execPath}" build.mjs\n`);
  if (spawnSync('git', ['init', '-q'], { cwd: p.root }).status !== 0) return p.done();
  p.write('.gitignore', 'dist/\n');
  p.write('build.mjs', `import { mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync('dist', { recursive: true });\nwriteFileSync('dist/app.js', 'ok');\n`);
  p.owner('빌드해 줘');
  p.sz('start', 'shelf/thing.md');
  assert.equal(spawnSync(process.execPath, ['build.mjs'], { cwd: p.root }).status, 0);
  forget(p.root);
  const gated = p.sz('gate');
  assert.match(gated.out, /통과 · build\.m1/);
  assert.equal(p.line('build.m1').state, 'pass');
  assert.equal(p.view().blocking.some((line) => line.id === 'build.m1'), false);
  p.judge({ ...present(p.view()) });
  const closed = p.hook('Stop');
  assert.equal(p.view().status, 'closed');
  assert.doesNotMatch(closed?.systemMessage ?? '', /만들지 않은 단계/);
  assert.doesNotMatch(p.sz('status').out, /build · 없음/);
  p.done();
});

test('ignored-artifact status warning also appears on judge and ask lines looking only at ignored paths', () => {
  const p = project(`# shipit\n빌드해서 내보낸다\n\n## build\ngoal: dist/ 에 번들이 있다\nartifact: dist/**\nmust:\n- judge: 번들이 켜진다\n- ask: 주인이 번들을 확인했다\n`);
  if (spawnSync('git', ['init', '-q'], { cwd: p.root }).status !== 0) return p.done();
  p.write('.gitignore', 'dist/\n');
  p.owner('빌드해 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('dist/app.js', 'built');
  forget(p.root);
  const status = p.sz('status').out;
  assert.match(status, /build · 있음\(1, 무시됨\)/);
  const warns = status.match(/이 줄이 보는 경로가 모두 프로젝트의 무시 목록에 있다: `dist\/\*\*`/g) ?? [];
  assert.equal(warns.length, 2, status);
  p.done();
});

test('gitignored-only judge line hashes disk contents: pass goes stale on edit and distinct fails count toward looks', () => {
  const p = project(`# shipit\n빌드해서 내보낸다\n\n## build\ngoal: dist/ 에 번들이 있다\nartifact: dist/**\nmust:\n- judge: 번들이 켜진다\n`);
  if (spawnSync('git', ['init', '-q'], { cwd: p.root }).status !== 0) return p.done();
  try {
    p.write('.gitignore', 'dist/\n');
    p.owner('번들 만들어 줘');
    p.sz('start', 'shelf/thing.md');
    p.write('dist/app.js', 'A');
    forget(p.root);
    const hashA = p.line('build.m1').hash;
    assert.notEqual(hashA, 'none');
    assert.equal(p.line('build.m1').ignored, true);
    p.judge({ sz: 'verdict', lines: [{ id: 'build.m1', at: hashA, result: 'pass', why: '켜진다', findings: [] }] });
    assert.equal(p.line('build.m1').state, 'pass');

    p.write('dist/app.js', 'B');
    forget(p.root);
    assert.notEqual(p.line('build.m1').hash, hashA);
    assert.equal(p.line('build.m1').state, 'stale');
    assert.equal(p.view().blocking.some((line) => line.id === 'build.m1'), true);

    for (let i = 1; i <= 5; i += 1) {
      p.write('dist/app.js', `broken-${i}`);
      forget(p.root);
      const h = p.line('build.m1').hash;
      p.judge({ sz: 'verdict', lines: [{ id: 'build.m1', at: h, result: 'fail', why: `결함 ${i}`, findings: [{ weight: 'blocks', where: 'dist/app.js', what: `깨짐 ${i}` }] }] }, { agent_id: `a-${i}` });
      assert.equal(p.line('build.m1').looks, i);
    }
    assert.equal(p.line('build.m1').capped, true);
  } finally {
    p.done();
  }
});

test('gitignored-only check line goes stale when disk file changes and counts failChain deterministically', () => {
  const p = project(`# shipit\n빌드해서 내보낸다\n\n## build\ngoal: dist/ 에 번들이 있다\nartifact: dist/**\nmust:\n- check: "${process.execPath}" check.mjs\n`);
  if (spawnSync('git', ['init', '-q'], { cwd: p.root }).status !== 0) return p.done();
  try {
    p.write('.gitignore', 'dist/\n');
    p.write('check.mjs', `import { readFileSync } from 'node:fs';\nprocess.exit(readFileSync('dist/app.js', 'utf8') === 'ok' ? 0 : 1);\n`);
    p.owner('번들 검증해 줘');
    p.sz('start', 'shelf/thing.md');
    p.write('dist/app.js', 'ok');
    forget(p.root);
    assert.match(p.sz('gate').out, /통과 · build\.m1/);
    assert.equal(p.line('build.m1').state, 'pass');

    p.write('dist/app.js', 'broken');
    forget(p.root);
    assert.equal(p.line('build.m1').state, 'stale');
    for (let i = 0; i < 4; i += 1) assert.equal(p.sz('gate').code, 1);
    assert.deepEqual(p.line('build.m1').stall, { fails: 4 });
  } finally {
    p.done();
  }
});

test('gitignored-only ask line routes to owner, refuses stale answer after file edit, and passes on fresh confirmation', () => {
  const p = project(`# shipit\n빌드해서 내보낸다\n\n## build\ngoal: dist/ 에 번들이 있다\nartifact: dist/**\nmust:\n- ask: 주인이 번들을 확인했다\n`);
  if (spawnSync('git', ['init', '-q'], { cwd: p.root }).status !== 0) return p.done();
  try {
    p.write('.gitignore', 'dist/\n');
    p.owner('번들 만들어 줘');
    p.sz('start', 'shelf/thing.md');
    p.writeEarlier('dist/app.js', 'v1', 30);
    forget(p.root);
    const blocking = p.view().blocking.find((line) => line.id === 'build.m1');
    assert.equal(blocking?.who, 'owner');

    p.owner('v1 확인했다');
    p.write('dist/app.js', 'v2');
    const future = new Date(Date.now() + 5000);
    utimesSync(join(p.root, 'dist/app.js'), future, future);
    forget(p.root);
    const refused = p.sz('answer', 'yes', 'build.m1');
    assert.notEqual(refused.code, 0);
    assert.match(refused.out, /바뀌었다/);

    p.writeEarlier('dist/app.js', 'v2', 10);
    forget(p.root);
    p.owner('v2 도 확인했다');
    const accepted = p.sz('answer', 'yes', 'build.m1');
    assert.equal(accepted.code, 0, accepted.out);
    assert.equal(p.line('build.m1').state, 'pass');
  } finally {
    p.done();
  }
});

test('asked goes stale when a single gitignored-only stage changes on disk', () => {
  const p = project(`# shipit\n빌드해서 내보낸다\n\n## build\ngoal: dist/ 에 번들이 있다\nartifact: dist/**\nmust:\n- judge: 번들이 켜진다\n`);
  if (spawnSync('git', ['init', '-q'], { cwd: p.root }).status !== 0) return p.done();
  try {
    p.write('.gitignore', 'dist/\n');
    p.owner('번들 만들어 줘');
    p.sz('start', 'shelf/thing.md');
    p.write('dist/app.js', 'A');
    forget(p.root);
    assert.ok(p.view().asked.files.includes('dist/app.js'));
    const view = p.view();
    p.judge({ sz: 'verdict', asked: { at: view.asked.at, items: [{ item: '번들', result: 'present', where: 'dist/app.js' }], saw: [] } });
    assert.equal(p.view().asked.state, 'pass');

    p.write('dist/app.js', 'B');
    forget(p.root);
    assert.equal(p.view().asked.state, 'stale');
  } finally {
    p.done();
  }
});

test('catch-all artifact glob never hashes gitignored folders like .venv or target', () => {
  const p = project(`# repo\n전체 저장소\n\n## build\ngoal: 돌아간다\nartifact: **\nmust:\n- judge: 돌아간다\n\n## empty\ngoal: 빈 전역\nartifact: **, !.gitignore, !shelf/**\nmust:\n- judge: 빈 전역 확인\n`);
  if (spawnSync('git', ['init', '-q'], { cwd: p.root }).status !== 0) return p.done();
  try {
    p.write('.gitignore', '.venv/\ntarget/\n');
    p.write('.venv/lib/pkg.py', 'v1');
    p.write('target/debug/app', 'bin1');
    p.owner('확인해 줘');
    p.sz('start', 'shelf/thing.md');
    const view = p.view();
    const buildStage = view.stages[0];
    const buildLine = view.lines.find((line) => line.id === 'build.m1');
    assert.ok(!buildStage.files.some((file) => file.startsWith('.venv/') || file.startsWith('target/')), buildStage.files.join(', '));
    assert.ok(!buildLine.files.some((file) => file.startsWith('.venv/') || file.startsWith('target/')), buildLine.files.join(', '));
    assert.equal(buildStage.seen, buildStage.files.length);
    const beforeDiskHash = buildStage.diskHash;
    const beforeLineHash = buildLine.hash;

    // Even when a catch-all stage has zero tracked files, specificDiskFiles skips catch-all globs.
    const emptyStage = view.stages[1];
    assert.equal(emptyStage.files.length, 0);
    assert.equal(emptyStage.seen, 0);
    assert.equal(emptyStage.diskHash, 'none');

    p.write('.venv/lib/pkg.py', 'v2');
    p.write('.venv/lib/more.py', 'v3');
    p.write('target/debug/app', 'bin2');
    forget(p.root);
    const after = p.view();
    assert.equal(after.stages[0].diskHash, beforeDiskHash);
    assert.equal(after.stages[0].seen, after.stages[0].files.length);
    assert.equal(after.lines.find((line) => line.id === 'build.m1').hash, beforeLineHash);
    assert.equal(after.stages[1].seen, 0);
    assert.equal(after.stages[1].diskHash, 'none');
  } finally {
    p.done();
  }
});

test('isCatchAllGlob and specificDiskFiles distinguish root wildcards from concrete paths and keep negative globs', () => {
  for (const glob of ['*', '**', '**/*', './**', '*.js', '**/*.js', '*/**']) assert.equal(isCatchAllGlob(glob), true, glob);
  for (const glob of ['dist/', 'dist/**', './dist/**', 'src/**/x', '.sz/**', '**/foo', 'app.js']) assert.equal(isCatchAllGlob(glob), false, glob);

  const p = project(`# repo\n경로 분류\n\n## build\ngoal: 번들이 있다\nartifact: dist/**\n`);
  try {
    p.write('dist/app.js', 'ok');
    p.write('dist/app.js.map', 'map');
    p.write('nested/foo', 'named');
    p.write('.venv/other.py', 'ignored');
    assert.deepEqual(specificDiskFiles(p.root, ['dist/**', '!**/*.map']), ['dist/app.js']);
    assert.deepEqual(specificDiskFiles(p.root, ['**/foo']), ['nested/foo']);
    assert.deepEqual(specificDiskFiles(p.root, ['**', '!.sz/**']), []);
  } finally {
    p.done();
  }
});

test("a pattern that begins with ! takes files away from its own list, so one stage can be everything but the others' work", () => {
  const p = project(`# both\n둘\n\n## art\ngoal: 그림이 있다\nartifact: art/**\n\n## build\ngoal: 돌아간다\nartifact: **, !art/**, .sz/sim.md\nmust:\n- judge: 켜진다\n`);
  p.owner('그림만 그려 줘');
  p.sz('start', 'shelf/thing.md');
  const before = p.line('build.m1').hash;
  p.write('art/hero.png', 'png');
  assert.deepEqual(p.view().stages.map((stage) => stage.files.includes('art/hero.png')), [true, false]);
  assert.equal(p.line('build.m1').hash, before, "another stage's file is not part of this one");
  assert.equal(p.line('build.m1').blocks, false, 'so making only the art does not call for a look at the build');
  assert.ok(p.view().asked.files.includes('art/hero.png'), 'the whole work still holds it');
  p.write('.sz/sim.md', '1000 runs');
  assert.equal(p.line('build.m1').blocks, true);
  p.done();
});

test('one look walks each list of paths once, and stats and reads each file once, however many lines look at it', () => {
  const p = project(`# t\n## make\ngoal: 결과물이 있다\nartifact: out/**\nmust:\n${Array.from({ length: 10 }, (_, k) => `- judge: 문장 ${k + 1}`).join('\n')}\n## also\ngoal: 하나 더\nartifact: out/**, notes.md\ndone:\n- judge: 하나 더 있다\n`);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  for (let n = 0; n < 20; n += 1) p.write(`out/f${n}.txt`, `v${n}`);
  p.write('notes.md', '메모');
  for (const key of Object.keys(counts)) counts[key] = 0;
  const view = look(p.root);
  assert.equal(view.lines.length, 11);
  assert.deepEqual({ ...counts }, { lists: 2, walks: 2, stat: 21, read: 21 }, 'two lists (out/**; out/** with notes.md), 21 files');
  p.done();
});

test('lists that share a pattern share its walk: naming one more file beside ** does not walk the project again', () => {
  const p = project('# t\n## make\ngoal: 결과물이 있다\nartifact: **\nmust:\n- judge: 하나\n- judge: 둘\n  on: **, notes.md\n- judge: 셋\n  on: **, notes.md, more.md\n- judge: 넷\n  on: **, !out/**\n');
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  p.write('notes.md', '메모');
  for (const key of Object.keys(counts)) counts[key] = 0;
  const lines = look(p.root).lines;
  assert.equal(counts.walks, 4, '**, notes.md, more.md, out/**');
  assert.ok(lines[0].files.includes('out/a.txt'));
  assert.equal(lines[3].files.includes('out/a.txt'), false);
  p.done();
});

test('what the hook has read it does not read again at the next stop, while each file stays the same file', async () => {
  const p = project(THING);
  p.owner('하나 만들어 줘');
  p.sz('start', 'shelf/thing.md');
  for (let n = 0; n < 6; n += 1) p.write(`out/f${n}.txt`, `v${n}`);
  const env = { ...process.env, SZ_HEARD_DIR: join(p.root, '.heard'), SZ_RUN_DIR: join(p.root, '.running'), SZ_NTFY_DISABLE: '1', SZ_STATS: '1' };
  const readAtStop = () => {
    const ran = spawnSync(process.execPath, [HOOK], { cwd: p.root, encoding: 'utf8', env, input: JSON.stringify({ session_id: 'test-session', cwd: p.root, hook_event_name: 'Stop' }) });
    return Number(/read (\d+)/.exec(ran.stderr)?.[1]);
  };
  const all = p.view().asked.files.length;
  assert.equal(readAtStop(), all);
  assert.equal(readAtStop(), all, 'a file changed a moment ago is read again: a second change could carry the same time');
  await new Promise((ready) => setTimeout(ready, 2_100));
  readAtStop();
  assert.equal(readAtStop(), 0);

  // Same size, and the time of its last change put back: it is still not the file that was read.
  const file = join(p.root, 'out', 'f0.txt');
  const { atime, mtime } = statSync(file);
  writeFileSync(file, 'w0');
  utimesSync(file, atime, mtime);
  assert.equal(readAtStop(), 1);
  assert.equal(p.ledger().findLast((record) => record.type === 'told').at.includes('unreadable'), false);

  // What was kept is no more than a saving: broken or gone, every file is read.
  const [kept] = readdirSync(join(p.root, '.running')).map((dir) => join(p.root, '.running', dir, 'reads'));
  writeFileSync(kept, '{"out/f1.txt": 3');
  assert.equal(readAtStop(), all);
  p.done();
});

test('a closed work costs a prompt nothing: the hook does not look, and writes nothing', () => {
  const p = project(THING);
  p.owner('하나 만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  p.judge({ ...present(p.view()), lines: [{ id: 'make.m1', at: p.line('make.m1').hash, result: 'pass', why: '봤다' }] });
  p.sz('gate');
  assert.equal(p.view().status, 'closed');
  const before = p.ledger().length;
  const call = { session_id: 'test-session', cwd: p.root, hook_event_name: 'UserPromptSubmit', prompt: '고마워요' };
  for (const event of ['UserPromptSubmit', 'Stop', 'SessionStart']) {
    const ran = spawnSync(process.execPath, [HOOK], { cwd: p.root, encoding: 'utf8', input: JSON.stringify({ ...call, hook_event_name: event }), env: { ...process.env, SZ_HEARD_DIR: join(p.root, '.heard'), SZ_STATS: '1' } });
    assert.match(ran.stderr, /lists 0 · stat 0 · read 0/, event);
  }
  assert.equal(p.ledger().length, before);
  p.done();
});

/** The words of this work, as the ledger keeps them. */
const saidIn = (p) => p.ledger().filter((record) => record.type === 'said').map((record) => record.text);

test('a request typed in more than one message before the work starts is taken whole, in the order typed', () => {
  const p = project(ONE);
  p.owner('첫째: 로그인 화면');
  p.hook('UserPromptSubmit', { prompt: '하위 폴더에서: 비밀번호 찾기도', cwd: join(p.root, 'src') });
  p.owner('셋째: sz 로 해 줘');
  p.sz('start', 'shelf/thing.md');
  assert.deepEqual(saidIn(p), ['첫째: 로그인 화면', '하위 폴더에서: 비밀번호 찾기도', '셋째: sz 로 해 줘']);
  assert.deepEqual(p.view().words.map((said) => said.text), saidIn(p));
  p.done();
});

test('what the owner typed in another folder, or in a folder whose name only begins the same, is not this work', () => {
  const p = project(ONE);
  const twin = `${p.root}-2`;
  const other = `${p.root}-other`;
  mkdirSync(twin, { recursive: true });
  mkdirSync(join(other, 'deep'), { recursive: true });
  p.owner('이 폴더의 일');
  p.hook('UserPromptSubmit', { prompt: '다른 폴더의 일', cwd: join(other, 'deep') });
  p.hook('UserPromptSubmit', { prompt: '이름이 비슷한 폴더의 일', cwd: twin });
  // The same folder spelled through a link (as /var and /private/var are on macOS) is this folder.
  const link = `${p.root}-link`;
  symlinkSync(p.root, link);
  p.hook('UserPromptSubmit', { prompt: '링크로 들어온 이 폴더', cwd: link });
  p.sz('start', 'shelf/thing.md');
  assert.deepEqual(saidIn(p), ['이 폴더의 일', '링크로 들어온 이 폴더']);
  rmSync(twin, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
  rmSync(link, { force: true });
  p.done();
});
test('a session opened in the folder that holds the project keeps what the owner typed there', () => {
  // The session's folder is above the project; the work is started in the project below it.
  const p = project(ONE);
  p.hook('UserPromptSubmit', { prompt: '위 폴더에서 연 세션의 요청', cwd: dirname(p.root) });
  p.owner('이 폴더의 일');
  p.sz('start', 'shelf/thing.md');
  assert.deepEqual(saidIn(p), ['위 폴더에서 연 세션의 요청', '이 폴더의 일']);
});


test('a kept message an older engine wrote (one object, not a list) is still read, and a gone folder does not stop the reading', () => {
  const p = project(ONE);
  const file = join(p.root, '.heard', 'test-session.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ t: new Date(Date.now() - 1000).toISOString(), text: '예전 모양으로 남은 말', cwd: p.root, session: 'test-session' }));
  p.hook('UserPromptSubmit', { prompt: '지워진 폴더에서 친 말', cwd: join(p.root, 'gone', 'away') });
  p.owner('새로 친 말');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).length, 3, 'the old message became the first of a list');
  p.sz('start', 'shelf/thing.md');
  assert.deepEqual(saidIn(p), ['예전 모양으로 남은 말', '지워진 폴더에서 친 말', '새로 친 말']);
  p.done();
});

test('the list keeps the last 20 messages, and start writes none of them twice', () => {
  const p = project(ONE);
  for (let n = 1; n <= 23; n += 1) p.owner(`말 ${n}`);
  const file = join(p.root, '.heard', 'test-session.json');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).map((heard) => heard.text), Array.from({ length: 20 }, (_, k) => `말 ${k + 4}`));
  p.sz('start', 'shelf/thing.md');
  p.sz('start', 'shelf/thing.md');
  assert.equal(saidIn(p).length, 20);
  p.done();
});

test('the next work in a folder takes only what was typed after the last one, not its words again', () => {
  const p = project(THING);
  p.owner('첫 일: 하나 만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  p.judge({ ...present(p.view()), lines: [{ id: 'make.m1', at: p.line('make.m1').hash, result: 'pass', why: '봤다' }] });
  p.sz('gate');
  assert.equal(p.view().status, 'closed');
  p.owner('다음 일: 하나 더');
  p.owner('다음 일의 두 번째 말');
  p.sz('start');
  assert.deepEqual(p.view().words.map((said) => said.text), ['다음 일: 하나 더', '다음 일의 두 번째 말']);
  assert.equal(saidIn(p).filter((text) => text === '첫 일: 하나 만들어 줘').length, 1);
  p.done();
});

test('start copies the lifecycle, keeps the blocking lines as the owner-confirmed list, and takes the words that asked for the work', () => {
  const p = project(THING);
  p.owner('/sz:run thing 하나 만들어 줘');
  assert.deepEqual(p.ledger(), [], 'nothing is written into a folder that has no work');
  const started = p.sz('start', 'shelf/thing.md');
  assert.equal(started.code, 0, started.out);
  assert.match(started.out, /sz · thing · 진행 중/);
  const ledger = p.ledger();
  assert.deepEqual(ledger.map((record) => record.type), ['start', 'said']);
  assert.equal(ledger[0].baseline.length, 3);
  assert.equal(ledger[1].text, '/sz:run thing 하나 만들어 줘');
  assert.equal(readFileSync(join(p.root, '.sz/lifecycle.md'), 'utf8'), THING);
  p.sz('start');
  assert.equal(p.ledger().length, 2, 'starting a work that is open starts nothing');
  p.owner('색은 파랑으로');
  assert.deepEqual(p.ledger().filter((record) => record.type === 'said').map((record) => record.text), ['/sz:run thing 하나 만들어 줘', '색은 파랑으로']);
  p.owner('<task-notification>agent finished</task-notification>');
  assert.equal(p.ledger().filter((record) => record.type === 'said').length, 2, "the harness's own messages are not the owner's words");
  p.done();
});

test('start refuses a file that is not a lifecycle, with line numbers, and writes nothing', () => {
  const p = project('# broken\n## a\ngoal: x\n');
  const started = p.sz('start', 'shelf/thing.md');
  assert.equal(started.code, 2);
  assert.match(started.out, /2번 줄: a: artifact 가 없다/);
  assert.deepEqual(p.ledger(), []);
  assert.equal(p.sz('start', 'no-such').code, 2);
  p.done();
});

test("a stage's must applies once this work makes that stage's artifact; before that it is only on the recommended path", () => {
  const p = project(THING);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  assert.equal(p.line('draft.m1').blocks, false);
  assert.equal(p.line('make.m1').blocks, false);
  assert.deepEqual(p.view().blocking.map((line) => line.id), ['must.1', 'asked']);
  p.write('draft.md', '제목\n');
  assert.equal(p.line('draft.m1').blocks, true);
  assert.deepEqual(p.view().blocking.map((line) => [line.id, line.who]), [['must.1', 'do'], ['draft.m1', 'owner'], ['asked', 'later']]);
  p.done();
});

test("what was already in the folder is not this work's to answer for until the work changes it, or a look at it has gone old", () => {
  const p = project(THING);
  p.write('draft.md', '전부터 있던 초안\n');
  p.write('out/a.txt', '전부터 있던 것');
  p.owner('맨 위 조건만 봐 줘');
  p.sz('start', 'shelf/thing.md');
  assert.deepEqual([p.line('draft.m1').blocks, p.line('make.m1').blocks], [false, false], 'stages this work has not touched do not block');
  assert.match(p.sz('status').out, /\(이 단계를 만들거나 바꾸면 필수\) 본 적 없음 · make\.m1/);
  assert.deepEqual(p.view().blocking.map((line) => line.id), ['must.1', 'asked']);

  p.write('out/a.txt', '이번 일에서 고친 것');
  assert.equal(p.line('make.m1').blocks, true, 'changed in this work: now it has to be seen');
  assert.equal(p.line('draft.m1').blocks, false);
  p.write('out/a.txt', '전부터 있던 것');
  assert.equal(p.line('make.m1').blocks, false, 'put back as it was: nothing of this work is in it');

  // Looked at once, then changed outside any work: the next work starts with a look that has gone old.
  p.write('out/a.txt', '이번 일에서 고친 것');
  p.judge({ sz: 'verdict', lines: [{ id: 'make.m1', at: p.line('make.m1').hash, result: 'pass', why: '봤다' }], asked: { at: p.view().asked.at, items: [{ item: '맨 위 조건', result: 'present', where: 'out/a.txt' }], saw: [] } });
  p.sz('gate');
  assert.equal(p.view().status, 'closed');
  p.write('out/a.txt', '일과 일 사이에 누가 바꾼 것');
  p.owner('다음 일');
  p.sz('start');
  assert.equal(p.line('make.m1').state, 'stale');
  assert.equal(p.line('make.m1').blocks, true, 'a line that was looked at before and has changed since blocks, whoever changed it');
  p.done();
});

test('gate runs the blocking checks that have no pass for this version, and only those', () => {
  const p = project(THING.replace('test -f out/a.txt', 'echo ran >> .sz/count; test -f out/a.txt'));
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  const runs = () => readFileSync(join(p.root, '.sz/count'), 'utf8').trim().split('\n').length;

  let gate = p.sz('gate');
  assert.equal(gate.code, 1);
  assert.match(gate.out, /통과 못 함 · must\.1/);
  assert.equal(p.line('must.1').state, 'fail');
  p.write('out/a.txt', 'v1');
  assert.equal(p.line('must.1').state, 'stale', 'a failure of an earlier version is not a failure of this one');
  gate = p.sz('gate');
  assert.match(gate.out, /통과 · must\.1/);
  assert.equal(runs(), 2);
  p.sz('gate');
  p.sz('gate');
  assert.equal(runs(), 2, 'a pass for this version is not run again');
  p.write('out/a.txt', 'v2');
  p.sz('gate');
  assert.equal(runs(), 3, 'a new version is looked at again');

  assert.equal(p.line('draft.d1').state, 'unseen', 'a recommended check is not run unless asked for');
  p.write('draft.md', '본문만\n');
  assert.match(p.sz('gate', 'draft.d1').out, /통과 못 함 · draft\.d1/);
  assert.equal(p.line('draft.d1').state, 'fail');
  assert.equal(p.view().blocking.some((line) => line.id === 'draft.d1'), false, 'what a recommended line showed never blocks');
  assert.match(p.sz('status').out, /관찰 \(권장 줄의 결과\. 완료를 막지 않는다\)\n {2}지금 버전에서 통과 못 함 · draft\.d1/);
  assert.equal(p.sz('gate', 'make.m1').code, 2, 'gate does not stand in for a judge');
  p.done();
});

test("a check's pass is of the version its command left, and says which file the command changed", () => {
  const p = project('# probe\n## make\ngoal: out/ 에 파일이 있다\nartifact: out/**\nmust:\n- check: node make.mjs\n');
  p.write('make.mjs', "import { writeFileSync } from 'node:fs';\nwriteFileSync(`out/app-${Date.now()}.txt`, 'x');\n");
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/app.txt', 'x');
  const runs = () => p.ledger().filter((record) => record.type === 'result').length;

  const gate = p.sz('gate');
  assert.match(gate.out, /통과 · make\.m1/);
  assert.equal(p.line('make.m1').state, 'pass', 'one gate: a pass of the version on disk now');
  assert.match(gate.out, /out\/app-\d+\.txt/, 'names the file the command changed');
  assert.match(gate.out, /on:/, 'and says to narrow on: if that file is not what the check is about');
  const row = p.ledger().at(-1);
  assert.equal(row.hash, p.line('make.m1').hash);
  assert.notEqual(row.was, row.hash, 'the version before the command is kept beside it');

  p.sz('gate');
  assert.equal(runs(), 1, 'a second gate finds a pass for this version and runs nothing');
  p.sz('gate', 'make.m1');
  assert.equal(runs(), 2, 'named, it runs again');
  assert.equal(p.line('make.m1').state, 'pass', 'and the pass moves to the version it left');
  p.done();
});

test('a check that writes nothing is recorded as before: the version it looked at, nothing more said', () => {
  const p = project(THING);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  const gate = p.sz('gate');
  assert.doesNotMatch(gate.out, /on:/);
  const row = p.ledger().filter((record) => record.type === 'result').at(-1);
  assert.equal(row.hash, p.line('must.1').hash);
  assert.equal('was' in row, false);
  p.done();
});

test('a command that could not run is "could not look", not false, and not a pass', () => {
  const p = project(THING.replace('test -f out/a.txt', 'no-such-command-anywhere --version'));
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  const gate = p.sz('gate');
  assert.match(gate.out, /확인 못 함 · must\.1/);
  assert.equal(p.line('must.1').state, 'cannot');
  assert.equal(p.view().blocking.find((line) => line.id === 'must.1').who, 'cannot');
  assert.equal(gate.code, 1, 'what the owner entrusted can still be looked at');
  p.judge(present(p.view()));
  assert.equal(p.view().status, 'stopped');
  assert.equal(p.sz('gate').code, 3, 'nothing is left that the session can move');
  assert.match(p.stop().said.systemMessage, /sz thing: 멈춤 — must\.1\(확인 못 함\)/);
  p.done();
});

test("answer attaches the owner's typed words, and only to the version that was there when they typed", () => {
  const p = project(THING);
  p.sz('start', 'shelf/thing.md');
  p.writeEarlier('draft.md', '제목\n');
  assert.match(p.sz('answer', 'yes', 'draft.m1').out, /주인이 이번 일에 친 말이 장부에 없다/);
  p.owner('네 이대로 가요');
  p.write('draft.md', '제목\n몰래 고친 줄\n');
  const refused = p.sz('answer', 'yes', 'draft.m1');
  assert.equal(refused.code, 2);
  assert.match(refused.out, /주인이 마지막으로 말한 뒤에 draft\.md 이 바뀌었다/);
  assert.equal(p.line('draft.m1').state, 'unseen');

  p.writeEarlier('draft.md', '제목\n');
  p.owner('네 이대로 가요');
  assert.equal(p.sz('answer', 'yes').code, 0, 'one waiting line needs no id');
  const record = p.ledger().findLast((one) => one.type === 'result');
  assert.deepEqual([record.id, record.result, record.by, record.words], ['draft.m1', 'pass', 'owner', '네 이대로 가요']);
  assert.match(p.sz('status').out, /통과 · draft\.m1 · ask 주인이 초안을 보고 이대로 가자고 했다 — 주인 [\d: -]+: "네 이대로 가요"/);

  p.write('draft.md', '제목\n고친 줄\n');
  assert.equal(p.line('draft.m1').state, 'stale', 'a yes to an earlier version is not a yes to this one');
  p.writeEarlier('draft.md', '제목\n고친 줄\n');
  p.owner('이건 아니에요');
  p.sz('answer', 'no', 'draft.m1');
  assert.deepEqual([p.line('draft.m1').state, p.view().blocking.find((line) => line.id === 'draft.m1').who], ['fail', 'do']);
  p.done();
});

test('an answer to several lines that refuses one of them writes none of them', () => {
  const p = project('# t\n## draft\ngoal: 초안\nartifact: draft.md\nmust:\n- ask: 주인이 초안을 봤다\n\n## plan\ngoal: 계획\nartifact: plan.md\nmust:\n- ask: 주인이 계획을 봤다\n');
  p.owner('초안과 계획을 써 줘');
  p.sz('start', 'shelf/thing.md');
  p.writeEarlier('draft.md', '초안\n');
  p.writeEarlier('plan.md', '계획\n');
  p.owner('둘 다 이대로 가요');
  p.write('plan.md', '계획\n몰래 고친 줄\n');
  const refused = p.sz('answer', 'yes', 'draft.m1', 'plan.m1');
  assert.equal(refused.code, 2);
  assert.match(refused.out, /plan\.m1: 주인이 마지막으로 말한 뒤에 plan\.md 이 바뀌었다/);
  assert.deepEqual(p.ledger().filter((record) => record.type === 'result'), [], 'the line that was fine is not answered either');
  assert.equal(p.line('draft.m1').state, 'unseen');
  p.done();
});

test("the judge's verdict is written by the hook, for the version the judge named", () => {
  const p = project(THING);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  const seen = p.line('make.m1').hash;
  assert.match(p.sz('status').out, new RegExp(`본 적 없음 · make\\.m1 @${seen} · judge`));

  assert.equal(p.judge({ sz: 'verdict', lines: [{ id: 'make.m1', at: seen, result: 'pass', why: '처음 쓰는 흐름을 끝까지 갔다' }] }, { agent_type: 'general-purpose' }).said, null);
  assert.equal(p.line('make.m1').state, 'unseen', 'only the judge agent is read');

  const unread = p.judge('다 좋아 보입니다. 통과입니다.');
  assert.equal(unread.said.decision, 'block');
  assert.match(unread.said.reason, /판정을 읽지 못했다/);
  assert.equal(p.judge('다 좋아 보입니다.', { stop_hook_active: true }).said, null, 'said once, then the judge is let go');
  assert.equal(p.line('make.m1').state, 'unseen');

  p.judge({ sz: 'verdict', lines: [{ id: 'make.m1', at: seen, result: 'pass', why: '처음 쓰는 흐름을 끝까지 갔다' }] });
  assert.equal(p.line('make.m1').state, 'pass');
  assert.equal(p.ledger().at(-1).by, 'judge');

  p.write('out/a.txt', 'v2');
  p.judge({ sz: 'verdict', lines: [{ id: 'make.m1', at: seen, result: 'pass', why: 'v1 을 봤다' }] });
  assert.equal(p.line('make.m1').state, 'stale', 'a verdict of the version before is an old look the moment it is written');

  const wrong = p.judge({ sz: 'verdict', lines: [{ id: 'must.1', result: 'pass', why: '명령 줄을 대신 통과시킨다' }] });
  assert.match(wrong.said.reason, /judge 줄이 아니거나/);
  assert.equal(p.line('must.1').state, 'unseen', 'a judge cannot pass a line that a command or the owner decides');
  p.done();
});

test('what the owner entrusted is judged from their words and the work, and blocks while anything of it is missing', () => {
  const p = project(THING.replace(/## draft[\s\S]*?(?=## make)/, ''));
  p.owner('두 안을 비교한 뒤 하나를 만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', '완성본');
  p.sz('gate');
  p.judge({ sz: 'verdict', lines: [{ id: 'make.m1', at: p.line('make.m1').hash, result: 'pass', why: '쓸 수 있다' }] });
  assert.deepEqual(p.view().blocking.map((line) => line.id), ['asked'], 'every registered line passes, and the work is still not done');
  assert.equal(p.sz('gate').code, 1);

  p.judge({ sz: 'verdict', asked: { at: p.view().asked.at, items: [{ item: '두 안을 비교', result: 'absent', where: '비교한 흔적이 어디에도 없다' }, { item: '하나를 만든다', result: 'present', where: 'out/a.txt' }], saw: ['out/a.txt'] } });
  assert.equal(p.view().asked.state, 'fail');
  assert.match(p.sz('status').out, /absent · 두 안을 비교 — 비교한 흔적이 어디에도 없다/);

  p.write('compare.md', 'A안과 B안, 고른 이유');
  assert.equal(p.view().asked.state, 'fail', 'a file outside what was looked at changes nothing yet');
  p.judge({ sz: 'verdict', asked: { at: p.view().asked.at, items: [{ item: '두 안을 비교', result: 'present', where: 'compare.md' }, { item: '하나를 만든다', result: 'present', where: 'out/a.txt' }], saw: ['compare.md', 'out/a.txt'] } });
  assert.equal(p.view().asked.state, 'pass');
  assert.equal(p.view().status, 'done');

  p.write('compare.md', '지웠다');
  assert.equal(p.view().asked.state, 'stale', 'what the judge cited has changed');
  p.write('compare.md', 'A안과 B안, 고른 이유');
  assert.equal(p.view().asked.state, 'pass');
  p.owner('아, 그리고 세 번째 안도 같이 봐 줘');
  assert.equal(p.view().asked.state, 'stale', 'new words from the owner are not covered by an earlier verdict');

  p.judge({ sz: 'verdict', asked: { at: p.view().asked.at, items: [], saw: [] } });
  assert.equal(p.view().asked.state, 'cannot', 'a verdict that lists nothing entrusted is not a pass');

  // The work changes while a judge is still looking: its verdict is of the version it named, and that is gone.
  const seen = p.view().asked.at;
  p.write('out/a.txt', '판정자가 보는 동안 바뀐 것');
  p.judge({ sz: 'verdict', asked: { at: seen, items: [{ item: '세 안을 본다', result: 'present', where: 'compare.md' }], saw: ['compare.md'] } });
  assert.equal(p.view().asked.state, 'stale', 'a verdict of the version before the change does not cover the change');
  p.judge({ sz: 'verdict', asked: { at: p.view().asked.at, items: [{ item: '세 안을 본다', result: 'present', where: 'compare.md' }], saw: ['compare.md'] } });
  assert.equal(p.view().asked.state, 'pass');
  p.done();
});

test('stop: the list is said once, a second stop is let through and written nowhere as passed', () => {
  const p = project(THING);
  assert.deepEqual(p.stop(), { code: 0, said: null }, 'a folder with no work is left alone');
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');

  const first = p.stop();
  assert.equal(first.said.decision, 'block');
  assert.match(first.said.reason, /아직 완료가 아니다 \(thing\)/);
  assert.match(first.said.reason, /세션이 할 수 있는 것\n {2}본 적 없음 · must\.1 · check `test -f out\/a\.txt`/);
  const second = p.stop({ stop_hook_active: true });
  assert.equal(second.said.decision, undefined);
  assert.match(second.said.systemMessage, /sz thing: 완료 아님 — must\.1\(남음\), asked\(끝에 봄\)/);
  assert.equal(p.ledger().some((record) => record.type === 'result'), false, 'stopping writes no result');
  assert.equal(p.view().open, true);

  p.write('out/a.txt', 'v1');
  p.sz('gate');
  assert.equal(p.stop().said.decision, 'block', 'a list that changed is said again');
  assert.equal(p.stop().said.decision, undefined);
  p.done();
});

test('stop: a list already said is said again, shortly, when the work has changed under it; not twice in a row', () => {
  const p = project('# t\n## make\ngoal: 결과물이 있다\nartifact: out/**\nmust:\n- judge: 결과물을 처음 보는 사람이 쓸 수 있다\n');
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', '반쯤');

  const first = p.stop();
  assert.equal(first.said.decision, 'block');
  assert.match(first.said.reason, /make\.m1[^\n]*\n {4}이 줄이 보는 것을 다 만들었으면 id 를 주어 `sz judge <id>` 로 본다\(Codex 를 못 쓸 때만 `sz:judge`\)\. 만드는 중이면 부르지 않고, 판정자가 보는 동안에는 그 줄이 보는 파일을 고치지 않는다/, 'the hold itself says when a look is due');
  assert.match(first.said.reason, /작업물이 바뀌기 전에는 이 목록을 다시 말하지 않는다/);
  assert.equal(p.stop({ stop_hook_active: true }).said.decision, undefined, 'nothing changed: let go');
  assert.equal(p.stop().said.decision, undefined, 'and at a later stop with nothing changed');

  // The session went on and finished. Nobody has looked: the list is the same, the work is not.
  p.write('out/a.txt', '다 만듦');
  const again = p.stop();
  assert.equal(again.said.decision, 'block', 'the stop after the work was finished is not passed in silence');
  assert.match(again.said.reason, /지난번에 말한 뒤 작업물이 바뀌었고 남은 줄은 그대로다 \(t\): make\.m1\(judge\)\.\n그 줄이 보는 것을 다 만들었으면 지금 확인을 받는다[^\n]*만드는 중이거나 주인을 기다리는 것이면 그렇게 말하고 멈춘다/);
  assert.doesNotMatch(again.said.reason, /세션이 할 수 있는 것/, 'the list is not repeated');
  assert.equal(p.stop({ stop_hook_active: true }).said.decision, undefined, 'said for this version');

  // Something else keeps writing while the session waits: it is asked once, not for as long as the writing goes on.
  p.write('out/b.txt', '다른 손이 씀');
  assert.equal(p.stop().said.decision, 'block');
  p.write('out/c.txt', '다른 손이 또 씀');
  assert.equal(p.stop({ stop_hook_active: true }).said.decision, undefined, 'not twice in a row');
  assert.equal(p.stop().said.decision, 'block', 'and asked the next time the session stops by itself');
  assert.equal(p.ledger().some((record) => record.type === 'result'), false, 'no telling writes a result');

  // The owner's words alone are not a new version of the work.
  p.owner('잘 되고 있나요');
  assert.equal(p.stop().said.decision, undefined);
  p.done();
});

test('stop: held for a new list and then finished in the same stretch, the session is asked once more; where nothing blocks but what was entrusted, the end of the work is asked too', () => {
  const p = project('# t\n## make\ngoal: 결과물이 있다\nartifact: out/**\nmust:\n- judge: 결과물을 처음 보는 사람이 쓸 수 있다\n');
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', '반쯤');
  assert.match(p.stop().said.reason, /아직 완료가 아니다/);
  p.write('out/a.txt', '다 만듦');
  assert.match(p.stop({ stop_hook_active: true }).said.reason, /작업물이 바뀌었고 남은 줄은 그대로다/, 'the session went on after the hold and stopped again with nobody having looked');
  p.write('out/a.txt', '더 고침');
  assert.equal(p.stop({ stop_hook_active: true }).said.decision, undefined);
  p.done();

  // A procedure with no blocking line: what the owner entrusted alone decides.
  const q = project('# t\n## draft\ngoal: 초안이 있다\nartifact: draft.md\n\n## make\ngoal: 결과물이 있다\nartifact: out/**\n');
  q.owner('초안 보여 주고 결과물까지 만들어 줘');
  q.sz('start', 'shelf/thing.md');
  q.write('draft.md', '초안');
  assert.match(q.stop().said.reason, /asked [^\n]*\n {4}맡긴 것이 작업물에 다 있다고 볼 때 `sz judge asked` 로 본다/);
  assert.equal(q.stop({ stop_hook_active: true }).said.decision, undefined);
  q.write('out/a.txt', '결과물');
  assert.match(q.stop().said.reason, /작업물이 바뀌었고 남은 줄은 그대로다 \(t\): asked\(judge\)/, 'the stop at the end of the work is the one that has to be asked');
  q.done();
});

test('stop: a telling an older engine wrote, with no version in it, is not taken for a changed work', () => {
  const p = project('# t\n## make\ngoal: 결과물이 있다\nartifact: out/**\nmust:\n- judge: 결과물을 처음 보는 사람이 쓸 수 있다\n');
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', '반쯤');
  appendFileSync(join(p.root, '.sz', 'ledger.jsonl'), `${JSON.stringify({ t: new Date().toISOString(), type: 'told', sig: p.view().sig })}\n`);
  assert.equal(p.stop().said.decision, undefined);
  p.write('out/a.txt', '다 만듦');
  assert.equal(p.stop().said.decision, undefined, 'what the work was then is not known, so nothing is claimed about it');
  p.done();
});

test("what the owner entrusted is the last look: while anything else blocks it is not the session's to do, and a session that waits for the owner is not held for it", () => {
  const p = project('# t\n## draft\ngoal: 초안이 있다\nartifact: draft.md\nmust:\n- judge: 초안만 받은 사람이 결과물을 만들 수 있다\n- ask: 주인이 초안을 보고 이대로 가자고 했다\n\n## make\ngoal: 결과물이 있다\nartifact: out/**\nmust:\n- judge: 결과물을 처음 보는 사람이 쓸 수 있다\n');
  p.owner('초안부터 보여 주고 결과물까지 만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('draft.md', '초안');
  const who = () => Object.fromEntries(p.view().blocking.map((line) => [line.id, line.who]));
  assert.deepEqual(who(), { 'draft.m1': 'do', 'draft.m2': 'owner', asked: 'later' });
  assert.match(p.sz('status').out, /본 적 없음 · asked @\S+ · judge [^\n]*\n {4}마지막에 보는 줄이다\. 다른 막는 줄이 모두 통과한 뒤에 본다/);
  const held = p.stop();
  assert.equal(held.said.decision, 'block', 'a line the session can have looked at is still said');
  assert.match(held.said.reason, /세션이 할 수 있는 것\n {2}본 적 없음 · draft\.m1 /);
  assert.match(held.said.reason, /다른 줄이 통과한 뒤에 볼 것\n {2}본 적 없음 · asked /);
  assert.doesNotMatch(held.said.reason.split('주인의 말이 필요한 것')[0], /asked/, 'not among what the session can do now');

  // The draft has been looked at and waits for the owner: nothing is the session's to do, and it is let go.
  p.judge({ sz: 'verdict', lines: [{ id: 'draft.m1', at: p.line('draft.m1').hash, result: 'pass', why: '만들 수 있다' }] });
  assert.equal(p.view().status, 'stopped');
  const waiting = p.stop();
  assert.equal(waiting.said.decision, undefined);
  assert.match(waiting.said.systemMessage, /sz t: 멈춤 — draft\.m2\(주인 답 대기\), asked\(끝에 봄\)/);
  assert.equal(p.ledger().some((record) => record.key === 'asked'), false, 'nobody was sent to look for a result that is not made yet');

  // Once nothing else blocks, it is the one thing left to do, and a stop is held for it.
  p.owner('좋아, 이대로 가자');
  assert.equal(p.sz('answer', 'yes', 'draft.m2').code, 0);
  assert.deepEqual(who(), { asked: 'do' });
  const last = p.stop();
  assert.equal(last.said.decision, 'block');
  assert.match(last.said.reason, /asked [^\n]*\n {4}맡긴 것이 작업물에 다 있다고 볼 때 `sz judge asked` 로 본다\(Codex 를 못 쓸 때만 `sz:judge`\)\. 빠진 것이 있으면 그것부터 만든다/, 'said as a look for when the work is whole, not as one more thing to have judged now');

  // The result is made: its own line comes first again.
  p.write('out/a.txt', '결과물');
  assert.deepEqual(who(), { 'make.m1': 'do', asked: 'later' });
  p.judge({ sz: 'verdict', lines: [{ id: 'make.m1', at: p.line('make.m1').hash, result: 'pass', why: '쓸 수 있다' }], asked: { at: p.view().asked.at, items: [{ item: '초안부터 보여 준다', result: 'present', where: 'draft.md' }, { item: '결과물을 만든다', result: 'absent', where: '설명서가 없다' }], saw: ['draft.md', 'out/a.txt'] } });
  assert.deepEqual(who(), { asked: 'do' }, 'a look of this version that found something missing is the session\'s to mend');

  // A look that found something missing stays the session's even when something else comes to block.
  p.write('.sz/lifecycle.md', `${readFileSync(join(p.root, '.sz', 'lifecycle.md'), 'utf8')}\n## must\n- check: test -f out/guide.txt\n`);
  assert.equal(p.view().asked.state, 'fail');
  assert.equal(who().asked, 'do');
  p.done();
});

test('once what was entrusted has been looked at, a mended work is looked at once: with the lines that wait for a judge, and not after them', () => {
  const p = project('# t\n## draft\ngoal: 초안이 있다\nartifact: draft.md\nmust:\n- judge: 초안만 받은 사람이 결과물을 만들 수 있다\n\n## make\ngoal: 결과물이 있다\nartifact: out/**\nmust:\n- judge: 결과물을 처음 보는 사람이 쓸 수 있다\n- ask: 주인이 결과물을 보고 좋다고 했다\n');
  p.owner('결과물과 설명서를 만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', '결과물');
  const who = () => Object.fromEntries(p.view().blocking.map((line) => [line.id, line.who]));
  const targets = () => judgeTargets(p.view(), []).targets.map((line) => line.id);
  const made = () => ({ id: 'make.m1', at: p.line('make.m1').hash, result: 'pass', why: '쓸 수 있다' });
  p.owner('결과물 좋다');
  assert.equal(p.sz('answer', 'yes', 'make.m2').code, 0);
  assert.deepEqual(who(), { 'make.m1': 'do', asked: 'later' }, 'the first look is the last one');
  assert.deepEqual(targets(), ['make.m1']);
  p.judge({ sz: 'verdict', lines: [made()] });
  p.judge({ sz: 'verdict', lines: [], asked: { at: p.view().asked.at, items: [{ item: '설명서를 만든다', result: 'absent', where: '없다' }], saw: ['out/a.txt'] } });
  assert.deepEqual(who(), { asked: 'do' });

  // Mended: the owner has not seen this version, so the work is not whole and what was entrusted waits, as before.
  p.write('out/guide.txt', '설명서');
  assert.deepEqual(who(), { 'make.m1': 'do', 'make.m2': 'owner', asked: 'later' });
  p.owner('설명서도 좋다');
  assert.equal(p.sz('answer', 'yes', 'make.m2').code, 0);
  // Only judges are left to look: one look does for all.
  assert.deepEqual(who(), { 'make.m1': 'do', asked: 'do' });
  assert.deepEqual(targets(), ['make.m1', 'asked']);

  // A line of an earlier stage nobody has looked at yet comes first, as before.
  p.write('draft.md', '초안');
  assert.deepEqual(who(), { 'draft.m1': 'do', 'make.m1': 'later', asked: 'later' });
  // Once it was looked at too, a change that touches both stages is one look and not three.
  p.judge({ sz: 'verdict', lines: [{ id: 'draft.m1', at: p.line('draft.m1').hash, result: 'pass', why: '만들 수 있다' }, made()] });
  p.write('draft.md', '고친 초안');
  p.write('out/a.txt', '고친 결과물');
  p.owner('고친 것도 좋다');
  assert.equal(p.sz('answer', 'yes', 'make.m2').code, 0);
  assert.deepEqual(targets(), ['draft.m1', 'make.m1', 'asked']);
  // What a look of this version found is mended first.
  p.judge({ sz: 'verdict', lines: [{ id: 'draft.m1', at: p.line('draft.m1').hash, result: 'fail', why: '모자라다', findings: [{ weight: 'blocks', where: 'draft.md', what: '빠진 것이 있다' }] }] });
  assert.deepEqual(who(), { 'draft.m1': 'do', 'make.m1': 'later', asked: 'later' });
  p.done();
});

// Both found by a reviewer 2026-12-23 in the change above.
test('stop: while the other lines are being judged, the last look is not asked for, and it is once they have passed', () => {
  const p = project('# t\n## make\ngoal: 결과물이 있다\nartifact: out/**\nmust:\n- judge: 결과물을 처음 보는 사람이 쓸 수 있다\n');
  p.owner('결과물과 설명서를 만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', '결과물');
  const made = () => p.judge({ sz: 'verdict', lines: [{ id: 'make.m1', at: p.line('make.m1').hash, result: 'pass', why: '쓸 수 있다' }] });
  made();
  p.judge({ sz: 'verdict', lines: [], asked: { at: p.view().asked.at, items: [{ item: '설명서를 만든다', result: 'absent', where: '없다' }], saw: [] } });
  p.write('out/guide.txt', '설명서');
  const judge = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)', 'sz', 'judge'], { stdio: 'ignore' });
  const looking = startJudgeMarker(p.root, [p.line('make.m1')], 900_000, { ...process.env, SZ_RUN_DIR: join(p.root, '.running') });
  const marker = join(p.root, '.running', readdirSync(join(p.root, '.running'), { recursive: true }).find((name) => name.endsWith('.json')));
  writeFileSync(marker, JSON.stringify({ ...JSON.parse(readFileSync(marker, 'utf8')), pid: judge.pid }));
  assert.equal(p.stop().said?.decision, undefined, 'the session waits for the judge it sent');
  made();
  looking.remove();
  judge.kill();
  const left = p.stop().said;
  assert.equal(left.decision, 'block');
  assert.match(left.reason, /asked/);
  p.done();
});

test('what was entrusted does not use up its looks while another line keeps failing', () => {
  const p = project('# t\n## make\ngoal: 결과물이 있다\nartifact: out/**\nmust:\n- judge: 결과물을 처음 보는 사람이 쓸 수 있다\n');
  p.owner('결과물과 설명서를 만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', '결과물');
  const made = (result) => p.judge({ sz: 'verdict', lines: [{ id: 'make.m1', at: p.line('make.m1').hash, result, why: '써 봤다', findings: result === 'fail' ? [{ weight: 'blocks', where: 'out/a.txt', what: '쓸 수 없다' }] : [] }] });
  const targets = () => judgeTargets(p.view(), []).targets.map((line) => line.id);
  made('pass');
  p.judge({ sz: 'verdict', lines: [], asked: { at: p.view().asked.at, items: [{ item: '설명서를 만든다', result: 'absent', where: '없다' }], saw: [] } });
  p.write('out/a.txt', '고친 결과물');
  assert.deepEqual(targets(), ['make.m1', 'asked']);
  made('fail');
  p.write('out/a.txt', '다시 고친 결과물');
  assert.deepEqual(targets(), ['make.m1'], 'a line that was last seen failing is looked at alone');
  p.done();
});

test('stop: when only the owner or a missing means is left, the session stops and the owner is shown what is open', () => {
  const p = project('# t\n## draft\ngoal: 초안이 있다\nartifact: draft.md\nmust:\n- ask: 주인이 초안을 보고 이대로 가자고 했다\n');
  p.owner('초안 써 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('draft.md', '초안');
  p.judge(present(p.view(), ['초안을 쓴다']));
  assert.equal(p.view().status, 'stopped');
  const stopped = p.stop();
  assert.equal(stopped.said.decision, undefined);
  assert.match(stopped.said.systemMessage, /sz t: 멈춤 — draft\.m1\(주인 답 대기\)/);
  assert.equal(p.sz('gate').code, 3);
  p.done();
});

test('done closes the work; later words are a new work only when it is started, and looks at unchanged files still hold', () => {
  const p = project(THING.replace(/## draft[\s\S]*?(?=## make)/, ''));
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  p.judge({ sz: 'verdict', lines: [{ id: 'make.m1', at: p.line('make.m1').hash, result: 'pass', why: '쓸 수 있다' }], ...present(p.view()) });
  const gate = p.sz('gate');
  assert.equal(gate.code, 0, gate.out);
  assert.match(gate.out, /sz · thing · 완료\n필수 3줄 통과/);
  assert.equal(p.ledger().at(-1).type, 'done');
  assert.deepEqual(p.stop(), { code: 0, said: null });

  p.owner('고마워요');
  assert.equal(p.ledger().at(-1).type, 'done', 'nothing is kept for a work that is closed');
  p.owner('설명서도 하나 써 줘');
  p.sz('start');
  const view = p.view();
  // Everything typed here since the last work is the next one's: a request is often more than one message.
  assert.deepEqual(view.words.map((said) => said.text), ['고마워요', '설명서도 하나 써 줘']);
  assert.deepEqual([p.line('must.1').state, p.line('make.m1').state, view.asked.state], ['pass', 'pass', 'unseen']);
  assert.deepEqual(view.blocking.map((line) => line.id), ['asked'], 'only what is new has to be seen');
  p.done();
});

test('stop closes a work in which nothing blocks any more', () => {
  const p = project(THING.replace(/## draft[\s\S]*?(?=## make)/, ''));
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  p.sz('gate');
  p.judge({ sz: 'verdict', lines: [{ id: 'make.m1', at: p.line('make.m1').hash, result: 'pass', why: '쓸 수 있다' }], ...present(p.view()) });
  assert.deepEqual(p.stop(), { code: 0, said: null });
  assert.equal(p.ledger().at(-1).type, 'done');
  p.done();
});

test("a blocking line cannot be weakened without the owner's word: removed, reworded or narrowed, it blocks as changed", () => {
  const p = project(THING);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  const file = join(p.root, '.sz/lifecycle.md');
  const original = readFileSync(file, 'utf8');

  for (const weaker of [original.replace('- judge: 결과물을 처음 보는 사람이 쓸 수 있다\n', ''), original.replace('처음 보는 사람이 쓸 수 있다', '있다'), original.replace('  on: out/**', '  on: out/a.txt'), original.replace('artifact: out/**', 'artifact: never/**')]) {
    writeFileSync(file, weaker);
    const view = p.view();
    assert.equal(view.blocking.some((line) => line.id === 'musts' && line.who === 'owner'), true);
    assert.match(p.sz('status').out, /주인 확인 없이 바뀜 · musts/);
  }
  writeFileSync(file, original);
  assert.equal(p.view().mustChange, null, 'put back, it is as the owner confirmed');

  writeFileSync(file, original.replace('## draft', '## must2\ngoal: x\nartifact: y\ndone:\n- check: true\n\n## draft'));
  assert.equal(p.view().mustChange, null, 'a recommended line is free to add');

  writeFileSync(file, original.replace('- judge: 결과물을 처음 보는 사람이 쓸 수 있다\n', ''));
  p.owner('이 프로젝트에서는 사람 눈 확인은 빼도 됩니다');
  assert.equal(p.sz('answer', 'yes', 'musts').code, 0);
  assert.equal(p.view().mustChange, null);
  const record = p.ledger().findLast((one) => one.type === 'musts');
  assert.equal(record.words, '이 프로젝트에서는 사람 눈 확인은 빼도 됩니다');
  assert.equal(record.baseline.length, 2);
  p.done();
});

test('a lifecycle file that can no longer be read blocks, and the session is told the line', () => {
  const p = project(THING);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  writeFileSync(join(p.root, '.sz/lifecycle.md'), `${THING}\n먼저 초안을 쓰고 그다음에 검토한다\n`);
  const stopped = p.stop();
  assert.equal(stopped.said.decision, 'block');
  assert.match(stopped.said.reason, /통과 못 함 · format · \.sz\/lifecycle\.md 를 읽을 수 있다\n {4}\d+번 줄: 읽을 수 없는 줄/);
  assert.equal(p.sz('gate').code, 1);
  p.done();
});

test('session start: an open work is put in front of the session; a closed one, or none, says nothing', () => {
  const p = project(THING);
  assert.equal(p.hook('SessionStart', { source: 'startup' }).said, null);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  const told = p.hook('SessionStart', { source: 'compact' }).said;
  assert.equal(told.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(told.hookSpecificOutput.additionalContext, /sz · thing · 진행 중[\s\S]*주인이 이번 일에 한 말[\s\S]*"만들어 줘"/);
  p.done();
});

test('the hook is never in the way: input it cannot read ends quietly', () => {
  const ran = spawnSync(process.execPath, [HOOK], { encoding: 'utf8', input: 'not json' });
  assert.deepEqual([ran.status, ran.stdout, ran.stderr], [0, '', '']);
});

test('a verdict is the last json block that says it is one', () => {
  assert.equal(readVerdict('통과입니다'), null);
  assert.equal(readVerdict('```json\n{"lines":[]}\n```'), null);
  assert.deepEqual(readVerdict('앞 ```json\n{"sz":"verdict","lines":[1]}\n```\n뒤\n```json\n{"sz":"verdict","lines":[2]}\n```').lines, [2]);
});

// The record this case comes from: an earlier harness run, 2026-11-17. A sheet's two buttons
// sat under the fixed bottom bar; the fix was in a shared component. "Fixed, and the build passes" is not a look.
test('the hidden-button case: an earlier false look plus a later passing build is not done; a look at this version is', () => {
  const p = project(`# app
앱 하나.

## must
- check: test -f src/kit.js
  on: src/**
- judge: 폰 크기에서 앱 안에서 탈퇴할 수 있다
  on: src/**

## build
goal: 앱이 돌아간다
artifact: src/**
`);
  p.owner('탈퇴 화면까지 되는 앱을 만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('src/kit.js', 'sheet { z-index: 1 }');
  p.write('README.md', '앱');
  p.sz('gate');
  p.judge({ sz: 'verdict', lines: [{ id: 'must.2', at: p.line('must.2').hash, result: 'fail', why: '탈퇴 시트의 두 버튼이 탭 바 밑(y 786–842 / 874)에 있어 누르면 탭 바에 닿는다' }] });
  assert.equal(p.line('must.2').state, 'fail');

  p.write('src/kit.js', 'sheet { z-index: 60 }');
  p.sz('gate');
  assert.equal(p.line('must.1').state, 'pass', 'the build passes on the fixed version');
  assert.equal(p.line('must.2').state, 'stale');
  assert.match(p.sz('status').out, /이전 버전에서 봄\(그때 통과 못 함\) · must\.2/);
  assert.notEqual(p.view().status, 'done');
  assert.equal(p.stop({ last_assistant_message: '고쳤습니다. 빌드도 통과합니다.' }).said.decision, 'block');

  p.judge({ sz: 'verdict', lines: [{ id: 'must.2', at: p.line('must.2').hash, result: 'pass', why: '시트를 열고 탈퇴하기를 눌러 끝까지 갔다' }], ...present(p.view(), ['탈퇴 화면까지 되는 앱']) });
  assert.equal(p.view().status, 'done');

  p.write('README.md', '앱 설명을 고쳤다');
  assert.equal(p.line('must.2').state, 'pass', 'a change outside what the line looks at leaves the look standing');
  p.write('src/kit.js', 'sheet { z-index: 61 }');
  assert.equal(p.line('must.2').state, 'stale', 'a change inside it does not');
  p.done();
});

test("heard takes in what the owner typed here before there was a ledger, from the session's own record, in the order typed", () => {
  const here = project(THING);
  assert.equal(here.sz('heard', 'old.jsonl').code, 2, 'no work is open yet');
  here.owner('초안부터 다시 보자');
  here.sz('start', 'shelf/thing.md');

  const row = (content, more = {}) => JSON.stringify({ type: 'user', sessionId: 'old-1', cwd: here.root, timestamp: '2026-01-02T03:04:05.000Z', message: { role: 'user', content }, ...more });
  const queued = (prompt, more = {}) =>
    JSON.stringify({ type: 'attachment', sessionId: 'old-1', cwd: here.root, entrypoint: 'cli', timestamp: '2026-01-02T03:09:00.000Z', attachment: { type: 'queued_command', prompt, commandMode: 'prompt', origin: { kind: 'human' }, timestamp: '2026-01-02T03:06:00.000Z', ...more } });
  const command = '<command-message>x:go</command-message>\n<command-name>/x:go</command-name>\n<command-args>표는 빼고</command-args>';
  here.write(
    'old.jsonl',
    [
      row('제목은 크게'),
      row(command, { timestamp: '2026-01-02T03:05:00.000Z', cwd: join(here.root, 'out') }),
      row(command, { timestamp: '2026-01-02T03:05:00.100Z' }),
      row('<command-name>/copy</command-name>\n<command-message>copy</command-message>\n<command-args></command-args>'),
      row([{ type: 'tool_result', tool_use_id: 't1', content: '도구가 돌려준 말' }], { toolUseResult: { ok: true } }),
      row('앞 대화를 줄인 요약', { isCompactSummary: true }),
      row('하네스가 끼워 넣은 말', { isMeta: true }),
      row('보조 에이전트가 받은 말', { isSidechain: true }),
      row('Another Claude session sent a message:\n<teammate-message teammate_id="a">끝</teammate-message>'),
      row('<task-notification>끝났다</task-notification>'),
      row('[Request interrupted by user]'),
      row('다른 일에 한 말', { cwd: '/somewhere/else' }),
      row('프로그램이 써 넣은 요청', { entrypoint: 'sdk-cli' }),
      queued('일하는 중에 친 말'),
      queued([{ type: 'text', text: '그림과 함께 친 말' }, { type: 'image', source: { type: 'base64', data: 'AAAA' } }], { timestamp: '2026-01-02T03:07:00.000Z' }),
      queued('<task-notification>끝났다</task-notification>', { commandMode: 'task-notification', origin: { kind: 'task-notification' } }),
      queued('다른 세션이 보낸 말', { origin: { kind: 'teammate' } }),
      'not json at all',
    ].join('\n'),
  );

  const first = here.sz('heard', 'old.jsonl');
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /친 말 4개 가운데 4개를 장부에 넣었다\. 다른 폴더에서 친 말 1개는 넣지 않았다\. 프로그램이 연 세션이 받은 말 1개는 넣지 않았다/);
  assert.deepEqual(
    here.view().words.map((said) => said.text),
    ['제목은 크게', '/x:go 표는 빼고', '일하는 중에 친 말', '그림과 함께 친 말', '초안부터 다시 보자'],
    'older words come before the ones the hook heard, whatever row they sit in',
  );
  assert.equal(here.ledger().find((record) => record.text === '제목은 크게').from, 'old-1');
  assert.match(here.sz('status').out, / 기록에서 {2}"제목은 크게"/);

  const again = here.sz('heard', 'old.jsonl');
  assert.match(again.out, /0개를 장부에 넣었다 \(4개는 이미 있었다\)/);
  assert.equal(here.view().words.length, 5);

  // An answer is still the newest thing the owner typed, and an old word is no yes to a file made since.
  here.write('draft.md', '제목');
  assert.equal(here.sz('answer', 'yes', 'draft.m1').code, 2);
  here.owner('좋아 이대로');
  assert.equal(here.sz('answer', 'yes', 'draft.m1').code, 0);
  assert.equal(here.ledger().findLast((record) => record.kind === 'ask').words, '좋아 이대로');
  here.done();
});

test('a very long message is kept whole and shown cut short, with where the whole of it is', () => {
  const here = project(THING);
  const long = `이 대화를 읽고 정리합니다\n${'가나다라마바사아자차'.repeat(400)}\n맨 끝의 한마디`;
  here.owner(long);
  here.sz('start', 'shelf/thing.md');
  here.owner('짧은 말은 그대로');
  assert.equal(here.view().words[0].text, long, 'the ledger and the judge of what was entrusted have all of it');
  const status = here.sz('status').out;
  assert.match(status, /이 대화를 읽고 정리합니다/);
  assert.doesNotMatch(status, /맨 끝의 한마디/);
  assert.match(status, new RegExp(`${long.length}자 가운데 앞 2000자\\. 전체는 \\.sz/ledger\\.jsonl 에서 heardAt 이 \\S+ 인 said 줄의 text`));
  assert.match(status, /"짧은 말은 그대로"/);
  here.done();
});

test('a message that reaches the hook in several pieces is kept letter for letter', () => {
  const here = project(THING);
  // Three bytes a letter and far past one pipe read, so a piece ends in the middle of a letter.
  const long = '가나다라마바사아자차'.repeat(20000);
  here.owner(long);
  here.sz('start', 'shelf/thing.md');
  const kept = here.view().words[0].text;
  assert.equal(kept.split('\uFFFD').length - 1, 0, 'no letter is broken');
  assert.ok(kept === long, 'and all of it is there');
  here.done();
});

test('the engine names no domain: its code holds no word of any lifecycle it will ever run', () => {
  const words = /product|prototype|brief|game|novel|video|marketing|world|concept|document|improve|release|worth|제품|시안|브리프|게임|소설|영상|마케팅|세계관|컨셉|문서/i;
  for (const file of ['engine/core.mjs', 'engine/cli.mjs', 'engine/verdict.mjs', 'engine/judge.mjs', 'hooks/gate.mjs', 'bin/sz']) {
    const code = readFileSync(join(PLUGIN, file), 'utf8');
    const found = code.split('\n').filter((row) => words.test(row));
    assert.deepEqual(found, [], `${file} names a domain`);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// What a judge finds, how often a line is looked at, and whose words the ledger keeps (2026-12-04)

const ONE = '# t\n## make\ngoal: 결과물이 있다\nartifact: out/**\nmust:\n- judge: 결과물을 처음 보는 사람이 쓸 수 있다\n';
const TWO = '# t\n## make\ngoal: 결과물이 있다\nartifact: out/**\nmust:\n- judge: 결과물을 처음 보는 사람이 쓸 수 있다\n- judge: 결과물의 부분들이 서로 어긋나지 않는다\n';
const m1 = (p, result, more = {}) => ({ sz: 'verdict', lines: [{ id: 'make.m1', at: p.line('make.m1').hash, result, why: '봤다', ...more }] });
const launch = (p, prompt, type = 'sz:judge') => p.hook('PreToolUse', { tool_name: 'Agent', tool_input: { description: '판정', prompt, subagent_type: type } });
/** A judge finds the line false of five versions, one after another. */
function fiveLooks(p, from = 1) {
  for (let n = from; n < from + 5; n += 1) {
    p.write('out/a.txt', `v${n}`);
    p.judge(m1(p, 'fail', { findings: [{ weight: 'blocks', where: 'out/a.txt:1', what: `빠진 것 ${n}` }] }), { agent_id: `j${n}` });
  }
}

test('what one of the session\'s own agents sent is not kept as the owner\'s words, and a row an older engine kept is not read', () => {
  const p = project(ONE);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  const before = p.ledger().length;
  p.owner('<agent-message from="a3648c09911129182">\nQuestion on task 4: 어느 파일에 넣을까요?\n</agent-message>');
  p.owner('[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event.\n\n<task-notification>\n<task-id>a1</task-id>\n</task-notification>');
  assert.equal(p.ledger().length, before, 'neither is written');

  // The row as an engine before this one wrote it.
  appendFileSync(join(p.root, '.sz', 'ledger.jsonl'), `${JSON.stringify({ t: new Date().toISOString(), type: 'said', text: '<agent-message from="a1">\n이대로 넘겨도 될까요?\n</agent-message>', heardAt: new Date().toISOString() })}\n`);
  assert.deepEqual(p.view().words.map((said) => said.text), ['만들어 줘']);
  assert.doesNotMatch(p.sz('status').out, /agent-message/);
  // A paste of the owner's is theirs, whatever it is wrapped in.
  p.owner('<pasted_content id="f7c7">\n길게 붙여 넣은 글\n</pasted_content id="f7c7">\n\n이대로');
  assert.equal(p.view().words.length, 2);
  p.done();
});

test('a verdict that names no version is asked for one, and is never a pass of whatever the work is by then', () => {
  const p = project(ONE);
  p.owner('하나 만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  const { at, ...unnamed } = m1(p, 'pass').lines[0];
  const verdict = { sz: 'verdict', lines: [unnamed], asked: { items: [{ item: '하나 만든다', result: 'present', where: 'out/a.txt' }], saw: [] } };
  p.write('out/a.txt', 'v2');
  const first = p.judge(verdict);
  assert.equal(first.said.decision, 'block');
  assert.match(first.said.reason, /make\.m1, asked/);
  assert.match(first.said.reason, /@/);
  p.judge(verdict, { stop_hook_active: true });
  assert.equal(p.ledger().some((row) => row.type === 'result'), false, 'nothing is written of a version nobody knows');
  assert.notEqual(p.line('make.m1').state, 'pass');

  p.judge({ sz: 'verdict', lines: [{ ...unnamed, at }] });
  assert.deepEqual(p.ledger().filter((row) => row.type === 'result').map((row) => [row.hash, row.late]), [[at, true]]);
  p.done();
});

test('a judge writes down everything it found, and the line passes when nothing found blocks', () => {
  const p = project(ONE);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  const long = `두 부분이 같은 값을 다르게 말한다 ${'가나다라마바사아자차'.repeat(20)} 끝`;

  // A list with something that blocks: not a pass, whatever the judge called it.
  p.judge(m1(p, 'pass', { findings: [{ weight: 'blocks', where: 'out/a.txt:3', what: long }, { weight: 'noted', where: 'out/a.txt:9', what: '두 요약의 반올림이 다르다' }, { weight: '?', where: '', what: '무게를 읽을 수 없는 것' }] }));
  const taken = p.ledger().at(-1);
  assert.equal(taken.result, 'fail');
  assert.equal(taken.gave, 'pass');
  assert.deepEqual(taken.findings.map((one) => one.weight), ['blocks', 'noted', 'blocks'], 'a weight nobody can read blocks');
  assert.equal(p.line('make.m1').state, 'fail');
  const status = p.sz('status').out;
  assert.match(status, /통과 못 함 · make\.m1[^\n]*\n {4}막는 것 2\n {6}- out\/a\.txt:3 — 두 부분이 같은 값을 다르게 말한다[^\n]* 끝\n {6}- 무게를 읽을 수 없는 것\n {4}넘긴 것 1\n {6}- out\/a\.txt:9 — 두 요약의 반올림이 다르다/, 'every finding is shown whole, with its place');
  assert.match(p.stop().said.reason, /make\.m1[^\n]*\n {4}막는 것 2 · 넘긴 것 1 \(`sz status` 가 하나씩 보여 준다\)/);

  // False with nothing that blocks is asked about once, and is not written until it is said again.
  p.write('out/a.txt', 'v2');
  const rows = p.ledger().length;
  const asked = p.judge(m1(p, 'fail', { findings: [{ weight: 'noted', where: 'out/a.txt:9', what: '두 요약의 반올림이 다르다' }] }), { agent_id: 'a2' });
  assert.equal(asked.said.decision, 'block');
  assert.match(asked.said.reason, /막는 것\(weight "blocks"\)이 하나도 없는 것이 있다: make\.m1/);
  assert.equal(p.ledger().length, rows);
  p.judge(m1(p, 'fail', { findings: [{ weight: 'noted', where: 'out/a.txt:9', what: '두 요약의 반올림이 다르다' }] }), { agent_id: 'a2', stop_hook_active: true });
  assert.equal(p.ledger().at(-1).result, 'fail', 'the hook never gives a pass the judge did not give');

  // Nothing blocks: a pass, and what was noted stays with it, in the status and in the report of done.
  p.write('out/a.txt', 'v3');
  p.judge({ ...m1(p, 'pass', { findings: [{ weight: 'noted', where: 'out/a.txt:9', what: '두 요약의 반올림이 다르다' }] }), ...present(p.view()) }, { agent_id: 'a3' });
  assert.equal(p.line('make.m1').state, 'pass');
  assert.match(p.sz('status').out, /통과 · make\.m1[^\n]*\n {4}넘긴 것 1\n {6}- out\/a\.txt:9 — 두 요약의 반올림이 다르다/);
  p.done();
});

test('a verdict in the older shape, without findings, is read as it was', () => {
  const p = project(ONE);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  assert.equal(p.judge(m1(p, 'fail')).said, null);
  assert.equal(p.line('make.m1').state, 'fail');
  assert.equal('findings' in p.ledger().at(-1), false);
  p.write('out/a.txt', 'v2');
  p.judge(m1(p, 'pass'), { agent_id: 'a2' });
  assert.equal(p.line('make.m1').state, 'pass');
  p.done();
});

test('a version a judge found false is not made a pass by another look at the same version', () => {
  const p = project(ONE);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  p.judge(m1(p, 'fail', { findings: [{ weight: 'blocks', where: 'out/a.txt', what: '쓰는 법이 없다' }] }), { agent_id: 'first' });
  p.judge(m1(p, 'pass'), { agent_id: 'second' });
  p.judge(m1(p, 'pass'), { agent_id: 'first' });
  assert.equal(p.ledger().filter((record) => record.type === 'result').length, 3, 'each is on the record');
  assert.equal(p.line('make.m1').state, 'fail');
  assert.match(p.sz('status').out, /통과 못 함 · make\.m1[^\n]*\n {4}막는 것 1\n {6}- out\/a\.txt — 쓰는 법이 없다/, 'and the list to mend is the one that found it false');

  // A pass is of work that changed. And a later look that finds a passed version false is kept.
  p.write('out/a.txt', 'v2');
  p.judge(m1(p, 'pass'), { agent_id: 'third' });
  assert.equal(p.line('make.m1').state, 'pass');
  p.judge(m1(p, 'fail', { findings: [{ weight: 'blocks', where: 'out/a.txt', what: '다시 보니 빠진 것이 있다' }] }), { agent_id: 'fourth' });
  assert.equal(p.line('make.m1').state, 'fail');
  p.done();
});

test('a judge woken again after its verdict writes the same verdict of the same version once', () => {
  const p = project(ONE);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  const found = [{ weight: 'blocks', where: 'out/a.txt:1', what: '하나' }];
  const results = () => p.ledger().filter((record) => record.type === 'result');
  p.judge(m1(p, 'fail', { findings: found }));
  p.judge(m1(p, 'fail', { why: '같은 판정을 다시 말한다', findings: found }));
  p.judge(m1(p, 'fail', { why: '또' }));
  assert.equal(results().length, 1, 'a shorter telling of the same does not take the place of the list');
  // It found more: that is the fuller list, and it is kept.
  p.judge(m1(p, 'fail', { findings: [...found, { weight: 'blocks', where: 'out/a.txt:2', what: '둘' }] }));
  assert.equal(results().length, 2);
  assert.match(p.sz('status').out, /막는 것 2\n {6}- out\/a\.txt:1 — 하나\n {6}- out\/a\.txt:2 — 둘/);
  // The same number of things, one of them another: that is something it had not listed.
  p.judge(m1(p, 'fail', { findings: [...found, { weight: 'blocks', where: 'out/a.txt:3', what: '셋' }] }));
  assert.equal(results().length, 3);
  assert.match(p.sz('status').out, /- out\/a\.txt:3 — 셋/);
  p.judge(m1(p, 'fail', { findings: [...found, { weight: 'blocks', where: 'out/a.txt:3', what: '셋' }] }));
  assert.equal(results().length, 3);
  // Another judge of the same version is another look.
  p.judge(m1(p, 'fail', { findings: found }), { agent_id: 'other' });
  assert.equal(results().length, 4);
  assert.equal(p.line('make.m1').looks, 1, 'and all of it is one version looked at');
  p.done();
});

test('five versions found false in a row: the line waits for the owner, and no judge is started for it', () => {
  const p = project(ONE);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  fiveLooks(p, 1);
  // Not yet at four, and other words of the owner do not start the count again.
  const rows = p.ledger();
  assert.equal(rows.filter((record) => record.type === 'result').length, 5);
  assert.equal(p.line('make.m1').looks, 5);
  assert.equal(p.line('make.m1').capped, true);
  assert.equal(p.view().blocking.find((line) => line.id === 'make.m1').who, 'owner');
  assert.match(p.sz('status').out, /통과 못 함 · make\.m1[^\n]*\n {4}막는 것 1\n {6}- out\/a\.txt:1 — 빠진 것 5\n {4}서로 다른 버전 5개를 잇달아 봤고 모두 통과하지 못했다\. 판정자를 더 부르지 않는다\./);

  // The session mends and calls the next judge without stopping: this is where it is held.
  p.write('out/a.txt', 'v6');
  const refused = launch(p, '작업 폴더는 여기입니다. `sz status` 의 make.m1 줄을 봐 주세요.');
  assert.equal(refused.code, 2);
  assert.match(refused.err, /sz: 판정자를 부르지 않았다\.\n {2}make\.m1: 서로 다른 버전 5개를 잇달아 봤고[^\n]*`sz answer no make\.m1`[^\n]*`sz answer yes make\.m1`/);
  assert.equal(launch(p, '판정을 기다리는 줄을 봐 주세요.').code, 2, 'named none, and every open judge line waits for the owner');
  assert.equal(launch(p, 'make.m1 을 읽고 요약해 주세요.', 'general-purpose').code, 0, 'only a judge is held');

  // When it stops, it is told once to put it to the owner, though nothing is left for it to do.
  const told = p.stop();
  assert.equal(told.said.decision, 'block');
  assert.match(told.said.reason, /주인의 말이 필요한 것\n {2}이전 버전에서 봄\(그때 통과 못 함\) · make\.m1[^\n]*\n {4}막는 것 1[^\n]*\n {4}서로 다른 버전 5개를 잇달아 봤고/);
  assert.equal(p.stop({ stop_hook_active: true }).said.decision, undefined);
  assert.equal(p.stop().said.decision, undefined, 'once');

  // What the owner said before that look is not their answer to it.
  const early = p.sz('answer', 'no', 'make.m1');
  assert.equal(early.code, 2);
  assert.match(early.out, /make\.m1: 주인이 마지막으로 말한 것은 이 줄의 마지막 판정보다 앞이다/);

  // They say to keep looking: counted again from here.
  p.owner('더 봐 주세요');
  assert.equal(p.sz('answer', 'no', 'make.m1').code, 0);
  assert.equal(p.ledger().at(-1).type, 'again');
  assert.equal(p.ledger().at(-1).words, '더 봐 주세요');
  assert.equal(p.line('make.m1').looks, 0);
  assert.equal(p.line('make.m1').capped, false);
  assert.equal(launch(p, 'make.m1 줄을 봐 주세요.').code, 0);
  assert.equal(p.sz('answer', 'yes', 'make.m1').code, 2, 'a line a judge may still look at is not the owner\'s to pass');

  // Five more. Something they say about anything else does not count the looks again.
  fiveLooks(p, 7);
  p.owner('지금 몇 번 봤나요?');
  assert.equal(p.line('make.m1').capped, true);
  assert.equal(launch(p, 'make.m1.').code, 2, 'the id at the end of a sentence is the id');

  // They let it through as it is: a pass in their words, shown as theirs, with what was left.
  p.owner('이대로 넘깁니다');
  assert.equal(p.sz('answer', 'yes', 'make.m1').code, 0);
  const through = p.ledger().findLast((record) => record.type === 'result');
  assert.deepEqual([through.result, through.by, through.kind, through.words], ['pass', 'owner', 'judge', '이대로 넘깁니다']);
  assert.equal(p.line('make.m1').state, 'pass');
  assert.match(p.sz('status').out, /주인이 넘김 · make\.m1[^\n]*주인 [^\n]*"이대로 넘깁니다"\n {4}막는 것 1\n {6}- out\/a\.txt:1 — 빠진 것 11/);
  // A judge whose look of that version comes in afterwards, whatever it says, does not take their word away:
  // they would have no way to give it again.
  p.judge(m1(p, 'pass'), { agent_id: 'late' });
  p.judge(m1(p, 'fail', { findings: [{ weight: 'blocks', where: 'out/a.txt:1', what: '빠진 것 11' }, { weight: 'blocks', where: 'out/a.txt:2', what: '하나 더' }] }), { agent_id: 'j11' });
  assert.equal(p.line('make.m1').state, 'pass');
  assert.match(p.sz('status').out, /주인이 넘김 · make\.m1/);
  p.done();
});

test('fewer than five, a pass in between, or a look at nothing: the line stays the judge\'s', () => {
  const p = project(TWO);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  // Looked at before there was anything to look at.
  p.judge({ sz: 'verdict', lines: [{ id: 'make.m1', at: 'none', result: 'fail', why: '아직 아무것도 없다' }] });
  for (let n = 1; n <= 4; n += 1) {
    p.write('out/a.txt', `v${n}`);
    p.judge(m1(p, 'fail', { findings: [{ weight: 'blocks', where: 'out/a.txt', what: `빠진 것 ${n}` }] }), { agent_id: `j${n}` });
  }
  assert.equal(p.line('make.m1').looks, 4);
  assert.equal(p.line('make.m1').capped, false);
  assert.equal(launch(p, 'make.m1 줄을 봐 주세요.').code, 0);

  p.write('out/a.txt', 'v5');
  p.judge(m1(p, 'pass'), { agent_id: 'j5' });
  p.write('out/a.txt', 'v6');
  p.judge(m1(p, 'fail', { findings: [{ weight: 'blocks', where: 'out/a.txt', what: '새로 빠진 것' }] }), { agent_id: 'j6' });
  assert.equal(p.line('make.m1').looks, 1, 'a pass starts the count again');

  // One line held, the other not: a judge named for the held one is refused, one named for the other is not,
  // and one named for none goes to the lines that are still a judge's.
  fiveLooks(p, 7);
  assert.equal(p.line('make.m1').capped, true);
  assert.equal(p.line('make.m2').capped, false);
  const both = launch(p, 'make.m1 과 make.m2 줄을 봐 주세요.');
  assert.equal(both.code, 2);
  assert.match(both.err, /다른 줄은 그 id 만 주어 다시 부른다: make\.m2/);
  assert.equal(launch(p, 'make.m2 줄을 봐 주세요.').code, 0);
  assert.equal(launch(p, '판정을 기다리는 줄을 봐 주세요.').code, 0);
  assert.equal(launch(p, 'make.m10 줄을 봐 주세요.').code, 0, 'another id that begins the same way is not this line');
  p.done();
});

test('what was entrusted is looked at five times and no more without the owner, like any line a judge looks at', () => {
  const p = project('# t\n## make\ngoal: 결과물이 있다\nartifact: out/**\n');
  p.owner('두 안을 비교한 뒤 하나를 만들어 줘');
  p.sz('start', 'shelf/thing.md');
  for (let n = 1; n <= 5; n += 1) {
    p.write('out/a.txt', `v${n}`);
    p.judge({ sz: 'verdict', asked: { at: p.view().asked.at, items: [{ item: '두 안을 비교', result: 'absent', where: '비교가 없다' }, { item: '하나를 만든다', result: 'present', where: 'out/a.txt' }], saw: [] } }, { agent_id: `j${n}` });
  }
  assert.equal(p.view().asked.capped, true);
  assert.equal(p.view().blocking.find((line) => line.id === 'asked').who, 'owner');
  assert.equal(launch(p, '`asked` 줄을 봐 주세요.').code, 2);
  assert.equal(launch(p, 'The owner asked for a comparison. Look at what waits.').code, 2, 'named none, and nothing else is open');
  assert.equal(launch(p, 'asked 를 봐 주세요.').code, 2);
  assert.equal(launch(p, 'make 단계와 asked(맡긴 것)를 봐 주세요.').code, 2);
  p.owner('비교는 없어도 됩니다. 이대로 끝냅니다');
  const done = p.sz('answer', 'yes', 'asked');
  assert.equal(done.code, 0);
  assert.match(done.out, /sz · t · 완료\n필수 1줄 통과\n {2}주인이 넘김 · asked[^\n]*"비교는 없어도 됩니다\. 이대로 끝냅니다"\n {4}맡긴 것 가운데 없는 채로 넘긴 것 1\n {6}- 두 안을 비교 — 비교가 없다/, 'what was let through is in the report');
  p.done();
});

test('a pass of a version already found false does not start the count of looks again', () => {
  const p = project(ONE);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  for (let n = 1; n <= 4; n += 1) {
    p.write('out/a.txt', `v${n}`);
    p.judge(m1(p, 'fail', { findings: [{ weight: 'blocks', where: 'out/a.txt', what: `빠진 것 ${n}` }] }), { agent_id: `j${n}` });
  }
  p.judge(m1(p, 'pass'), { agent_id: 'another' });
  assert.equal(p.line('make.m1').state, 'fail');
  assert.equal(p.line('make.m1').looks, 4);
  p.write('out/a.txt', 'v5');
  p.judge(m1(p, 'fail', { findings: [{ weight: 'blocks', where: 'out/a.txt', what: '빠진 것 5' }] }), { agent_id: 'j5' });
  assert.equal(p.line('make.m1').capped, true);
  p.done();
});

test('a recommended line: what was handed on with its pass is shown, and after five looks it waits for the owner too', () => {
  const p = project('# t\n## make\ngoal: 결과물이 있다\nartifact: out/**\ndone:\n- judge: 결과물이 읽기 쉽다\n');
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  const d1 = (result, findings) => ({ sz: 'verdict', lines: [{ id: 'make.d1', at: p.line('make.d1').hash, result, why: '봤다', findings }] });
  p.write('out/a.txt', 'v0');
  p.judge(d1('pass', [{ weight: 'noted', where: 'out/a.txt:4', what: '한 낱말이 두 뜻으로 쓰인다' }]), { agent_id: 'j0' });
  assert.match(p.sz('status').out, /관찰 \(권장 줄의 결과\. 완료를 막지 않는다\)\n {2}통과 · make\.d1[^\n]*\n {4}넘긴 것 1\n {6}- out\/a\.txt:4 — 한 낱말이 두 뜻으로 쓰인다/);

  for (let n = 1; n <= 5; n += 1) {
    p.write('out/a.txt', `v${n}`);
    p.judge(d1('fail', [{ weight: 'blocks', where: 'out/a.txt', what: `읽히지 않는 곳 ${n}` }]), { agent_id: `j${n}` });
  }
  assert.equal(p.line('make.d1').capped, true);
  assert.equal(p.view().blocking.some((line) => line.id === 'make.d1'), false, 'it still blocks nothing');
  assert.match(p.sz('status').out, /지금 버전에서 통과 못 함 · make\.d1[^\n]*\n {4}막는 것 1\n {6}- out\/a\.txt — 읽히지 않는 곳 5\n {4}서로 다른 버전 5개를 잇달아 봤고/);
  assert.equal(launch(p, 'make.d1 줄을 봐 주세요.').code, 2);
  p.owner('그 줄은 더 봐 주세요');
  assert.equal(p.sz('answer', 'no', 'make.d1').code, 0);
  assert.equal(launch(p, 'make.d1 줄을 봐 주세요.').code, 0);
  p.done();
});

test('a line that waits for the owner moves only by their word: a verdict on it is not written, however the judge was sent', () => {
  const p = project(TWO);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  fiveLooks(p, 1);
  p.write('out/a.txt', 'v6');
  const rows = p.ledger().length;
  // Sent for the other line, or for none by name, it looked at the held one too.
  assert.equal(launch(p, 'make.m2 줄을 봐 주세요.').code, 0);
  const both = (first) => ({ sz: 'verdict', lines: [{ id: 'make.m1', at: p.line('make.m1').hash, result: first, why: '봤다' }, { id: 'make.m2', at: p.line('make.m2').hash, result: 'pass', why: '봤다' }] });
  const told = p.judge(both('pass'), { agent_id: 'sent-for-m2' });
  assert.equal(told.said.decision, 'block');
  assert.match(told.said.reason, /주인의 말을 기다리는 줄에 대한 판정은 적지 않았다: make\.m1/);
  assert.deepEqual(p.ledger().slice(rows).map((record) => [record.id, record.result]), [['make.m2', 'pass']], 'the other line is written');
  assert.equal(p.line('make.m1').capped, true);
  assert.notEqual(p.line('make.m1').state, 'pass');
  p.judge(m1(p, 'fail', { findings: [{ weight: 'blocks', where: 'out/a.txt', what: '빠진 것' }] }), { agent_id: 'another', stop_hook_active: true });
  assert.equal(p.ledger().length, rows + 1, 'nor a look that found it false');
  // After the owner's word it is a judge's again.
  p.owner('더 봐 주세요');
  p.sz('answer', 'no', 'make.m1');
  p.judge(both('pass'), { agent_id: 'after' });
  assert.equal(p.line('make.m1').state, 'pass');
  p.done();
});

test('a pass a judge also found false of the same version does not start the count again, in either order', () => {
  const p = project(ONE);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  for (let n = 1; n <= 5; n += 1) {
    p.write('out/a.txt', `v${n}`);
    p.judge(m1(p, 'pass'), { agent_id: `first${n}` });
    p.judge(m1(p, 'fail', { findings: [{ weight: 'blocks', where: 'out/a.txt', what: `다시 보니 빠진 것 ${n}` }] }), { agent_id: `second${n}` });
    assert.equal(p.line('make.m1').looks, n);
  }
  assert.equal(p.line('make.m1').capped, true);
  assert.equal(launch(p, 'make.m1 줄을 봐 주세요.').code, 2);
  p.done();
});

test('what the owner let through in one work is the judge\'s to find false in the next, and its looks are counted from the start of that work', () => {
  const p = project(ONE);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  fiveLooks(p, 1);
  p.owner('이대로 넘깁니다');
  // Changed after they spoke: their yes was to what was there when they said it.
  p.write('out/a.txt', 'v6');
  const refused = p.sz('answer', 'yes', 'make.m1');
  assert.equal(refused.code, 2);
  assert.match(refused.out, /make\.m1: 주인이 마지막으로 말한 뒤에 out\/a\.txt 이 바뀌었다/);
  p.owner('지금 것으로 넘깁니다');
  assert.equal(p.sz('answer', 'yes', 'make.m1').code, 0);
  p.judge({ sz: 'verdict', ...present(p.view()) }, { agent_id: 'last' });
  p.stop();
  assert.equal(p.view().status, 'closed');

  p.owner('넘겼던 것을 이번에 고쳐 주세요');
  p.sz('start', 'shelf/thing.md');
  assert.match(p.sz('status').out, /주인이 넘김 · make\.m1/, 'unchanged, it is still what they let through');
  assert.equal(p.line('make.m1').looks, 0);
  p.judge(m1(p, 'fail', { findings: [{ weight: 'blocks', where: 'out/a.txt', what: '넘겼던 것이 그대로다' }] }), { agent_id: 'next-work' });
  assert.equal(p.line('make.m1').state, 'fail');
  assert.equal(p.line('make.m1').looks, 1);
  p.done();
});

test('nothing a judge listed is dropped for its shape: an entry nobody can read is kept, and blocks', () => {
  const p = project(ONE);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  p.judge(m1(p, 'pass', { findings: [{ weight: ' Noted ', where: 'out/a.txt:2', what: '낱말이 두 가지다' }] }));
  assert.equal(p.ledger().at(-1).result, 'pass', 'a weight written another way is the same weight');
  assert.equal(p.ledger().at(-1).findings[0].weight, 'noted');
  p.write('out/a.txt', 'v2');
  const odd = { findings: [{ weight: 'blocks', description: '쓰는 법이 없다' }, '끝이 잘렸다', null] };
  const rows = p.ledger().length;
  const asked = p.judge(m1(p, 'pass', odd), { agent_id: 'a2' });
  assert.equal(asked.said.decision, 'block', 'asked once to write it in the shape');
  assert.match(asked.said.reason, /findings 에 읽을 수 없는 항목이 있는 줄이 있다: make\.m1[^\n]*찾은 것이 없으면 빈 목록이다/);
  assert.equal(p.ledger().length, rows);
  p.judge(m1(p, 'pass', odd), { agent_id: 'a2', stop_hook_active: true });
  const row = p.ledger().at(-1);
  assert.equal(row.result, 'fail');
  assert.deepEqual(row.findings.map((one) => one.weight), ['blocks', 'blocks']);
  assert.match(row.findings[0].what, /쓰는 법이 없다/);
  assert.equal(row.findings[1].what, '끝이 잘렸다');
  p.done();
});

test('a look at what was entrusted before there is any work is not one of its five', () => {
  const p = project('# t\n## make\ngoal: 결과물이 있다\nartifact: out/**\n');
  p.owner('두 안을 비교한 뒤 하나를 만들어 줘');
  p.sz('start', 'shelf/thing.md');
  for (let n = 1; n <= 5; n += 1) {
    p.owner(`하나 더 ${n}`);
    p.judge({ sz: 'verdict', asked: { at: p.view().asked.at, items: [{ item: '하나를 만든다', result: 'absent', where: '아직 없다' }], saw: [] } }, { agent_id: `j${n}` });
  }
  assert.equal(p.view().asked.looks, 0);
  assert.equal(p.view().asked.capped, false);
  p.done();
});

test('a judge whose report was handed back by a tool call, not said as its last message, is read from its own record', () => {
  const p = project(ONE);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  const report = `make.m1: fail.\n\n\`\`\`json\n${JSON.stringify(m1(p, 'fail', { findings: [{ weight: 'blocks', where: 'out/a.txt', what: '쓰는 법이 없다' }] }))}\n\`\`\``;
  const record = join(p.root, 'judge-record.jsonl');
  writeFileSync(record, [
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '읽는 중이다' }] } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'SubagentHandback', input: { message: report } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'Report delivered to your caller.' }] } },
  ].map((row) => JSON.stringify(row)).join('\n'));
  const said = p.hook('SubagentStop', { agent_id: 'a1', agent_type: 'sz:judge', last_assistant_message: '', agent_transcript_path: record });
  assert.equal(said.said, null, 'read, so the judge is not asked again');
  const row = p.ledger().at(-1);
  assert.deepEqual([row.id, row.result, row.findings.length], ['make.m1', 'fail', 1]);
  p.done();
});

/** A judge's own record, as the harness keeps it: when it began, and what it handed back or said. */
function judgeRecord(p, name, began, parts = []) {
  const file = join(p.root, `${name}.jsonl`);
  writeFileSync(file, [{ type: 'user', timestamp: began, message: { role: 'user', content: '봐 주세요' } }, ...parts.map((content) => ({ type: 'assistant', message: { role: 'assistant', content } }))].map((row) => JSON.stringify(row)).join('\n'));
  return file;
}

test('a look already under way when a line came to wait for the owner is written; one sent after is not', () => {
  const p = project(ONE);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  const before = new Date().toISOString();
  fiveLooks(p, 1);
  const held = p.line('make.m1').heldSince;
  assert.ok(held > before);
  const rows = () => p.ledger().filter((record) => record.type === 'result').length;

  // The fifth judge, woken again with one more thing found: the owner decides on the whole list.
  const fuller = m1(p, 'fail', { findings: [{ weight: 'blocks', where: 'out/a.txt:1', what: '빠진 것 5' }, { weight: 'blocks', where: 'out/a.txt:2', what: '하나 더' }] });
  p.judge(fuller, { agent_id: 'j5', agent_transcript_path: judgeRecord(p, 'j5', before) });
  assert.equal(rows(), 6);
  assert.match(p.sz('status').out, /막는 것 2\n {6}- out\/a\.txt:1 — 빠진 것 5\n {6}- out\/a\.txt:2 — 하나 더/);

  // A judge sent after: nothing of it is written.
  p.write('out/a.txt', 'v6');
  p.judge(m1(p, 'pass'), { agent_id: 'after', agent_transcript_path: judgeRecord(p, 'after', new Date().toISOString()) });
  assert.equal(rows(), 6);
  assert.equal(p.line('make.m1').capped, true);

  // A judge sent before, at newer work, that found it true: the line has passed, and nobody is asked.
  p.judge(m1(p, 'pass'), { agent_id: 'j6', agent_transcript_path: judgeRecord(p, 'j6', before) });
  assert.equal(rows(), 7);
  assert.equal(p.line('make.m1').state, 'pass');
  assert.equal(p.line('make.m1').capped, false);
  p.done();
});

test('a pass that is not of the version the line was at is not the line passing: the count goes on', () => {
  const p = project(ONE);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  for (let n = 1; n <= 4; n += 1) {
    p.write('out/a.txt', `v${n}`);
    p.judge(m1(p, 'fail', { findings: [{ weight: 'blocks', where: 'out/a.txt', what: `빠진 것 ${n}` }] }), { agent_id: `j${n}` });
  }
  const pass = (at) => ({ sz: 'verdict', lines: [{ id: 'make.m1', at, result: 'pass', why: '봤다' }] });
  p.judge(pass('make.m1@0123abcd'), { agent_id: 'miscopied' });
  p.judge(pass('none'), { agent_id: 'of-nothing' });
  p.judge(pass('0123456789ab'), { agent_id: 'of-another-version' });
  assert.equal(p.ledger().at(-1).late, true);
  assert.equal(p.line('make.m1').state, 'fail');
  assert.equal(p.line('make.m1').looks, 4);
  p.write('out/a.txt', 'v5');
  p.judge(m1(p, 'fail', { findings: [{ weight: 'blocks', where: 'out/a.txt', what: '빠진 것 5' }] }), { agent_id: 'j5' });
  assert.equal(p.line('make.m1').capped, true);
  p.done();
});

test('what a judge handed back is its report, whatever text stands near it', () => {
  const p = project(ONE);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  const block = (verdict) => `\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``;
  const final = m1(p, 'fail', { findings: [{ weight: 'blocks', where: 'out/a.txt', what: '쓰는 법이 없다' }] });
  const handed = (text) => [{ type: 'tool_use', name: 'SubagentHandback', input: { message: text } }];
  // A draft said as text, then the report handed back.
  const draft = judgeRecord(p, 'draft', new Date().toISOString(), [[{ type: 'text', text: `아직 보는 중이다\n${block(m1(p, 'pass'))}` }], handed(`다 봤다\n${block(final)}`)]);
  p.hook('SubagentStop', { agent_id: 'a1', agent_type: 'sz:judge', last_assistant_message: `아직 보는 중이다\n${block(m1(p, 'pass'))}`, agent_transcript_path: draft });
  assert.equal(p.ledger().at(-1).result, 'fail');
  // The report handed back, then a closing line with no verdict in it.
  p.write('out/a.txt', 'v2');
  const second = m1(p, 'fail', { findings: [{ weight: 'blocks', where: 'out/a.txt', what: '아직 없다' }] });
  const closing = judgeRecord(p, 'closing', new Date().toISOString(), [handed(block(second)), [{ type: 'text', text: '보고를 넘겼다.' }]]);
  const said = p.hook('SubagentStop', { agent_id: 'a2', agent_type: 'sz:judge', last_assistant_message: '보고를 넘겼다.', agent_transcript_path: closing });
  assert.equal(said.said, null);
  assert.equal(p.ledger().at(-1).findings[0].what, '아직 없다');
  p.done();
});

test('of a report handed back and a text said, the one that came later is read', () => {
  const block = (verdict) => `\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``;
  const handed = (text) => ({ type: 'tool_use', name: 'SubagentHandback', input: { message: text } });
  const text = (body) => ({ type: 'text', text: body });
  const bare = (p) => m1(p, 'fail', { findings: [{ weight: 'noted', where: 'out/a.txt', what: '사소한 것' }] });
  const cases = [
    // Handed back a fail with nothing that blocks, held by the hook, then said the pass it came to.
    ['handback, held, then text', (p) => [[handed(block(bare(p)))], [text(`다시 봤다\n${block(m1(p, 'pass'))}`)]], '', 'pass', 'text'],
    // Handed back, then a closing word with no verdict: the hand-back is the report.
    ['handback, then a closing word', (p) => [[handed(block(m1(p, 'fail', { findings: [{ weight: 'blocks', where: 'out/a.txt', what: '없다' }] })))], [text('보고를 넘겼다.')]], '보고를 넘겼다.', 'fail', 'handed'],
    // A draft said, then the report handed back.
    ['draft, then handback', (p) => [[text(block(m1(p, 'pass')))], [handed(block(m1(p, 'fail', { findings: [{ weight: 'blocks', where: 'out/a.txt', what: '없다' }] })))]], '', 'fail', 'handed'],
    // Both in one message: the hand-back.
    ['both in one row', (p) => [[text(block(m1(p, 'pass'))), handed(block(m1(p, 'fail', { findings: [{ weight: 'blocks', where: 'out/a.txt', what: '없다' }] })))]], '', 'fail', 'handed'],
    // The record has not caught up: its last text holds no verdict, the message the harness handed the hook does.
    ['record behind the message', () => [[text('읽는 중이다')]], null, 'pass', 'message'],
    // The record still ends with the verdict the hook held; the message is the answer given after it.
    ['record ends with an older verdict', (p) => [[text(block(bare(p)))]], null, 'pass', 'message'],
  ];
  for (const [name, parts, message, result, from] of cases) {
    const p = project(ONE);
    p.owner('만들어 줘');
    p.sz('start', 'shelf/thing.md');
    p.write('out/a.txt', 'v1');
    const record = judgeRecord(p, 'j', new Date().toISOString(), parts(p));
    const last = message ?? `다 봤다\n${block(m1(p, 'pass'))}`;
    p.hook('SubagentStop', { agent_id: 'a1', agent_type: 'sz:judge', last_assistant_message: last, agent_transcript_path: record });
    p.hook('SubagentStop', { agent_id: 'a1', agent_type: 'sz:judge', stop_hook_active: true, last_assistant_message: last, agent_transcript_path: record });
    const rows = p.ledger().filter((row) => row.type === 'result');
    assert.equal(rows.at(-1)?.result, result, name);
    assert.equal(rows.at(-1)?.from, from, name);
    assert.equal(rows.length, 1, `${name}: one verdict, one row`);
    p.done();
  }
});

// What a judge opened, as its own record shows it: the files it read with the Read tool, and how many readers it sent.
// A record, not a rule: nothing it holds changes a verdict.
test('the files a judge opened are written with its verdict, as its own record shows them', () => {
  const p = project(ONE);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  p.write('out/b.txt', 'v1');
  const twin = `${p.root}-2`;
  mkdirSync(twin, { recursive: true });
  writeFileSync(join(twin, 'x.txt'), 'beside');
  const link = `${p.root}-link`;
  symlinkSync(p.root, link);
  const read = (path) => ({ type: 'tool_use', name: 'Read', input: { file_path: path } });
  const verdict = { ...m1(p, 'pass', { findings: [] }), asked: { at: p.view().asked.at, items: [{ item: '만들어 줘', result: 'present', where: 'out/a.txt' }], saw: [] } };
  const record = judgeRecord(p, 'j', new Date().toISOString(), [
    [read(join(p.root, 'out', 'a.txt')), read(join(p.root, 'out', 'b.txt'))],
    [read(join(link, 'out', 'a.txt')), { type: 'tool_use', name: 'Agent', input: { prompt: '읽어 줘' } }],
    [read(join(twin, 'x.txt'))],
    [{ type: 'text', text: `\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\`` }],
  ]);
  p.judge(verdict, { agent_transcript_path: record });
  const rows = p.ledger().filter((row) => row.type === 'result');
  assert.deepEqual(rows.map((row) => row.id), ['make.m1', 'asked']);
  for (const row of rows) {
    assert.deepEqual(row.read, ['out/a.txt', 'out/b.txt', join(realpathSync(twin), 'x.txt')], `${row.id}: in the order opened, once each, in the project as its own path`);
    assert.equal(row.delegated, 1);
  }
  rmSync(twin, { recursive: true, force: true });
  rmSync(link, { force: true });
  p.done();
});

test('a judge that opened nothing with Read, or only sent readers, has that written too', () => {
  for (const [parts, delegated] of [
    [[], 0],
    // A record replays earlier calls in later rows (api-request-blob): a call is counted once, by its id.
    [[[{ type: 'tool_use', id: 't1', name: 'Agent', input: {} }, { type: 'tool_use', id: 't2', name: 'Task', input: {} }], [{ type: 'tool_use', id: 't3', name: 'Agent', input: {} }], [{ type: 'tool_use', id: 't1', name: 'Agent', input: {} }, { type: 'tool_use', id: 't3', name: 'Agent', input: {} }]], 3],
  ]) {
    const p = project(ONE);
    p.owner('만들어 줘');
    p.sz('start', 'shelf/thing.md');
    p.write('out/a.txt', 'v1');
    p.judge(m1(p, 'pass', { findings: [] }), { agent_transcript_path: judgeRecord(p, 'j', new Date().toISOString(), parts) });
    const row = p.ledger().find((one) => one.type === 'result');
    assert.deepEqual(row.read, [], 'the field is there when empty');
    assert.equal(row.delegated, delegated);
    p.done();
  }
});

test('a path the judge read that is gone since does not stop the hook', () => {
  const p = project(ONE);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  const record = judgeRecord(p, 'j', new Date().toISOString(), [[{ type: 'tool_use', name: 'Read', input: { file_path: join(p.root, 'out', 'gone.txt') } }, { type: 'tool_use', name: 'Read', input: { file_path: 'a.txt' } }]]);
  // A path written relative is of the folder the judge was in.
  const ran = p.judge(m1(p, 'pass', { findings: [] }), { agent_transcript_path: record, cwd: join(p.root, 'out') });
  assert.equal(ran.code, 0, ran.err);
  assert.deepEqual(p.ledger().find((one) => one.type === 'result').read, ['out/gone.txt', 'out/a.txt']);
  p.done();
});

test('a non-empty agent transcript with no parseable assistant rows triggers a canary systemMessage', () => {
  const p = project(ONE);
  try {
    p.owner('하나');
    p.sz('start', 'shelf/thing.md');
    p.write('out/a.txt', '1');
    const broken = join(p.root, 'broken-transcript.jsonl');
    writeFileSync(broken, `${JSON.stringify({ kind: 'v2_event', payload: { text: 'hello' } })}\n`);

    const first = p.hook('SubagentStop', { agent_id: 'a1', agent_type: 'sz:judge', stop_hook_active: false, last_assistant_message: 'no json here', agent_transcript_path: broken });
    assert.equal(first.said.decision, 'block');
    assert.match(first.said.systemMessage, /하네스 기록 모양이 바뀌었을 수 있다/);

    const second = p.hook('SubagentStop', { agent_id: 'a1', agent_type: 'sz:judge', stop_hook_active: true, last_assistant_message: 'still no json', agent_transcript_path: broken });
    assert.equal(second.said.decision, undefined);
    assert.match(second.said.systemMessage, /하네스 기록 모양이 바뀌었을 수 있다/);

    const verdict = `\`\`\`json\n${JSON.stringify(m1(p, 'pass', { findings: [] }))}\n\`\`\``;
    const third = p.hook('SubagentStop', { agent_id: 'a2', agent_type: 'sz:judge', stop_hook_active: false, last_assistant_message: verdict, agent_transcript_path: broken });
    assert.equal(p.line('make.m1').state, 'pass');
    assert.match(third.said.systemMessage, /하네스 기록 모양이 바뀌었을 수 있다/);
  } finally {
    p.done();
  }
});

test('what the work is mended from is shown whole: why a line did not pass, and what is missing of what was entrusted', () => {
  const p = project(ONE);
  try {
    p.owner('만들어 줘');
    p.sz('start', 'shelf/thing.md');
    p.write('out/a.txt', 'v1');
    const tail = (name) => `${'가 '.repeat(200)}${name}`;
    p.judge(m1(p, 'fail', { why: tail('이유의-끝'), findings: [{ weight: 'blocks', where: 'out/a.txt', what: '틀렸다' }] }));
    assert.match(p.sz('status').out, /이유의-끝/);
    assert.match(p.sz('gate').out, /이유의-끝/);
    p.write('out/a.txt', 'v2');
    assert.match(p.sz('status').out, /이유의-끝/, 'what was found of the version before is still what it is mended from');

    p.judge(m1(p, 'pass', { why: tail('통과한-이유의-끝') }), { agent_id: 'j2' });
    assert.doesNotMatch(p.sz('status').out, /통과한-이유의-끝/, 'a passed line is not what is mended');

    p.judge({
      sz: 'verdict',
      lines: [],
      asked: { at: p.view().asked.at, items: [
        { item: tail('있는-것'), result: 'present', where: tail('있는-자리') },
        { item: tail('없는-것'), result: 'absent', where: tail('없는-까닭') },
        { item: tail('모르는-것'), result: 'unsure', where: tail('모르는-까닭') },
      ] },
    }, { agent_id: 'j3' });
    const { out } = p.sz('status');
    for (const whole of ['없는-것', '없는-까닭', '모르는-것', '모르는-까닭']) assert.ok(out.includes(whole), whole);
    for (const cut of ['있는-것', '있는-자리']) assert.equal(out.includes(cut), false, cut);
  } finally {
    p.done();
  }
});

test('a judge line that returned cannot can be let through by the owner after checking it directly', () => {
  const p = project(ONE);
  try {
    p.owner('만들어 줘');
    p.sz('start', 'shelf/thing.md');
    p.write('out/a.txt', 'v1');
    p.judge(m1(p, 'cannot', { why: '외부 앱이 없어 직접 열지 못했다', findings: [{ weight: 'noted', where: 'out/a.txt', what: '참고 사항' }] }));
    assert.equal(p.line('make.m1').state, 'cannot');
    assert.equal(p.view().blocking.find((line) => line.id === 'make.m1').who, 'cannot');
    assert.match(p.sz('gate').out, /판정자가 확인하지 못했다[\s\S]*`sz answer yes make\.m1`/);

    // Owner words typed before the cannot verdict are refused.
    const tooOld = p.sz('answer', 'yes', 'make.m1');
    assert.equal(tooOld.code, 2);
    assert.match(tooOld.out, /마지막 판정보다 앞이다/);

    // Once files change, stale-after-cannot must be judged again rather than waived directly.
    p.write('out/a.txt', 'v2');
    p.owner('직접 열어 확인했습니다');
    const staleCannot = p.sz('answer', 'yes', 'make.m1');
    assert.equal(staleCannot.code, 2);
    assert.match(staleCannot.out, /판정자가 보는 줄이다/);

    // Judge returns cannot on v2, owner confirms after it, and work closes once asked passes.
    p.judge(m1(p, 'cannot', { why: '외부 앱 없음', findings: [{ weight: 'noted', where: 'out/a.txt', what: '참고 사항' }] }), { agent_id: 'j2' });
    p.judge({ sz: 'verdict', ...present(p.view()) }, { agent_id: 'asked1' });
    assert.equal(p.view().status, 'stopped');
    p.owner('v2를 직접 열어 확인했고 이상 없습니다');
    const ok = p.sz('answer', 'yes', 'make.m1');
    assert.equal(ok.code, 0, ok.out);
    assert.equal(p.line('make.m1').state, 'pass');
    assert.match(ok.out, /주인이 넘김 · make\.m1/);
    const row = p.ledger().filter((record) => record.type === 'result' && record.id === 'make.m1').at(-1);
    assert.deepEqual([row.by, row.result, row.findings.length], ['owner', 'pass', 1]);
  } finally {
    p.done();
  }
});

test('a judge line already let through by the owner in this work can be reconfirmed after file changes without five more fails', () => {
  const p = project(ONE);
  try {
    p.owner('만들어 줘');
    p.sz('start', 'shelf/thing.md');
    fiveLooks(p, 1);
    p.owner('이대로 넘깁니다');
    assert.equal(p.sz('answer', 'yes', 'make.m1').code, 0);
    assert.equal(p.line('make.m1').state, 'pass');
    assert.equal(p.line('make.m1').looks, 0);

    // An unrelated file change makes the waived line stale, with looks === 0.
    p.write('out/a.txt', 'v6-unrelated');
    assert.equal(p.line('make.m1').state, 'stale');
    assert.equal(p.line('make.m1').capped, false);
    assert.equal(p.line('make.m1').waived, true);
    assert.match(p.sz('gate').out, /이전 버전에서 주인이 넘긴 줄이다[\s\S]*`sz answer yes make\.m1`/);

    // Must still refuse stale owner words typed before the file edit.
    const beforeEdit = p.sz('answer', 'yes', 'make.m1');
    assert.equal(beforeEdit.code, 2);
    assert.match(beforeEdit.out, /out\/a\.txt 이 바뀌었다/);

    // Fresh owner words after the edit reconfirm it directly.
    p.owner('바뀐 내용 확인했고 다시 넘깁니다');
    const reconfirmed = p.sz('answer', 'yes', 'make.m1');
    assert.equal(reconfirmed.code, 0, reconfirmed.out);
    assert.equal(p.line('make.m1').state, 'pass');
    assert.match(reconfirmed.out, /주인이 넘김 · make\.m1/);

    // Saying no clears the waived shortcut so a fresh judge look is required.
    p.write('out/a.txt', 'v7');
    assert.equal(p.line('make.m1').waived, true);
    p.owner('이번에는 다시 판정해 주세요');
    assert.equal(p.sz('answer', 'no', 'make.m1').code, 0);
    assert.equal(p.line('make.m1').waived, false);
    p.owner('그래도 넘깁니다');
    assert.equal(p.sz('answer', 'yes', 'make.m1').code, 2);

    // A waiver from a previous work does not carry over as a waived shortcut into a new work.
    p.owner('이대로 닫습니다');
    p.judge(m1(p, 'pass', { findings: [] }), { agent_id: 'j-pass' });
    p.judge({ sz: 'verdict', ...present(p.view()) }, { agent_id: 'asked-done' });
    p.stop();
    assert.equal(p.view().status, 'closed');
  } finally {
    p.done();
  }
});

test('a waiver from an earlier work does not grant a waived shortcut in a new work', () => {
  const p = project(ONE);
  try {
    p.owner('첫 일');
    p.sz('start', 'shelf/thing.md');
    fiveLooks(p, 1);
    p.owner('이대로 넘깁니다');
    assert.equal(p.sz('answer', 'yes', 'make.m1').code, 0);
    p.judge({ sz: 'verdict', ...present(p.view()) }, { agent_id: 'asked1' });
    p.stop();
    assert.equal(p.view().status, 'closed');

    p.owner('둘째 일');
    p.sz('start', 'shelf/thing.md');
    p.write('out/a.txt', 'v-next-work');
    assert.equal(p.line('make.m1').state, 'stale');
    assert.equal(p.line('make.m1').waived, false);
    p.owner('넘깁니다');
    assert.equal(p.sz('answer', 'yes', 'make.m1').code, 2);
  } finally {
    p.done();
  }
});

test('UserPromptSubmit captures preceding assistant text as said.context without polluting said.text, wordsHash, or status body', () => {
  const p = project(THING);
  try {
    const transcript = join(p.root, 'session.jsonl');
    const row = (obj) => `${JSON.stringify(obj)}\n`;
    const uRow = (content, more = {}) => row({ type: 'user', message: { role: 'user', content }, ...more });
    const aRow = (content, more = {}) => row({ type: 'assistant', message: { role: 'assistant', content }, ...more });

    // First input (no assistant message yet): no context and no status pointer.
    writeFileSync(transcript, '');
    p.owner('초안 만들어 줘', { transcript_path: transcript });
    p.sz('start', 'shelf/thing.md');
    assert.equal(p.ledger().find((r) => r.type === 'said').context, undefined);

    // Multi-block assistant turn with thinking, tool_use, tool_result, Stop hook feedback, and closing line.
    appendFileSync(transcript, [
      uRow('초안 만들어 줘'),
      aRow([{ type: 'thinking', thinking: '내부 생각은 들어가면 안 된다' }, { type: 'text', text: '다음 3가지를 제안합니다:\n1. 항목 A\n2. 항목 B\n3. 항목 C' }, { type: 'tool_use', name: 'Read', input: { file_path: 'draft.md' } }]),
      uRow([{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }], { toolUseResult: { ok: true } }),
      aRow([{ type: 'text', text: '사이드체인 글은 제외' }], { isSidechain: true }),
      uRow('Stop hook feedback:\n아직 완료가 아니다'),
      aRow([{ type: 'text', text: '어떻게 진행할까요?' }]),
    ].join(''));

    p.owner('전부 제안대로.', { transcript_path: transcript });
    const saidRows = p.ledger().filter((r) => r.type === 'said');
    assert.equal(saidRows.length, 2);
    assert.equal(saidRows[1].text, '전부 제안대로.');
    assert.deepEqual(saidRows[1].context, {
      by: 'assistant',
      text: '다음 3가지를 제안합니다:\n1. 항목 A\n2. 항목 B\n3. 항목 C\n\n어떻게 진행할까요?',
    });

    // Consecutive human input without an assistant turn in between attaches no duplicate context.
    appendFileSync(transcript, uRow('전부 제안대로.'));
    p.owner('아, 색은 파랑으로', { transcript_path: transcript });
    const third = p.ledger().filter((r) => r.type === 'said')[2];
    assert.equal(third.text, '아, 색은 파랑으로');
    assert.equal(third.context, undefined);

    // sz status shows a one-line pointer only on rows with context and never inlines assistant text.
    const status = p.sz('status').out;
    const lines = status.split('\n');
    const firstLine = lines.find((line) => line.includes('"초안 만들어 줘"'));
    const secondLine = lines.find((line) => line.includes('"전부 제안대로."'));
    const thirdLine = lines.find((line) => line.includes('"아, 색은 파랑으로"'));
    assert.ok(firstLine && !firstLine.includes('직전 세션 발화'), firstLine);
    assert.ok(secondLine && secondLine.includes('직전 세션 발화') && secondLine.includes('의 context — 주인의 말 아님'), secondLine);
    assert.ok(thirdLine && !thirdLine.includes('직전 세션 발화'), thirdLine);
    assert.doesNotMatch(status, /다음 3가지를 제안합니다|내부 생각|사이드체인/);

    // sz answer attaches only said.text, never context.text; wordsHash depends only on said.text.
    p.writeEarlier('draft.md', '제목\n');
    const beforeWordsHash = p.view().asked.wordsHash;
    p.owner('3. 넘김', { transcript_path: transcript }); // transcript ends with user row, so no context
    assert.notEqual(p.view().asked.wordsHash, beforeWordsHash);
    assert.equal(p.sz('answer', 'yes', 'draft.m1').code, 0);
    assert.equal(p.ledger().findLast((r) => r.type === 'result').words, '3. 넘김');
  } finally {
    p.done();
  }
});

test('said.context carries through pre-start heardFile, caps tail at CONTEXT_MAX_CHARS, handles flushed prompt, and fails open', () => {
  const p = project(ONE);
  try {
    const transcript = join(p.root, 'pre-start.jsonl');
    const huge = `HEAD_CUT_${'가'.repeat(CONTEXT_MAX_CHARS + 500)}_TAIL_KEPT`;
    // Transcript already has the current prompt flushed at the end.
    writeFileSync(transcript, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: '무엇이 좋나요?' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: huge }] } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'A' } }),
    ].join('\n') + '\n');

    p.owner('A', { transcript_path: transcript });
    p.sz('start', 'shelf/thing.md');
    const said = p.ledger().find((r) => r.type === 'said');
    assert.equal(said.text, 'A');
    assert.equal(said.context.by, 'assistant');
    assert.equal(said.context.truncated, true);
    assert.equal(said.context.totalLength, huge.length);
    assert.equal(said.context.text.length, CONTEXT_MAX_CHARS);
    assert.ok(said.context.text.endsWith('_TAIL_KEPT'));
    assert.ok(!said.context.text.includes('HEAD_CUT_'));
    assert.match(p.sz('status').out, new RegExp(`${huge.length}자 가운데 뒤 ${CONTEXT_MAX_CHARS}자`));

    // Fail-open on corrupt or drifted transcripts: hook exits 0 and still records said.text.
    const broken = join(p.root, 'broken.jsonl');
    writeFileSync(broken, 'not json\n{"kind":"v2_event","payload":"changed"}\n');
    const ran = p.owner('괜찮아', { transcript_path: broken });
    assert.equal(ran.code, 0);
    const last = p.ledger().filter((r) => r.type === 'said').at(-1);
    assert.equal(last.text, '괜찮아');
    assert.equal(last.context, undefined);
  } finally {
    p.done();
  }
});

test('earlier open stage defers later stage DO lines to LATER without removing blocks, while skipping untouched earlier stages stays free', () => {
  const THREE = `# three
세 단계 절차
runs: 없음

## first
goal: 첫 단계 기록이 있다
artifact: .sz/first.md
must:
- judge: 첫 단계 기록이 충분하다
- ask: 주인이 첫 단계 기록을 확인했다
  on: .sz/first.md

## second
goal: 둘째 단계 기록이 있다
artifact: .sz/second.md
must:
- judge: 둘째 단계 기록이 일관된다

## final
goal: 결과물이 있다
artifact: **
must:
- judge: 결과물이 둘째 단계 기록과 맞다
  on: **, .sz/second.md
- check: test -f out/ok.txt
`;
  const OLD = `# old
이전 절차
runs: 없음

## work
goal: 작업물이 있다
artifact: **
`;
  const p = project(OLD);
  try {
    // 1. Mid-work lifecycle swap after code already exists.
    p.owner('코드 먼저 작업');
    p.sz('start', 'shelf/thing.md');
    p.write('src/app.js', 'console.log(1);');
    writeFileSync(join(p.root, '.sz', 'lifecycle.md'), THREE);
    p.owner('세 단계 절차로 바꾼다');
    assert.equal(p.sz('answer', 'yes', 'musts').code, 0);

    // Touching first stage: final stays blocks=true, but moves to who=later while first is open.
    p.writeEarlier('.sz/first.md', '첫 기록');
    const who = () => Object.fromEntries(p.view().blocking.map((line) => [line.id, line.who]));
    assert.equal(p.line('final.m1').blocks, true);
    assert.equal(p.line('final.m2').blocks, true);
    assert.deepEqual(who(), { 'first.m1': 'do', 'first.m2': 'owner', 'final.m1': 'later', 'final.m2': 'later', asked: 'later' });
    assert.match(p.sz('status').out, /final\.m1[\s\S]*앞선 단계의 막는 줄이 통과한 뒤에 본다/);
    assert.deepEqual(judgeTargets(p.view(), []).targets.map((line) => line.id), ['first.m1']);
    assert.deepEqual(judgeTargets(p.view(), [p.line('final.m1')]).targets.map((line) => line.id), ['final.m1']);

    // Unnamed gate skips later-stage check; named gate still runs it.
    const skippedGate = p.sz('gate');
    assert.doesNotMatch(skippedGate.out, /통과 못 함 · final\.m2/);
    assert.equal(p.line('final.m2').state, 'unseen');

    // Once first.m1 passes, only owner ask (first.m2) remains -> status is stopped, Stop does not push final.
    p.judge({ sz: 'verdict', lines: [{ id: 'first.m1', at: p.line('first.m1').hash, result: 'pass', why: '충분하다', findings: [] }] });
    assert.equal(p.view().status, 'stopped');
    const waiting = p.stop();
    assert.equal(waiting.said.decision, undefined);
    assert.match(waiting.said.systemMessage, /final\.m1\(앞 단계 뒤\)/);

    // Owner approves first.m2, session starts second stage and edits .sz/second.md repeatedly.
    p.owner('첫 기록 확인');
    assert.equal(p.sz('answer', 'yes', 'first.m2').code, 0);
    p.write('.sz/second.md', '둘째 기록 v1');
    assert.deepEqual(who(), { 'second.m1': 'do', 'final.m1': 'later', 'final.m2': 'later', asked: 'later' });
    // Even though final.m1 watches .sz/second.md, editing .sz/second.md does not put final.m1 into Stop DO list.
    const secondStop = p.stop();
    assert.equal(secondStop.said.decision, 'block');
    assert.doesNotMatch(secondStop.said.reason.split('다른 줄이 통과한 뒤에 볼 것')[0], /final\.m1/);

    // Once second.m1 passes, final lines immediately become DO and cannot be skipped.
    p.judge({ sz: 'verdict', lines: [{ id: 'second.m1', at: p.line('second.m1').hash, result: 'pass', why: '일관된다', findings: [] }] }, { agent_id: 'a2' });
    assert.deepEqual(who(), { 'final.m1': 'do', 'final.m2': 'do', asked: 'later' });
  } finally {
    p.done();
  }

  // 2. Skipping untouched earlier stages keeps later stage immediately DO.
  const q = project(THREE);
  try {
    q.owner('바로 결과물만 만든다');
    q.sz('start', 'shelf/thing.md');
    q.write('src/app.js', 'console.log(2);');
    assert.equal(q.line('first.m1').blocks, false);
    assert.equal(q.line('second.m1').blocks, false);
    const whoQ = Object.fromEntries(q.view().blocking.map((line) => [line.id, line.who]));
    assert.deepEqual(whoQ, { 'final.m1': 'do', 'final.m2': 'do', asked: 'later' });
  } finally {
    q.done();
  }
});

// ---------------------------------------------------------------------------------------------------------------
// A long work keeps every word the owner typed; the status shows the last ones unless asked for all of them.

const SLIM = '# t\n## make\ngoal: 결과물이 있다\nartifact: out/**\nmust:\n- judge: 결과물을 처음 보는 사람이 쓸 수 있다\ndone:\n- judge: 결과물이 읽기 쉽다\n';
const wordsShown = (out) => (out.match(/"말 \d+"/g) ?? []).map((one) => Number(one.slice(3, -1)));

test('sz status shows the last ten owner words by default, all with --words, and one line by id', () => {
  const p = project(SLIM);
  p.owner('말 1');
  p.sz('start', 'shelf/thing.md');
  for (let n = 2; n <= 15; n += 1) p.owner(`말 ${n}`);
  assert.equal(p.view().words.length, 15);

  const plain = p.sz('status');
  assert.equal(plain.code, 0);
  assert.deepEqual(wordsShown(plain.out), [6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  assert.match(plain.out, /앞 5개 생략 · 전체는 `sz status --words`/);

  for (const flag of ['--words', '--all']) {
    const all = p.sz('status', flag);
    assert.deepEqual(wordsShown(all.out), Array.from({ length: 15 }, (_, k) => k + 1), flag);
    assert.doesNotMatch(all.out, /생략/);
  }

  const one = p.sz('status', 'make.m1');
  assert.equal(one.code, 0);
  assert.match(one.out, /^sz · t · 진행 중/);
  assert.match(one.out, /make\.m1/);
  assert.doesNotMatch(one.out, /make\.d1/);
  assert.doesNotMatch(one.out, /주인이 이번 일에 한 말/);
  assert.doesNotMatch(one.out, /권장 경로/);
  assert.deepEqual(wordsShown(one.out), []);
  assert.match(p.sz('status', '--id', 'make.m1').out, /make\.m1/);

  const asked = p.sz('status', 'asked');
  assert.deepEqual(wordsShown(asked.out), Array.from({ length: 15 }, (_, k) => k + 1));
  assert.doesNotMatch(asked.out, /make\.m1/);

  const unknown = p.sz('status', 'make.m9');
  assert.equal(unknown.code, 2);
  assert.match(unknown.out, /그런 줄이 없다: make\.m9/);
  p.done();
});

test('sz status with ten or fewer owner words shows them all, as before', () => {
  const p = project(SLIM);
  p.owner('말 1');
  p.sz('start', 'shelf/thing.md');
  for (let n = 2; n <= 10; n += 1) p.owner(`말 ${n}`);
  const out = p.sz('status').out;
  assert.deepEqual(wordsShown(out), Array.from({ length: 10 }, (_, k) => k + 1));
  assert.doesNotMatch(out, /생략/);
  p.done();
});

test('session start puts the last five owner words in front of the session and folds what a passed line handed on', () => {
  const p = project(SLIM);
  p.owner('말 1');
  p.sz('start', 'shelf/thing.md');
  for (let n = 2; n <= 8; n += 1) p.owner(`말 ${n}`);
  p.write('out/a.txt', 'v1');
  p.judge({ sz: 'verdict', lines: [{ id: 'make.d1', at: p.line('make.d1').hash, result: 'pass', why: '봤다', findings: [{ weight: 'noted', where: 'out/a.txt:4', what: '한 낱말이 두 뜻으로 쓰인다' }] }] });
  p.judge(m1(p, 'fail', { findings: [{ weight: 'blocks', where: 'out/a.txt:1', what: '쓰는 법이 없다' }] }), { agent_id: 'j2' });

  const context = p.hook('SessionStart', { source: 'compact' }).said.hookSpecificOutput.additionalContext;
  assert.deepEqual(wordsShown(context), [4, 5, 6, 7, 8]);
  assert.match(context, /앞 3개 생략 · 전체는 `sz status --words`/);
  assert.match(context, /통과 · make\.d1[^\n]*\n {4}넘긴 것 1건 · `sz status` 로 상세 보기/);
  assert.doesNotMatch(context, /한 낱말이 두 뜻으로 쓰인다/);
  assert.match(context, /통과 못 함 · make\.m1[^\n]*\n {4}막는 것 1\n {6}- out\/a\.txt:1 — 쓰는 법이 없다/, 'what blocks is shown whole');

  // The status itself still shows every finding.
  assert.match(p.sz('status').out, /통과 · make\.d1[^\n]*\n {4}넘긴 것 1\n {6}- out\/a\.txt:4 — 한 낱말이 두 뜻으로 쓰인다/);

  // A passed blocking line's noted findings are also folded in SessionStart.
  p.write('out/a.txt', 'v2');
  p.judge(m1(p, 'pass', { findings: [{ weight: 'noted', where: 'out/a.txt:2', what: '막는 줄 통과 넘긴 것' }] }), { agent_id: 'j3' });
  const compactAfterPass = p.hook('SessionStart', { source: 'compact' }).said.hookSpecificOutput.additionalContext;
  assert.match(compactAfterPass, /통과 · make\.m1[^\n]*\n {4}넘긴 것 1건 · `sz status` 로 상세 보기/);
  assert.doesNotMatch(compactAfterPass, /막는 줄 통과 넘긴 것/);
  p.done();
});

test('a large open work still reaches a new or compacted session whole: what is left, what blocks and the last words, within what a hook may say', () => {
  // Above 10,000 characters Claude Code gives the model the first 2,000 and the name of a file.
  const LIMIT = 10_000;
  const start = (p) => p.hook('SessionStart', { source: 'compact' }).said.hookSpecificOutput.additionalContext;
  const long = (text, times) => `${text} `.repeat(times).trim();
  const work = (lines) => `# t\n## make\ngoal: 결과물이 있다\nartifact: out/**\nmust:\n${Array.from({ length: lines }, (_, k) => `- judge: ${long(`결과물의 ${k + 1}번째 약속이 지켜졌다`, 6)}`).join('\n')}\n`;

  const p = project(work(40));
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  const found = (id, weight, what) => ({ id, at: p.line(id).hash, result: weight === 'blocks' ? 'fail' : 'pass', why: long(`${id} 를 이렇게 봤다`, 20), findings: Array.from({ length: 6 }, (_, k) => ({ weight, where: `out/a.txt:${k}`, what: long(`${what} ${k}`, 20) })) });
  p.judge({ sz: 'verdict', lines: [...Array.from({ length: 38 }, (_, k) => found(`make.m${k + 1}`, 'noted', '넘긴 사실')), found('make.m39', 'blocks', '막는 사실')] });
  for (const words of ['첫 단추는 왼쪽에 둔다', '이름은 나중에 정한다', '마지막으로 한 말']) p.owner(words);
  assert.ok(p.sz('status').out.length > LIMIT, 'this work is a large one');

  const told = start(p);
  assert.ok(told.length <= LIMIT, `${told.length}`);
  for (const [id, state] of [['make.m39', '통과 못 함'], ['make.m40', '본 적 없음'], ['asked', '본 적 없음']]) assert.match(told, new RegExp(`${state} · ${id.replace('.', '\\.')} `));
  for (let k = 0; k < 6; k += 1) assert.ok(told.includes(`막는 사실 ${k}`), `what blocks is what it is mended from: ${k}`);
  for (const words of ['첫 단추는 왼쪽에 둔다', '이름은 나중에 정한다', '마지막으로 한 말']) assert.ok(told.includes(words), words);
  assert.match(told, /통과한 줄: make\.m1, make\.m2,/);
  assert.match(told, /`sz status`/);
  p.done();

  // However much is left and however long the owner's words are, it is cut at a row, never by whoever carries it.
  const huge = project(work(60));
  huge.owner('만들어 줘');
  huge.sz('start', 'shelf/thing.md');
  huge.write('out/a.txt', 'v1');
  for (let n = 1; n <= 5; n += 1) huge.owner(long(`긴 말 ${n}`, 1500));
  huge.owner('짧은 마지막 말');
  const cut = start(huge);
  assert.ok(cut.length <= LIMIT, `${cut.length}`);
  assert.match(cut, /본 적 없음 · make\.m1 /);
  assert.match(cut, /줄 더 · `sz status`/);
  assert.ok(cut.includes('짧은 마지막 말'));
  huge.done();
});

test('what the entrusted look saw counts each path on its own: an ignored file beside a tracked one is still in the work', () => {
  const p = project('# t\n## make\ngoal: 결과물이 있다\nartifact: src/**\n');
  if (spawnSync('git', ['init', '-q'], { cwd: p.root }).status !== 0) return p.done();
  try {
    p.write('.gitignore', 'dist/\n');
    p.write('src/a.js', 'a');
    p.write('dist/app.js', 'A');
    p.owner('번들까지 만들어 줘');
    p.sz('start', 'shelf/thing.md');
    const mixed = workFiles(p.root, p.view().life, ['src/a.js', 'dist/app.js']);
    assert.deepEqual(mixed, ['dist/app.js', 'src/a.js']);
    p.judge({ sz: 'verdict', asked: { at: p.view().asked.at, items: [{ item: '번들', result: 'present', where: 'dist/app.js' }], saw: ['src/a.js', 'dist/app.js'] } });
    forget(p.root);
    const view = p.view();
    assert.ok(view.asked.files.includes('src/a.js'));
    assert.ok(view.asked.files.includes('dist/app.js'), view.asked.files.join(', '));
    assert.equal(view.asked.state, 'pass');
    p.write('dist/app.js', 'B');
    forget(p.root);
    assert.equal(p.view().asked.state, 'stale', 'a change to the ignored file is a new version');
  } finally {
    p.done();
  }
});

test('judgeTargets excludes cannot lines when unnamed, includes them when named, and still refuses capped lines', () => {
  const p = project(TWO);
  try {
    p.owner('만들어 줘');
    p.sz('start', 'shelf/thing.md');
    p.write('out/a.txt', 'v1');
    p.judge(m1(p, 'cannot', { why: 'GUI 환경이 없다' }));
    assert.equal(p.line('make.m1').state, 'cannot');
    const view = p.view();
    assert.deepEqual(judgeTargets(view, []).targets.map((line) => line.id), ['make.m2']);
    assert.equal(judgeTargets(view, []).refusal, null);
    assert.deepEqual(judgeTargets(view, [p.line('make.m1')]).targets.map((line) => line.id), ['make.m1']);

    // When the remaining non-cannot line is capped, unnamed judgeTargets still refuses it.
    for (let n = 2; n <= 6; n += 1) {
      p.write('out/a.txt', `v${n}`);
      p.judge({ sz: 'verdict', lines: [{ id: 'make.m2', at: p.line('make.m2').hash, result: 'fail', why: '실패', findings: [{ weight: 'blocks', where: 'out/a.txt', what: `결함 ${n}` }] }] }, { agent_id: `j${n}` });
    }
    p.judge(m1(p, 'cannot', { why: 'GUI 환경이 없다' }), { agent_id: 'jc' });
    const cappedView = p.view();
    assert.equal(cappedView.blocking.find((line) => line.id === 'make.m1').who, 'cannot');
    assert.equal(cappedView.blocking.find((line) => line.id === 'make.m2').who, 'owner');
    const refused = judgeTargets(cappedView, []);
    assert.deepEqual(refused.targets, []);
    assert.match(refused.refusal, /make\.m2/);
  } finally {
    p.done();
  }
});

test('declared .sz/build-outputs includes gitignored build artifacts in catch-all stages and code.md build lines while keeping NEVER and undeclared paths out', () => {
  const codeShelf = readFileSync(join(PLUGIN, 'lifecycles', 'code.md'), 'utf8');
  const p = project(codeShelf);
  if (spawnSync('git', ['init', '-q'], { cwd: p.root }).status !== 0) return p.done();
  try {
    p.write('.gitignore', 'dist/\ntarget/\n.venv/\n');
    p.write('src/app.js', 'console.log(1);');
    p.write('dist/out.js', 'bundle-v1');
    p.write('dist/out.js.map', 'map-v1');
    p.write('target/debug/app', 'bin-v1');
    p.write('.venv/lib/pkg.py', 'py-v1');
    p.write('node_modules/x.js', 'nm-v1');
    p.write('.DS_Store', 'ds');
    p.owner('빌드 산출물까지 확인해 줘');
    p.sz('start', 'shelf/thing.md');

    // Without .sz/build-outputs: editing gitignored dist/out.js leaves hashes and workFiles unchanged.
    const beforeDecl = p.view();
    const buildBefore = beforeDecl.stages.find((s) => s.id === 'build');
    const m1Before = beforeDecl.lines.find((l) => l.id === 'build.m1');
    const m3Before = beforeDecl.lines.find((l) => l.id === 'build.m3');
    assert.ok(!workFiles(p.root, beforeDecl.life).includes('dist/out.js'));
    p.write('dist/out.js', 'bundle-v1-edited');
    forget(p.root);
    assert.equal(p.view().stages.find((s) => s.id === 'build').hash, buildBefore.hash);
    assert.equal(p.view().stages.find((s) => s.id === 'build').diskHash, buildBefore.diskHash);
    assert.equal(p.line('build.m1').hash, m1Before.hash);
    assert.equal(p.line('build.m3').hash, m3Before.hash);

    // Declare dist/ with comment, blank line, negation, and NEVER paths in .sz/build-outputs.
    p.write('.sz/build-outputs', '# 빌드 산출물\n\ndist/\n!**/*.map\nnode_modules/x.js\n.DS_Store\n');
    forget(p.root);
    const declared = p.view();
    const wf = workFiles(p.root, declared.life);
    assert.ok(wf.includes('dist/out.js'), wf.join(', '));
    assert.ok(wf.includes('.sz/build-outputs'), wf.join(', '));
    assert.ok(!wf.includes('dist/out.js.map'), 'negation in .sz/build-outputs excludes .map');
    assert.ok(!wf.includes('node_modules/x.js'), 'NEVER excludes node_modules even if declared');
    assert.ok(!wf.includes('.DS_Store'), 'NEVER excludes .DS_Store even if declared');
    assert.ok(!wf.includes('target/debug/app'), 'undeclared target/ stays excluded');
    assert.ok(!wf.includes('.venv/lib/pkg.py'), 'undeclared .venv/ stays excluded');

    const buildDeclared = declared.stages.find((s) => s.id === 'build');
    assert.notEqual(buildDeclared.hash, buildBefore.hash);
    assert.notEqual(buildDeclared.diskHash, buildBefore.diskHash);
    assert.ok(p.line('build.m1').files.includes('dist/out.js'));
    assert.ok(p.line('build.m3').files.includes('dist/out.js'));
    assert.equal(p.line('build.m1').blocks, true);

    // Pass build.m1 and build.m3 on current version.
    p.judge({
      sz: 'verdict',
      lines: [
        { id: 'build.m1', at: p.line('build.m1').hash, result: 'pass', why: '실행 확인', findings: [] },
        { id: 'build.m3', at: p.line('build.m3').hash, result: 'pass', why: '명세 일치', findings: [] },
      ],
    });
    assert.equal(p.line('build.m1').state, 'pass');
    assert.equal(p.line('build.m3').state, 'pass');

    // Editing undeclared target/ does not invalidate pass or change hashes.
    const hashBeforeTarget = p.view().stages.find((s) => s.id === 'build').hash;
    p.write('target/debug/app', 'bin-v2');
    forget(p.root);
    assert.equal(p.view().stages.find((s) => s.id === 'build').hash, hashBeforeTarget);
    assert.equal(p.line('build.m1').state, 'pass');

    // Rebuilding declared dist/out.js changes stage hash/diskHash and turns prior passes stale.
    const stageHashBeforeRebuild = p.view().stages.find((s) => s.id === 'build').hash;
    const stageDiskBeforeRebuild = p.view().stages.find((s) => s.id === 'build').diskHash;
    p.write('dist/out.js', 'bundle-v2');
    forget(p.root);
    assert.notEqual(p.view().stages.find((s) => s.id === 'build').hash, stageHashBeforeRebuild);
    assert.notEqual(p.view().stages.find((s) => s.id === 'build').diskHash, stageDiskBeforeRebuild);
    assert.equal(p.line('build.m1').state, 'stale');
    assert.equal(p.line('build.m3').state, 'stale');
    assert.equal(p.line('build.m1').blocks, true);

    // Pass again, then edit .sz/build-outputs itself: watched set includes .sz/build-outputs so pass goes stale.
    p.judge({
      sz: 'verdict',
      lines: [{ id: 'build.m1', at: p.line('build.m1').hash, result: 'pass', why: '재확인', findings: [] }],
    }, { agent_id: 'a2' });
    assert.equal(p.line('build.m1').state, 'pass');
    p.write('.sz/build-outputs', '# 주석만 수정\ndist/\n!**/*.map\n');
    forget(p.root);
    assert.equal(p.line('build.m1').state, 'stale', 'editing .sz/build-outputs invalidates prior pass');

    // Empty / comment-only .sz/build-outputs never walks '' or hashes undeclared gitignored folders.
    p.write('.sz/build-outputs', '# empty\n   \n!\n');
    forget(p.root);
    const emptyFiles = p.line('build.m1').files;
    assert.ok(emptyFiles.includes('.sz/build-outputs'));
    assert.ok(!emptyFiles.includes('dist/out.js'));
    assert.ok(!emptyFiles.includes('target/debug/app'));
    assert.ok(!emptyFiles.includes('.venv/lib/pkg.py'));
  } finally {
    p.done();
  }

  // Starting a fresh work when .sz/build-outputs already exists: build.m1 starts non-blocking until dist/out.js changes.
  const q = project(codeShelf);
  if (spawnSync('git', ['init', '-q'], { cwd: q.root }).status !== 0) return q.done();
  try {
    q.write('.gitignore', 'dist/\n');
    q.write('src/app.js', 'v1');
    q.write('dist/out.js', 'bin1');
    q.write('.sz/build-outputs', 'dist/\n');
    q.owner('빌드만 다시 돌린다');
    q.sz('start', 'shelf/thing.md');
    assert.equal(q.line('build.m1').blocks, false, 'untouched build stage does not block at start');
    q.write('dist/out.js', 'bin2');
    forget(q.root);
    assert.equal(q.line('build.m1').blocks, true, 'changing declared dist/out.js activates build stage blocks');
  } finally {
    q.done();
  }
});

const LONG = `# thing\n무엇이든.\nruns: 없음\n\n## build\ngoal: 결과물이 있다\nartifact: out/**\nmust:\n- check: true\n${Array.from({ length: 1500 }, (_, n) => `- judge: 결과물이 ${n}번째 뜻을 이룬다. 처음 보는 사람이 보아도 그렇다\n`).join('')}`;

test('a stop hook\'s word goes out whole however long it is, so it still holds the session', () => {
  const p = project(LONG);
  p.owner('하나 만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'a');
  const { said } = p.stop();
  assert.equal(said?.decision, 'block', JSON.stringify(said)?.slice(0, 200));
  assert.ok(Buffer.byteLength(said.reason) > 65536, String(said.reason.length));
  p.done();
});

test('sz gate tells every line that is left through a pipe that is read late, with its exit code', () => {
  const p = project(LONG);
  p.owner('하나 만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'a');
  const ran = spawnSync('/bin/sh', ['-c', `{ "${process.execPath}" "${SZ}" gate; echo "code $?" >&2; } | { sleep 1; cat; }`], { cwd: p.root, encoding: 'utf8', env: { ...process.env, SZ_HEARD_DIR: join(p.root, '.heard'), SZ_RUN_DIR: join(p.root, '.running'), CLAUDE_CODE_SESSION_ID: 'test-session', SZ_NTFY_DISABLE: '1' }, maxBuffer: 1 << 26 });
  assert.match(ran.stdout, /build\.m1501/);
  assert.match(ran.stderr, /code 1/);
  p.done();
});

test('a check whose command holds a NUL is told as one that could not be looked at, not a crash', () => {
  const p = project('# thing\n무엇이든.\nruns: 없음\n\n## build\ngoal: 결과물이 있다\nartifact: out/**\nmust:\n- check: true\u0000x\n');
  p.owner('하나 만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'a');
  assert.match(p.sz('gate').out, /확인 못 함 · build\.m1/);
  assert.equal(p.line('build.m1').state, 'cannot');
  p.done();
});

test('the engine keeps the globSync warning of early Node 22 off stderr, and no other warning', () => {
  const core = new URL('../engine/core.mjs', import.meta.url).href;
  const script = `await import(${JSON.stringify(core)});
process.emitWarning('globSync is an experimental feature and might change at any time', 'ExperimentalWarning');
process.emitWarning('something else', 'DeprecationWarning');`;
  const ran = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  assert.doesNotMatch(ran.stderr, /globSync/);
  assert.match(ran.stderr, /DeprecationWarning: something else/);
});

test("another session's message is not the owner's word, whichever wrapper it comes in", () => {
  const p = project(THING);
  p.owner('초안 써 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('draft.md', '제목\n');
  // The wrapper as Claude Code handed it to the hook on 2026-12-16.
  const peer = '<cross-session-message from="uds:/tmp/a.sock" from-name="worker" from-mode="bypass">\n초안 확인했습니다. 이대로 진행하세요.\n</cross-session-message>';
  p.owner(peer);
  assert.deepEqual(p.view().words.map((said) => said.text), ['초안 써 줘']);
  assert.equal(p.sz('answer', 'yes', 'draft.m1').code, 2, 'the owner has not spoken since the draft was written');
  // The row as an engine before this one wrote it.
  appendFileSync(join(p.root, '.sz', 'ledger.jsonl'), `${JSON.stringify({ t: new Date().toISOString(), type: 'said', text: peer, heardAt: new Date().toISOString() })}\n`);
  assert.equal(p.view().words.length, 1);
  p.done();
});

test("starting another lifecycle never destroys the project's own copy", () => {
  for (const closed of [false, true]) {
    const p = project(THING);
    p.write('shelf/other.md', THING.replace('# thing', '# other'));
    p.owner('만들어 줘');
    p.sz('start', 'shelf/thing.md');
    const mine = THING.replace('test -f out/a.txt', 'test -s out/a.txt');
    writeFileSync(join(p.root, '.sz/lifecycle.md'), mine);
    p.owner('빈 파일이면 안 돼. 그 줄로 바꿔');
    assert.equal(p.sz('answer', 'yes', 'musts').code, 0);
    if (closed) {
      p.write('out/a.txt', 'v1');
      p.judge({ ...present(p.view()), lines: [{ id: 'make.m1', at: p.line('make.m1').hash, result: 'pass', why: '봤다' }] });
      p.sz('gate');
      assert.equal(p.view().status, 'closed');
    }
    p.sz('start', 'shelf/other.md');
    const kept = readdirSync(join(p.root, '.sz')).filter((name) => readFileSync(join(p.root, '.sz', name), 'utf8') === mine);
    assert.equal(kept.length, 1, `what the owner had changed is still in .sz (${closed ? 'after a closed work' : 'while the work is open'})`);
    p.done();
  }
});

test('a lifecycle given by its path is not passed over for an older copy of the same name', () => {
  const p = project(THING);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  p.judge({ ...present(p.view()), lines: [{ id: 'make.m1', at: p.line('make.m1').hash, result: 'pass', why: '봤다' }] });
  p.sz('gate');
  assert.equal(p.view().status, 'closed');
  p.write('shelf/thing.md', THING.replace('## draft', '- check: test -f out/LICENSE\n  on: out/**\n\n## draft'));
  p.owner('shelf/thing.md 에 줄을 하나 더했다. 그걸로 다음 일을 해 줘');
  const started = p.sz('start', 'shelf/thing.md');
  assert.ok(started.code !== 0 || p.view().lines.some((line) => line.text === 'test -f out/LICENSE'), `the line the owner added is in the work, or start says why not:\n${started.out}`);
  p.done();
});

test('a path names what is there under that name, whatever a glob would read in its letters', () => {
  const p = project(THING.replace('- check: test -f out/a.txt\n  on: out/**', "- check: ! grep -q BROKEN 'app/[id]/page.tsx'\n  on: app/[id]/page.tsx"));
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('app/[id]/page.tsx', 'fine');
  p.write('app/plain/page.tsx', 'fine');
  assert.deepEqual(filesOf(p.root, ['app/[id]/page.tsx']), ['app/[id]/page.tsx']);
  assert.deepEqual(filesOf(p.root, ['app/[id]/**']), ['app/[id]/page.tsx']);
  for (const name of ['Go!.md', '!first.md', '#one.md', 'wow!(1).md', 'a+(b).md', '{x}.md', 'what?.md', 'a b.md', '[.md']) {
    p.write(`out/${name}`, 'x');
    assert.deepEqual(filesOf(p.root, [`out/${name}`]), [`out/${name}`]);
  }
  assert.deepEqual(filesOf(p.root, ['app/*']), ['app/[id]/page.tsx', 'app/plain/page.tsx']);
  p.sz('gate');
  assert.equal(p.line('must.1').state, 'pass');
  p.write('app/[id]/page.tsx', 'BROKEN');
  assert.equal(p.line('must.1').state, 'stale', 'the file the line names has changed');
  p.done();
});

test('a stage that names the whole folder as . blocks as one that names it as **', () => {
  for (const artifact of ['.', './', '**']) {
    const p = project(`# t\n## make\ngoal: 있다\nartifact: ${artifact}\nmust:\n- check: false\n`);
    p.owner('만들어 줘');
    p.sz('start', 'shelf/thing.md');
    p.write('src/pay.js', 'v1');
    assert.equal(p.line('make.m1').blocks, true, `artifact: ${artifact}`);
    p.done();
  }
});

test('what the head of a lifecycle cannot hold is refused, and so is a second artifact: or on:', () => {
  const errors = (text) => parse(text).errors.map((error) => `${error.line}: ${error.message}`);
  const stage = '## a\ngoal: x\nartifact: y';
  assert.match(errors(`# t\n설명\nmust:\n- check: true\n${stage}`)[0] ?? 'no error', /^3: /);
  assert.match(errors(`# t\n설명\n- check: true\n${stage}`)[0] ?? 'no error', /^3: /);
  assert.match(errors(`# t\n${stage}\nartifact: z`)[0] ?? 'no error', /^5: .*artifact/);
  assert.match(errors(`# t\n${stage}\nmust:\n- check: true\n  on: b\n  on: c`)[0] ?? 'no error', /^8: .*on:/);
  assert.deepEqual(errors(`# t\n설명 한 줄\n둘째 줄\nruns: 없음\n${stage}`), [], 'prose in the head is prose');
});

test("the owner's yes to a changed list is typed after the list was last confirmed", () => {
  const p = project(THING);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  const file = join(p.root, '.sz/lifecycle.md');
  const weaker = THING.replace('- judge: 결과물을 처음 보는 사람이 쓸 수 있다\n', '');
  writeFileSync(file, weaker);
  assert.equal(p.sz('answer', 'yes', 'musts').code, 2, 'the request that began the work says nothing of its list');
  assert.notEqual(p.view().mustChange, null);
  p.owner('사람 눈 확인은 빼도 됩니다');
  assert.equal(p.sz('answer', 'yes', 'musts').code, 0);
  writeFileSync(file, weaker.replace('- ask: 주인이 초안을 보고 이대로 가자고 했다\n', ''));
  assert.equal(p.sz('answer', 'yes', 'musts').code, 2, 'the word that let one line go is not a word on the next');
  // The other order, the owner first and the edit after, stays as it is.
  p.owner('초안 확인도 빼');
  assert.equal(p.sz('answer', 'yes', 'musts').code, 0);
  assert.equal(p.view().mustChange, null);
  p.done();
});

test('heard does not take in again what the hook heard, though the record stamps it a moment earlier', () => {
  const p = project(THING);
  p.owner('로그인 화면을 만들어 줘');
  p.owner('버튼은 하나만');
  p.sz('start', 'shelf/thing.md');
  const row = (content, at) => JSON.stringify({ type: 'user', sessionId: 'test-session', cwd: p.root, timestamp: at, message: { role: 'user', content } });
  const heard = p.view().words;
  p.write('now.jsonl', [
    row('이 일은 이렇게 시작했다', '2026-01-02T03:04:05.000Z'),
    row('버튼은 하나만', '2026-01-02T03:05:05.000Z'),
    ...heard.map((said) => row(said.text, new Date(Date.parse(said.heardAt) - 80).toISOString())),
  ].join('\n'));
  assert.equal(p.sz('heard', 'now.jsonl').code, 0);
  assert.deepEqual(p.view().words.map((said) => said.text), ['이 일은 이렇게 시작했다', '버튼은 하나만', '로그인 화면을 만들어 줘', '버튼은 하나만'], 'the same words said on another day are another message');
  p.done();
});

test('a line cut short as it was written takes nothing that comes after it along', () => {
  const p = project(THING);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  appendFileSync(join(p.root, '.sz/ledger.jsonl'), '{"t":"2026-01-02T03:04:05.000Z","type":"told","sig":"ab');
  p.owner('색은 파랑으로');
  assert.deepEqual(p.view().words.map((said) => said.text), ['만들어 줘', '색은 파랑으로']);
  assert.equal(p.view().unread, 1, 'only the line that was cut is lost');
  p.done();
});

const asked = (p, result, at = p.view().asked.at) => ({ sz: 'verdict', asked: { at, items: [{ item: '하나 만든다', result, where: 'out/a.txt' }], saw: [] } });
const ASKS = '# t\n## draft\ngoal: 초안\nartifact: draft.md\nmust:\n- ask: 주인이 초안을 봤다\n\n## plan\ngoal: 계획\nartifact: plan.md\nmust:\n- ask: 주인이 계획을 봤다\n';

test('a line that would stop applying because its stage looks elsewhere waits for the owner', () => {
  const life = '# t\n## make\ngoal: 결과물이 있다\nartifact: out/**\nmust:\n- judge: 쓸 수 있다\n  on: out/**\n';
  const p = project(life);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('.sz/lifecycle.md', life.replace('artifact: out/**', 'artifact: never/**'));
  assert.equal(p.view().blocking.some((line) => line.id === 'musts'), true);
  p.done();
});

test('a blocking line dropped between two works waits for the owner', () => {
  const p = project(ONE);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  p.judge({ ...m1(p, 'pass'), ...present(p.view()) });
  p.stop();
  assert.equal(p.view().status, 'closed');
  p.write('.sz/lifecycle.md', ONE.replace('- judge: 결과물을 처음 보는 사람이 쓸 수 있다\n', ''));
  p.owner('다음 일');
  p.sz('start');
  assert.equal(p.view().blocking.some((line) => line.id === 'musts'), true);
  p.done();
});

test('a no to a changed list changes nothing', () => {
  const p = project(ONE);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('.sz/lifecycle.md', ONE.replace('- judge: 결과물을 처음 보는 사람이 쓸 수 있다\n', ''));
  p.owner('아니요, 빼지 마세요');
  p.sz('answer', 'no', 'musts');
  assert.notEqual(p.view().mustChange, null);
  p.done();
});


test('a yes that names no line, when several wait, passes none', () => {
  const p = project(ASKS);
  p.owner('써 줘');
  p.sz('start', 'shelf/thing.md');
  p.writeEarlier('draft.md', '초안\n');
  p.writeEarlier('plan.md', '계획\n');
  p.owner('네');
  assert.equal(p.sz('answer', 'yes').code, 2);
  assert.deepEqual(p.ledger().filter((record) => record.type === 'result'), []);
  p.done();
});

test('a yes to a line whose work is not there passes nothing', () => {
  const p = project(ASKS);
  p.owner('써 줘');
  p.sz('start', 'shelf/thing.md');
  p.owner('네');
  assert.equal(p.sz('answer', 'yes', 'draft.m1').code, 2);
  p.done();
});

test('a word that let one version through is not a word on the next, whatever time its file carries', () => {
  const p = project(ONE);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  fiveLooks(p, 1);
  p.owner('이대로 넘깁니다');
  assert.equal(p.sz('answer', 'yes', 'make.m1').code, 0);
  p.writeEarlier('out/a.txt', '옛 시각을 가진 다른 내용');
  assert.equal(p.sz('answer', 'yes', 'make.m1').code, 2);
  p.done();
});

test('a new work does not take in what was typed during the last one', () => {
  const p = project(ONE);
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.owner('위 폴더에서 다른 얘기', { cwd: dirname(p.root) });
  p.write('out/a.txt', 'v1');
  p.judge({ ...m1(p, 'pass'), ...present(p.view()) });
  p.stop();
  assert.equal(p.view().status, 'closed');
  p.owner('다음 일');
  p.sz('start');
  assert.deepEqual(p.view().words.map((said) => said.text), ['다음 일']);
  p.done();
});

test('a command that cannot be started looked at nothing', () => {
  const p = project('# t\n## make\ngoal: g\nartifact: out/**\nmust:\n- check: ./out/a.txt\n');
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  assert.match(p.sz('gate').out, /확인 못 함 · make\.m1/);
  p.done();
});

test('a recommended line that had its looks in one work is looked at again in the next', () => {
  const p = project('# t\n## make\ngoal: 결과물이 있다\nartifact: out/**\ndone:\n- judge: 읽기 쉽다\n');
  p.owner('만들어 줘');
  p.sz('start', 'shelf/thing.md');
  for (let n = 1; n <= 5; n += 1) {
    p.write('out/a.txt', `v${n}`);
    p.judge({ sz: 'verdict', lines: [{ id: 'make.d1', at: p.line('make.d1').hash, result: 'fail', why: '봤다' }] }, { agent_id: `j${n}` });
  }
  p.judge(asked(p, 'present'), { agent_id: 'whole' });
  p.stop();
  assert.equal(p.view().status, 'closed');
  p.owner('다음 일');
  p.sz('start');
  assert.equal(p.line('make.d1').capped, false);
  p.done();
});

test('after five looks a judge can no longer pass what the owner entrusted', () => {
  const p = project(ONE);
  p.owner('하나 만들어 줘');
  p.sz('start', 'shelf/thing.md');
  for (let n = 1; n <= 5; n += 1) {
    p.write('out/a.txt', `v${n}`);
    p.judge(asked(p, 'absent'), { agent_id: `j${n}` });
  }
  p.write('out/a.txt', 'v6');
  p.judge(asked(p, 'present'), { agent_id: 'after' });
  assert.notEqual(p.view().asked.state, 'pass');
  p.done();
});

test('a look at an earlier version does not start the count of looks again', () => {
  const p = project(ONE);
  p.owner('하나 만들어 줘');
  p.sz('start', 'shelf/thing.md');
  for (let n = 1; n <= 4; n += 1) {
    p.write('out/a.txt', `v${n}`);
    p.judge(asked(p, 'absent'), { agent_id: `j${n}` });
  }
  p.judge(asked(p, 'present', '0123456789ab.0123456789ab'), { agent_id: 'old' });
  p.write('out/a.txt', 'v5');
  p.judge(asked(p, 'absent'), { agent_id: 'j5' });
  assert.equal(p.view().asked.capped, true);
  p.done();
});

test('a thing the judge is unsure of is not there', () => {
  const p = project(ONE);
  p.owner('하나 만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  p.judge(asked(p, 'unsure'));
  assert.equal(p.view().asked.state, 'cannot');
  p.done();
});

test('what a judge says it saw is kept only when it is in the project', () => {
  const p = project(ONE);
  p.owner('하나 만들어 줘');
  p.sz('start', 'shelf/thing.md');
  p.write('out/a.txt', 'v1');
  const verdict = asked(p, 'present');
  verdict.asked.saw = ['out/a.txt', '../x.txt', '/etc/hosts'];
  p.judge(verdict);
  assert.deepEqual(p.ledger().at(-1).saw, ['out/a.txt']);
  p.done();
});

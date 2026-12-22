// sz-refs against a library of the test's own (SZ_REFS_DIR, and HOME pointed away too): the owner's library is
// never touched.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SZ_REFS = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'sz-refs');
const OWNERS = join(homedir(), '.studio-zero');

// The smallest PNG, and as many different pictures as a test needs (bytes after its end make each its own).
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const picture = (n) => Buffer.concat([PNG, Buffer.from(`#${n}`)]);
const jpeg = (n) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`jpeg ${n}`)]);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** A library that does not exist yet, a folder for what is handed to it, and the command run against them. */
function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sz-refs-')));
  const lib = join(root, 'library');
  assert.ok(!lib.startsWith(OWNERS), 'a test library is never under ~/.studio-zero');
  const input = join(root, 'input');
  mkdirSync(input);
  const env = { ...process.env, SZ_REFS_DIR: lib, HOME: join(root, 'home') };
  const here = {
    root,
    lib,
    env,
    put(name, body) {
      writeFileSync(join(input, name), body);
      return join(input, name);
    },
    run(args, more = {}) {
      const ran = spawnSync(process.execPath, [SZ_REFS, ...args], { encoding: 'utf8', env: { ...env, ...more } });
      return { code: ran.status, out: ran.stdout, err: ran.stderr, text: `${ran.stdout}${ran.stderr}` };
    },
    add(n, more = {}, bytes = picture(n)) {
      const flags = { '--kind': 'Sign in', '--product': 'Toss', '--what': 'phone number first, terms later', '--link': `https://example.com/screens/${n}`, '--file': here.put(`shot-${n}.png`, bytes), ...more };
      return here.run(['add', ...Object.entries(flags).flatMap(([flag, value]) => (value === null ? [] : [flag, value]))]);
    },
    lines: () => (existsSync(join(lib, 'index.jsonl')) ? readFileSync(join(lib, 'index.jsonl'), 'utf8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line)) : []),
    shots: () => (existsSync(join(lib, 'shots')) ? readdirSync(join(lib, 'shots'), { recursive: true, encoding: 'utf8' }).filter((name) => /\.\w+$/.test(name)) : []),
    done: () => {
      try {
        chmodSync(lib, 0o755);
      } catch {
        // never made
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
  return here;
}

// A line as the earlier version wrote it (values from the owner's library, shortened).
const OLD_LINE = JSON.stringify({
  id: 'toss-433449f2',
  kind: '매일 진행 현황',
  product: 'Toss',
  what: '만보기: 걸음 목표를 산길로 그린 장면',
  platform: 'ios',
  lang: 'ko',
  link: 'https://mobbin.com/screens/16b389bd',
  file: 'shots/매일-진행-현황/toss-만보기-걸음-목표를-산길로-그린-장면-433449f2.webp',
  sha256: '433449f27cca2c941d6ae9f19fbf4376c95cac5c7dfedae5a0973be70fad529f',
  addedAt: '2026-11-17T02:58:13.540Z',
  for: 'diet-battle',
  notes: '토스 만보기, 처음 열었을 때의 화면.\n\n- 눈이 먼저 가는 곳: 화면 위 60%를 차지하는 산 그림.',
});

test('add keeps the picture under its kind and appends one line with every key in the earlier version order', () => {
  const t = setup();
  try {
    const ran = t.add(1, { '--platform': 'ios', '--lang': 'ko', '--for': 'side', '--notes': '  전화번호 한 칸만 먼저 묻고 약관은 나중에.\n키보드 위에 다음 버튼.  ' });
    assert.equal(ran.code, 0, ran.text);
    const [ref] = t.lines();
    assert.deepEqual(Object.keys(ref), ['id', 'kind', 'product', 'what', 'platform', 'lang', 'link', 'file', 'sha256', 'addedAt', 'for', 'notes']);
    const hash = sha(picture(1));
    assert.equal(ref.id, `toss-${hash.slice(0, 8)}`);
    assert.equal(ref.file, `shots/sign-in/toss-phone-number-first-terms-later-${hash.slice(0, 8)}.png`);
    assert.equal(ref.sha256, hash);
    assert.deepEqual(readFileSync(join(t.lib, ref.file)), picture(1), 'the picture is kept by its bytes');
    assert.deepEqual([ref.kind, ref.product, ref.what, ref.platform, ref.lang, ref.link, ref.for], ['Sign in', 'Toss', 'phone number first, terms later', 'ios', 'ko', 'https://example.com/screens/1', 'side']);
    assert.equal(ref.notes, '전화번호 한 칸만 먼저 묻고 약관은 나중에.\n키보드 위에 다음 버튼.', 'notes are trimmed, their lines kept');
    assert.match(ref.addedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.ok(ran.out.includes(ref.id) && ran.out.includes(join(t.lib, ref.file)), 'it says the id and where the picture is');
    // What is not said is kept as null (platform, lang, for) or empty text (notes), never as a guess.
    assert.equal(t.add(2).code, 0);
    const bare = t.lines()[1];
    assert.deepEqual([bare.platform, bare.lang, bare.for, bare.notes], [null, null, null, '']);
    // An entry without the page its picture came from is not kept.
    const sourceless = t.add(3, { '--link': null });
    assert.equal(sourceless.code, 1);
    assert.match(sourceless.text, /--link 값이 없습니다/);
    assert.equal(t.lines().length, 2);
    assert.ok(!existsSync(join(t.lib, 'index.jsonl.lock')), 'the lock is given back');
  } finally {
    t.done();
  }
});

test('a Hangul kind and product keep their letters in the folder and file names, and slugs are cut as the earlier version cut them', () => {
  const t = setup();
  try {
    const ran = t.add(1, { '--kind': '로그인 화면', '--product': '토스', '--what': '휴대폰 번호 먼저, 약관은 나중에', '--file': t.put('a.jpg', jpeg(1)) });
    assert.equal(ran.code, 0, ran.text);
    const ref = t.lines()[0];
    assert.equal(ref.file, `shots/로그인-화면/토스-휴대폰-번호-먼저-약관은-나중에-${sha(jpeg(1)).slice(0, 8)}.jpg`, 'the extension comes from the bytes, not the file name');
    assert.ok(existsSync(join(t.lib, ref.file)));
    // A product cut at 30 letters and a what at 40, as in the owner's library.
    const long = t.add(2, { '--product': "[Chilla's Art] The Convenience Store | 夜勤事件", '--what': '국도 편의점의 밤 외관' });
    assert.equal(long.code, 0, long.text);
    const two = t.lines()[1];
    assert.equal(two.id, `chilla-s-art-the-convenience-s-${sha(picture(2)).slice(0, 8)}`);
    assert.equal(two.file, `shots/sign-in/chilla-s-art-the-convenience-s-국도-편의점의-밤-외관-${sha(picture(2)).slice(0, 8)}.png`);
  } finally {
    t.done();
  }
});

test('add only appends: every byte already in the index stays, and a last line with no newline gets one first', () => {
  const t = setup();
  try {
    mkdirSync(t.lib, { recursive: true });
    const before = `${OLD_LINE}\n${OLD_LINE.replace('toss-433449f2', 'toss-aaaaaaaa').replace(/433449f27cca/g, 'aaaaaaaa7cca')}`;
    writeFileSync(join(t.lib, 'index.jsonl'), before);
    const ran = t.add(1);
    assert.equal(ran.code, 0, ran.text);
    const after = readFileSync(join(t.lib, 'index.jsonl'), 'utf8');
    assert.ok(after.startsWith(`${before}\n`), 'what was there is untouched, then a newline');
    assert.equal(after.split('\n').filter(Boolean).length, 3);
    assert.ok(after.endsWith('\n'));
  } finally {
    t.done();
  }
});

test('the same picture is kept once; the same link with another picture is refused; nothing is written either way', () => {
  const t = setup();
  try {
    assert.equal(t.add(1).code, 0);
    const index = readFileSync(join(t.lib, 'index.jsonl'), 'utf8');
    const again = t.add(9, { '--kind': 'Other', '--link': 'https://example.com/other' }, picture(1));
    assert.equal(again.code, 0, again.text);
    assert.match(again.out, /이미 있습니다: toss-/);
    const sameLink = t.add(2, { '--link': 'https://EXAMPLE.com/screens/1' });
    assert.equal(sameLink.code, 1, sameLink.text);
    assert.match(sameLink.err, /출처 주소/);
    assert.equal(readFileSync(join(t.lib, 'index.jsonl'), 'utf8'), index);
    assert.equal(t.shots().length, 1);
    const asJson = t.run(['add', '--json', '--kind', 'x', '--product', 'y', '--what', 'z', '--link', 'https://example.com/json', '--file', t.put('p.png', picture(1))]);
    assert.equal(JSON.parse(asJson.out).status, 'already');
  } finally {
    t.done();
  }
});

test('a kind keeps the name first given, and a new kind lists the kinds there are', () => {
  const t = setup();
  try {
    assert.equal(t.add(1).code, 0);
    const lower = t.add(2, { '--kind': 'sign  IN' });
    assert.equal(lower.code, 0, lower.text);
    assert.equal(t.lines()[1].kind, 'Sign in');
    assert.match(lower.out, /이미 있는 이름으로 적었습니다: "Sign in"/);
    assert.doesNotMatch(lower.out, /새 종류/);
    const pay = t.add(3, { '--kind': '결제', '--product': 'Kakao Pay' });
    assert.match(pay.out, /새 종류입니다: "결제"/);
    assert.match(pay.out, /Sign in \(2\)/, 'the kinds there are, with their counts');
    // A kind kept only by its page is not new.
    mkdirSync(join(t.lib, 'kinds'), { recursive: true });
    writeFileSync(join(t.lib, 'kinds', '권한-요청.md'), '# 권한 요청\n\n- 먼저 이유를 말한다.\n');
    const page = t.add(4, { '--kind': '권한 요청' });
    assert.doesNotMatch(page.out, /새 종류/);
    assert.match(page.out, /종류 노트: .*권한-요청\.md/);
  } finally {
    t.done();
  }
});

test('bad input is refused with exit 1 and says which, and nothing is written', () => {
  const t = setup();
  try {
    const cases = [
      [['add', '--kind', 'Sign in', '--product', 'Toss'], /--what, --file, --link 값이 없습니다/],
      [['add', '--kind', 'Sign in', '--product', 'Toss', '--what', 'x', '--link', 'https://example.com/bad', '--file', t.put('a.txt', 'not a picture')], /그림이 아닙니다/],
      [['add', '--kind', 'Sign in', '--product', 'Toss', '--what', 'x', '--link', 'https://example.com/bad', '--file', join(t.root, 'nowhere.png')], /읽을 수 없습니다\(ENOENT\)/],
      [['add', '--kind', '!!!', '--product', 'Toss', '--what', 'x', '--link', 'https://example.com/bad', '--file', t.put('b.png', picture(1))], /글자나 숫자가 없습니다/],
      [['add', '--kind', 'k', '--product', 'Toss', '--what', 'x', '--link', 'https://example.com/bad', '--file', t.put('c.png', picture(1)), '--platform', 'tv'], /--platform/],
      [['add', '--kind', 'k', '--product', 'Toss', '--what', 'x', '--file', t.put('d.png', picture(1)), '--link', 'mobbin screen 3'], /주소가 아닙니다/],
      [['add', '--kind', 'k', '--product', 'Toss', '--what', 'x', '--link', 'https://example.com/bad', '--file', t.put('e.png', picture(1)), '--kinds', 'oops'], /옵션을 읽지 못했습니다/],
      [['add', '--kind', 'k', '--product', 'Toss', '--what', 'two', 'words', '--link', 'https://example.com/bad', '--file', t.put('f.png', picture(1))], /따옴표/],
      [['find', '--limit', '0'], /--limit/],
      [['nope'], /모르는 명령입니다/],
    ];
    for (const [args, said] of cases) {
      const ran = t.run(args);
      assert.equal(ran.code, 1, `${args.join(' ')}\n${ran.text}`);
      assert.match(ran.err, said, args.join(' '));
    }
    assert.deepEqual(t.lines(), []);
    assert.deepEqual(t.shots(), []);
    const json = t.run(['find', 'x', '--json']);
    assert.equal(json.code, 1);
    assert.equal(JSON.parse(json.out).error, 'not-found');
    assert.equal(t.run([]).code, 0, 'no command prints how to use it');
  } finally {
    t.done();
  }
});

function library() {
  const t = setup();
  const add = (n, more) => assert.equal(t.add(n, more).code, 0);
  add(1, { '--kind': '로그인 화면', '--product': '토스', '--what': '휴대폰 번호 먼저', '--platform': 'ios', '--for': 'diet-battle', '--notes': 'Terms wait in a sheet that rises later.' });
  add(2, { '--kind': '결제', '--product': 'Kakao Pay', '--what': '금액이 가장 크게', '--platform': 'ios', '--notes': '카드는 가로로 넘기는 작은 카드 줄에서 고른다. 로그인 없이.' });
  add(3, { '--kind': 'Dashboard', '--product': 'Stripe', '--what': 'revenue chart with a date range', '--platform': 'web', '--lang': 'en', '--notes': 'The date range sits above the chart.' });
  add(4, { '--kind': 'PC 게임 속 작업 화면', '--product': 'Papers, Please', '--what': '작업대 위 공문', '--for': 'night-shift' });
  add(5, { '--kind': 'PC 게임 속 작업 화면', '--product': 'Lethal Company', '--what': '손에 든 기기의 수치', '--for': 'night-shift' });
  return t;
}

test('find matches every word, Korean or English, in kind, product, what, notes and for, and says where each picture is', () => {
  const t = library();
  try {
    const one = (args) => {
      const ran = t.run([...args, '--json']);
      assert.equal(ran.code, 0, `${args.join(' ')}\n${ran.text}`);
      return JSON.parse(ran.out).matches.map((m) => m.product);
    };
    assert.deepEqual(one(['find', '로그인']).sort(), ['Kakao Pay', '토스'], 'kind of one, notes of the other');
    assert.deepEqual(one(['find', 'SHEET']), ['토스'], 'English in the notes, any case');
    assert.deepEqual(one(['find', 'diet-battle']), ['토스'], 'the job it was brought in for');
    assert.deepEqual(one(['find', 'revenue', 'range']), ['Stripe'], 'every word');
    assert.equal(t.run(['find', 'revenue', '토스']).code, 1, 'words that never meet in one entry find nothing');
    assert.deepEqual(one(['find', '--platform', 'web']), ['Stripe']);
    assert.deepEqual(one(['find', '--product', 'kakao']), ['Kakao Pay']);
    assert.deepEqual(one(['find', '--kind', 'pc 게임 속 작업 화면']), ['Lethal Company', 'Papers, Please'], 'newest first with no words');
    assert.deepEqual(one(['find', '--kind', '게임']), ['Lethal Company', 'Papers, Please'], 'part of a kind name when none is equal');
    // A word in the kind ranks above the same word only in the notes.
    assert.deepEqual(one(['find', '로그인', '--limit', '1']), ['토스']);
    const json = JSON.parse(t.run(['find', '공문', '--json']).out);
    assert.deepEqual(Object.keys(json.matches[0]), ['id', 'kind', 'product', 'what', 'platform', 'lang', 'path', 'link', 'addedAt', 'for']);
    assert.ok(existsSync(json.matches[0].path), 'the path is absolute and the picture is there');
    const text = t.run(['find', '--limit', '2']);
    assert.match(text.out, /5개 찾음\(전체 5개 중\)\. 최근 것부터 2개:/);
    assert.match(text.out, /나머지 3개도 보려면: --limit 5/);
    assert.ok(text.out.includes(join(t.lib, 'shots')), 'text output gives absolute paths');
    const none = t.run(['find', '없는말']);
    assert.equal(none.code, 1);
    assert.match(none.err, /맞는 항목이 없습니다.*있는 종류: PC 게임 속 작업 화면 \(2\)/);
  } finally {
    t.done();
  }
});

test('kinds lists every kind with its count and page, a page with no entries too, never a .prev.md', () => {
  const t = library();
  try {
    mkdirSync(join(t.lib, 'kinds'), { recursive: true });
    writeFileSync(join(t.lib, 'kinds', '결제.md'), '# 결제\n\n- 금액이 가장 크다.\n');
    writeFileSync(join(t.lib, 'kinds', '결제.prev.md'), '# 결제\n');
    writeFileSync(join(t.lib, 'kinds', '알림-끄기-흐름.md'), '# 알림 끄기 흐름\n');
    const ran = t.run(['kinds', '--json']);
    assert.equal(ran.code, 0, ran.text);
    const kinds = JSON.parse(ran.out).kinds;
    assert.deepEqual(kinds.map((k) => [k.kind, k.count]), [['PC 게임 속 작업 화면', 2], ['로그인 화면', 1], ['결제', 1], ['Dashboard', 1], ['알림 끄기 흐름', 0]]);
    assert.equal(kinds.find((k) => k.kind === '결제').page, join(t.lib, 'kinds', '결제.md'));
    assert.equal(kinds.find((k) => k.kind === 'Dashboard').page, null);
    const text = t.run(['kinds']).out;
    assert.match(text, /종류 5개, 항목 5개/);
    assert.match(text, /Dashboard\s+1\s+노트 없음/);
  } finally {
    t.done();
  }
});

test('show gives one entry in full with the absolute path of its picture, and names the closest ids when none is kept', () => {
  const t = library();
  try {
    const id = t.lines()[0].id;
    const ran = t.run(['show', id]);
    assert.equal(ran.code, 0, ran.text);
    assert.match(ran.out, new RegExp(`file\\s+${join(t.lib, 'shots', '로그인-화면')}`));
    assert.match(ran.out, /sha256\s+[0-9a-f]{64}/);
    assert.match(ran.out, /Terms wait in a sheet/);
    assert.equal(JSON.parse(t.run(['show', id, '--json']).out).pictureExists, true);
    const missing = t.run(['show', `${id.slice(0, 6)}zzzz`]);
    assert.equal(missing.code, 1);
    assert.ok(missing.err.includes(id), missing.err);
  } finally {
    t.done();
  }
});

test('a line that cannot be read is skipped and named by find, and add still appends after it', () => {
  const t = setup();
  try {
    mkdirSync(t.lib, { recursive: true });
    writeFileSync(join(t.lib, 'index.jsonl'), `${OLD_LINE}\n{"id": "half\n`);
    const found = t.run(['find', '만보기']);
    assert.equal(found.code, 0, found.text);
    assert.match(found.out, /2번 줄은 항목으로 읽을 수 없어 건너뛰었습니다/);
    assert.ok(found.out.includes(join(t.lib, 'shots/매일-진행-현황/toss-만보기-걸음-목표를-산길로-그린-장면-433449f2.webp')));
    assert.equal(t.add(1).code, 0);
    assert.ok(readFileSync(join(t.lib, 'index.jsonl'), 'utf8').startsWith(`${OLD_LINE}\n{"id": "half\n{"id":"toss-`));
  } finally {
    t.done();
  }
});

test('adds at the same moment all land, each line whole, under the lock', async () => {
  const t = setup();
  try {
    const n = 8;
    const files = Array.from({ length: n }, (_, i) => t.put(`p${i}.png`, picture(100 + i)));
    const codes = await Promise.all(
      files.map(
        (file, i) =>
          new Promise((done) => {
            const child = spawn(process.execPath, [SZ_REFS, 'add', '--kind', '동시', '--product', `P${i}`, '--what', 'same moment', '--link', `https://example.com/moment/${i}`, '--file', file], { env: t.env });
            child.once('close', done);
          }),
      ),
    );
    assert.deepEqual(codes, Array(n).fill(0));
    assert.equal(t.lines().length, n, 'no line lost');
    assert.equal(new Set(t.lines().map((ref) => ref.id)).size, n);
    assert.ok(!existsSync(join(t.lib, 'index.jsonl.lock')));
    // The same picture brought in by several sessions at once is kept once: the check and the append are one step.
    const same = t.put('same.png', picture(999));
    const twice = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        new Promise((done) => {
          const child = spawn(process.execPath, [SZ_REFS, 'add', '--kind', '동시', '--product', 'Same', '--what', 'one picture', '--link', `https://example.com/same/${i}`, '--file', same], { env: t.env });
          child.once('close', done);
        }),
      ),
    );
    assert.deepEqual(twice, Array(6).fill(0));
    assert.equal(t.lines().filter((ref) => ref.product === 'Same').length, 1);
  } finally {
    t.done();
  }
});

test('a lock held by another writer stops add with exit 3 after the wait; a lock left behind long ago is taken back', () => {
  const t = setup();
  try {
    const lock = join(t.lib, 'index.jsonl.lock');
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, '4242.abc.json'), `${JSON.stringify({ pid: 4242, at: new Date().toISOString() })}\n`);
    const ranHeld = t.run(['add', '--kind', 'k', '--product', 'p', '--what', 'w', '--link', 'https://example.com/held', '--file', t.put('h.png', picture(2))], { SZ_LOCK_TIMEOUT_MS: '300' });
    assert.equal(ranHeld.code, 3, ranHeld.text);
    assert.match(ranHeld.err, /4242/);
    assert.deepEqual(t.lines(), []);
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    const ran = t.add(3);
    assert.equal(ran.code, 0, ran.text);
    assert.equal(t.lines().length, 1);
    assert.ok(!existsSync(lock));
  } finally {
    t.done();
  }
});

test('a library it may not write to (as inside the command sandbox) exits 3 and says to run outside the sandbox', () => {
  const t = setup();
  try {
    mkdirSync(t.lib, { recursive: true });
    writeFileSync(join(t.lib, 'index.jsonl'), `${OLD_LINE}\n`);
    chmodSync(t.lib, 0o555);
    const ran = t.add(1);
    assert.equal(ran.code, 3, ran.text);
    assert.match(ran.err, /EACCES|EPERM/);
    assert.match(ran.err, /샌드박스 밖에서 다시 실행/);
    assert.equal(readFileSync(join(t.lib, 'index.jsonl'), 'utf8'), `${OLD_LINE}\n`);
    // Reading still works.
    assert.equal(t.run(['find', '만보기']).code, 0);
  } finally {
    t.done();
  }
});

test('with no SZ_REFS_DIR the library is ~/.studio-zero/references of the HOME it is given', () => {
  const t = setup();
  try {
    const env = { ...t.env, SZ_REFS_DIR: '' };
    const ran = spawnSync(process.execPath, [SZ_REFS, 'kinds'], { encoding: 'utf8', env });
    assert.equal(ran.status, 1);
    assert.ok(ran.stderr.includes(join(t.root, 'home', '.studio-zero', 'references')), ran.stderr);
  } finally {
    t.done();
  }
});

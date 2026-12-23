// sz-keys, run through its launcher against a fake `security` named by SZ_KEYS_SECURITY: a node script that keeps
// items in a JSON file of the test's own and writes down every argument list it was given. The real Keychain is
// never read or written, and every key here is made up.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'sz-keys');
const KEYS = new URL('../tools/keys.mjs', import.meta.url).href;
// Made up, long and odd enough that finding one anywhere can only mean it was put there.
const SECRET = 'kakao-secret-Zq81x/Vw0+pLm3=';
const OTHER = 'GOCSPX-made-up-Rt5uYh2Kd9';

/** The fake `security`: find-generic-password (with and without -w) and `-i` with one add-generic-password line. */
function fakeSecurity(root) {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  const store = join(root, 'store.json');
  const calls = join(root, 'calls.jsonl');
  const waits = join(root, 'waits');
  const answer = join(root, 'answer');
  writeFileSync(store, '{}');
  writeFileSync(
    join(bin, 'security'),
    `#!${process.execPath}
const fs = require('node:fs');
const STORE = ${JSON.stringify(store)};
const mode = process.env.FAKE_SECURITY || 'ok';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
if (mode === 'denied') { process.stderr.write('security: SecKeychainSearchCopyNext: Operation not permitted\\n'); process.exit(1); }
if (mode === 'window') {
  // Behind a window of macOS: it answers only once the owner has, here once the file is there.
  fs.appendFileSync(${JSON.stringify(waits)}, process.pid + '\\n');
  const until = Date.now() + 60_000;
  while (!fs.existsSync(${JSON.stringify(answer)}) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  fs.appendFileSync(${JSON.stringify(waits)}, process.pid + ' answered\\n');
}
const kept = JSON.parse(fs.readFileSync(STORE, 'utf8'));
const opt = (list, flag) => list[list.indexOf(flag) + 1];
if (args[0] === 'find-generic-password') {
  const item = kept[opt(args, '-s') + ' ' + opt(args, '-a')];
  if (!item) { process.stderr.write('security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\\n'); process.exit(44); }
  if (args.includes('-w')) process.stdout.write(item.value + '\\n');
  else process.stdout.write('keychain: "/fake/login.keychain-db"\\nclass: "genp"\\nattributes:\\n    "acct"<blob>="' + opt(args, '-a') + '"\\n');
  process.exit(0);
}
if (args[0] === '-i') {
  let input = '';
  process.stdin.on('data', (chunk) => (input += chunk));
  process.stdin.on('end', () => {
    fs.appendFileSync(${JSON.stringify(join(root, 'lines'))}, input.replace(/ -X .*/, '') .trim() + '\\n');
    if (mode === 'deny-write') { process.stderr.write('security: SecKeychainItemCreateFromContent (<default>): Write permissions error.\\n'); process.exit(0); }
    if (mode === 'echo') { process.stderr.write('security: could not run: ' + input); process.exit(1); }
    const words = input.trim().split(' ');
    if (words[0] !== 'add-generic-password') process.exit(1);
    const at = opt(words, '-s') + ' ' + opt(words, '-a');
    kept[at] = { value: Buffer.from(opt(words, '-X'), 'hex').toString('ascii'), label: opt(words, '-l'), trusted: words.includes('-T') ? opt(words, '-T') : kept[at]?.trusted, update: words.includes('-U') };
    fs.writeFileSync(STORE, JSON.stringify(kept));
    process.exit(0);
  });
} else process.exit(2);
`,
  );
  chmodSync(join(bin, 'security'), 0o755);
  return {
    path: join(bin, 'security'),
    kept: () => JSON.parse(readFileSync(store, 'utf8')),
    put: (id, value) => {
      const kept = JSON.parse(readFileSync(store, 'utf8'));
      kept[`studio-zero ${id}`] = { value };
      writeFileSync(store, JSON.stringify(kept));
    },
    waits: () => (existsSync(waits) ? readFileSync(waits, 'utf8').trim().split('\n') : []),
    answer: () => writeFileSync(answer, ''),
    calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []),
  };
}

function place() {
  const root = mkdtempSync(join(tmpdir(), 'sz-keys-test-'));
  const security = fakeSecurity(root);
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, SZ_KEYS_SECURITY: security.path };
  const keys = (args, { input, mode } = {}) => {
    const ran = spawnSync(BIN, args, { env: { ...env, ...(mode ? { FAKE_SECURITY: mode } : {}) }, input: input ?? '', encoding: 'utf8', timeout: 30_000 });
    return { code: ran.status, out: ran.stdout, err: ran.stderr, text: `${ran.stdout}${ran.stderr}` };
  };
  return { root, security, env, keys, done: () => rmSync(root, { recursive: true, force: true }) };
}

const stored = (value) => `sz1:${Buffer.from(value, 'utf8').toString('base64')}`;

test('set stores what comes on stdin as the earlier version did (studio-zero, sz1:<base64>), and the value is in no argument and no output', (t) => {
  const p = place();
  t.after(p.done);
  const set = p.keys(['set', 'login/kakao/client-secret'], { input: `${SECRET}\n` });
  assert.equal(set.code, 0, set.text);
  assert.match(set.out, /키체인에 넣었습니다: login\/kakao\/client-secret/);
  const item = p.security.kept()['studio-zero login/kakao/client-secret'];
  assert.deepEqual(item, { value: stored(SECRET), label: 'studio-zero:login/kakao/client-secret', trusted: '/usr/bin/security', update: true }, 'the newline a clipboard adds is not part of the key');
  const every = JSON.stringify(p.security.calls());
  for (const form of [SECRET, stored(SECRET), Buffer.from(stored(SECRET), 'ascii').toString('hex')]) assert.equal(every.includes(form), false, 'no argument list holds the value in any form');
  assert.equal(set.text.includes(SECRET), false);
  // The write is confirmed by reading it back once.
  assert.deepEqual(p.security.calls().map((args) => args[0]), ['find-generic-password', '-i', 'find-generic-password']);
});

// Seen 2026-12-23: with -T on an item that is there, macOS asks the owner for their password in a window.
test('set on a key that is there replaces its value and does not ask for its access list to be changed', (t) => {
  const p = place();
  t.after(p.done);
  assert.equal(p.keys(['set', 'login/kakao/client-secret'], { input: SECRET }).code, 0);
  const again = p.keys(['set', 'login/kakao/client-secret'], { input: OTHER });
  assert.equal(again.code, 0, again.text);
  assert.deepEqual(p.security.kept()['studio-zero login/kakao/client-secret'], { value: stored(OTHER), label: 'studio-zero:login/kakao/client-secret', trusted: '/usr/bin/security', update: true });
  const [first, second] = readFileSync(join(p.root, 'lines'), 'utf8').trim().split('\n');
  assert.match(first, / -T \/usr\/bin\/security$/);
  assert.doesNotMatch(second, / -T /);
});

// Seen 2026-12-23: a `security` ended while its window was open took macOS's key service down with it, and every
// program that keeps a login there was locked out until the owner had typed their password for each one.
test('a security that waits behind a window is never ended, and a hook does not open a second one', async (t) => {
  const p = place();
  t.after(() => {
    p.security.answer();
    p.done();
  });
  p.security.put('notify/ntfy/topic', stored('a-topic'));
  const env = { ...p.env, SZ_RUN_DIR: join(p.root, 'running'), FAKE_SECURITY: 'window' };
  const alive = (pid) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  const read = (limit) => `import(${JSON.stringify(KEYS)}).then((m) => m.readKey(process.env, 'notify/ntfy/topic', ${limit})).then((value) => console.log('value', value), (err) => console.log('code', err.code, err.message))`;
  const ask = () => spawnSync(process.execPath, ['-e', read(700)], { env, encoding: 'utf8', timeout: 20_000 });
  const first = ask();
  assert.equal(first.status, 0, `the reader itself ends while the window is open: ${first.signal ?? ''} ${first.stderr}`);
  assert.match(first.stdout, /^code 3 .*창/);
  assert.equal(p.security.waits().length, 1);
  const pid = Number(p.security.waits()[0]);
  assert.equal(alive(pid), true, 'it is still waiting for the owner');
  const second = ask();
  assert.match(second.stdout, /^code 3 .*창/);
  assert.equal(p.security.waits().length, 1, 'one window at a time');
  p.security.answer();
  for (let i = 0; i < 100 && alive(pid); i += 1) await new Promise((done) => setTimeout(done, 50));
  assert.deepEqual(p.security.waits(), [String(pid), `${pid} answered`], 'it ended by itself, after the answer');
  assert.equal(spawnSync(process.execPath, ['-e', read(15_000)], { env: { ...env, FAKE_SECURITY: 'ok' }, encoding: 'utf8' }).stdout, 'value a-topic\n', 'and the next read is a read again');
});

test('set refuses the storing line itself, nothing on stdin and a name that is not a key name, and stores nothing', (t) => {
  const p = place();
  t.after(p.done);
  // Copying the line that stores a key puts the line on the clipboard in the key's place (2026-11-17).
  const line = p.keys(['set', 'data/data-go-kr/service-key'], { input: `! pbpaste | ${BIN} set data/data-go-kr/service-key\n` });
  assert.equal(line.code, 1, line.text);
  assert.match(line.err, /키가 아니라 키를 넣는 줄입니다[\s\S]*아무것도 넣지 않았습니다[\s\S]*위 화살표/);
  const empty = p.keys(['set', 'data/data-go-kr/service-key'], { input: ' \n' });
  assert.equal(empty.code, 1, empty.text);
  assert.match(empty.err, /들어온 값이 없습니다/);
  const bad = p.keys(['set', 'Not A Name'], { input: SECRET });
  assert.equal(bad.code, 1, bad.text);
  assert.match(bad.err, /키 이름이 아닙니다/);
  const twoWords = p.keys(['set', 'login/kakao/client-secret', SECRET]);
  assert.equal(twoWords.code, 1, 'a value is never taken from an argument');
  assert.equal(twoWords.text.includes(SECRET), false);
  assert.deepEqual(p.security.kept(), {});
  assert.equal(p.security.calls().some((args) => args[0] === '-i'), false, 'the Keychain was never asked to write');
});

test('need names what is missing with the whole-path line the owner runs and the steps in order, exits 1, and never reads a value', (t) => {
  const p = place();
  t.after(p.done);
  p.security.put('login/google/client-id', stored('1234-abc.apps.googleusercontent.com'));
  const half = p.keys(['need', 'login/google/client-id', 'login/google/client-secret']);
  assert.equal(half.code, 1, half.text);
  assert.match(half.out, /없는 키 1개: login\/google\/client-secret/);
  assert.match(half.out, /있는 키: login\/google\/client-id/);
  assert.ok(half.out.includes(`  ! pbpaste | ${BIN} set login/google/client-secret`), half.out);
  assert.equal(half.out.includes('set login/google/client-id'), false, 'a key that is there gets no line');
  // In order: the line into the prompt first, then the key copied, then Enter.
  const [one, two, three] = ['1. 아래에서 그 키의 줄을 복사해', '2. 키를 발급한 화면', '3. 이 세션으로 돌아와 Enter'].map((step) => half.out.indexOf(step));
  assert.ok(one > 0 && one < two && two < three, half.out);
  assert.match(half.out, /Google 로그인: 같은 클라이언트의 Client secret/);
  p.security.put('login/google/client-secret', stored(OTHER));
  const whole = p.keys(['need', 'login/google/client-id', 'login/google/client-secret']);
  assert.equal(whole.code, 0, whole.text);
  assert.match(whole.out, /모두 있습니다/);
  const list = p.keys(['list']);
  assert.equal(list.code, 0, list.text);
  assert.match(list.out, /있음 {2}login\/google\/client-secret/);
  assert.match(list.out, /없음 {2}login\/kakao\/client-id/);
  assert.match(list.out, /없음 {2}model\/openai\/api-key/);
  assert.equal(`${half.text}${whole.text}${list.text}`.includes(OTHER), false);
  assert.equal(p.security.calls().some((args) => args.includes('-w') || args.includes('-g')), false, 'list and need ask whether an item is there, never for its value');
  assert.equal(p.keys(['need', 'Bad/Name']).code, 1);
});

test('run hands the keys to the command by name, hides them in what it prints, and passes its exit code on', (t) => {
  const p = place();
  t.after(p.done);
  p.security.put('login/kakao/client-secret', stored(SECRET));
  p.security.put('login/kakao/client-id', stored('a1b2c3d4e5f6'));
  const script = 'const s = process.env.KAKAO_CLIENT_SECRET; console.log(`length ${s.length}`); console.log(`raw ${s} url ${encodeURIComponent(s)} form ${new URLSearchParams({ k: s })}`); process.stderr.write(`id ${process.env.KAKAO_CLIENT_ID}`); process.exit(s === process.env.EXPECT ? 7 : 1)';
  const ran = spawnSync(BIN, ['run', 'KAKAO_CLIENT_SECRET=login/kakao/client-secret', 'KAKAO_CLIENT_ID=login/kakao/client-id', '--', process.execPath, '-e', script], { env: { ...p.env, EXPECT: SECRET }, encoding: 'utf8', timeout: 30_000 });
  assert.equal(ran.status, 7, `${ran.stdout}${ran.stderr}`);
  assert.equal(ran.stdout, `length ${SECRET.length}\nraw [KAKAO_CLIENT_SECRET: 가림] url [KAKAO_CLIENT_SECRET: 가림] form k=[KAKAO_CLIENT_SECRET: 가림]\n`);
  assert.equal(ran.stderr, 'id [KAKAO_CLIENT_ID: 가림]');
  assert.equal(JSON.stringify(p.security.calls()).includes(SECRET), false);

  // A missing key stops before the command starts, and says which and how it is stored.
  const marker = join(p.root, 'started');
  const missing = p.keys(['run', 'T=model/openai/api-key', 'S=login/kakao/client-secret', '--', process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')`]);
  assert.equal(missing.code, 1, missing.text);
  assert.match(missing.err, /명령을 시작하지 않았습니다[\s\S]*없는 키 1개: model\/openai\/api-key/);
  assert.ok(missing.err.includes(`! pbpaste | ${BIN} set model/openai/api-key`));
  assert.equal(existsSync(marker), false);

  // A value where a key's name belongs is refused before anything runs, and not said back.
  const pasted = p.keys(['run', `TOKEN=${OTHER}`, '--', 'true']);
  assert.equal(pasted.code, 1);
  assert.match(pasted.err, /TOKEN= 뒤가 키 이름이 아닙니다/);
  assert.equal(pasted.text.includes(OTHER), false);
  assert.equal(p.keys(['run', 'T=login/kakao/client-id']).code, 1, 'no -- and no command');
  const absent = p.keys(['run', 'T=login/kakao/client-id', '--', join(p.root, 'no-such-command')]);
  assert.equal(absent.code, 1, absent.text);
  assert.match(absent.err, /시작하지 못했습니다/);
});

test('run ends the command when it is itself ended by the id that was kept', async (t) => {
  const p = place();
  t.after(p.done);
  p.security.put('login/kakao/client-secret', stored(SECRET));
  const pidFile = join(p.root, 'child.pid');
  const ended = join(p.root, 'child.ended');
  const script = `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(ended)}, 'term'); process.exit(0); }); setInterval(() => {}, 1000);`;
  const keys = spawn(BIN, ['run', 'S=login/kakao/client-secret', '--', process.execPath, '-e', script], { env: p.env, stdio: 'ignore' });
  let childPid = null;
  t.after(() => {
    // Only what this test started, by the ids it kept, and only while they have not been seen to end.
    if (keys.exitCode === null && keys.signalCode === null) keys.kill('SIGKILL');
    if (childPid && !existsSync(ended)) {
      try {
        process.kill(childPid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  });
  const until = Date.now() + 10_000;
  while (!existsSync(pidFile) && Date.now() < until) await new Promise((done) => setTimeout(done, 50));
  childPid = Number(readFileSync(pidFile, 'utf8'));
  const code = new Promise((done) => keys.once('close', (status) => done(status)));
  keys.kill('SIGTERM');
  assert.equal(await code, 0, 'the command\'s own exit after the signal is passed on');
  assert.equal(readFileSync(ended, 'utf8'), 'term', 'the command was given the signal');
});

test('a Keychain that refuses (the session\'s command sandbox) exits 3 and says to run it outside the sandbox', (t) => {
  const p = place();
  t.after(p.done);
  for (const args of [['list'], ['need', 'login/kakao/client-id'], ['run', 'S=login/kakao/client-secret', '--', 'true']]) {
    const said = p.keys(args, { mode: 'denied' });
    assert.equal(said.code, 3, `${args[0]}: ${said.text}`);
    assert.match(said.err, /키체인에 닿지 못했습니다[\s\S]*Operation not permitted[\s\S]*명령 샌드박스 밖에서 실행하세요/);
  }
  const write = p.keys(['set', 'login/kakao/client-secret'], { input: SECRET, mode: 'deny-write' });
  assert.equal(write.code, 3, write.text);
  assert.match(write.err, /넣지 못했습니다[\s\S]*Write permissions error[\s\S]*명령 샌드박스 밖/);
  assert.equal(write.text.includes(SECRET), false);
  // A `security` that says back the line it was given, payload and all: no form of the value is quoted.
  const echoed = p.keys(['set', 'login/kakao/client-secret'], { input: SECRET, mode: 'echo' });
  assert.equal(echoed.code, 3, echoed.text);
  assert.match(echoed.err, /could not run: add-generic-password[\s\S]*-X \[값 가림\]/);
  for (const form of [SECRET, stored(SECRET), Buffer.from(stored(SECRET), 'ascii').toString('hex')]) assert.equal(echoed.text.includes(form), false);
});

test('an item that sz did not write is a failure that says so, not a value', (t) => {
  const p = place();
  t.after(p.done);
  p.security.put('login/kakao/client-secret', SECRET);
  const said = p.keys(['run', 'S=login/kakao/client-secret', '--', 'true']);
  assert.equal(said.code, 1, said.text);
  assert.match(said.err, /sz 가 넣은 형식\(sz1:\)이 아닙니다/);
  assert.equal(said.text.includes(SECRET), false);
  assert.equal(p.keys(['nonsense']).code, 1);
  assert.equal(p.keys([]).code, 0);
});

test('a value too long for one line of `security -i` is refused before anything is stored, and none of it is said', (t) => {
  const p = place();
  t.after(p.done);
  assert.equal(p.keys(['set', 'login/google/service-account'], { input: SECRET }).code, 0);
  const long = Array.from({ length: 1700 }, (_, i) => String.fromCharCode(97 + ((i * 7 + (i >> 4)) % 26))).join('');
  const set = p.keys(['set', 'login/google/service-account'], { input: long });
  const said = /unknown command "([0-9a-f]+)/.exec(set.err)?.[1] ?? '';
  assert.equal(said, '', 'no piece of the value comes back');
  assert.equal(set.code, 1, set.text);
  assert.equal(p.security.kept()['studio-zero login/google/service-account'].value, stored(SECRET), 'the key that was there stays');
});

test('run hides a key where a command prints it in base64: a Basic header holds id:secret', (t) => {
  const p = place();
  t.after(p.done);
  p.security.put('login/kakao/client-secret', stored(SECRET));
  for (const id of ['1', '12', '123']) {
    const ran = p.keys(['run', 'S=login/kakao/client-secret', '--', process.execPath, '-e', `console.log('> Authorization: Basic ' + Buffer.from('${id}:' + process.env.S).toString('base64'))`]);
    assert.equal(ran.code, 0, ran.text);
    assert.equal(Buffer.from(/Basic (\S+)/.exec(ran.out)[1], 'base64').toString('latin1').includes(SECRET), false, ran.out);
    assert.match(ran.out, /\[S: 가림\]/);
  }
});

test('run hides a key of several lines also when its lines come one at a time', (t) => {
  const p = place();
  t.after(p.done);
  const lines = ['-----BEGIN PRIVATE KEY-----', 'MIGHAgEAMBMGByqGSM49AgEGmadeUpFirstLine0123456789', 'madeUpSecondLine9876543210abcdefghijklmnopqrstuv', '-----END PRIVATE KEY-----'];
  p.security.put('login/apple/private-key', stored(lines.join('\n')));
  const ran = p.keys(['run', 'KEY=login/apple/private-key', '--', process.execPath, '-e', "(async () => { for (const line of process.env.KEY.split('\\n')) { process.stdout.write(line + '\\n'); await new Promise((d) => setTimeout(d, 60)); } })()"]);
  assert.equal(ran.code, 0, ran.text);
  for (const line of lines.slice(1, 3)) assert.equal(ran.out.includes(line), false, ran.out);
});

test('run ends when it is ended, also when the command has ended and something it started still runs', async (t) => {
  const p = place();
  t.after(p.done);
  p.security.put('login/kakao/client-secret', stored(SECRET));
  const keys = spawn(BIN, ['run', 'S=login/kakao/client-secret', '--', 'sh', '-c', 'sleep 20 & echo $!'], { env: p.env, stdio: ['ignore', 'pipe', 'ignore'] });
  const left = Number(await new Promise((done, fail) => { keys.stdout.once('data', (chunk) => done(String(chunk))); keys.once('exit', () => fail(new Error('it never started'))); }));
  t.after(() => {
    for (const pid of [left, keys.pid]) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  });
  await new Promise((done) => setTimeout(done, 500));
  const ended = new Promise((done) => keys.once('exit', (code) => done(code)));
  keys.kill('SIGTERM');
  assert.equal(await Promise.race([ended, new Promise((done) => setTimeout(done, 3000, 'still running'))]), 143);
});

test('run passes on what is not UTF-8 as it came', (t) => {
  const p = place();
  t.after(p.done);
  p.security.put('login/kakao/client-secret', stored(SECRET));
  const bytes = Buffer.from('89504e470d0a1a0afffeb0a1b3aa0a', 'hex');
  const ran = spawnSync(BIN, ['run', 'S=login/kakao/client-secret', '--', process.execPath, '-e', `process.stdout.write(Buffer.from('${bytes.toString('hex')}', 'hex'))`], { env: p.env, input: '' });
  assert.deepEqual(ran.stdout, bytes);
});

// sz-login, run through its launcher with stand-ins for everything outside this test: node:http servers for
// products' backends, a fake `docker` first on PATH for their databases, a logins folder and a relay port of the
// test's own (SZ_LOGINS_DIR, SZ_LOGIN_RELAY_PORT from the system). Neither Kakao nor Google is contacted,
// ~/.studio-zero is never written, and the relay's real port is never bound.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'sz-login');
const FLOW_A = '0b9f6a52-3c1e-4d1a-9f0e-6f2d1c3b4a59';
const FLOW_B = '7d1e2f30-4a5b-4c6d-8e7f-90a1b2c3d4e5';
const UNKNOWN = '11111111-2222-4333-8444-555555555555';
/** The form older auth services give `state`: a signed token that holds the sign-in's id. */
const tokenFor = (flow) => `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ provider: 'kakao', flow_state_id: flow, referrer: 'http://evil.example' })).toString('base64url')}.sig`;
// Made up: a caller's keys, which the relay's environment must not keep.
const CALLER_KEYS = { KAKAO_CLIENT_SECRET: 'kakao-secret-Zq81xVw0pLm3', SZ_LOGIN_GOOGLE_SECRET: 'GOCSPX-made-up-Rt5uYh2Kd9', GOOGLE_CLIENT_ID: '1234-abc.apps.googleusercontent.com' };

const freePort = () =>
  new Promise((done) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });

/** A product's backend: answers whatever it is asked, and keeps what reached it. */
async function backend(name) {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'text/plain' }).end(`backend ${name}`);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  let open = true;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    seen,
    close: () =>
      new Promise((done) => {
        if (!open) return done();
        open = false;
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

/**
 * The container engine as far as the relay speaks to it: `docker ps --filter name=<regex>` lists the containers
 * whose names fit, and `docker exec … psql` answers whether that database holds a sign-in. Which container holds
 * which sign-in is read from a file the test changes. Every call is written down with the names in its environment.
 */
function fakeDocker(root) {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  const flows = join(root, 'flows.json');
  const calls = join(root, 'docker-calls.jsonl');
  writeFileSync(flows, '{}');
  writeFileSync(
    join(bin, 'docker'),
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, env: Object.keys(process.env) }) + '\\n');
const flows = JSON.parse(fs.readFileSync(${JSON.stringify(flows)}, 'utf8'));
if (args[0] === 'ps') {
  const fits = new RegExp(args[args.indexOf('--filter') + 1].replace(/^name=/, ''));
  for (const name of Object.keys(flows)) if (fits.test(name)) process.stdout.write(name + '\\n');
  process.exit(0);
}
if (args[0] === 'exec') {
  let sql = '';
  process.stdin.on('data', (chunk) => (sql += chunk));
  process.stdin.on('end', () => {
    const id = (/'([0-9a-f-]{36})'/.exec(sql) || [])[1];
    process.stdout.write(((flows[args[2]] || []).includes(id) ? '1' : '0') + '\\n');
  });
} else process.exit(0);
`,
  );
  chmodSync(join(bin, 'docker'), 0o755);
  return {
    bin,
    set: (map) => writeFileSync(flows, JSON.stringify(map)),
    calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []),
  };
}

/** A machine of the test's own: a logins folder, a free port for the relay, and the fake engine first on PATH. */
async function machine(t, extraEnv = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sz-login-test-')));
  const docker = fakeDocker(root);
  const logins = join(root, 'logins');
  const port = await freePort();
  const env = { HOME: root, TMPDIR: root, PATH: `${docker.bin}:${dirname(process.execPath)}:/usr/bin:/bin`, SZ_LOGINS_DIR: logins, SZ_LOGIN_RELAY_PORT: String(port), DOCKER_HOST: `unix://${join(root, 'no-engine.sock')}`, ...extraEnv };
  const login = (...args) => {
    const ran = spawnSync(BIN, args, { env, encoding: 'utf8', timeout: 30_000, cwd: root });
    return { code: ran.status, out: ran.stdout, err: ran.stderr, text: `${ran.stdout}${ran.stderr}` };
  };
  // For a call that talks to a server this test serves: spawnSync would hold up this process and its servers.
  const loginLater = (...args) =>
    new Promise((done) => {
      const child = spawn(BIN, args, { env, cwd: root });
      let [out, err] = ['', ''];
      child.stdout.on('data', (chunk) => (out += chunk));
      child.stderr.on('data', (chunk) => (err += chunk));
      child.once('close', (code) => done({ code, out, err, text: `${out}${err}` }));
    });
  const relayPid = () => {
    try {
      return JSON.parse(readFileSync(join(logins, 'relay.json'), 'utf8')).pid;
    } catch {
      return null;
    }
  };
  t.after(async () => {
    // The relay this test started: ended by the tool (which checks it is ours), else by the pid it wrote.
    const pid = relayPid();
    await loginLater('relay', 'stop');
    if (pid !== null && alive(pid) && relayPid() === pid) process.kill(pid, 'SIGKILL');
    rmSync(root, { recursive: true, force: true });
  });
  return { root, logins, port, env, docker, login, loginLater, relayPid };
}

/**
 * Whether a process is still running. One that has ended but has not been collected by its parent still takes a
 * signal: on Linux, where the first process of a container collects nothing, an ended relay stayed "alive" to
 * `kill(pid, 0)` for good (2026-12-04, node 24 in a container started with `sleep`). /proc says which it is.
 */
const alive = (pid) => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    // "<pid> (<name>) <state> …": Z has ended and waits to be collected.
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.charAt(stat.lastIndexOf(')') + 2) !== 'Z';
  } catch {
    // No /proc (macOS): the signal's answer stands.
    return true;
  }
};
const waitFor = async (ok, ms = 5000) => {
  const until = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > until) throw new Error('waited in vain');
    await new Promise((done) => setTimeout(done, 50));
  }
};

/** A product folder, with a Supabase stack named `id` when one is given. */
function product(root, name, id) {
  const folder = join(root, name);
  mkdirSync(join(folder, 'supabase'), { recursive: true });
  if (id) writeFileSync(join(folder, 'supabase', 'config.toml'), `project_id = "${id}"\n\n[auth]\nenabled = true\n`);
  else rmSync(join(folder, 'supabase'), { recursive: true });
  return folder;
}

const comeBack = async (port, state) => {
  const res = await fetch(`http://127.0.0.1:${port}/oauth/callback?code=abc&state=${encodeURIComponent(state)}`, { redirect: 'manual' });
  return { status: res.status, location: res.headers.get('location'), body: await res.text() };
};
const backendsFile = (logins) => readFileSync(join(logins, 'backends.json'), 'utf8');

test('the address a product gives the provider is the one registered with Kakao and Google, and asking for it touches nothing', () => {
  const root = mkdtempSync(join(tmpdir(), 'sz-login-address-'));
  try {
    const env = { HOME: root, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, SZ_LOGINS_DIR: join(root, 'logins') };
    const plain = spawnSync(BIN, ['address'], { env, encoding: 'utf8' });
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(plain.stdout, 'http://localhost:49210/oauth/callback\n');
    const moved = spawnSync(BIN, ['address'], { env: { ...env, SZ_LOGIN_RELAY_PORT: '50123' }, encoding: 'utf8' });
    assert.equal(moved.stdout, 'http://localhost:50123/oauth/callback\n');
    assert.equal(existsSync(join(root, 'logins')), false);
    assert.equal(spawnSync(BIN, ['address'], { env: { ...env, SZ_LOGIN_RELAY_PORT: 'x' }, encoding: 'utf8' }).status, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('register keeps the earlier version\'s backends.json as it was written, starts the relay, and keeps eight registered at once', async (t) => {
  const m = await machine(t);
  // A registry the earlier version wrote (its shape, with made-up folders) is read as it is. Its ports are below those a system hands out: one of the eight on the same port would take the entry's place.
  mkdirSync(m.logins, { recursive: true });
  const old = { backends: [{ project: '/private/tmp/old-a/preview', api: 'http://127.0.0.1:24321', added: '2026-11-27T07:01:52.257Z' }, { project: '/Volumes/X/sz-copy', api: 'http://127.0.0.1:24095', added: '2026-11-27T07:06:30.784Z' }] };
  writeFileSync(join(m.logins, 'backends.json'), `${JSON.stringify(old, null, 2)}\n`);

  const own = await backend('own');
  t.after(own.close);
  const folder = product(m.root, 'own-server');
  const first = await m.loginLater('register', '--api', `${own.url}/`, '--dir', folder);
  assert.equal(first.code, 0, first.text);
  assert.match(first.out, new RegExp(`등록했습니다: ${folder} → ${own.url}\\n`));
  assert.match(first.out, new RegExp(`redirect_uri\\): http://localhost:${m.port}/oauth/callback`));
  assert.match(first.out, /중계를 켰습니다/);
  assert.match(first.out, new RegExp(`state 를 sz-${own.port}-`));
  const written = JSON.parse(backendsFile(m.logins));
  assert.equal(backendsFile(m.logins), `${JSON.stringify(written, null, 2)}\n`, 'two-space JSON and a final newline, as the earlier version wrote it');
  assert.deepEqual(written.backends.slice(0, 2), old.backends, 'what was there is kept as it was');
  assert.deepEqual(Object.keys(written.backends[2]), ['project', 'api', 'added']);
  assert.deepEqual([written.backends[2].project, written.backends[2].api], [folder, own.url]);
  assert.match(written.backends[2].added, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

  // Eight at once (the relay already up): all kept, under the folder lock.
  const eight = await Promise.all(Array.from({ length: 8 }, (_, i) => backend(`p${i}`)));
  t.after(() => Promise.all(eight.map((b) => b.close())));
  const codes = await Promise.all(eight.map((b, i) => m.loginLater('register', '--api', b.url, '--dir', join(m.root, `p${i}`))));
  assert.deepEqual(codes.map((c) => c.code), [0, 0, 0, 0, 0, 0, 0, 0], codes.map((c) => c.text).join('\n'));
  assert.ok(codes.every((c) => /중계는 이미 켜져 있습니다/.test(c.out)));
  const all = JSON.parse(backendsFile(m.logins)).backends;
  assert.equal(all.length, 11);
  for (let i = 0; i < 8; i++) assert.ok(all.some((b) => b.project === join(m.root, `p${i}`) && b.api === eight[i].url));

  // Registered again, a product keeps one entry at its address now; an address another folder held is that folder's no longer.
  const moved = await m.loginLater('register', '--api', eight[1].url, '--dir', join(m.root, 'p0'));
  assert.equal(moved.code, 0, moved.text);
  const now = JSON.parse(backendsFile(m.logins)).backends;
  assert.deepEqual(now.filter((b) => b.project === join(m.root, 'p0')).map((b) => b.api), [eight[1].url]);
  assert.equal(now.some((b) => b.project === join(m.root, 'p1')), false);
  // Only an address on this machine; and an address where nothing answers is said.
  const away = m.login('register', '--api', 'https://abcd.supabase.co', '--dir', folder);
  assert.equal(away.code, 1);
  assert.match(away.err, /이 Mac 의 주소가 아닙니다/);
  const silent = await m.loginLater('register', '--api', `http://127.0.0.1:${await freePort()}`, '--dir', join(m.root, 'later'));
  assert.equal(silent.code, 1, silent.text);
  assert.match(silent.out, /답하는 것이 없습니다/);
  assert.equal(m.login('register', '--dir', folder).code, 1, '--api is required');
});

test('the relay passes a returning person to the backend that started the sign-in, and to no other; says plainly when none did; forgets one that stopped', async (t) => {
  const m = await machine(t, CALLER_KEYS);
  const a = await backend('A');
  const b = await backend('B');
  const own = await backend('own');
  t.after(() => Promise.all([a.close(), b.close(), own.close()]));
  const alpha = product(m.root, 'alpha', 'alpha');
  const beta = product(m.root, 'beta', 'beta');
  const mine = product(m.root, 'mine');
  // alpha runs in the command line's stack mode (what the earlier version ran), beta in its classic mode.
  m.docker.set({ 'supabase-alpha-database-0123456789ab': [FLOW_A], supabase_db_beta: [FLOW_B] });
  for (const [api, dir] of [[a.url, alpha], [b.url, beta], [own.url, mine]]) {
    const done = await m.loginLater('register', '--api', api, '--dir', dir);
    assert.equal(done.code, 0, done.text);
  }

  // A local Supabase stack: by its database, to its auth service's callback.
  const toA = await comeBack(m.port, FLOW_A);
  assert.deepEqual([toA.status, toA.location], [302, `${a.url}/auth/v1/callback?code=abc&state=${FLOW_A}`]);
  const toB = await comeBack(m.port, tokenFor(FLOW_B));
  assert.deepEqual([toB.status, toB.location], [302, `${b.url}/auth/v1/callback?code=abc&state=${encodeURIComponent(tokenFor(FLOW_B))}`]);
  // A product's own server: by the port its state names, to its own /oauth/callback.
  const state = `sz-${own.port}-${randomBytes(18).toString('base64url')}`;
  const asked = m.docker.calls().length;
  const toOwn = await comeBack(m.port, state);
  assert.deepEqual([toOwn.status, toOwn.location], [302, `${own.url}/oauth/callback?code=abc&state=${state}`]);
  assert.equal(m.docker.calls().length, asked, 'a product\'s own server is found without asking any database');
  await fetch(toOwn.location);
  await fetch(toA.location);
  assert.deepEqual([a.seen, b.seen, own.seen], [[`/auth/v1/callback?code=abc&state=${FLOW_A}`], [], [`/oauth/callback?code=abc&state=${state}`]], 'only the backend that sent them out sees them come back');

  // A sign-in no backend here started: a plain page, no redirect, nothing of what is on this machine.
  for (const stranger of [UNKNOWN, `sz-${await freePort()}-${randomBytes(18).toString('base64url')}`, '']) {
    const nobody = await comeBack(m.port, stranger);
    assert.deepEqual([nobody.status, nobody.location], [404, null]);
    assert.match(nobody.body, /sign in again/);
    for (const told of [a.url, b.url, own.url, alpha, beta, mine, 'supabase', 'docker']) assert.equal(nobody.body.includes(told), false, `the page says nothing of ${told}`);
  }
  // What is not a sign-in's id is never put to a database.
  const execs = () => m.docker.calls().filter((c) => c.args[0] === 'exec').length;
  const before = execs();
  assert.equal((await comeBack(m.port, "x' or 1=1 --")).status, 404);
  assert.equal(execs(), before);
  // The relay holds none of the keys its caller had.
  for (const call of m.docker.calls()) for (const name of Object.keys(CALLER_KEYS)) assert.equal(call.env.includes(name), false, `${name} reached the relay`);

  // It says what it is, on a path of its own.
  const identity = await (await fetch(`http://127.0.0.1:${m.port}/sz-login-relay`)).json();
  assert.deepEqual([identity.what, identity.version, identity.pid, identity.callback], ['sz-login relay', 2, m.relayPid(), `http://localhost:${m.port}/oauth/callback`]);

  // B stops: the next person still reaches A, and B is no longer registered.
  await b.close();
  const again = await comeBack(m.port, FLOW_A);
  assert.equal(again.location, `${a.url}/auth/v1/callback?code=abc&state=${FLOW_A}`);
  assert.deepEqual(JSON.parse(backendsFile(m.logins)).backends.map((e) => e.project).sort(), [alpha, mine].sort());
  const status = await m.loginLater('relay', 'status');
  assert.equal(status.code, 0, status.text);
  assert.match(status.out, new RegExp(`중계가 켜져 있습니다: http://localhost:${m.port}/oauth/callback`));
  assert.ok(status.out.includes(`  ${alpha}  ${a.url}  `), status.out);
  // The log says to which product a person went, never what they carried.
  const log = readFileSync(join(m.logins, 'relay.log'), 'utf8');
  assert.match(log, /^\d{4}-\d\d-\d\dT[\d:.]+Z up at http:\/\/localhost:\d+\/oauth\/callback \(pid \d+\)$/m);
  assert.match(log, new RegExp(`Z a person was passed on to ${mine}$`, 'm'));
  assert.equal(log.includes('code=abc') || log.includes(FLOW_A) || log.includes(state), false);
});

test('start twice starts one relay; an older relay of ours is replaced; a port held by something else is said and left alone; stop ends only a relay', async (t) => {
  const m = await machine(t);
  const started = [];
  t.after(() => {
    // Only what this test started, by the ids it kept, and only while they have not been seen to end.
    for (const child of started) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  const first = m.login('relay', 'start');
  assert.equal(first.code, 0, first.text);
  assert.match(first.out, /켰습니다/);
  const pid = m.relayPid();
  assert.ok(pid !== null && alive(pid));
  const pidFile = JSON.parse(readFileSync(join(m.logins, 'relay.json'), 'utf8'));
  assert.deepEqual(Object.keys(pidFile), ['pid', 'port', 'version', 'started'], 'relay.json as the earlier version wrote it');
  assert.deepEqual([pidFile.port, pidFile.version], [m.port, 2]);
  const second = m.login('relay', 'start');
  assert.equal(second.code, 0, second.text);
  assert.match(second.out, /이미 켜져 있습니다/);
  assert.equal(m.relayPid(), pid, 'the second start started nothing');

  const down = m.login('relay', 'stop');
  assert.equal(down.code, 0, down.text);
  await waitFor(() => !alive(pid));
  assert.equal(existsSync(join(m.logins, 'relay.json')), false);
  const status = m.login('relay', 'status');
  assert.equal(status.code, 1, 'down is said with exit 1');
  assert.match(status.out, /중계가 꺼져 있습니다/);

  // The earlier version's relay (version 1, its own name) on the port: ours, older, so it is ended and replaced.
  const oldRelay = spawn(process.execPath, ['-e', `const s = require('node:http').createServer((q, r) => r.end(JSON.stringify({ what: 'sz-eyes login relay', version: 1, pid: process.pid }))); s.listen(${m.port}, '127.0.0.1'); process.on('SIGTERM', () => process.exit(0));`], { stdio: 'ignore' });
  started.push(oldRelay);
  for (const until = Date.now() + 5000; Date.now() < until; await new Promise((done) => setTimeout(done, 50))) {
    if (await fetch(`http://127.0.0.1:${m.port}/sz-login-relay`).then(() => true, () => false)) break;
  }
  const replaced = await m.loginLater('relay', 'start');
  assert.equal(replaced.code, 0, replaced.text);
  await waitFor(() => oldRelay.exitCode !== null || oldRelay.signalCode !== null);
  const identity = await (await fetch(`http://127.0.0.1:${m.port}/sz-login-relay`)).json();
  assert.deepEqual([identity.what, identity.version], ['sz-login relay', 2]);
  assert.equal(m.login('relay', 'stop').code, 0);
  await waitFor(() => !alive(identity.pid));

  // A pid file naming a process that is not the relay: stop leaves that process running.
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  started.push(sleeper);
  await new Promise((done) => sleeper.once('spawn', done));
  writeFileSync(join(m.logins, 'relay.json'), JSON.stringify({ pid: sleeper.pid, port: m.port, version: 2 }));
  const careful = m.login('relay', 'stop');
  assert.equal(careful.code, 0, careful.text);
  assert.match(careful.out, /중계가 아니어서 그대로 두고/);
  assert.ok(alive(sleeper.pid), 'a process that is not the relay is not ended');

  // Something else holds the port: start says what, exits 1, and starts nothing.
  const squatter = createServer((_req, res) => res.writeHead(200, { server: 'other-app/2.0' }).end('hello'));
  await new Promise((done) => squatter.listen(m.port, '127.0.0.1', done));
  t.after(() => new Promise((done) => squatter.close(done)));
  const held = await m.loginLater('relay', 'start');
  assert.equal(held.code, 1, held.text);
  assert.match(held.err, new RegExp(`포트 ${m.port} 를 HTTP 200 로 답하는 서버\\(server: other-app/2\\.0\\)`));
  assert.match(held.err, /끄지 말고 주인에게 알리세요/);
  assert.equal(m.relayPid(), null);
  const notOurs = await m.loginLater('relay', 'stop');
  assert.equal(notOurs.code, 0);
  assert.match(notOurs.out, /중계가 아니어서, 아무것도 끄지 않았습니다/);
});

test('where the logins folder cannot be written (the session\'s command sandbox), register and start exit 3 and say to run outside it', async (t) => {
  const m = await machine(t);
  const shut = join(m.root, 'shut');
  mkdirSync(shut);
  chmodSync(shut, 0o500);
  try {
    const env = { ...m.env, SZ_LOGINS_DIR: join(shut, 'logins') };
    for (const args of [['register', '--api', 'http://127.0.0.1:9', '--dir', m.root], ['relay', 'start']]) {
      const ran = spawnSync(BIN, args, { env, encoding: 'utf8', timeout: 30_000 });
      assert.equal(ran.status, 3, `${args.join(' ')}: ${ran.stdout}${ran.stderr}`);
      assert.match(ran.stderr, /EACCES[\s\S]*명령 샌드박스 밖에서 실행하세요/);
    }
    assert.equal(existsSync(join(shut, 'logins')), false);
  } finally {
    chmodSync(shut, 0o700);
  }
});

test('a product listening on localhost alone (::1, as Vite does by default) is reached, and a person is passed on to it', async (t) => {
  const m = await machine(t);
  const own = createServer((req, res) => res.end('own'));
  await new Promise((done) => own.listen(0, '::1', done));
  t.after(() => own.close());
  const { port } = own.address();
  const registered = await m.loginLater('register', '--api', `http://localhost:${port}`, '--dir', product(m.root, 'mine'));
  assert.equal(registered.code, 0, registered.text);
  const state = `sz-${port}-${randomBytes(18).toString('base64url')}`;
  const back = await comeBack(m.port, state);
  assert.deepEqual([back.status, back.location], [302, `http://localhost:${port}/oauth/callback?code=abc&state=${state}`]);
});

test('one port is one product, whichever name each gave this machine; a port that cannot be is refused and not kept', async (t) => {
  const m = await machine(t);
  const own = await backend('own');
  t.after(own.close);
  const second = product(m.root, 'second');
  assert.equal((await m.loginLater('register', '--api', own.url, '--dir', product(m.root, 'first'))).code, 0);
  assert.equal((await m.loginLater('register', '--api', `http://localhost:${own.port}`, '--dir', second)).code, 0);
  assert.deepEqual(JSON.parse(backendsFile(m.logins)).backends.map((e) => e.project), [second]);
  const back = await comeBack(m.port, `sz-${own.port}-${randomBytes(18).toString('base64url')}`);
  assert.equal(new URL(back.location).hostname, 'localhost', 'the host the person signed in on, where the cookie is');
  const typo = await m.loginLater('register', '--api', 'http://localhost:80000', '--dir', product(m.root, 'typo'));
  assert.equal(typo.code, 1, typo.text);
  assert.equal(backendsFile(m.logins).includes('80000'), false);
});

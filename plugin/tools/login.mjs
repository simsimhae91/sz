// sz-login: signing in with Kakao and Google on a product built on this Mac.
//
// A provider sends a person back only to an address registered with it letter for letter, and every product listens
// on a port of its own. So one address is registered, the relay's (http://localhost:49210/oauth/callback), and the
// relay passes each returning person on to the registered backend that sent them out:
//   - a local Supabase stack: found by asking each stack's database whether it holds the sign-in that `state` names
//     (auth.flow_state, through the container engine), and passed to <api>/auth/v1/callback;
//   - a product's own server: its `state` starts with sz-<its port>-, and it is passed to <api>/oauth/callback.
// The target is always a registered backend on this machine. The relay holds no key, and what a person carries back
// is never written down.
//
//   relay start|stop|status                      the relay (start and stop outside the session's command sandbox)
//   register --api <address> [--dir <folder>]    a product's backend, so that the relay may pass people to it
//   address                                      the one address a product gives the provider as redirect_uri
//
// Files in $SZ_LOGINS_DIR or ~/.studio-zero/logins, as the earlier version wrote them: backends.json (changed under the
// folder lock backends.json.lock), relay.json (the relay's pid) and relay.log. $SZ_LOGIN_RELAY_PORT moves the relay
// (for tests: the providers know only 49210).
//
// Exit 0 done · 1 refused or failed (the message says which; status: the relay is down) · 3 could not act here (the
// session's command sandbox: run it outside) · 2 a fault of this tool itself.

import { spawn, spawnSync } from 'node:child_process';
import { accessSync, appendFileSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

class LoginError extends Error {
  /** code: 1 refused or failed; 3 could not act here (the session's command sandbox). */
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

const OAUTH_CALLBACK_PATH = '/oauth/callback';
/** 49200 is the old daemon's; 49210 is the address registered with Kakao and Google for this harness. */
const DEFAULT_RELAY_PORT = 49210;
/** Where the relay says what it is, so that a second start and a stop can tell it from anything else on the port. */
const IDENTITY_PATH = '/sz-login-relay';
const RELAY_WHAT = 'sz-login relay';
/** The earlier version's relay says this on the same path: it is ours too, an older version. */
const OLD_WHAT = 'sz-eyes login relay';
/** 1 was the earlier version's (Supabase stacks only); 2 also passes people to a product's own server. */
const RELAY_VERSION = 2;
const PID_FILE = 'relay.json';
const LOG_FILE = 'relay.log';
const BACKENDS_FILE = 'backends.json';
const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The `state` a product's own server makes: sz-<the port its backend is registered at>-<at least 16 random characters>. */
const OWN_STATE = /^sz-(\d{1,5})-[A-Za-z0-9_-]{16,512}$/;
const SELF = fileURLToPath(import.meta.url);

/** What a person who comes back with a sign-in no backend here started is shown: nothing of what is on this machine. */
const NOT_STARTED_HERE = 'This sign-in was not started by a product on this machine, or it has run out. Go back to the product and sign in again.\n이 로그인은 이 Mac의 제품이 시작한 것이 아니거나 시간이 지났습니다. 제품으로 돌아가 다시 로그인하세요.\n';

const USAGE = `사용법
  sz-login address
      제품이 제공자(카카오·Google)에 redirect_uri 로 주는 단 하나의 주소. 제공자에 등록된 주소는 이것뿐입니다
  sz-login register --api <백엔드 주소> [--dir <제품 폴더>]
      중계가 사람을 넘겨 줄 제품의 백엔드를 등록하고, 중계가 꺼져 있으면 켭니다.
      주소는 이 Mac 의 것만 받습니다(http://127.0.0.1:<포트> 또는 http://localhost:<포트>). 폴더는 기본이 지금 폴더
  sz-login relay start|stop|status
      중계. start 는 이미 켜져 있으면 아무것도 켜지 않고, stop 은 중계만 끕니다. status 는 켜져 있는지와 등록된 백엔드
  돌아온 사람을 넘기는 곳:
      Supabase 스택: 스택의 데이터베이스에 그 로그인이 있으면 <api>/auth/v1/callback
      제품 자기 서버: state 가 sz-<등록한 포트>-<임의 문자 16자 이상> 이면 <api>/oauth/callback
  register 와 relay start·stop 은 ~/.studio-zero 에 쓰고 컨테이너 엔진에 닿으므로 명령 샌드박스 밖에서 실행합니다.
  종료 코드: 0 성공, 1 거절 또는 실패(status 는 꺼져 있음), 3 여기서 할 수 없음(명령 샌드박스 밖에서 다시 실행), 2 이 도구의 오류`;

const firstLine = (text) => `${text ?? ''}`.trim().split('\n')[0]?.slice(0, 300) ?? '';
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};
const SANDBOXED = ['EPERM', 'EACCES', 'EROFS'];

/** This tool by its whole path, quoted when it holds a space: `sz-login` is on PATH only in a session with the plugin. */
function ownCommand() {
  const bin = fileURLToPath(new URL('../bin/sz-login', import.meta.url));
  return /^[A-Za-z0-9_\/.-]+$/.test(bin) ? bin : `'${bin.replace(/'/g, `'\\''`)}'`;
}

function relayPort(env) {
  const given = env.SZ_LOGIN_RELAY_PORT?.trim();
  const port = given ? Number(given) : DEFAULT_RELAY_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new LoginError(`거절: SZ_LOGIN_RELAY_PORT=${given} 는 포트가 아닙니다.`);
  return port;
}
/** `localhost`, as the old daemon spelled it: a provider compares the address letter for letter. */
const relayCallback = (port) => `http://localhost:${port}${OAUTH_CALLBACK_PATH}`;
const loginsDir = (env) => (env.SZ_LOGINS_DIR ? resolve(env.SZ_LOGINS_DIR) : join(env.HOME || homedir(), '.studio-zero', 'logins'));

/** A write under the logins folder that the session's command sandbox refused is said as such. */
function writing(what, act) {
  try {
    return act();
  } catch (err) {
    if (SANDBOXED.includes(err.code)) throw new LoginError(`${what}에 쓰지 못했습니다(${err.code}). 세션의 명령 샌드박스가 ~/.studio-zero 쓰기를 막습니다. 같은 명령을 명령 샌드박스 밖에서 실행하세요.`, 3);
    throw err;
  }
}

// ---- the lock (a folder beside the file, a token inside, stale ones moved aside) ----

const held = new Map();
let releaseAtExit = false;
const unique = () => `${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
const setting = (env, name, fallback) => {
  const value = Number(env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
const pause = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => void Atomics.wait(pause, 0, 0, Math.max(0, ms));

function holderOf(lock) {
  try {
    const name = readdirSync(lock).find((entry) => entry.endsWith('.json'));
    if (!name) return null;
    const token = JSON.parse(readFileSync(join(lock, name), 'utf8'));
    return typeof token.pid === 'number' && typeof token.at === 'string' ? token : null;
  } catch {
    return null;
  }
}

/** A lock older than the stale time was left by a process that ended inside it; it is moved aside, never deleted in place. */
function reclaimIfAbandoned(lock, staleMs) {
  let age;
  try {
    age = Date.now() - statSync(lock).mtimeMs;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  if (age <= staleMs) return false;
  const aside = `${lock}.${unique()}.abandoned`;
  try {
    renameSync(lock, aside);
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  rmSync(aside, { recursive: true, force: true });
  return true;
}

function release(lock) {
  const token = held.get(lock);
  held.delete(lock);
  if (token === undefined) return;
  try {
    unlinkSync(token);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  try {
    rmdirSync(lock);
  } catch (err) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err;
  }
}

function withLock(target, env, act) {
  const lock = `${resolve(target)}.lock`;
  const staleMs = setting(env, 'SZ_LOCK_STALE_MS', 30_000);
  const timeoutMs = setting(env, 'SZ_LOCK_TIMEOUT_MS', 15_000);
  mkdirSync(dirname(lock), { recursive: true });
  const started = Date.now();
  let wait = 2;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    if (reclaimIfAbandoned(lock, staleMs)) continue;
    const waited = Date.now() - started;
    if (waited >= timeoutMs) {
      const holder = holderOf(lock);
      throw new LoginError(`실패: 다른 프로세스가 ${target} 를 바꾸는 중이라 ${waited}ms 기다렸지만 잠금(${lock})을 얻지 못했습니다${holder ? `. 잡고 있는 프로세스: ${holder.pid}, ${holder.at}부터` : ''}. ${staleMs}ms 보다 오래된 잠금은 버려진 것으로 봅니다: 잠시 뒤 다시 실행하세요.`);
    }
    sleepSync(Math.min(wait + Math.random() * 3, timeoutMs - waited));
    wait = Math.min(50, wait * 2);
  }
  const token = join(lock, `${unique()}.json`);
  try {
    writeFileSync(token, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`);
  } catch (err) {
    rmSync(lock, { recursive: true, force: true });
    throw err;
  }
  held.set(lock, token);
  if (!releaseAtExit) {
    releaseAtExit = true;
    process.on('exit', () => {
      for (const one of [...held.keys()]) {
        try {
          release(one);
        } catch {
          // what cannot be given back goes stale and is reclaimed
        }
      }
    });
  }
  try {
    return act();
  } finally {
    release(lock);
  }
}

/** A whole file in one step: written beside, then renamed into place. */
function writeFileAtomic(target, data) {
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${unique()}.tmp`;
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

// ---- the registry of backends: {"backends":[{project, api, added}]}, as the earlier version kept it ----

function readBackends(dir) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(join(dir, BACKENDS_FILE), 'utf8'));
  } catch {
    return [];
  }
  const list = parsed && typeof parsed === 'object' && Array.isArray(parsed.backends) ? parsed.backends : [];
  return list.filter((e) => !!e && typeof e.project === 'string' && typeof e.api === 'string' && LOOPBACK.test(e.api) && typeof e.added === 'string');
}

function changeBackends(dir, env, change) {
  const file = join(dir, BACKENDS_FILE);
  return withLock(file, env, () => {
    const next = change(readBackends(dir));
    writeFileAtomic(file, `${JSON.stringify({ backends: next }, null, 2)}\n`);
    return next;
  });
}

const portOf = (api) => Number(api.slice(api.lastIndexOf(':') + 1));

/** A product keeps one entry, at its address now; another folder's entry at the same port is dropped, whichever name it gave this machine: a `state` names only the port. */
function registerBackend(dir, env, entry, now) {
  const api = entry.api.replace(/\/+$/, '');
  if (!LOOPBACK.test(api) || portOf(api) > 65535) throw new LoginError(`거절: ${entry.api} 는 이 Mac 의 주소가 아닙니다. 중계는 이 Mac 의 백엔드에만 사람을 넘깁니다(http://127.0.0.1:<포트> 또는 http://localhost:<포트>, 끝에 경로 없이).`);
  const backend = { project: resolve(entry.project), api, added: now.toISOString() };
  changeBackends(dir, env, (list) => [...list.filter((b) => b.project !== backend.project && portOf(b.api) !== portOf(backend.api)), backend]);
  return backend;
}

/** Takes these entries out, each as it was read: an entry registered again since is kept. */
function dropBackends(dir, env, gone) {
  if (gone.length === 0) return;
  changeBackends(dir, env, (list) => list.filter((b) => !gone.some((g) => g.project === b.project && g.api === b.api && g.added === b.added)));
}

/** The names the Supabase command line gives a stack: its config's project_id, cleaned as it cleans it, and the folder's name. */
function stackNames(project) {
  const clean = (name) => name.replace(/[^a-zA-Z0-9_.-]+/g, '-').slice(0, 40);
  let id;
  try {
    id = /^project_id\s*=\s*"([^"]*)"/m.exec(readFileSync(join(project, 'supabase', 'config.toml'), 'utf8'))?.[1];
  } catch {
    // No configuration: the folder's name is what `supabase init` would have given it.
  }
  return [...new Set([id, basename(project)].filter((name) => !!name && name.trim() !== '').map(clean))];
}

// ---- the container engine (OrbStack's client is not on a session's PATH) ----

const isExecutable = (path) => {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
};
const DOCKER_AT = ['/Applications/OrbStack.app/Contents/MacOS/xbin/docker', '/usr/local/bin/docker', '/opt/homebrew/bin/docker', '/Applications/Docker.app/Contents/Resources/bin/docker'];
const findDocker = (env) => [...(env.PATH ?? '').split(':').filter(Boolean).map((dir) => join(dir, 'docker')), ...DOCKER_AT].find(isExecutable) ?? null;

function engineEnv(env) {
  const made = { ...env };
  const orb = join(env.HOME || homedir(), '.orbstack/run/docker.sock');
  if (!env.DOCKER_HOST && !existsSync('/var/run/docker.sock') && existsSync(orb)) made.DOCKER_HOST = `unix://${orb}`;
  return made;
}

/** Runs a command and keeps what it printed, without holding up anything else the relay is doing. */
function runCommand(file, args, opts) {
  return new Promise((done) => {
    const child = spawn(file, args, { env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? 20_000);
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    child.once('error', (err) => {
      clearTimeout(timer);
      done({ code: null, stdout, stderr: err.message });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      done({ code, stdout, stderr });
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(opts.stdin ?? '');
  });
}

/**
 * A stack's database container: `supabase-<name>-database-<id>` in the command line's stack mode (what the earlier version
 * ran, with SUPABASE_EXPERIMENTAL_STACK=1), else `supabase_db_<name>` in its classic mode.
 */
async function findDatabase(project, env) {
  const docker = findDocker(env);
  const engine = engineEnv(env);
  if (!docker) return { container: null, problem: '이 Mac 에서 컨테이너 엔진의 docker 명령을 찾지 못했습니다', docker, engine };
  const names = stackNames(project);
  for (const name of names) {
    const escaped = name.replace(/\./g, '\\.');
    for (const filter of [`name=^supabase-${escaped}-database-`, `name=^supabase_db_${escaped}$`]) {
      const listed = await runCommand(docker, ['ps', '--filter', filter, '--format', '{{.Names}}'], { env: engine });
      if (listed.code !== 0) return { container: null, problem: `컨테이너 엔진이 답하지 않았습니다: ${firstLine(listed.stderr)}`, docker, engine };
      const found = listed.stdout.split('\n').map((line) => line.trim()).find((line) => line !== '');
      if (found) return { container: found, problem: null, docker, engine };
    }
  }
  return { container: null, problem: `돌고 있는 컨테이너 가운데 ${names.map((n) => `supabase-${n}-database-* 나 supabase_db_${n}`).join(', ')} 가 없습니다`, docker, engine };
}

/** Whether a backend's database holds the sign-in: one count in auth.flow_state, asked only with a UUID. */
function databaseKnows(env, log) {
  return async (backend, flow) => {
    if (!UUID.test(flow)) return false;
    const db = await findDatabase(backend.project, env);
    if (!db.container || !db.docker) {
      log(`${backend.project}: its database was not asked: ${db.problem}`);
      return false;
    }
    const asked = await runCommand(db.docker, ['exec', '-i', db.container, 'psql', '-U', 'postgres', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '--single-transaction'], { env: db.engine, stdin: `select count(*) from auth.flow_state where id = '${flow}';\n`, timeoutMs: 30_000 });
    if (asked.code !== 0) {
      log(`${backend.project}: its database could not be asked: ${firstLine(asked.stderr)}`);
      return false;
    }
    return asked.stdout.trim() === '1';
  };
}

/** Whether anything listens at a backend's address: true, false when nothing does, null when it cannot be told. */
function answers(api, timeoutMs = 1500) {
  const url = new URL(api);
  return new Promise((done) => {
    const socket = connect({ host: url.hostname, port: Number(url.port) });
    const timer = setTimeout(() => {
      socket.destroy();
      done(null);
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.end();
      done(true);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      done(err.code === 'ECONNREFUSED' ? false : null);
    });
  });
}

/** The sign-in id a Supabase `state` carries: the id itself, or a signed token that holds it. Whether it is genuine is the auth service's to decide. */
function flowIdOf(state) {
  if (UUID.test(state)) return state;
  const payload = state.split('.')[1];
  if (payload === undefined || state.length > 4096) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const id = claims !== null && typeof claims === 'object' ? claims.flow_state_id : undefined;
    return typeof id === 'string' && UUID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * Where a returning person goes: a registered backend's callback, with everything they carried; null when no
 * backend here started their sign-in. Nothing they carry is used as an address. A backend that no longer answers is
 * dropped from the registry here.
 */
async function route(query, deps) {
  const state = new URLSearchParams(query).get('state') ?? '';
  const own = OWN_STATE.exec(state);
  const flow = own ? null : state === '' ? null : flowIdOf(state);
  if (!own && flow === null) {
    deps.log('a person came back with no sign-in that can be looked up');
    return null;
  }
  const reached = await Promise.all(readBackends(deps.dir).map(async (backend) => ({ backend, up: await answers(backend.api) })));
  const gone = reached.filter((r) => r.up === false).map((r) => r.backend);
  if (gone.length > 0) {
    dropBackends(deps.dir, deps.env, gone);
    for (const backend of gone) deps.log(`dropped ${backend.project} (${backend.api}): it no longer answers`);
  }
  const live = reached.filter((r) => r.up !== false).map((r) => r.backend);
  if (own) {
    const port = Number(own[1]);
    const to = live.find((backend) => Number(new URL(backend.api).port) === port);
    if (!to) {
      deps.log(`no backend is registered here at port ${port} for a person who came back`);
      return null;
    }
    deps.log(`a person was passed on to ${to.project}`);
    return `${to.api}${OAUTH_CALLBACK_PATH}?${query}`;
  }
  const known = await Promise.all(live.map(async (backend) => ((await deps.knows(backend, flow).catch(() => false)) ? backend : null)));
  const to = known.find((backend) => backend !== null);
  if (!to) {
    deps.log(`no backend here started the sign-in a person came back from (${live.length} asked)`);
    return null;
  }
  deps.log(`a person was passed on to ${to.project}`);
  return `${to.api}/auth/v1/callback?${query}`;
}

/** The relay's server: the callback, the path where it says what it is, and nothing else. */
function relayServer(deps) {
  return createServer((req, res) => {
    const raw = req.url ?? '/';
    const path = raw.split('?')[0];
    if (req.method === 'GET' && path === IDENTITY_PATH) {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(`${JSON.stringify({ what: RELAY_WHAT, version: RELAY_VERSION, pid: process.pid, port: deps.port, callback: relayCallback(deps.port) })}\n`);
      return;
    }
    if (req.method === 'GET' && path === OAUTH_CALLBACK_PATH) {
      // No token is asked for: the browser arriving here is that person's own, sent by the provider, and all that
      // happens is that it is sent on, with what it carried, to the backend on this machine that started the sign-in.
      const query = raw.includes('?') ? raw.slice(raw.indexOf('?') + 1) : '';
      const plain = () => void res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end(NOT_STARTED_HERE);
      const failed = (err) => {
        deps.log(`a person came back and could not be passed on: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      };
      // Whatever one request does, the relay stays up for the next person.
      void route(query, deps)
        .catch(failed)
        .then((to) => {
          try {
            if (to === null) plain();
            else res.writeHead(302, { location: to, 'cache-control': 'no-store' }).end();
          } catch (err) {
            failed(err);
            if (!res.headersSent) plain();
            else res.end();
          }
        });
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found.\n');
  });
}

function readPid(dir) {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, PID_FILE), 'utf8'));
    return typeof parsed.pid === 'number' ? { pid: parsed.pid, port: Number(parsed.port), version: Number(parsed.version) } : null;
  } catch {
    return null;
  }
}

/** Runs the relay in this process until it is told to stop: what `start` runs, detached. */
async function serveRelay(env) {
  const dir = loginsDir(env);
  const port = relayPort(env);
  mkdirSync(dir, { recursive: true });
  const log = (line) => {
    try {
      appendFileSync(join(dir, LOG_FILE), `${new Date().toISOString()} ${line}\n`);
    } catch {
      // A log that cannot be written stops nobody from signing in.
    }
  };
  const server = relayServer({ dir, env, port, knows: databaseKnows(env, log), log });
  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => done());
  });
  writeFileAtomic(join(dir, PID_FILE), `${JSON.stringify({ pid: process.pid, port, version: RELAY_VERSION, started: new Date().toISOString() })}\n`);
  log(`up at ${relayCallback(port)} (pid ${process.pid})`);
  const end = () => {
    server.close();
    if (readPid(dir)?.pid === process.pid) rmSync(join(dir, PID_FILE), { force: true });
    log(`stopped (pid ${process.pid})`);
    process.exit(0);
  };
  process.once('SIGTERM', end);
  process.once('SIGINT', end);
}

/** What holds the relay's port: nothing, a relay of ours (by what it says on its own path), or something else. */
function whoHolds(port, timeoutMs = 2000) {
  return new Promise((done) => {
    const req = request({ host: '127.0.0.1', port, path: IDENTITY_PATH, method: 'GET', timeout: timeoutMs, headers: { connection: 'close' } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (body.length < 4096) body += chunk;
      });
      res.on('end', () => {
        try {
          const said = JSON.parse(body);
          if ((said.what === RELAY_WHAT || said.what === OLD_WHAT) && typeof said.pid === 'number') return done({ kind: 'ours', pid: said.pid, version: Number(said.version) });
        } catch {
          // Not ours.
        }
        const server = res.headers.server;
        done({ kind: 'other', what: `HTTP ${res.statusCode} 로 답하는 서버${server ? `(server: ${server})` : ''}` });
      });
    });
    req.on('timeout', () => {
      req.destroy();
      done({ kind: 'other', what: '연결은 받지만 HTTP 로 답하지 않는 프로세스' });
    });
    req.on('error', (err) => done(err.code === 'ECONNREFUSED' ? { kind: 'free' } : { kind: 'other', what: err.code === 'ECONNRESET' ? '연결을 바로 끊는 프로세스' : `알 수 없는 것(${err.code ?? err.message})` }));
    req.end();
  });
}

/** Which process listens on a port, when the machine says (a command's sandbox hides other processes). */
function processOn(port) {
  const listed = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc'], { encoding: 'utf8', timeout: 5000 });
  const pid = /^p(\d+)$/m.exec(listed.stdout ?? '')?.[1];
  const command = /^c(.+)$/m.exec(listed.stdout ?? '')?.[1];
  return pid ? `, 프로세스 ${pid}${command ? ` (${command})` : ''}` : '';
}

/** True when this process is a relay of ours (this tool's or the earlier version's), by its command line. */
function isRelayProcess(pid) {
  const shown = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
  return /\b(login relay|login\.mjs relay) serve\b/.test(shown.stdout ?? '');
}

/**
 * Why the relay may not be started from here, or null. Started inside a session's command sandbox it would stay
 * inside it, where the container engine is closed, and no returning person to a Supabase stack could be looked up.
 */
function engineClosed(env) {
  const host = engineEnv(env).DOCKER_HOST ?? (existsSync('/var/run/docker.sock') ? 'unix:///var/run/docker.sock' : undefined);
  if (!host?.startsWith('unix://')) return Promise.resolve(null);
  const path = host.slice('unix://'.length);
  return new Promise((done) => {
    const socket = connect(path);
    socket.once('connect', () => {
      socket.destroy();
      done(null);
    });
    socket.once('error', (err) =>
      done(SANDBOXED.includes(err.code) ? `중계는 각 Supabase 스택의 데이터베이스를 컨테이너 엔진으로 묻는데, 세션의 명령 샌드박스가 엔진을 막았습니다(${err.code}, ${path}). 명령 샌드박스 밖에서 실행하세요.` : null),
    );
  });
}

/** The relay's environment: what it needs to reach the container engine, and no key or secret a caller held. */
const relayEnv = (env) => Object.fromEntries(Object.entries(env).filter(([name]) => !/SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|API_KEY|PRIVATE|_CLIENT_ID$|^SUPABASE_AUTH_EXTERNAL_/i.test(name)));

/**
 * The relay up on its port: nothing is started when a relay of ours of this version already answers there; an
 * older one of ours is replaced; a port held by anything else is said, with what holds it, and left alone.
 */
async function ensureRelay(env) {
  const port = relayPort(env);
  const dir = loginsDir(env);
  let holder = await whoHolds(port);
  if (holder.kind === 'ours' && holder.version === RELAY_VERSION) return { started: false, port, pid: holder.pid };
  if (holder.kind === 'ours') {
    await stopRelay(env);
    holder = await whoHolds(port);
  }
  if (holder.kind !== 'free') {
    const what = holder.kind === 'ours' ? '끄려 해도 꺼지지 않은 이전 중계' : holder.what;
    throw new LoginError(`실패: 포트 ${port} 를 ${what}${processOn(port)} 가 쓰고 있어 중계를 켜지 못했습니다. 이 포트는 제공자에 등록된 주소(${relayCallback(port)})의 것입니다. 이 작업이 시작한 프로세스가 아니면 끄지 말고 주인에게 알리세요.`);
  }
  const closed = await engineClosed(env);
  if (closed) throw new LoginError(closed, 3);
  const logFile = join(dir, LOG_FILE);
  const before = writing(logFile, () => {
    mkdirSync(dir, { recursive: true });
    return existsSync(logFile) ? statSync(logFile).size : 0;
  });
  const fd = writing(logFile, () => openSync(logFile, 'a'));
  const child = spawn(process.execPath, [SELF, 'relay', 'serve'], { detached: true, stdio: ['ignore', fd, fd], env: relayEnv(env) });
  closeSync(fd);
  let exited = false;
  child.once('exit', () => (exited = true));
  child.unref();
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    await sleep(100);
    const now = await whoHolds(port, 1000);
    if (now.kind === 'ours') return { started: now.pid === child.pid, port, pid: now.pid };
    if (exited) break;
  }
  if (!exited) child.kill('SIGKILL');
  const said = existsSync(logFile) ? readFileSync(logFile).subarray(before).toString('utf8').trim().split('\n').slice(-5).join('\n') : '';
  throw new LoginError(`실패: 중계가 포트 ${port} 에서 켜지지 않았습니다${said ? `:\n${said}` : '.'}`);
}

/** Ends the relay: only a process that is ours, by what it says on its port or by its own command line. */
async function stopRelay(env) {
  const port = relayPort(env);
  const dir = loginsDir(env);
  const file = readPid(dir);
  const holder = await whoHolds(port);
  const end = async (pid) => {
    try {
      process.kill(pid, 'SIGTERM');
    } catch (err) {
      if (err.code === 'ESRCH') return;
      throw new LoginError(`중계(프로세스 ${pid})를 여기서 끄지 못했습니다(${err.code}). 세션의 명령 샌드박스 안의 명령은 다른 명령이 켠 프로세스에 신호를 보내지 못합니다. 명령 샌드박스 밖에서 실행하세요.`, err.code === 'EPERM' ? 3 : 1);
    }
    // Ended is no longer answering on the port and no longer running as the relay.
    const still = async () => {
      const now = await whoHolds(port, 500);
      return (now.kind === 'ours' && now.pid === pid) || (alive(pid) && isRelayProcess(pid));
    };
    const until = Date.now() + 5000;
    while (Date.now() < until && (await still())) await sleep(50);
    if (await still()) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Gone in the meantime.
      }
    }
    if (readPid(dir)?.pid === pid) writing(join(dir, PID_FILE), () => rmSync(join(dir, PID_FILE), { force: true }));
  };
  if (holder.kind === 'ours') {
    await end(holder.pid);
    return { text: `껐습니다: 중계(프로세스 ${holder.pid}, ${relayCallback(port)}).`, code: 0 };
  }
  if (file !== null) {
    if (alive(file.pid) && isRelayProcess(file.pid)) {
      await end(file.pid);
      return { text: `껐습니다: 포트 ${port} 에서 더는 답하지 않던 중계(프로세스 ${file.pid}).`, code: 0 };
    }
    writing(join(dir, PID_FILE), () => rmSync(join(dir, PID_FILE), { force: true }));
    return { text: `중계는 꺼져 있었습니다. pid 파일이 가리킨 프로세스 ${file.pid} 는 중계가 아니어서 그대로 두고, pid 파일만 지웠습니다.`, code: 0 };
  }
  if (holder.kind === 'other') return { text: `중계는 꺼져 있습니다. 포트 ${port} 는 ${holder.what}${processOn(port)} 가 쓰고 있고 중계가 아니어서, 아무것도 끄지 않았습니다.`, code: 0 };
  return { text: '중계는 꺼져 있습니다. 끈 것이 없습니다.', code: 0 };
}

/** Whether the relay is up, on which address, and which backends it may pass people to. Exit 1 when it is down. */
async function relayStatus(env) {
  const port = relayPort(env);
  const dir = loginsDir(env);
  const holder = await whoHolds(port);
  const backends = readBackends(dir);
  const reach = await Promise.all(backends.map((backend) => answers(backend.api)));
  const up = holder.kind === 'ours' && holder.version === RELAY_VERSION;
  const lines = [
    holder.kind === 'ours'
      ? `중계가 켜져 있습니다: ${relayCallback(port)} (127.0.0.1:${port}, 프로세스 ${holder.pid}, 버전 ${holder.version})${up ? '' : `. 이전 버전이라 제품 자기 서버로는 넘기지 못합니다: ${ownCommand()} relay start 가 새 버전으로 바꿉니다`}`
      : `중계가 꺼져 있습니다${holder.kind === 'other' ? `. 포트 ${port} 는 ${holder.what}${processOn(port)} 가 쓰고 있습니다` : ''}. 주소는 ${relayCallback(port)} 이고, 명령 샌드박스 밖에서 ${ownCommand()} relay start 로 켭니다.`,
    backends.length === 0
      ? `등록된 백엔드가 없습니다. 제품의 백엔드는 ${ownCommand()} register --api <주소> 로 등록합니다.`
      : `등록된 백엔드 ${backends.length}개:\n${backends.map((b, i) => `  ${b.project}  ${b.api}  ${b.added}에 등록${reach[i] === false ? '  (답하지 않음: 다음에 사람이 돌아올 때 목록에서 빠집니다)' : ''}`).join('\n')}`,
  ];
  return { text: lines.join('\n'), code: holder.kind === 'ours' ? 0 : 1 };
}

/** Registers a product's backend and makes sure the relay is up, as the earlier version's `supabase start` did for a stack. */
async function register(env, words) {
  let values;
  try {
    ({ values } = parseArgs({ args: words, options: { api: { type: 'string' }, dir: { type: 'string' } }, strict: true, allowPositionals: false }));
  } catch (err) {
    throw new LoginError(`거절: 인자를 읽지 못했습니다: ${err.message}\n${USAGE}`);
  }
  if (!values.api) throw new LoginError(`거절: --api <백엔드 주소> 가 없습니다(예: --api http://127.0.0.1:54321).\n${USAGE}`);
  const dir = loginsDir(env);
  const project = resolve(values.dir ?? process.cwd());
  const backend = writing(join(dir, BACKENDS_FILE), () => registerBackend(dir, env, { project, api: values.api }, new Date()));
  const port = relayPort(env);
  const lines = [`등록했습니다: ${backend.project} → ${backend.api}`, `제공자에 주는 주소(redirect_uri): ${relayCallback(port)}`];
  let code = 0;
  try {
    const relay = await ensureRelay(env);
    lines.push(relay.started ? `중계를 켰습니다(프로세스 ${relay.pid}).` : `중계는 이미 켜져 있습니다(프로세스 ${relay.pid}).`);
  } catch (err) {
    if (!(err instanceof LoginError)) throw err;
    if (err.code === 3) throw new LoginError(`등록은 했지만 중계를 켜지 못했습니다. ${err.message}`, 3);
    lines.push(`등록은 했지만 중계를 켜지 못했습니다. ${err.message}`);
    code = 1;
  }
  if ((await answers(backend.api)) === false) {
    lines.push(`지금 ${backend.api} 에서 답하는 것이 없습니다. 중계는 답하지 않는 백엔드를 다음에 사람이 돌아올 때 목록에서 뺍니다: 백엔드를 켠 뒤 다시 등록하세요.`);
    code = 1;
  }
  if (existsSync(join(backend.project, 'supabase', 'config.toml'))) {
    const db = await findDatabase(backend.project, relayEnv(env));
    if (db.container) lines.push(`Supabase 스택: 중계가 돌아온 사람의 로그인을 이 스택의 데이터베이스(${db.container})에서 찾아 ${backend.api}/auth/v1/callback 으로 넘깁니다.`);
    else {
      lines.push(`Supabase 스택: 중계가 이 스택의 데이터베이스를 찾지 못했습니다(${db.problem}). 이대로면 돌아온 사람은 "이 Mac 의 제품이 시작한 로그인이 아닙니다" 화면을 봅니다. 스택이 켜져 있는지, --dir 이 그 스택의 폴더인지 보세요.`);
      code = 1;
    }
  } else {
    const at = new URL(backend.api).port;
    lines.push(`제품 자기 서버: 제공자로 보낼 때 state 를 sz-${at}-<임의 문자 16자 이상> 으로 만들고, 중계가 넘겨 주는 ${backend.api}${OAUTH_CALLBACK_PATH} 에서 받습니다. 코드를 토큰으로 바꿀 때도 redirect_uri 는 ${relayCallback(port)} 입니다.`);
  }
  return { text: lines.join('\n'), code };
}

async function main(argv, env) {
  const [command, ...rest] = argv;
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  let done;
  if (command === 'address') {
    if (rest.length > 0) throw new LoginError(`거절: sz-login address 는 인자를 받지 않습니다.`);
    done = { text: relayCallback(relayPort(env)), code: 0 };
  } else if (command === 'register') done = await register(env, rest);
  else if (command === 'relay') {
    const verb = rest[0];
    if (rest.length !== 1) throw new LoginError(`거절: sz-login relay start|stop|status\n${USAGE}`);
    if (verb === 'serve') {
      await serveRelay(env);
      return new Promise(() => undefined);
    }
    if (verb === 'start') {
      const relay = await ensureRelay(env);
      done = { text: relay.started ? `켰습니다: 중계가 ${relayCallback(relay.port)} 에서 받습니다(프로세스 ${relay.pid}).` : `이미 켜져 있습니다: ${relayCallback(relay.port)} (프로세스 ${relay.pid}). 새로 켠 것은 없습니다.`, code: 0 };
    } else if (verb === 'stop') done = await stopRelay(env);
    else if (verb === 'status') done = await relayStatus(env);
    else throw new LoginError(`거절: sz-login relay start|stop|status\n${USAGE}`);
  } else throw new LoginError(`거절: 모르는 명령입니다: ${command}\n${USAGE}`);
  process.stdout.write(`${done.text}\n`);
  return done.code;
}

// exitCode, not exit(): stdout to a pipe is written asynchronously on macOS and would be cut short.
main(process.argv.slice(2), process.env).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write(err instanceof LoginError ? `sz-login: ${err.message}\n` : `sz-login: 이 도구의 오류입니다: ${err?.stack ?? String(err)}\n`);
    process.exitCode = err instanceof LoginError ? err.code : 2;
  },
);

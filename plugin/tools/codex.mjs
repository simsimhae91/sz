// Shared ChatGPT-subscription Codex runner used by `sz-image` (`tools/image.mjs`) and `sz judge`
// (`engine/judge.mjs`). Every run checks `codex login status` first, forces `forced_login_method="chatgpt"`,
// strips API keys and other credentials from the environment, checks write access to `~/.codex` before spending,
// and runs codex in its own process group so timeouts or signals leave nothing running behind.

import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const CODEX_FORCED = ['-c', 'forced_login_method="chatgpt"'];
// Nothing of the owner's own Codex set-up reaches a run: not their config, and not the commands they once allowed to
// run outside the sandbox (`~/.codex/rules`), which would open the sandbox for a judge as well.
export const CODEX_ALONE = ['--ignore-user-config', '--ignore-rules'];
export const CODEX_LOGIN_RE = /not logged in|chatgpt login is required/i;
const LOGIN_TIMEOUT_MS = 10_000;
const DEFAULT_OUTPUT_LIMIT = 60_000;

/** `$SZ_CODEX_BIN` (for tests), or `codex` on the PATH. */
export const codexBin = (env) => env.SZ_CODEX_BIN || 'codex';
/** Where codex keeps its login and what it makes. */
export const codexHome = (env) => (env.CODEX_HOME ? resolve(env.CODEX_HOME) : join(env.HOME || homedir(), '.codex'));

// Credentials, by the words of their names: codex signs in on its own and needs none of them, and an API key in its
// environment is a login that `codex login status` never shows. A count of tokens is a setting, not a key.
const CREDENTIAL = [
  /(^|_)(KEYS?|APIKEYS?|TOKENS?|SECRETS?|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?)(_|$)/i,
  /^(\w+_)?DATABASE_URL$/,
  /^(PGPASSWORD|MYSQL_PWD|REDIS_URL|MONGO(DB)?_UR[IL])$/,
];
const TOKEN_COUNT = /(^|_)MAX_(\w+_)?TOKENS$/;

export function withoutKeys(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => TOKEN_COUNT.test(name) || !CREDENTIAL.some((re) => re.test(name))));
}

/** What `codex login status` printed (it prints on stderr) → how codex is signed in. */
export function readLoginStatus(text, code) {
  if (/logged in using chatgpt/i.test(text) && code === 0) return 'chatgpt';
  if (/logged in using an api key/i.test(text)) return 'apikey';
  if (/not logged in/i.test(text)) return 'none';
  return 'unknown';
}

/**
 * Asked of codex itself before every run, not read from auth.json: codex may keep its login in the keychain.
 * Anything but a clear "Logged in using ChatGPT" is not ChatGPT.
 */
export function codexLogin(bin, env) {
  return new Promise((done) => {
    let out = '';
    let settled = false;
    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child && child.exitCode === null) child.kill('SIGKILL');
      done(result);
    };
    const timer = setTimeout(() => finish({ method: 'unknown', text: `codex login status가 ${LOGIN_TIMEOUT_MS / 1000}초 안에 답하지 않음` }), LOGIN_TIMEOUT_MS);
    const failed = (err) => finish({ method: err.code === 'ENOENT' ? 'missing' : 'unknown', text: err.message });
    try {
      child = spawn(bin, ['login', 'status'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      failed(err);
      return;
    }
    const add = (chunk) => {
      if (out.length < 4000) out += chunk.toString('utf8');
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    child.once('error', failed);
    child.once('close', (code) => finish({ method: readLoginStatus(out, code), text: out.trim() }));
  });
}

/** A folder a codex command has to write in before codex starts; a denial there is reported, never spent through. */
export function probeWrite(dir, { create, prefix = '.sz-codex-' }) {
  try {
    if (create) mkdirSync(dir, { recursive: true });
    rmdirSync(mkdtempSync(join(dir, prefix)));
    return { ok: true, sandboxed: false, err: null };
  } catch (err) {
    // No ~/.codex yet: codex makes it on its own.
    if (!create && err.code === 'ENOENT') return { ok: true, sandboxed: false, err: null };
    return { ok: false, sandboxed: err.code === 'EPERM', err };
  }
}

/** Whether this codex has a feature of that name, switched on or not. */
export function codexKnows(bin, env, feature) {
  const ran = spawnSync(bin, ['features', 'list'], { env, encoding: 'utf8', timeout: LOGIN_TIMEOUT_MS });
  return ran.status === 0 && ran.stdout.split('\n').some((row) => row.split(/\s/)[0] === feature);
}

function addUsage(acc, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return acc;
  let next = acc;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    if (!next) next = {};
    next[key] = (next[key] ?? 0) + value;
  }
  return next;
}

/** Parses `codex exec --json` JSONL output into structured summary fields. */
export function parseCodexEvents(out) {
  let failed = '';
  let error = '';
  let said = '';
  let completed = false;
  let commands = 0;
  let usage = null;
  const told = []; // every message the model wrote, the last one included
  const loose = [];
  for (const line of String(out ?? '').split('\n')) {
    if (line.trim() === '') continue;
    let event = null;
    try {
      const parsed = JSON.parse(line);
      if (typeof parsed === 'object' && parsed !== null) event = parsed;
    } catch {
      // Not an event: codex's own words on stderr.
    }
    if (!event) loose.push(line);
    else if (event.type === 'turn.failed') {
      failed = String(event.error?.message ?? 'the turn failed');
      usage = addUsage(usage, event.usage);
    } else if (event.type === 'error') error = String(event.message ?? '');
    else if (event.type === 'turn.completed') {
      completed = true;
      usage = addUsage(usage, event.usage);
    } else if (event.type === 'item.completed') {
      if (event.item?.type === 'agent_message' && String(event.item.text ?? '').trim() !== '') {
        said = String(event.item.text);
        told.push(said);
      } else if (event.item?.type === 'command_execution') commands += 1;
    }
  }
  return { failed, error, said, told, completed, commands, usage, loose };
}

/**
 * What codex last said, from its --json stream: the error it ended on (its own usage limit, a refusal) when the
 * turn failed, else the model's last message, else the end of whatever it printed that was not an event.
 */
export function codexWords(out) {
  const { failed, error, said, completed, loose } = parseCodexEvents(out);
  return (failed || (!completed && error) || said || loose.join('\n').slice(-600)).trim();
}

/** Every process under this one. Codex starts each command in a session of its own, out of reach of a signal to codex's group. */
function under(pid) {
  if (!(pid > 1)) return [];
  const rows = (spawnSync('/bin/ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' }).stdout ?? '').split('\n').map((row) => row.trim().split(/\s+/).map(Number));
  const found = [pid];
  for (const one of found) for (const [id, parent] of rows) if (parent === one) found.push(id);
  return found.slice(1);
}

/** What ends each codex run still going; on ctrl-c or a stopped background task, codex must not keep spending. */
const running = new Set();
const STOPS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const stopAll = (signal) => {
  for (const end of running) end();
  process.exit(signal === 'SIGINT' ? 130 : 143);
};

/** One codex run in a process group of its own, so the time limit ends everything it started. */
export function runCodex(bin, argv, { cwd, input, env, timeoutMs, cleanup, outputLimit = DEFAULT_OUTPUT_LIMIT }) {
  return new Promise((done) => {
    let out = '';
    let settled = false;
    let child;
    const killTree = () => {
      const commands = child.exitCode === null && child.signalCode === null ? under(child.pid) : [];
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // Gone already.
        }
      }
      for (const id of commands) {
        try {
          process.kill(id, 'SIGKILL');
        } catch {
          // Gone with its group.
        }
      }
    };
    const end = () => {
      killTree();
      cleanup();
    };
    const finish = (ran) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      running.delete(end);
      if (running.size === 0) for (const signal of STOPS) process.off(signal, stopAll);
      killTree();
      done({ ...ran, out });
    };
    try {
      child = spawn(bin, argv, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      done({ code: null, signal: null, timedOut: false, out: err.message });
      return;
    }
    if (running.size === 0) for (const signal of STOPS) process.on(signal, stopAll);
    running.add(end);
    const timer = setTimeout(() => finish({ code: null, signal: null, timedOut: true }), timeoutMs);
    // Decoded per stream: a Korean character split across two chunks stays one character.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    const add = (chunk) => {
      out += chunk;
      if (outputLimit > 0 && out.length > outputLimit) out = out.slice(-outputLimit);
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    child.once('error', (err) => {
      out += err.message;
      finish({ code: null, signal: null, timedOut: false });
    });
    child.once('close', (code, signal) => finish({ code, signal, timedOut: false }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

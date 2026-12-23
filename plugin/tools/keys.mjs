// sz-keys: the owner's keys, kept in the macOS Keychain, handed to a command by name. The items:
// service `studio-zero`, account = the key's name, value `sz1:<base64>`.
//
// Why a command and not `security … -w`: that prints the value into the session's transcript. Here a value goes
// from the Keychain into the environment of the command that needs it, and what that command prints comes back
// with the value taken out. Nothing in this file prints, logs, writes or passes a value as an argument.
//
//   list                             the keys this harness knows of, each there or not (names only, no value read)
//   need <id>…                       which of these are missing, and the line the owner stores each with
//   set <id>                         the owner's: stores what comes on stdin (pbpaste | sz-keys set <id>)
//   run <NAME>=<id>… -- <command>…   the command with those keys in its environment, its output with them hidden
//
// $SZ_KEYS_SECURITY names another `security` executable (for tests); otherwise /usr/bin/security.
//
// Exit 0 done · 1 refused, missing or failed (the message says which) · 3 the Keychain could not be reached (in a
// session's command sandbox: run it outside) · 2 a fault of this tool itself.

import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { constants, homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export class KeysError extends Error {
  /** code: 1 refused, missing or failed; 3 could not reach the Keychain or act on it. */
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

const SERVICE = 'studio-zero';
const ENVELOPE = 'sz1:';
/** `security` exits with the low byte of errSecItemNotFound (-25300). */
const NOT_FOUND = 44;
const TIMEOUT_MS = 15_000;
const ID = /^[a-z0-9]+(\/[a-z0-9-]+){1,3}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** What `security` says when the session's command sandbox (or the Keychain itself) refused it. */
const REFUSED = /not permitted|permission|interaction is not allowed|write permissions error|denied|sandbox/i;

/**
 * The keys this harness knows of: the earlier version's catalogue. The earlier version
 * never listed the Keychain itself; it asked for each of these by name.
 */
const KNOWN = [
  ['login/kakao/client-id', '카카오 로그인: 주인의 카카오 개발자 앱 REST API 키(client id). 공개되는 값'],
  ['login/kakao/client-secret', '카카오 로그인: 같은 앱의 클라이언트 시크릿 코드'],
  ['login/google/client-id', 'Google 로그인: 주인의 OAuth 클라이언트(웹 애플리케이션) Client ID. 공개되는 값'],
  ['login/google/client-secret', 'Google 로그인: 같은 클라이언트의 Client secret'],
  ['data/data-go-kr/service-key', '공공데이터포털(data.go.kr) 일반 인증키'],
  ['model/anthropic/api-key', 'Anthropic(Claude Console) API 키. 호출마다 주인 계정에 청구'],
  ['model/openai/api-key', 'OpenAI API 키. 호출마다 주인 계정에 청구'],
  ['notify/ntfy/server', 'ntfy 알림: 서버 주소(생략 시 https://ntfy.sh)'],
  ['notify/ntfy/topic', 'ntfy 알림: 5회 실패 알림을 보낼 발신 토픽. 추측할 수 없는 고엔트로피 랜덤 문자열 권장(예: openssl rand -hex 16). 구독자는 본문 nonce 로 yes/no 위조 가능'],
  ['notify/ntfy/reply-topic', 'ntfy 알림: 주인의 yes/no 답을 받을 수신 전용 토픽(발신 토픽과 분리, 공용 ntfy.sh 사용 시 openssl rand -hex 16 같은 고엔트로피 랜덤 문자열 권장)'],
  ['notify/ntfy/token', 'ntfy 알림: Bearer 인증 토큰(선택, 셀프호스트·인증 서버 보호용)'],
];
const describe = (id) => KNOWN.find(([known]) => known === id)?.[1] ?? null;

/** This launcher by its whole path, quoted when it holds a space: `sz-keys` is on PATH only in a session with the plugin. */
function ownCommand() {
  const bin = fileURLToPath(new URL('../bin/sz-keys', import.meta.url));
  return /^[A-Za-z0-9_\/.-]+$/.test(bin) ? bin : `'${bin.replace(/'/g, `'\\''`)}'`;
}
/** The line the owner runs at a session's prompt, with the key on the clipboard. */
const storeLine = (id) => `! pbpaste | ${ownCommand()} set ${id}`;

const STEPS = [
  '키 하나마다 이 순서로 넣습니다. 키의 값은 세션에 보이지 않고 키체인으로 바로 들어갑니다.',
  '1. 아래에서 그 키의 줄을 복사해 이 세션의 입력창에 붙여 넣습니다. 아직 Enter 를 누르지 않습니다.',
  '2. 키를 발급한 화면(카카오·Google 콘솔 등)에서 키 값을 복사합니다.',
  '3. 이 세션으로 돌아와 Enter 를 누릅니다. "키체인에 넣었습니다" 가 나오면 끝입니다.',
  '줄을 붙여 넣자마자 Enter 를 눌렀다면 아무것도 들어가지 않고 다시 하라는 말이 나옵니다. 그때는 키 값을 복사한 뒤 입력창에서 위 화살표(↑)로 같은 줄을 불러와 Enter 를 누릅니다.',
  '세션에서 명령 샌드박스 때문에 안 된다고 나오면, 같은 순서로 터미널 앱에서 합니다.',
];

const USAGE = `사용법
  sz-keys list
      이 하네스가 아는 키마다 키체인(서비스 ${SERVICE})에 있는지. 이름만 보고 값은 읽지 않습니다
  sz-keys need <id>…
      이 키들 가운데 없는 것과, 주인이 그 키를 넣는 줄. 하나라도 없으면 종료 코드 1
  sz-keys set <id>
      주인이 직접: 표준 입력으로 온 값을 넣습니다. 줄은 sz-keys need 가 알려 줍니다(${storeLine('<id>')})
  sz-keys run <NAME>=<id>… -- <명령>…
      그 키들을 환경 변수 NAME 으로 받은 명령을 실행합니다. 명령이 출력한 키 값은 가려지고, 종료 코드는 명령의 것입니다.
      없는 키가 있으면 명령을 시작하지 않습니다
  id 는 소문자 단어를 / 로 이은 이름입니다(예: login/kakao/client-secret).
  종료 코드: 0 성공, 1 거절·없음·실패(어느 쪽인지 말합니다), 3 키체인에 닿지 못함(명령 샌드박스 밖에서 다시 실행), 2 이 도구의 오류`;

const firstLine = (text) => text.trim().split('\n')[0]?.slice(0, 300) ?? '';
const securityBin = (env) => env.SZ_KEYS_SECURITY || '/usr/bin/security';

function checkId(id) {
  if (!ID.test(id ?? '')) throw new KeysError(`"${id ?? ''}" 은(는) 키 이름이 아닙니다. 키 이름은 소문자 단어를 / 로 이은 것입니다(예: login/kakao/client-secret).`);
}

/** The `security` that was last left waiting behind a window, by its process id. */
const waitingFile = (env) => join(env.SZ_RUN_DIR ? resolve(env.SZ_RUN_DIR) : join(homedir(), '.studio-zero', 'running'), 'keychain-window');
function noteWaiting(env, pid) {
  try {
    mkdirSync(dirname(waitingFile(env)), { recursive: true });
    writeFileSync(waitingFile(env), String(pid));
  } catch {
    // Without the note the next call may open a second window.
  }
}
function stillWaiting(env) {
  let pid;
  try {
    pid = Number(readFileSync(waitingFile(env), 'utf8'));
    if (!Number.isInteger(pid) || pid < 2) return null;
    process.kill(pid, 0);
  } catch (err) {
    if (err.code !== 'EPERM') return null;
  }
  // The number may have gone to another program since. Where `ps` may not be asked, the number alone decides.
  const seen = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
  return seen.status === 0 && !seen.stdout.includes('security') ? null : pid;
}

/**
 * One call to `security`. Never throws: a failure to start comes back as `failed`.
 *
 * One that gives no answer in time is left to itself, never ended: it waits behind a window of macOS, and ending it
 * there takes the system's key service down. The login keychain comes back locked, and every program that keeps a
 * login in it asks the owner for their password (seen 2026-12-23). It has a process group of its own, so that what
 * ends this process does not end it either. While one waits, no other is started: the owner sees one window.
 */
function security(env, args, input = '', timeoutMs = TIMEOUT_MS) {
  const waiting = stillWaiting(env);
  if (waiting) return Promise.resolve({ code: null, stdout: '', stderr: '', waiting });
  return new Promise((done) => {
    let child;
    try {
      child = spawn(securityBin(env), args, { env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch (err) {
      done({ code: null, stdout: '', stderr: '', failed: err });
      return;
    }
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      noteWaiting(env, child.pid);
      for (const pipe of child.stdio) pipe.destroy();
      child.unref();
      done({ code: null, stdout: '', stderr, waiting: child.pid });
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    child.once('error', (err) => {
      clearTimeout(timer);
      done({ code: null, stdout: '', stderr, failed: err });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      done({ code, stdout, stderr });
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}

/** Why the Keychain could not be reached. Only what `security` said on stderr is quoted, never its stdout. */
function unreachable(res, what) {
  if (res.waiting) return new KeysError(`${what}: 키체인이 답하지 않았습니다. 접근을 묻는 창이 떠 있으면 그 창에 답한 뒤 다시 실행하세요. 기다리는 security 프로세스(${res.waiting})는 끝내지 마세요: 창이 떠 있는 동안 끝내면 로그인 키체인이 잠깁니다.`, 3);
  const said = res.failed ? `${securityBin(process.env)} 를 실행하지 못함: ${res.failed.code ?? res.failed.message}` : `security 종료 코드 ${res.code}: ${firstLine(res.stderr) || '설명 없음'}`;
  const refused = (res.failed && ['EPERM', 'EACCES'].includes(res.failed.code)) || REFUSED.test(res.stderr);
  return new KeysError(
    `${what}: 키체인에 닿지 못했습니다(${said}). ${refused ? '세션의 명령 샌드박스가 막은 것입니다. 같은 명령을 명령 샌드박스 밖에서 실행하세요.' : '세션의 명령 샌드박스 안에서 실행했다면 밖에서 다시 실행하세요.'}`,
    3,
  );
}

/** Whether the Keychain holds this key. Asked without -w: the value is never read, only whether the item is there. */
async function has(env, id) {
  const res = await security(env, ['find-generic-password', '-s', SERVICE, '-a', id]);
  if (res.code === 0) return true;
  if (res.code === NOT_FOUND) return false;
  throw unreachable(res, `${id} 가 있는지 보지 못했습니다`);
}

/** The value, or null when the Keychain has no such item. */
async function read(env, id, timeoutMs = TIMEOUT_MS) {
  const res = await security(env, ['find-generic-password', '-s', SERVICE, '-a', id, '-w'], '', timeoutMs);
  if (res.code === NOT_FOUND) return null;
  if (res.code !== 0) throw unreachable(res, `${id} 를 읽지 못했습니다`);
  const line = res.stdout.trimEnd();
  if (!line.startsWith(ENVELOPE)) throw new KeysError(`실패: 키체인의 ${id} 항목은 sz 가 넣은 형식(${ENVELOPE})이 아닙니다. 주인이 ${storeLine(id)} 로 다시 넣어야 합니다.`);
  return Buffer.from(line.slice(ENVELOPE.length), 'base64').toString('utf8');
}

/** Reads a single key from the Keychain using the sz1 envelope format and optional timeout. */
export async function readKey(env, id, timeoutMs = TIMEOUT_MS) {
  checkId(id);
  return read(env, id, timeoutMs);
}

/**
 * Stores a value as the earlier version's KeychainVault did: through `security -i`, which reads its command from stdin, with
 * the payload in hex (-X) so that no character of a key can break the line. Confirmed by reading it back.
 */
async function store(env, id, value) {
  const kept = ENVELOPE + Buffer.from(value, 'utf8').toString('base64');
  const hex = Buffer.from(kept, 'ascii').toString('hex');
  // A new item trusts /usr/bin/security, so that reading it opens no window. One that is there keeps the list it has:
  // to change that list, macOS asks the owner for their password.
  const trust = (await has(env, id)) ? [] : ['-T', '/usr/bin/security'];
  // Every word is [A-Za-z0-9._/:-] by construction, so the line parser of `security -i` sees plain words.
  const command = ['add-generic-password', '-U', '-s', SERVICE, '-a', id, '-l', `studio-zero:${id}`, ...trust, '-X', hex].join(' ');
  // `security -i` reads 4095 characters of a line and runs the rest as a command of its own.
  if (command.length > 4095) throw new KeysError(`거절: 값이 너무 깁니다(${value.length}자). 키체인 명령이 한 줄에 받는 길이를 넘어 넣지 않았습니다. 전에 넣은 값은 그대로입니다.`);
  const ran = await security(env, ['-i'], `${command}\n`);
  // Should `security -i` ever echo its input on an error, what is quoted from it carries no form of the value.
  const res = { ...ran, stderr: [hex, kept, value].reduce((text, form) => (form.length >= 4 ? text.split(form).join('[값 가림]') : text), ran.stderr) };
  if (res.code !== 0 || REFUSED.test(res.stderr)) throw unreachable(res, `${id} 를 넣지 못했습니다`);
  // `security -i` reports a failed command loosely, so the write is known only by reading it back.
  const back = await read(env, id);
  if (back !== value) throw new KeysError(`실패: ${id} 를 넣은 뒤 다시 읽었지만 같은 값이 아닙니다${res.stderr.trim() ? ` (security: ${firstLine(res.stderr)})` : ''}. 다시 넣어 주세요.`);
}

/** Every form a value can take in what a command prints: as kept, as put in an address, as put in a JSON string. */
function formsOf(secrets) {
  const forms = [];
  // Inside a longer base64 text (`id:secret` in a Basic header) a value starts at one of three places in a group of four.
  const base64 = (value) => [0, 1, 2].map((lead) => {
    const bytes = Buffer.concat([Buffer.alloc(lead), Buffer.from(value)]);
    return bytes.toString('base64').slice(Math.ceil((lead * 4) / 3), Math.floor((bytes.length * 4) / 3));
  });
  for (const { env, value } of secrets) {
    const coded = base64(value);
    const lines = value.includes('\n') ? value.split(/\r?\n/).filter((line) => line.trim().length >= 8) : [];
    for (const form of new Set([value, encodeURIComponent(value), new URLSearchParams({ k: value }).toString().slice(2), JSON.stringify(value).slice(1, -1), ...coded, ...coded.map((text) => text.replaceAll('+', '-').replaceAll('/', '_')), ...lines])) {
      if (form.length >= 4) forms.push({ env, form });
    }
  }
  // Longer forms first, so that one holding another is taken out whole.
  return forms.sort((a, b) => b.form.length - a.form.length);
}
const hide = (text, forms) => forms.reduce((shown, { env, form }) => shown.split(form).join(Buffer.from(`[${env}: 가림]`, 'utf8').toString('latin1')), text);

/** `NAME=id … -- command …`. A word that is not NAME=id is refused without repeating what follows its `=`. */
function parseRun(words) {
  const at = words.indexOf('--');
  if (at < 1 || at === words.length - 1) throw new KeysError(`거절: sz-keys run <NAME>=<id>… -- <명령>… 의 모양이 아닙니다.\n${USAGE}`);
  const bindings = words.slice(0, at).map((word) => {
    const eq = word.indexOf('=');
    const env = eq > 0 ? word.slice(0, eq) : '';
    const id = word.slice(eq + 1);
    if (!ENV_NAME.test(env) || !ID.test(id)) {
      throw new KeysError(`거절: ${eq > 0 ? `${env}= 뒤가` : `${words.indexOf(word) + 1}번째 단어가`} 키 이름이 아닙니다. <NAME>=<키 이름> 으로 씁니다(예: KAKAO_CLIENT_SECRET=login/kakao/client-secret). 키의 값을 명령줄에 쓰지 않습니다.`);
    }
    return { env, id };
  });
  return { bindings, command: words.slice(at + 1) };
}

function missingText(missing, held) {
  return [
    `없는 키 ${missing.length}개: ${missing.join(', ')}`,
    ...(held.length > 0 ? [`있는 키: ${held.join(', ')}`] : []),
    '',
    '주인에게 아래를 그대로 전하세요. 키는 주인만 넣습니다. 없는 키를 예시 값으로 대신하지 않습니다.',
    '',
    ...STEPS,
    '',
    ...missing.flatMap((id) => [`${id}${describe(id) ? `: ${describe(id)}` : ''}`, `  ${storeLine(id)}`]),
  ].join('\n');
}

async function list(env) {
  const rows = [];
  for (const [id, what] of KNOWN) rows.push({ id, what, held: await has(env, id) });
  const width = Math.max(...rows.map((row) => row.id.length));
  return [
    `키체인(서비스 ${SERVICE})에 이 하네스가 아는 키가 있는지 봤습니다. 값은 읽지 않았습니다.`,
    ...rows.map((row) => `  ${row.held ? '있음' : '없음'}  ${row.id.padEnd(width)}  ${row.what}`),
    '다른 이름의 키는 sz-keys need <이름> 으로 봅니다.',
  ].join('\n');
}

async function need(env, ids) {
  if (ids.length === 0) throw new KeysError(`거절: 어느 키인지 이름을 주세요: sz-keys need <id>…\n${USAGE}`);
  for (const id of ids) checkId(id);
  const held = [];
  const missing = [];
  for (const id of [...new Set(ids)]) ((await has(env, id)) ? held : missing).push(id);
  if (missing.length === 0) return { text: `모두 있습니다: ${held.join(', ')}`, code: 0 };
  return { text: missingText(missing, held), code: 1 };
}

async function set(env, words) {
  if (words.length !== 1) throw new KeysError(`거절: 키 이름 하나를 주세요. 값은 명령줄이 아니라 표준 입력으로 받습니다: ${storeLine('<id>')}`);
  const [id] = words;
  checkId(id);
  if (process.stdin.isTTY) throw new KeysError(`거절: 값은 클립보드에서 표준 입력으로 받습니다. 값을 직접 치지 않습니다. 이 줄을 쓰세요: ${storeLine(id)}`);
  if (env.SZ_KEYS_SECURITY) process.stderr.write(`sz-keys: SZ_KEYS_SECURITY 에 적힌 다른 security 를 씁니다: ${env.SZ_KEYS_SECURITY}\n`);
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  const value = raw.replace(/\r?\n$/, '');
  if (value.trim() === '') throw new KeysError(`거절: 들어온 값이 없습니다. 아무것도 넣지 않았습니다. 키 값을 복사했는지 보고 같은 줄을 다시 실행하세요. 이 세션의 명령 샌드박스가 클립보드를 막았을 수 있습니다: 그때는 같은 순서로 터미널 앱에서 합니다.`);
  // Copying the storing line puts it on the clipboard in the key's place.
  if (/\bpbpaste\b/.test(value) || /\bsz-keys\b/.test(value) || /\bsecret set\b/.test(value)) {
    throw new KeysError(`거절: 들어온 것은 키가 아니라 키를 넣는 줄입니다. 줄을 복사하면 클립보드의 키가 그 줄로 바뀝니다. 아무것도 넣지 않았습니다.\n이제 키 값을 복사한 뒤, 입력창에서 위 화살표(↑)로 같은 줄을 불러와 Enter 를 누르세요.`);
  }
  await store(env, id, value);
  return `키체인에 넣었습니다: ${id}. 값은 화면에 나오지 않았습니다.`;
}

/** Runs the command with the keys in its environment. Answers with its exit code. */
async function run(env, words) {
  const { bindings, command } = parseRun(words);
  const secrets = [];
  const missing = [];
  for (const binding of bindings) {
    const value = await read(env, binding.id);
    if (value === null) missing.push(binding.id);
    else secrets.push({ env: binding.env, value });
  }
  if (missing.length > 0) throw new KeysError(`없음: 명령을 시작하지 않았습니다.\n${missingText([...new Set(missing)], [])}`);
  const bytes = (text) => Buffer.from(text, 'utf8').toString('latin1');
  const forms = formsOf(secrets).map(({ env: name, form }) => ({ env: name, form: bytes(form) }));
  const child = spawn(command[0], command.slice(1), { stdio: ['inherit', 'pipe', 'pipe'], env: { ...env, ...Object.fromEntries(secrets.map((s) => [s.env, s.value])) } });
  // Whoever ends this process by the id they kept ends the command with it.
  const forward = (signal) => () => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    else process.exit(128 + constants.signals[signal]); // it ended, and something it started still holds the pipe
  };
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, forward(signal));
  // Whole lines are passed on, so that a value cut in two by the pipe is still found.
  const pass = (stream, out) =>
    new Promise((done) => {
      let held = '';
      stream.setEncoding('latin1'); // one character a byte: what is not UTF-8 is passed on as it came
      stream.on('data', (chunk) => {
        held += chunk;
        const cut = held.lastIndexOf('\n');
        if (cut >= 0) {
          out.write(hide(held.slice(0, cut + 1), forms), 'latin1');
          held = held.slice(cut + 1);
        }
      });
      stream.on('end', () => {
        if (held !== '') out.write(hide(held, forms), 'latin1');
        done();
      });
    });
  const [ended] = await Promise.all([
    new Promise((done, fail) => {
      child.once('error', (err) => fail(new KeysError(`실패: ${command[0]} 를 시작하지 못했습니다(${err.code ?? err.message}).`)));
      child.once('close', (code, signal) => done({ code, signal }));
    }),
    pass(child.stdout, process.stdout),
    pass(child.stderr, process.stderr),
  ]);
  return ended.code ?? (ended.signal ? 128 + (constants.signals[ended.signal] ?? 0) : 1);
}

async function main(argv, env) {
  const [command, ...rest] = argv;
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (command === 'run') return run(env, rest);
  let done;
  if (command === 'list') {
    if (rest.length > 0) throw new KeysError(`거절: sz-keys list 는 인자를 받지 않습니다. 이름을 주려면 sz-keys need <id>… 를 씁니다.`);
    done = { text: await list(env), code: 0 };
  } else if (command === 'need') done = await need(env, rest);
  else if (command === 'set') done = { text: await set(env, rest), code: 0 };
  else throw new KeysError(`거절: 모르는 명령입니다: ${command}\n${USAGE}`);
  process.stdout.write(`${done.text}\n`);
  return done.code;
}

function safeReal(path) {
  try {
    return realpathSync(resolve(path));
  } catch {
    return resolve(path);
  }
}

const invoked = process.argv[1] ? safeReal(process.argv[1]) : '';
const selfPath = safeReal(fileURLToPath(import.meta.url));
const binPath = safeReal(fileURLToPath(new URL('../bin/sz-keys', import.meta.url)));
if (invoked === selfPath || invoked === binPath) {
  // exitCode, not exit(): stdout to a pipe is written asynchronously on macOS and would be cut short.
  main(process.argv.slice(2), process.env).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(err instanceof KeysError ? `sz-keys: ${err.message}\n` : `sz-keys: 이 도구의 오류입니다: ${err?.stack ?? String(err)}\n`);
      process.exitCode = err instanceof KeysError ? err.code : 2;
    },
  );
}

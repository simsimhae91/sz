// `sz judge`: runs an independent judge in an isolated temporary copy of the project (APFS copy-on-write on macOS
// when the parent folder is on the same volume, falling back to a full copy). The judge sees the exact same
// `agents/judge.md` instructions and line ids, runs commands freely inside the copy without touching the project,
// and the engine writes the parsed verdict back into the real ledger through the shared validator.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ASKED, CANNOT, HELD_ENV, cannotWords, carryReads, readsOf, findRoot, judgeTargets, look, newestChange, renderDone, renderLeft, renderStatus, startJudgeMarker, append } from './core.mjs';
import { formatNotifyMiss, notifyCapped, retryUnnotifiedCapped } from './notify.mjs';
import { readVerdict, recordVerdict } from './verdict.mjs';
import { CODEX_ALONE, CODEX_FORCED, CODEX_LOGIN_RE, codexBin, codexHome, codexKnows, codexLogin, codexWords, parseCodexEvents, probeWrite, runCodex, withoutKeys } from '../tools/codex.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_BIN = join(HERE, '..', 'bin');
const JUDGE_MD_PATH = join(HERE, '..', 'agents', 'judge.md');

export const DEFAULT_RUNNER = 'codex';
export const DEFAULT_MODEL = 'gpt-6.2-sol';
export const LOW_EFFORT = 'low';
export const DEFAULT_EFFORT = 'medium';
export const HIGH_EFFORT = 'high';
const RUNNERS = ['codex'];
const TIMEOUT_MS = 1_800_000;
const OUTPUT_LIMIT = 2_000_000;
// Warn (non-blocking) if any watched file was modified within 5s before snapshotting: longer than APFS clone time,
// shorter than typical intervals after editing workers stop.
const ACTIVE_EDIT_WINDOW_MS = 5_000;
// Re-judge attachment caps: where/what/why match core.mjs (`foundRows` 200/600, `because` 160);
// per-line and total item caps bound prompt size when bundling multiple lines.
const REJUDGE_WHERE_MAX = 200;
const REJUDGE_WHAT_MAX = 600;
const REJUDGE_WHY_MAX = 160;
const REJUDGE_LINE_BLOCKS_MAX = 10;
const REJUDGE_TOTAL_BLOCKS_MAX = 20;

// A judge that cannot run the work cannot judge it: a server it starts in its copy has to answer it. Codex has one
// switch for the network, and what keeps that switch to this machine's own ports is the proxy beside it. A codex
// without the proxy would open the internet as well, so there the switch stays off.
const PROXY = 'network_proxy';
const OWN_PORTS = [
  '-c', 'sandbox_workspace_write.network_access=true',
  '-c', `features.${PROXY}={enabled=true,allow_local_binding=true,domains={"localhost"="allow","127.0.0.1"="allow","::1"="allow"}}`,
];

const USAGE = `쓰는 법: sz judge [<id> …] [--with codex] [--model <모델>] [--effort <단계>]
  --effort 는 모델이 받는 단계를 그대로 넘긴다(low, medium, high, xhigh, max …). 받지 않는 단계면 codex 가 되는 것을 말하고 끝난다.
  기본값: --with ${DEFAULT_RUNNER} --model ${DEFAULT_MODEL} --effort ${DEFAULT_EFFORT} (done: 권장 줄은 자동 ${LOW_EFFORT}, asked 와 주인이 다시 보라고 한 capped 줄은 자동 ${HIGH_EFFORT})
  프로젝트의 임시 사본(APFS copy-on-write)에서 독립 판정자를 실행하고 결과를 원본 장부에 적는다.
  유저의 ~/.codex/config.toml 과 rules 는 읽지 않으며 ChatGPT 구독 로그인으로만 실행한다(샌드박스 밖 실행 필요).
  종료 코드: 0 판정 통과(또는 할 줄 없음), 1 통과 못 함·실패, 2 인자 오류·거절, 3 명령 샌드박스에 막힘`;

const say = (text) => process.stdout.write(`${text}\n`);
const warn = (text) => process.stderr.write(`${text}\n`);

function isInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function readAsk(argv) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        with: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (err) {
    return { error: `인자를 읽지 못했다: ${err.message}\n${USAGE}` };
  }
  if (values.help) return { help: true };
  const runner = (values.with ?? DEFAULT_RUNNER).trim().toLowerCase();
  if (!RUNNERS.includes(runner)) return { error: `--with ${values.with}: 지금은 ${RUNNERS.join(', ')} 만 쓸 수 있다.` };
  const model = (values.model ?? DEFAULT_MODEL).trim();
  if (model === '') return { error: '--model 값이 비어 있다.' };
  const effort = values.effort === undefined ? null : values.effort.trim().toLowerCase();
  // Which levels there are is the model's to say, and a new model brings new ones. Only its shape is checked here.
  if (effort !== null && !/^[a-z]+$/.test(effort)) return { error: `--effort ${values.effort}: 단계 이름 한 낱말이어야 한다.` };
  const ids = [...new Set(positionals.map((id) => id.trim()).filter(Boolean))];
  return { runner, model, effort, ids };
}

/** Final gate (`asked`) and lines re-opened by the owner after hitting the look cap (`again`) default to high effort. */
function needsHigh(view, targets) {
  if (targets.some((line) => line.key === ASKED.key)) return true;
  const started = view.records.findLastIndex((record) => record.type === 'start');
  const ours = started >= 0 ? view.records.slice(started) : view.records;
  const retried = new Set(ours.filter((record) => record.type === 'again').map((record) => record.key));
  return targets.some((line) => retried.has(line.key));
}

function loginRefusal(bin, login) {
  const signIn = '`codex login`을 실행해 ChatGPT(이미 결제 중인 구독)로 로그인한 뒤 다시 실행하세요.';
  switch (login.method) {
    case 'missing':
      return `Codex CLI가 설치되어 있지 않습니다(실행할 \`${bin}\`이 없음). 판정은 실행하지 않았습니다. npm install -g @openai/codex로 설치하고 ${signIn}`;
    case 'none':
      return `codex가 로그인되어 있지 않습니다. 판정은 실행하지 않았습니다. ${signIn}`;
    case 'apikey':
      return `codex가 API 키로 로그인되어 있습니다. API 키 과금을 막기 위해 판정을 실행하지 않았습니다(로그인 상태는 건드리지 않았습니다). ${signIn}`;
    default:
      return `codex 로그인 방식을 확인하지 못했습니다(\`codex login status\` 출력: ${JSON.stringify(login.text.replace(/\s+/g, ' ').trim().slice(0, 200))}). ChatGPT 로그인에서만 실행합니다. ${signIn}`;
  }
}

function timeLimit(env) {
  const given = Number(env.SZ_JUDGE_TIMEOUT_MS);
  return Number.isInteger(given) && given > 0 ? given : TIMEOUT_MS;
}

// Files that hold a project's secrets by convention. Templates are written to be shared and stay as they are.
const ENV_FILE = /^(\.env(\..+)?|.+\.env(\..+)?|\.envrc(\..+)?|\.dev\.vars(\..+)?|\.flaskenv)$/i;
const ENV_TEMPLATE = /\.(example|sample|template|dist)$/i;
// `config.env.ts`, `process.env.d.ts`, `setup.env.md`: named after env, but the work itself. (`.env.js` does hold values.)
const ENV_SOURCE = /^[^.].*\.env\.(.+\.)?([cm]?[jt]sx?|vue|svelte|py|rb|php|go|rs|java|kt|swift|cs|mdx?|html?|css)$/i;
const isEnvFile = (name) => ENV_FILE.test(name) && !ENV_TEMPLATE.test(name) && !ENV_SOURCE.test(name);

/** Empties every env file in the copy and names them. `.git` and `node_modules` are not entered. */
function emptyEnvFiles(copyDir) {
  const emptied = [];
  const enter = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '.git' && entry.name !== 'node_modules') enter(path);
      } else if (isEnvFile(entry.name) && !statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
        emptied.push(relative(copyDir, path));
        // Removed first: a link would otherwise empty the file it points at, outside the copy.
        rmSync(path, { force: true });
        writeFileSync(path, '');
      }
    }
  };
  enter(copyDir);
  return emptied;
}

/** Creates an isolated copy of `root`, preferring APFS copy-on-write on the same volume. */
function makeCopy(root, env) {
  const realRoot = realpathSync(root);
  const custom = env.SZ_JUDGE_TMPDIR ? resolve(env.SZ_JUDGE_TMPDIR) : null;
  const bases = [...(custom && !isInside(realRoot, custom) ? [custom] : []), dirname(realRoot), tmpdir()];
  let stage = null;
  let lastErr = null;
  for (const base of bases) {
    try {
      stage = mkdtempSync(join(base, base === tmpdir() ? 'sz-judge-' : '.sz-judge-'));
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (!stage) throw new Error(`임시 폴더를 만들지 못했다: ${lastErr?.message ?? ''}`);
  const copyDir = join(stage, 'work');
  const scratchDir = join(stage, 'tmp');
  let cp = spawnSync('cp', ['-cR', realRoot, copyDir], { encoding: 'utf8' });
  if (cp.status !== 0) {
    rmSync(copyDir, { recursive: true, force: true });
    cp = spawnSync('cp', ['-R', realRoot, copyDir], { encoding: 'utf8' });
  }
  if (cp.status !== 0) {
    rmSync(stage, { recursive: true, force: true });
    throw new Error(`임시 사본을 만들지 못했다: ${(cp.stderr || cp.error?.message || '').trim()}`);
  }
  const heldFile = join(stage, 'held.json');
  let seen;
  let emptied;
  try {
    // The version judged is what this copy holds now, before anything is emptied and before the judge runs anything.
    carryReads(root, copyDir);
    seen = look(copyDir);
    writeFileSync(heldFile, JSON.stringify({ dir: copyDir, files: readsOf(copyDir) }));
    emptied = emptyEnvFiles(copyDir);
    mkdirSync(scratchDir, { recursive: true });
  } catch (err) {
    rmSync(stage, { recursive: true, force: true });
    throw new Error(`판정자에게 줄 사본을 갖추지 못해(버전을 재고 env 파일을 비우는 일) 판정을 실행하지 않았다: ${err.message}`);
  }
  return { stage, seen, emptied, heldFile, copyDir, scratchDir, lastMsgFile: join(stage, 'last.md') };
}

const clip = (text, max) => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

function priorFailSection(ids, view) {
  if (!view || !Array.isArray(view.records) || !Array.isArray(view.lines)) return null;
  const started = view.records.findLastIndex((record) => record.type === 'start');
  const ours = started >= 0 ? view.records.slice(started) : view.records;
  const entries = [];
  for (const id of ids) {
    if (id === ASKED.id) continue;
    const line = view.lines.find((one) => one.id === id);
    if (!line) continue;
    const fail = ours.findLast((record) => record.type === 'result' && record.key === line.key && record.by === 'judge' && record.result === 'fail');
    if (!fail) continue;
    const allBlocks = Array.isArray(fail.findings) ? fail.findings.filter((one) => one?.weight === 'blocks') : [];
    if (allBlocks.length === 0) continue;
    const kept = allBlocks.slice(-REJUDGE_LINE_BLOCKS_MAX);
    entries.push({
      id: line.id,
      failHash: String(fail.hash ?? ''),
      currentHash: String(line.hash ?? ''),
      t: String(fail.t ?? ''),
      why: clip(fail.why, REJUDGE_WHY_MAX),
      blocks: kept,
      dropped: allBlocks.length - kept.length,
    });
  }
  if (entries.length === 0) return null;

  // Trim oldest findings first when combined count across bundled lines exceeds the total cap.
  let total = entries.reduce((sum, entry) => sum + entry.blocks.length, 0);
  if (total > REJUDGE_TOTAL_BLOCKS_MAX) {
    const byAge = [...entries].sort((a, b) => a.t.localeCompare(b.t));
    for (const entry of byAge) {
      if (total <= REJUDGE_TOTAL_BLOCKS_MAX) break;
      const cut = Math.min(entry.blocks.length, total - REJUDGE_TOTAL_BLOCKS_MAX);
      entry.blocks = entry.blocks.slice(cut);
      entry.dropped += cut;
      total -= cut;
    }
  }
  const visible = entries.filter((entry) => entry.blocks.length > 0);
  if (visible.length === 0) return null;

  const lines = [
    'Re-judge focus (most recent prior judge fail per target line):',
    'First verify whether every prior `blocks` finding listed below is resolved and check for any new defect introduced by this revision. Do not run a broad unrelated scan for new edge cases on these lines.',
  ];
  for (const entry of visible) {
    const versionNote = entry.failHash !== entry.currentHash
      ? `prior fail @${entry.failHash}, current @${entry.currentHash} — version changed: first verify whether each finding still applies to the current version`
      : `prior fail @${entry.failHash}, same version`;
    lines.push(`- ${entry.id} (${versionNote})`);
    if (entry.why) lines.push(`  why: ${entry.why}`);
    if (entry.dropped > 0) lines.push(`  (${entry.dropped} older blocking finding(s) omitted; run \`sz status\` for the full list)`);
    for (const one of entry.blocks) {
      const place = one.where ? `${clip(one.where, REJUDGE_WHERE_MAX)} — ` : '';
      lines.push(`  - ${place}${clip(one.what, REJUDGE_WHAT_MAX)}`);
    }
  }
  return lines.join('\n');
}

/** What this sandbox opens and what it does not: a judge cannot know it, and finds out at the cost of the look. */
const SANDBOX = [
  "What this sandbox opens: this machine's own ports. Start the work's own server from this copy and open it on localhost, on a port nothing answers on yet; what already answers on this machine was not started from this copy, so it is neither what you judge nor yours to change.",
  // Seen 2026-12-23 on macOS: an app has to register with the system as it starts, this sandbox refuses it, and macOS
  // shows the owner a window for each one that dies of it. The shell is no app, but its other processes cannot register.
  ...(process.platform === 'darwin' ? ["No browser app starts here, whatever its flags: Google Chrome, Chromium and Playwright's WebKit die at once, and every try puts a crash window on the owner's screen. Do not start one. What starts is `chrome-headless-shell` (Playwright keeps it under `~/Library/Caches/ms-playwright`), with `--single-process --no-zygote --no-sandbox`."] : []),
  "What it does not open: the internet, an app's own window, and anything that needs permission to leave the sandbox. A line that can only be looked at through one of these is `cannot`, saying which.",
].join(' ');

export function promptFor(ids, view, { emptied = [], ports = false } = {}) {
  const body = readFileSync(JUDGE_MD_PATH, 'utf8').replace(/^---[\s\S]*?---\r?\n/, '').trim();
  const label = ids.length === 1 ? 'this line id' : 'these line ids';
  const focus = priorFailSection(ids, view);
  return [
    body,
    '---',
    `Look at ${label} only: ${ids.join(', ')}`,
    ...(focus ? [focus] : []),
    'You are already running inside an isolated disposable copy of the project; nothing you write here changes the real project, so do not copy the whole project again. Put any extra scratch files, screenshots, or notes under `$TMPDIR` (never hardcoded `/tmp` or `/private/tmp`); everything under this run directory is removed automatically when you finish.',
    ...(ports ? [SANDBOX] : []),
    ...(emptied.length > 0 ? [`These env files were emptied on purpose in this copy, because they may hold secrets: ${emptied.join(', ')}. Their being empty is not a finding, and you do not look for their contents elsewhere. If a line cannot be looked at without them, its result is \`cannot\`, saying so.`] : []),
  ].join('\n\n') + '\n';
}

const RESULT_LABEL = { pass: '통과', fail: '통과 못 함', cannot: '확인 못 함' };

/** Runs `sz judge` and returns the process exit code (0, 1, 2, or 3). */
export async function judge(argv, env = process.env) {
  const ask = readAsk(argv);
  if (ask.help) {
    say(USAGE);
    return 0;
  }
  if (ask.error) {
    warn(`sz judge: ${ask.error}`);
    return 2;
  }
  const root = findRoot(process.cwd());
  if (!root) {
    warn('이 폴더에는 시작한 절차가 없다.');
    return 2;
  }
  const view = look(root);
  if (!view.open) {
    say(renderStatus(view));
    return 0;
  }
  if (view.errors.length > 0) {
    say(renderLeft(view));
    return 1;
  }
  const retry = await retryUnnotifiedCapped(root, view, env);
  if (retry?.missed) warn(formatNotifyMiss(retry.missed));

  const named = [];
  for (const id of ask.ids) {
    const line = id === ASKED.id ? view.asked : view.lines.find((one) => one.id === id);
    if (!line) {
      warn(`그런 줄이 없다: ${id}`);
      return 2;
    }
    if (line.kind !== 'judge') {
      warn(`judge 는 judge 줄만 본다: ${line.id}(${line.kind})`);
      return 2;
    }
    named.push(line);
  }
  const skippedCannot = named.length === 0 ? view.blocking.filter((line) => line.kind === 'judge' && line.who === CANNOT) : [];
  if (skippedCannot.length > 0) {
    warn(`확인 못 함(cannot)이라 제외한 줄: ${skippedCannot.map((line) => line.id).join(', ')} — 환경을 고쳐 \`sz judge <id>\` 로 다시 보거나 \`sz:judge\` 폴백 또는 \`sz answer yes <id>\` 를 사용한다`);
  }
  const { targets, refusal } = judgeTargets(view, named);
  if (refusal) {
    warn(`sz judge: ${refusal}`);
    return 2;
  }
  if (targets.length === 0) {
    say('판정을 기다리는 judge 줄이 없다.');
    return 0;
  }

  const limit = timeLimit(env);
  const marker = startJudgeMarker(root, targets, limit, env);
  let removeCopy = () => {};
  let codexOwnsSignals = false;
  const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const onSignal = (signal) => {
    if (codexOwnsSignals) return;
    removeCopy();
    marker.remove();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  for (const sig of SIGNALS) process.on(sig, onSignal);
  process.on('exit', marker.remove);
  try {
    const bin = codexBin(env);
    const cleanEnv = withoutKeys(env);
    const runEnv = { ...cleanEnv, PATH: env.PATH ? `${PLUGIN_BIN}:${env.PATH}` : PLUGIN_BIN };
    const login = await codexLogin(bin, runEnv);
    if (login.method !== 'chatgpt') {
      warn(`sz judge: ${loginRefusal(bin, login)}`);
      return 1;
    }

    const home = codexHome(runEnv);
    const homeCheck = probeWrite(home, { create: false, prefix: '.sz-judge-' });
    if (!homeCheck.ok) {
      const how = homeCheck.sandboxed
        ? '세션의 명령 샌드박스 밖에서 다시 실행하세요(Bash 호출에 dangerouslyDisableSandbox: true).'
        : `세션의 명령 샌드박스 안에서 실행했다면 밖에서 다시 실행하세요(Bash 호출에 dangerouslyDisableSandbox: true). 샌드박스 밖이었다면 이 사용자가 ${home}에 쓸 수 있어야 합니다.`;
      warn(`sz judge: codex가 ${home}에 쓰는데, 이 명령은 그곳에 쓸 수 없습니다(${homeCheck.err.code ?? homeCheck.err.message}). 판정은 실행하지 않았습니다. ${how}`);
      return homeCheck.sandboxed ? 3 : 1;
    }

    const ports = codexKnows(bin, runEnv, PROXY);
    if (!ports) warn(`주의: 이 codex 에는 ${PROXY} 가 없어 판정자의 샌드박스가 로컬 포트를 열지 못한다. 서버를 띄워야 보이는 줄은 확인 못 함이 될 수 있다. codex 를 최신으로 올리면 열린다.`);

    const targetFiles = [...new Set(targets.flatMap((line) => line.files ?? []))];
    const recent = newestChange(root, targetFiles);
    if (recent.file && recent.at > 0 && Date.now() - recent.at <= ACTIVE_EDIT_WINDOW_MS) {
      warn(`주의: 방금 바뀐 파일이 있다(${recent.file}). 다른 일꾼이 편집 중이면 판정이 LATE 로 버려진다.`);
    }
    let staged;
    try {
      staged = makeCopy(root, env);
    } catch (err) {
      warn(`sz judge: ${err.message}`);
      return 1;
    }
    const effort = ask.effort ?? (needsHigh(view, targets) ? HIGH_EFFORT : targets.every((line) => line.force === 'done') ? LOW_EFFORT : DEFAULT_EFFORT);
    removeCopy = () => rmSync(staged.stage, { recursive: true, force: true });
    const cleanup = () => {
      removeCopy();
      marker.remove();
    };
    const targetIds = targets.map((line) => line.id);
    if (staged.emptied.length > 0) warn(`판정자의 사본에서 비운 파일: ${staged.emptied.join(', ')} (원본은 그대로다)`);
    const prompt = promptFor(targetIds, view, { emptied: staged.emptied, ports });
    const began = new Date().toISOString();
    const started = Date.now();
    let ran;
    let lastMsg = '';
    try {
      const args = [
        'exec',
        ...CODEX_ALONE,
        ...CODEX_FORCED,
        '-m', ask.model,
        '-c', `model_reasoning_effort="${effort}"`,
        '--ephemeral',
        '--skip-git-repo-check',
        '-s', 'workspace-write',
        // Nobody is there to give permission: codex refuses every request, and a judge that knows it does not ask.
        '-c', 'approval_policy="never"',
        // Whoever made the work wrote its AGENTS.md too: the judge reads it as a file, not as its own instructions.
        '-c', 'project_doc_max_bytes=0',
        ...(ports ? OWN_PORTS : []),
        '-C', staged.copyDir,
        '--add-dir', staged.scratchDir,
        '--json',
        '-o', staged.lastMsgFile,
        '-',
      ];
      const judgeEnv = { ...runEnv, TMPDIR: staged.scratchDir, TMP: staged.scratchDir, TEMP: staged.scratchDir, [HELD_ENV]: staged.heldFile };
      codexOwnsSignals = true;
      ran = await runCodex(bin, args, { cwd: staged.copyDir, input: prompt, env: judgeEnv, timeoutMs: limit, cleanup, outputLimit: OUTPUT_LIMIT });
      codexOwnsSignals = false;
      if (existsSync(staged.lastMsgFile)) {
        try {
          lastMsg = readFileSync(staged.lastMsgFile, 'utf8');
        } catch {
          lastMsg = '';
        }
      }
    } finally {
      codexOwnsSignals = false;
      removeCopy();
    }

    const seconds = Math.round((Date.now() - started) / 1000);
    const events = parseCodexEvents(ran.out);
    const message = lastMsg.trim() !== '' ? lastMsg : events.said;
    const verdict = readVerdict(message);
    const words = codexWords(ran.out);
    const said = words ? `\ncodex의 마지막 말:\n${words}` : '';
    const loginHint = CODEX_LOGIN_RE.test(ran.out) ? '\nChatGPT 로그인에서만 실행합니다. `codex login`을 실행해 ChatGPT로 로그인하세요.' : '';

    if (ran.timedOut) {
      const sofar = events.told.length > 0 ? `\n판정자가 그때까지 한 말(판정이 아니다):\n${events.told.join('\n')}` : said;
      warn(`sz judge: codex가 ${Math.round(limit / 1000)}초 안에 끝나지 않아 중단했습니다. 장부에 아무것도 적지 않았습니다.${sofar}`);
      return 1;
    }
    if (!verdict) {
      const detail = ran.code !== 0
        ? `codex가 판정 없이 끝났습니다(${ran.code === null ? (ran.signal ?? '종료 코드 없음') : `종료 코드 ${ran.code}`}, ${seconds}초).`
        : `codex의 마지막 말에서 판정 json 블록을 읽지 못했습니다(${seconds}초).`;
      warn(`sz judge: ${detail} 장부에 아무것도 적지 않았습니다.${said}${loginHint}`);
      return 1;
    }

    const fresh = look(root);
    if (!fresh.open) {
      warn('sz judge: 판정이 도는 동안 일이 닫혔다. 장부에 적지 않았다.');
      return 1;
    }
    const { recorded, wrong, newlyCapped } = recordVerdict({
      root,
      view: fresh,
      verdict,
      began,
      seen: new Map([...staged.seen.lines.map((line) => [line.key, line.hash]), [ASKED.key, staged.seen.asked.at]]),
      agent: null,
      from: null,
      extra: { runner: ask.runner, model: ask.model, effort, began, commands: events.commands, ...(events.usage ? { usage: events.usage } : {}) },
      // Codex has ended and cannot be asked to write it better: what it found is kept in the shape it came in.
      allowOdd: true,
      allowEmptyFail: true,
      includeAgent: false,
    });

    for (const row of recorded) {
      const blocks = (row.findings ?? []).filter((f) => f.weight === 'blocks');
      const noted = (row.findings ?? []).filter((f) => f.weight === 'noted');
      const counts = [blocks.length > 0 ? `막는 것 ${blocks.length}` : '', noted.length > 0 ? `넘긴 것 ${noted.length}` : ''].filter(Boolean).join(' · ');
      const lateTag = row.late ? ' · 이전 버전' : '';
      say(`${RESULT_LABEL[row.result] ?? row.result} · ${row.id} · codex(${ask.model}, ${effort}, ${seconds}초, 명령 ${events.commands}회)${lateTag}${counts ? ` · ${counts}` : ''}${row.why ? ` — ${row.why}` : ''}`);
      for (const one of blocks) say(`    [막는 것] ${one.where ? `${one.where} — ` : ''}${one.what}`);
      for (const one of noted) say(`    [넘긴 것] ${one.where ? `${one.where} — ` : ''}${one.what}`);
      if (row.result === 'cannot') say(`    ${cannotWords(row.id, row.runner)}`);
    }
    if (wrong.length > 0) warn(`sz judge: ${wrong.join('\n')}`);
    const unanswered = targetIds.filter((id) => !recorded.some((row) => row.id === id));
    if (unanswered.length > 0) warn(`sz judge: 보라고 한 줄 가운데 판정이 기록되지 않은 것이 있다(${seconds}초): ${unanswered.join(', ')}. 그 줄은 보기 전 그대로다.`);
    if (recorded.length === 0) return 1;

    const after = look(root);
    if (newlyCapped.length > 0) {
      const notified = await notifyCapped(root, after, newlyCapped, env);
      if (notified?.missed) warn(formatNotifyMiss(notified.missed));
    }
    if (after.status === 'done') {
      append(root, { type: 'done' });
      say(renderDone(after));
      return 0;
    }
    return unanswered.length === 0 && recorded.every((row) => row.result === 'pass' && !row.late) ? 0 : 1;
  } finally {
    for (const sig of SIGNALS) process.off(sig, onSignal);
    process.off('exit', marker.remove);
    marker.remove();
  }
}

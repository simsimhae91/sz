// ntfy notifications when a blocking judge line hits its five-fail cap, plus `sz wait` for receiving
// the owner's `yes` / `no` reply from a separate reply topic. Uses only Node 22 built-ins (`fetch`,
// `AbortSignal.timeout`, `AbortSignal.any`) and reads Keychain secrets via `tools/keys.mjs` (`readKey`).
//
// Token comes ONLY from Keychain `notify/ntfy/token` (never an environment variable), and is never
// printed, logged, written to the ledger, or embedded in ntfy Action headers.

import { createHash } from 'node:crypto';
import { watch } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ASKED, append, findRoot, look, newestChange, renderStatus } from './core.mjs';
import { KeysError, readKey } from '../tools/keys.mjs';

const DEFAULT_SERVER = 'https://ntfy.sh';
const KEY_TIMEOUT_MS = 2_000;
const SEND_TIMEOUT_MS = 5_000;
const DEFAULT_WAIT_TIMEOUT_S = 1_800;
const LOCAL_POLL_MS = 3_000;
const CLOCK_SKEW_MS = 2_000;
const MAX_BLOCKS_IN_ALERT = 5;
// Streaming reconnect backoff: starts at 1s for quick recovery from transient proxy/ntfy EOFs,
// doubles up to 5s cap on sustained outages to avoid hammering the server.
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 5_000;

// Exit codes for `sz wait`:
//   0 resolved (ntfy reply applied or resolved locally via `sz answer`)
//   1 reply refused (files changed after notification, missing files, stale timestamp, or network failure)
//   2 usage error, no pending notified capped line, or missing `notify/ntfy/reply-topic`
//   3 Keychain unreachable (run in terminal outside command sandbox)
//   4 timed out or `--once` poll found no matching reply
export const WAIT_EXIT_TIMEOUT = 4;

const WAIT_USAGE = `쓰는 법: sz wait [<id> …] [--timeout <초>] [--once]
  5회 실패 알림(notified)이 나간 막는 judge 줄의 ntfy 답장(<nonce> yes|no [메모])을 기다려 장부에 반영한다.
  터미널(명령 샌드박스 밖)에서 실행한다.
  옵션: --timeout <초> (기본 ${DEFAULT_WAIT_TIMEOUT_S}초), --once (즉시 1회 폴링 후 종료)
  종료 코드: 0 해소(답장 반영 또는 로컬 처리), 1 답장 거절·네트워크 오류, 2 인자·대상·설정 없음, 3 키체인 접근 거부, ${WAIT_EXIT_TIMEOUT} 타임아웃·무응답`;

const say = (text) => process.stdout.write(`${text}\n`);
const warn = (text) => process.stderr.write(`${text}\n`);

const clip = (text, max) => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const normalizeServer = (value) => {
  const clean = String(value ?? '').trim().replace(/\/+$/, '');
  return clean || DEFAULT_SERVER;
};

function remainingBudget(deadlineMs, capMs) {
  if (deadlineMs == null) return capMs;
  const left = deadlineMs - Date.now();
  return left <= 0 ? 0 : Math.min(capMs, left);
}

/** Distinguishes item-not-found (`ok: true, value: null`) from Keychain errors (`ok: false, err`). */
async function readKeyStatus(env, id, timeoutMs = KEY_TIMEOUT_MS) {
  try {
    const value = await readKey(env, id, timeoutMs);
    const clean = typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
    return { ok: true, value: clean, err: null };
  } catch (err) {
    return { ok: false, value: null, err };
  }
}

/**
 * Reads outbound ntfy config without falling back to public `ntfy.sh` or unauthenticated delivery
 * when Keychain access fails. Returns `{ config, reason, detail }`.
 */
async function loadSendConfig(env = process.env, { deadlineMs = null, signal = null } = {}) {
  if (env.SZ_NTFY_DISABLE === '1') return { config: null, reason: 'disabled', detail: null };
  const budget1 = remainingBudget(deadlineMs, KEY_TIMEOUT_MS);
  if (signal?.aborted || budget1 <= 0) {
    return { config: null, reason: 'send-failed', detail: '알림 제한 시간 안에 설정을 읽지 못했다.' };
  }
  const envTopic = typeof env.SZ_NTFY_TOPIC === 'string' ? env.SZ_NTFY_TOPIC.trim() : '';
  let topic = envTopic;
  if (!topic) {
    const topicRes = await readKeyStatus(env, 'notify/ntfy/topic', budget1);
    if (!topicRes.ok) {
      return { config: null, reason: 'keychain-unreachable', detail: '키체인에 접근할 수 없어 ntfy 알림을 보내지 못했다(명령 샌드박스 밖에서 실행 필요).' };
    }
    topic = topicRes.value;
  }
  if (!topic) {
    const budgetReply = remainingBudget(deadlineMs, KEY_TIMEOUT_MS);
    if (!signal?.aborted && budgetReply > 0) {
      const replyRes = await readKeyStatus(env, 'notify/ntfy/reply-topic', budgetReply);
      if (!replyRes.ok) {
        return { config: null, reason: 'keychain-unreachable', detail: '키체인에 접근할 수 없어 ntfy 알림을 보내지 못했다(명령 샌드박스 밖에서 실행 필요).' };
      }
      if (replyRes.value) {
        return { config: null, reason: 'no-topic', detail: '키체인에 notify/ntfy/reply-topic 은 있으나 notify/ntfy/topic 이 없어 ntfy 알림을 보내지 못했다.' };
      }
    }
    return { config: null, reason: 'no-topic', detail: null };
  }
  const budget2 = remainingBudget(deadlineMs, KEY_TIMEOUT_MS);
  if (signal?.aborted || budget2 <= 0) {
    return { config: null, reason: 'send-failed', detail: '알림 제한 시간 안에 설정을 읽지 못했다.' };
  }
  const [serverRes, replyRes, tokenRes] = await Promise.all([
    readKeyStatus(env, 'notify/ntfy/server', budget2),
    readKeyStatus(env, 'notify/ntfy/reply-topic', budget2),
    readKeyStatus(env, 'notify/ntfy/token', budget2),
  ]);
  if (!serverRes.ok || !tokenRes.ok || !replyRes.ok) {
    return { config: null, reason: 'keychain-unreachable', detail: '키체인에 접근할 수 없어 ntfy 알림을 보내지 못했다(명령 샌드박스 밖에서 실행 필요).' };
  }
  return {
    config: { server: normalizeServer(serverRes.value), topic, replyTopic: replyRes.value, token: tokenRes.value },
    reason: null,
    detail: null,
  };
}

function workRecords(view) {
  const started = view.records.findLastIndex((record) => record.type === 'start');
  return started >= 0 ? view.records.slice(started) : [];
}

function epochRecords(ours, key) {
  let resetAt = -1;
  for (let i = 0; i < ours.length; i += 1) {
    const r = ours[i];
    if (r.key !== key) continue;
    if (r.type === 'again' || (r.type === 'result' && r.by === 'owner' && r.result === 'pass')) resetAt = i;
  }
  return ours.slice(resetAt + 1);
}

/** Counts cap-epoch resets (`again` or owner `pass`) for `key` across the entire current work. */
export function epochIndexOf(ours, key) {
  let count = 0;
  for (const r of ours) {
    if (r.key !== key) continue;
    if (r.type === 'again' || (r.type === 'result' && r.by === 'owner' && r.result === 'pass')) count += 1;
  }
  return count;
}

/** Deterministic 8-char lowercase hex nonce derived from non-secret line identity, version hash, and epoch index. */
export function computeNonce(lineKey, id, hash, epochIndex) {
  return createHash('sha256').update(`${lineKey}\0${id}\0${hash}\0${epochIndex}`).digest('hex').slice(0, 8);
}

function lineHashOf(line) {
  return line.key === ASKED.key ? line.at : line.hash;
}

function consumedNonces(ours) {
  return new Set(
    ours.filter((r) => (r.type === 'result' || r.type === 'again') && typeof r.nonce === 'string').map((r) => r.nonce),
  );
}

function hasNotifiedInEpoch(view, key, id) {
  const ours = workRecords(view);
  const epoch = epochRecords(ours, key);
  return epoch.some((r) => r.type === 'notified' && r.key === key && r.id === id);
}

function notifiedRecordsInEpoch(view, line) {
  const ours = workRecords(view);
  const epoch = epochRecords(ours, line.key);
  const consumed = consumedNonces(ours);
  return epoch.filter((r) => r.type === 'notified' && r.key === line.key && r.id === line.id && typeof r.nonce === 'string' && !consumed.has(r.nonce));
}

export function formatNotifyMiss(missed) {
  if (!missed?.detail) return '';
  return `sz notify: ${missed.detail}`;
}

function recordNotifyMiss(root, view, reason, detail) {
  if (!reason || !detail) return null;
  const ours = workRecords(view);
  if (ours.some((r) => r.type === 'notify-miss' && r.reason === reason)) return null;
  try {
    append(root, { type: 'notify-miss', sig: view.sig ?? null, reason });
  } catch {
    // fail-open
  }
  return { reason, detail };
}

function formatAlertBody(line, hash, nonce) {
  const findings = Array.isArray((line.valid ?? line.last)?.findings) ? (line.valid ?? line.last).findings : [];
  const blocks = findings.filter((one) => one?.weight === 'blocks').slice(0, MAX_BLOCKS_IN_ALERT);
  const out = [
    `${line.id} @${hash}`,
    line.text,
  ];
  if (blocks.length > 0) {
    out.push('', `막는 것 (${blocks.length}건):`);
    for (const one of blocks) {
      const place = one.where ? `${clip(one.where, 120)} — ` : '';
      out.push(`- ${place}${clip(one.what, 240)}`);
    }
  } else if (line.key === ASKED.key && Array.isArray(line.last?.items)) {
    const absent = line.last.items.filter((item) => item?.result === 'absent').slice(0, MAX_BLOCKS_IN_ALERT);
    if (absent.length > 0) {
      out.push('', `빠진 항목 (${absent.length}건):`);
      for (const item of absent) out.push(`- ${clip(item.item, 200)}`);
    }
  }
  out.push('', `nonce: ${nonce}`, `답장: ${nonce} yes [메모] 또는 ${nonce} no [메모]`);
  return out.join('\n');
}

async function publishNtfy(config, payload, { deadlineMs = null, signal = null } = {}) {
  const budget = remainingBudget(deadlineMs, SEND_TIMEOUT_MS);
  if (signal?.aborted || budget <= 0) {
    const err = new Error('notify deadline exceeded');
    err.name = 'AbortError';
    throw err;
  }
  const timeoutSignal = AbortSignal.timeout(budget);
  const fetchSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
  const url = `${config.server}/`;
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    ...(config.token ? { Authorization: `Bearer ${config.token}` } : {}),
  };
  return fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ topic: config.topic, ...payload }),
    signal: fetchSignal,
  });
}

/**
 * Sends ntfy alerts for blocking judge lines that reached their five-fail cap.
 * Always fails open: Keychain, network, non-2xx, and ledger errors are swallowed so hooks never break.
 * Only writes a `notified` ledger row after a 2xx response. Returns `{ sent, missed }`.
 */
export async function notifyCapped(root, view, candidates, env = process.env, opts = {}) {
  try {
    if (!Array.isArray(candidates) || candidates.length === 0) return { sent: [], missed: null };
    if (env.SZ_NTFY_DISABLE === '1') return { sent: [], missed: null };

    const initial = look(root);
    if (!initial.open) return { sent: [], missed: null };
    const hasEligible = candidates.some((item) => {
      const line = item.key === ASKED.key ? initial.asked : initial.lines.find((one) => one.key === item.key || one.id === item.id);
      return Boolean(line && line.blocks && line.capped && !hasNotifiedInEpoch(initial, line.key, line.id));
    });
    if (!hasEligible) return { sent: [], missed: null };

    const loaded = await loadSendConfig(env, opts);
    if (!loaded.config) {
      if (loaded.reason === 'disabled' || (loaded.reason === 'no-topic' && !loaded.detail)) {
        return { sent: [], missed: null };
      }
      const missed = recordNotifyMiss(root, initial, loaded.reason, loaded.detail);
      return { sent: [], missed };
    }
    const { config } = loaded;
    const sent = [];
    let firstMiss = null;

    for (const item of candidates) {
      if (opts.signal?.aborted || (opts.deadlineMs != null && Date.now() >= opts.deadlineMs)) {
        firstMiss ??= recordNotifyMiss(root, look(root), 'send-failed', '알림 제한 시간을 넘어 ntfy 알림을 보내지 못했다.');
        break;
      }
      const fresh = look(root);
      if (!fresh.open) break;
      const line = item.key === ASKED.key ? fresh.asked : fresh.lines.find((one) => one.key === item.key || one.id === item.id);
      if (!line || !line.blocks || !line.capped) continue;
      const hash = lineHashOf(line);
      if (hasNotifiedInEpoch(fresh, line.key, line.id)) continue;

      const ours = workRecords(fresh);
      const epochIndex = epochIndexOf(ours, line.key);
      const nonce = computeNonce(line.key, line.id, hash, epochIndex);
      const payload = {
        title: `[sz] ${fresh.life.name} · ${line.id} 5회 실패`,
        message: formatAlertBody(line, hash, nonce),
        // 1-tap HTTP actions are emitted only when reply-topic is set and no Bearer token is used
        // (authenticated servers must not carry tokens in plaintext action headers).
        ...(config.replyTopic && !config.token ? {
          actions: [
            {
              action: 'http',
              label: '이대로 넘김 (yes)',
              url: `${config.server}/${encodeURIComponent(config.replyTopic)}`,
              method: 'POST',
              body: `${nonce} yes`,
              clear: true,
            },
            {
              action: 'http',
              label: '더 보기 (no)',
              url: `${config.server}/${encodeURIComponent(config.replyTopic)}`,
              method: 'POST',
              body: `${nonce} no`,
              clear: true,
            },
          ],
        } : {}),
      };
      let res;
      try {
        res = await publishNtfy(config, payload, opts);
      } catch {
        firstMiss ??= recordNotifyMiss(root, fresh, 'send-failed', 'ntfy 서버에 연결하지 못해 알림을 보내지 못했다.');
        continue;
      }
      if (!res?.ok) {
        firstMiss ??= recordNotifyMiss(root, fresh, 'not-2xx', `ntfy 서버가 오류 응답을 돌려줘 알림을 보내지 못했다(HTTP ${res?.status ?? 'unknown'}).`);
        continue;
      }
      try {
        const row = append(root, { type: 'notified', key: line.key, id: line.id, hash, nonce, channel: 'ntfy' });
        sent.push(row);
      } catch {
        // fail-open
      }
    }
    return { sent, missed: firstMiss };
  } catch {
    return { sent: [], missed: null };
  }
}

/** Retries outbound alerts for any currently capped blocking line that has no `notified` row in its current cap epoch. */
export async function retryUnnotifiedCapped(root, view, env = process.env, opts = {}) {
  try {
    if (!view?.open) return { sent: [], missed: null };
    const pending = [...view.lines, view.asked]
      .filter((line) => line.kind === 'judge' && line.blocks && line.capped && !hasNotifiedInEpoch(view, line.key, line.id))
      .map((line) => ({ id: line.id, key: line.key, hash: lineHashOf(line) }));
    if (pending.length === 0) return { sent: [], missed: null };
    return await notifyCapped(root, view, pending, env, opts);
  } catch {
    return { sent: [], missed: null };
  }
}

function parseWaitArgs(argv) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        timeout: { type: 'string' },
        once: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (err) {
    return { error: `인자를 읽지 못했다: ${err.message}\n${WAIT_USAGE}` };
  }
  if (values.help) return { help: true };
  let timeoutSec = DEFAULT_WAIT_TIMEOUT_S;
  if (values.timeout !== undefined) {
    const parsed = Number(values.timeout);
    if (!Number.isFinite(parsed) || parsed <= 0) return { error: `--timeout 값은 0보다 큰 초여야 한다: ${values.timeout}` };
    timeoutSec = parsed;
  }
  const ids = [...new Set(positionals.map((id) => id.trim()).filter(Boolean))];
  return { ids, timeoutSec, once: Boolean(values.once) };
}

function parseReplyMessage(text) {
  const match = /^\s*([0-9a-f]{8})\s+(yes|no)(?:\s+([\s\S]+))?$/i.exec(String(text ?? '').trim());
  if (!match) return null;
  return { nonce: match[1].toLowerCase(), word: match[2].toLowerCase(), memo: (match[3] ?? '').trim() };
}

async function sendRefusalNotice(config, lineId, nonce, detail) {
  if (!config.topic) return;
  try {
    await publishNtfy(config, {
      title: `[sz] ${lineId} 반영 거절`,
      message: `파일이 바뀌어 반영하지 못함 (${lineId}, nonce ${nonce}). ${detail}`,
    });
  } catch {
    // swallow notice failure
  }
}

async function applyReply({ root, target, parsed, msgTimeSec, config, closeIfDone }) {
  const fresh = look(root);
  if (!fresh.open) return { status: 'ignored' };
  const ours = workRecords(fresh);
  if (ours.some((r) => (r.type === 'result' || r.type === 'again') && r.nonce === parsed.nonce)) {
    return { status: 'consumed' };
  }
  const line = target.key === ASKED.key ? fresh.asked : fresh.lines.find((one) => one.key === target.key);
  if (!line || !line.capped) return { status: 'local' };

  const receivedAtMs = Number.isFinite(msgTimeSec) ? msgTimeSec * 1000 : Date.now();
  const saidAt = new Date(receivedAtMs).toISOString();
  if (line.last?.by === 'judge') {
    const lastSecMs = Math.floor(Date.parse(line.last.t) / 1000) * 1000;
    if (Number.isFinite(lastSecMs) && receivedAtMs + CLOCK_SKEW_MS < lastSecMs) {
      return { status: 'ignored' };
    }
  }

  const words = parsed.memo
    ? `[${line.id}] ${parsed.word} — ${parsed.memo}`
    : parsed.word === 'yes'
      ? `[${line.id}] 이대로 넘김 (ntfy)`
      : `[${line.id}] 더 보기 (ntfy)`;

  if (parsed.word === 'yes') {
    if (line.files.length === 0) {
      warn(`sz wait: ${line.id}: 주인이 볼 것이 아직 없다.`);
      await sendRefusalNotice(config, line.id, parsed.nonce, '대상 파일이 없습니다.');
      return { status: 'refused' };
    }
    const currentHash = lineHashOf(line);
    const changed = newestChange(root, line.files);
    const notifiedMs = Date.parse(target.notifiedAt);
    const fileChanged = Boolean(target.staleEpoch)
      || currentHash !== target.hash
      || (Number.isFinite(notifiedMs) && changed.at > notifiedMs)
      || changed.at > receivedAtMs + CLOCK_SKEW_MS;
    if (fileChanged) {
      const detail = changed.file ? `${changed.file} 이 바뀌었다.` : '대상 파일이 바뀌었다.';
      warn(`sz wait: ${line.id}: 알림 뒤에 ${detail} 장부에 통과를 적지 않았다.`);
      await sendRefusalNotice(config, line.id, parsed.nonce, detail);
      return { status: 'refused' };
    }
  }

  // Final re-read guard right before append to prevent duplicate writes.
  const latest = workRecords(look(root));
  if (latest.some((r) => (r.type === 'result' || r.type === 'again') && r.nonce === parsed.nonce)) {
    return { status: 'consumed' };
  }

  // Only owner-typed memos become `said` rows so 1-tap buttons leave `asked` wordsHash untouched,
  // while memo instructions remain visible to `sz status` and subsequent judges.
  if (parsed.memo !== '') {
    append(root, { type: 'said', text: words, heardAt: saidAt, source: 'ntfy', nonce: parsed.nonce });
  }

  if (parsed.word === 'no') {
    append(root, { type: 'again', key: line.key, id: line.id, words, saidAt, source: 'ntfy', nonce: parsed.nonce });
  } else {
    const passHash = line.key === ASKED.key && parsed.memo !== '' ? look(root).asked.hash : line.hash;
    const found = (line.valid ?? line.last)?.findings;
    append(root, {
      type: 'result',
      key: line.key,
      id: line.id,
      kind: 'judge',
      result: 'pass',
      hash: passHash,
      by: 'owner',
      words,
      saidAt,
      source: 'ntfy',
      nonce: parsed.nonce,
      ...(Array.isArray(found) ? { findings: found } : {}),
      ...(line.key === ASKED.key ? { items: line.last?.items ?? [], saw: line.last?.saw ?? [] } : {}),
    });
  }

  say(`ntfy 답장 반영 · ${line.id} · ${parsed.word} (${words})`);
  const after = closeIfDone ? closeIfDone(root) : look(root);
  if (!after.closed) say(renderStatus(after));
  return { status: 'applied' };
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) return resolve();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function keyErrorExit(res) {
  const err = res.err;
  if (err instanceof KeysError && err.code === 3) {
    warn(`sz wait: ${err.message}\n터미널(명령 샌드박스 밖)에서 다시 실행하세요.`);
    return 3;
  }
  if (err instanceof KeysError) {
    warn(`sz wait: ${err.message}`);
    return 2;
  }
  warn(`sz wait: ${err?.message ?? '키체인을 읽지 못했다.'}`);
  return 3;
}

/** Runs `sz wait [<id> …] [--timeout <초>] [--once]` and returns its process exit code. */
export async function wait(argv, { env = process.env, closeIfDone = null } = {}) {
  const ask = parseWaitArgs(argv);
  if (ask.help) {
    say(WAIT_USAGE);
    return 0;
  }
  if (ask.error) {
    warn(`sz wait: ${ask.error}`);
    return 2;
  }
  const root = findRoot(process.cwd());
  if (!root) {
    warn('이 폴더에는 시작한 절차가 없다.');
    return 2;
  }
  const view = look(root);
  if (!view.open) {
    warn('진행 중인 일이 없다.');
    return 2;
  }

  const allPending = [];
  for (const line of [...view.lines, view.asked]) {
    if (line.kind !== 'judge' || !line.blocks || !line.capped) continue;
    const rows = notifiedRecordsInEpoch(view, line);
    for (const notified of rows) {
      allPending.push({ id: line.id, key: line.key, hash: notified.hash, nonce: notified.nonce, notifiedAt: notified.t });
    }
  }

  let targets;
  if (ask.ids.length === 0) {
    if (allPending.length === 0) {
      warn('sz wait: 알림이 나간 대기 중인 5회 실패 judge 줄이 없다.');
      return 2;
    }
    targets = allPending;
  } else {
    targets = [];
    for (const id of ask.ids) {
      const matched = allPending.filter((one) => one.id === id);
      if (matched.length === 0) {
        warn(`sz wait: ${id} 는 알림이 나간 대기 중인 5회 실패 막는 judge 줄이 아니다.`);
        return 2;
      }
      targets.push(...matched);
    }
  }

  const replyRes = await readKeyStatus(env, 'notify/ntfy/reply-topic', KEY_TIMEOUT_MS);
  if (!replyRes.ok) return keyErrorExit(replyRes);
  if (!replyRes.value) {
    warn('sz wait: 키체인에 notify/ntfy/reply-topic 이 없다. 주인이 터미널에서 `pbpaste | sz-keys set notify/ntfy/reply-topic` 으로 등록한 뒤 다시 실행한다.');
    return 2;
  }

  const envTopic = typeof env.SZ_NTFY_TOPIC === 'string' ? env.SZ_NTFY_TOPIC.trim() : '';
  const [serverRes, topicRes, tokenRes] = await Promise.all([
    readKeyStatus(env, 'notify/ntfy/server', KEY_TIMEOUT_MS),
    envTopic ? Promise.resolve({ ok: true, value: envTopic, err: null }) : readKeyStatus(env, 'notify/ntfy/topic', KEY_TIMEOUT_MS),
    readKeyStatus(env, 'notify/ntfy/token', KEY_TIMEOUT_MS),
  ]);
  if (!serverRes.ok) return keyErrorExit(serverRes);
  if (!tokenRes.ok) return keyErrorExit(tokenRes);
  if (!topicRes.ok) return keyErrorExit(topicRes);

  const config = {
    server: normalizeServer(serverRes.value),
    topic: envTopic || topicRes.value,
    replyTopic: replyRes.value,
    token: tokenRes.value,
  };

  const times = targets.map((t) => Date.parse(t.notifiedAt)).filter(Number.isFinite);
  const initialSince = times.length > 0 ? Math.floor(Math.min(...times) / 1000) : 'all';
  const headers = config.token ? { Authorization: `Bearer ${config.token}` } : {};

  const targetByNonce = new Map(targets.map((t) => [t.nonce, t]));
  const remaining = new Set(targets.map((t) => t.key));

  // Track unconsumed notified records from earlier epochs for the same target lines so stale-epoch `yes`
  // replies still route to the refusal path instead of looking like random unknown nonces.
  const initialOurs = workRecords(view);
  const priorNotifiedByNonce = new Map();
  for (const r of initialOurs) {
    if (r.type !== 'notified' || typeof r.nonce !== 'string') continue;
    if (targetByNonce.has(r.nonce) || !remaining.has(r.key)) continue;
    priorNotifiedByNonce.set(r.nonce, { id: r.id, key: r.key, hash: r.hash, nonce: r.nonce, notifiedAt: r.t, staleEpoch: true });
  }

  const checkLocallyResolved = () => {
    const fresh = look(root);
    if (!fresh.open) return true;
    for (const key of [...remaining]) {
      const line = key === ASKED.key ? fresh.asked : fresh.lines.find((one) => one.key === key);
      if (!line || !line.capped) remaining.delete(key);
    }
    return remaining.size === 0;
  };

  const controller = new AbortController();
  let reason = null;
  let watcher = null;
  let localTimer = null;
  let timeoutTimer = null;
  const warnedNonces = new Set();

  const stop = (why) => {
    if (reason === null) reason = why;
    controller.abort();
  };

  if (!ask.once) {
    timeoutTimer = setTimeout(() => stop('timeout'), ask.timeoutSec * 1000);
    const pollLocal = () => {
      if (checkLocallyResolved()) stop('local');
    };
    localTimer = setInterval(pollLocal, LOCAL_POLL_MS);
    try {
      watcher = watch(join(root, '.sz'), () => pollLocal());
      watcher.on('error', () => {});
    } catch {
      // fs.watch is only a wakeup optimization; 3s interval handles fallback
    }
  }

  let appliedCount = 0;
  let currentSince = initialSince;
  const deadlineMs = Date.now() + ask.timeoutSec * 1000;

  const handleLine = async (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return null;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return null;
    }
    if (msg?.event !== 'message' || typeof msg.message !== 'string') return null;
    if (Number.isFinite(msg.time)) {
      currentSince = typeof currentSince === 'number' ? Math.max(currentSince, msg.time) : msg.time;
    }
    const parsed = parseReplyMessage(msg.message);
    if (!parsed) return null;

    const consumed = consumedNonces(workRecords(look(root)));
    if (consumed.has(parsed.nonce)) {
      if (!warnedNonces.has(`consumed:${parsed.nonce}`)) {
        warnedNonces.add(`consumed:${parsed.nonce}`);
        warn(`sz wait: 이미 반영된 답장이다 (nonce ${parsed.nonce}).`);
      }
      return null;
    }

    const target = targetByNonce.get(parsed.nonce);
    if (target) {
      if (!remaining.has(target.key)) {
        if (!warnedNonces.has(`consumed:${parsed.nonce}`)) {
          warnedNonces.add(`consumed:${parsed.nonce}`);
          warn(`sz wait: 이미 반영된 답장이다 (nonce ${parsed.nonce}).`);
        }
        return null;
      }
      const outcome = await applyReply({ root, target, parsed, msgTimeSec: msg.time, config, closeIfDone });
      if (outcome.status === 'refused') return 'refused';
      if (outcome.status === 'consumed') {
        if (!warnedNonces.has(`consumed:${parsed.nonce}`)) {
          warnedNonces.add(`consumed:${parsed.nonce}`);
          warn(`sz wait: 이미 반영된 답장이다 (nonce ${parsed.nonce}).`);
        }
        return null;
      }
      if (outcome.status === 'applied') {
        appliedCount += 1;
        remaining.delete(target.key);
        if (remaining.size === 0) return 'done';
      } else if (outcome.status === 'local') {
        remaining.delete(target.key);
        if (remaining.size === 0) return 'local';
      }
      return null;
    }

    const priorTarget = priorNotifiedByNonce.get(parsed.nonce);
    if (priorTarget && remaining.has(priorTarget.key) && parsed.word === 'yes') {
      const outcome = await applyReply({ root, target: priorTarget, parsed, msgTimeSec: msg.time, config, closeIfDone });
      if (outcome.status === 'refused') return 'refused';
      return null;
    }

    if (!warnedNonces.has(`unknown:${parsed.nonce}`)) {
      warnedNonces.add(`unknown:${parsed.nonce}`);
      const activeList = [...new Map(
        targets.filter((t) => remaining.has(t.key)).map((t) => [t.nonce, `${t.id}:${t.nonce}`]),
      ).values()].join(', ');
      warn(`sz wait: 알 수 없는 nonce(${parsed.nonce}) 답장을 무시했다. 현재 대기 중인 nonce: ${activeList}`);
    }
    return null;
  };

  const consumeStream = async (body) => {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of body) {
      buffer += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        const state = await handleLine(line);
        if (state) return state;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim() !== '') {
      const state = await handleLine(buffer);
      if (state) return state;
    }
    return null;
  };

  try {
    if (ask.once) {
      const url = `${config.server}/${encodeURIComponent(config.replyTopic)}/json?since=${currentSince}&poll=1`;
      const res = await fetch(url, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (!res.ok) {
        warn(`sz wait: ntfy 수신 요청 실패 (HTTP ${res.status}).`);
        return 1;
      }
      if (!res.body) {
        warn('sz wait: ntfy 응답 본문이 비어 있다.');
        return 1;
      }
      const state = await consumeStream(res.body);
      if (state === 'refused') return 1;
      if (state === 'done') return 0;
      if (state === 'local') {
        say('이미 로컬에서 처리됨');
        return 0;
      }
      if (appliedCount > 0) return 0;
      warn('sz wait: 일치하는 답장이 아직 없다. ntfy 캐시가 만료됐다면 다시 답장한 뒤 `sz wait --once` 로 확인하거나 로컬에서 `sz answer` 를 사용한다.');
      return WAIT_EXIT_TIMEOUT;
    }

    // Streaming mode: auto-reconnect on early EOF or transient network/5xx errors within the timeout budget.
    let reconnectAttempt = 0;
    while (!controller.signal.aborted) {
      if (checkLocallyResolved()) {
        say('이미 로컬에서 처리됨');
        return 0;
      }
      const leftMs = deadlineMs - Date.now();
      if (leftMs <= 0) {
        stop('timeout');
        break;
      }
      const url = `${config.server}/${encodeURIComponent(config.replyTopic)}/json?since=${currentSince}`;
      const connectedAt = Date.now();
      try {
        const res = await fetch(url, { method: 'GET', headers, signal: controller.signal });
        if (!res.ok) {
          if (res.status < 500 && res.status !== 429) {
            warn(`sz wait: ntfy 수신 요청 실패 (HTTP ${res.status}).`);
            return 1;
          }
        } else if (res.body) {
          const state = await consumeStream(res.body);
          if (state === 'refused') {
            stop('refused');
            return 1;
          }
          if (state === 'done') {
            stop('done');
            return 0;
          }
          if (state === 'local') {
            stop('local');
            say('이미 로컬에서 처리됨');
            return 0;
          }
          if (Date.now() - connectedAt >= RECONNECT_MAX_MS) reconnectAttempt = 0;
        }
      } catch (err) {
        if (controller.signal.aborted || reason !== null) throw err;
        // Transient network error: fall through to backoff & reconnect within timeout budget.
      }
      if (controller.signal.aborted || reason !== null) break;
      if (checkLocallyResolved()) {
        say('이미 로컬에서 처리됨');
        return 0;
      }
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        stop('timeout');
        break;
      }
      reconnectAttempt += 1;
      const delayMs = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * (2 ** (reconnectAttempt - 1)));
      if (remainingMs <= delayMs) {
        await sleepAbortable(remainingMs, controller.signal);
        if (checkLocallyResolved()) {
          say('이미 로컬에서 처리됨');
          return 0;
        }
        stop('timeout');
        break;
      }
      await sleepAbortable(delayMs, controller.signal);
    }

    if (reason === 'local' || checkLocallyResolved()) {
      say('이미 로컬에서 처리됨');
      return 0;
    }
    if (reason === 'done' || appliedCount > 0) return 0;
    if (reason === 'refused') return 1;
    warn(`sz wait: ${ask.timeoutSec}초 안에 답장이 오지 않았다. ntfy 캐시가 만료됐다면 \`sz wait --once\` 로 다시 확인하거나 로컬에서 \`sz answer\` 를 사용한다.`);
    return WAIT_EXIT_TIMEOUT;
  } catch (err) {
    if (reason === 'local') {
      say('이미 로컬에서 처리됨');
      return 0;
    }
    if (reason === 'done') return 0;
    if (reason === 'refused') return 1;
    if (reason === 'timeout' || err?.name === 'TimeoutError') {
      warn(`sz wait: ${ask.timeoutSec}초 안에 답장이 오지 않았다. ntfy 캐시가 만료됐다면 \`sz wait --once\` 로 다시 확인하거나 로컬에서 \`sz answer\` 를 사용한다.`);
      return WAIT_EXIT_TIMEOUT;
    }
    warn(`sz wait: ntfy 수신에 실패했다(${err?.code ?? err?.name ?? 'network error'}).`);
    return 1;
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (localTimer) clearInterval(localTimer);
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // ignore
      }
    }
  }
}

#!/usr/bin/env node
// The one hook of the engine, on five moments of a session:
//
//   UserPromptSubmit  keeps what the owner typed, word for word, before the session reads it
//   SessionStart      puts the state of an open work in front of a new or compacted session
//   PreToolUse        before a judge is started: a line that has had its looks waits for the owner, not for a judge
//   SubagentStop      reads the judge's last message and writes its verdicts in the ledger
//   Stop              tells the session what still blocks, once for a list and a version of the work; never writes a pass
//
// It runs nothing of the project and takes nothing the session says as proof. Whatever goes wrong inside it,
// the session goes on: a hook that fails must not cost the owner their afternoon.

import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ASKED, DO, LATER, NOT_THE_OWNER, OWNER, HEARD_KEPT, STALL_TELLS, activeJudges, append, circlingFor, circlingWords, findRoot, heardFile, heardOf, judgeTargets, keepReads, lastAssistantContext, look, openWork, placeIn, renderLeft, renderStart, stopFingerprint } from '../engine/core.mjs';
import { formatNotifyMiss, notifyCapped, retryUnnotifiedCapped } from '../engine/notify.mjs';
import { VERDICT_SHAPE, readVerdict, recordVerdict } from '../engine/verdict.mjs';

export { readVerdict };

const KEPT_FOR_DAYS = 30;
const HOOK_NOTIFY_DEADLINE_MS = 2_500;

const reply = (object) => process.stdout.write(JSON.stringify(object));

function heard(call) {
  const text = typeof call.prompt === 'string' ? call.prompt : '';
  if (text.trim() === '' || NOT_THE_OWNER.test(text)) return;
  const at = new Date().toISOString();
  const root = findRoot(call.cwd ?? process.cwd());
  const open = Boolean(root && openWork(root));
  const context = lastAssistantContext(call.transcript_path, text);
  const file = heardFile(call.session_id);
  try {
    mkdirSync(dirname(file), { recursive: true });
    // Kept as a list: the request for a work that has not started yet is often more than one message.
    const entry = { t: at, text, cwd: call.cwd ?? null, session: call.session_id ?? null, ...(context ? { context } : {}) };
    writeFileSync(file, JSON.stringify([...heardOf(file), entry].slice(-HEARD_KEPT)));
    const old = Date.now() - KEPT_FOR_DAYS * 86_400_000;
    for (const name of readdirSync(dirname(file))) {
      const path = `${dirname(file)}/${name}`;
      if (name.endsWith('.json') && statSync(path).mtimeMs < old) unlinkSync(path);
    }
  } catch {
    // words that could not be kept outside the project are still kept inside it, below
  }
  if (open) append(root, { type: 'said', text, heardAt: at, ...(context ? { context } : {}) });
}

function sessionStart(call) {
  const root = findRoot(call.cwd ?? process.cwd());
  if (!root || !openWork(root)) return;
  const view = look(root);
  if (!view.open) return;
  reply({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: renderStart(view) } });
}

async function runBoundedNotify(root, newlyCapped = []) {
  const ac = new AbortController();
  const deadlineMs = Date.now() + HOOK_NOTIFY_DEADLINE_MS;
  const timer = setTimeout(() => ac.abort(new Error('hook notify deadline')), HOOK_NOTIFY_DEADLINE_MS);
  const missed = [];
  try {
    const opts = { deadlineMs, signal: ac.signal };
    if (newlyCapped.length > 0) {
      const first = await notifyCapped(root, look(root), newlyCapped, process.env, opts);
      if (first?.missed) missed.push(first.missed);
    }
    if (!ac.signal.aborted && Date.now() < deadlineMs) {
      const retry = await retryUnnotifiedCapped(root, look(root), process.env, opts);
      if (retry?.missed) missed.push(retry.missed);
    }
  } catch {
    // fail-open
  } finally {
    clearTimeout(timer);
  }
  return missed;
}

function warnMissed(missed) {
  for (const one of missed) {
    const line = formatNotifyMiss(one);
    if (line) process.stderr.write(`${line}\n`);
  }
}

async function subagentStop(call) {
  if (!/^sz:judge$/.test(String(call.agent_type ?? ''))) return;
  const root = findRoot(call.cwd ?? process.cwd());
  if (!root || !openWork(root)) return;
  const view = look(root);
  if (!view.open) return;
  // The judge's report is its last message, or, where the harness has an agent hand its report back by a tool call
  // (it does under auto permission mode), what it handed back.
  const record = recordOf(call.agent_transcript_path);
  const drift = record.hadFile && !record.parsedAssistant;
  const { verdict, from } = reportOf(record, call.last_assistant_message);
  if (!verdict) {
    if (!call.stop_hook_active) {
      // Flush decision: 'block' before any Keychain/network work so a hook timeout cannot lose it.
      reply({
        decision: 'block',
        reason: `sz: 판정을 읽지 못했다. 맡긴 읽기가 아직 돌고 있으면 그것이 다 돌아온 뒤에 판정한다. 다 봤으면 마지막 메시지를 아래 모양의 json 블록으로 끝낸다. 보지 않은 줄은 넣지 않는다.\n${VERDICT_SHAPE}`,
        ...(drift ? { systemMessage: 'sz: 판정자 트랜스크립트에서 assistant 행을 읽지 못했다 — 하네스 기록 모양이 바뀌었을 수 있다.' } : {}),
      });
      warnMissed(await runBoundedNotify(root));
      return;
    }
    const missed = await runBoundedNotify(root);
    const messages = [
      ...(drift ? ['sz: 판정자 기록에서 판정을 읽지 못했다 — 하네스 기록 모양이 바뀌었을 수 있다.'] : []),
      ...missed.map(formatNotifyMiss).filter(Boolean),
    ];
    if (messages.length > 0) reply({ systemMessage: messages.join('\n') });
    return;
  }
  const agent = call.agent_id ?? null;
  // Written beside every verdict of this look, and nothing in it changes one.
  const opened = { runner: 'claude', began: record.began ?? new Date().toISOString(), read: [...new Set([...record.read].map((path) => placeIn(root, path, call.cwd ?? root)))], delegated: record.delegated };
  const { wrong, newlyCapped } = recordVerdict({
    root,
    view,
    verdict,
    began: record.began,
    agent,
    from,
    extra: opened,
    allowOdd: Boolean(call.stop_hook_active),
    allowEmptyFail: Boolean(call.stop_hook_active),
    includeAgent: true,
  });
  if (wrong.length > 0 && !call.stop_hook_active) {
    reply({ decision: 'block', reason: `sz: ${wrong.join('\n')}` });
    warnMissed(await runBoundedNotify(root, newlyCapped));
    return;
  }
  const missed = await runBoundedNotify(root, newlyCapped);
  const messages = [
    ...(drift ? ['sz: 판정은 기록했지만 트랜스크립트에서 열람·위임 기록을 읽지 못했다 — 하네스 기록 모양이 바뀌었을 수 있다.'] : []),
    ...missed.map(formatNotifyMiss).filter(Boolean),
  ];
  if (messages.length > 0) reply({ systemMessage: messages.join('\n') });
}

/**
 * Before a judge is started. A judge line that has been found false of as many versions as a line is looked at is
 * not looked at again on the session's word: whether to go on looking, or to let it through, is the owner's to say.
 * A session mends and calls the next judge without ever stopping, so this is where it is told. What holds the
 * count is that a verdict on such a line is not written; this saves the look, and reads the prompt as best it can.
 */
function launch(call) {
  if (!/^sz:judge$/.test(String(call.tool_input?.subagent_type ?? ''))) return;
  const root = findRoot(call.cwd ?? process.cwd());
  if (!root || !openWork(root)) return;
  const view = look(root);
  if (!view.open) return;
  const prompt = String(call.tool_input?.prompt ?? '');
  const names = (line) =>
    line.key === ASKED.key
      ? /`asked`|\basked(?=\s*[가-힣(])|\basked\s+line\b|\b(line|id)\s+asked\b/i.test(prompt)
      : new RegExp(`(^|[^\\w.])${line.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\w|\\.\\w)`).test(prompt);
  const { refusal } = judgeTargets(view, [...view.lines, view.asked].filter((line) => line.kind === 'judge' && names(line)));
  if (!refusal) return;
  process.stderr.write(`sz: ${refusal}\n`);
  process.exit(2);
}

/**
 * What the agent's own record holds: when it began, the last text it said and the last report it handed back by a
 * tool call, each with the row it is in.
 */
function recordOf(transcript) {
  // What it opened, as its own record shows it: the files it read with the Read tool, in the order first opened, and
  // how many readers it sent. Only the Read tool: what it read by cat, sed, Grep or Glob is not here, and what a
  // reader it sent opened is in that reader's own record, so only the count of them is.
  const found = { began: null, said: '', saidAt: -1, handed: '', handedAt: -1, read: new Set(), delegated: 0, sent: new Set(), hadFile: false, parsedAssistant: false };
  let rows;
  try {
    const raw = readFileSync(transcript, 'utf8').trim();
    if (raw === '') return found;
    rows = raw.split('\n');
    found.hadFile = true;
  } catch {
    return found; // no record to read
  }
  rows.forEach((row, at) => {
    let entry;
    try {
      entry = JSON.parse(row);
    } catch {
      return; // a row still being written
    }
    if (typeof entry?.timestamp === 'string') found.began ??= entry.timestamp;
    const content = entry?.message?.role === 'assistant' ? entry.message.content : null;
    if (typeof content === 'string' && content.trim() !== '') {
      found.parsedAssistant = true;
      [found.said, found.saidAt] = [content, at];
    }
    for (const part of Array.isArray(content) ? content : []) {
      if (part.type === 'text' && part.text.trim() !== '') {
        found.parsedAssistant = true;
        [found.said, found.saidAt] = [part.text, at];
      } else if (part.type === 'tool_use') {
        found.parsedAssistant = true;
        if (part.name === 'SubagentHandback' && typeof part.input?.message === 'string') [found.handed, found.handedAt] = [part.input.message, at];
        else if (part.name === 'Read' && typeof part.input?.file_path === 'string') found.read.add(part.input.file_path);
        // A call is counted once: a record also holds rows that replay earlier calls (api-request-blob).
        else if ((part.name === 'Agent' || part.name === 'Task') && !found.sent.has(part.id ?? `${at}:${found.delegated}`)) {
          found.sent.add(part.id ?? `${at}:${found.delegated}`);
          found.delegated += 1;
        }
      }
    }
  });
  return found;
}

/**
 * The verdict a judge gave: of the report it handed back and the text it said, the one that came later (in one
 * message, the hand-back). A judge held by this hook after a hand-back answers in text, and that answer is its
 * verdict. When the later one holds no verdict, the earlier one is read. The message the harness hands this hook is
 * the agent's last; when the record does not hold it yet, it is the latest of all and is read first.
 */
function reportOf(record, message) {
  const told = { handed: record.handed, text: record.said, message };
  // The message is the agent's last; when the record does not hold it yet, it came after everything the record holds.
  const behind = typeof message === 'string' && message.trim() !== '' && ![record.said, record.handed].some((one) => one.trim() === message.trim());
  const order = behind ? ['message', 'handed', 'text'] : record.handedAt >= record.saidAt ? ['handed', 'text', 'message'] : ['text', 'message', 'handed'];
  for (const from of order) {
    const verdict = readVerdict(told[from]);
    if (verdict) return { verdict, from };
  }
  return { verdict: null, from: null };
}

function stop(call) {
  const root = findRoot(call.cwd ?? process.cwd());
  if (!root || !openWork(root)) return;
  const view = look(root);
  if (!view.open) return;
  if (view.status === 'done') {
    append(root, { type: 'done' });
    return;
  }
  const active = activeJudges(root);
  const isRunning = (line) => {
    if (line.kind !== 'judge') return false;
    const currentAt = line.key === ASKED.key ? line.at : line.hash;
    return active.some((entry) => entry.key === line.key && entry.at === currentAt);
  };
  const mineAll = view.blocking.filter((line) => line.who === DO);
  const running = mineAll.filter(isRunning);
  // What was entrusted may be looked at beside the lines now being judged, and need not: the session is told of it when
  // they are done. Told now, the one telling is spent and nobody says it at the stop that matters.
  const uncovered = mineAll.filter((line) => !isRunning(line) && !(running.length > 0 && line.key === ASKED.key && line.state !== 'fail'));
  const runningKeys = new Set(running.map((line) => line.key));
  // A line that has had its looks waits for the owner, and the session is the one who has to put it to them: it
  // is told so once, like a list, even when nothing else is left for it to do.
  const heldLines = view.blocking.filter((line) => line.capped && line.who === OWNER);
  const held = heldLines.length > 0;
  const going = uncovered.length > 0;
  const { sig, at } = running.length > 0 ? stopFingerprint(uncovered, heldLines) : { sig: view.sig, at: view.at };
  const started = view.records.findLastIndex((record) => record.type === 'start');
  const ours = started >= 0 ? view.records.slice(started) : [];
  const circling = running.length > 0 ? circlingFor(ours, sig) : view.circling;
  if (going || held) {
    // A list is said once. A session that still stops after it is let go, and nothing is written as passed.
    const fresh = view.told?.sig !== sig;
    // Once circling was already reported for this list (tells > STALL_TELLS with no pass between), further file
    // changes under the same list no longer re-block the session.
    const alreadyCircled = Boolean(circling && circling.tells > STALL_TELLS);
    // The same list over work that has changed since: the session may have finished what a line is about with nobody
    // looking, and a hook that had already spoken would stay silent at the one stop that matters. It is asked once,
    // shortly. Not twice in a row: while something else keeps writing, a session that waits is not held each time
    // it says so. A telling that kept no version (an older engine's) is left as it was.
    const moved = going && !fresh && !alreadyCircled && view.told.at != null && view.told.at !== at && !(call.stop_hook_active && view.told.again);
    if (fresh || moved) {
      append(root, { type: 'told', sig, at, ...(moved ? { again: true } : {}) });
      const shownView = running.length > 0
        ? { ...view, blocking: view.blocking.filter((line) => !runningKeys.has(line.key)), circling }
        : view;
      const mine = uncovered.map((line) => (line.kind ? `${line.id}(${line.kind})` : line.id)).join(', ');
      const runningNote = running.length > 0 ? `\n(판정 중이라 제외한 줄: ${running.map((line) => line.id).join(', ')})` : '';
      return reply({
        decision: 'block',
        reason: fresh
          ? `sz: 아직 완료가 아니다 (${view.life.name}).\n${renderLeft(shownView)}${runningNote}\n\n지금 할 수 있는 것은 하고, 만드는 중이거나 주인을 기다리거나 할 수 없는 것이면 무엇이 남았고 왜인지를 주인에게 그대로 말하고 멈춘다. 작업물이 바뀌기 전에는 이 목록을 다시 말하지 않는다. \`sz status\` 가 전체를 보여 준다.`
          : `sz: 지난번에 말한 뒤 작업물이 바뀌었고 남은 줄은 그대로다 (${view.life.name}): ${mine}.${runningNote}\n그 줄이 보는 것을 다 만들었으면 지금 확인을 받는다 (judge 는 \`sz judge <id>\`, check 는 \`sz gate\`). 만드는 중이거나 주인을 기다리는 것이면 그렇게 말하고 멈춘다. \`sz status\` 가 전체를 보여 준다.${circling ? `\n${circlingWords({ circling })}` : ''}`,
      });
    }
  }
  const label = (line) =>
    runningKeys.has(line.key)
      ? '판정 중'
      : line.who === DO
        ? '남음'
        : line.who === OWNER
          ? '주인 답 대기'
          : line.who === LATER
            ? (line.key === ASKED.key ? '끝에 봄' : '앞 단계 뒤')
            : '확인 못 함';
  const names = view.blocking.map((line) => `${line.id}(${label(line)})`).join(', ');
  const stateLabel = running.length > 0 && !going ? '판정 중' : view.status === 'stopped' ? '멈춤' : '완료 아님';
  reply({ systemMessage: `sz ${view.life.name}: ${stateLabel} — ${names}` });
}

async function main() {
  let input = '';
  // A letter can be cut between two pieces; decoded piece by piece it would be lost.
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  const call = JSON.parse(input);
  const event = call.hook_event_name;
  if (event === 'UserPromptSubmit') heard(call);
  else if (event === 'SessionStart') sessionStart(call);
  else if (event === 'PreToolUse') launch(call);
  else if (event === 'SubagentStop') await subagentStop(call);
  else if (event === 'Stop') stop(call);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  try {
    await main();
    keepReads();
  } catch {
    // never in the way
  }
  // What was said goes out whole before the process ends: a pipe takes 64 kB at a time, and a cut reply holds nothing.
  process.stdout.write('', () => process.exit(0));
}

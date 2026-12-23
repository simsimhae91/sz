// Shared verdict parsing and ledger recording for both Claude Code's SubagentStop hook (`hooks/gate.mjs`) and
// `sz judge` (`engine/judge.mjs`). Keeping both paths on one writer guarantees the same invariants: a `blocks`
// finding always overrules `pass`, a verdict of an earlier version is marked `late` and never passes the current
// one, and a line that has reached its look cap waits for the owner.

import { ASKED, WEIGHTS, append, failedVersions, hashOf, workFiles } from './core.mjs';

/** The last ```json block of a message that says it is a verdict. */
export function readVerdict(message) {
  const blocks = [...String(message ?? '').matchAll(/```(?:json)?\s*\n([\s\S]*?)\n\s*```/g)].map((found) => found[1]);
  for (const block of blocks.reverse()) {
    try {
      const verdict = JSON.parse(block);
      if (verdict && verdict.sz === 'verdict') return verdict;
    } catch {
      // not this one
    }
  }
  return null;
}

export const VERDICT_SHAPE = `\`\`\`json
{"sz":"verdict",
 "lines":[{"id":"<줄 id>","at":"<sz status 가 그 줄에 붙인 @ 뒤의 값>","result":"pass|fail|cannot","why":"<무엇을 했고 무엇이 갈랐는지 한 줄>","findings":[{"weight":"blocks|noted","where":"<파일과 줄, 또는 작업물의 자리>","what":"<찾은 것 한 줄>"}]}],
 "asked":{"at":"<asked 줄의 @ 뒤의 값>","items":[{"item":"<주인이 맡긴 것, 주인의 말로>","result":"present|absent|unsure","where":"<어디서 봤는지>"}],"saw":["<본 파일 경로>"]}}
\`\`\``;

/**
 * What a judge wrote down as found, each with a weight, a place and what it is. Nothing it listed is dropped: a
 * weight nobody can read blocks, and an entry in a shape nobody can read is kept as it came, blocks, and is counted
 * as odd so the judge can be asked.
 */
export function findingsOf(given) {
  if (!Array.isArray(given?.findings)) return { findings: null, odd: 0 };
  let odd = 0;
  const findings = given.findings
    .filter((one) => one != null && one !== '')
    .map((one) => {
      const weight = String(one.weight ?? '').trim().toLowerCase();
      if (typeof one === 'object' && typeof one.what === 'string' && one.what.trim() !== '') return { weight: WEIGHTS.includes(weight) ? weight : 'blocks', where: String(one.where ?? ''), what: one.what };
      odd += 1;
      return { weight: 'blocks', where: '', what: typeof one === 'string' ? one : JSON.stringify(one) };
    });
  return { findings, odd };
}

/**
 * Validates a parsed verdict against `view` and writes each accepted line (and `asked`) to the ledger.
 * Returns the recorded rows plus any rejection reasons (`wrong`).
 *
 * A verdict is of the version that was looked at. `seen` says which that was, line by line, when the caller made the
 * copy that was judged; without it, it is the version the judge names. A verdict of no known version is not written:
 * the work may have moved on since, and nobody looked at what it is now.
 */
export function recordVerdict({ root, view, verdict, began = null, seen = null, agent = null, from = null, extra = {}, allowOdd = false, allowEmptyFail = false, includeAgent = false }) {
  // A judge woken again after its verdict says the same of the same version. Once is enough, unless it now says
  // otherwise or lists something it had not listed. A shorter telling of the same does not take the fuller one's place.
  const said = (key, hash, result, found) => {
    const earlier = agent ? view.records.findLast((record) => record.type === 'result' && record.key === key && record.hash === hash && record.agent === agent) : null;
    if (!earlier || earlier.result !== result) return false;
    const had = new Set((earlier.findings ?? earlier.items ?? []).map((one) => JSON.stringify(one)));
    return (found ?? []).every((one) => had.has(JSON.stringify(one)));
  };
  const versionOf = (key, at) => (seen ? seen.get(key) : String(at ?? '').trim().replace(/^@/, '')) || null;
  const unversioned = [];
  const unknown = [];
  const nothing = [];
  // A line that has had its looks waits for the owner: what a judge sent after it came to wait says of it, in
  // whatever words that judge was sent, is not written. A look that was already under way then is.
  const held = [];
  const waits = (line) => line.capped && !(began && line.heldSince && began < line.heldSince);
  const odd = [];
  const recorded = [];
  const newlyCapped = [];
  const currentRecords = [...view.records];
  const reachedFor = (key) => failedVersions(currentRecords, key, currentRecords.filter((record) => record.type === 'result' && record.key === key)).reached;
  const meta = { ...(includeAgent || agent !== null ? { agent } : {}), ...(from !== null ? { from } : {}), ...extra };

  for (const given of Array.isArray(verdict.lines) ? verdict.lines : []) {
    if (given?.id === ASKED.id && verdict.asked) continue; // answered in its own place, below
    const line = view.lines.find((one) => one.id === given?.id && one.kind === 'judge');
    if (!line || !['pass', 'fail', 'cannot'].includes(given.result)) {
      unknown.push(String(given?.id));
      continue;
    }
    if (waits(line)) {
      held.push(line.id);
      continue;
    }
    // If the files moved on meanwhile, it is already an old look.
    const hash = versionOf(line.key, given.at);
    if (!hash) {
      unversioned.push(line.id);
      continue;
    }
    const { findings, odd: unread } = findingsOf(given);
    if (unread > 0 && !allowOdd) {
      odd.push(line.id);
      continue;
    }
    const blocks = (findings ?? []).some((one) => one.weight === 'blocks');
    // A line passes when nothing found blocks. The judge's own list can take a pass away; it never gives one.
    const result = given.result === 'pass' && blocks ? 'fail' : given.result;
    if (given.result === 'fail' && findings !== null && !blocks && !allowEmptyFail) {
      nothing.push(line.id);
      continue;
    }
    if (said(line.key, hash, result, findings)) continue;
    const beforeReached = reachedFor(line.key);
    // A verdict of a version the line is no longer at is marked so: it may count as a look, never as the line passing.
    const row = append(root, { type: 'result', key: line.key, id: line.id, kind: 'judge', result, hash, by: 'judge', why: String(given.why ?? ''), ...(findings ? { findings } : {}), ...(result !== given.result ? { gave: given.result } : {}), ...(hash !== line.hash ? { late: true } : {}), ...meta });
    recorded.push(row);
    currentRecords.push(row);
    const afterReached = reachedFor(line.key);
    if (afterReached > beforeReached && line.blocks === true) {
      newlyCapped.push({ id: line.id, key: line.key, hash: line.hash, beforeReached, afterReached });
    }
  }

  const asked = verdict.asked;
  const named = versionOf(ASKED.key, asked?.at);
  if (asked && Array.isArray(asked.items) && waits(view.asked)) held.push(ASKED.id);
  else if (asked && Array.isArray(asked.items) && !named) unversioned.push(ASKED.id);
  else if (asked && Array.isArray(asked.items)) {
    const items = asked.items
      .filter((item) => item && typeof item.item === 'string' && ['present', 'absent', 'unsure'].includes(item.result))
      .map((item) => ({ item: item.item, result: item.result, where: String(item.where ?? '') }));
    const result = items.length === 0 ? 'cannot' : items.some((item) => item.result === 'absent') ? 'fail' : items.some((item) => item.result === 'unsure') ? 'cannot' : 'pass';
    const saw = (Array.isArray(asked.saw) ? asked.saw : []).filter((path) => typeof path === 'string' && path.trim() !== '' && !path.startsWith('/') && !path.includes('..'));
    // If the owner said more or the work changed while it looked, this is already
    // an old look. Otherwise the files it says it relied on become part of what the verdict covers.
    const hash = named === view.asked.at ? `${view.asked.wordsHash}.${hashOf(root, workFiles(root, view.life, saw))}` : named;
    const why = items.length === 0 ? '판정자가 맡긴 일을 하나도 적지 않았다' : items.filter((item) => item.result !== 'present').map((item) => `${item.result}: ${item.item}`).join(' / ');
    if (!said(ASKED.key, hash, result, items)) {
      const beforeReached = reachedFor(ASKED.key);
      const row = append(root, { type: 'result', key: ASKED.key, id: ASKED.id, kind: 'judge', result, hash, by: 'judge', why, items, saw, ...(named !== view.asked.at ? { late: true } : {}), ...meta });
      recorded.push(row);
      currentRecords.push(row);
      const afterReached = reachedFor(ASKED.key);
      if (afterReached > beforeReached && view.asked.blocks === true) {
        newlyCapped.push({ id: ASKED.id, key: ASKED.key, hash: view.asked.at, beforeReached, afterReached });
      }
    }
  }

  const wrong = [];
  if (unknown.length > 0) wrong.push(`판정에 적힌 줄 가운데 judge 줄이 아니거나 결과가 pass|fail|cannot 이 아닌 것은 적지 않았다: ${unknown.join(', ')}. 줄은 \`sz status\` 의 id 로 적는다.`);
  if (unversioned.length > 0) wrong.push(seen ? `판정이 도는 동안 문장이 바뀐 줄은 적지 않았다: ${unversioned.join(', ')}. 새 문장으로 다시 본다.` : `어느 버전을 보았는지 적지 않은 판정은 적지 않았다: ${unversioned.join(', ')}. at 에 \`sz status\` 가 그 줄에 붙인 @ 뒤의 값을 그대로 적는다.`);
  if (nothing.length > 0) wrong.push(`통과 못 함(fail)으로 적은 줄 가운데 findings 에 막는 것(weight "blocks")이 하나도 없는 것이 있다: ${nothing.join(', ')}. 막는 것이 있으면 그것을 적고, 없으면 그 줄은 pass 다. 이 줄은 아직 적지 않았다.`);
  if (odd.length > 0) wrong.push(`findings 에 읽을 수 없는 항목이 있는 줄이 있다: ${odd.join(', ')}. 항목은 {"weight":"blocks|noted","where":"…","what":"…"} 모양이고, 찾은 것이 없으면 빈 목록이다. 이 줄은 아직 적지 않았다.`);
  if (held.length > 0) wrong.push(`주인의 말을 기다리는 줄에 대한 판정은 적지 않았다: ${held.join(', ')}. 더 볼지는 주인이 정한다. 그 줄은 판정에서 뺀다.`);
  return { recorded, wrong, unknown, unversioned, nothing, odd, held, newlyCapped };
}

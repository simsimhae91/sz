#!/usr/bin/env node
// What the ledgers of finished and unfinished works say, read only. Nothing here writes: it opens each folder's
// .sz/ledger.jsonl (and .sz/lifecycle.md to map line keys to must/done), counts, and prints a table.
// Nothing in it is a rule or a verdict; a number is a place to look.
//
//   node plugin/eval/stats.mjs <project folder> [<project folder> ...] [--json]

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASKED, STALL_FAILS, failChain, failedVersions, parse } from '../engine/core.mjs';

function readLedger(root) {
  const file = join(root, '.sz', 'ledger.jsonl');
  if (!existsSync(file)) return null;
  const out = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object') out.push(row);
    } catch {
      // a row still being written, or one written by an older engine
    }
  }
  return out;
}

function readForceMap(root) {
  const file = join(root, '.sz', 'lifecycle.md');
  if (!existsSync(file)) return new Map();
  try {
    const life = parse(readFileSync(file, 'utf8'));
    return new Map(life.lines.map((line) => [line.key, line.force]));
  } catch {
    return new Map();
  }
}

/** The works in one ledger, oldest first: a `start` opens one, a later `done` or next `start` bounds it. */
function works(records) {
  const out = [];
  let open = null;
  records.forEach((row, i) => {
    if (row.type === 'start') {
      if (open) out.push({ ...open, to: i - 1, closedAt: null });
      open = { from: i, to: records.length - 1, closedAt: null };
    } else if (row.type === 'done' && open) {
      open.closedAt = i;
      open.to = i;
      out.push(open);
      open = null;
    }
  });
  if (open) out.push({ ...open, to: records.length - 1 });
  return out;
}

/**
 * Whether the engine said, at any run of a check in this work, that the line was running in place: the chain it reads
 * back from that run, by its own rule.
 */
const stalled = (rows) => rows.some((row, at) => row.type === 'result' && row.kind === 'check' && row.result === 'fail' && failChain(rows.slice(0, at + 1), row).fails >= STALL_FAILS);

/** How many times a judge line in this work came to as many failed versions as a line is looked at (core.mjs's count). */
function heldCount(rows) {
  const keys = new Set(rows.filter((r) => r.type === 'result' && r.kind === 'judge').map((r) => r.key));
  let hits = 0;
  for (const key of keys) hits += failedVersions(rows, key, rows.filter((r) => r.type === 'result' && r.key === key)).reached;
  return hits;
}

function runnerOf(row) {
  if (typeof row.runner === 'string' && row.runner.trim() !== '') return row.runner.trim();
  if (Array.isArray(row.read) || typeof row.agent === 'string' || Number.isFinite(row.delegated)) return 'claude';
  return 'unknown';
}

function countFindings(row) {
  let blocks = 0;
  let noted = 0;
  if (Array.isArray(row.findings)) {
    for (const one of row.findings) {
      if (one?.weight === 'blocks') blocks += 1;
      else if (one?.weight === 'noted') noted += 1;
    }
  }
  return { blocks, noted };
}

function hasNumericUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return false;
  return Object.values(usage).some((v) => typeof v === 'number' && Number.isFinite(v));
}

/**
 * Deduplicates per-run fields (`commands` and `usage`) across bundled verdict rows.
 * New rows share `began`; older Claude rows share `agent`; older Codex rows without `began`
 * written synchronously within one verdict share runner/model/effort/commands within 2s.
 * `asked` rows are excluded by caller.
 */
function aggregateRuns(verdicts) {
  const seen = new Map();
  let legacySeq = 0;
  let lastLegacy = null;
  for (const row of verdicts) {
    let runKey;
    if (typeof row.began === 'string' && row.began !== '') {
      runKey = `began:${row.began}`;
      lastLegacy = null;
    } else if (typeof row.agent === 'string' && row.agent !== '') {
      runKey = `agent:${row.agent}`;
      lastLegacy = null;
    } else {
      const ts = Date.parse(row.t);
      const sig = `${runnerOf(row)}|${row.model ?? ''}|${row.effort ?? ''}|${Number.isFinite(row.commands) ? row.commands : ''}`;
      if (lastLegacy && lastLegacy.sig === sig && Number.isFinite(ts) && Number.isFinite(lastLegacy.ts) && Math.abs(ts - lastLegacy.ts) <= 2000) {
        runKey = lastLegacy.key;
        lastLegacy.ts = ts;
      } else {
        legacySeq += 1;
        runKey = `legacy:${legacySeq}`;
        lastLegacy = { key: runKey, sig, ts };
      }
    }
    let run = seen.get(runKey);
    if (!run) {
      run = { commands: null, usage: null };
      seen.set(runKey, run);
    }
    if (run.commands === null && Number.isFinite(row.commands)) run.commands = row.commands;
    if (run.usage === null && hasNumericUsage(row.usage)) run.usage = row.usage;
  }

  let commands = 0;
  let runsWithCommands = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let runsWithUsage = 0;
  for (const run of seen.values()) {
    if (run.commands !== null) {
      commands += run.commands;
      runsWithCommands += 1;
    }
    if (run.usage !== null) {
      runsWithUsage += 1;
      if (Number.isFinite(run.usage.input_tokens)) inputTokens += run.usage.input_tokens;
      if (Number.isFinite(run.usage.output_tokens)) outputTokens += run.usage.output_tokens;
    }
  }
  const runs = seen.size;
  return {
    runs,
    commands,
    runsWithCommands,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      runsWithUsage,
      usageRate: runs === 0 ? 0 : Number((runsWithUsage / runs).toFixed(4)),
    },
  };
}

export function stats(root) {
  const records = readLedger(root);
  if (!records) return { root, missing: true };
  const forceByKey = readForceMap(root);
  const ws = works(records);
  const closed = ws.filter((w) => w.closedAt !== null).length;

  const results = records.filter((r) => r.type === 'result');
  const allJudge = results.filter((r) => r.kind === 'judge' && r.by === 'judge');
  const isAsked = (r) => r.key === ASKED.key || r.id === ASKED.id;
  // Default judge stats exclude `asked`; `asked` is reported in its own block.
  const verdicts = allJudge.filter((r) => !isAsked(r));
  const askedRows = allJudge.filter(isAsked);

  const outcome = { pass: 0, fail: 0, cannot: 0 };
  const asked = { total: askedRows.length, pass: 0, fail: 0, cannot: 0 };
  const findings = { blocks: 0, noted: 0 };
  const force = { must: 0, done: 0, unknown: 0 };
  const byRunner = {};

  for (const row of askedRows) {
    if (row.result === 'pass' || row.result === 'fail' || row.result === 'cannot') asked[row.result] += 1;
  }

  for (const row of verdicts) {
    if (row.result === 'pass' || row.result === 'fail' || row.result === 'cannot') outcome[row.result] += 1;
    const f = countFindings(row);
    findings.blocks += f.blocks;
    findings.noted += f.noted;

    const mapped = forceByKey.get(row.key);
    if (mapped === 'must') force.must += 1;
    else if (mapped === 'done') force.done += 1;
    else force.unknown += 1;

    const runner = runnerOf(row);
    const bucket = (byRunner[runner] ??= { verdicts: 0, pass: 0, fail: 0, cannot: 0, blocks: 0, noted: 0, avgBlocks: 0 });
    bucket.verdicts += 1;
    if (row.result === 'pass' || row.result === 'fail' || row.result === 'cannot') bucket[row.result] += 1;
    // A failing verdict of the older shape listed nothing: how many blocks it found is not known, and is not 0.
    if (row.result === 'fail' && !Array.isArray(row.findings)) bucket.unlisted = (bucket.unlisted ?? 0) + 1;
    bucket.blocks += f.blocks;
    bucket.noted += f.noted;
  }
  for (const bucket of Object.values(byRunner)) {
    const counted = bucket.verdicts - (bucket.unlisted ?? 0);
    delete bucket.unlisted;
    bucket.avgBlocks = counted === 0 ? 0 : Number((bucket.blocks / counted).toFixed(2));
  }

  const late = verdicts.filter((r) => r.late === true).length;
  let held = 0;
  let stalls = 0;
  for (const w of ws) {
    const rows = records.slice(w.from, w.to + 1);
    held += heldCount(rows);
    if (stalled(rows)) stalls += 1;
  }

  const withRead = verdicts.filter((r) => Array.isArray(r.read));
  const withReadPass = withRead.filter((r) => r.result === 'pass');
  const blindPass = withReadPass.filter((r) => r.read.length === 0 && !(r.delegated > 0));
  const runTotals = aggregateRuns(verdicts);
  const doneRatio = verdicts.length === 0 ? 0 : Number((force.done / verdicts.length).toFixed(4));

  return {
    root,
    works: ws.length,
    closed,
    open: ws.length - closed,
    verdicts: verdicts.length,
    results: outcome,
    asked,
    findings,
    force: { ...force, doneRatio },
    byRunner,
    runs: runTotals.runs,
    commands: runTotals.commands,
    runsWithCommands: runTotals.runsWithCommands,
    usage: runTotals.usage,
    checks: results.filter((r) => r.kind === 'check').length,
    late,
    held,
    stalls,
    blindPass: blindPass.length,
    withReadPass: withReadPass.length,
    withRead: withRead.length,
    readMissing: verdicts.length - withRead.length,
  };
}

/** Terminal display width: full-width (Hangul/CJK) counts as 2 columns. */
const cols = (text) => [...String(text)].reduce((sum, ch) => sum + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1), 0);
const pad = (text, width) => `${text}${' '.repeat(Math.max(0, width - cols(text)))}`;
const pct = (ratio) => `${(ratio * 100).toFixed(1)}%`;

function printTable(table) {
  const width = table[0].map((_, i) => Math.max(...table.map((row) => cols(row[i]))));
  for (const row of table) {
    process.stdout.write(`${row.map((text, i) => pad(String(text), width[i])).join('  ')}\n`);
  }
}

export function renderStats(rows) {
  const head = [
    '프로젝트',
    '일(닫힘/열림)',
    '판정(p/f/c)',
    'asked(p/f/c)',
    'blocks/noted',
    'done비율(미상)',
    '실행/명령',
    '토큰(in/out,기록률)',
    'check',
    'late',
    'looks≥5',
    '정체',
    '안 열고 pass',
  ];
  const cell = (r) => (r.missing
    ? [basename(r.root), '장부 없음', '', '', '', '', '', '', '', '', '', '', '']
    : [
        basename(r.root),
        `${r.works} (${r.closed}/${r.open})`,
        `${r.verdicts} (${r.results.pass}/${r.results.fail}/${r.results.cannot})`,
        `${r.asked.total} (${r.asked.pass}/${r.asked.fail}/${r.asked.cannot})`,
        `${r.findings.blocks}/${r.findings.noted}`,
        r.verdicts === 0 ? '-' : `${r.force.done}/${r.verdicts} (${pct(r.force.doneRatio)}, 미상 ${r.force.unknown})`,
        `${r.runs}/${r.commands}`,
        r.runs === 0 ? '-' : `${r.usage.input_tokens}/${r.usage.output_tokens} (${r.usage.runsWithUsage}/${r.runs} ${pct(r.usage.usageRate)})`,
        String(r.checks),
        String(r.late),
        String(r.held),
        String(r.stalls),
        r.withReadPass === 0 ? '-' : `${r.blindPass}/${r.withReadPass}`,
      ]);
  printTable([head, ...rows.map(cell)]);

  const runnerRows = [];
  for (const r of rows) {
    if (r.missing) continue;
    for (const [runner, b] of Object.entries(r.byRunner).sort(([a], [bName]) => a.localeCompare(bName))) {
      runnerRows.push([basename(r.root), runner, String(b.verdicts), String(b.pass), String(b.fail), String(b.cannot), String(b.blocks), b.avgBlocks.toFixed(2)]);
    }
  }
  if (runnerRows.length > 0) {
    process.stdout.write('\n');
    printTable([['프로젝트', 'runner', '판정', 'pass', 'fail', 'cannot', 'blocks', '평균 blocks'], ...runnerRows]);
  }
}

const isMain = process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const roots = args.filter((a) => !a.startsWith('--')).map((a) => resolve(a));
  if (roots.length === 0) {
    process.stderr.write('쓰는 법: node plugin/eval/stats.mjs <프로젝트 폴더> [<프로젝트 폴더> ...] [--json]\n');
    process.exit(1);
  }
  const rows = roots.map((root) => stats(root));
  if (json) {
    process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    process.exit(0);
  }
  renderStats(rows);
}

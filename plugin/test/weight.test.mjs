// How much there is to read. The harness grows by a line for every failure (2026-12-03), and a session reads all
// of it before it makes anything: what it reads becomes what it does. So the weight is held here by a test, not by
// a rule someone has to remember, and a lesson leaves the text a session reads for a tool or for the judge's bar.
// Three things are held apart: what a person reads (the READMEs), all a session can read, and the most one session
// reads for one lifecycle (the run skill, that lifecycle, the refs its stages name, and the code contract).
// Lines are counted as `wc -l` counts them.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from '../engine/core.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLUGIN = join(REPO, 'plugin');
const SHELF = join(PLUGIN, 'lifecycles');
const lines = (path) => (readFileSync(path, 'utf8').match(/\n/g) ?? []).length;
const shelf = readdirSync(SHELF).filter((file) => /^[a-z0-9][a-z0-9-]*\.md$/.test(file));
const refs = readdirSync(join(SHELF, 'refs')).filter((file) => file.endsWith('.md'));
const SKILL = join(PLUGIN, 'skills', 'run', 'SKILL.md');
const CODE = join(SHELF, 'refs', 'code.md');

test('what a person reads stays short', () => {
  const top = lines(join(REPO, 'README.md'));
  const plugin = lines(join(PLUGIN, 'README.md'));
  assert.ok(top <= 30, `README.md: ${top} lines, at most 30`);
  assert.ok(plugin <= 90, `plugin/README.md: ${plugin} lines, at most 90`);
  assert.ok(top + plugin <= 120, `the two READMEs: ${top + plugin} lines, at most 120`);
});

test('each file a session reads stays within its share, and all of them within the whole', () => {
  const each = [
    [SKILL, 60],
    [join(PLUGIN, 'agents', 'judge.md'), 50],
    [join(SHELF, 'LIFECYCLE.md'), 110],
    ...shelf.map((file) => [join(SHELF, file), 70]),
    ...refs.map((file) => [join(SHELF, 'refs', file), file === 'code.md' ? 25 : 55]),
  ];
  for (const [path, most] of each) assert.ok(lines(path) <= most, `${path.slice(REPO.length + 1)}: ${lines(path)} lines, at most ${most}`);
  const all = each.reduce((sum, [path]) => sum + lines(path), 0);
  // Raised 1050 -> 1100 for `code.md`, then 1100 -> 1150 for `look.md` (+30 lines + 1 SKILL line = 1120, keeping 30-line headroom; per-file 70 and single-session 300 stay unchanged).
  assert.ok(all <= 1150, `all a session can read: ${all} lines, at most 1150`);
});

test('one session on one lifecycle reads at most 300 lines', () => {
  const read = shelf.map((file) => {
    const life = parse(readFileSync(join(SHELF, file), 'utf8'));
    const named = new Set(life.stages.flatMap((stage) => stage.refs).map((ref) => join(SHELF, ref)));
    const paths = new Set([SKILL, join(SHELF, file), ...named, CODE]);
    return [file, [...paths].reduce((sum, path) => sum + lines(path), 0)];
  });
  for (const [file, total] of read) assert.ok(total <= 300, `${file}: ${total} lines with the skill, its refs and the code contract, at most 300`);
});

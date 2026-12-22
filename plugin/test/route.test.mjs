// The way in: the run skill names every lifecycle on the shelf, and no lifecycle that is not there, so a request of
// any kind has a shelf to go to and none goes to a name that was renamed or removed. The evidence contract for code
// is pointed at from the skill, and stays short enough to be read whenever code is part of the work.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..');
const SHELF = join(PLUGIN, 'lifecycles');
const SKILL = readFileSync(join(PLUGIN, 'skills', 'run', 'SKILL.md'), 'utf8');
const shelf = readdirSync(SHELF).filter((file) => /^[a-z0-9][a-z0-9-]*\.md$/.test(file)).map((file) => file.slice(0, -3)).sort();

test('the code evidence contract is there, short, and pointed at from the run skill', () => {
  const code = join(SHELF, 'refs', 'code.md');
  assert.ok(existsSync(code));
  assert.ok(readFileSync(code, 'utf8').trimEnd().split('\n').length <= 25);
  assert.match(SKILL, /refs\/code\.md/);
});

test('the run skill routes to every lifecycle on the shelf, and only to those', () => {
  const section = SKILL.slice(SKILL.indexOf('## Which way in'), SKILL.indexOf('\n## ', SKILL.indexOf('## Which way in') + 1));
  const rows = section.split('\n').filter((row) => row.startsWith('|') && !/^\|\s*-/.test(row)).slice(1);
  const named = rows.flatMap((row) => [...row.split('|').at(-2).matchAll(/`([^`]+)`/g)].map((found) => found[1])).sort();
  assert.equal(shelf.length, 13);
  assert.deepEqual(named, shelf);
});

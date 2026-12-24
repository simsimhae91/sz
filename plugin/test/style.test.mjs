// The representative (`output-styles/representative.md`): a person turns it on once, and every conversation in that
// project then reads all of it. So it stays short, never turns itself on, and hands work only to agents that are here.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..');
const styles = readdirSync(join(PLUGIN, 'output-styles')).filter((file) => file.endsWith('.md')).map((file) => {
  const text = readFileSync(join(PLUGIN, 'output-styles', file), 'utf8');
  const [, head, body] = text.match(/^---\n([\s\S]+?)\n---\n([\s\S]+)$/);
  return { file, body, of: (key) => new RegExp(`^${key}: (.+)$`, 'm').exec(head)?.[1] };
});

test('a style is turned on by the person, and what Claude Code says about writing code stays', () => {
  assert.deepEqual(styles.map((style) => style.of('name')), ['대리인']);
  for (const style of styles) {
    assert.equal(style.of('keep-coding-instructions'), 'true', style.file);
    assert.equal(style.of('force-for-plugin'), undefined, style.file);
    assert.ok(style.of('description'), style.file);
  }
});

test('a style hands work only to agents of this plugin', () => {
  const agents = readdirSync(join(PLUGIN, 'agents')).map((file) => `sz:${/^name: (.+)$/m.exec(readFileSync(join(PLUGIN, 'agents', file), 'utf8'))[1]}`);
  for (const { file, body } of styles) {
    const named = [...body.matchAll(/`([^`]+)`/g)].map(([, name]) => name);
    assert.ok(named.length > 0, file);
    for (const name of named) assert.ok(agents.includes(name), `${file} names ${name}`);
  }
});

test('a style stays short: every conversation it is on for reads all of it', () => {
  for (const { file, body } of styles) assert.ok(body.length <= 1_300, `${file}: ${body.length} characters, at most 1,300`);
});

test('the front page says how the representative is turned on and off', () => {
  const page = readFileSync(join(PLUGIN, 'README.md'), 'utf8');
  for (const { of } of styles) assert.ok(page.includes(`/output-style sz:${of('name')}`));
  assert.ok(page.includes('/output-style default'));
});

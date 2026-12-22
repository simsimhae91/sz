// The shelf itself: every lifecycle file reads, and the procedures that make something to sell keep the same four
// stages with the same first stage and the same spec. The stages were written by hand into eight files; on
// 2026-12-03 `product` had no stage between prototype and build while `game` had one, and it was the owner who
// noticed. The same day a trial showed that whatever a run reads becomes the next work's value, so the lines carry
// no examples.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from '../engine/core.mjs';

const SHELF = join(dirname(fileURLToPath(import.meta.url)), '..', 'lifecycles');
const MAKING = ['product', 'game', 'novel', 'world', 'concept-art', 'promo-video', 'marketing', 'document'];
const read = (name) => parse(readFileSync(join(SHELF, `${name}.md`), 'utf8'));
const names = readdirSync(SHELF)
  .filter((file) => file.endsWith('.md') && file !== 'LIFECYCLE.md')
  .map((file) => file.slice(0, -'.md'.length));
const held = (stage) => [...stage.must, ...stage.done];

test('every lifecycle on the shelf reads, says what was run, and points only at files that are there', () => {
  assert.ok(MAKING.every((name) => names.includes(name)));
  for (const name of names) {
    const life = read(name);
    assert.deepEqual(life.errors, [], `${name}.md`);
    assert.equal(life.name, name);
    assert.ok(life.runs, `${name}.md has a runs line`);
    for (const stage of life.stages) {
      for (const ref of stage.refs) assert.ok(existsSync(join(SHELF, ref)), `${name}.md, ${stage.id}: refs ${ref}`);
    }
  }
});

test('a procedure that makes something to sell has dive, prototype, spec and build, and dive and spec are the same everywhere', () => {
  // The folder differs (a product keeps its record in .sz/, a novel in novel/); the sentences do not.
  const common = (name) => {
    const life = read(name);
    assert.deepEqual(life.stages.map((stage) => stage.id), ['dive', 'prototype', 'spec', 'build'], `${name}.md`);
    const [dive, prototype, spec, build] = life.stages;
    const folder = spec.artifact[0].slice(0, -'spec.md'.length);
    const plain = (text) => text.replaceAll(folder, '<folder>/');
    const sentences = (stage, count) => held(stage).slice(0, count).map((line) => `${line.kind}: ${line.text}`);

    assert.deepEqual(dive.artifact, [`${folder}dive.md`, `${folder}dive/**`], `${name}.md keeps one page and its material`);
    assert.deepEqual(spec.artifact, [`${folder}spec.md`, `${folder}spec/**`], `${name}.md keeps a list and a folder of parts`);
    for (const [stage, page] of [[dive, 'dive.md'], [spec, 'spec.md']]) {
      const owner = held(stage).find((line) => line.kind === 'ask');
      assert.deepEqual(owner.on, [`${folder}${page}`], `${name}.md, ${stage.id}: the owner's yes is for the one page`);
    }
    assert.ok(held(prototype).some((line) => line.text.startsWith('딥다이브가 봐야 정할 수 있다고 넘긴 것')), `${name}.md: what the dive left to be seen is in the prototype`);
    const both = held(build).find((line) => line.text.startsWith('명세와 '));
    assert.ok(both, `${name}.md: the build is held against the spec`);
    assert.ok(both.on.includes(`${folder}spec.md`) && both.on.includes(`${folder}spec/**`), `${name}.md: a changed spec asks for that look again`);
    return { dive: [plain(dive.goal), ...sentences(dive, 5)], spec: [plain(spec.goal), ...sentences(spec, 7)] };
  };
  const first = common(MAKING[0]);
  assert.equal(first.dive.length, 6);
  assert.equal(first.spec.length, 8);
  for (const name of MAKING.slice(1)) assert.deepEqual(common(name), first, `${name}.md`);
});

test('code lifecycle keeps spike, spec and build stages and points every stage at refs/code.md', () => {
  const life = read('code');
  assert.deepEqual(life.stages.map((stage) => stage.id), ['spike', 'spec', 'build']);
  for (const stage of life.stages) {
    assert.ok(stage.refs.includes('refs/code.md'), `code.md, ${stage.id}: missing refs/code.md`);
  }
});

test('no line on the shelf gives examples', () => {
  // A list in brackets, or "for example", narrows what the line looks at to what it names. A bracket that holds a
  // path (the one page a stage keeps) is not a list.
  for (const name of names) {
    const life = read(name);
    const texts = [...life.must.map((line) => line.text), ...life.stages.flatMap((stage) => [stage.goal, ...held(stage).map((line) => line.text)])];
    for (const text of texts) {
      for (const [, inside] of text.matchAll(/\(([^)]*)\)/g)) {
        assert.ok(!inside.includes(',') || /\.md\b/.test(inside), `${name}.md lists examples in brackets: (${inside})`);
      }
      assert.ok(!/예를 들어|예:|예컨대/.test(text), `${name}.md gives an example: ${text.slice(0, 60)}`);
    }
  }
});

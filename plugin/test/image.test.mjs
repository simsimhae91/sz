// sz-image make, run through its launcher against a fake `codex` put first on PATH: no real codex, no network, no
// real picture. CODEX_HOME and TMPDIR are each test's own, so ~/.codex is never touched.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'sz-image');
const PROMPT = '저녁 한강 둔치 산책로, 따뜻한 역광: 산책 기록 앱 첫 화면의 큰 사진';
const KEYS = { OPENAI_API_KEY: 'sk-proj-test', CODEX_API_KEY: 'sk-codex-test', ANTHROPIC_API_KEY: 'sk-ant-test', AZURE_OPENAI_API_KEY: 'az-test', GITHUB_TOKEN: 'gh-test', AWS_SECRET_ACCESS_KEY: 'aws-test', DATABASE_URL: 'postgres://u:p@db/app' };
const HAS_SIPS = process.platform === 'darwin' && existsSync('/usr/bin/sips');

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  let c = 0xffffffff;
  for (const b of body) c = CRC_TABLE[(c ^ b) & 255] ^ (c >>> 8);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE((c ^ 0xffffffff) >>> 0);
  return Buffer.concat([len, body, sum]);
}

function makePng(w, h, { kind = 'rgb', fill = 0x22 } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = kind === 'rgb' ? 2 : 6;
  const bpp = kind === 'rgb' ? 3 : 4;
  const stride = w * bpp;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (stride + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const p = row + 1 + x * bpp;
      if (kind === 'rgb') {
        raw[p] = fill;
        raw[p + 1] = (fill + 40) & 0xff;
        raw[p + 2] = (fill + 80) & 0xff;
      } else if (kind === 'opaque-rgba') {
        raw[p] = fill;
        raw[p + 1] = 120;
        raw[p + 2] = 180;
        raw[p + 3] = 255;
      } else {
        const opaque = x >= w * 0.25 && x < w * 0.75 && y >= h * 0.25 && y < h * 0.75;
        raw[p] = opaque ? fill : 0;
        raw[p + 1] = opaque ? 90 : 0;
        raw[p + 2] = opaque ? 40 : 0;
        raw[p + 3] = opaque ? 255 : 0;
      }
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function fakeCodex(root, spec) {
  const cfg = typeof spec === 'string' ? { mode: spec } : spec;
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  const record = join(root, 'calls.jsonl');
  const pid = join(root, 'codex.pid');
  writeFileSync(
    join(bin, 'codex'),
    `#!${process.execPath}
import { appendFileSync, copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
const CFG = ${JSON.stringify(cfg)};
const MODE = CFG.mode;
const args = process.argv.slice(2);
let input = '';
if (args.at(-1) === '-') for await (const chunk of process.stdin) input += chunk;
const workDir = args.includes('-C') ? args[args.indexOf('-C') + 1] : null;
appendFileSync(${JSON.stringify(record)}, JSON.stringify({ args, cwd: process.cwd(), env: Object.keys(process.env), input, files: workDir ? readdirSync(workDir).sort() : [] }) + '\\n');
if (args[0] === 'login') {
  if (MODE === 'apikey') { process.stderr.write('Logged in using an API key - sk-proj-***ABCD\\n'); process.exit(0); }
  if (MODE === 'none') { process.stderr.write('Not logged in\\n'); process.exit(1); }
  process.stderr.write('Logged in using ChatGPT\\n');
  process.exit(0);
}
const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = table[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type, 'latin1'), data]); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body)); return Buffer.concat([len, body, sum]); };
const png = (w, h, kind, fill = 0x77) => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = kind === 'rgb' ? 2 : 6;
  const bpp = kind === 'rgb' ? 3 : 4;
  const stride = w * bpp;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (stride + 1);
    for (let x = 0; x < w; x++) {
      const p = row + 1 + x * bpp;
      if (kind === 'rgb') { raw[p] = fill; raw[p + 1] = (fill + 33) & 0xff; raw[p + 2] = (fill + 66) & 0xff; }
      else if (kind === 'opaque-rgba') { raw[p] = fill; raw[p + 1] = 100; raw[p + 2] = 150; raw[p + 3] = 255; }
      else {
        const opaque = x >= w * 0.25 && x < w * 0.75 && y >= h * 0.25 && y < h * 0.75;
        raw[p] = opaque ? fill : 0; raw[p + 1] = opaque ? 90 : 0; raw[p + 2] = opaque ? 40 : 0; raw[p + 3] = opaque ? 255 : 0;
      }
    }
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
};
const say = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
say({ type: 'thread.started', thread_id: 'thread-1' });
if (MODE === 'hang') { writeFileSync(${JSON.stringify(pid)}, String(process.pid)); await new Promise((end) => setTimeout(end, 60_000)); process.exit(1); }
const name = /working directory as (\\S+\\.png)/.exec(input)[1];
const [, targetW, targetH] = /target (\\d+)x(\\d+)/.exec(input).map(Number);
const w = CFG.width ?? targetW;
const h = CFG.height ?? targetH;
const callCount = existsSync(${JSON.stringify(record)}) ? readFileSync(${JSON.stringify(record)}, 'utf8').trim().split('\\n').length : 1;
const fill = (0x77 + callCount * 7) & 0xff;
if (MODE === 'ok' || MODE === 'rgb') writeFileSync(join(workDir, name), png(w, h, 'rgb', fill));
if (MODE === 'rgba-transparent') writeFileSync(join(workDir, name), png(w, h, 'rgba-transparent', fill));
if (MODE === 'opaque-rgba') writeFileSync(join(workDir, name), png(w, h, 'opaque-rgba', fill));
if (MODE === 'not-png') writeFileSync(join(workDir, name), 'not a png image');
if (MODE === 'copy-ref') {
  const staged = readdirSync(workDir).sort().find((f) => CFG.copyRef ? f.includes(\`-\${CFG.copyRef}.\`) : f.startsWith('ref-'));
  copyFileSync(join(workDir, staged), join(workDir, name));
}
// In every mode the model says it is done: its words are not what counts.
say({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: join(workDir, name) } });
say({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } });
`,
  );
  chmodSync(join(bin, 'codex'), 0o755);
  return {
    bin,
    pid,
    calls: () => (existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []),
  };
}

/** A project folder, codex's home and a temporary folder, all the test's own. */
function place() {
  // Real path: the tool resolves --out against its cwd, which the OS reports without symlinks (/tmp on macOS).
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sz-image-test-')));
  const dirs = { root, project: join(root, 'project'), codexHome: join(root, 'codex-home'), tmp: join(root, 'tmp') };
  for (const dir of [dirs.project, dirs.codexHome, dirs.tmp]) mkdirSync(dir, { recursive: true });
  return { ...dirs, done: () => rmSync(root, { recursive: true, force: true }) };
}

/** `sz-image ...` as its own process, with API keys in the environment it starts with and PATH = `path` only. */
function sz(p, path, args, env = {}) {
  const base = { ...process.env, ...KEYS, CLAUDE_CODE_MAX_OUTPUT_TOKENS: '32000', CODEX_HOME: p.codexHome, TMPDIR: p.tmp, PATH: path, ...env };
  delete base.SZ_CODEX_BIN;
  return new Promise((done) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: p.project, env: base });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    child.once('close', (code) => done({ code, out, err, text: out + err }));
  });
}

const sizeOf = (file) => {
  const bytes = readFileSync(file);
  return `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`;
};
const colorTypeOf = (file) => readFileSync(file)[25];

function readAlphaZeroRatio(file) {
  const buf = readFileSync(file);
  let off = 8;
  let w = 0;
  let h = 0;
  const idat = [];
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = 4;
  const stride = w * bpp;
  const prev = Buffer.alloc(stride);
  const curr = Buffer.alloc(stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  let pos = 0;
  let zeros = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[pos++];
    for (let x = 0; x < stride; x++) {
      const v = raw[pos++];
      const a = x >= bpp ? curr[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      curr[x] = f === 0 ? v : f === 1 ? (v + a) & 0xff : f === 2 ? (v + b) & 0xff : f === 3 ? (v + ((a + b) >> 1)) & 0xff : (v + paeth(a, b, c)) & 0xff;
    }
    for (let x = 3; x < stride; x += 4) if (curr[x] === 0) zeros++;
    curr.copy(prev);
  }
  return zeros / (w * h);
}

/** A file an earlier call left at the path: it must stay as it was when this call fails. */
const earlier = (file) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'an earlier picture');
};

function attachedImages(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) if (args[i] === '-i') out.push(args[i + 1]);
  return out;
}

test('signed in with ChatGPT: codex runs isolated (--ignore-user-config --ephemeral) with mechanical brief and prints path, size, and JSON', async () => {
  const p = place();
  try {
    const codex = fakeCodex(p.root, 'ok');
    const run = await sz(p, codex.bin, ['make', '--prompt', PROMPT, '--out', 'assets/hero.png', '--size', '1600x900']);
    assert.equal(run.code, 0, run.text);
    const file = join(p.project, 'assets', 'hero.png');
    assert.equal(sizeOf(file), '1600x900');
    assert.ok(run.out.includes(file), run.out);
    assert.match(run.out, /1600x900 PNG, \d+ KB, \d+초 걸림/);
    assert.deepEqual(readdirSync(join(p.project, 'assets')), ['hero.png'], 'nothing else is left beside it');
    assert.deepEqual(readdirSync(p.tmp), [], 'codex’s folder is gone after');

    const [status, exec] = codex.calls();
    assert.deepEqual(status.args, ['login', 'status'], 'the login is asked first, without the forced flag');
    assert.deepEqual(exec.args.slice(0, 3), ['-c', 'forced_login_method="chatgpt"', 'exec']);
    const line = exec.args.join(' ');
    for (const flag of ['--ignore-user-config', '--ignore-rules', '--ephemeral', '--json', '--skip-git-repo-check', '--enable image_generation', '-s workspace-write']) {
      assert.ok(line.includes(flag), `missing ${flag} in: ${line}`);
    }
    assert.equal(exec.args.at(-1), '-', 'the brief comes on stdin');
    assert.deepEqual(attachedImages(exec.args), [], 'no -i without references');
    const folder = exec.args[exec.args.indexOf('-C') + 1];
    assert.ok(folder.startsWith(p.tmp), `codex works in a temporary folder of its own: ${folder}`);
    for (const words of [
      PROMPT,
      'wide landscape, 16:9 aspect ratio, target 1600x900',
      'No text, letters, logos, or watermarks inside the image.',
      'Originals only',
      join(p.codexHome, 'generated_images'),
      'WITHOUT resizing or modifying it',
      'Reply with only',
    ]) {
      assert.ok(exec.input.includes(words), `the brief says ${words}:\n${exec.input}`);
    }
    assert.doesNotMatch(exec.input, /sips -z|set in HTML|view_image/);

    const json = await sz(p, codex.bin, ['make', '--prompt', PROMPT, '--out', 'assets/hero.png', '--json']);
    assert.equal(json.code, 0, json.text);
    const said = JSON.parse(json.out);
    assert.equal(said.path, file);
    assert.equal(said.size, '1024x1024');
    assert.equal(said.rawSize, '1024x1024');
    assert.equal(said.width, 1024);
    assert.equal(said.height, 1024);
    assert.equal(typeof said.bytes, 'number');
    assert.equal(typeof said.seconds, 'number');
    assert.equal(said.replaced, true);
    assert.equal(sizeOf(file), '1024x1024');
  } finally {
    p.done();
  }
});

test('cover-crop resize converts realistic raw outputs to exact target sizes without stretching', { skip: !HAS_SIPS && 'needs /usr/bin/sips (macOS)' }, async () => {
  const p = place();
  try {
    for (const [label, rawW, rawH, sizeArg, expectW, expectH] of [
      ['hero', 1672, 941, '1600x900', 1600, 900],
      ['og', 1730, 909, '1200x630', 1200, 630],
      ['square', 1254, 1254, null, 1024, 1024],
    ]) {
      const codex = fakeCodex(join(p.root, label), { mode: 'ok', width: rawW, height: rawH });
      const args = ['make', '--prompt', PROMPT, '--out', `assets/${label}.png`, '--json'];
      if (sizeArg) args.push('--size', sizeArg);
      const run = await sz(p, codex.bin, args);
      assert.equal(run.code, 0, `${label}: ${run.text}`);
      const out = JSON.parse(run.out);
      assert.equal(out.rawSize, `${rawW}x${rawH}`);
      assert.equal(out.size, `${expectW}x${expectH}`);
      assert.equal(out.width, expectW);
      assert.equal(out.height, expectH);
      assert.equal(sizeOf(join(p.project, 'assets', `${label}.png`)), `${expectW}x${expectH}`);
    }
    assert.deepEqual(readdirSync(p.tmp), []);
  } finally {
    p.done();
  }
});

test('codex not signed in with ChatGPT: exit 1, nothing made, codex asked only how it is signed in', async () => {
  const p = place();
  try {
    for (const [mode, says] of [
      ['none', /로그인되어 있지 않습니다/],
      ['apikey', /API 키로 로그인되어 있습니다/],
    ]) {
      const codex = fakeCodex(join(p.root, mode), mode);
      const file = join(p.project, 'hero.png');
      earlier(file);
      const run = await sz(p, codex.bin, ['make', '--prompt', PROMPT, '--out', 'hero.png']);
      assert.equal(run.code, 1, run.text);
      assert.match(run.err, says);
      assert.match(run.err, /`codex login`/);
      assert.match(run.err, /그림은 만들지 않았/);
      assert.deepEqual(codex.calls().map((call) => call.args.join(' ')), ['login status']);
      assert.equal(readFileSync(file, 'utf8'), 'an earlier picture');
    }
  } finally {
    p.done();
  }
});

test('codex missing: exit 1, and it says how to install it and sign in', async () => {
  const p = place();
  try {
    const empty = join(p.root, 'empty-bin');
    mkdirSync(empty);
    const run = await sz(p, empty, ['make', '--prompt', PROMPT, '--out', 'hero.png']);
    assert.equal(run.code, 1, run.text);
    assert.match(run.err, /설치되어 있지 않습니다/);
    assert.match(run.err, /npm install -g @openai\/codex/);
    assert.match(run.err, /`codex login`/);
    assert.ok(!existsSync(join(p.project, 'hero.png')));
  } finally {
    p.done();
  }
});

test('codex says it is done but leaves no valid PNG on disk: exit 1, and an earlier file stays', async () => {
  const p = place();
  try {
    for (const [mode, says] of [
      ['nothing', /디스크에 있는 파일만 결과로 칩니다/],
      ['not-png', /PNG가 아닙니다/],
    ]) {
      const codex = fakeCodex(join(p.root, mode), mode);
      const file = join(p.project, 'hero.png');
      earlier(file);
      const run = await sz(p, codex.bin, ['make', '--prompt', PROMPT, '--out', 'hero.png']);
      assert.equal(run.code, 1, `${mode}: ${run.text}`);
      assert.match(run.err, says);
      assert.match(run.err, /이미 있던 파일은 이전 것이라 그대로 두었습니다/);
      assert.equal(readFileSync(file, 'utf8'), 'an earlier picture');
      assert.deepEqual(readdirSync(p.project), ['hero.png']);
      assert.deepEqual(readdirSync(p.tmp), []);
    }
  } finally {
    p.done();
  }
});

test('API keys and other credentials never reach codex; settings do', async () => {
  const p = place();
  try {
    const codex = fakeCodex(p.root, 'ok');
    const run = await sz(p, codex.bin, ['make', '--prompt', PROMPT, '--out', 'hero.png']);
    assert.equal(run.code, 0, run.text);
    const calls = codex.calls();
    assert.equal(calls.length, 2);
    for (const call of calls) {
      for (const name of Object.keys(KEYS)) assert.ok(!call.env.includes(name), `${name} reached codex ${call.args[0]}`);
      for (const name of ['CODEX_HOME', 'PATH', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS']) assert.ok(call.env.includes(name), `${name} was kept`);
    }
  } finally {
    p.done();
  }
});

test('single and multi-ref (--edit, --subject-ref, --style-ref) are staged, attached via -i in edit -> subject -> style order, and role-indexed in brief', async () => {
  const p = place();
  try {
    const codex = fakeCodex(p.root, 'ok');
    const style1 = join(p.project, '참고 그림', 'style 1.PNG');
    const style2 = join(p.project, '참고 그림', 'style 2.png');
    const subject1 = join(p.project, 'subject.png');
    const edit1 = join(p.project, 'edit-base.png');
    mkdirSync(dirname(style1), { recursive: true });
    writeFileSync(style1, makePng(64, 64, { fill: 0x11 }));
    writeFileSync(style2, makePng(64, 64, { fill: 0x22 }));
    writeFileSync(subject1, makePng(64, 64, { fill: 0x33 }));
    writeFileSync(edit1, makePng(1024, 1024, { fill: 0x44 }));

    const run = await sz(p, codex.bin, [
      'make',
      '--prompt',
      PROMPT,
      '--out',
      'assets/multi.png',
      '--style-ref',
      style1,
      '--subject-ref',
      subject1,
      '--edit',
      edit1,
      '--style-ref',
      style2,
    ]);
    assert.equal(run.code, 0, run.text);
    const exec = codex.calls().at(-1);
    const folder = exec.args[exec.args.indexOf('-C') + 1];
    const expectedStaged = ['ref-1-edit.png', 'ref-2-subject.png', 'ref-3-style.png', 'ref-4-style.png'];
    assert.deepEqual(exec.files, expectedStaged);
    assert.deepEqual(
      attachedImages(exec.args),
      expectedStaged.map((name) => join(folder, name)),
    );
    assert.equal(exec.args.at(-1), '-', '-i flags come before stdin sentinel -');

    const lines = exec.input.split('\n');
    assert.match(lines[0], /^Reference image 1 \(attached, role: EDIT TARGET\): Modify ONLY what the request specifies/);
    assert.match(lines[1], /^Reference image 2 \(attached, role: SUBJECT IDENTITY\): Preserve the subject's exact identity/);
    assert.match(lines[2], /^Reference image 3 \(attached, role: ART STYLE ONLY\): Match ONLY this image's art style/);
    assert.match(lines[3], /^Reference image 4 \(attached, role: ART STYLE ONLY\): Match ONLY this image's art style/);
    assert.match(lines[4], /^Edit the target image into ONE original image \(square, 1:1 aspect ratio, target 1024x1024\): /);
    assert.doesNotMatch(exec.input, /view_image|sips -z|set in HTML/);
    assert.deepEqual(readdirSync(p.tmp), [], 'staged copies go with codex’s folder');

    const single = await sz(p, codex.bin, ['make', '--prompt', PROMPT, '--out', 'assets/styled.png', '--style-ref', style1]);
    assert.equal(single.code, 0, single.text);
    const singleExec = codex.calls().at(-1);
    assert.deepEqual(singleExec.files, ['ref-1-style.png']);
    assert.equal(attachedImages(singleExec.args).length, 1);
    assert.match(singleExec.input, /^Reference image 1 \(attached, role: ART STYLE ONLY\):/);
    assert.match(singleExec.input, /\nGenerate ONE original image \(square, 1:1 aspect ratio, target 1024x1024\): /);
    assert.doesNotMatch(singleExec.input, /view_image|sips -z|set in HTML/);
  } finally {
    p.done();
  }
});

test('identical-byte copy-back is rejected for any ref role (edit, subject, style), before resizing', async () => {
  const p = place();
  try {
    const refFile = join(p.project, 'ref-source.png');
    writeFileSync(refFile, makePng(1672, 941, { fill: 0x3a }));
    for (const [role, flag] of [
      ['style', '--style-ref'],
      ['subject', '--subject-ref'],
      ['edit', '--edit'],
    ]) {
      const codex = fakeCodex(join(p.root, role), { mode: 'copy-ref', copyRef: role });
      const outFile = join(p.project, `out-${role}.png`);
      earlier(outFile);
      const run = await sz(p, codex.bin, ['make', '--prompt', PROMPT, '--out', `out-${role}.png`, '--size', '1600x900', flag, refFile]);
      assert.equal(run.code, 1, `${role}: ${run.text}`);
      assert.match(run.err, new RegExp(`${flag} 그림과 같은 파일입니다`));
      assert.equal(readFileSync(outFile, 'utf8'), 'an earlier picture');
      assert.deepEqual(readdirSync(p.tmp), []);
    }
  } finally {
    p.done();
  }
});

test('--edit inherits source image dimensions when --size is omitted and respects explicit --size when provided', async () => {
  const p = place();
  try {
    const codex = fakeCodex(p.root, 'ok');
    const srcPng = join(p.project, 'hero-source.png');
    writeFileSync(srcPng, makePng(1600, 900, { fill: 0x2a }));

    const inherited = await sz(p, codex.bin, ['make', '--prompt', PROMPT, '--out', 'assets/edited.png', '--edit', srcPng, '--json']);
    assert.equal(inherited.code, 0, inherited.text);
    const inheritedJson = JSON.parse(inherited.out);
    assert.equal(inheritedJson.size, '1600x900');
    assert.equal(inheritedJson.width, 1600);
    assert.equal(inheritedJson.height, 900);
    assert.equal(sizeOf(join(p.project, 'assets', 'edited.png')), '1600x900');
    assert.match(codex.calls().at(-1).input, /wide landscape, 16:9 aspect ratio, target 1600x900/);

    const overridden = await sz(p, codex.bin, ['make', '--prompt', PROMPT, '--out', 'assets/edited-sq.png', '--edit', srcPng, '--size', '1024x1024', '--json']);
    assert.equal(overridden.code, 0, overridden.text);
    const overriddenJson = JSON.parse(overridden.out);
    assert.equal(overriddenJson.size, '1024x1024');
    assert.equal(sizeOf(join(p.project, 'assets', 'edited-sq.png')), '1024x1024');
    assert.match(codex.calls().at(-1).input, /square, 1:1 aspect ratio, target 1024x1024/);

    if (HAS_SIPS) {
      const tmpPng = join(p.project, 'jpg-src.png');
      const srcJpg = join(p.project, 'photo.jpg');
      writeFileSync(tmpPng, makePng(800, 600, { fill: 0x4b }));
      assert.equal(spawnSync('/usr/bin/sips', ['-s', 'format', 'jpeg', tmpPng, '--out', srcJpg]).status, 0);
      const fromJpg = await sz(p, codex.bin, ['make', '--prompt', PROMPT, '--out', 'assets/from-jpg.png', '--edit', srcJpg, '--json']);
      assert.equal(fromJpg.code, 0, fromJpg.text);
      const jpgJson = JSON.parse(fromJpg.out);
      assert.equal(jpgJson.size, '800x600');
      assert.equal(sizeOf(join(p.project, 'assets', 'from-jpg.png')), '800x600');
      assert.match(codex.calls().at(-1).input, /wide landscape, 4:3 aspect ratio, target 800x600/);
    }
  } finally {
    p.done();
  }
});

test('--allow-text drops the no-text rule and requires verbatim quoted text', async () => {
  const p = place();
  try {
    const codex = fakeCodex(p.root, 'ok');
    const run = await sz(p, codex.bin, ['make', '--prompt', '배지 아이콘, "OPEN" 문구 포함', '--out', 'badge.png', '--allow-text']);
    assert.equal(run.code, 0, run.text);
    const briefText = codex.calls().at(-1).input;
    assert.ok(briefText.includes('Render any quoted text verbatim with clean legible typography; do not add unrequested extra words or watermarks.'), briefText);
    assert.ok(!briefText.includes('No text, letters, logos, or watermarks inside the image.'), briefText);
  } finally {
    p.done();
  }
});

test('--transparent passes RGBA PNGs with alpha===0 (including after resize) and rejects RGB or all-opaque RGBA PNGs', async () => {
  const p = place();
  try {
    const okCodex = fakeCodex(join(p.root, 'rgba-ok'), HAS_SIPS ? { mode: 'rgba-transparent', width: 1254, height: 1254 } : { mode: 'rgba-transparent' });
    const okRun = await sz(p, okCodex.bin, ['make', '--prompt', PROMPT, '--out', 'assets/sprite.png', '--transparent', '--json']);
    assert.equal(okRun.code, 0, okRun.text);
    const sprite = join(p.project, 'assets', 'sprite.png');
    assert.equal(sizeOf(sprite), '1024x1024');
    assert.equal(colorTypeOf(sprite), 6);
    assert.ok(readAlphaZeroRatio(sprite) >= 0.5, 'resized sprite still has real transparent pixels');
    assert.ok(okCodex.calls().at(-1).input.includes('TRUE TRANSPARENT BACKGROUND (RGBA PNG with alpha=0 outside the subject'));

    const rgbCodex = fakeCodex(join(p.root, 'rgb'), 'rgb');
    const targetRgb = join(p.project, 'assets', 'no-alpha.png');
    earlier(targetRgb);
    const rgbRun = await sz(p, rgbCodex.bin, ['make', '--prompt', PROMPT, '--out', 'assets/no-alpha.png', '--transparent']);
    assert.equal(rgbRun.code, 1, rgbRun.text);
    assert.match(rgbRun.err, /알파 채널이 없습니다/);
    assert.equal(readFileSync(targetRgb, 'utf8'), 'an earlier picture');

    const opaqueCodex = fakeCodex(join(p.root, 'opaque'), 'opaque-rgba');
    const targetOpaque = join(p.project, 'assets', 'opaque.png');
    earlier(targetOpaque);
    const opaqueRun = await sz(p, opaqueCodex.bin, ['make', '--prompt', PROMPT, '--out', 'assets/opaque.png', '--transparent']);
    assert.equal(opaqueRun.code, 1, opaqueRun.text);
    assert.match(opaqueRun.err, /투명 픽셀\(alpha=0\)이 부족합니다/);
    assert.equal(readFileSync(targetOpaque, 'utf8'), 'an earlier picture');

    assert.deepEqual(readdirSync(p.tmp), []);
  } finally {
    p.done();
  }
});

test('pre-flight CLI validation rejects invalid flags, sizes, and refs before invoking codex', async () => {
  const p = place();
  try {
    const codex = fakeCodex(p.root, 'ok');
    const goodPng = join(p.project, 'good.png');
    const badImg = join(p.project, 'corrupt.png');
    mkdirSync(join(p.project, 'dir.png'));
    writeFileSync(goodPng, makePng(32, 32));
    writeFileSync(badImg, 'not a real png');
    writeFileSync(join(p.project, 'notes.txt'), 'not a picture');

    const cases = [
      [['make', '--out', 'hero.png'], /--prompt가 없습니다/],
      [['make', '--prompt', PROMPT], /--out <경로>\.png가 없습니다/],
      [['make', '--prompt', PROMPT, '--out', 'hero.jpg'], /\.png로 끝나는/],
      [['make', '--prompt', PROMPT, '--out', 'dir.png'], /폴더입니다/],
      [['make', '--prompt', PROMPT, '--out', 'hero.png', '--size', '800x600'], /1024x1024.*1600x900/],
      [['make', '--prompt', PROMPT, '--out', 'hero.png', '--name', 'hero'], /인자를 읽지 못했습니다/],
      [['draw'], /모르는 명령입니다/],
      [['make', '--prompt', PROMPT, '--out', 'hero.png', '--edit', goodPng, '--edit', goodPng], /--edit은 한 번에 1장만/],
      [
        ['make', '--prompt', PROMPT, '--out', 'hero.png', '--edit', goodPng, '--subject-ref', goodPng, '--subject-ref', goodPng, '--style-ref', goodPng, '--style-ref', goodPng],
        /최대 4장/,
      ],
      [
        ['make', '--prompt', PROMPT, '--out', 'hero.png', '--style-ref', goodPng, '--style-ref', goodPng, '--style-ref', goodPng, '--style-ref', goodPng, '--style-ref', goodPng],
        /최대 4장/,
      ],
      [['make', '--prompt', PROMPT, '--out', 'hero.png', '--edit', badImg], /크기를 읽지 못했습니다/],
    ];
    for (const flag of ['--style-ref', '--subject-ref', '--edit']) {
      cases.push(
        [['make', '--prompt', PROMPT, '--out', 'hero.png', flag, ''], new RegExp(`${flag} 경로가 비어 있습니다`)],
        [['make', '--prompt', PROMPT, '--out', 'hero.png', flag, 'no-such.png'], new RegExp(`${flag} .*no-such\\.png이 없습니다`)],
        [['make', '--prompt', PROMPT, '--out', 'hero.png', flag, '.'], new RegExp(`${flag} .*파일이 아닙니다`)],
        [['make', '--prompt', PROMPT, '--out', 'hero.png', flag, 'notes.txt'], new RegExp(`${flag}는 .*\\.png`)],
      );
    }

    for (const [args, says] of cases) {
      const run = await sz(p, codex.bin, args);
      assert.equal(run.code, 1, `${args.join(' ')}: ${run.text}`);
      assert.match(run.err, says);
    }
    assert.deepEqual(codex.calls(), [], 'codex was not even asked how it is signed in');
  } finally {
    p.done();
  }
});

test('a run past its time limit is stopped, codex with it', async () => {
  const p = place();
  try {
    const codex = fakeCodex(p.root, 'hang');
    const run = await sz(p, codex.bin, ['make', '--prompt', PROMPT, '--out', 'hero.png'], { SZ_IMAGE_TIMEOUT_MS: '1500' });
    assert.equal(run.code, 1, run.text);
    assert.match(run.err, /초 안에 끝나지 않아 중단했습니다/);
    const pid = Number(readFileSync(codex.pid, 'utf8'));
    let alive = true;
    for (let i = 0; i < 40 && alive; i++) {
      try {
        process.kill(pid, 0);
        await new Promise((done) => setTimeout(done, 50));
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, 'codex was ended with the call');
    assert.deepEqual(readdirSync(p.tmp), []);
  } finally {
    p.done();
  }
});

test('codex home denied with EPERM (as the command sandbox does): exit 3, codex not started, run outside the sandbox', { skip: process.platform !== 'darwin' && 'needs chflags (macOS)' }, async () => {
  const p = place();
  try {
    const codex = fakeCodex(p.root, 'ok');
    // An immutable folder refuses writes with EPERM, as Seatbelt does.
    assert.equal(spawnSync('chflags', ['uchg', p.codexHome]).status, 0);
    const run = await sz(p, codex.bin, ['make', '--prompt', PROMPT, '--out', 'hero.png']);
    spawnSync('chflags', ['nouchg', p.codexHome]);
    assert.equal(run.code, 3, run.text);
    assert.match(run.err, /EPERM/);
    assert.match(run.err, /샌드박스 밖에서 다시 실행하세요/);
    assert.deepEqual(codex.calls().map((call) => call.args.join(' ')), ['login status']);
    assert.ok(!existsSync(join(p.project, 'hero.png')));
  } finally {
    spawnSync('chflags', ['nouchg', p.codexHome]);
    p.done();
  }
});

test('a run past its time limit takes the commands codex started with it, each in a session of its own', async () => {
  const p = place();
  const bin = join(p.root, 'bin');
  const pid = join(p.root, 'command.pid');
  mkdirSync(bin);
  // Codex starts each command with setsid (codex-rs, detach_from_tty); `detached` is the same call.
  writeFileSync(join(bin, 'codex'), `#!${process.execPath}
const { spawn } = require('node:child_process');
if (process.argv[2] === 'login') { process.stderr.write('Logged in using ChatGPT\\n'); process.exit(0); }
const command = spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' });
require('node:fs').writeFileSync(${JSON.stringify(pid)}, String(command.pid));
setTimeout(() => process.exit(1), 60_000);
`);
  chmodSync(join(bin, 'codex'), 0o755);
  let command = null;
  try {
    const run = await sz(p, bin, ['make', '--prompt', PROMPT, '--out', 'hero.png'], { SZ_IMAGE_TIMEOUT_MS: '3000' });
    assert.equal(run.code, 1, run.text);
    command = Number(readFileSync(pid, 'utf8'));
    await new Promise((done) => setTimeout(done, 300));
    assert.throws(() => process.kill(command, 0), { code: 'ESRCH' }, 'the command codex was running ended with it');
  } finally {
    try {
      if (command) process.kill(command, 'SIGKILL');
    } catch {
      // ended, as it should
    }
    p.done();
  }
});

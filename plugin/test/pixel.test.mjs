// sz-pixel on small pictures made here. The PNG writer below is the test's own (every filter type, palette, low bit
// depths, tRNS), so reading is not checked against the tool's own writer.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { auditImage, decodePng, encodePng, pyRound, readPng, snapImage } from '../tools/pixel.mjs';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'sz-pixel');
const pixel = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', timeout: 120_000 });

let dir;
before(() => (dir = mkdtempSync(join(tmpdir(), 'sz-pixel-test-'))));
after(() => rmSync(dir, { recursive: true, force: true }));

const paeth = (a, b, c) => {
  const p = a + b - c;
  const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};
const chunk = (type, body) => {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, 'latin1');
  body.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
};
/** A PNG from packed scanlines (no filter byte), each row filtered with type y % 5. */
function png({ width, height, depth = 8, colorType, rows, plte, trns }) {
  const bpp = Math.max(1, (({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 })[colorType] * depth) >> 3);
  const parts = [];
  let prev = Buffer.alloc(rows[0].length);
  rows.forEach((row, y) => {
    const f = y % 5;
    const out = Buffer.alloc(row.length + 1);
    out[0] = f;
    for (let x = 0; x < row.length; x++) {
      const a = x >= bpp ? row[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      const pred = [0, a, b, (a + b) >> 1, paeth(a, b, c)][f];
      out[x + 1] = (row[x] - pred) & 255;
    }
    parts.push(out);
    prev = row;
  });
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = depth;
  head[9] = colorType;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head),
    ...(plte ? [chunk('PLTE', Buffer.from(plte))] : []),
    ...(trns ? [chunk('tRNS', Buffer.from(trns))] : []),
    chunk('IDAT', deflateSync(Buffer.concat(parts))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** An RGBA picture from a list of rows of [r,g,b,a]. */
const picture = (rows) => ({ width: rows[0].length, height: rows.length, data: Uint8Array.from(rows.flat(2)) });
const rgbaRows = ({ width, height, data }) => Array.from({ length: height }, (_, y) => Buffer.from(data.subarray(y * width * 4, (y + 1) * width * 4)));
/** Frames side by side in one sheet. */
const sheet = (frames) => picture(frames[0].map((_, y) => frames.flatMap((f) => f[y])));
const blank = (w, h) => Array.from({ length: h }, () => Array.from({ length: w }, () => [0, 0, 0, 0]));
const fill = (rows, x0, y0, w, h, c) => {
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) rows[y][x] = c;
  return rows;
};

test('reads palette, low-depth grey, RGB with tRNS and every filter type as Pillow does', () => {
  // 2-bit palette, 5x3, index 0 transparent through tRNS.
  const plte = [255, 0, 255, 10, 20, 30, 200, 100, 50, 0, 255, 0];
  const idx = [
    [0, 1, 2, 3, 1],
    [3, 3, 0, 2, 1],
    [1, 0, 0, 0, 2],
  ];
  const packed = idx.map((r) => {
    const b = Buffer.alloc(2);
    r.forEach((v, x) => (b[x >> 2] |= v << (6 - 2 * (x & 3))));
    return b;
  });
  const p = decodePng(png({ width: 5, height: 3, depth: 2, colorType: 3, rows: packed, plte, trns: [0] }));
  idx.flat().forEach((v, i) => assert.deepEqual([...p.data.subarray(i * 4, i * 4 + 4)], [...plte.slice(v * 3, v * 3 + 3), v === 0 ? 0 : 255]));

  // 4-bit grey scales to 0-255 (v * 17).
  const g = decodePng(png({ width: 2, height: 1, depth: 4, colorType: 0, rows: [Buffer.from([0x0f << 4 | 0x03])] }));
  assert.deepEqual([...g.data], [255, 255, 255, 255, 51, 51, 51, 255]);

  // 8-bit RGB with a tRNS colour key: that colour becomes transparent, others opaque.
  const rows = Array.from({ length: 6 }, (_, y) => Buffer.from(Array.from({ length: 4 }, (_, x) => ((x + y) % 2 ? [255, 0, 255] : [x * 40, y * 30, 7])).flat()));
  const c = decodePng(png({ width: 4, height: 6, colorType: 2, rows, trns: [0, 255, 0, 0, 0, 255] }));
  for (let y = 0; y < 6; y++) for (let x = 0; x < 4; x++) assert.deepEqual([...c.data.subarray((y * 4 + x) * 4, (y * 4 + x) * 4 + 4)], (x + y) % 2 ? [255, 0, 255, 0] : [x * 40, y * 30, 7, 255]);

  assert.throws(() => decodePng(Buffer.from('not a png')), /PNG 가 아니다/);
  const interlaced = png({ width: 1, height: 1, colorType: 6, rows: [Buffer.from([1, 2, 3, 4])] });
  interlaced[8 + 8 + 12] = 1; // IHDR interlace byte (CRC no longer matches; the reader does not check it)
  assert.throws(() => decodePng(interlaced), (err) => err.code === 3 && /인터레이스/.test(err.message));
});

test('the tool writes what it reads back', () => {
  const img = picture([
    [[1, 2, 3, 4], [250, 0, 9, 255]],
    [[0, 0, 0, 0], [9, 9, 9, 128]],
  ]);
  assert.deepEqual(decodePng(encodePng(img)), img);
});

test('rounds as Python round() did: ties to even on the exact double', () => {
  assert.equal(pyRound(0.125, 2), 0.12);
  assert.equal(pyRound(0.375, 2), 0.38);
  assert.equal(pyRound(2.675, 2), 2.67); // 2.67499999… as a double
  assert.equal(pyRound(0.16244, 4), 0.1624);
  assert.equal(pyRound(9, 2), 9);
});

test('snap finds pitch 3 in a 3x nearest-upscaled sprite and gives back the sprite', () => {
  const key = [255, 0, 255, 255];
  const colours = [[20, 30, 40], [200, 60, 60], [60, 200, 90], [240, 220, 120], [90, 90, 210]];
  // 12x10 sprite, varied enough that edges fall on every block boundary somewhere.
  const sprite = Array.from({ length: 10 }, (_, y) => Array.from({ length: 12 }, (_, x) => [...colours[(x * 3 + y * 7 + ((x * y) % 4)) % 5], 255]));
  // A 2-block key-coloured margin all round, then every pixel 3x3.
  const framed = [...Array(2).fill(Array(16).fill(key)), ...sprite.map((r) => [key, key, ...r, key, key]), ...Array(2).fill(Array(16).fill(key))];
  const big = framed.flatMap((r) => Array(3).fill(r.flatMap((c) => Array(3).fill(c))));
  const src = join(dir, 'upscaled.png');
  const rows = big.map((r) => Buffer.from(r.flatMap((c) => c.slice(0, 3))));
  writeFileSync(src, png({ width: 48, height: 42, colorType: 2, rows }));
  const out = join(dir, 'snapped.png');
  const ran = pixel('snap', src, out, '--json');
  assert.equal(ran.status, 0, ran.stderr);
  const r = JSON.parse(ran.stdout);
  assert.deepEqual(r.pitch, [3, 3]);
  assert.deepEqual(r.native, [12, 10]);
  assert.equal(r.colours_before, 6);
  assert.equal(r.off_palette_share, null);
  assert.deepEqual(readPng(out), picture(sprite));

  // A palette that holds four of the five colours: the fifth's cells move to the nearest and count as far.
  const pal = colours.slice(0, 4).map(([a, b, c]) => `#${[a, b, c].map((v) => v.toString(16).padStart(2, '0')).join('')}`);
  const { found } = snapImage(readPng(src), { palette: pal });
  const fifth = sprite.flat().filter((c) => c[0] === 90 && c[2] === 210).length;
  assert.equal(found.off_palette_share, pyRound(fifth / 120, 3));

  assert.equal(pixel('snap', src, src).status, 1, 'refuses to write over its input');
});

/** Every pixel s×s. */
const upscale = (rows, s) => rows.flatMap((r) => Array(s).fill(r.flatMap((c) => Array(s).fill(c))));

test('snap keeps the first row and column of a sprite drawn to its edges', () => {
  // 16x16, no margin; neighbours differ by 37 in red or 53 in green, so every block boundary is an edge.
  const sprite = Array.from({ length: 16 }, (_, y) => Array.from({ length: 16 }, (_, x) => [(x * 37) % 256, (y * 53) % 256, ((x + y) * 29) % 256, 255]));
  for (const s of [2, 3, 4]) {
    const big = picture(upscale(sprite, s));
    const { picture: got, found } = snapImage(big);
    assert.deepEqual(found.pitch, [s, s], `pitch at ${s}x`);
    assert.deepEqual(found.native, [16, 16], `size at ${s}x`);
    assert.deepEqual(got, picture(sprite), `pixels at ${s}x`);

    const src = join(dir, `edge-to-edge-${s}x.png`);
    const out = join(dir, `edge-to-edge-${s}x-snapped.png`);
    writeFileSync(src, encodePng(big));
    const ran = pixel('snap', src, out, '--json');
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(JSON.parse(ran.stdout).native, [16, 16]);
    assert.deepEqual(readPng(out), picture(sprite));
  }
});

test('snap keeps a transparent background transparent', () => {
  // 12x12 with no key colour: a ring of empty pixels, holes inside, empty pixels holding a colour of their own (white).
  const _ = [255, 255, 255, 0];
  const colours = [[22, 15, 26], [227, 131, 126], [150, 130, 190], [248, 241, 241]];
  const sprite = Array.from({ length: 12 }, (_r, y) =>
    Array.from({ length: 12 }, (_c, x) => {
      const inside = x >= 2 && x <= 9 && y >= 1 && y <= 10;
      const hole = (x === 5 && y === 5) || (x === 6 && y === 6) || (x === 2 && y === 1) || (x === 9 && y === 10);
      return inside && !hole ? [...colours[(x * 3 + y * 5) % 4], 255] : _;
    }),
  );
  const src = join(dir, 'transparent-4x.png');
  writeFileSync(src, encodePng(picture(upscale(sprite, 4))));
  const { picture: got, found } = snapImage(readPng(src));
  // What is drawn: x 2–9, y 1–10. Empty pixels come out as 0,0,0,0 whatever colour they held.
  const want = picture(sprite.slice(1, 11).map((r) => r.slice(2, 10).map((c) => (c[3] ? c : [0, 0, 0, 0]))));
  assert.deepEqual(found.native, [8, 10]);
  assert.deepEqual(got, want);
  const drawn = (p) => Array.from({ length: p.width * p.height }, (_x, i) => p.data[i * 4 + 3]).filter(Boolean).length;
  assert.equal(drawn(got), 76);
  assert.equal(found.colours_before, 4, 'the colour behind empty pixels is not counted');

  const out = join(dir, 'transparent-4x-snapped.png');
  const ran = pixel('snap', src, out, '--json');
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(readPng(out), want);

  // Black on an empty background that holds black: no colour changes anywhere, only where drawn meets empty.
  const checker = Array.from({ length: 8 }, (_r, y) => Array.from({ length: 8 }, (_c, x) => ((x + y) % 2 ? [0, 0, 0, 255] : [0, 0, 0, 0])));
  const dark = snapImage(picture(upscale(checker, 4)));
  assert.deepEqual(dark.found.pitch, [4, 4]);
  assert.deepEqual(dark.picture, picture(checker));
});

test('snap joins an end cell that only repeats its neighbour, and keeps equal columns of an exact upscale', () => {
  const sprite = Array.from({ length: 16 }, (_, y) => Array.from({ length: 16 }, (_c, x) => [(x * 37) % 256, (y * 53) % 256, ((x + y) * 29) % 256, 255]));
  // At 3x with the first block 1 or 2 px wider and the last 2 px wider: the phase stays below the pitch, so a grid
  // line falls inside the first block.
  for (const extra of [1, 2]) {
    const span = (n) => [...Array(n === 0 ? 3 + extra : n === 15 ? 5 : 3).fill(n)];
    const at = Array.from({ length: 16 }, (_, n) => span(n)).flat();
    const big = picture(at.map((ny) => at.map((nx) => sprite[ny][nx])));
    const { picture: got, found } = snapImage(big);
    assert.deepEqual(found.native, [16, 16], `first block ${3 + extra} px`);
    assert.deepEqual(got, picture(sprite));
  }
  // Exactly 3x, the first two columns and the last two rows the same colours: the end cells are whole and stay.
  const flat = sprite.map((_r, y) => sprite[y === 15 ? 14 : y].map((_c, x, r) => r[x === 1 ? 0 : x]));
  const same = snapImage(picture(upscale(flat, 3)));
  assert.deepEqual(same.found.native, [16, 16]);
  assert.deepEqual(same.picture, picture(flat));
});

test('snap: a cell is drawn when at least half of it is, in the colour of its drawn pixels', () => {
  // 8x8 of distinct colours at 4x, then six blocks spoiled.
  const sprite = Array.from({ length: 8 }, (_, y) => Array.from({ length: 8 }, (_c, x) => [(x * 37) % 256, (y * 53) % 256, 90, 255]));
  const big = upscale(sprite, 4).map((r) => r.map((c) => [...c]));
  const red = [200, 30, 30, 255];
  const white = [255, 255, 255, 0];
  // Block (2,2): left half empty (white behind), right half red. Half drawn: drawn, red, not white.
  for (let y = 8; y < 12; y++) for (let x = 8; x < 12; x++) big[y][x] = x < 10 ? white : red;
  // Block (5,2): three quarters empty. Empty.
  for (let y = 8; y < 12; y++) for (let x = 20; x < 24; x++) big[y][x] = y < 11 ? white : red;
  // Block (4,5): seven faint green pixels (alpha 127), five red, four blue. Red: faint pixels have no say.
  const blue = [30, 30, 200, 255];
  for (let y = 20; y < 24; y++) for (let x = 16; x < 20; x++) {
    const n = (y - 20) * 4 + (x - 16);
    big[y][x] = n < 7 ? [0, 255, 0, 127] : n < 12 ? red : blue;
  }
  // Block (1,4) all at alpha 128: drawn. Block (5,4) all at alpha 127: empty.
  for (let y = 16; y < 20; y++) for (let x = 4; x < 8; x++) big[y][x] = [10, 120, 220, 128];
  for (let y = 16; y < 20; y++) for (let x = 20; x < 24; x++) big[y][x] = [10, 120, 220, 127];
  // Block (6,6): opaque key colour. Empty, and empty is 0,0,0,0 here too.
  for (let y = 24; y < 28; y++) for (let x = 24; x < 28; x++) big[y][x] = [255, 0, 255, 255];
  const { picture: got, found } = snapImage(picture(big));
  assert.deepEqual(found.native, [8, 8]);
  const at = (x, y) => [...got.data.subarray((y * 8 + x) * 4, (y * 8 + x) * 4 + 4)];
  assert.deepEqual(at(2, 2), red);
  assert.deepEqual(at(5, 2), [0, 0, 0, 0]);
  assert.deepEqual(at(4, 5), red);
  assert.deepEqual(at(1, 4), [10, 120, 220, 255]);
  assert.deepEqual(at(5, 4), [0, 0, 0, 0]);
  assert.deepEqual(at(6, 6), [0, 0, 0, 0]);
  assert.deepEqual(at(3, 3), sprite[3][3]);
});

test('audit counts half-transparent and lone pixels', () => {
  const R = [255, 0, 0, 255];
  const B = [0, 0, 255, 255];
  const S = [255, 0, 0, 100]; // half-transparent red: same RGB as R, so it is R's neighbour for loneness
  const _ = [0, 0, 0, 0];
  const img = picture([
    [R, R, _, B],
    [_, _, _, _],
    [B, _, S, R],
    [_, _, B, _],
  ]);
  const r = auditImage(img);
  assert.equal(r.semi_px, 1);
  // Lone: B at (3,0), B at (0,2), B at (2,3). Not lone: the R pair, S and R side by side. 3 of 7 drawn.
  assert.equal(r.isolated_share, pyRound(3 / 7, 4));
  assert.equal(r.colours, 2);
  assert.equal(r.near_dup_pairs, 0);
  assert.equal(r.baseline_range[0], 3);
  // Runs of one RGBA colour: rows give 2,1 | 1,1,1 | 1 ; columns give 1,1 | 1 | 1,1 | 1,1 → gcd 1.
  assert.equal(r.grid_gcd, 1);
});

test('audit counts near-twin colours in Lab', () => {
  const img = picture([[[100, 100, 100, 255], [101, 100, 100, 255], [200, 50, 50, 255]]]);
  assert.equal(auditImage(img).near_dup_pairs, 1);
});

test('jitter: a moving block is not jitter, a 1-px flicker away from it is', () => {
  const frames = (flicker) =>
    [0, 1, 2, 3].map((i) => {
      const f = fill(blank(24, 20), 2, 2, 20, 16, [40, 40, 60, 255]); // the body, still
      fill(f, 4 + i * 2, 6, 6, 6, [230, 200, 80, 255]); // a block moving 2 px a frame
      if (flicker && i === 2) f[16][19] = [41, 40, 60, 255]; // one pixel off by one shade, once
      return f;
    });
  const still = auditImage(sheet(frames(false)), { frames: 4 });
  assert.equal(still.jitter_px, 0);
  assert.ok(still.changed_px > 0);
  assert.equal(still.distinct_frames, 4);
  const flick = auditImage(sheet(frames(true)), { frames: 4 });
  assert.equal(flick.jitter_px, 1);
  assert.equal(flick.changed_px, still.changed_px + 1);
});

test('baseline and centre drift across frames, and --cell splits the same as --frames', () => {
  const frames = [0, 0, 2, 1].map((drop, i) => fill(blank(10, 14), 3 + (i === 3 ? 1 : 0), 4 + drop, 4, 6, [90, 60, 30, 255]));
  const img = sheet(frames);
  const r = auditImage(img, { frames: 4 });
  assert.deepEqual(r.baseline_range, [9, 11]);
  assert.equal(r.centre_drift_px, 1);
  assert.deepEqual(r.cell, [10, 14]);
  assert.deepEqual(auditImage(img, { cell: 10 }), r);
});

test('audit sweeps a folder, leaves out normal maps, and prints Korean or JSON', () => {
  const root = join(dir, 'assets');
  mkdirSync(join(root, 'sub'), { recursive: true });
  const one = encodePng(sheet([fill(blank(6, 6), 1, 1, 3, 4, [10, 200, 10, 255]), fill(blank(6, 6), 1, 2, 3, 4, [10, 200, 10, 255])]));
  writeFileSync(join(root, 'a.png'), one);
  writeFileSync(join(root, 'a.n.png'), one);
  writeFileSync(join(root, 'sub', 'b.png'), one);
  writeFileSync(join(root, 'notes.txt'), 'x');
  const json = pixel('audit', root, '--frames', '2', '--json');
  assert.equal(json.status, 0, json.stderr);
  const rs = JSON.parse(json.stdout);
  assert.deepEqual(rs.map((x) => x.file), [join(root, 'a.png'), join(root, 'sub', 'b.png')]);
  assert.deepEqual(rs[0].baseline_range, [4, 5]);
  const text = pixel('audit', join(root, 'a.png'), '--frames', '2');
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /2프레임/);
  assert.match(text.stdout, /발 기준선 4–5/);

  writeFileSync(join(root, 'sub', 'broken.png'), 'nope');
  const swept = pixel('audit', root, '--json');
  assert.equal(swept.status, 1, 'a file it could not read makes the sweep exit 1');
  assert.match(JSON.parse(swept.stdout).find((x) => x.file.endsWith('broken.png')).error, /PNG 가 아니다/);
});

test('bad arguments exit 1 with a Korean message', () => {
  assert.equal(pixel().status, 1);
  assert.equal(pixel('audit').status, 1);
  assert.match(pixel('audit', 'x.png', '--frames', '2', '--cell', '3').stderr, /함께 쓸 수 없다/);
  assert.match(pixel('audit', join(dir, 'missing.png')).stderr, /없다/);
  assert.match(pixel('snap', 'a.png', 'b.png', '--key', 'zz').stderr, /RRGGBB/);
  assert.match(pixel('audit', 'a.png', '--max-semi', '0').stderr, /모르는 옵션/);
});

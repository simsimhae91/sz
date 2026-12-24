// sz-pixel: figures about pixel art. `audit` measures a sprite or a horizontal sheet (native grid, colours, near-twin
// colours, half-transparent and lone pixels, frames, feet and centre drift, flicker outside the moving part); `snap`
// recovers the native pixel grid of a generated "pixel art" picture and writes it at that size.
// Ported from the 2026-12-14 Python prototypes (pixel-audit.py, pixel-snap.py) under the same definitions, so figures
// measured before stay comparable. Changes to snap since: cells start one pixel later than the prototype's, and the
// part before the first grid line is a cell too, an end cell that only repeats its neighbour joined to it
// (cellsAlong); a cell mostly transparent in the input stays transparent and takes its colour from its drawn pixels
// only, and colours_before leaves out fully transparent pixels, as audit's colours does (snapImage); a border between
// a drawn and an empty pixel is an edge, two empty pixels are none (edges). bestPitch is the prototype's: on an opaque
// picture pitch, grid_fit and phase come out as before.
// No thresholds: it reports figures, a person or a judge decides what they mean.
// Dependency-free: PNG is read and written with node:zlib. Exit: 0 ok, 1 bad input, 3 could not look (a PNG kind
// this tool does not read).

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { crc32, deflateSync, inflateSync } from 'node:zlib';

const LOOK = 3;

export class PixelError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// PNG in and out. Read: grey, grey+alpha, RGB, RGBA, palette; 1–16 bits; tRNS; not interlaced. What comes out is
// what Pillow's convert("RGBA") gives, so both tools see the same pixels (16-bit channels keep the high byte).

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const paeth = (a, b, c) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/** { width, height, data: RGBA bytes, row by row }. */
export function decodePng(buf, name = 'PNG') {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) throw new PixelError(`${name} 는 PNG 가 아니다`);
  let pos = 8;
  let head = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === 'IHDR') head = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), depth: body[8], colorType: body[9], interlace: body[12] };
    else if (type === 'PLTE') palette = body;
    else if (type === 'tRNS') trns = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
  }
  if (!head) throw new PixelError(`${name} 에 IHDR 가 없다 (깨진 PNG)`);
  const { width, height, depth, colorType, interlace } = head;
  const channels = CHANNELS[colorType];
  if (!channels || ![1, 2, 4, 8, 16].includes(depth)) throw new PixelError(`${name}: 이 도구가 읽지 못하는 PNG 형식이다 (색 형식 ${colorType}, ${depth}비트)`, LOOK);
  if (interlace) throw new PixelError(`${name}: 인터레이스 PNG 는 읽지 못한다. 인터레이스 없이 다시 저장한 뒤 돌린다`, LOOK);
  if (colorType === 3 && !palette) throw new PixelError(`${name}: 팔레트 PNG 인데 PLTE 가 없다 (깨진 PNG)`);
  let raw;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch {
    throw new PixelError(`${name}: 그림 데이터를 풀지 못했다 (깨진 PNG)`);
  }
  const bitsPerPixel = channels * depth;
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  const bpp = Math.max(1, bitsPerPixel >> 3);
  if (raw.length < height * (stride + 1)) throw new PixelError(`${name}: 그림 데이터가 모자란다 (깨진 PNG)`);
  const lines = Buffer.alloc(height * stride);
  let prev = Buffer.alloc(stride);
  for (let y = 0, at = 0; y < height; y++) {
    const filter = raw[at++];
    const curr = lines.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const v = raw[at++];
      const a = x >= bpp ? curr[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      if (filter === 0) curr[x] = v;
      else if (filter === 1) curr[x] = (v + a) & 255;
      else if (filter === 2) curr[x] = (v + b) & 255;
      else if (filter === 3) curr[x] = (v + ((a + b) >> 1)) & 255;
      else if (filter === 4) curr[x] = (v + paeth(a, b, c)) & 255;
      else throw new PixelError(`${name}: 모르는 필터 ${filter} (깨진 PNG)`);
    }
    prev = curr;
  }
  // Sample n (0-based, in channel units) of a row, scaled to 8 bits for low depths; `raw16` keeps the full value.
  const sample = (row, n, raw16 = false) => {
    if (depth === 8) return row[n];
    if (depth === 16) return raw16 ? row.readUInt16BE(n * 2) : row[n * 2];
    const bit = n * depth;
    const v = (row[bit >> 3] >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
    return colorType === 3 || raw16 ? v : Math.round((v * 255) / ((1 << depth) - 1));
  };
  const keyGrey = colorType === 0 && trns ? trns.readUInt16BE(0) : null;
  const keyRgb = colorType === 2 && trns ? [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)] : null;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const row = lines.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (colorType === 3) {
        const i = sample(row, x);
        data[o] = palette[i * 3] ?? 0;
        data[o + 1] = palette[i * 3 + 1] ?? 0;
        data[o + 2] = palette[i * 3 + 2] ?? 0;
        data[o + 3] = trns && i < trns.length ? trns[i] : 255;
      } else if (colorType === 0 || colorType === 4) {
        const g = sample(row, x * channels);
        data[o] = data[o + 1] = data[o + 2] = g;
        data[o + 3] = colorType === 4 ? sample(row, x * 2 + 1) : keyGrey !== null && sample(row, x, true) === keyGrey ? 0 : 255;
      } else {
        for (let k = 0; k < 3; k++) data[o + k] = sample(row, x * channels + k);
        data[o + 3] = colorType === 6 ? sample(row, x * 4 + 3) : keyRgb && keyRgb.every((v, k) => sample(row, x * 3 + k, true) === v) ? 0 : 255;
      }
    }
  }
  return { width, height, data };
}

export function readPng(file) {
  if (!existsSync(file)) throw new PixelError(`${file} 가 없다`);
  return decodePng(readFileSync(file), file);
}

const chunk = (type, body) => {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, 'latin1');
  body.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
};

/** 8-bit RGBA PNG bytes, every row unfiltered. */
export function encodePng({ width, height, data }) {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8;
  head[9] = 6;
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) Buffer.from(data.buffer, data.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1);
  return Buffer.concat([SIGNATURE, chunk('IHDR', head), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// ---------------------------------------------------------------------------------------------------------------
// Rounding the way the prototypes rounded: Python's round(x, n) (the nearest decimal, ties to even, on the double's
// exact value) and numpy's np.round to integers (ties to even).

export function pyRound(x, n) {
  if (!Number.isFinite(x)) return x;
  const [whole, frac] = Math.abs(x).toFixed(100).split('.');
  const kept = BigInt(whole + frac.slice(0, n));
  const rest = frac.slice(n);
  const half = '5'.padEnd(rest.length, '0');
  const up = rest > half || (rest === half && kept % 2n === 1n);
  const digits = (kept + (up ? 1n : 0n)).toString().padStart(n + 1, '0');
  const v = Number(n ? `${digits.slice(0, -n)}.${digits.slice(-n)}` : digits);
  return x < 0 && v !== 0 ? -v : v;
}

const roundEven = (v) => {
  const f = Math.floor(v);
  const d = v - f;
  return d < 0.5 ? f : d > 0.5 ? f + 1 : f % 2 === 0 ? f : f + 1;
};

/** numpy's arange(start, stop, step) for the steps used here. */
const arange = (start, stop, step) => {
  const n = Math.max(0, Math.ceil((stop - start) / step));
  return Array.from({ length: n }, (_, i) => start + i * step);
};

// ---------------------------------------------------------------------------------------------------------------
// audit

const SRGB_TO_XYZ = [
  [0.4124, 0.3576, 0.1805],
  [0.2126, 0.7152, 0.0722],
  [0.0193, 0.1192, 0.9505],
];
const WHITE = [0.95047, 1.0, 1.08883];

/** CIE Lab of an 8-bit sRGB colour (D65), as the prototype computed it. */
export function lab(r, g, b) {
  const c = [r, g, b].map((v) => {
    const s = v / 255;
    return s > 0.04045 ? ((s + 0.055) / 1.055) ** 2.4 : s / 12.92;
  });
  const f = SRGB_TO_XYZ.map((m, i) => {
    const t = (c[0] * m[0] + c[1] * m[1] + c[2] * m[2]) / WHITE[i];
    return t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
  });
  return [116 * f[1] - 16, 500 * (f[0] - f[1]), 200 * (f[1] - f[2])];
}

/** Colours counted for near twins only up to this many (the pairs grow with the square); past it near_dup_pairs is null. */
const NEAR_LIMIT = 600;

/** One frame cut out of a sheet: { w, h, data } RGBA. */
function cutFrame(img, x0, w) {
  const data = new Uint8Array(w * img.height * 4);
  for (let y = 0; y < img.height; y++) data.set(img.data.subarray((y * img.width + x0) * 4, (y * img.width + x0 + w) * 4), y * w * 4);
  return { w, h: img.height, data };
}

const pack = (d, i) => d[i] * 0x1000000 + d[i + 1] * 0x10000 + d[i + 2] * 0x100 + d[i + 3];
const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));

/** Run lengths of one colour (RGBA) along rows and columns of the drawn area; their gcd and the share of 1-px runs. */
function runsGcd({ w, h, data }) {
  const lens = new Map();
  const add = (run) => run && lens.set(run, (lens.get(run) ?? 0) + 1);
  const walk = (outer, inner, at) => {
    for (let o = 0; o < outer; o++) {
      let run = 0;
      let prev = null;
      for (let i = 0; i < inner; i++) {
        const k = at(o, i) * 4;
        if (data[k + 3] === 0) {
          add(run);
          run = 0;
          prev = null;
          continue;
        }
        const px = pack(data, k);
        if (px === prev) run++;
        else {
          add(run);
          run = 1;
          prev = px;
        }
      }
      add(run);
    }
  };
  walk(h, w, (y, x) => y * w + x);
  walk(w, h, (x, y) => y * w + x);
  let g = 0;
  let total = 0;
  for (const [len, n] of lens) {
    g = gcd(g, len);
    total += n;
  }
  return { g, ones: (lens.get(1) ?? 0) / Math.max(1, total) };
}

function frameStats({ w, h, data }) {
  let semi = 0;
  let iso = 0;
  let drawn = 0;
  let base = -1;
  let sumX = 0;
  const key = (x, y) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return -2;
    const k = (y * w + x) * 4;
    return data[k + 3] > 0 ? data[k] * 0x10000 + data[k + 1] * 0x100 + data[k + 2] : -1;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = data[(y * w + x) * 4 + 3];
      if (a > 0 && a < 255) semi++;
      if (a === 0) continue;
      drawn++;
      base = y;
      sumX += x;
      const c = key(x, y);
      if (key(x, y - 1) !== c && key(x, y + 1) !== c && key(x - 1, y) !== c && key(x + 1, y) !== c) iso++;
    }
  }
  return { semi, iso, drawn, base, cx: drawn ? sumX / drawn : -1 };
}

/**
 * Pixels that change somewhere outside the part meant to move. Changed = differs from frame 1 in any channel in any
 * later frame. The moving part = changed density of at least 0.3 in the 5x5 window around a pixel (outside the frame
 * counts as unchanged), grown by 1 px to the 4 neighbours. Stray = changed and outside that part.
 */
export function jitter(frames) {
  const { w, h } = frames[0];
  const ref = frames[0].data;
  const changed = new Uint8Array(w * h);
  for (const f of frames.slice(1)) {
    for (let i = 0; i < w * h; i++) {
      if (changed[i]) continue;
      const k = i * 4;
      if (f.data[k] !== ref[k] || f.data[k + 1] !== ref[k + 1] || f.data[k + 2] !== ref[k + 2] || f.data[k + 3] !== ref[k + 3]) changed[i] = 1;
    }
  }
  const dense = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let n = 0;
      for (let dy = -2; dy <= 2; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -2; dx <= 2; dx++) {
          const xx = x + dx;
          if (xx >= 0 && xx < w) n += changed[yy * w + xx];
        }
      }
      dense[y * w + x] = n / 25 >= 0.3 ? 1 : 0;
    }
  }
  const at = (x, y) => x >= 0 && y >= 0 && x < w && y < h && dense[y * w + x] === 1;
  let total = 0;
  let stray = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!changed[y * w + x]) continue;
      total++;
      if (!(at(x, y) || at(x, y - 1) || at(x, y + 1) || at(x - 1, y) || at(x + 1, y))) stray++;
    }
  }
  return { changed: total, stray };
}

/**
 * The prototype's figures for one image. `frames` splits a horizontal sheet into that many equal cells, `cell` gives
 * the cell width instead; neither means one frame. Columns past the last whole cell are left out of the frames.
 */
export function auditImage(img, { frames, cell, file } = {}) {
  const { width: W, height: H, data } = img;
  let n = cell ? Math.floor(W / cell) : frames || 1;
  if (n < 1) throw new PixelError(`${file ?? '그림'}: 칸 너비 ${cell} 가 그림 너비 ${W} 보다 크다`);
  const cw = Math.floor(W / n);
  if (cw < 1) throw new PixelError(`${file ?? '그림'}: 너비 ${W} 를 ${n} 프레임으로 나눌 수 없다`);
  const fr = Array.from({ length: n }, (_, i) => cutFrame(img, i * cw, cw));

  const seen = new Set();
  for (let i = 0; i < W * H; i++) if (data[i * 4 + 3] > 0) seen.add(data[i * 4] * 0x10000 + data[i * 4 + 1] * 0x100 + data[i * 4 + 2]);
  let near = null;
  if (seen.size <= NEAR_LIMIT) {
    const labs = [...seen].map((c) => lab(c >> 16, (c >> 8) & 255, c & 255));
    near = 0;
    for (let i = 0; i < labs.length; i++) {
      for (let j = i + 1; j < labs.length; j++) {
        const d = Math.sqrt((labs[i][0] - labs[j][0]) ** 2 + (labs[i][1] - labs[j][1]) ** 2 + (labs[i][2] - labs[j][2]) ** 2);
        if (d < 3 && d > 0) near++;
      }
    }
  }
  const { g, ones } = runsGcd(fr[0]);
  const st = fr.map(frameStats);
  const distinct = new Set(fr.map((f) => createHash('sha1').update(f.data).digest('hex'))).size;
  const { changed, stray } = n > 1 ? jitter(fr) : { changed: 0, stray: 0 };
  const drawn = st.reduce((s, f) => s + f.drawn, 0);
  const bases = st.map((f) => f.base);
  const cxs = st.map((f) => f.cx);
  return {
    file,
    size: [W, H],
    frames: n,
    cell: [cw, H],
    colours: seen.size,
    near_dup_pairs: near,
    grid_gcd: g,
    single_px_run_share: pyRound(ones, 3),
    semi_px: st.reduce((s, f) => s + f.semi, 0),
    isolated_share: pyRound(st.reduce((s, f) => s + f.iso, 0) / Math.max(1, drawn), 4),
    distinct_frames: distinct,
    baseline_range: [Math.min(...bases), Math.max(...bases)],
    centre_drift_px: pyRound(Math.max(...cxs) - Math.min(...cxs), 2),
    changed_px: changed,
    jitter_px: stray,
  };
}

/** Files to audit: PNG files as given, and every PNG under a folder (normal maps, *.n.png, left out), sorted. */
export function auditTargets(paths) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith('.')) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.png$/i.test(name) && !/\.n\.png$/i.test(name)) out.push(p);
    }
  };
  for (const p of paths) {
    if (!existsSync(p)) throw new PixelError(`${p} 가 없다`);
    if (statSync(p).isDirectory()) walk(p);
    else out.push(p);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// snap

/**
 * Edges at each boundary between columns (axis 'x') or rows ('y'): one pixel drawn (alpha 128 or more) and the other
 * not, or both drawn and a colour channel jumping by more than 24. Two empty pixels make no edge, whatever colour they
 * hold. (The prototype compared colour only; on an opaque picture the two are the same.)
 */
function edges({ width: W, height: H, data }, axis) {
  const across = axis === 'x';
  const e = new Array(across ? W - 1 : H - 1).fill(0);
  for (let y = 0; y < (across ? H : H - 1); y++) {
    for (let x = 0; x < (across ? W - 1 : W); x++) {
      const a = (y * W + x) * 4;
      const b = across ? a + 4 : a + W * 4;
      const drawn = data[a + 3] >= 128;
      if (drawn !== data[b + 3] >= 128) e[across ? x : y]++;
      else if (drawn && (Math.abs(data[a] - data[b]) > 24 || Math.abs(data[a + 1] - data[b + 1]) > 24 || Math.abs(data[a + 2] - data[b + 2]) > 24)) e[across ? x : y]++;
    }
  }
  return e;
}

/**
 * The pitch (2 to 39.75 in quarter steps) and phase (half steps) whose grid lines catch the most edges beyond what
 * as many lines at random would: score = share of edges on a line − share of boundaries that are lines.
 */
export function bestPitch(e, lo = 2, hi = 40) {
  let best = [0, lo, 0];
  const tot = e.reduce((s, v) => s + v, 0) + 1e-9;
  for (const p of arange(lo, hi, 0.25)) {
    for (const ph of arange(0, p, 0.5)) {
      let hit = 0;
      let lines = 0;
      for (const v of arange(ph, e.length, p)) {
        const at = roundEven(v);
        if (at >= e.length) continue;
        hit += e[at];
        lines++;
      }
      const score = hit / tot - lines / e.length;
      if (score > best[0]) best = [score, p, ph];
    }
  }
  return best;
}

/**
 * The picture cut at the grid lines bestPitch scored: [start, end) pixel ranges from 0 to size, the part before the
 * first line and the part after the last one included. Edge e[x] lies between pixels x and x+1, so a line at
 * round(phase + k·pitch) ends one cell and starts the next one pixel later. (The prototype started cells at the edge
 * index itself, one pixel early on both axes: at pitch 9 most of a cell still fell in the right block, at pitch 3
 * only 4 of 9 pixels did. Pitch, grid_fit and phase are unchanged by this.)
 * A cell at either end narrower than the pitch, whose line has no edge on it or a pixel to either side, is joined to
 * its neighbour: the phase is below one pitch, so when the first or last block is wider than the pitch a line falls
 * inside it and would cut it into two cells of the same colours.
 */
function cellsAlong(phase, pitch, size, e) {
  const cells = [];
  let start = 0;
  for (let k = 0; start < size; k++) {
    const end = Math.min(size, roundEven(phase + k * pitch) + 1);
    if (end <= start) continue;
    cells.push([start, end]);
    start = end;
  }
  const inside = ([s, t], line) => t - s < pitch && !e.slice(Math.max(0, line - 1), line + 2).some(Boolean);
  if (cells.length > 1 && inside(cells[0], cells[0][1] - 1)) cells.splice(0, 2, [0, cells[1][1]]);
  if (cells.length > 1 && inside(cells.at(-1), cells.at(-1)[0] - 1)) cells.splice(-2, 2, [cells.at(-2)[0], size]);
  return cells;
}

const parseHex = (hex, what) => {
  const h = String(hex).trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(h)) throw new PixelError(`${what} 의 ${hex} 는 RRGGBB 색이 아니다`);
  return [0, 2, 4].map((k) => parseInt(h.slice(k, k + 2), 16));
};

/**
 * The native picture behind a generated "pixel art" image: grid from bestPitch on both axes (one pitch, their mean).
 * A cell less than half of whose pixels are drawn (alpha 128 or more) is empty; any other takes the most common colour
 * of its drawn pixels (first seen wins a tie), fully opaque, and is emptied too when that colour is within 90 (sum of
 * |ΔR|+|ΔG|+|ΔB|) of the key colour. Empty cells are 0,0,0,0. Optionally each drawn cell is moved to the nearest
 * palette colour; then the picture is trimmed to what is drawn.
 */
export function snapImage(img, { key = 'FF00FF', palette = null } = {}) {
  const { width: W, height: H, data } = img;
  const kr = parseHex(key, '--key');
  const ex = edges(img, 'x');
  const ey = edges(img, 'y');
  const [sx, px, phx] = bestPitch(ex);
  const [sy, py, phy] = bestPitch(ey);
  const p = (px + py) / 2;
  const xs = cellsAlong(phx, p, W, ex);
  const ys = cellsAlong(phy, p, H, ey);
  const gw = xs.length;
  const gh = ys.length;
  const out = new Uint8Array(gw * gh * 4);
  for (let j = 0; j < gh; j++) {
    const [y0, y1] = ys[j];
    for (let i = 0; i < gw; i++) {
      const [x0, x1] = xs[i];
      const counts = new Map();
      let drawn = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const k = (y * W + x) * 4;
          if (data[k + 3] < 128) continue;
          const c = data[k] * 0x10000 + data[k + 1] * 0x100 + data[k + 2];
          counts.set(c, (counts.get(c) ?? 0) + 1);
          drawn++;
        }
      }
      if (drawn * 2 < (y1 - y0) * (x1 - x0)) continue;
      let top = -1;
      let most = 0;
      for (const [c, n] of counts) if (n > most) [top, most] = [c, n];
      const rgb = [top >> 16, (top >> 8) & 255, top & 255];
      const keyed = Math.abs(rgb[0] - kr[0]) + Math.abs(rgb[1] - kr[1]) + Math.abs(rgb[2] - kr[2]) < 90;
      if (!keyed) out.set([...rgb, 255], (j * gw + i) * 4);
    }
  }
  let off = null;
  if (palette) {
    const P = palette.map((h) => parseHex(h, '--palette'));
    let drawn = 0;
    let far = 0;
    for (let i = 0; i < gw * gh; i++) {
      const k = i * 4;
      if (out[k + 3] !== 255) continue;
      let bi = 0;
      let bd = Infinity;
      P.forEach((c, n) => {
        const d = Math.sqrt((out[k] - c[0]) ** 2 + (out[k + 1] - c[1]) ** 2 + (out[k + 2] - c[2]) ** 2);
        if (d < bd) [bi, bd] = [n, d];
      });
      drawn++;
      if (bd > 30) far++;
      out.set(P[bi], k);
    }
    off = drawn ? pyRound(far / drawn, 3) : null;
  }
  let [minX, minY, maxX, maxY] = [gw, gh, -1, -1];
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      if (!out[(y * gw + x) * 4 + 3]) continue;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
  }
  let picture = { width: gw, height: gh, data: out };
  if (maxX >= 0) {
    const tw = maxX - minX + 1;
    const th = maxY - minY + 1;
    const t = new Uint8Array(tw * th * 4);
    for (let y = 0; y < th; y++) t.set(out.subarray(((minY + y) * gw + minX) * 4, ((minY + y) * gw + maxX + 1) * 4), y * tw * 4);
    picture = { width: tw, height: th, data: t };
  }
  const before = new Set();
  for (let i = 0; i < W * H; i++) if (data[i * 4 + 3] > 0) before.add(data[i * 4] * 0x10000 + data[i * 4 + 1] * 0x100 + data[i * 4 + 2]);
  return {
    picture,
    found: {
      pitch: [pyRound(px, 2), pyRound(py, 2)],
      grid_fit: [pyRound(sx, 3), pyRound(sy, 3)],
      native: [picture.width, picture.height],
      colours_before: before.size,
      off_palette_share: off,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Command line

const USAGE = `사용법:
  sz-pixel audit <그림.png | 폴더>… [--frames N | --cell W] [--json]
      도트 스프라이트나 가로로 이어 붙인 시트를 잰다: 원래 격자(같은 색 연속 길이의 최대공약수), 1px 연속 비율,
      색 수, 거의 같은 색 쌍(ΔE<3, 색이 ${NEAR_LIMIT}개 이하일 때만), 반투명 픽셀, 외톨이 픽셀 비율, 서로 다른 프레임 수,
      프레임마다 발 기준선(가장 아래 칠한 줄)과 중심 x 의 흔들림, 움직이는 부분 밖에서 바뀐 픽셀(지터).
      --frames 는 시트의 프레임 수, --cell 은 한 칸의 너비. 둘 다 없으면 그림 하나를 한 프레임으로 본다.
      폴더를 주면 그 아래 PNG 전부(노멀 맵 *.n.png 제외)를 같은 --frames/--cell 로 잰다.
  sz-pixel snap <입력.png> <출력.png> [--key RRGGBB] [--palette "#hex …"] [--json]
      생성한 '도트풍' 그림에서 원래 픽셀 격자를 찾아 그 크기로 다시 쓴다: 색 경계(칠한 곳과 빈 곳 사이 포함)와
      가장 잘 맞는 간격·위상, 칸마다 가장 많은 색(평균 아님), 원본에서 절반 넘게 비어 있는(알파 128 미만) 칸과
      --key 색(기본 FF00FF)에 가까운 칸은 투명, --palette 를 주면 칸마다 가장 가까운 팔레트 색으로 바꾸고
      팔레트에서 먼 칸의 비율을 알려 준다. 칠한 부분만 남게 잘라 낸다.

  기준값은 넣지 않았다: 수치만 알려 주고, 좋고 나쁨은 사람이나 판정자가 정한다.
  exit: 0 됨, 1 입력이 틀림, 3 볼 수 없음(이 도구가 읽지 못하는 PNG 형식).`;

function parseArgs(argv) {
  const words = [];
  const opts = {};
  const valued = { '--frames': 'frames', '--cell': 'cell', '--key': 'key', '--palette': 'palette' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg.startsWith('--')) {
      const [flag, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
      const name = valued[flag];
      if (!name) throw new PixelError(`모르는 옵션: ${flag}\n\n${USAGE}`);
      const value = inline ?? argv[++i];
      if (value === undefined) throw new PixelError(`${flag} 뒤에 값이 없다`);
      if (name === 'frames' || name === 'cell') {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1) throw new PixelError(`${flag} 는 1 이상의 정수를 받는다, ${value} 는 아니다`);
        opts[name] = n;
      } else if (name === 'palette') {
        opts.palette = value.split(/[\s,]+/).filter(Boolean);
        if (!opts.palette.length) throw new PixelError('--palette 에 색이 없다');
        opts.palette.forEach((h) => parseHex(h, '--palette'));
      } else {
        parseHex(value, '--key');
        opts.key = value.replace(/^#/, '');
      }
    } else words.push(arg);
  }
  return { words, opts };
}

const pct = (v, digits = 1) => `${pyRound(v * 100, digits)}%`;

function renderAudit(r) {
  if (r.error) return `${r.file}\n  읽지 못함: ${r.error}`;
  const [W, H] = r.size;
  const lines = [`${r.file} ${W}x${H}${r.frames > 1 ? `, ${r.frames}프레임(칸 ${r.cell[0]}x${r.cell[1]})` : ', 한 프레임'}`];
  lines.push(`  색 ${r.colours} · 거의 같은 색 쌍(ΔE<3) ${r.near_dup_pairs ?? `안 셈(색 ${NEAR_LIMIT}개 초과)`} · 격자 최대공약수 ${r.grid_gcd} · 1px 연속 ${pct(r.single_px_run_share)}`);
  lines.push(`  반투명 ${r.semi_px} · 외톨이 ${pct(r.isolated_share, 2)} · 서로 다른 프레임 ${r.distinct_frames}/${r.frames}`);
  if (r.frames > 1) lines.push(`  발 기준선 ${r.baseline_range[0]}–${r.baseline_range[1]} · 중심 흔들림 ${r.centre_drift_px}px · 바뀐 픽셀 ${r.changed_px} · 움직이는 부분 밖(지터) ${r.jitter_px}`);
  else lines.push(`  발 기준선 ${r.baseline_range[0]} (한 프레임이라 흔들림·지터는 재지 않음)`);
  return lines.join('\n');
}

function renderSnap(r) {
  return [
    `${r.out} ${r.native[0]}x${r.native[1]} (원본 색 ${r.colours_before})`,
    `  격자 간격 가로 ${r.pitch[0]} · 세로 ${r.pitch[1]} · 맞음 가로 ${r.grid_fit[0]} · 세로 ${r.grid_fit[1]}`,
    r.off_palette_share === null ? '' : `  팔레트에서 먼 칸(거리 30 초과) ${pct(r.off_palette_share)}`,
  ]
    .filter(Boolean)
    .join('\n');
}

export async function main(argv) {
  const [command, ...rest] = argv;
  const { words, opts } = parseArgs(rest);
  if (!command || command === 'help' || command === '--help' || command === '-h' || opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return command ? 0 : 1;
  }
  if (command === 'audit') {
    if (!words.length) throw new PixelError(`audit 에는 그림이나 폴더가 하나 이상 필요하다\n\n${USAGE}`);
    if (opts.frames && opts.cell) throw new PixelError('--frames 와 --cell 은 함께 쓸 수 없다: 하나만 준다');
    if (opts.key || opts.palette) throw new PixelError('--key 와 --palette 는 snap 의 옵션이다');
    const files = auditTargets(words);
    if (!files.length) throw new PixelError(`${words.join(', ')} 아래에 잴 PNG 가 없다`);
    const one = files.length === 1 && !statSync(words[0]).isDirectory();
    const results = [];
    let failed = 0;
    for (const file of files) {
      try {
        results.push(auditImage(readPng(file), { frames: opts.frames, cell: opts.cell, file }));
      } catch (err) {
        if (!(err instanceof PixelError) || one) throw err;
        failed++;
        results.push({ file, error: err.message });
      }
    }
    process.stdout.write(`${opts.json ? JSON.stringify(one ? results[0] : results, null, 2) : results.map(renderAudit).join('\n\n')}\n`);
    return failed ? 1 : 0;
  }
  if (command === 'snap') {
    if (words.length !== 2) throw new PixelError(`snap 에는 입력과 출력 PNG 경로 두 개가 필요하다\n\n${USAGE}`);
    if (opts.frames || opts.cell) throw new PixelError('--frames 와 --cell 은 audit 의 옵션이다');
    const [src, dst] = words.map((w) => resolve(w));
    if (src === dst) throw new PixelError('출력이 입력과 같은 파일이다: 원본을 덮지 않게 다른 경로를 준다');
    const { picture, found } = snapImage(readPng(src), { key: opts.key, palette: opts.palette });
    writeFileSync(dst, encodePng(picture));
    const r = { out: dst, ...found };
    process.stdout.write(`${opts.json ? JSON.stringify(r, null, 2) : renderSnap(r)}\n`);
    return 0;
  }
  throw new PixelError(`모르는 명령: ${command}\n\n${USAGE}`);
}

const invoked = basename(process.argv[1] ?? '');
if (invoked === 'sz-pixel' || invoked === 'pixel.mjs') {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`${err instanceof PixelError ? err.message : (err?.stack ?? String(err))}\n`);
      process.exit(err instanceof PixelError ? err.code : 1);
    },
  );
}

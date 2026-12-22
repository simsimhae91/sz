// sz-film on tiny videos made here by ffmpeg itself.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { eventsOf, shotsOf, videoLinkIn } from '../tools/film.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, '..', 'bin', 'sz-film');
const TOOL = join(HERE, '..', 'tools', 'film.mjs');
const noFfmpeg = spawnSync('ffmpeg', ['-version']).error || spawnSync('ffprobe', ['-version']).error ? 'ffmpeg or ffprobe is not on PATH (brew install ffmpeg): film tests that need real video skipped' : false;

const film = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', timeout: 120_000 });
// Async, so a server in this process can answer the child.
const filmAsync = (...args) =>
  new Promise((done) => {
    const child = spawn(process.execPath, [BIN, ...args]);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (status) => done({ status, stdout, stderr }));
  });
const ffmpeg = (...args) => {
  const ran = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
};
const pngSize = (file) => {
  const b = readFileSync(file);
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
};

let dir;
let clip; // 2 s at 60 fps: a square moving right, a 2-frame white flash at 0.5 s, held still 1.0–1.1 s, grey from 1.5 s
let cut; // 1 s red then 1 s blue at 30 fps: one cut at 1.0 s

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'sz-film-test-'));
  if (noFfmpeg) return;
  clip = join(dir, 'test.mp4');
  ffmpeg('-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=60:d=2', '-f', 'lavfi', '-i', 'color=c=white:s=80x80:r=60:d=2', '-filter_complex',
    "[0][1]overlay=x='if(between(t\\,1.0\\,1.1)\\,120\\,mod(t*300\\,240))':y=50,drawbox=enable='between(t\\,0.5\\,0.53)':x=0:y=0:w=iw:h=ih:color=white:t=fill,drawbox=enable='gte(t\\,1.5)':x=0:y=0:w=iw:h=ih:color=gray:t=fill",
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '60', clip);
  cut = join(dir, 'cut.mp4');
  ffmpeg('-f', 'lavfi', '-i', 'color=c=red:s=160x90:r=30:d=1', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=30:d=1', '-filter_complex', '[0][1]concat=n=2:v=1[v]', '-map', '[v]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', cut);
});
after(() => rmSync(dir, { recursive: true, force: true }));

/** A timeline of `n` frames at 60 a second, each moving `motion`, with what `change` says changed. */
const timeline = (n, motion, change = () => ({})) =>
  Array.from({ length: n }, (_, i) => {
    const f = { n: i, t: Math.round((i / 60) * 1000) / 1000, luma: 40, chroma: 20, motion: i === 0 ? 0 : motion, changed: 0.05 };
    return { ...f, ...change(f) };
  });

test("a flash, a cut and a drop in movement are told apart by the frames' figures alone (the earlier version's numbers)", () => {
  const frames = timeline(120, 6, (f) =>
    f.n === 30 || f.n === 31 ? { luma: 200, motion: 80, changed: 1 }
      : f.n >= 60 && f.n < 66 ? { motion: 0.3 }
      : f.n === 90 ? { motion: 60, changed: 0.9 }
      : f.n === 100 ? { motion: 45, changed: 0.2 }
      : {});
  const events = eventsOf(frames, 60);
  assert.deepEqual(events.map((e) => [e.kind, e.n, e.frames, e.ms]), [['flash', 30, 2, 33], ['drop', 60, 6, 100], ['cut', 90, 1, 17]]);
  assert.equal(events[0].said, '밝기가 160 올라 2프레임(33 ms) 이어진 뒤 돌아온다');
  assert.equal(events[1].said, '움직이던 화면(change 6.0)의 움직임이 6프레임(100 ms) 동안 5분의 1 아래로 떨어졌다가 돌아온다');
  assert.equal(events[2].said, '화면의 90%가 한 번에 바뀐다');
  assert.deepEqual(shotsOf(frames, events).map((s) => [s.from, s.to]), [[0, 89], [90, 119]]);
  const strobe = eventsOf(timeline(60, 4, (f) => (f.n >= 20 && f.n <= 30 && f.n % 2 === 0 ? { motion: 70, changed: 0.8 } : {})), 60);
  assert.deepEqual(strobe.filter((e) => e.kind === 'cut').map((e) => e.n), [20]);
  assert.deepEqual(eventsOf(timeline(60, 0.1), 60), []);
  // 24 a second inside 60 repeats frames 3,2,3,2: its pace, not drops. A hold of six still frames among them still is one.
  assert.deepEqual(eventsOf(timeline(120, 5, (f) => ([1, 2, 4].includes(f.n % 5) ? {} : { motion: 0 })), 60).filter((e) => e.kind === 'drop'), []);
  const held = timeline(120, 5, (f) => (f.n >= 60 && f.n < 66 ? { motion: 0 } : [1, 2, 4].includes(f.n % 5) ? {} : { motion: 0 }));
  assert.deepEqual(eventsOf(held, 60).filter((e) => e.kind === 'drop').map((e) => [e.n, e.frames]), [[60, 6]]);
});

test('a page is read for the video it points to', () => {
  const base = 'https://example.test/games/a/';
  assert.equal(videoLinkIn('<meta content="/v/t.mp4?x=1&amp;y=2" property="og:video">', base), 'https://example.test/v/t.mp4?x=1&y=2');
  assert.equal(videoLinkIn('<video controls><source src="clip.webm" type="video/webm"></video>', base), 'https://example.test/games/a/clip.webm');
  assert.equal(videoLinkIn('<script>var u="https://cdn.test/x/master.m3u8";</script>', base), 'https://cdn.test/x/master.m3u8');
  assert.equal(videoLinkIn('<img src="a.png"><a href="b.html">b</a>', base), null);
});

test('measure gives the figures, the shots and where to look, with the earlier version\'s definitions', { skip: noFfmpeg }, () => {
  const out = join(dir, 'measured');
  const run = film('measure', clip, '--out', out);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^test\.mp4: 320x180, 60 fps, 2\.00 s, 120 프레임\n/);
  assert.match(run.stdout, /\n {2}flash 0\.50 s \(프레임 30\): 밝기가 \d+ 올라 2프레임\(33 ms\) 이어진 뒤 돌아온다\n/);
  assert.match(run.stdout, /\n {2}drop 1\.02 s \(프레임 61\): 움직이던 화면\(change [\d.]+\)의 움직임이 6프레임\(100 ms\)/);
  assert.match(run.stdout, /shot 2개 · cut 1개 · flash 1개 · drop 1개/);
  assert.equal(JSON.parse(readFileSync(join(out, 'timeline.json'), 'utf8')).length, 120);
  const json = JSON.parse(film('measure', clip, '--json').stdout);
  assert.deepEqual(Object.keys(json.summary), ['luma', 'chroma', 'meanChange', 'stillFrames', 'stillShare', 'lumaQuartiles', 'chromaQuartiles']);
  assert.deepEqual(json.shots.map((s) => [s.from, s.to]), [[0, 89], [90, 119]]);
  assert.deepEqual(json.events.map((e) => [e.kind, e.n]), [['flash', 30], ['drop', 61], ['cut', 90]]);

  const twoColours = JSON.parse(film('measure', cut, '--json').stdout);
  assert.deepEqual(twoColours.events.map((e) => [e.kind, e.n, e.t]), [['cut', 30, 1]]);
  assert.equal(twoColours.shots.length, 2);
});

test('sheet --at cuts a moment frame by frame: each cell numbered and timed, the picture\'s shift read', { skip: noFfmpeg }, () => {
  const out = join(dir, 'sheet');
  const run = film('sheet', clip, '--out', out, '--at', '0.9', '--count', '12');
  assert.equal(run.status, 0, run.stderr);
  const path = join(out, 'at-0.90-1.png');
  assert.match(run.stdout, new RegExp(`\n시트 ${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(가로 4칸 x 3줄,`));
  assert.ok(existsSync(path));
  const [w, h] = pngSize(path);
  assert.equal(w, 2 * 12 + 4 * 480 + 3 * 8);
  assert.ok(h > 3 * 270, `sheet height ${h}`);
  const cells = run.stdout.split('\n').filter((line) => /^ +\d+ {2}#\d+/.test(line));
  assert.equal(cells.length, 12);
  assert.match(cells[0], /^ {3}1 {2}#54 {2}0\.900 s {2}luma [\d.]+ {2}chroma [\d.]+ {2}change [\d.]+ {2}\S+frame-000054\.jpg$/);
  assert.match(cells[1], /^ {3}2 {2}#55 {2}0\.917 s .* moved [56],0 px /);
  assert.equal(readdirSync(join(out, 'at-0.90')).filter((name) => name.endsWith('.jpg')).length, 12);
  const kept = JSON.parse(readFileSync(join(out, 'sheet.json'), 'utf8'));
  assert.deepEqual(kept.sheets[0].cells.slice(0, 2).map((c) => [c.cell, c.row, c.col, c.n]), [[1, 1, 1, 54], [2, 1, 2, 55]]);

  // Past the last frame is said to be so, also at the film's very end (an empty choice would have been every frame).
  for (const at of ['9', '2']) {
    const late = film('sheet', clip, '--out', out, '--at', at);
    assert.equal(late.status, 1, at);
    assert.match(late.stderr, new RegExp(`--at ${at}: 영상 길이는 2\\.00 s, 마지막 프레임은 1\\.98 s 에 있다`));
  }
});

test('sheet with no option gives a frame per shot; --every gives a frame every so many seconds', { skip: noFfmpeg }, () => {
  const overview = film('sheet', cut, '--out', join(dir, 'overview'));
  assert.equal(overview.status, 0, overview.stderr);
  const cells = overview.stdout.split('\n').filter((line) => /^ +\d+ {2}#\d+/.test(line));
  assert.deepEqual(cells.map((line) => /#(\d+) .* shot (\d+)/.exec(line).slice(1).map(Number)), [[14, 1], [44, 2]]);
  assert.ok(existsSync(join(dir, 'overview', 'overview-1.png')));

  const every = film('sheet', clip, '--out', join(dir, 'every'), '--every', '0.5');
  assert.equal(every.status, 0, every.stderr);
  const times = every.stdout.split('\n').filter((line) => /^ +\d+ {2}#\d+/.test(line)).map((line) => /#(\d+) {2}([\d.]+) s/.exec(line).slice(1).join('@'));
  assert.deepEqual(times, ['0@0.000', '30@0.500', '60@1.000', '90@1.500']);

  const both = film('sheet', clip, '--out', join(dir, 'every'), '--every', '0.5', '--count', '3');
  assert.equal(both.status, 1);
});

test('a folder of frames is measured and laid out the same way, whatever its name, ignoring sheets lying in it', { skip: noFfmpeg }, () => {
  const frames = join(dir, 'frames [a]');
  mkdirSync(frames);
  ffmpeg('-i', clip, '-frames:v', '30', join(frames, '%04d.png'));
  writeFileSync(join(frames, 'sheet-old.png'), readFileSync(join(frames, '0001.png')));
  const run = film('measure', frames, '--fps', '60', '--json');
  assert.equal(run.status, 0, run.stderr);
  const r = JSON.parse(run.stdout);
  assert.deepEqual([r.width, r.height, r.fps, r.frames], [320, 180, 60, 30]);
  const sheet = film('sheet', frames, '--out', join(dir, 'frames-out'), '--fps', '60');
  assert.equal(sheet.status, 0, sheet.stderr);
  assert.match(sheet.stdout, /^frames \[a\]: 320x180, 60 fps, 0\.50 s, 30 프레임/);
  assert.ok(existsSync(join(dir, 'frames-out', 'sampled-1.png')));
});

test('probe says length, size, rate and frames, and exits 1 when an expectation given does not hold', { skip: noFfmpeg }, () => {
  const ok = film('probe', clip, '--expect', '320x180', '--min-sec', '1.5', '--max-sec', '3', '--fps', '60');
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  assert.equal(ok.stdout.split('\n')[0], 'test.mp4: 320x180, 60 fps, 2.00 s, 120 프레임');
  assert.match(ok.stdout, /기대가 모두 맞다\./);
  const size = film('probe', clip, '--expect', '1920x1080');
  assert.equal(size.status, 1);
  assert.match(size.stdout, /다름 · 크기: 320x180 \(기대 1920x1080\)/);
  assert.equal(film('probe', clip, '--max-sec', '1').status, 1);
  assert.equal(film('probe', clip, '--fps', '30').status, 1);
  assert.equal(film('probe', cut, '--fps', '29.97').status, 0, '29.97 is 30');
  const bad = film('probe', clip, '--expect', 'big');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--expect 는 <가로>x<세로> 꼴이다/);
  assert.equal(film('probe', join(dir, 'nothing.mp4')).status, 1);
});

test('an address is fetched once into --out, a page is read for its video, and an address it cannot reach is exit 3', { skip: noFfmpeg }, async () => {
  const video = readFileSync(clip);
  const server = createServer((req, res) => {
    if (req.url === '/page') return res.writeHead(200, { 'content-type': 'text/html' }).end('<html><title>Promo draft</title><meta property="og:video" content="/media/promo.mp4"></html>');
    if (req.url === '/empty') return res.writeHead(200, { 'content-type': 'text/html' }).end('<html><p>no film here</p></html>');
    if (req.url === '/media/promo.mp4') return res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': video.length }).end(video);
    res.writeHead(404).end();
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const out = join(dir, 'fetched');
    const got = await filmAsync('fetch', `${base}/page`, '--out', out);
    assert.equal(got.status, 0, got.stderr);
    assert.match(got.stdout, /^받았다: .*video\.mp4\nPromo draft: 320x180, 60 fps, 2\.00 s/);
    assert.equal(JSON.parse(readFileSync(join(out, 'source.json'), 'utf8')).url, `${base}/media/promo.mp4`);
    const again = await filmAsync('fetch', `${base}/page`, '--out', out);
    assert.match(again.stdout, /^이미 받아 둔 것을 쓴다/);
    const none = await filmAsync('fetch', `${base}/empty`, '--out', join(dir, 'fetched-none'));
    assert.equal(none.status, 1);
    assert.match(none.stderr, /영상 파일 주소를 찾지 못했다/);
  } finally {
    await new Promise((done) => server.close(done));
  }
  // The port is closed now: nothing answers.
  const gone = await filmAsync('fetch', `${base}/media/promo.mp4`, '--out', join(dir, 'fetched-gone'));
  assert.equal(gone.status, 3, gone.stderr);
  assert.match(gone.stderr, /127\.0\.0\.1:\d+ 에 닿지 못했다/);
});

test('without ffmpeg it says it cannot look, and what to install (exit 3)', () => {
  const empty = mkdtempSync(join(tmpdir(), 'sz-film-nopath-'));
  for (const args of [['measure', 'x.mp4'], ['probe', 'x.mp4'], ['sheet', 'x.mp4', '--out', join(empty, 'o')]]) {
    const ran = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { ...process.env, PATH: empty } });
    assert.equal(ran.status, 3, args[0]);
    assert.match(ran.stderr, /ffmpeg|ffprobe/);
    assert.match(ran.stderr, /brew install ffmpeg/);
  }
  rmSync(empty, { recursive: true, force: true });
});

test("bad input is exit 1 and says which; the tool's Korean avoids the words the owner ruled out", () => {
  const unknown = film('sheet', 'x.mp4', '--out', join(dir, 'u'), '--speed', '2');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /모르는 옵션: --speed/);
  assert.match(film('sheet', 'x.mp4').stderr, /--out <폴더> 가 필요하다/);
  assert.equal(film('nope', 'x').status, 1);
  assert.equal(film().status, 1);
  assert.equal(film('help').status, 0);
  const korean = readFileSync(TOOL, 'utf8').match(/[가-힣][^'`"\n]*/g).join('\n');
  assert.doesNotMatch(korean, /판|세우|세운|섰|선다|서다|짓|지은|지어|열리|열려|열린|열렸/);
});

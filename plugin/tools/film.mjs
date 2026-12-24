// sz-film: moving pictures (a game's trailer, recorded play, a promo draft, a folder of frames) turned into sheets of
// stills a model can open, with the figures it measures (luma, chroma, change, changed; cut, flash, drop).
// Needs only ffmpeg and ffprobe on PATH. Exit: 0 ok, 1 bad input or an expectation that does not hold, 3 could not look.

import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';

const USER_AGENT = 'Mozilla/5.0 (compatible; film-reader/1.0)';
const LOOK = 3;

export class FilmError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

const missing = (tool) =>
  new FilmError(`${tool} 가 이 컴퓨터에 없다 (PATH 에서 찾지 못함). 영상을 읽고 프레임을 뽑는 데 쓴다: macOS 는 brew install ffmpeg, Linux 는 apt install ffmpeg 로 설치한 뒤 다시 돌린다.`, LOOK);

function need(...tools) {
  for (const tool of tools) if (spawnSync(tool, ['-version']).error) throw missing(tool);
}

/** Runs a command to its end. Text out unless `raw`, then stdout is a Buffer. */
function run(command, args, { timeout = 10 * 60_000, input, cwd, raw = false } = {}) {
  const ran = spawnSync(command, args, { input, cwd, timeout, maxBuffer: 1024 * 1024 * 1024, ...(raw ? {} : { encoding: 'utf8' }) });
  if (ran.error?.code === 'ENOENT') throw missing(command);
  const said = `${ran.stderr ?? ''}${raw ? '' : (ran.stdout ?? '')}`.toString().trim();
  return { ok: ran.status === 0, said, out: ran.stdout, timedOut: ran.error?.code === 'ETIMEDOUT' };
}
const firstLine = (text) => String(text ?? '').split('\n').find((line) => line.trim()) ?? '';

const round1 = (v) => Math.round(v * 10) / 10;
const seconds = (t) => `${t.toFixed(2)} s`;

// ---------------------------------------------------------------------------------------------------------------
// The measures

/** The size, rate and length of the first picture stream; `count` also counts its packets (one per frame). */
export function probe(input, { count = false } = {}) {
  const entries = `stream=width,height,avg_frame_rate,r_frame_rate${count ? ',nb_read_packets' : ''}:format=duration`;
  const ran = run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', ...(count ? ['-count_packets'] : []), '-show_entries', entries, '-of', 'json', input], { timeout: 5 * 60_000 });
  if (!ran.ok) throw new FilmError(`ffprobe 가 ${input} 를 읽지 못했다: ${firstLine(ran.said)}`);
  const info = JSON.parse(ran.out);
  const stream = info.streams?.[0];
  if (!stream) throw new FilmError(`${input} 에 영상 스트림이 없다`);
  const rate = (text = '0/1') => {
    const [a, b] = text.split('/').map(Number);
    return b ? a / b : Number(a);
  };
  const fps = rate(stream.avg_frame_rate) || rate(stream.r_frame_rate);
  return {
    width: stream.width,
    height: stream.height,
    fps: Math.round(fps * 100) / 100,
    duration: Number(info.format?.duration ?? 0),
    ...(count ? { frames: Number(stream.nb_read_packets ?? 0) } : {}),
  };
}

const W = 160;
const H = 90;

/**
 * Every frame measured on a 160x90 copy (area scaling, RGB): luma = mean of 0.2126R + 0.7152G + 0.0722B, chroma =
 * mean of max(R,G,B) - min(R,G,B), motion ("change") = mean |luma - luma of the frame before|, all 0 to 255; changed
 * = share of pixels whose luma moved more than 24 (0 to 1). Frames as decoded, none repeated or dropped (passthrough),
 * so frame numbers match what `select` cuts.
 */
export function measureFrames(inputArgs, fps) {
  return new Promise((done, fail) => {
    const ff = spawn('ffmpeg', ['-v', 'error', '-nostdin', ...inputArgs, '-vf', `scale=${W}:${H}:flags=area,format=rgb24`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-']);
    const size = W * H * 3;
    const frames = [];
    let held = Buffer.alloc(0);
    let before = null;
    let said = '';
    ff.stderr.on('data', (d) => (said += d.toString()));
    ff.on('error', (err) => fail(err.code === 'ENOENT' ? missing('ffmpeg') : err));
    ff.stdout.on('data', (d) => {
      held = held.length === 0 ? d : Buffer.concat([held, d]);
      while (held.length >= size) {
        const px = held.subarray(0, size);
        held = held.subarray(size);
        const grey = new Float32Array(W * H);
        let luma = 0;
        let chroma = 0;
        let motion = 0;
        let changed = 0;
        for (let i = 0; i < W * H; i++) {
          const r = px[i * 3];
          const g = px[i * 3 + 1];
          const b = px[i * 3 + 2];
          const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          grey[i] = y;
          luma += y;
          chroma += Math.max(r, g, b) - Math.min(r, g, b);
          if (before) {
            const d = Math.abs(y - before[i]);
            motion += d;
            if (d > 24) changed++;
          }
        }
        const n = frames.length;
        frames.push({ n, t: Math.round((n / fps) * 1000) / 1000, luma: round1(luma / (W * H)), chroma: round1(chroma / (W * H)), motion: before ? round1(motion / (W * H)) : 0, changed: Math.round((changed / (W * H)) * 100) / 100 });
        before = grey;
      }
    });
    ff.on('close', (code) => (code === 0 || frames.length > 0 ? done(frames) : fail(new FilmError(`ffmpeg 가 프레임을 읽지 못했다: ${firstLine(said)}`))));
  });
}

/**
 * Where something happens, from the frames' figures alone (places to look, not verdicts):
 * - cut: more than half of the picture changes a lot from one frame to the next, and it is not a flash;
 * - flash: luma jumps by 18 or more and comes back within 8 frames (a hit, an explosion);
 * - drop: after moving, movement falls under a fifth for 2 frames to a second and comes back (a hit stop, a held pose).
 */
export function eventsOf(frames, fps) {
  const events = [];
  const ms = (k) => Math.round((k * 1000) / fps);
  const at = (i) => frames[i].t;
  const flashAt = new Set();
  for (let i = 1; i < frames.length; i++) {
    const up = frames[i].luma - frames[i - 1].luma;
    if (up < 18) continue;
    const back = frames.slice(i + 1, i + 9).findIndex((f) => f.luma <= frames[i - 1].luma + 6);
    if (back < 0) continue;
    for (let k = i; k <= i + back + 1; k++) flashAt.add(k);
    events.push({ kind: 'flash', n: i, t: at(i), frames: back + 1, ms: ms(back + 1), said: `밝기가 ${Math.round(up)} 올라 ${back + 1}프레임(${ms(back + 1)} ms) 이어진 뒤 돌아온다` });
    i += back + 1;
  }
  const cuts = [];
  let lastBig = -10;
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].changed < 0.5 || flashAt.has(i)) continue;
    // A run of big changes (a strobe, a quick pan) is one cut where it begins.
    const inRun = i - lastBig <= 3;
    lastBig = i;
    if (inRun) continue;
    cuts.push(i);
    events.push({ kind: 'cut', n: i, t: at(i), frames: 1, ms: ms(1), said: `화면의 ${Math.round(frames[i].changed * 100)}%가 한 번에 바뀐다` });
  }
  const nearCut = (i, j) => cuts.some((c) => c >= i - 2 && c <= j + 2);
  // Footage made at a lower rate than its film repeats frames (24 in 60: 3,2,3,2). Where such repeats are common
  // each takes the movement around it, so the film's pace is not read as a drop; three or more still frames are a hold.
  const repeatAt = new Set();
  let moving = 0;
  for (const f of frames) if (f.motion > 0.5) moving++;
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].motion >= 0.05) continue;
    let j = i;
    while (j < frames.length && frames[j].motion < 0.05) j++;
    if (j - i <= 2 && frames[i - 1].motion > 0.5 && (frames[j]?.motion ?? 0) > 0.5) for (let k = i; k < j; k++) repeatAt.add(k);
    i = j;
  }
  const cadence = repeatAt.size > 0.15 * moving;
  const motionOf = (i) => {
    if (!cadence || !repeatAt.has(i)) return frames[i].motion;
    let a = i - 1;
    while (a > 0 && repeatAt.has(a)) a--;
    let b = i + 1;
    while (b < frames.length - 1 && repeatAt.has(b)) b++;
    return Math.max(frames[a]?.motion ?? 0, frames[b]?.motion ?? 0);
  };
  // Movement before is read from frames that are neither a flash nor a cut: the frame after a flash is not a drop.
  const cutAt = new Set(cuts);
  for (let i = 8; i < frames.length - 1; i++) {
    const counted = frames.slice(i - 8, i).filter((f) => !flashAt.has(f.n) && !cutAt.has(f.n));
    if (counted.length < 4 || flashAt.has(i)) continue;
    const before = counted.reduce((sum, f) => sum + motionOf(f.n), 0) / counted.length;
    if (before < 3 || motionOf(i) > before / 5) continue;
    let j = i;
    while (j < frames.length && motionOf(j) <= before / 5) j++;
    const length = j - i;
    const after = j < frames.length ? motionOf(j) : 0;
    if (length >= 2 && length <= Math.round(fps) && after > before / 3 && !nearCut(i, j))
      events.push({ kind: 'drop', n: i, t: at(i), frames: length, ms: ms(length), said: `움직이던 화면(change ${before.toFixed(1)})의 움직임이 ${length}프레임(${ms(length)} ms) 동안 5분의 1 아래로 떨어졌다가 돌아온다` });
    i = j;
  }
  return events.sort((a, b) => a.n - b.n);
}

/** The film between its cuts; pieces shorter than 3 frames are left out. */
export function shotsOf(frames, events) {
  const cuts = events.filter((e) => e.kind === 'cut').map((e) => e.n);
  const edges = [0, ...cuts, frames.length];
  const shots = [];
  for (let k = 0; k < edges.length - 1; k++) {
    const from = edges[k];
    const to = edges[k + 1] - 1;
    if (to - from < 2) continue;
    shots.push({ from, to, t: frames[from]?.t ?? 0 });
  }
  return shots;
}

/**
 * How far the picture moved between two consecutive frames, in pixels of the film (right and down positive): the
 * shift (up to 6 px on a 320-wide grey copy) of the middle half of the first that best fits the second, or null when
 * no shift fits much better than none (things moved, not the picture). A camera panning right moves the picture left.
 */
export function shiftOf(a, b, w, h, scale) {
  const R = 6;
  if (h < 4 * R + 8) return null; // too flat a copy to search
  const cost = (dx, dy) => {
    let sum = 0;
    for (let y = Math.floor(h / 4); y < Math.floor((3 * h) / 4); y += 2)
      for (let x = Math.floor(w / 4); x < Math.floor((3 * w) / 4); x += 2) sum += Math.abs(a[y * w + x] - b[(y + dy) * w + (x + dx)]);
    return sum;
  };
  const still = cost(0, 0);
  let best = [0, 0, still];
  for (let dy = -R; dy <= R; dy++)
    for (let dx = -R; dx <= R; dx++) {
      const c = cost(dx, dy);
      if (c < best[2]) best = [dx, dy, c];
    }
  if (best[0] === 0 && best[1] === 0) return [0, 0];
  return best[2] < still * 0.7 ? [Math.round(best[0] * scale), Math.round(best[1] * scale)] : null;
}

/**
 * The whole-film figures the earlier version reported: luma and chroma as median with the middle half (renderFilm), and the
 * means a prototype's film summary used (web.ts: luma, chroma, meanChange, stillFrames: change < 0.5 after frame 0).
 */
export function summaryOf(timeline) {
  const quart = (key) => {
    const values = timeline.map((f) => f[key]).sort((a, b) => a - b);
    const at = (p) => Math.round(values[Math.min(values.length - 1, Math.floor(p * values.length))] ?? 0);
    return [at(0.25), at(0.5), at(0.75)];
  };
  const mean = (list, key) => list.reduce((sum, f) => sum + f[key], 0) / Math.max(1, list.length);
  const moving = timeline.filter((f) => f.n > 0);
  const stillFrames = moving.filter((f) => f.motion < 0.5).length;
  return {
    luma: Math.round(mean(timeline, 'luma')),
    chroma: Math.round(mean(timeline, 'chroma')),
    meanChange: round1(mean(moving, 'motion')),
    stillFrames,
    stillShare: Math.round((stillFrames / Math.max(1, moving.length)) * 100),
    lumaQuartiles: quart('luma'),
    chromaQuartiles: quart('chroma'),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Where the pictures come from: a video file, a folder of frames, or an address (fetched once into --out).

const PICTURE = /\.(png|jpe?g)$/i;
const OURS = /^(sheet|overview-|sampled-|at-\d)/; // what this tool writes beside frames is not a frame
const VIDEO_PATH = /\.(mp4|m4v|mov|webm|mkv|m3u8|mpd|ts|avi)$/i;

function framesIn(folder) {
  const pictures = readdirSync(folder).filter((name) => PICTURE.test(name) && !OURS.test(name)).sort();
  if (pictures.length === 0) throw new FilmError(`${folder} 에 프레임이 없다 (찍은 순서대로 이름 붙은 png 또는 jpg)`);
  const ext = extname(pictures[0]).toLowerCase();
  if (pictures.some((name) => extname(name).toLowerCase() !== ext)) throw new FilmError(`${folder} 에 종류가 다른 프레임이 섞여 있다 (${ext} 와 다른 것): 한 종류로, 찍은 순서대로 이름 붙인다`);
  return pictures;
}

/** Links to `files` named 000001.<ext> … in a temp folder, so ffmpeg reads them as one sequence whatever their names. */
function numbered(files) {
  const dir = mkdtempSync(join(tmpdir(), 'sz-film-'));
  const ext = extname(files[0]).toLowerCase();
  files.forEach((file, i) => symlinkSync(resolve(file), join(dir, `${String(i + 1).padStart(6, '0')}${ext}`)));
  return { dir, pattern: join(dir, `%06d${ext}`) };
}

const isAddress = (given) => /^(steam:|https?:\/\/)/i.test(given);

/** A file, a folder of frames or an address, with its size, rate and length. Addresses need `out`. */
async function open(given, { out, fps } = {}) {
  if (isAddress(given)) {
    if (!out) throw new FilmError('주소에서 받으려면 --out <폴더> 가 필요하다 (받은 영상을 거기 둔다)');
    const got = await fetchFilm(given, out);
    return { kind: 'video', given, title: got.title, others: got.others, video: got.video, url: got.url, ...probe(got.video) };
  }
  if (!existsSync(given)) throw new FilmError(`${given} 가 없다: 영상 파일, 프레임 폴더, 영상 주소(https://…), steam:<앱 번호>[#<n>] 중 하나를 준다`);
  if (statSync(given).isDirectory()) {
    const folder = resolve(given);
    const pictures = framesIn(folder);
    const rate = fps ?? 60;
    const { width, height } = probe(join(folder, pictures[0]));
    return { kind: 'frames', given, title: basename(folder), others: [], folder, pictures, width, height, fps: rate, duration: pictures.length / rate };
  }
  const video = resolve(given);
  const info = probe(video);
  if (!(info.fps > 0)) throw new FilmError(`${given} 의 프레임 속도를 읽지 못했다`);
  return { kind: 'video', given, title: basename(given), others: [], video, ...info };
}

function timelineOf(src) {
  if (src.kind === 'video') return measureFrames(['-i', src.video], src.fps);
  const { dir, pattern } = numbered(src.pictures.map((name) => join(src.folder, name)));
  return measureFrames(['-framerate', String(src.fps), '-start_number', '1', '-i', pattern], src.fps).finally(() => rmSync(dir, { recursive: true, force: true }));
}

// Network: only the address given, and what that address itself points to for the video file.

let proxied = false;
const proxyInEnv = () => ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'].some((key) => process.env[key]);

function unreachable(url, why) {
  let host = url;
  try {
    host = new URL(url).host;
  } catch {
    // keep what was given
  }
  const noProxySupport = proxyInEnv() && typeof http.setGlobalProxyFromEnv !== 'function' ? ' 이 Node 는 프록시 설정을 스스로 읽지 않는다: NODE_USE_ENV_PROXY=1 을 앞에 붙여 다시 돌린다.' : '';
  return new FilmError(`${host} 에 닿지 못했다 (${why}). 명령 샌드박스가 막았다면 이 호스트를 허용 목록에 더하거나(/sandbox) 샌드박스 밖에서 다시 돌린다. 인터넷 연결과 주소 철자도 확인한다. 영상을 직접 받아 파일 경로로 넘겨도 된다.${noProxySupport}`, LOOK);
}

async function get(url) {
  if (!proxied && proxyInEnv()) {
    http.setGlobalProxyFromEnv?.(); // Node 24: fetch then goes through the proxy a sandbox sets
    proxied = true;
  }
  let res;
  try {
    res = await fetch(url, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(30_000), redirect: 'follow' });
  } catch (err) {
    throw unreachable(url, err?.cause?.code ?? err?.cause?.message ?? err?.message ?? String(err));
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new FilmError(`${url} 가 ${res.status} 로 답했다: 주소를 확인한다`);
  }
  return res;
}

/** A game's films on its Steam store page: `steam:<app id>` takes the first, `steam:<app id>#<n>` another. */
async function steamFilm(id, nth) {
  const res = await get(`https://store.steampowered.com/api/appdetails?appids=${id}&l=english`);
  const body = await res.json().catch(() => null);
  const app = body?.[id];
  if (!app?.success || !app.data) throw new FilmError(`Steam 상점에 앱 ${id} 가 없다`);
  const movies = app.data.movies ?? [];
  if (movies.length === 0) throw new FilmError(`${app.data.name} (앱 ${id}) 의 상점 페이지에 영상이 없다: 영상 파일이나 주소를 준다`);
  const n = Number(nth ?? 0);
  const movie = movies[n];
  if (!movie) throw new FilmError(`${app.data.name} 의 영상은 ${movies.length}개(#0 ~ #${movies.length - 1})이고 #${n} 은 없다`);
  const pick = (value) => (typeof value === 'string' ? value : value && typeof value === 'object' ? (Object.values(value).find((v) => typeof v === 'string') ?? null) : null);
  const url = pick(movie.hls_h264) ?? pick(movie.mp4?.max) ?? pick(movie.webm?.max) ?? pick(movie.dash_h264);
  if (!url) throw new FilmError(`${app.data.name} 의 영상 #${n} 에 ffmpeg 가 읽을 주소가 없다`);
  return { url, title: `${app.data.name} — ${String(movie.name ?? `film #${n}`)}`, others: movies.map((m, i) => `#${i} ${String(m.name ?? '')}`).filter((_, i) => i !== n) };
}

const unescapeHtml = (text) => text.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

/** The video a web page points to: og:video, then <video>/<source>, then any link to a video file in its text. */
export function videoLinkIn(html, base) {
  const attr = (tag, name) => {
    const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
    return m ? unescapeHtml(m[2] ?? m[3] ?? m[4] ?? '') : null;
  };
  const found = [];
  const metas = html.match(/<meta\b[^>]*>/gi) ?? [];
  for (const key of ['og:video:secure_url', 'og:video:url', 'og:video', 'twitter:player:stream']) {
    for (const tag of metas) if ((attr(tag, 'property') ?? attr(tag, 'name'))?.toLowerCase() === key && attr(tag, 'content')) found.push(attr(tag, 'content'));
  }
  for (const tag of html.match(/<(video|source)\b[^>]*>/gi) ?? []) {
    const src = attr(tag, 'src');
    const type = attr(tag, 'type') ?? '';
    if (src && (VIDEO_PATH.test(src.split(/[?#]/)[0]) || /^video\/|mpegurl/i.test(type) || /^<video/i.test(tag))) found.push(src);
  }
  const loose = /https?:\/\/[^\s"'<>\\]+?\.(?:mp4|webm|m3u8|mov)(?:\?[^\s"'<>\\]*)?/gi;
  for (const m of html.matchAll(loose)) found.push(unescapeHtml(m[0]));
  for (const link of found) {
    try {
      const url = new URL(link, base);
      if (/^https?:$/.test(url.protocol)) return url.href;
    } catch {
      // not a link
    }
  }
  return null;
}

/** What `given` names, as an address ffmpeg can read, with a title and the other films beside it. */
async function locate(given) {
  const steam = /^steam:(\d+)(?:#(\d+))?$/i.exec(given) ?? /^https?:\/\/store\.steampowered\.com\/app\/(\d+)/i.exec(given);
  if (steam) return steamFilm(steam[1], steam[2]);
  if (/^steam:/i.test(given)) throw new FilmError(`${given} 는 steam:<앱 번호> 나 steam:<앱 번호>#<n> 꼴이 아니다`);
  let url;
  try {
    url = new URL(given);
  } catch {
    throw new FilmError(`${given} 는 주소로 읽히지 않는다`);
  }
  const title = basename(decodeURIComponent(url.pathname)) || url.host;
  if (VIDEO_PATH.test(url.pathname)) return { url: given, title, others: [] };
  // Not named as a video: ask what it is, and read a page for the video it points to.
  const res = await get(given);
  const type = res.headers.get('content-type') ?? '';
  if (!/text\/html|application\/xhtml/i.test(type)) {
    await res.body?.cancel().catch(() => undefined);
    return { url: given, title, others: [] };
  }
  const html = (await res.text()).slice(0, 5_000_000);
  const link = videoLinkIn(html, res.url || given);
  if (!link) throw new FilmError(`${given} 는 웹페이지이고, 그 안에서 영상 파일 주소를 찾지 못했다 (og:video, <video>·<source>, .mp4·.webm·.m3u8 링크 모두 없음). 스크립트로 영상을 붙이는 페이지(YouTube 등)는 읽지 못한다: 영상 파일 주소나 파일을 준다.`);
  const named = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim();
  return { url: link, title: named ? unescapeHtml(named) : title, others: [] };
}

const NETWORK = /resolve|refused|not permitted|unreachable|timed out|timeout|proxy|tunnel|reset by peer|5XX Server Error|Network is down|Input\/output error/i;

/** The film at an address, kept as <out>/video.mp4 with source.json; a second call for the same address reuses it. */
export async function fetchFilm(given, out) {
  need('ffmpeg', 'ffprobe');
  mkdirSync(out, { recursive: true });
  const video = join(out, 'video.mp4');
  const kept = join(out, 'source.json');
  if (existsSync(kept) && existsSync(video)) {
    const was = JSON.parse(readFileSync(kept, 'utf8'));
    if (was.given === given) return { ...was, video, reused: true };
  }
  const { url, title, others } = await locate(given);
  // What was kept for another film goes first: a fetch that fails half-way leaves nothing named as this one.
  rmSync(kept, { force: true });
  rmSync(video, { force: true });
  const got = run('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-user_agent', USER_AGENT, '-i', url, '-map', '0:v:0', '-c', 'copy', video], { timeout: 15 * 60_000 });
  if (!got.ok || !existsSync(video)) {
    rmSync(video, { force: true });
    const why = got.timedOut ? '15분 안에 다 받지 못했다' : firstLine(got.said);
    if (got.timedOut || NETWORK.test(why) || (proxyInEnv() && /403/.test(why))) throw unreachable(url, why);
    throw new FilmError(`${url} 에서 영상을 받지 못했다: ${why}`);
  }
  const info = probe(video);
  const source = { given, title, url, others, ...info };
  writeFileSync(kept, JSON.stringify(source, null, 2));
  return { ...source, video, reused: false };
}

// ---------------------------------------------------------------------------------------------------------------
// Sheets: cells of frames in order, each with what it measured under it and a line every tenth of its width and
// height, so a size can be read off it. Drawn in plain pixels here (this ffmpeg has no text filter) and saved as PNG.

// 5x7 glyphs (g, j, p, q, y reach 2 rows below), one number per row, bit 4 the leftmost pixel. Anything else is drawn as '?'.
const GLYPHS = {
  '0': [14, 17, 19, 21, 25, 17, 14], '1': [4, 12, 4, 4, 4, 4, 14], '2': [14, 17, 1, 2, 4, 8, 31], '3': [31, 2, 4, 2, 1, 17, 14],
  '4': [2, 6, 10, 18, 31, 2, 2], '5': [31, 16, 30, 1, 1, 17, 14], '6': [6, 8, 16, 30, 17, 17, 14], '7': [31, 1, 2, 4, 8, 8, 8],
  '8': [14, 17, 17, 14, 17, 17, 14], '9': [14, 17, 17, 15, 1, 2, 12],
  a: [0, 0, 14, 1, 15, 17, 15], b: [16, 16, 22, 25, 17, 17, 30], c: [0, 0, 14, 16, 16, 17, 14], d: [1, 1, 13, 19, 17, 17, 15],
  e: [0, 0, 14, 17, 31, 16, 14], f: [6, 9, 8, 28, 8, 8, 8], g: [0, 0, 15, 17, 17, 17, 15, 1, 14], h: [16, 16, 22, 25, 17, 17, 17],
  i: [4, 0, 12, 4, 4, 4, 14], j: [2, 0, 6, 2, 2, 2, 2, 18, 12], k: [16, 16, 18, 20, 24, 20, 18], l: [12, 4, 4, 4, 4, 4, 14],
  m: [0, 0, 26, 21, 21, 17, 17], n: [0, 0, 22, 25, 17, 17, 17], o: [0, 0, 14, 17, 17, 17, 14], p: [0, 0, 30, 17, 17, 17, 30, 16, 16],
  q: [0, 0, 15, 17, 17, 17, 15, 1, 1], r: [0, 0, 22, 25, 16, 16, 16], s: [0, 0, 14, 16, 14, 1, 30], t: [8, 8, 28, 8, 8, 9, 6],
  u: [0, 0, 17, 17, 17, 19, 13], v: [0, 0, 17, 17, 17, 10, 4], w: [0, 0, 17, 17, 21, 21, 10], x: [0, 0, 17, 10, 4, 10, 17],
  y: [0, 0, 17, 17, 17, 17, 15, 1, 14], z: [0, 0, 31, 2, 4, 8, 31],
  ' ': [0, 0, 0, 0, 0, 0, 0], '.': [0, 0, 0, 0, 0, 12, 12], ',': [0, 0, 0, 0, 12, 4, 8], ':': [0, 12, 12, 0, 12, 12, 0],
  '#': [10, 10, 31, 10, 31, 10, 10], '+': [0, 4, 4, 31, 4, 4, 0], '-': [0, 0, 0, 31, 0, 0, 0], '/': [0, 1, 2, 4, 8, 16, 0],
  '(': [2, 4, 8, 8, 8, 4, 2], ')': [8, 4, 2, 2, 2, 4, 8], '%': [24, 25, 2, 4, 8, 19, 3], '?': [14, 17, 1, 2, 4, 0, 4],
  '=': [0, 0, 31, 0, 31, 0, 0], '_': [0, 0, 0, 0, 0, 0, 31], '|': [4, 4, 4, 4, 4, 4, 4],
  '→': [0, 4, 2, 31, 2, 4, 0], '←': [0, 4, 8, 31, 8, 4, 0], '↑': [4, 14, 21, 4, 4, 4, 0], '↓': [0, 4, 4, 4, 21, 14, 4],
};
const PX = 2; // each glyph pixel is 2x2
const ADVANCE = 6 * PX;
const LINE = 10 * PX; // 7 rows, 2 below the line for g, j, p, q, y, and a gap

function drawText(buf, width, x0, y0, text, rgb, maxChars) {
  [...text].slice(0, maxChars).forEach((ch, k) => {
    const rows = GLYPHS[ch] ?? GLYPHS[ch.toLowerCase()] ?? GLYPHS['?'];
    for (let r = 0; r < rows.length; r++)
      for (let c = 0; c < 5; c++) {
        if (!(rows[r] & (16 >> c))) continue;
        for (let dy = 0; dy < PX; dy++)
          for (let dx = 0; dx < PX; dx++) {
            const i = ((y0 + r * PX + dy) * width + x0 + k * ADVANCE + c * PX + dx) * 3;
            buf[i] = rgb[0];
            buf[i + 1] = rgb[1];
            buf[i + 2] = rgb[2];
          }
      }
  });
}

const MARGIN = 12;
const GAP = 8;
const HEAD = 30;
const CAPTION = 3 * LINE + 6;
const BACK = [17, 17, 17];
const INK = [238, 238, 238];
export const PER_SHEET = 30; // a sheet of 121 frames was too small to read a figure on

/** The size of a cell: its long side by how many go across (as the earlier version's sheets: 480, 400 or 320). */
function cellSize(cols, width, height) {
  const long = cols <= 4 ? 480 : cols <= 6 ? 400 : 320;
  const aspect = width / height;
  return aspect >= 1 ? [long, Math.max(1, Math.round(long / aspect))] : [Math.max(1, Math.round(long * aspect)), long];
}

/** Decodes `files` to raw pixels of w x h each (RGB, or grey with `grey`), in order. */
function pixelsOf(files, w, h, grey = false) {
  const { dir, pattern } = numbered(files);
  try {
    const ran = run('ffmpeg', ['-v', 'error', '-nostdin', '-start_number', '1', '-i', pattern, '-vf', `scale=${w}:${h}:flags=area,format=${grey ? 'gray' : 'rgb24'}`, '-f', 'rawvideo', '-'], { raw: true });
    const size = w * h * (grey ? 1 : 3);
    if (!ran.ok || ran.out.length < size * files.length) throw new FilmError(`ffmpeg 가 프레임 그림을 읽지 못했다: ${firstLine(ran.said)}`);
    return files.map((_, i) => ran.out.subarray(i * size, (i + 1) * size));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Lays cells out in sheets of at most PER_SHEET, left to right then down; returns the PNG paths and cell places. */
function drawSheets(cells, { cols, prefix, heading, width, height }) {
  const [cw, ch] = cellSize(cols, width, height);
  const pixels = pixelsOf(cells.map((c) => c.file), cw, ch);
  const perSheet = Math.max(cols, Math.floor(PER_SHEET / cols) * cols);
  const count = Math.ceil(cells.length / perSheet);
  const sheets = [];
  for (let s = 0; s < count; s++) {
    const part = cells.slice(s * perSheet, (s + 1) * perSheet);
    const across = Math.min(cols, part.length);
    const rows = Math.ceil(part.length / cols);
    const sw = 2 * MARGIN + across * cw + (across - 1) * GAP;
    const sh = HEAD + rows * (ch + CAPTION) + (rows - 1) * GAP + MARGIN;
    const buf = Buffer.alloc(sw * sh * 3);
    for (let i = 0; i < buf.length; i += 3) [buf[i], buf[i + 1], buf[i + 2]] = BACK;
    drawText(buf, sw, MARGIN, 8, `${heading} | sheet ${s + 1}/${count}`, INK, Math.floor((sw - 2 * MARGIN) / ADVANCE));
    const places = part.map((cell, k) => {
      const row = Math.floor(k / cols);
      const col = k % cols;
      const x = MARGIN + col * (cw + GAP);
      const y = HEAD + row * (ch + CAPTION + GAP);
      const src = pixels[s * perSheet + k];
      for (let r = 0; r < ch; r++) src.copy(buf, ((y + r) * sw + x) * 3, r * cw * 3, (r + 1) * cw * 3);
      // A line every tenth of the cell, white at 28%: sizes are read against the screen.
      const blend = (px, py) => {
        const i = (py * sw + px) * 3;
        for (let c = 0; c < 3; c++) buf[i + c] = Math.round(buf[i + c] * 0.72 + 255 * 0.28);
      };
      for (let k10 = 0; k10 < 10; k10++) {
        const gx = x + Math.round((k10 * cw) / 10);
        const gy = y + Math.round((k10 * ch) / 10);
        for (let r = 0; r < ch; r++) blend(gx, y + r);
        for (let c = 0; c < cw; c++) if (c + x !== gx) blend(x + c, gy);
      }
      cell.lines.forEach((line, l) => drawText(buf, sw, x + 2, y + ch + 4 + l * LINE, line, INK, Math.floor((cw - 2) / ADVANCE)));
      return { cell: k + 1, row: row + 1, col: col + 1 };
    });
    const path = `${prefix}-${s + 1}.png`;
    const made = run('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${sw}x${sh}`, '-i', '-', '-frames:v', '1', path], { input: buf, raw: true });
    if (!made.ok) throw new FilmError(`시트를 PNG 로 저장하지 못했다: ${firstLine(made.said)}`);
    sheets.push({ path, across, rows, places });
  }
  return sheets;
}

/** The frames numbered `numbers` cut from a video into `folder` as frame-<n>.jpg; for a folder, the frames themselves. */
function framesFor(src, numbers, folder, scale) {
  if (src.kind === 'frames') return numbers.map((n) => join(src.folder, src.pictures[n]));
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  const select = `select='${numbers.map((n) => `eq(n\\,${n})`).join('+')}'${scale ? `,${scale}` : ''}`;
  const made = run('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-i', src.video, '-vf', select, '-fps_mode', 'passthrough', '-q:v', '2', join(folder, 'cut-%06d.jpg')]);
  if (!made.ok) throw new FilmError(`프레임을 뽑지 못했다: ${firstLine(made.said)}`);
  return numbers.map((n, i) => {
    const from = join(folder, `cut-${String(i + 1).padStart(6, '0')}.jpg`);
    const to = join(folder, `frame-${String(n).padStart(6, '0')}.jpg`);
    if (!existsSync(from)) throw new FilmError(`프레임 #${n} 을 뽑지 못했다 (영상의 프레임 수가 측정과 다르다)`);
    renameSync(from, to);
    return to;
  });
}

const MAX_CELLS = 120;

/** Which frames go on which sheets, from the options given. */
function plan(src, timeline, shots, opts) {
  const fps = src.fps;
  const last = timeline.length - 1;
  const groups = [];
  if (opts.at.length > 0) {
    const count = opts.count ?? 24;
    const gap = opts.every ? Math.max(1, Math.round(opts.every * fps)) : 1;
    for (const t of opts.at) {
      const start = Math.round(t * fps);
      // A film's length counts its sound too: past the last picture there is no frame.
      if (!(t >= 0) || start > last) throw new FilmError(`--at ${t}: 영상 길이는 ${seconds(src.duration)}, 마지막 프레임은 ${seconds(timeline[last]?.t ?? 0)} 에 있다`);
      const numbers = Array.from({ length: Math.min(count, MAX_CELLS) }, (_, i) => start + i * gap).filter((n) => n <= last);
      groups.push({ kind: 'at', label: `at-${t.toFixed(2)}`, at: t, numbers, what: `from ${t.toFixed(2)}s, ${gap === 1 ? 'every frame' : `every ${gap} frames`}` });
    }
    return groups;
  }
  if (opts.every) {
    const all = [];
    for (let t = 0; Math.round(t * fps) <= last; t += opts.every) all.push(Math.round(t * fps));
    const numbers = [...new Set(all)];
    groups.push({ kind: 'sampled', label: 'sampled', numbers: numbers.slice(0, MAX_CELLS), dropped: Math.max(0, numbers.length - MAX_CELLS), what: `every ${opts.every}s` });
    return groups;
  }
  // A folder of frames has no shots worth the name: spread 30 cells over it, as the earlier version did.
  const spread = (k) => [...new Set(Array.from({ length: k }, (_, i) => Math.min(last, Math.floor(((i + 0.5) * timeline.length) / k))))];
  if (opts.count || src.kind === 'frames' || shots.length === 0) {
    const k = Math.min(opts.count ?? 30, MAX_CELLS, timeline.length);
    groups.push({ kind: 'sampled', label: 'sampled', numbers: spread(k), what: `${k} frames spread over the film` });
    return groups;
  }
  // The film at a glance: a frame from the middle of each shot, and one every 2.5 s of a long one, 60 at most.
  const every = Math.round(2.5 * fps);
  const picks = [];
  shots.forEach((s, k) => {
    const length = s.to - s.from + 1;
    if (length <= every * 1.5) picks.push({ n: Math.floor((s.from + s.to) / 2), shot: k + 1 });
    else for (let n = s.from + Math.floor(every / 2); n <= s.to; n += every) picks.push({ n, shot: k + 1 });
  });
  const chosen = picks.length > 60 ? picks.filter((_, i) => i % Math.ceil(picks.length / 60) === 0) : picks;
  groups.push({ kind: 'overview', label: 'overview', numbers: chosen.map((p) => p.n), shotOf: new Map(chosen.map((p) => [p.n, p.shot])), what: `a frame per shot (${shots.length} shots), one every 2.5s of a long shot` });
  return groups;
}

const arrow = (s) => (s === null ? 'moved ?' : s[0] === 0 && s[1] === 0 ? 'moved 0' : `moved ${s[0] > 0 ? '→' : s[0] < 0 ? '←' : ''}${Math.abs(s[0]) || ''}${s[1] > 0 ? ' ↓' : s[1] < 0 ? ' ↑' : ''}${Math.abs(s[1]) || ''} px`);

async function sheetCommand(given, opts) {
  need('ffmpeg', 'ffprobe');
  const out = resolve(opts.out);
  mkdirSync(out, { recursive: true });
  const src = await open(given, { out, fps: opts.fps });
  const timeline = await timelineOf(src);
  if (timeline.length === 0) throw new FilmError(`${given} 에서 읽은 프레임이 없다`);
  writeFileSync(join(out, 'timeline.json'), JSON.stringify(timeline));
  const events = eventsOf(timeline, src.fps);
  const shots = shotsOf(timeline, events);
  const groups = plan(src, timeline, shots, opts);
  const result = { given, title: src.title, others: src.others, width: src.width, height: src.height, fps: src.fps, duration: src.duration, frames: timeline.length, out, video: src.video ?? null, summary: summaryOf(timeline), shots, events, sheets: [] };
  for (const group of groups) {
    const files = framesFor(src, group.numbers, join(out, group.label), group.kind === 'at' ? null : "scale='min(1280,iw)':-2");
    const first = group.numbers[0] ?? 0;
    // The picture's shift is read only between frames that follow each other, on 320-wide grey copies (as before).
    const consecutive = group.numbers.some((n, i) => i > 0 && n - group.numbers[i - 1] === 1);
    const gh = Math.round(320 / (src.width / src.height));
    const greys = consecutive ? pixelsOf(files, 320, gh, true) : [];
    const cells = group.numbers.map((n, i) => {
      const f = timeline[n];
      const shift = consecutive && i > 0 && n - group.numbers[i - 1] === 1 ? shiftOf(greys[i - 1], greys[i], 320, gh, src.width / 320) : undefined;
      const tag = group.kind === 'at' ? ` +${Math.round(((n - first) * 1000) / src.fps)}ms` : group.kind === 'overview' ? ` shot ${group.shotOf.get(n)}` : '';
      return {
        n, t: f.t, file: files[i], luma: f.luma, chroma: f.chroma, motion: f.motion, changed: f.changed,
        ...(group.kind === 'overview' ? { shot: group.shotOf.get(n) } : {}),
        ...(shift !== undefined ? { shift } : {}),
        lines: [`#${n} ${f.t.toFixed(3)}s${tag}`, `luma ${f.luma} chroma ${f.chroma}`, `change ${f.motion}${shift !== undefined ? ` ${arrow(shift)}` : ''}`],
      };
    });
    const cols = opts.cols ?? (Math.min(cells.length, PER_SHEET) <= 12 ? 4 : 6);
    const heading = `${group.kind} | ${src.width}x${src.height} ${src.fps}fps ${src.duration.toFixed(2)}s | ${group.what} | grid 1/10`;
    const drawn = drawSheets(cells, { cols, prefix: join(out, group.label), heading, width: src.width, height: src.height });
    let k = 0;
    for (const sheet of drawn) {
      const part = cells.slice(k, k + sheet.places.length);
      k += sheet.places.length;
      result.sheets.push({ kind: group.kind, ...(group.at !== undefined ? { at: group.at } : {}), path: sheet.path, across: sheet.across, rows: sheet.rows, dropped: group.dropped ?? 0, cells: part.map(({ lines, ...cell }, i) => ({ ...sheet.places[i], ...cell })) });
    }
  }
  writeFileSync(join(out, 'sheet.json'), JSON.stringify(result, null, 2));
  return result;
}

function renderHead(r) {
  const s = r.summary;
  return [
    `${r.title}: ${r.width}x${r.height}, ${r.fps} fps, ${seconds(r.duration)}, ${r.frames} 프레임`,
    r.others?.length ? `같은 게임의 다른 영상: ${r.others.join(', ')} (steam:<앱 번호>#<n> 으로 고른다)` : '',
    `luma(밝기) 중앙값 ${s.lumaQuartiles[1]} (가운데 절반 ${s.lumaQuartiles[0]}–${s.lumaQuartiles[2]}), 평균 ${s.luma} · chroma(색) 중앙값 ${s.chromaQuartiles[1]} (${s.chromaQuartiles[0]}–${s.chromaQuartiles[2]}), 평균 ${s.chroma} · 0–255 기준`,
    `change(앞 프레임과의 luma 차) 평균 ${s.meanChange} · 거의 안 바뀐 프레임(change < 0.5) ${s.stillFrames}개, ${s.stillShare}%`,
    `shot ${r.shots.length}개 · cut ${r.events.filter((e) => e.kind === 'cut').length}개 · flash ${r.events.filter((e) => e.kind === 'flash').length}개 · drop ${r.events.filter((e) => e.kind === 'drop').length}개`,
  ];
}

function renderEvents(events) {
  const listed = events.filter((e) => e.kind !== 'cut');
  if (listed.length === 0) return [];
  return [`볼 곳 (flash·drop ${listed.length}개, 자리를 가리킬 뿐 평가는 아니다):`, ...listed.slice(0, 40).map((e) => `  ${e.kind} ${seconds(e.t)} (프레임 ${e.n}): ${e.said}`), listed.length > 40 ? `  … ${listed.length - 40}개 더 (--json 또는 timeline.json)` : ''];
}

function renderSheet(r) {
  const lines = [...renderHead(r), `보관: ${r.out} (timeline.json, sheet.json${r.video && r.video.startsWith(r.out) ? ', video.mp4' : ''}, 뽑은 프레임)`, ...renderEvents(r.events)];
  for (const sheet of r.sheets) {
    lines.push(`시트 ${sheet.path} (가로 ${sheet.across}칸 x ${sheet.rows}줄, 왼쪽 위에서 오른쪽으로 읽는다)`);
    for (const c of sheet.cells) {
      const shot = c.shot ? `  shot ${c.shot}` : '';
      const moved = c.shift === undefined ? '' : c.shift === null ? '  moved ?' : `  moved ${c.shift[0]},${c.shift[1]} px`;
      lines.push(`  ${String(c.cell).padStart(2)}  #${c.n}  ${c.t.toFixed(3)} s${shot}  luma ${c.luma}  chroma ${c.chroma}  change ${c.motion}${moved}  ${c.file}`);
    }
    if (sheet.dropped) lines.push(`  ${MAX_CELLS}칸이 넘어 뒤의 ${sheet.dropped}칸은 뽑지 않았다: --every 를 늘리거나 --at 으로 구간을 고른다`);
  }
  lines.push('칸 안의 흰 줄은 가로·세로 10분의 1 간격이다: 인물·글자 크기를 화면 대비로 읽는다. moved 는 바로 앞 프레임 대비 화면 전체가 밀린 픽셀(오른쪽·아래가 +), ? 는 화면이 아니라 물체가 움직였다는 뜻이다.');
  if (!r.sheets.some((s) => s.kind === 'at')) lines.push('다음: 한 순간을 프레임 단위로 보려면 --at <초> (위 flash·drop 시각) 를 준다.');
  return lines.filter(Boolean).join('\n');
}

async function measureCommand(given, opts) {
  need('ffmpeg', 'ffprobe');
  if (isAddress(given)) throw new FilmError(`measure 는 파일이나 프레임 폴더를 읽는다: 주소는 먼저 sz-film fetch ${given} --out <폴더> 로 받는다`);
  const src = await open(given, { fps: opts.fps });
  const timeline = await timelineOf(src);
  if (timeline.length === 0) throw new FilmError(`${given} 에서 읽은 프레임이 없다`);
  const events = eventsOf(timeline, src.fps);
  const result = { given, title: src.title, width: src.width, height: src.height, fps: src.fps, duration: src.duration, frames: timeline.length, summary: summaryOf(timeline), shots: shotsOf(timeline, events), events };
  if (opts.out) {
    mkdirSync(resolve(opts.out), { recursive: true });
    writeFileSync(join(resolve(opts.out), 'timeline.json'), JSON.stringify(timeline));
  }
  return result;
}

function renderMeasure(r, out) {
  const shots = r.shots.slice(0, 40).map((s) => `${s.t.toFixed(2)}–${(s.to / r.fps).toFixed(2)}`);
  return [
    ...renderHead(r),
    `shot 구간(초): ${shots.join(', ')}${r.shots.length > 40 ? ` … ${r.shots.length - 40}개 더` : ''}`,
    ...renderEvents(r.events),
    out ? `프레임별 값: ${join(resolve(out), 'timeline.json')}` : '',
    '기준: 프레임마다 160x90 으로 줄여(area) RGB 로 읽는다. luma = 0.2126R+0.7152G+0.0722B 평균, chroma = max(R,G,B)-min(R,G,B) 평균, change = 앞 프레임과 luma 차의 평균, changed = 차가 24 를 넘는 픽셀 비율.',
  ].filter(Boolean).join('\n');
}

function probeCommand(given, opts) {
  need('ffprobe');
  if (isAddress(given)) throw new FilmError(`probe 는 파일을 읽는다: 주소는 먼저 sz-film fetch ${given} --out <폴더> 로 받는다`);
  if (!existsSync(given) || statSync(given).isDirectory()) throw new FilmError(`${given} 는 영상 파일이 아니다`);
  const info = probe(given, { count: true });
  const checks = [];
  if (opts.expect) {
    const m = /^(\d+)x(\d+)$/i.exec(opts.expect);
    if (!m) throw new FilmError(`--expect 는 <가로>x<세로> 꼴이다 (예: 1920x1080), ${opts.expect} 는 아니다`);
    checks.push({ what: '크기', holds: info.width === Number(m[1]) && info.height === Number(m[2]), wanted: `${m[1]}x${m[2]}`, got: `${info.width}x${info.height}` });
  }
  if (opts.minSec !== undefined) checks.push({ what: '길이', holds: info.duration >= opts.minSec, wanted: `${opts.minSec} s 이상`, got: seconds(info.duration) });
  if (opts.maxSec !== undefined) checks.push({ what: '길이', holds: info.duration <= opts.maxSec, wanted: `${opts.maxSec} s 이하`, got: seconds(info.duration) });
  if (opts.fps !== undefined) {
    const slack = Math.max(0.05, opts.fps * 0.01); // 29.97 is 30, 59.94 is 60; 24 is not 25
    checks.push({ what: '프레임 속도', holds: Math.abs(info.fps - opts.fps) <= slack, wanted: `${opts.fps} fps (±${Math.round(slack * 100) / 100})`, got: `${info.fps} fps` });
  }
  return { file: given, ...info, checks, holds: checks.every((c) => c.holds) };
}

function renderProbe(r) {
  const lines = [`${basename(r.file)}: ${r.width}x${r.height}, ${r.fps} fps, ${seconds(r.duration)}, ${r.frames} 프레임`];
  for (const c of r.checks) lines.push(`  ${c.holds ? '맞음' : '다름'} · ${c.what}: ${c.got} (기대 ${c.wanted})`);
  if (r.checks.length > 0) lines.push(r.holds ? '기대가 모두 맞다.' : `기대와 다른 것 ${r.checks.filter((c) => !c.holds).length}개.`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------

const USAGE = `sz-film: 움직이는 그림(게임 트레일러, 플레이 녹화, 홍보 영상 시안, 프레임 폴더)을 모델이 열어 볼 수 있는 프레임 시트와 숫자로 바꾼다.

  sz-film sheet <영상 파일 | 프레임 폴더 | 주소 | steam:<앱 번호>[#<n>]> --out <폴더>
                [--every <초> | --count <n>] [--at <초>]... [--cols <n>] [--fps <n>] [--json]
      옵션이 없으면 shot 마다 한 장면(긴 shot 은 2.5초마다)을 모은 개요 시트. --every 는 그 초 간격, --count 는 고르게 n장.
      --at 은 그 초부터 이어지는 프레임(기본 24장, --every 로 간격)을 한 칸씩: 타격감, 멈춤, 카메라 이동을 본다.
      시트 경로와 칸마다 프레임 번호·시각을 출력하고, <폴더>/sheet.json 에 같은 내용을 둔다.
  sz-film measure <영상 파일 | 프레임 폴더> [--json] [--out <폴더>] [--fps <n>]
      luma, chroma, change, changed 와 cut·flash·drop, shot 구간. --out 이면 프레임별 값을 timeline.json 으로.
  sz-film probe <영상 파일> [--expect <가로>x<세로>] [--min-sec <초>] [--max-sec <초>] [--fps <n>] [--json]
      길이, 크기, 프레임 속도, 프레임 수. 준 기대가 하나라도 다르면 exit 1.
  sz-film fetch <주소 | steam:<앱 번호>[#<n>]> --out <폴더> [--json]
      영상을 <폴더>/video.mp4 로 받는다. 웹페이지면 그 페이지가 가리키는 영상 파일을 받는다.

  --fps 는 프레임 폴더의 초당 장수(기본 60). exit: 0 됨, 1 입력이 틀렸거나 기대와 다름, 3 볼 수 없음(ffmpeg 없음, 내려받기 막힘).`;

function parseArgs(argv) {
  const words = [];
  const opts = { at: [] };
  const valued = { '--out': 'out', '--every': 'every', '--count': 'count', '--cols': 'cols', '--fps': 'fps', '--at': 'at', '--expect': 'expect', '--min-sec': 'minSec', '--max-sec': 'maxSec' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg.startsWith('--')) {
      const [flag, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
      const key = valued[flag];
      if (!key) throw new FilmError(`모르는 옵션: ${flag}\n\n${USAGE}`);
      const value = inline ?? argv[++i];
      if (value === undefined) throw new FilmError(`${flag} 뒤에 값이 없다`);
      if (key === 'out' || key === 'expect') opts[key] = value;
      else {
        const n = Number(value);
        const integer = key === 'count' || key === 'cols';
        if (!Number.isFinite(n) || (key === 'at' ? n < 0 : n <= 0) || (integer && !Number.isInteger(n))) throw new FilmError(`${flag} 는 ${key === 'at' ? '0 이상의 초' : integer ? '1 이상의 정수' : '0 보다 큰 수'} 를 받는다, ${value} 는 아니다`);
        if (key === 'at') opts.at.push(n);
        else opts[key] = n;
      }
    } else words.push(arg);
  }
  return { words, opts };
}

export async function main(argv) {
  const [command, ...rest] = argv;
  const { words, opts } = parseArgs(rest);
  if (!command || command === 'help' || command === '--help' || command === '-h' || opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return command ? 0 : 1;
  }
  const given = words[0];
  if (!given || words.length > 1) throw new FilmError(`${command} 에는 대상 하나가 필요하다\n\n${USAGE}`);
  const print = (value, text) => process.stdout.write(`${opts.json ? JSON.stringify(value, null, 2) : text}\n`);
  if (command === 'sheet') {
    if (!opts.out) throw new FilmError('sheet 에는 --out <폴더> 가 필요하다 (뽑은 프레임과 시트를 거기 둔다)');
    if (opts.every && opts.count && opts.at.length === 0) throw new FilmError('--every 와 --count 는 --at 없이 함께 쓸 수 없다: 간격이나 장수 중 하나를 준다');
    if (opts.cols !== undefined && opts.cols > 12) throw new FilmError('--cols 는 12 까지다 (칸이 너무 작아 읽을 수 없다)');
    const r = await sheetCommand(given, opts);
    print(r, renderSheet(r));
    return 0;
  }
  if (command === 'measure') {
    const r = await measureCommand(given, opts);
    print(r, renderMeasure(r, opts.out));
    return 0;
  }
  if (command === 'probe') {
    const r = probeCommand(given, opts);
    print(r, renderProbe(r));
    return r.holds ? 0 : 1;
  }
  if (command === 'fetch') {
    if (!opts.out) throw new FilmError('fetch 에는 --out <폴더> 가 필요하다');
    const r = await fetchFilm(given, resolve(opts.out));
    print(r, [`${r.reused ? '이미 받아 둔 것을 쓴다' : '받았다'}: ${r.video}`, `${r.title}: ${r.width}x${r.height}, ${r.fps} fps, ${seconds(r.duration)}`, r.others?.length ? `같은 게임의 다른 영상: ${r.others.join(', ')}` : ''].filter(Boolean).join('\n'));
    return 0;
  }
  throw new FilmError(`모르는 명령: ${command}\n\n${USAGE}`);
}

const invoked = basename(process.argv[1] ?? '');
if (invoked === 'sz-film' || invoked === 'film.mjs') {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`${err instanceof FilmError ? err.message : err?.stack ?? String(err)}\n`);
      process.exit(err instanceof FilmError ? err.code : 1);
    },
  );
}

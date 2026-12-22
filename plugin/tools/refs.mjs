// sz-refs: find what is in the owner's reference library and add what a session brought in.
//
//   index.jsonl                                     one entry a line, keys in a fixed order; only ever appended to
//   shots/<kind>/<product>-<what>-<sha8>.<ext>      the pictures, slugs as refSlug makes them
//   kinds/<kind>.md                                 notes per kind of screen (read here, never written)
//
// The library is $SZ_REFS_DIR, or ~/.studio-zero/references. Adds go under a folder lock
// (index.jsonl.lock), so two writers never write at once.
//
// Exit 0 ok · 1 nothing found or bad input (the message says which) · 3 could not write (the session's command
// sandbox, or another writer holding the lock) · 2 a fault of this tool itself.

import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

class RefsError extends Error {
  /** why: 'bad-input' | 'not-found' | 'could-not-write' */
  constructor(why, message) {
    super(message);
    this.why = why;
  }
}
const bad = (message) => new RefsError('bad-input', message);
const notFound = (message) => new RefsError('not-found', message);
const cannotWrite = (message) => new RefsError('could-not-write', message);

const INDEX = 'index.jsonl';
const PLATFORMS = ['ios', 'android', 'web'];
const KEYS = ['id', 'kind', 'product', 'what', 'platform', 'lang', 'link', 'file', 'sha256', 'addedAt', 'for', 'notes'];
const DEFAULT_LIMIT = 20;

const USAGE = `사용법
  sz-refs find [단어…] [--kind <종류>] [--platform ios|android|web] [--product <제품>] [--limit <n>] [--json]
      단어가 모두 kind, product, what, notes, for 중 어딘가에 들어 있는 항목. 단어가 있으면 맞는 정도 순, 없으면 최근 것부터 (기본 ${DEFAULT_LIMIT}개)
  sz-refs kinds [--json]
      종류마다 항목 수와 종류 노트(kinds/<종류>.md) 경로
  sz-refs show <id> [--json]
      항목 하나 전체: 메모까지, 그림의 절대 경로와 함께
  sz-refs add --kind <종류> --product <제품> --what "<그림에 보이는 것>" --file <그림 파일>
              --link <출처 주소> [--platform ios|android|web] [--lang ko|en|…] [--for "<가져온 작업>"] [--notes "<본 것>"] [--json]
      그림(PNG, JPEG, WebP, GIF, AVIF, HEIC)을 shots/<종류>/ 에 복사하고 index.jsonl 끝에 한 줄을 붙입니다.
      같은 그림(sha256)은 한 번만 들어갑니다. ~/.studio-zero 아래에 쓰므로 세션의 명령 샌드박스 밖에서 실행하세요.
  라이브러리: $SZ_REFS_DIR, 없으면 ~/.studio-zero/references
  종료 코드: 0 성공, 1 찾은 것 없음 또는 잘못된 입력, 3 쓰지 못함(샌드박스 밖에서 다시 실행), 2 이 도구의 오류`;

/** `$SZ_REFS_DIR`, or `~/.studio-zero/references`. */
const refsDir = (env) => (env.SZ_REFS_DIR ? resolve(env.SZ_REFS_DIR) : join(env.HOME || homedir(), '.studio-zero', 'references'));

/** Lower case, dashes between words, letters of every script kept (로그인 화면 is 로그인-화면). Same as the earlier version's. */
function refSlug(text, max = 60) {
  const dashed = text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-+/, '');
  return [...dashed].slice(0, max).join('').replace(/-+$/, '');
}

const oneLine = (text) => text.replace(/\s+/g, ' ').trim();
const fold = (text) => (text ?? '').normalize('NFC').toLowerCase();
const kindPage = (dir, slug) => join(dir, 'kinds', `${slug}.md`);
const sha256Of = (bytes) => createHash('sha256').update(bytes).digest('hex');

function isRef(v) {
  if (typeof v !== 'object' || v === null) return false;
  const text = ['id', 'kind', 'product', 'what', 'link', 'file', 'sha256', 'addedAt', 'notes'].every((key) => typeof v[key] === 'string');
  const maybe = ['platform', 'lang', 'for'].every((key) => v[key] === null || typeof v[key] === 'string');
  return text && maybe;
}

/**
 * Every entry, in the order kept, and the line numbers that could not be read. The earlier version refused to read past a
 * bad line because it rewrote the whole index; this tool only appends, so a bad line is skipped and named instead.
 */
function readIndex(dir) {
  const file = join(dir, INDEX);
  if (!existsSync(file)) return { refs: [], skipped: [] };
  const refs = [];
  const skipped = [];
  readFileSync(file, 'utf8')
    .split('\n')
    .forEach((line, i) => {
      if (line.trim() === '') return;
      let ref = null;
      try {
        ref = JSON.parse(line);
      } catch {
        // named below
      }
      if (isRef(ref)) refs.push(ref);
      else skipped.push(i + 1);
    });
  return { refs, skipped };
}

const skippedNote = (skipped) => (skipped.length > 0 ? `${INDEX}의 ${skipped.join(', ')}번 줄은 항목으로 읽을 수 없어 건너뛰었습니다.` : '');

/** The name a kind kept only by its page goes by: the page's first heading when it names that kind, else the slug. */
function pageKindName(page, slug) {
  const heading = /^#\s+(.+)$/m.exec(readFileSync(page, 'utf8'))?.[1]?.trim() ?? '';
  return refSlug(heading) === slug ? oneLine(heading) : slug;
}

/** Each kind, most entries first, with its page when there is one; a page with no entries left is listed with 0. */
function kindsOf(dir, refs) {
  const kinds = new Map();
  for (const ref of refs) {
    const slug = refSlug(ref.kind);
    const kind = kinds.get(slug) ?? { kind: ref.kind, slug, count: 0, page: null };
    kind.count++;
    kinds.set(slug, kind);
  }
  const pages = join(dir, 'kinds');
  for (const name of existsSync(pages) ? readdirSync(pages) : []) {
    if (!name.endsWith('.md') || name.endsWith('.prev.md')) continue;
    const slug = name.slice(0, -'.md'.length).normalize('NFC');
    if (!kinds.has(slug)) kinds.set(slug, { kind: pageKindName(join(pages, name), slug), slug, count: 0, page: null });
  }
  for (const kind of kinds.values()) if (existsSync(kindPage(dir, kind.slug))) kind.page = kindPage(dir, kind.slug);
  return [...kinds.values()].sort((a, b) => b.count - a.count);
}

const kindList = (kinds) => kinds.map((k) => `${k.kind} (${k.count})`).join(', ');

/** How many columns a terminal gives the text: a Hangul or CJK letter takes two. */
const columns = (text) => [...text].reduce((n, ch) => n + (/[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(ch) ? 2 : 1), 0);

/** The ids nearest to one that is not kept: those sharing the longest beginning with it. */
function closestIds(asked, ids, most = 5) {
  const want = asked.toLowerCase();
  const common = (id) => {
    let n = 0;
    while (n < want.length && n < id.length && want[n] === id[n].toLowerCase()) n++;
    return n;
  };
  const best = Math.max(0, ...ids.map(common));
  if (best === 0 || best < Math.min(want.length, 4)) return [];
  return ids.filter((id) => common(id) === best).slice(0, most);
}

/** Two ways of writing one address are one address. */
function sameLink(a, b) {
  const canon = (link) => {
    try {
      return new URL(link).href;
    } catch {
      return link;
    }
  };
  return canon(a) === canon(b);
}

/** What the bytes are, from their first bytes: only pictures of the kinds a screen is kept in. */
function pictureType(bytes) {
  const ascii = (from, to) => bytes.subarray(from, to).toString('latin1');
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (bytes.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return 'gif';
  if (bytes.length >= 12 && ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    if (brand === 'avif' || brand === 'avis') return 'avif';
    if (brand === 'heic' || brand === 'heix') return 'heic';
  }
  return null;
}

// ---- the lock (a folder beside the index, a token inside, stale ones moved aside) ----

const held = new Map();
let releaseAtExit = false;
const unique = () => `${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
const setting = (env, name, fallback) => {
  const value = Number(env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
const pause = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms) => void Atomics.wait(pause, 0, 0, Math.max(0, ms));

function holderOf(lock) {
  try {
    const name = readdirSync(lock).find((entry) => entry.endsWith('.json'));
    if (!name) return null;
    const token = JSON.parse(readFileSync(join(lock, name), 'utf8'));
    return typeof token.pid === 'number' && typeof token.at === 'string' ? token : null;
  } catch {
    return null;
  }
}

/** A lock older than the stale time was left by a process that ended inside it; it is moved aside, never deleted in place. */
function reclaimIfAbandoned(lock, staleMs) {
  let age;
  try {
    age = Date.now() - statSync(lock).mtimeMs;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  if (age <= staleMs) return false;
  const aside = `${lock}.${unique()}.abandoned`;
  try {
    renameSync(lock, aside);
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  rmSync(aside, { recursive: true, force: true });
  return true;
}

function release(lock) {
  const token = held.get(lock);
  held.delete(lock);
  if (token === undefined) return;
  try {
    unlinkSync(token);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  try {
    rmdirSync(lock);
  } catch (err) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err;
  }
}

function withLock(target, env, run) {
  const lock = `${resolve(target)}.lock`;
  const staleMs = setting(env, 'SZ_LOCK_STALE_MS', 30_000);
  const timeoutMs = setting(env, 'SZ_LOCK_TIMEOUT_MS', 15_000);
  const started = Date.now();
  let wait = 2;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    if (reclaimIfAbandoned(lock, staleMs)) continue;
    const waited = Date.now() - started;
    if (waited >= timeoutMs) {
      const holder = holderOf(lock);
      throw cannotWrite(`다른 프로세스가 ${target}에 쓰는 중이라 ${waited}ms 기다렸지만 잠금(${lock})을 얻지 못했습니다${holder ? `. 잡고 있는 프로세스: ${holder.pid}, ${holder.at}부터` : ''}. ${staleMs}ms보다 오래된 잠금은 버려진 것으로 보고 치웁니다: 잠시 뒤 다시 실행하세요. 아무것도 쓰지 않았습니다.`);
    }
    sleep(Math.min(wait + Math.random() * 3, timeoutMs - waited));
    wait = Math.min(50, wait * 2);
  }
  const token = join(lock, `${unique()}.json`);
  try {
    writeFileSync(token, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`);
  } catch (err) {
    rmSync(lock, { recursive: true, force: true });
    throw err;
  }
  held.set(lock, token);
  if (!releaseAtExit) {
    releaseAtExit = true;
    process.on('exit', () => {
      for (const one of [...held.keys()]) {
        try {
          release(one);
        } catch {
          // what cannot be given back goes stale and is reclaimed
        }
      }
    });
  }
  try {
    return run();
  } finally {
    release(lock);
  }
}

/** A whole file in one step: written beside, then renamed into place. */
function writeFileAtomic(target, data) {
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${unique()}.tmp`;
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** One line onto the end of the index, after a newline when the last line has none. Nothing before it is rewritten. */
function appendLine(file, line) {
  let lead = '';
  if (existsSync(file)) {
    const size = statSync(file).size;
    if (size > 0) {
      const last = Buffer.alloc(1);
      const fd = openSync(file, 'r');
      try {
        readSync(fd, last, 0, 1, size - 1);
      } finally {
        closeSync(fd);
      }
      if (last[0] !== 0x0a) lead = '\n';
    }
  }
  const data = Buffer.from(`${lead}${line}\n`);
  const fd = openSync(file, 'a');
  try {
    let at = 0;
    while (at < data.length) at += writeSync(fd, data, at);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// ---- what is given ----

function parse(rest, options) {
  try {
    return parseArgs({ args: rest, options: { ...options, json: { type: 'boolean' } }, allowPositionals: true, strict: true });
  } catch (err) {
    throw bad(`옵션을 읽지 못했습니다: ${err.message}\n${USAGE}`);
  }
}

function checkName(key, given) {
  if (refSlug(given) === '') throw bad(`--${key} "${given}"에 글자나 숫자가 없습니다`);
  return oneLine(given);
}

function checkPlatform(given) {
  const platform = given?.trim().toLowerCase() || null;
  if (platform !== null && !PLATFORMS.includes(platform)) throw bad(`--platform은 ${PLATFORMS.join(', ')} 중 하나입니다: ${given}`);
  return platform;
}

function checkLang(given) {
  const lang = given?.trim().toLowerCase() || null;
  if (lang !== null && !/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/.test(lang)) throw bad(`--lang은 언어 태그입니다(ko, en, ja, zh-hant): ${given}`);
  return lang;
}

function checkLink(given) {
  let url;
  try {
    url = new URL(given.trim());
  } catch {
    throw bad(`--link 값이 주소가 아닙니다: ${given}. 그림이 나온 페이지의 주소를 줍니다`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw bad(`--link 값이 웹 페이지 주소가 아닙니다: ${given}`);
  return given.trim();
}

function pictureFromFile(path) {
  let bytes;
  try {
    if (!statSync(path).isFile()) throw bad(`--file 값이 파일이 아닙니다: ${path}`);
    bytes = readFileSync(path);
  } catch (err) {
    if (err instanceof RefsError) throw err;
    throw bad(`--file 값을 읽을 수 없습니다(${err.code ?? err.message}): ${path}`);
  }
  const ext = pictureType(bytes);
  if (!ext) throw bad(`--file 값이 그림이 아닙니다: ${path}. PNG, JPEG, WebP, GIF, AVIF, HEIC만 받습니다(파일 앞부분의 바이트로 확인)`);
  return { bytes, ext };
}

// ---- commands ----

const withPath = (dir, ref) => ({ ...ref, path: join(dir, ref.file) });

function render(dir, ref) {
  const tail = [ref.platform, ref.addedAt.slice(0, 10)].filter(Boolean).join(' · ');
  return [`${ref.id}  [${ref.kind}] ${ref.product}: ${ref.what}  · ${tail}`, `  ${join(dir, ref.file)}`, ...(ref.link ? [`  ${ref.link}`] : [])].join('\n');
}

// A word found in what or product weighs more than one found only in the notes.
const WEIGHTS = [['what', 3], ['product', 3], ['kind', 2], ['for', 1], ['notes', 1]];

function find(dir, rest) {
  const { values, positionals } = parse(rest, { kind: { type: 'string' }, platform: { type: 'string' }, product: { type: 'string' }, limit: { type: 'string' } });
  const { refs, skipped } = readIndex(dir);
  let limit = DEFAULT_LIMIT;
  if (values.limit !== undefined) {
    limit = Number(values.limit);
    if (!Number.isInteger(limit) || limit < 1) throw bad(`--limit은 1 이상의 정수입니다: ${values.limit}`);
  }
  const platform = values.platform !== undefined ? checkPlatform(values.platform) : null;
  const words = positionals.flatMap((word) => fold(word).split(/\s+/)).filter(Boolean);
  const asked = [words.length > 0 ? `"${words.join(' ')}"` : '', values.kind ? `종류 "${values.kind}"` : '', platform ? `플랫폼 ${platform}` : '', values.product ? `제품 "${values.product}"` : ''].filter(Boolean);
  if (refs.length === 0) throw notFound(`라이브러리가 비어 있습니다(${dir}). ${skippedNote(skipped)}`.trim());

  let kindSlugs = null;
  let kindNote = '';
  if (values.kind !== undefined) {
    const want = refSlug(values.kind);
    if (want === '') throw bad(`--kind "${values.kind}"에 글자나 숫자가 없습니다`);
    const all = [...new Set(refs.map((ref) => refSlug(ref.kind)))];
    kindSlugs = all.includes(want) ? [want] : all.filter((slug) => slug.includes(want));
    if (!all.includes(want) && kindSlugs.length > 0) kindNote = `이름이 정확히 같은 종류가 없어, 이름에 "${values.kind}" 글자가 들어간 종류 ${kindSlugs.length}개에서 찾았습니다.`;
  }
  if (values.product !== undefined && values.product.trim() === '') throw bad('--product 값이 비어 있습니다');
  const product = values.product !== undefined ? fold(values.product.trim()) : null;

  const scored = [];
  for (const ref of refs) {
    if (kindSlugs && !kindSlugs.includes(refSlug(ref.kind))) continue;
    if (platform && ref.platform !== platform) continue;
    if (product && !fold(ref.product).includes(product)) continue;
    let score = 0;
    let all = true;
    for (const word of words) {
      const hit = WEIGHTS.reduce((sum, [key, weight]) => sum + (fold(ref[key]).includes(word) ? weight : 0), 0);
      if (hit === 0) {
        all = false;
        break;
      }
      score += hit;
    }
    if (all) scored.push({ ref, score });
  }
  scored.sort((a, b) => b.score - a.score || (a.ref.addedAt < b.ref.addedAt ? 1 : a.ref.addedAt > b.ref.addedAt ? -1 : 0));
  const shown = scored.slice(0, limit).map((one) => one.ref);
  const value = { dir, total: refs.length, matched: scored.length, shown: shown.length, matches: shown.map((ref) => ({ id: ref.id, kind: ref.kind, product: ref.product, what: ref.what, platform: ref.platform, lang: ref.lang, path: join(dir, ref.file), link: ref.link, addedAt: ref.addedAt, for: ref.for })), skippedLines: skipped };
  if (scored.length === 0) {
    const kinds = kindsOf(dir, refs);
    const some = kinds.slice(0, 20);
    const more = kinds.length > some.length ? ` 외 ${kinds.length - some.length}개(sz-refs kinds)` : '';
    throw notFound(`맞는 항목이 없습니다(${asked.join(', ') || '조건 없음'}, 전체 ${refs.length}개). 있는 종류: ${kindList(some)}${more}. ${skippedNote(skipped)}`.trim());
  }
  const order = words.length > 0 ? '맞는 정도 순' : '최근 것부터';
  const lines = [`${scored.length}개 찾음(전체 ${refs.length}개 중${asked.length > 0 ? `, ${asked.join(', ')}` : ''}). ${order} ${shown.length}개:`];
  if (kindNote) lines.push(kindNote);
  lines.push('', shown.map((ref) => render(dir, ref)).join('\n\n'));
  if (scored.length > shown.length) lines.push('', `나머지 ${scored.length - shown.length}개도 보려면: --limit ${scored.length}`);
  if (skipped.length > 0) lines.push('', skippedNote(skipped));
  return { value, text: lines.join('\n') };
}

function kinds(dir, rest) {
  const { positionals } = parse(rest, {});
  if (positionals.length > 0) throw bad(`kinds는 값을 받지 않습니다: ${positionals.join(' ')}`);
  const { refs, skipped } = readIndex(dir);
  const all = kindsOf(dir, refs);
  if (all.length === 0) throw notFound(`라이브러리가 비어 있습니다(${dir}). ${skippedNote(skipped)}`.trim());
  const width = Math.min(32, Math.max(...all.map((k) => columns(k.kind))));
  const lines = [`종류 ${all.length}개, 항목 ${refs.length}개 (${dir})`];
  for (const k of all) lines.push(`  ${k.kind}${' '.repeat(Math.max(0, width - columns(k.kind)))}  ${String(k.count).padStart(3)}  ${k.page ?? '노트 없음'}`);
  if (skipped.length > 0) lines.push(skippedNote(skipped));
  return { value: { dir, total: refs.length, kinds: all, skippedLines: skipped }, text: lines.join('\n') };
}

function show(dir, rest) {
  const { positionals } = parse(rest, {});
  if (positionals.length !== 1) throw bad('id 하나를 줍니다: sz-refs show <id> (sz-refs find가 id를 보여 줍니다)');
  const id = positionals[0];
  const { refs } = readIndex(dir);
  const ref = refs.find((one) => one.id === id);
  if (!ref) {
    const near = closestIds(id, refs.map((one) => one.id)).map((one) => refs.find((r) => r.id === one));
    throw notFound(`없는 id입니다: ${id} (${dir}).${near.length > 0 ? ` 가까운 id: ${near.map((r) => `${r.id} ([${r.kind}] ${r.product}: ${r.what})`).join(', ')}` : ' sz-refs find로 찾습니다.'}`);
  }
  const path = join(dir, ref.file);
  const pictureExists = existsSync(path);
  const page = existsSync(kindPage(dir, refSlug(ref.kind))) ? kindPage(dir, refSlug(ref.kind)) : null;
  const text = [
    ref.id,
    `  kind      ${ref.kind}`,
    `  product   ${ref.product}`,
    `  what      ${ref.what}`,
    ...(ref.platform ? [`  platform  ${ref.platform}`] : []),
    ...(ref.lang ? [`  lang      ${ref.lang}`] : []),
    ...(ref.for ? [`  for       ${ref.for}`] : []),
    ...(ref.link ? [`  link      ${ref.link}`] : []),
    `  file      ${path}${pictureExists ? '' : '  (파일이 없습니다)'}`,
    `  sha256    ${ref.sha256}`,
    `  addedAt   ${ref.addedAt}`,
    ...(page ? [`  종류 노트 ${page}`] : []),
    ...(ref.notes ? ['', ref.notes] : []),
  ].join('\n');
  return { value: { ...withPath(dir, ref), pictureExists, kindPage: page }, text };
}

const SANDBOX_HINT = '세션의 명령 샌드박스 안에서는 ~/.studio-zero 아래에 쓸 수 없습니다: 같은 명령을 샌드박스 밖에서 다시 실행하세요(Bash 호출에 dangerouslyDisableSandbox: true).';

function add(dir, rest, env, now = new Date().toISOString()) {
  const { values, positionals } = parse(rest, Object.fromEntries(['kind', 'product', 'what', 'file', 'platform', 'lang', 'link', 'for', 'notes'].map((key) => [key, { type: 'string' }])));
  if (positionals.length > 0) throw bad(`add는 옵션 없는 값을 받지 않습니다: ${positionals.map((word) => JSON.stringify(word)).join(' ')}. 여러 단어로 된 값은 따옴표로 감쌉니다(--what "전화번호 먼저").`);
  // Every entry says where its picture came from: without the page it was taken from it cannot be looked at again.
  const missing = ['kind', 'product', 'what', 'file', 'link'].filter((key) => oneLine(values[key] ?? '') === '');
  if (missing.length > 0) throw bad(`${missing.map((key) => `--${key}`).join(', ')} 값이 없습니다.\n${USAGE}`);
  const given = {
    kind: checkName('kind', values.kind),
    product: checkName('product', values.product),
    what: checkName('what', values.what),
    platform: checkPlatform(values.platform),
    lang: checkLang(values.lang),
    link: checkLink(values.link),
    for: oneLine(values.for ?? '') || null,
    notes: (values.notes ?? '').trim(),
  };
  const picture = pictureFromFile(resolve(values.file));
  const sha256 = sha256Of(picture.bytes);

  try {
    mkdirSync(dir, { recursive: true });
    return withLock(join(dir, INDEX), env, () => {
      const { refs, skipped } = readIndex(dir);
      const same = refs.find((ref) => ref.sha256 === sha256);
      if (same) return { status: 'already', ref: same, newKind: false, kindsBefore: [], skipped };
      if (given.link) {
        const holder = refs.find((ref) => ref.link && sameLink(ref.link, given.link));
        if (holder) throw bad(`--link 값은 이미 ${holder.id}([${holder.kind}] ${holder.product}: ${holder.what})의 출처 주소입니다: ${given.link}. 출처 주소 하나에는 항목 하나만 둡니다. 같은 화면이면 ${holder.id}를 그대로 쓰고, 다른 화면이면 그 화면 하나의 주소를 --link로 줍니다. 아무것도 쓰지 않았습니다.`);
      }
      // A kind keeps the name it was first given, whatever case it comes in later.
      const there = refs.find((ref) => refSlug(ref.kind) === refSlug(given.kind));
      const kind = there?.kind ?? given.kind;
      const kindSlug = refSlug(kind);
      const newKind = !there && !existsSync(kindPage(dir, kindSlug));
      const kindsBefore = newKind ? kindsOf(dir, refs) : [];
      const productSlug = refSlug(given.product, 30);
      const file = `shots/${kindSlug}/${productSlug}-${refSlug(given.what, 40)}-${sha256.slice(0, 8)}.${picture.ext}`;
      const user = refs.find((ref) => ref.file === file);
      if (user) throw cannotWrite(`그림이 갈 자리를 이미 ${user.id} 항목이 쓰고 있어 덮어쓰지 않았습니다: ${join(dir, file)}. 아무것도 쓰지 않았습니다.`);
      let id = `${productSlug}-${sha256.slice(0, 8)}`;
      for (let n = 12; refs.some((ref) => ref.id === id); n += 4) id = `${productSlug}-${sha256.slice(0, n)}`;
      const target = join(dir, file);
      const ref = { id, kind, product: given.product, what: given.what, platform: given.platform, lang: given.lang, link: given.link, file, sha256, addedAt: now, for: given.for, notes: given.notes };
      let made = false;
      try {
        if (existsSync(target)) {
          // A file no entry names: kept when it is this very picture, never overwritten when it is another.
          if (sha256Of(readFileSync(target)) !== sha256) throw cannotWrite(`${target}에 다른 그림이 이미 있어 덮어쓰지 않았습니다. 아무것도 쓰지 않았습니다.`);
        } else {
          writeFileAtomic(target, picture.bytes);
          made = true;
        }
        appendLine(join(dir, INDEX), JSON.stringify(ref, KEYS));
      } catch (err) {
        // The line never made it: the picture written for it goes too, still under the lock.
        if (made) {
          try {
            rmSync(target, { force: true });
            rmdirSync(dirname(target));
          } catch {
            // the kind folder holds other pictures, or is already gone
          }
        }
        throw err;
      }
      return { status: 'added', ref, newKind, kindsBefore, renamedKind: kind !== given.kind ? given.kind : null, skipped };
    });
  } catch (err) {
    if (err instanceof RefsError) throw err;
    if (err.code === 'EPERM' || err.code === 'EACCES') throw cannotWrite(`${dir}에 쓸 수 없습니다(${err.code}). ${SANDBOX_HINT} 새 항목은 남지 않았습니다.`);
    if (typeof err.code === 'string') throw cannotWrite(`${dir}에 쓰지 못했습니다(${err.code}: ${err.message}). 새 항목은 남지 않았습니다.`);
    throw err;
  }
}

function renderAdded(dir, added) {
  const { ref } = added;
  const lines = [];
  if (added.status === 'already') {
    lines.push(`이미 있습니다: ${ref.id} (같은 그림, sha256 일치). 새 줄은 쓰지 않았고 기존 항목은 그대로입니다.`, `  ${join(dir, ref.file)}`);
  } else {
    lines.push(`추가했습니다: ${ref.id}`, `  ${join(dir, ref.file)}`);
    if (added.renamedKind) lines.push(`종류는 이미 있는 이름으로 적었습니다: "${ref.kind}" (준 이름: "${added.renamedKind}")`);
    if (added.newKind) {
      lines.push(added.kindsBefore.length > 0 ? `새 종류입니다: "${ref.kind}". 있는 종류: ${kindList(added.kindsBefore)}. 이 중 같은 종류의 화면이 있으면 다음부터 그 이름을 씁니다.` : `라이브러리의 첫 종류입니다: "${ref.kind}"`);
    }
  }
  const page = kindPage(dir, refSlug(ref.kind));
  if (existsSync(page)) lines.push(`종류 노트: ${page}`);
  if (added.skipped.length > 0) lines.push(skippedNote(added.skipped));
  return lines.join('\n');
}

function main(argv, env) {
  const [command, ...rest] = argv;
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const dir = refsDir(env);
  const json = rest.includes('--json');
  let done;
  if (command === 'find') done = find(dir, rest);
  else if (command === 'kinds') done = kinds(dir, rest);
  else if (command === 'show') done = show(dir, rest);
  else if (command === 'add') {
    const added = add(dir, rest, env);
    done = { value: { status: added.status, ref: withPath(dir, added.ref), newKind: added.newKind, kinds: added.kindsBefore, skippedLines: added.skipped }, text: renderAdded(dir, added) };
  } else throw bad(`모르는 명령입니다: ${command}\n${USAGE}`);
  process.stdout.write(`${json ? JSON.stringify(done.value, null, 2) : done.text}\n`);
  return 0;
}

// exitCode, not exit(): stdout to a pipe is written asynchronously on macOS and would be cut short.
try {
  process.exitCode = main(process.argv.slice(2), process.env);
} catch (err) {
  const json = process.argv.includes('--json');
  if (err instanceof RefsError) {
    if (json) process.stdout.write(`${JSON.stringify({ error: err.why, message: err.message }, null, 2)}\n`);
    process.stderr.write(`sz-refs: ${err.message}\n`);
    process.exitCode = err.why === 'could-not-write' ? 3 : 1;
  } else {
    process.stderr.write(`sz-refs: 이 도구의 오류입니다: ${err?.stack ?? String(err)}\n`);
    process.exitCode = 2;
  }
}

// sz-image make: one picture made on the ChatGPT subscription the owner already pays for (the codex CLI's own image
// generation), never through an API that bills per image.
//
//   - codex is asked how it is signed in first (`codex login status`) and runs only on "Logged in using ChatGPT";
//   - every run carries `-c forced_login_method="chatgpt"`, so a key kept in codex's own auth.json is never billed;
//   - every API key and other credential is taken out of the environment codex is given;
//   - codex works in a temporary folder of its own and copies the raw PNG it made there;
//   - this tool verifies PNG/copy-back/alpha and cover-crops to the exact target size before atomic move.
//
// Exit 0 made · 1 refused or tried and failed (bad arguments, codex missing, not on ChatGPT, no PNG) · 3 the
// session's command sandbox stopped it: run it again outside · 2 a fault of this tool itself.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { inflateSync } from 'node:zlib';
import { CODEX_ALONE, CODEX_FORCED, CODEX_LOGIN_RE, codexBin, codexHome, codexLogin, codexWords, probeWrite, runCodex, withoutKeys } from './codex.mjs';

class ImageError extends Error {
  constructor(message, sandboxed = false) {
    super(message);
    this.sandboxed = sandboxed;
  }
}

const SIZES = {
  '1024x1024': '정사각(기본)',
  '1600x900': '히어로',
  '1200x630': 'OG 이미지',
  '1080x1350': '공유 카드',
  '1080x1920': '스토리',
  '512x512': '파비콘·앱 아이콘',
};
const SIZE_LIST = Object.entries(SIZES).map(([size, use]) => `${size} ${use}`).join(', ');
const REF_TYPES = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];
const MAX_REFS = 4;

const REF_ROLE_ORDER = Object.freeze([
  Object.freeze({
    role: 'edit',
    flag: '--edit',
    max: 1,
    roleLabel: 'EDIT TARGET',
    instruction: 'Modify ONLY what the request specifies and keep all other parts of this image (composition, subject, lighting, style, background) unchanged.',
  }),
  Object.freeze({
    role: 'subject',
    flag: '--subject-ref',
    max: MAX_REFS,
    roleLabel: 'SUBJECT IDENTITY',
    instruction: "Preserve the subject's exact identity, face, proportions, and key design details while applying the new pose, framing, or scene from the request.",
  }),
  Object.freeze({
    role: 'style',
    flag: '--style-ref',
    max: MAX_REFS,
    roleLabel: 'ART STYLE ONLY',
    instruction: "Match ONLY this image's art style (line weight, shading, palette treatment, finish); do not copy its subject, pose, or outfits.",
  }),
]);
const REF_ROLES = Object.freeze(Object.fromEntries(REF_ROLE_ORDER.map((spec) => [spec.role, spec])));

/** One picture takes one to three minutes; a run is stopped at five. */
const TIMEOUT_MS = 300_000;
const MAX_PROMPT = 4000;
/** A fixed name inside codex's folder, so the brief never carries a path that needs quoting. */
const MADE = 'image.png';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const USAGE = `사용법: sz-image make --prompt "<용도·배경·피사체·스타일·제약 순>" --out <경로>.png [--size WxH] [--edit <그림>] [--subject-ref <그림>] [--style-ref <그림>] [--allow-text] [--transparent] [--json]
  프롬프트: 용도·배경·피사체·스타일·제약 순으로 적는다.
  크기: ${SIZE_LIST} (--size 생략 시 --edit 있으면 원본 크기 유지, 없으면 1024x1024)
  레퍼런스(합쳐 최대 ${MAX_REFS}장, ${REF_TYPES.join(', ')}): --edit(최대 1장, 부분 수정) · --subject-ref(반복 가능, 인물·대상 정체성) · --style-ref(반복 가능, 화풍만)
  옵션: --allow-text(따옴표 안 글자 허용) · --transparent(투명 배경 RGBA PNG 검증)
  codex(ChatGPT 구독 로그인)로만 그림을 만듭니다. codex가 ~/.codex에 쓰므로 세션의 명령 샌드박스 밖에서 실행하세요.
  종료 코드: 0 만듦, 1 거절되었거나 시도했지만 실패, 3 명령 샌드박스에 막힘(샌드박스 밖에서 다시 실행)`;

const sipsBin = () => (existsSync('/usr/bin/sips') ? '/usr/bin/sips' : 'sips');

function gcd(a, b) {
  return b === 0 ? a : gcd(b, a % b);
}

function aspectLabel(w, h) {
  const g = gcd(w, h);
  const rw = w / g;
  const rh = h / g;
  const orient = w === h ? 'square' : w > h ? 'wide landscape' : 'tall portrait';
  return rw <= 32 && rh <= 32 ? `${orient}, ${rw}:${rh} aspect ratio` : `${orient}, ${(w / h).toFixed(2)}:1 aspect ratio`;
}

function pngMeta(file) {
  try {
    const fd = openSync(file, 'r');
    try {
      const head = Buffer.alloc(29);
      if (readSync(fd, head, 0, 29, 0) < 29 || !head.subarray(0, 8).equals(PNG_SIGNATURE) || head.toString('latin1', 12, 16) !== 'IHDR') return null;
      const width = head.readUInt32BE(16);
      const height = head.readUInt32BE(20);
      if (width === 0 || height === 0) return null;
      return {
        width,
        height,
        bitDepth: head[24],
        colorType: head[25],
        interlace: head[28],
      };
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function imageSize(file) {
  const pm = pngMeta(file);
  if (pm) return [pm.width, pm.height];
  const res = spawnSync(sipsBin(), ['-g', 'pixelWidth', '-g', 'pixelHeight', file], { encoding: 'utf8' });
  if (res.error || res.status !== 0) return null;
  const w = Number(/pixelWidth:\s*(\d+)/.exec(res.stdout)?.[1]);
  const h = Number(/pixelHeight:\s*(\d+)/.exec(res.stdout)?.[1]);
  return Number.isInteger(w) && w > 0 && Number.isInteger(h) && h > 0 ? [w, h] : null;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function alphaZeroPct(file) {
  const buf = readFileSync(file);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  const idat = [];
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    if (offset + 12 + len > buf.length) return null;
    const type = buf.toString('latin1', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + len);
    if (type === 'IHDR') {
      if (len < 13) return null;
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    offset += 12 + len;
  }
  if ((colorType !== 6 && colorType !== 4) || width === 0 || height === 0 || (bitDepth !== 8 && bitDepth !== 16) || interlace !== 0 || idat.length === 0) return null;
  let raw;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch {
    return null;
  }
  const bpc = bitDepth === 16 ? 2 : 1;
  const bpp = (colorType === 6 ? 4 : 2) * bpc;
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) return null;
  const prev = Buffer.alloc(stride);
  const curr = Buffer.alloc(stride);
  let pos = 0;
  let zeros = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    for (let x = 0; x < stride; x++) {
      const val = raw[pos++];
      const a = x >= bpp ? curr[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      if (filter === 0) curr[x] = val;
      else if (filter === 1) curr[x] = (val + a) & 0xff;
      else if (filter === 2) curr[x] = (val + b) & 0xff;
      else if (filter === 3) curr[x] = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) curr[x] = (val + paeth(a, b, c)) & 0xff;
      else return null;
    }
    for (let x = bpp - bpc; x < stride; x += bpp) {
      if (curr[x] === 0 && (bpc === 1 || curr[x + 1] === 0)) zeros++;
    }
    curr.copy(prev);
  }
  return (zeros * 100) / (width * height);
}

function coverCropResize(src, dst, dstW, dstH) {
  const before = pngMeta(src);
  if (!before) throw new ImageError('리사이즈 대상이 PNG가 아닙니다.');
  if (before.width === dstW && before.height === dstH) return src;
  copyFileSync(src, dst);
  const runSips = (args) => {
    const r = spawnSync(sipsBin(), [...args, dst], { encoding: 'utf8' });
    if (r.error || r.status !== 0) {
      throw new ImageError(`sips 리사이즈 실패: ${(r.error?.message || r.stderr || r.stdout || `exit ${r.status}`).trim()}`);
    }
  };
  if (before.width / before.height > dstW / dstH) {
    runSips(['--resampleHeight', String(dstH)]);
    const mid = pngMeta(dst);
    if (mid && mid.width < dstW) runSips(['--resampleWidth', String(dstW)]);
  } else {
    runSips(['--resampleWidth', String(dstW)]);
    const mid = pngMeta(dst);
    if (mid && mid.height < dstH) runSips(['--resampleHeight', String(dstH)]);
  }
  const afterScale = pngMeta(dst);
  if (!afterScale) throw new ImageError('sips 리사이즈 후 PNG를 읽지 못했습니다.');
  if (afterScale.width !== dstW || afterScale.height !== dstH) {
    runSips(['-c', String(dstH), String(dstW)]);
  }
  return dst;
}

function validateRefPath(flag, raw) {
  const trimmed = raw.trim();
  if (trimmed === '') throw new ImageError(`${flag} 경로가 비어 있습니다.`);
  const path = resolve(trimmed);
  if (!existsSync(path)) throw new ImageError(`${flag} ${path}이 없습니다.`);
  if (!statSync(path).isFile()) throw new ImageError(`${flag} ${path}은 파일이 아닙니다. 그림 파일 경로를 주세요.`);
  if (!REF_TYPES.includes(extname(path).toLowerCase())) throw new ImageError(`${flag}는 ${REF_TYPES.join(', ')} 그림이어야 합니다: ${path}`);
  return path;
}

function readAsk(argv) {
  let values;
  const refOptions = Object.fromEntries(REF_ROLE_ORDER.map(({ flag }) => [flag.slice(2), { type: 'string', multiple: true }]));
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        prompt: { type: 'string' },
        out: { type: 'string' },
        size: { type: 'string' },
        ...refOptions,
        'allow-text': { type: 'boolean' },
        transparent: { type: 'boolean' },
        json: { type: 'boolean' },
      },
    }));
  } catch (err) {
    throw new ImageError(`인자를 읽지 못했습니다: ${err.message}\n${USAGE}`);
  }
  const prompt = (values.prompt ?? '').trim();
  if (prompt === '') throw new ImageError(`--prompt가 없습니다.\n${USAGE}`);
  if (prompt.length > MAX_PROMPT) throw new ImageError(`--prompt가 ${prompt.length}자입니다. ${MAX_PROMPT}자까지 받습니다.`);
  const out = (values.out ?? '').trim();
  if (out === '') throw new ImageError(`--out <경로>.png가 없습니다.\n${USAGE}`);
  if (!/\.png$/i.test(out)) throw new ImageError(`--out은 .png로 끝나는 파일 경로여야 합니다: ${out}`);
  const target = resolve(out);
  if (existsSync(target) && statSync(target).isDirectory()) throw new ImageError(`--out ${target}은 폴더입니다. 파일 경로(.png)를 주세요.`);

  const refs = [];
  for (const spec of REF_ROLE_ORDER) {
    const rawList = values[spec.flag.slice(2)] ?? [];
    if (spec.max < MAX_REFS && rawList.length > spec.max) {
      throw new ImageError(`${spec.flag}은 한 번에 ${spec.max}장만 지정할 수 있습니다.`);
    }
    for (const raw of rawList) {
      refs.push(Object.freeze({ role: spec.role, path: validateRefPath(spec.flag, raw) }));
    }
  }
  if (refs.length > MAX_REFS) {
    throw new ImageError(`레퍼런스 이미지는 모두 합쳐 최대 ${MAX_REFS}장까지 넣을 수 있습니다(${refs.length}장 지정).`);
  }

  let width;
  let height;
  const editRef = refs.find((ref) => ref.role === 'edit');
  if (values.size !== undefined) {
    const size = values.size.trim().toLowerCase().replace('×', 'x');
    if (!Object.hasOwn(SIZES, size)) throw new ImageError(`--size ${values.size}: 다음 중 하나여야 합니다. ${SIZE_LIST}`);
    [width, height] = size.split('x').map(Number);
  } else if (editRef) {
    const inherited = imageSize(editRef.path);
    if (!inherited) throw new ImageError(`--edit ${editRef.path}의 크기를 읽지 못했습니다.`);
    [width, height] = inherited;
  } else {
    [width, height] = [1024, 1024];
  }

  return Object.freeze({
    prompt,
    target,
    width,
    height,
    refs: Object.freeze(refs),
    allowText: values['allow-text'] === true,
    transparent: values.transparent === true,
    json: values.json === true,
  });
}

function brief(ask, home) {
  const { prompt, width, height, refs, allowText, transparent } = ask;
  const isEdit = refs.some((ref) => ref.role === 'edit');
  const rules = [
    allowText
      ? 'Render any quoted text verbatim with clean legible typography; do not add unrequested extra words or watermarks.'
      : 'No text, letters, logos, or watermarks inside the image.',
    "Originals only: no trademarked characters, logos, other products' mascots or a living artist's signature style.",
  ];
  const bgLine = transparent
    ? ['Background: TRUE TRANSPARENT BACKGROUND (RGBA PNG with alpha=0 outside the subject; no backdrop, no floor shadow, no checkerboard pattern).']
    : [];
  return [
    ...refs.map((ref, i) => {
      const { roleLabel, instruction } = REF_ROLES[ref.role];
      return `Reference image ${i + 1} (attached, role: ${roleLabel}): ${instruction}`;
    }),
    `${isEdit ? 'Edit the target image into' : 'Generate'} ONE original image (${aspectLabel(width, height)}, target ${width}x${height}): ${prompt}`,
    ...bgLine,
    `Rules: ${rules.join(' ')}`,
    "Make it with codex's own image generation only: do not call any MCP tool, connector or API for it.",
    `When it is generated, copy the raw PNG file codex wrote (under ${join(home, 'generated_images')}/) into the current working directory as ${MADE} WITHOUT resizing or modifying it. Do not create any other file.`,
    `Reply with only the absolute path of ${MADE}.`,
  ].join('\n');
}

function loginRefusal(bin, login) {
  const signIn = '`codex login`을 실행해 ChatGPT(이미 결제 중인 구독)로 로그인한 뒤 다시 실행하세요.';
  switch (login.method) {
    case 'missing':
      return `Codex CLI가 설치되어 있지 않습니다(실행할 \`${bin}\`이 없음). 그림은 만들지 않았습니다. 그림은 ChatGPT 구독으로 로그인한 Codex CLI로만 만듭니다. npm install -g @openai/codex로 설치하고 ${signIn}`;
    case 'none':
      return `codex가 로그인되어 있지 않습니다. 그림은 만들지 않았습니다. ${signIn}`;
    case 'apikey':
      return `codex가 API 키로 로그인되어 있습니다. API 키는 그림 한 장마다 요금이 붙으므로 그림은 만들지 않았고 codex도 실행하지 않았습니다(로그인 상태는 건드리지 않았습니다). ${signIn}`;
    default:
      return `codex가 어떤 방식으로 로그인되어 있는지 확인하지 못했습니다(\`codex login status\` 출력: ${JSON.stringify(login.text.replace(/\s+/g, ' ').trim().slice(0, 200))}). 그림은 만들지 않았습니다. ChatGPT 로그인에서만 만듭니다. \`codex login status\`를 확인하고, ChatGPT가 아니면 ${signIn}`;
  }
}

/** A folder this command has to write in before codex starts; a denial there is reported, never spent through. */
function mustWrite(dir, lead, { create }) {
  const check = probeWrite(dir, { create, prefix: '.sz-image-' });
  if (check.ok) return;
  const how = check.sandboxed
    ? '세션의 명령 샌드박스 밖에서 다시 실행하세요(Bash 호출에 dangerouslyDisableSandbox: true).'
    : `세션의 명령 샌드박스 안에서 실행했다면 밖에서 다시 실행하세요(Bash 호출에 dangerouslyDisableSandbox: true). 샌드박스 밖이었다면 이 사용자가 ${dir}에 쓸 수 있어야 합니다.`;
  throw new ImageError(`${lead} 이 명령은 그곳에 쓸 수 없습니다(${check.err.code ?? check.err.message}). 그림은 만들지 않았고 codex도 실행하지 않았습니다. ${how}`, check.sandboxed);
}

const timeLimit = (env) => {
  const given = Number(env.SZ_IMAGE_TIMEOUT_MS);
  return Number.isInteger(given) && given > 0 ? given : TIMEOUT_MS;
};

function assertTransparent(file, meta, label, suffix) {
  if (meta.colorType !== 4 && meta.colorType !== 6) {
    throw new ImageError(`--transparent 요청이지만 ${label}에 알파 채널이 없습니다(colorType=${meta.colorType}). ${suffix}`);
  }
  const pct = alphaZeroPct(file);
  if (pct === null || pct < 1) {
    const shown = pct === null ? '확인 불가' : `${pct.toFixed(2)}%`;
    throw new ImageError(`--transparent 요청이지만 ${label}에 투명 픽셀(alpha=0)이 부족합니다(${shown}). ${suffix}`);
  }
}

async function makeImage(ask, env) {
  const bin = codexBin(env);
  const runEnv = withoutKeys(env);
  const { target, width, height, refs, transparent } = ask;
  const earlier = () => (existsSync(target) ? ` (${target}에 이미 있던 파일은 이전 것이라 그대로 두었습니다)` : '');

  const login = await codexLogin(bin, runEnv);
  if (login.method !== 'chatgpt') throw new ImageError(loginRefusal(bin, login));

  // codex keeps what it makes in its own home; where that cannot be written, a run would spend the subscription
  // on a picture that cannot be saved.
  const home = codexHome(runEnv);
  mustWrite(home, `codex는 만든 그림을 ${home}에 저장하는데,`, { create: false });
  const outDir = dirname(target);
  mustWrite(outDir, `그림을 둘 폴더가 ${outDir}인데,`, { create: true });

  const work = mkdtempSync(join(tmpdir(), 'sz-image-'));
  const cleanup = () => rmSync(work, { recursive: true, force: true });
  const made = join(work, MADE);
  const started = Date.now();
  const limit = timeLimit(env);
  const elapsed = () => Math.round((Date.now() - started) / 1000);

  const args = [
    ...CODEX_FORCED,
    'exec',
    ...CODEX_ALONE,
    '--ephemeral',
    '--json',
    '--skip-git-repo-check',
    '--enable',
    'image_generation',
    '-s',
    'workspace-write',
    '-C',
    work,
  ];
  try {
    refs.forEach((ref, i) => {
      const staged = join(work, `ref-${i + 1}-${ref.role}${extname(ref.path).toLowerCase()}`);
      try {
        copyFileSync(ref.path, staged);
      } catch (err) {
        throw new ImageError(`${REF_ROLES[ref.role].flag} ${ref.path}을 codex의 폴더로 옮기지 못했습니다(${err.code ?? err.message}). 그림은 만들지 않았습니다.`);
      }
      args.push('-i', staged);
    });
    args.push('-');

    const ran = await runCodex(bin, args, { cwd: work, input: brief(ask, home), env: runEnv, timeoutMs: limit, cleanup });
    const seconds = elapsed();
    const words = codexWords(ran.out);
    const said = words ? `\ncodex의 마지막 말:\n${words}` : '';
    const loginHint = CODEX_LOGIN_RE.test(ran.out) ? '\n그림은 ChatGPT 로그인에서만 만듭니다. `codex login`을 실행해 ChatGPT로 로그인하세요.' : '';
    const failSuffix = `그림은 만들지 않았습니다${earlier()}.${said}`;

    if (ran.timedOut) throw new ImageError(`codex가 ${Math.round(limit / 1000)}초 안에 끝나지 않아 중단했습니다. ${failSuffix}`);
    if (ran.code !== 0) {
      throw new ImageError(`codex가 그림 없이 끝났습니다(${ran.code === null ? (ran.signal ?? '종료 코드 없음') : `종료 코드 ${ran.code}`}, ${seconds}초). ${failSuffix}${loginHint}`);
    }
    if (!existsSync(made)) {
      throw new ImageError(`codex가 ${MADE}를 남기지 않았습니다(${seconds}초). 그림은 만들지 않았습니다${earlier()}. codex가 만들었다고 말한 것은 결과로 치지 않고, 디스크에 있는 파일만 결과로 칩니다.${said}`);
    }
    const rawMeta = pngMeta(made);
    if (!rawMeta) throw new ImageError(`codex가 남긴 ${MADE}가 PNG가 아닙니다(${seconds}초). ${failSuffix}`);

    const madeBuf = readFileSync(made);
    const dup = refs.find((ref) => madeBuf.equals(readFileSync(ref.path)));
    if (dup) {
      throw new ImageError(`codex가 남긴 ${MADE}가 ${REF_ROLES[dup.role].flag} 그림과 같은 파일입니다(${seconds}초). 새 그림이 아니라서 결과로 치지 않습니다. ${failSuffix}`);
    }

    if (transparent) assertTransparent(made, rawMeta, '생성된 그림', failSuffix);

    let finalPath;
    try {
      finalPath = coverCropResize(made, join(work, 'resized.png'), width, height);
    } catch (err) {
      if (err instanceof ImageError) throw new ImageError(`${err.message} ${failSuffix}`);
      throw err;
    }

    const finalMeta = pngMeta(finalPath);
    if (!finalMeta || finalMeta.width !== width || finalMeta.height !== height) {
      const actual = finalMeta ? `${finalMeta.width}x${finalMeta.height}` : 'PNG 아님';
      throw new ImageError(`리사이즈 후 그림은 ${actual}로, 요청한 ${width}x${height}가 아닙니다(${seconds}초). ${failSuffix}`);
    }
    if (transparent && finalPath !== made) assertTransparent(finalPath, finalMeta, '리사이즈 후 그림', failSuffix);

    const replaced = existsSync(target);
    const part = join(outDir, `.sz-image.${process.pid}-${randomBytes(4).toString('hex')}.part`);
    try {
      copyFileSync(finalPath, part);
      renameSync(part, target);
    } catch (err) {
      rmSync(part, { force: true });
      throw err;
    }
    return {
      path: target,
      size: `${width}x${height}`,
      rawSize: `${rawMeta.width}x${rawMeta.height}`,
      width,
      height,
      bytes: statSync(target).size,
      seconds: elapsed(),
      replaced,
    };
  } finally {
    cleanup();
  }
}

async function main(argv, env) {
  const [command, ...rest] = argv;
  if (command === undefined || command === 'help' || argv.includes('--help') || command === '-h') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (command !== 'make') throw new ImageError(`모르는 명령입니다: ${command}\n${USAGE}`);
  const ask = readAsk(rest);
  const made = await makeImage(ask, env);
  if (ask.json) process.stdout.write(`${JSON.stringify(made, null, 2)}\n`);
  else process.stdout.write(`${made.path}\n${made.size} PNG, ${Math.round(made.bytes / 1024)} KB, ${made.seconds}초 걸림${made.replaced ? ' (같은 경로에 있던 파일을 새 그림으로 바꿨습니다)' : ''}\n`);
  return 0;
}

// exitCode, not exit(): stdout to a pipe is written asynchronously on macOS and would be cut short.
main(process.argv.slice(2), process.env).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write(`sz-image: ${err instanceof ImageError ? err.message : (err?.stack ?? String(err))}\n`);
    process.exitCode = err instanceof ImageError ? (err.sandboxed ? 3 : 1) : 2;
  },
);

// ==============================
// 미디어 변환 서비스 (Cloudflare Containers용)
// ==============================
// 업로드된 이미지/영상/오디오를 검열 모델(clef-omni) 입력 규격으로 변환한다.
//  - 이미지: PNG/JPEG/WebP, 파트당 targetBytes(기본 3MiB) 이하, 16MP 이하, 파트 1개
//  - 영상:  MP4(H.264/AAC), 파트당 targetBytes(기본 14MiB) 이하, maxSeconds(기본 50초) 이하
//  - 오디오: MP3, 파트당 targetBytes(기본 7MiB) 이하, maxSeconds(기본 280초) 이하
// 의존성 0: node:http + node:child_process + node:fs + magick(ImageMagick) + ffmpeg/ffprobe
//
// POST /convert  multipart/form-data
//   file        : 변환할 파일 (최대 10GB)
//   mode        : 'censor-image' | 'censor-video' | 'censor-audio'
//   targetBytes : 숫자 문자열 (선택) - 파트당 최대 바이트
//   maxSeconds  : 숫자 문자열 (선택) - 영상/오디오 파트당 최대 길이(초)
// GET  /health  -> 200

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile, stat, readdir, open } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = Number(process.env.PORT) || 8080;
const HOST = '0.0.0.0';

const MODE_IMAGE = 'censor-image';
const MODE_VIDEO = 'censor-video';
const MODE_AUDIO = 'censor-audio';

// clef-omni 제약(이미지 4MiB/16MP, 영상 16MiB/60초, 오디오 8MiB/300초)보다 여유 있는 기본값
const DEFAULT_IMAGE_TARGET_BYTES = 3 * 1024 * 1024; // 3MiB
const DEFAULT_VIDEO_TARGET_BYTES = 14 * 1024 * 1024; // 14MiB
const DEFAULT_AUDIO_TARGET_BYTES = 7 * 1024 * 1024; // 7MiB
const DEFAULT_AUDIO_MAX_SECONDS = 280;
const DEFAULT_MAX_SECONDS = 50;
const MAX_IMAGE_PIXELS = 16_000_000; // 16MP
const MAX_SECONDS_LIMIT = 60; // 모델 하드 한도 (clef-omni 영상 60초)
const MAX_AUDIO_SECONDS_LIMIT = 300; // 모델 하드 한도 (clef-omni 오디오 300초)
const MAX_IMAGE_TARGET_LIMIT = 4 * 1024 * 1024; // 모델 하드 한도 (이미지 4MiB)
const MAX_VIDEO_TARGET_LIMIT = 16 * 1024 * 1024; // 모델 하드 한도 (영상 16MiB)
const MAX_AUDIO_TARGET_LIMIT = 8 * 1024 * 1024; // 모델 하드 한도 (오디오 8MiB)

// 요청 상한
const MAX_FILE_BYTES = 10737418240; // 파일 파트 최대 10GB
const MAX_REQUEST_BYTES = MAX_FILE_BYTES + 1024 * 1024; // multipart 오버헤드 여유 (10GB + 1MB)
const MAX_FIELD_BYTES = 1024; // mode/targetBytes/maxSeconds 같은 짧은 필드
const MAX_PARTS = 16; // file 1개 + 필드 몇 개 이상은 비정상
const MAX_HEADER_BYTES = 16 * 1024; // 파트 헤더 블록 상한

// 자식 프로세스 제한
const CONVERT_TIMEOUT_MS = 3_600_000; // 변환 1시간 (10GB급 대용량 변환 여유)
const PROBE_TIMEOUT_MS = 300_000; // probe 5분 (대용량 분석 여유)
const MAX_CAPTURE_BYTES = 1024 * 1024; // stderr/stdout 캡처 상한

// 모델이 받을 수 있는 결과물 포맷
const VIDEO_MIME = 'video/mp4';
const AUDIO_MIME = 'audio/mpeg';

// 도구 사용 가능 여부 (기동 시 점검)
const TOOLS = { ffmpeg: false, magick: false };
let toolsReady = false;
let toolsCheckPromise = null;

// ==============================
// 공통 유틸
// ==============================

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function abortErr() {
  return Object.assign(new Error('aborted'), { name: 'AbortError' });
}

// 클라이언트 연결이 끊기면 진행 중인 자식 프로세스를 중단한다
function abortSignalOf(req) {
  const controller = new AbortController();
  req.on('aborted', () => controller.abort());
  req.on('close', () => {
    if (!req.readableEnded) controller.abort();
  });
  return controller.signal;
}

/**
 * 자식 프로세스 실행 (인자 배열 전용, 셸 미사용, 타임아웃 후 SIGKILL)
 * @returns {Promise<{code:number|null, stdout:Buffer|string, stderr:string, timedOut:boolean, killed:boolean}>}
 */
function run(cmd, args, { timeoutMs = PROBE_TIMEOUT_MS, signal = null, cwd = undefined, encoding = null } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      reject(err);
      return;
    }
    const outChunks = [];
    let outBytes = 0;
    let errText = '';
    let settled = false;
    let timedOut = false;
    let killed = false;
    let timer = null;
    let onAbort = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (onAbort && signal) signal.removeEventListener('abort', onAbort);
      onAbort = null;
    };

    child.stdout.on('data', (chunk) => {
      if (outBytes >= MAX_CAPTURE_BYTES) return;
      outChunks.push(chunk);
      outBytes += chunk.length;
    });
    child.stderr.on('data', (chunk) => {
      if (errText.length >= MAX_CAPTURE_BYTES) return;
      errText += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal?.aborted) { reject(abortErr()); return; }
      resolve({
        code,
        stdout: encoding ? Buffer.concat(outChunks).toString(encoding) : Buffer.concat(outChunks),
        stderr: errText,
        timedOut,
        killed,
      });
    });

    if (signal) {
      if (signal.aborted) {
        child.kill('SIGKILL');
        killed = true;
        return;
      }
      onAbort = () => {
        killed = true;
        child.kill('SIGKILL');
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
  });
}

// bin -version 으로 실행 가능 여부만 확인
async function hasBinary(bin) {
  try {
    const r = await run(bin, ['-version'], { timeoutMs: 20_000 });
    return r.code === 0;
  } catch {
    return false;
  }
}

// magick 실행: 성공 시 결과, 실패(exit!=0) 시 null. 타임아웃은 500.
async function magick(args, { timeoutMs = CONVERT_TIMEOUT_MS, signal = null, encoding = null } = {}) {
  if (!TOOLS.magick) throw new HttpError(500, 'internal', '서버에 이미지 변환 도구가 없어 처리할 수 없습니다.');
  const r = await run('magick', args, { timeoutMs, signal, encoding });
  if (r.timedOut) throw new HttpError(500, 'internal', '이미지 변환 시간이 초과되었습니다.');
  if (signal?.aborted) throw abortErr();
  return r.code === 0 ? r : null;
}

// ffprobe(JSON). 분석 실패(영상 파일이 아님)는 null
async function ffprobeJson(path, { signal = null } = {}) {
  if (!TOOLS.ffmpeg) throw new HttpError(500, 'internal', '서버에 영상 변환 도구가 없어 처리할 수 없습니다.');
  const r = await run('ffprobe', [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    '-i', path,
  ], { timeoutMs: PROBE_TIMEOUT_MS, signal, encoding: 'utf8' });
  if (r.timedOut) throw new HttpError(500, 'internal', '영상 분석 시간이 초과되었습니다.');
  if (signal?.aborted) throw abortErr();
  if (r.code !== 0 || !r.stdout) return null;
  try {
    const info = JSON.parse(r.stdout);
    return (info && typeof info === 'object') ? info : null;
  } catch {
    throw new HttpError(500, 'internal', '영상 분석 결과를 해석하지 못했습니다.');
  }
}

// ffprobe duration(초): format.duration 우선, 없으면 스트림 duration 중 최댓값
function probeDurationSeconds(info) {
  const fd = Number(info?.format?.duration);
  if (Number.isFinite(fd) && fd > 0) return fd;
  const streams = Array.isArray(info?.streams) ? info.streams : [];
  let best = null;
  for (const s of streams) {
    const d = Number(s?.duration);
    if (Number.isFinite(d) && d > 0 && (best === null || d > best)) best = d;
  }
  return best;
}

// ffprobe format_name 이 mp4 계열(mov/mp4/m4a/3gp/3g2/mj2)인지
function isMp4Container(formatName) {
  return typeof formatName === 'string'
    && formatName.split(',').map((n) => n.trim())
      .some((n) => n === 'mov' || n === 'mp4' || n === 'm4a' || n === '3gp' || n === '3g2' || n === 'mj2');
}

// 스트림 분류. attached_pic(커버아트)은 영상 스트림에서 제외
function classifyStreams(info) {
  const streams = Array.isArray(info?.streams) ? info.streams : [];
  const video = streams.filter((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const audio = streams.filter((s) => s.codec_type === 'audio');
  return { video, audio };
}

// 숫자 문자열 필드 파싱: "3145728" 같은 양의 정수만 허용, 아니면 null
function toInt(value) {
  if (typeof value !== 'string' || !/^\s*\d{1,12}\s*$/.test(value)) return null;
  const n = Number(value.trim());
  return Number.isSafeInteger(n) ? n : null;
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

// 파일을 읽어 응답 파트 1개 생성
async function makePart(path, mimeType, duration) {
  const data = await readFile(path);
  return {
    base64: data.toString('base64'),
    mimeType,
    duration,
    bytes: data.length,
  };
}

// ==============================
// multipart/form-data 파서 (직접 구현, 스트리밍)
// ==============================
//  - boundary 는 Content-Type 헤더에서 추출. 없으면 400.
//  - 본문을 청크 단위로 스캔해 파트 경계를 찾고, 파일 본문은 그대로 디스크로 스트리밍.
//    메모리에는 boundary 길이 + 한 청크 정도의 슬라이딩 윈도만 유지한다(전체 적재 금지).
//  - 파일명은 신뢰하지 않는다. 디스크에는 고정 이름(input.bin)으로만 저장한다.

const HEADER_END = Buffer.from('\r\n\r\n');

// "type; k=v; k2="v2"" 형식 파싱
function parseHeaderValue(header) {
  const h = String(header ?? '');
  const semi = h.indexOf(';');
  const type = (semi === -1 ? h : h.slice(0, semi)).trim().toLowerCase();
  const params = {};
  const rest = semi === -1 ? '' : h.slice(semi + 1);
  const re = /;\s*([^=; \t]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/g;
  const s = ';' + rest;
  let m;
  while ((m = re.exec(s)) !== null) {
    const key = m[1].toLowerCase();
    params[key] = m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : (m[3] ?? '').trim();
  }
  return { type, params };
}

// 파트 헤더 블록(Buffer)에서 name / filename / content-type 추출
function parsePartHeaders(block) {
  const text = block.toString('utf8');
  let name = null;
  let filename = null;
  let contentType = null;
  for (const line of text.split('\r\n')) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (key === 'content-disposition') {
      const { params } = parseHeaderValue('x;' + value);
      name = params.name ?? null;
      if (params.filename !== undefined) filename = params.filename;
    } else if (key === 'content-type') {
      contentType = value.split(';')[0].trim().toLowerCase() || null;
    }
  }
  return { name, filename, contentType };
}

/**
 * multipart 본문을 스트리밍으로 파싱한다.
 * @returns {Promise<{fields: Map<string,string>, file: {path:string, size:number, mime:string|null}|null}>}
 */
async function parseMultipart(req, dir, signal) {
  const { type, params } = parseHeaderValue(req.headers['content-type']);
  if (type !== 'multipart/form-data') {
    throw new HttpError(400, 'unsupported', '요청은 multipart/form-data 형식이어야 합니다.');
  }
  const boundary = params.boundary;
  if (!boundary || boundary.length > 200 || /[\r\n]/.test(boundary)) {
    throw new HttpError(400, 'unsupported', 'multipart boundary 가 올바르지 않습니다.');
  }

  const dashBoundary = Buffer.from('--' + boundary);
  const bodyDelimiter = Buffer.from('\r\n--' + boundary);
  const fields = new Map();
  let file = null;

  let state = 'preamble'; // preamble | afterDash | headers | body | done
  let buf = Buffer.alloc(0);
  let part = null; // { name, isFile, contentType, path }
  let bodyHandle = null;
  let bodyBytes = 0;
  let partCount = 0;
  let fieldChunks = [];
  let sawClose = false;

  const closeBody = async () => {
    if (bodyHandle) {
      const h = bodyHandle;
      bodyHandle = null;
      await new Promise((resolve) => h.end(resolve));
    }
  };

  const flushBody = async (chunk) => {
    if (chunk.length === 0) return;
    bodyBytes += chunk.length;
    if (part.isFile) {
      if (bodyBytes > MAX_FILE_BYTES) {
        throw new HttpError(413, 'too_large', '파일이 너무 큽니다. 최대 10GB 까지 업로드할 수 있습니다.');
      }
      if (!bodyHandle) {
        const path = join(dir, 'input.bin');
        const h = createWriteStream(path, { flags: 'w', mode: 0o600 });
        h.on('error', () => {});
        bodyHandle = h;
        part.path = path;
      }
      if (!bodyHandle.write(chunk)) {
        await new Promise((resolve) => bodyHandle.once('drain', resolve));
      }
    } else {
      if (bodyBytes > MAX_FIELD_BYTES) {
        throw new HttpError(400, 'unsupported', '요청 필드가 너무 깁니다.');
      }
      fieldChunks.push(chunk);
    }
  };

  const finishPart = async () => {
    if (!part) return;
    const p = part;
    part = null;
    await closeBody();
    if (p.isFile) {
      if (file) throw new HttpError(400, 'unsupported', '파일(file) 은 하나만 보낼 수 있습니다.');
      // filename="" (선택 안 함) 으로 열린 빈 파일 핸들은 파일 없음으로 취급한다
      if (p.path !== null) file = { path: p.path, size: bodyBytes, mime: p.contentType };
    } else {
      fields.set(p.name, Buffer.concat(fieldChunks).toString('utf8'));
    }
    fieldChunks = [];
    bodyBytes = 0;
  };

  // flush 도중 buf 가 바뀌므로 루프로 재평가한다
  const process = async () => {
    for (;;) {
      if (state === 'done') return;
      if (state === 'preamble') {
        const i = buf.indexOf(dashBoundary, 0);
        if (i === -1) {
          // 경계가 청크 사이에 걸칠 수 있으므로 뒤쪽 (길이-1) 바이트만 남긴다
          if (buf.length > dashBoundary.length - 1) {
            buf = Buffer.from(buf.subarray(buf.length - (dashBoundary.length - 1)));
          }
          return;
        }
        buf = buf.subarray(i + dashBoundary.length);
        state = 'afterDash';
      } else if (state === 'afterDash') {
         if (buf.length < 2) return; // 다음 바이트가 "-" 인지 확인해야 종료 여부를 알 수 있다
        if (buf[0] === 0x2d && buf[1] === 0x2d) {
          state = 'done';
          sawClose = true;
          return;
        }
        state = 'headers';
      } else if (state === 'headers') {
        const i = buf.indexOf(HEADER_END, 0);
        if (i === -1) {
          if (buf.length > MAX_HEADER_BYTES) {
            throw new HttpError(400, 'unsupported', '파트 헤더가 너무 깁니다.');
          }
          return;
        }
        partCount += 1;
        if (partCount > MAX_PARTS) {
          throw new HttpError(400, 'unsupported', '요청에 파트가 너무 많습니다.');
        }
        const header = parsePartHeaders(buf.subarray(0, i));
        if (!header.name) {
          throw new HttpError(400, 'unsupported', '파트 이름(name) 이 없습니다.');
        }
        part = {
          name: header.name,
          isFile: header.filename !== null || header.name === 'file',
          contentType: header.contentType,
          path: null,
        };
        buf = buf.subarray(i + HEADER_END.length);
        state = 'body';
        bodyBytes = 0;
        fieldChunks = [];
      } else if (state === 'body') {
        const i = buf.indexOf(bodyDelimiter, 0);
        if (i === -1) {
          // 경계가 청크 사이에 걸릴 수 있으므로 뒤쪽 (길이-1) 바이트는 남기고 본문으로 flush
          const safe = buf.length - (bodyDelimiter.length - 1);
          if (safe > 0) {
            const head = Buffer.from(buf.subarray(0, safe));
            buf = Buffer.from(buf.subarray(safe));
            await flushBody(head);
          }
          return;
        }
        const data = Buffer.from(buf.subarray(0, i));
        const rest = Buffer.from(buf.subarray(i + bodyDelimiter.length));
        buf = Buffer.alloc(0);
        await flushBody(data);
        await finishPart();
        buf = rest;
        state = 'afterDash';
      } else {
        return;
      }
    }
  };

  for await (const chunk of req) {
    if (signal.aborted) throw abortErr();
    if (buf.length === 0) {
      buf = Buffer.from(chunk); // 청크 버퍼는 재사용될 수 있으므로 복사
    } else if (chunk.length > 0) {
      buf = Buffer.concat([buf, chunk]); // concat 은 새 메모리를 할당하므로 청크 버퍼와 분리된다
    }
    await process();
  }

  if (!sawClose || state !== 'done') {
    await closeBody();
    throw new HttpError(400, 'unsupported', 'multipart 본문이 완전하지 않습니다.');
  }
  return { fields, file };
}

// ==============================
// 이미지 변환 (censor-image)
// ==============================

// ImageMagick 포맷명 -> 모델이 직접 받을 수 있는 MIME
const PASSTHROUGH_MIME = { PNG: 'image/png', JPG: 'image/jpeg', JPEG: 'image/jpeg', WEBP: 'image/webp' };
// JPEG 품질 래더
const JPEG_QUALITY_LADDER = [85, 70, 55, 40, 25];
const MAX_IMAGE_EDGE = 8192; // 16MP 이하에서도 한 변이 지나치게 긴 캔버스 방지

// JPEG XL 시그니처. Debian 의 ImageMagick 은 JXL coder 를 빌드하지 않으므로(실측) JXL 은
// ffmpeg(libjxl decoder) 로 첫 프레임을 PNG 로 풀어낸 뒤 일반 이미지 경로로 처리한다.
const JXL_SIGNS = [
  Buffer.from([0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a]), // ISO BMFF 컨테이너
  Buffer.from([0xff, 0x0a]), // naked codestream
];

function looksLikeJxl(head) {
  return JXL_SIGNS.some((sig) => head.length >= sig.length && head.subarray(0, sig.length).equals(sig));
}

// 파일 앞 n 바이트만 읽는다 (전체를 메모리에 올리지 않는다)
async function readHead(path, n) {
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

// JXL -> PNG(첫 프레임). 성공 시 true
async function decodeJxlWithFfmpeg(srcPath, outPath, signal) {
  if (!TOOLS.ffmpeg) return false;
  let r;
  try {
    r = await run('ffmpeg', [
      '-nostdin', '-v', 'error', '-y',
      '-i', srcPath,
      '-frames:v', '1',
      '-pix_fmt', 'rgb24',
      outPath,
    ], { timeoutMs: CONVERT_TIMEOUT_MS, signal, encoding: 'utf8' });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    return false;
  }
  if (r.timedOut) throw new HttpError(500, 'internal', '이미지 변환 시간이 초과되었습니다.');
  return r.code === 0;
}

// 첫 프레임 실측: { format, width, height } | null (디코드 실패)
async function identifyFirstFrame(path, signal) {
  const r = await magick([
    'identify',
    '-quiet',
    '-format', '%m %w %h',
    `${path}[0]`,
  ], { timeoutMs: PROBE_TIMEOUT_MS, signal, encoding: 'utf8' });
  if (!r) return null;
  const line = String(r.stdout ?? '').trim().split(/\r?\n/)[0] ?? '';
  const m = line.match(/^(\S+)\s+(\d+)\s+(\d+)$/);
  if (!m) return null;
  return { format: m[1].toUpperCase(), width: Number(m[2]), height: Number(m[3]) };
}

// maxPixels 이하로 내리기 위한 치수 (종횡비 유지, 한 변 MAX_IMAGE_EDGE 이하, 짝수)
function fitWithinPixels(width, height, maxPixels) {
  let w = Math.max(1, width);
  let h = Math.max(1, height);
  const capEdge = () => {
    const edge = Math.max(w, h);
    if (edge > MAX_IMAGE_EDGE) {
      const s = MAX_IMAGE_EDGE / edge;
      w = Math.max(1, Math.floor(w * s));
      h = Math.max(1, Math.floor(h * s));
    }
  };
  capEdge();
  if (w * h > maxPixels) {
    const s = Math.sqrt(maxPixels / (w * h));
    w = Math.max(1, Math.floor(w * s));
    h = Math.max(1, Math.floor(h * s));
    capEdge();
  }
  if (w % 2 === 1) w -= 1;
  if (h % 2 === 1) h -= 1;
  return { width: Math.max(2, w), height: Math.max(2, h) };
}

// 첫 프레임 디코드 -> (필요 시) 축소 -> outPath 로 저장. 성공 시 true
async function renderImage(srcPath, outPath, { resize, quality, signal }) {
  const args = [`${srcPath}[0]`, '-auto-orient'];
  if (resize) args.push('-resize', `${resize.width}x${resize.height}!`);
  args.push('-strip');
  if (quality !== null) args.push('-quality', String(quality));
  args.push('-define', 'png:compression-level=9');
  args.push(`${outPath}`);
  return (await magick(args, { timeoutMs: CONVERT_TIMEOUT_MS, signal })) !== null;
}

/**
 * censor-image 메인. 파트 정확히 1개.
 * @returns {Promise<{kind:'image', mimeType, duration:null, width, height, parts: object[]}>}
 */
async function convertImage(inputPath, inputSize, targetBytes, signal, workDir) {
  // 1) 실제 포맷/치수 확인 (클라이언트가 보낸 MIME 은 신뢰하지 않는다)
  let srcPath = inputPath;
  let info = await identifyFirstFrame(srcPath, signal);
  if (!info) {
    // ImageMagick 이 못 읽는 포맷 중 JXL 은 ffmpeg 로 우회 디코드한다
    let head = Buffer.alloc(0);
    try { head = await readHead(inputPath, 12); } catch { head = Buffer.alloc(0); }
    if (looksLikeJxl(head)) {
      const decoded = join(workDir, 'jxl.png');
      if (await decodeJxlWithFfmpeg(inputPath, decoded, signal)) {
        srcPath = decoded;
        info = await identifyFirstFrame(srcPath, signal);
      }
    }
  }
  if (!info) {
    throw new HttpError(400, 'decode_failed', '이미지를 해석할 수 없습니다. 올바른 이미지 파일인지 확인해 주세요.');
  }
  const directMime = PASSTHROUGH_MIME[info.format] ?? null;
  if (directMime && inputSize <= targetBytes && info.width * info.height <= MAX_IMAGE_PIXELS) {
    // 원본 그대로 반환 (변환 없음)
    const part = await makePart(join(workDir, 'input.bin'), directMime, null);
    return { kind: 'image', mimeType: directMime, duration: null, width: info.width, height: info.height, parts: [part] };
  }

  // 2) 변환: 16MP 초과면 축소 -> PNG 우선 -> 용량 초과 시 JPEG 품질 래더 -> 해상도 축소 반복
  const fitted = fitWithinPixels(info.width, info.height, MAX_IMAGE_PIXELS);
  const needsResize = fitted.width !== info.width || fitted.height !== info.height;
  const ladder = [];
  ladder.push({ resize: needsResize ? fitted : null, quality: null, ext: 'png' });
  for (const q of JPEG_QUALITY_LADDER) ladder.push({ resize: needsResize ? fitted : null, quality: q, ext: 'jpg' });
  let cur = fitted;
  for (let i = 0; i < 6; i += 1) {
    cur = fitWithinPixels(Math.max(2, Math.floor(cur.width / 2)), Math.max(2, Math.floor(cur.height / 2)), MAX_IMAGE_PIXELS);
    ladder.push({ resize: cur, quality: JPEG_QUALITY_LADDER[JPEG_QUALITY_LADDER.length - 1], ext: 'jpg' });
  }

  for (let i = 0; i < ladder.length; i += 1) {
    const step = ladder[i];
    const outPath = join(workDir, `out-${i}.${step.ext}`);
    const ok = await renderImage(srcPath, outPath, { resize: step.resize, quality: step.quality, signal });
    if (!ok) {
      throw new HttpError(400, 'decode_failed', '이미지를 해석할 수 없습니다. 올바른 이미지 파일인지 확인해 주세요.');
    }
    const { size } = await stat(outPath);
    if (size > targetBytes) continue;
    const out = await identifyFirstFrame(outPath, signal);
    if (!out) {
      throw new HttpError(500, 'internal', '변환된 이미지를 검증하지 못했습니다.');
    }
    const mimeType = step.ext === 'png' ? 'image/png' : 'image/jpeg';
    const part = await makePart(outPath, mimeType, null);
    return { kind: 'image', mimeType, duration: null, width: out.width, height: out.height, parts: [part] };
  }
  throw new HttpError(400, 'decode_failed', '이미지를 목표 용량 이하로 줄일 수 없습니다.');
}

// ==============================
// 영상 변환 (censor-video)
// ==============================

/**
 * censor-video 메인. 파트 N개.
 * @returns {Promise<{kind:'video', mimeType, duration, width, height, parts: object[]}>}
 */
async function convertVideo(inputPath, inputSize, targetBytes, maxSeconds, signal, workDir) {
  // 1) ffprobe 로 duration / 컨테이너 / 코덱 / 오디오 존재 / 영상 스트림 존재 확인
  const info = await ffprobeJson(inputPath, { signal });
  if (!info) {
    throw new HttpError(400, 'decode_failed', '영상을 해석할 수 없습니다. 올바른 영상 파일인지 확인해 주세요.');
  }
  const { video, audio } = classifyStreams(info);
  if (video.length === 0) {
    if (audio.length > 0) {
      throw new HttpError(400, 'audio_unsupported', '영상이 없고 오디오만 있는 파일은 검열할 수 없습니다.');
    }
    throw new HttpError(400, 'decode_failed', '영상 스트림을 찾을 수 없습니다. 올바른 영상 파일인지 확인해 주세요.');
  }
  const duration = probeDurationSeconds(info);
  const v = video[0];
  const a = audio[0] ?? null;

  // 2) mp4 + h264 + (오디오 없음 또는 aac) + 용량/길이 이내면 원본 그대로 파트 1개
  const passthrough = isMp4Container(info.format?.format_name)
    && v.codec_name === 'h264'
    && (a === null || a.codec_name === 'aac')
    && inputSize <= targetBytes
    && duration !== null
    && duration <= maxSeconds;
  if (passthrough) {
    const part = await makePart(join(workDir, 'input.bin'), VIDEO_MIME, round3(duration));
    return {
      kind: 'video',
      mimeType: VIDEO_MIME,
      duration: round3(duration),
      width: Number(v.width) || 0,
      height: Number(v.height) || 0,
      parts: [part],
    };
  }

  // 3) 재인코딩 + 세그먼트
  //    해상도 캡 1280, 비트레이트 캡으로 파트당 targetBytes(기본 14MiB) 를 보장
  //    50초 x (2000k + 96k) / 8 ~= 13.1MB
  //    libx264 는 홀수 폭을 거부하므로 폭을 짝수로 내린다: min(1280, trunc(iw/2)*2)
  //    GOP 를 30프레임으로 고정(-g 30 -keyint_min 30 -sc_threshold 0)하고 세그먼트 시간을 여유 있게 잡아
  //    세그먼트 경계가 키프레임에 맞춰지더라도 모든 파트가 maxSeconds 를 넘지 않게 한다
  if (!TOOLS.ffmpeg) throw new HttpError(500, 'internal', '서버에 영상 변환 도구가 없어 처리할 수 없습니다.');
  // GOP 고정(30프레임: 30fps 기준 1초, 15fps 기준 2초) 오차와 mp4 마지막 프레임 표시 길이(+0.02~+0.07s)를 감안해
  // maxSeconds 보다 2초 짧게 분할한다(짧은 maxSeconds 에서도 최소 1초 보장).
  const segTime = Math.max(1, maxSeconds - 2);
  const outPattern = join(workDir, 'out%03d.mp4');
  const r = await run('ffmpeg', [
    '-nostdin', '-v', 'error', '-y',
    '-i', inputPath,
    '-map', '0:v:0',
    '-map', '0:a:0?',
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '28',
    '-b:v', '1800k',
    '-maxrate', '2000k',
    '-bufsize', '4000k',
    '-g', '30',
    '-keyint_min', '30',
    '-sc_threshold', '0',
    '-pix_fmt', 'yuv420p',
    '-vf', "scale='min(1280\\,trunc(iw/2)*2)':-2",
    '-c:a', 'aac',
    '-b:a', '96k',
    '-ac', '2',
    '-f', 'segment',
    '-segment_format', 'mp4',
    '-segment_format_options', 'movflags=+faststart',
    '-segment_time', String(segTime),
    '-reset_timestamps', '1',
    outPattern,
  ], { timeoutMs: CONVERT_TIMEOUT_MS, signal, cwd: workDir });
  if (r.timedOut) throw new HttpError(500, 'internal', '영상 변환 시간이 초과되었습니다.');
  if (signal?.aborted) throw abortErr();
  if (r.code !== 0) {
    throw new HttpError(400, 'decode_failed', '영상을 변환할 수 없습니다. 올바른 영상 파일인지 확인해 주세요.');
  }

  // 4) 각 파트를 ffprobe 로 실측: duration <= maxSeconds, bytes <= targetBytes
  const names = (await readdir(workDir)).filter((n) => /^out\d{3}\.mp4$/.test(n)).sort();
  if (names.length === 0) {
    throw new HttpError(400, 'decode_failed', '영상에서 변환 가능한 구간을 찾지 못했습니다.');
  }
  const segDurLimit = maxSeconds;
  const parts = [];
  let total = 0;
  let outW = 0;
  let outH = 0;
  for (const name of names) {
    const p = join(workDir, name);
    const seg = await ffprobeJson(p, { signal });
    const segDur = seg ? probeDurationSeconds(seg) : null;
    const { size } = await stat(p);
    // mp4 컨테이너의 format.duration 은 마지막 오디오/비디오 프레임 표시 길이만큼 세그먼트 시간보다 길어질 수 있다(실측 +0.023s).
    // 프레임 몇 개 분은 허용하되, 모델 하드 한도(60초)는 절대 넘지 않게 한다.
    if (!seg || segDur === null || segDur > segDurLimit || size > targetBytes) {
      throw new HttpError(500, 'internal', '변환된 영상 파트가 모델 입력 제한(길이/용량)을 초과해 처리할 수 없습니다.');
    }
    if (outW === 0) {
      const sv = classifyStreams(seg).video[0];
      outW = Number(sv?.width) || 0;
      outH = Number(sv?.height) || 0;
    }
    total += segDur;
    parts.push(await makePart(p, VIDEO_MIME, round3(segDur)));
  }
  return { kind: 'video', mimeType: VIDEO_MIME, duration: round3(total), width: outW, height: outH, parts };
}

// ==============================
// 오디오 변환 (censor-audio)
// ==============================

/**
 * censor-audio 메인. 파트 N개.
 * @returns {Promise<{kind:'audio', mimeType, duration, width:null, height:null, parts: object[]}>}
 */
async function convertAudio(inputPath, inputSize, targetBytes, maxSeconds, signal, workDir) {
  // 1) ffprobe 로 오디오 스트림 존재 / 코덱 / 컨테이너 확인 (클라이언트가 보낸 MIME 은 신뢰하지 않는다)
  const info = await ffprobeJson(inputPath, { signal });
  if (!info) {
    throw new HttpError(400, 'decode_failed', '오디오를 해석할 수 없습니다. 올바른 오디오 파일인지 확인해 주세요.');
  }
  const { audio } = classifyStreams(info);
  if (audio.length === 0) {
    throw new HttpError(400, 'decode_failed', '오디오 스트림을 찾을 수 없습니다. 올바른 오디오 파일인지 확인해 주세요.');
  }
  const duration = probeDurationSeconds(info);

  // 2) mp3 + 용량/길이 이내면 원본 그대로 파트 1개 (커버아트 등 attached_pic 은 영상 스트림에서 제외된다)
  const passthrough = audio.length === 1
    && audio[0].codec_name === 'mp3'
    && info.format?.format_name === 'mp3'
    && inputSize <= targetBytes
    && duration !== null
    && duration <= maxSeconds;
  if (passthrough) {
    const part = await makePart(join(workDir, 'input.bin'), AUDIO_MIME, round3(duration));
    return { kind: 'audio', mimeType: AUDIO_MIME, duration: round3(duration), width: null, height: null, parts: [part] };
  }

  // 3) MP3 변환 + 세그먼트
  //    128kbps 면 280초 ~= 4.5MB 로 targetBytes(기본 7MiB) 이내. 세그먼트는 오디오 프레임 경계라 오차가 작다
  //    MP3 프레임 경계(약 26ms) 오차를 감안해 maxSeconds 보다 2초 짧게 분할한다(짧은 maxSeconds 에서도 최소 1초 보장).
  if (!TOOLS.ffmpeg) throw new HttpError(500, 'internal', '서버에 오디오 변환 도구가 없어 처리할 수 없습니다.');
  const segTime = Math.max(1, maxSeconds - 2);
  const outPattern = join(workDir, 'out%03d.mp3');
  const r = await run('ffmpeg', [
    '-nostdin', '-v', 'error', '-y',
    '-i', inputPath,
    '-map', '0:a:0',
    '-c:a', 'libmp3lame',
    '-b:a', '128k',
    '-ac', '2',
    '-ar', '44100',
    '-f', 'segment',
    '-segment_time', String(segTime),
    '-reset_timestamps', '1',
    outPattern,
  ], { timeoutMs: CONVERT_TIMEOUT_MS, signal, cwd: workDir });
  if (r.timedOut) throw new HttpError(500, 'internal', '오디오 변환 시간이 초과되었습니다.');
  if (signal?.aborted) throw abortErr();
  if (r.code !== 0) {
    throw new HttpError(400, 'decode_failed', '오디오를 변환할 수 없습니다. 올바른 오디오 파일인지 확인해 주세요.');
  }

  // 4) 각 파트를 ffprobe 로 실측: duration <= maxSeconds, bytes <= targetBytes
  const names = (await readdir(workDir)).filter((n) => /^out\d{3}\.mp3$/.test(n)).sort();
  if (names.length === 0) {
    throw new HttpError(400, 'decode_failed', '오디오에서 변환 가능한 구간을 찾지 못했습니다.');
  }
  const parts = [];
  let total = 0;
  for (const name of names) {
    const p = join(workDir, name);
    const seg = await ffprobeJson(p, { signal });
    const segDur = seg ? probeDurationSeconds(seg) : null;
    const { size } = await stat(p);
    if (!seg || segDur === null || segDur > maxSeconds || size > targetBytes) {
      throw new HttpError(500, 'internal', '변환된 오디오 파트가 모델 입력 제한(길이/용량)을 초과해 처리할 수 없습니다.');
    }
    total += segDur;
    parts.push(await makePart(p, AUDIO_MIME, round3(segDur)));
  }
  return { kind: 'audio', mimeType: AUDIO_MIME, duration: round3(total), width: null, height: null, parts };
}

// ==============================
// HTTP 라우팅
// ==============================

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function handleConvert(req, res) {
  // 선검사: Content-Length 가 명시적으로 상한을 넘으면 본문을 읽기 전에 거부
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) {
    throw new HttpError(413, 'too_large', '요청이 너무 큽니다. 파일은 최대 10GB 까지 업로드할 수 있습니다.');
  }
  if (Number.isFinite(declared) && declared <= 0) {
    throw new HttpError(400, 'unsupported', '요청 본문이 없습니다.');
  }

  const signal = abortSignalOf(req);
  let dir = null;
  try {
    // 요청별 독립 작업 디렉터리 (동시 요청이 서로 간섭하지 않는다)
    dir = await mkdtemp(join(tmpdir(), 'convert-'));
    const { fields, file } = await parseMultipart(req, dir, signal);

    const mode = fields.get('mode') ?? null;
    if (!mode) {
      throw new HttpError(400, 'unsupported', 'mode 필드가 없습니다. censor-image, censor-video 또는 censor-audio 를 지정해 주세요.');
    }
    if (mode !== MODE_IMAGE && mode !== MODE_VIDEO && mode !== MODE_AUDIO) {
      throw new HttpError(400, 'unsupported', 'mode 값이 올바르지 않습니다. censor-image, censor-video 또는 censor-audio 만 가능합니다.');
    }
    if (!file) {
      throw new HttpError(400, 'unsupported', '변환할 파일(file) 필드가 없습니다.');
    }

    // 선택 필드: 숫자 문자열. 모델 하드 한도를 넘는 값은 한도로 잘라낸다
    const isAudio = mode === MODE_AUDIO;
    let targetBytes = mode === MODE_IMAGE
      ? DEFAULT_IMAGE_TARGET_BYTES
      : isAudio ? DEFAULT_AUDIO_TARGET_BYTES : DEFAULT_VIDEO_TARGET_BYTES;
    if (fields.has('targetBytes')) {
      const n = toInt(fields.get('targetBytes'));
      if (n === null || n < 1) throw new HttpError(400, 'unsupported', 'targetBytes 값이 올바르지 않습니다.');
      targetBytes = Math.min(n, mode === MODE_IMAGE
        ? MAX_IMAGE_TARGET_LIMIT
        : isAudio ? MAX_AUDIO_TARGET_LIMIT : MAX_VIDEO_TARGET_LIMIT);
    }
    let maxSeconds = isAudio ? DEFAULT_AUDIO_MAX_SECONDS : DEFAULT_MAX_SECONDS;
    if (fields.has('maxSeconds')) {
      const n = toInt(fields.get('maxSeconds'));
      if (n === null || n < 1) throw new HttpError(400, 'unsupported', 'maxSeconds 값이 올바르지 않습니다.');
      maxSeconds = Math.min(n, isAudio ? MAX_AUDIO_SECONDS_LIMIT : MAX_SECONDS_LIMIT);
    }

    const result = mode === MODE_IMAGE
      ? await convertImage(file.path, file.size, targetBytes, signal, dir)
      : mode === MODE_AUDIO
        ? await convertAudio(file.path, file.size, targetBytes, maxSeconds, signal, dir)
        : await convertVideo(file.path, file.size, targetBytes, maxSeconds, signal, dir);
    sendJson(res, 200, { success: true, ...result });
  } finally {
    if (dir) {
      // 요청 처리 완료/실패와 무관하게 작업 디렉터리 정리
      rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

// ==============================
// 서버 기동
// ==============================

// 기동 시 ffmpeg/ffprobe/magick 존재 확인. 없으면 경고만 출력하고 기동한다
// (health 는 정상 응답, convert 는 500 internal)
async function checkTools() {
  try {
    const [ffmpegOk, ffprobeOk, magickOk] = await Promise.all([
      hasBinary('ffmpeg'),
      hasBinary('ffprobe'),
      hasBinary('magick'),
    ]);
    TOOLS.ffmpeg = ffmpegOk && ffprobeOk;
    TOOLS.magick = magickOk;
    if (!TOOLS.ffmpeg) {
      console.error('[경고] ffmpeg/ffprobe 를 찾을 수 없습니다. 영상 변환 요청은 500 으로 실패합니다.');
    }
    if (!TOOLS.magick) {
      console.error('[경고] magick(ImageMagick) 을 찾을 수 없습니다. 이미지 변환 요청은 500 으로 실패합니다.');
    }
  } finally {
    toolsReady = true;
  }
}

const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;

  if (path === '/health') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { success: false, error: 'GET 요청만 허용됩니다.', code: 'unsupported' });
      return;
    }
    if (!toolsReady) {
      sendJson(res, 503, { success: false, error: '서버가 준비 중입니다. 잠시 후 다시 시도해주세요.', code: 'not_ready' });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': 2 });
    res.end('ok');
    return;
  }

  if (path === '/convert') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { success: false, error: 'POST 요청만 허용됩니다.', code: 'unsupported' });
      return;
    }
    handleConvert(req, res).catch((err) => {
      if (err?.name === 'AbortError') {
        // 클라이언트가 중단함. 응답 불가
        res.destroy();
        return;
      }
      if (err instanceof HttpError) {
        if (!res.headersSent) sendJson(res, err.status, { success: false, error: err.message, code: err.code });
        else res.destroy();
        return;
      }
      console.error('[오류] 변환 처리 중 예외:', err);
      if (!res.headersSent) sendJson(res, 500, { success: false, error: '서버 내부 오류가 발생했습니다.', code: 'internal' });
      else res.destroy();
    });
    return;
  }

  sendJson(res, 404, { success: false, error: '요청한 경로가 없습니다.', code: 'unsupported' });
});

server.listen(PORT, HOST, () => {
  console.log(`[기동] 변환 서버가 ${HOST}:${PORT} 에서 대기 중입니다.`);
  toolsCheckPromise = checkTools().catch((err) => console.error('[경고] 도구 점검 중 오류:', err?.message ?? err));
});
server.on('error', (err) => {
  console.error('[오류] 서버 기동 실패:', err);
  process.exit(1);
});

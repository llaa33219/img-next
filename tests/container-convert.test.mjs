// 미디어 변환 서버(container/server.mjs) E2E 테스트
// 서버를 자식 프로세스로 띄워 실제 HTTP + 실제 magick/ffmpeg/ffprobe 로 검증한다. 네트워크 불필요.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, '..', 'container', 'server.mjs');
const PORT = 18080 + (process.pid % 1000);
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0, failed = 0;
const check = (name, cond, extra = '') => {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + ' ' + extra); }
};

// ---- 도구/헬퍼 ----
function sh(cmd, args) {
  return execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}
const magick = (args) => sh('magick', args);
const ffmpeg = (args) => sh('ffmpeg', ['-v', 'error', '-y', ...args]);
function probe(path) {
  return JSON.parse(sh('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path]).toString('utf8'));
}

async function postConvert(fields, filePath, fileMime = 'application/octet-stream') {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  form.append('file', new Blob([await readFile(filePath)], { type: fileMime }), 'upload.bin');
  const res = await fetch(BASE + '/convert', { method: 'POST', body: form });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, text };
}

function waitHealth(timeoutMs = 20000) {
  const start = Date.now();
  const statuses = [];
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const r = await fetch(BASE + '/health');
        statuses.push(r.status);
        await r.text();
        if (r.ok) { resolve(statuses); return; }
      } catch { /* not yet */ }
      if (Date.now() - start > timeoutMs) { reject(new Error('server did not become healthy')); return; }
      setTimeout(tick, 150);
    };
    tick();
  });
}

// ---- 서버 기동 ----
const work = await mkdtemp(join(tmpdir(), 'convert-test-'));
const server = spawn(process.execPath, [SERVER], {
  env: { ...process.env, PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d.toString(); });
server.stderr.on('data', (d) => { serverLog += d.toString(); });

let exitCode = 1;
try {
  const healthStatuses = await waitHealth();

  // ---- 테스트 미디어 생성 (mkdtemp 안) ----
  const png1 = join(work, 'one.png');
  magick(['-size', '1x1', 'xc:red', png1]);
  const heic = join(work, 'photo.heic');
  magick(['-size', '320x240', 'gradient:red-blue', heic]);
  const avif = join(work, 'photo.avif');
  magick(['-size', '320x240', 'gradient:green-yellow', avif]);
  const gif = join(work, 'anim.gif');
  magick(['-size', '64x64', 'xc:red', '-size', '64x64', 'xc:blue', '-loop', '0', '-delay', '20', gif]);
  const video90 = join(work, 'long.mp4');
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc=duration=90:size=1280x720:rate=15',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=90',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', video90]);
  const avi = join(work, 'clip.avi');
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc=duration=4:size=320x240:rate=15', '-c:v', 'mpeg4', '-vtag', 'XVID', avi]);
  const mp3 = join(work, 'audio.mp3');
  ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'libmp3lame', mp3]);
  const junk = join(work, 'junk.png');
  await writeFile(junk, Buffer.from('this is definitely not a png file, just garbage bytes '.repeat(20)));

  // [1] /health (기동 직후 200 또는 503 -> 준비 완료 후 200 + toolsReady 게이트 소스 확인)
  console.log('\n[1] /health 준비 게이트 & 200');
  {
    check('기동 직후 /health 는 200 또는 503 만 반환하고 결국 200',
      healthStatuses.length > 0
        && healthStatuses.every((s) => s === 200 || s === 503)
        && healthStatuses[healthStatuses.length - 1] === 200,
      JSON.stringify(healthStatuses));
    const r = await fetch(BASE + '/health');
    check('도구 점검 완료 후 status 200', r.status === 200, String(r.status));
    await r.text();
    const serverSrc = await readFile(SERVER, 'utf8');
    const healthIdx = serverSrc.indexOf("path === '/health'");
    const convertIdx = serverSrc.indexOf("path === '/convert'");
    const healthBlock = healthIdx !== -1 && convertIdx !== -1 ? serverSrc.slice(healthIdx, convertIdx) : '';
    check("'/health' 핸들러에 toolsReady 게이트 존재", /!\s*toolsReady/.test(healthBlock));
    check("'/health' 핸들러에 'not_ready' 코드 존재", healthBlock.includes("'not_ready'") && healthBlock.includes('503'));
  }

  // [2] 1x1 PNG -> 변환 없이 원본
  console.log('\n[2] 1x1 PNG -> 원본 그대로');
  {
    const r = await postConvert({ mode: 'censor-image' }, png1, 'image/png');
    check('status 200', r.status === 200, r.status + ' ' + r.text.slice(0, 200));
    check('success=true', r.json?.success === true);
    check("kind='image'", r.json?.kind === 'image', String(r.json?.kind));
    check('mimeType image/png', r.json?.mimeType === 'image/png', String(r.json?.mimeType));
    check('parts 1개', r.json?.parts?.length === 1, String(r.json?.parts?.length));
    check('파트 mimeType image/png', r.json?.parts?.[0]?.mimeType === 'image/png');
    check('파트 duration null', r.json?.parts?.[0]?.duration === null);
    check('duration null', r.json?.duration === null);
    check('width/height 1x1', r.json?.width === 1 && r.json?.height === 1, `${r.json?.width}x${r.json?.height}`);
    const orig = await readFile(png1);
    check('원본 바이트와 동일', Buffer.from(r.json.parts[0].base64, 'base64').equals(orig));
    check('bytes = 원본 크기', r.json?.parts?.[0]?.bytes === orig.length, String(r.json?.parts?.[0]?.bytes));
  }

  // [3] HEIC -> image/jpeg 또는 image/png
  console.log('\n[3] HEIC -> PNG/JPEG');
  {
    const r = await postConvert({ mode: 'censor-image' }, heic, 'image/heic');
    check('status 200', r.status === 200, r.status + ' ' + r.text.slice(0, 200));
    check('success=true', r.json?.success === true);
    check("kind='image'", r.json?.kind === 'image');
    check('parts 1개', r.json?.parts?.length === 1);
    const mime = r.json?.parts?.[0]?.mimeType;
    check('mimeType jpeg|png', mime === 'image/jpeg' || mime === 'image/png', String(mime));
    check('bytes <= 3145728', r.json?.parts?.[0]?.bytes <= 3145728, String(r.json?.parts?.[0]?.bytes));
    const out = join(work, 'out3.bin');
    await writeFile(out, Buffer.from(r.json.parts[0].base64, 'base64'));
    const id = magick(['identify', '-format', '%m %w %h', out]).toString().trim();
    check('출력이 실제로 디코드됨(320x240)', id === `${mime === 'image/jpeg' ? 'JPEG' : 'PNG'} 320 240`, id);
  }

  // [4] AVIF
  console.log('\n[4] AVIF');
  {
    const r = await postConvert({ mode: 'censor-image' }, avif, 'image/avif');
    check('status 200', r.status === 200, r.status + ' ' + r.text.slice(0, 200));
    check('parts 1개', r.json?.parts?.length === 1);
    const mime = r.json?.parts?.[0]?.mimeType;
    check('mimeType jpeg|png', mime === 'image/jpeg' || mime === 'image/png', String(mime));
    check('bytes <= 3145728', r.json?.parts?.[0]?.bytes <= 3145728, String(r.json?.parts?.[0]?.bytes));
  }

  // [5] 애니메이션 GIF(2프레임) -> 파트 1개
  console.log('\n[5] 애니메이션 GIF -> 첫 프레임만');
  {
    const r = await postConvert({ mode: 'censor-image' }, gif, 'image/gif');
    check('status 200', r.status === 200, r.status + ' ' + r.text.slice(0, 200));
    check('parts 1개', r.json?.parts?.length === 1, String(r.json?.parts?.length));
    check('width/height 64x64', r.json?.width === 64 && r.json?.height === 64, `${r.json?.width}x${r.json?.height}`);
    const out = join(work, 'out5.bin');
    await writeFile(out, Buffer.from(r.json.parts[0].base64, 'base64'));
    const id = magick(['identify', '-format', '%m %n %w %h', out]).toString().trim();
    check('출력이 단일 프레임 이미지', /^(PNG|JPEG) 1 64 64$/.test(id), id);
  }

  // [6] 90초 720p 영상 -> 파트 >= 2
  console.log('\n[6] 90초 영상 -> 분할 변환');
  {
    const r = await postConvert({ mode: 'censor-video' }, video90, 'video/mp4');
    check('status 200', r.status === 200, r.status + ' ' + r.text.slice(0, 300));
    check('success=true', r.json?.success === true);
    check("kind='video'", r.json?.kind === 'video');
    check('mimeType video/mp4', r.json?.mimeType === 'video/mp4');
    const parts = r.json?.parts ?? [];
    check('parts >= 2', parts.length >= 2, String(parts.length));
    let allDurOk = true, allBytes = true, allH264 = true, allMp4 = true, allMime = true, allDur = true, allBytesField = true;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      const out = join(work, `part6-${i}.mp4`);
      await writeFile(out, Buffer.from(p.base64, 'base64'));
      const info = probe(out);
      const dur = Number(info.format.duration);
      const v = info.streams.find((s) => s.codec_type === 'video');
      const size = (await readFile(out)).length;
      console.log(`        part${i}: dur=${dur} bytes=${size} codec=${v?.codec_name} ${v?.width}x${v?.height}`);
      if (!(dur <= 50)) allDurOk = false;
      if (!(size <= 14 * 1024 * 1024)) allBytes = false;
      if (v?.codec_name !== 'h264') allH264 = false;
      if (!/^mov,mp4/.test(info.format.format_name)) allMp4 = false;
      if (p.mimeType !== 'video/mp4') allMime = false;
      if (p.duration === null || Math.abs(p.duration - dur) > 0.05) allDur = false;
      if (p.bytes !== size) allBytesField = false;
    }
    check('각 파트 duration <= 50', allDurOk);
    check('각 파트 bytes <= 14MiB', allBytes);
    check('코덱 h264', allH264);
    check('컨테이너 mp4', allMp4);
    check('파트 mimeType video/mp4', allMime);
    check('응답 duration 이 ffprobe 실측과 일치', allDur);
    check('응답 bytes 가 실제 크기와 일치', allBytesField);
    check('응답 duration 이 파트 합과 일치', Math.abs(r.json.duration - parts.reduce((a, p) => a + p.duration, 0)) < 0.01,
      `${r.json.duration} vs ${parts.reduce((a, p) => a + p.duration, 0)}`);
  }

  // [7] AVI(mpeg4) -> mp4 파트
  console.log('\n[7] AVI(mpeg4) -> mp4 변환');
  {
    const r = await postConvert({ mode: 'censor-video' }, avi, 'video/x-msvideo');
    check('status 200', r.status === 200, r.status + ' ' + r.text.slice(0, 200));
    check('success=true', r.json?.success === true);
    check('parts 1개', r.json?.parts?.length === 1, String(r.json?.parts?.length));
    check('mimeType video/mp4', r.json?.parts?.[0]?.mimeType === 'video/mp4');
    const out = join(work, 'part7.mp4');
    await writeFile(out, Buffer.from(r.json.parts[0].base64, 'base64'));
    const info = probe(out);
    check('컨테이너 mp4', /^mov,mp4/.test(info.format.format_name), info.format.format_name);
    check('코덱 h264', info.streams.find((s) => s.codec_type === 'video')?.codec_name === 'h264');
  }

  // [8] 오디오만 있는 mp3 -> 400 audio_unsupported
  console.log('\n[8] 오디오만(mp3) -> 400 audio_unsupported');
  {
    const r = await postConvert({ mode: 'censor-video' }, mp3, 'audio/mpeg');
    check('status 400', r.status === 400, String(r.status));
    check('success=false', r.json?.success === false);
    check("code='audio_unsupported'", r.json?.code === 'audio_unsupported', String(r.json?.code));
    check('한국어 error 메시지', /[가-힣]/.test(r.json?.error ?? ''), String(r.json?.error));
  }

  // [9] 쓰레기 바이트 .png -> 400
  console.log('\n[9] 쓰레기 바이트 .png -> 400');
  {
    const r = await postConvert({ mode: 'censor-image' }, junk, 'image/png');
    check('status 400', r.status === 400, String(r.status));
    check('success=false', r.json?.success === false);
    check("code='decode_failed'", r.json?.code === 'decode_failed', String(r.json?.code));
  }

  // [10] mode 누락 -> 400
  console.log('\n[10] mode 누락 -> 400');
  {
    const r = await postConvert({}, png1, 'image/png');
    check('status 400', r.status === 400, String(r.status));
    check('success=false', r.json?.success === false);
    check("code='unsupported'", r.json?.code === 'unsupported', String(r.json?.code));
  }

  // [11] 300초 대용량(1080p, ~111MiB) 영상 -> 전 파트 <=50초, <=14MiB, 합산 ~=300초
  //      회귀 방지: -force_key_frames expr 방식은 긴 영상에서 키프레임이 늦게 찍혀 58초 파트가 나왔다(부모 실측).
  console.log('\n[11] 300초 대용량 영상 -> 분할 변환');
  {
    const big300 = join(work, 'big300.mp4');
    const t0 = Date.now();
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=duration=300:size=1920x1080:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=300',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '300', '-b:v', '3000k', '-maxrate', '3000k', '-bufsize', '6000k',
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-shortest', big300]);
    const bigSize = (await readFile(big300)).length;
    console.log(`        생성 ${(Date.now() - t0) / 1000}s, ${bigSize} bytes`);
    check('입력이 100MiB 이상', bigSize >= 100 * 1024 * 1024, String(bigSize));

    const t1 = Date.now();
    const r = await postConvert({ mode: 'censor-video' }, big300, 'video/mp4');
    console.log(`        변환 ${(Date.now() - t1) / 1000}s, status=${r.status}`);
    check('status 200', r.status === 200, r.status + ' ' + r.text.slice(0, 300));
    check('success=true', r.json?.success === true);
    check("kind='video'", r.json?.kind === 'video');
    const parts = r.json?.parts ?? [];
    check('parts >= 6', parts.length >= 6, String(parts.length));
    let sum = 0;
    let allDurOk = true, allBytes = true, allBytesField = true, allDurField = true;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      const out = join(work, `part11-${i}.mp4`);
      await writeFile(out, Buffer.from(p.base64, 'base64'));
      const info = probe(out);
      const dur = Number(info.format.duration);
      const size = (await readFile(out)).length;
      console.log(`        part${i}: dur=${dur} bytes=${size}`);
      sum += dur;
      if (!(dur <= 50)) allDurOk = false;
      if (!(size <= 14 * 1024 * 1024)) allBytes = false;
      if (p.bytes !== size) allBytesField = false;
      if (p.duration === null || Math.abs(p.duration - dur) > 0.05) allDurField = false;
    }
    check('각 파트 duration <= 50', allDurOk);
    check('각 파트 bytes <= 14MiB', allBytes);
    check('응답 bytes 가 실제 크기와 일치', allBytesField);
    check('응답 duration 이 ffprobe 실측과 일치', allDurField);
    check('파트 합산 >= 298초', sum >= 298, String(sum));
    check('파트 합산 <= 302초', sum <= 302, String(sum));
  }

  // [12] 300초 오디오(wav) -> censor-audio -> MP3 분할 파트 >= 2, 각 <= 280초·<= 7MiB
  console.log('\n[12] 300초 오디오(wav) -> MP3 분할 변환');
  {
    const wav300 = join(work, 'long300.wav');
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=300', '-c:a', 'pcm_s16le', wav300]);
    const r = await postConvert({ mode: 'censor-audio' }, wav300, 'audio/wav');
    check('status 200', r.status === 200, r.status + ' ' + r.text.slice(0, 300));
    check('success=true', r.json?.success === true);
    check("kind='audio'", r.json?.kind === 'audio', String(r.json?.kind));
    check('mimeType audio/mpeg', r.json?.mimeType === 'audio/mpeg', String(r.json?.mimeType));
    check('width/height null', r.json?.width === null && r.json?.height === null, `${r.json?.width}x${r.json?.height}`);
    const parts = r.json?.parts ?? [];
    check('parts >= 2', parts.length >= 2, String(parts.length));
    let allDurOk = true, allBytes = true, allMp3 = true, allMime = true, allDur = true, allBytesField = true;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      const out = join(work, `part12-${i}.mp3`);
      await writeFile(out, Buffer.from(p.base64, 'base64'));
      const info = probe(out);
      const dur = Number(info.format.duration);
      const a = info.streams.find((s) => s.codec_type === 'audio');
      const size = (await readFile(out)).length;
      console.log(`        part${i}: dur=${dur} bytes=${size} codec=${a?.codec_name} ${a?.sample_rate}Hz ${a?.channels}ch`);
      if (!(dur <= 280)) allDurOk = false;
      if (!(size <= 7 * 1024 * 1024)) allBytes = false;
      if (a?.codec_name !== 'mp3' || info.format.format_name !== 'mp3') allMp3 = false;
      if (p.mimeType !== 'audio/mpeg') allMime = false;
      if (p.duration === null || Math.abs(p.duration - dur) > 0.05) allDur = false;
      if (p.bytes !== size) allBytesField = false;
    }
    check('각 파트 duration <= 280', allDurOk);
    check('각 파트 bytes <= 7MiB', allBytes);
    check('각 파트 MP3 코덱+컨테이너', allMp3);
    check('파트 mimeType audio/mpeg', allMime);
    check('응답 duration 이 ffprobe 실측과 일치', allDur);
    check('응답 bytes 가 실제 크기와 일치', allBytesField);
    const sum = parts.reduce((acc, p) => acc + p.duration, 0);
    check('파트 합산 ~= 300초', sum >= 298 && sum <= 302, String(sum));
    check('응답 duration 이 파트 합과 일치', Math.abs(r.json.duration - sum) < 0.01, `${r.json.duration} vs ${sum}`);
  }

  // [13] 짧은 mp3(5초) -> 변환 없이 원본 그대로
  console.log('\n[13] 5초 mp3 -> 원본 그대로');
  {
    const mp3short = join(work, 'short5.mp3');
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=5', '-c:a', 'libmp3lame', '-b:a', '128k', mp3short]);
    const r = await postConvert({ mode: 'censor-audio' }, mp3short, 'audio/mpeg');
    check('status 200', r.status === 200, r.status + ' ' + r.text.slice(0, 300));
    check('success=true', r.json?.success === true);
    check("kind='audio'", r.json?.kind === 'audio');
    check('parts 1개', r.json?.parts?.length === 1, String(r.json?.parts?.length));
    check('mimeType audio/mpeg', r.json?.mimeType === 'audio/mpeg');
    check('width/height null', r.json?.width === null && r.json?.height === null);
    const orig = await readFile(mp3short);
    check('원본 바이트와 동일', Buffer.from(r.json.parts[0].base64, 'base64').equals(orig));
    check('bytes = 원본 크기', r.json?.parts?.[0]?.bytes === orig.length, String(r.json?.parts?.[0]?.bytes));
    check('duration ~= 5초', r.json?.duration > 4.9 && r.json?.duration < 5.1, String(r.json?.duration));
  }

  // [14] 오디오가 없는 파일(무음 영상 / 이미지 / 쓰레기 바이트) -> 400 decode_failed
  console.log('\n[14] 오디오 없는 파일 -> 400 decode_failed');
  {
    const silent = join(work, 'silent.mp4');
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc=duration=2:size=64x64:rate=5', '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', silent]);
    for (const [label, f, mime] of [['무음 영상', silent, 'video/mp4'], ['이미지', png1, 'image/png'], ['쓰레기 바이트', junk, 'application/octet-stream']]) {
      const r = await postConvert({ mode: 'censor-audio' }, f, mime);
      check(`${label} -> status 400`, r.status === 400, String(r.status));
      check(`${label} -> success=false`, r.json?.success === false);
      check(`${label} -> code='decode_failed'`, r.json?.code === 'decode_failed', String(r.json?.code));
    }
  }

  // [15] 비MP3 포맷(ogg) -> MP3 변환 + 회귀(오디오만 있는 파일의 censor-video 는 여전히 audio_unsupported)
  console.log('\n[15] ogg -> MP3 변환');
  {
    const ogg = join(work, 'clip.ogg');
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:a', 'libvorbis', ogg]);
    const r = await postConvert({ mode: 'censor-audio' }, ogg, 'audio/ogg');
    check('status 200', r.status === 200, r.status + ' ' + r.text.slice(0, 300));
    check('parts 1개', r.json?.parts?.length === 1, String(r.json?.parts?.length));
    check('mimeType audio/mpeg', r.json?.parts?.[0]?.mimeType === 'audio/mpeg');
    const out = join(work, 'part15.mp3');
    await writeFile(out, Buffer.from(r.json.parts[0].base64, 'base64'));
    const info = probe(out);
    check('컨테이너 mp3', info.format.format_name === 'mp3', info.format.format_name);
    check('코덱 mp3', info.streams.find((s) => s.codec_type === 'audio')?.codec_name === 'mp3');
    const rv = await postConvert({ mode: 'censor-video' }, ogg, 'audio/ogg');
    check("회귀: ogg 를 censor-video 로 보내면 여전히 audio_unsupported", rv.status === 400 && rv.json?.code === 'audio_unsupported', `${rv.status} ${rv.json?.code}`);
  }
  exitCode = failed ? 1 : 0;
} catch (err) {
  failed++;
  console.log('  FAIL  테스트 실행 중 예외: ' + (err?.stack ?? err));
  exitCode = 1;
} finally {
  server.kill('SIGKILL');
  await rm(work, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n===== ${passed} passed, ${failed} failed =====`);
if (failed) console.log('\n--- server log ---\n' + serverLog);
process.exit(exitCode);

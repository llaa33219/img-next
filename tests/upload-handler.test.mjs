// 업로드 핸들러 테스트 — 모든 이미지/영상/음성 형식 허용 + 확장자 폴백 + 기타 파일 거부 + 10GB 상한
// env.IMAGES(R2) 메모리 목, env.AI 목, env.MEDIA_CONVERTER 목으로 handleUpload를 직접 호출한다.
import { handleUpload } from '../upload-handler.js';

const CATS = ['nudity','partial_nudity','violence','gore','drugs','hate',
              'harassment','self_harm','illegal','spam','child_exploitation','extremist'];
const allFalse = () => Object.fromEntries([...CATS, 'real_person_body', 'only_known_public_figures'].map(c=>[c,{type:'noul',noul:0.02}]));
const oneBad  = () => ({ ...allFalse(), nudity: { type: 'noul', noul: 0.99 } });

let passed=0, failed=0;
const check=(n,c,e='')=>{ c?(passed++,console.log('  PASS  '+n)):(failed++,console.log('  FAIL  '+n+' '+e)); };

// --- R2 메모리 목: get/put 기록 (저장된 contentType/size/body까지 보관) ---
function mockR2() {
  const store = new Map();
  return {
    store,
    get: async (key) => store.get(key) ?? null,
    put: async (key, body, opts) => {
      const buf = Buffer.from(await new Response(body).arrayBuffer());
      store.set(key, { key, body: buf, size: buf.length, httpMetadata: opts?.httpMetadata ?? {}, sizeOpt: opts?.size });
      return { key };
    }
  };
}

// --- 변환 컨테이너 목: 계약 형태 응답 (실제 globalThis.fetch는 건드리지 않는다) ---
function mockConverter({ failFor } = {}) {
  const calls = { convert: 0, modes: [] };
  const binding = {
    getByName: (name) => ({
      fetch: async (req) => {
        calls.convert++;
        const form = await req.formData();
        const mode = form.get('mode');
        const file = form.get('file');
        calls.modes.push({ name, mode, fileName: file.name });
        if (failFor && file.name === failFor) {
          return Response.json({ success: false, error: `${file.name} 변환 실패`, code: 'convert_failed' }, { status: 400 });
        }
        const isImg = mode === 'censor-image';
        const isAud = mode === 'censor-audio';
        const mimeType = isImg ? 'image/webp' : isAud ? 'audio/mpeg' : 'video/mp4';
        const data = Buffer.from(isImg ? 'IMG' : isAud ? 'AUD' : 'VID').toString('base64');
        const duration = isImg ? 0 : 10;
        return Response.json({
          success: true,
          kind: isImg ? 'image' : isAud ? 'audio' : 'video',
          mimeType,
          duration,
          width: isAud ? null : 1, height: isAud ? null : 1,
          parts: [{ base64: data, mimeType, duration, bytes: 3 }]
        });
      }
    })
  };
  return { binding, calls };
}

function mockAI(answerFactory = allFalse) {
  const calls = { run: 0, bodies: [] };
  const AI = { run: async (model, body) => { calls.run++; calls.bodies.push(body);
    return { model: 'clef-omni', answers: answerFactory(), usage: { input_tokens: 1, output_tokens: 1 } }; } };
  return { AI, calls };
}

function makeEnv({ answerFactory, failFor } = {}) {
  const r2 = mockR2();
  const conv = mockConverter({ failFor });
  const ai = mockAI(answerFactory);
  const env = { IMAGES: r2, MEDIA_CONVERTER: conv.binding, AI: ai.AI };
  Object.defineProperty(env, '__r2', { value: r2, enumerable: false });
  Object.defineProperty(env, '__conv', { value: conv, enumerable: false });
  Object.defineProperty(env, '__ai', { value: ai, enumerable: false });
  return env;
}

// multipart 요청 생성 — opts.raw가 true면 formData()가 재정의된 size를 가진 원본 File 객체를 그대로 돌려준다
// (Node의 multipart 직렬화는 File 내용을 스냅샷으로 떼서 size 재정의가 손실되기 때문)
function request(files, customName, { raw = false } = {}) {
  if (raw) {
    return { headers: { get: () => 'img.example' }, formData: async () => rawFormData(files, customName) };
  }
  const fd = new FormData();
  for (const f of files) fd.append('file', f);
  if (customName !== undefined) fd.append('customName', customName);
  return new Request('https://img.example/upload', { method: 'POST', body: fd });
}
// 원본 File 객체들을 그대로 담은 FormData (size 재정의 보존용)
function rawFormData(files, customName) {
  const fd = new FormData();
  for (const f of files) fd.append('file', f);
  if (customName !== undefined) fd.append('customName', customName);
  return fd;
}
const small = (name, type) => new File([new Uint8Array(16)], name, { type });
// 크기만 재정의한 File (10GB 초과 케이스 — 실제 대용량 버퍼 할당 없이 size만 크게)
function sizedFile(name, type, size) {
  const f = small(name, type);
  Object.defineProperty(f, 'size', { value: size });
  return f;
}
const UNSUPPORTED_MSG = '이미지, 영상 또는 음성 파일만 업로드할 수 있습니다.';

console.log('\n[U1] 모든 이미지/영상 형식 허용 — HEIC/AVIF/JXL/MKV/AVI 업로드 성공');
{
  const cases = [
    ['a.heic', 'image/heic', 'censor-image'],
    ['b.avif', 'image/avif', 'censor-image'],
    ['c.jxl', 'image/jxl', 'censor-image'],
    ['d.mkv', 'video/x-matroska', 'censor-video'],
    ['e.avi', 'video/x-msvideo', 'censor-video']
  ];
  for (const [name, type, wantMode] of cases) {
    const env = makeEnv();
    const r = await handleUpload(request([small(name, type)]), env);
    const body = await r.json();
    check(`${name} → 200 success`, r.status === 200 && body.success === true && body.codes?.length === 1, JSON.stringify(body));
    check(`${name} → 검열 1회 호출`, env.__ai.calls.run === 1, String(env.__ai.calls.run));
    check(`${name} → 컨테이너 ${wantMode}`, env.__conv.calls.modes[0]?.mode === wantMode, String(env.__conv.calls.modes[0]?.mode));
    check(`${name} → images|videos 키 분기`, type.startsWith('image/') ? Array.isArray(env.__ai.calls.bodies[0]?.images) : Array.isArray(env.__ai.calls.bodies[0]?.videos));
    const stored = env.__r2.store.get(body.codes[0]);
    check(`${name} → R2 contentType=원본 MIME(${type})`, stored?.httpMetadata?.contentType === type, String(stored?.httpMetadata?.contentType));
    check(`${name} → R2에 원본 바이트 그대로 저장(16B, 변환본 아님)`, stored?.size === 16 && stored?.sizeOpt === 16, `${stored?.size}/${stored?.sizeOpt}`);
  }
}

console.log('\n[U2] MIME 빈 파일 / application/octet-stream + 확장자 폴백');
{
  const cases = [
    ['photo.JPG', '', 'image/jpeg', 'censor-image'],
    ['clip.MKV', '', 'video/x-matroska', 'censor-video'],
    ['shot.PNG', 'application/octet-stream', 'image/png', 'censor-image'],
    ['tape.webm', 'application/octet-stream', 'video/webm', 'censor-video']
  ];
  for (const [name, type, wantContentType, wantMode] of cases) {
    const env = makeEnv();
    const r = await handleUpload(request([small(name, type)]), env);
    const body = await r.json();
    const label = `${name} (${type || '빈 MIME'})`;
    check(`${label} → 200 success`, r.status === 200 && body.success === true, JSON.stringify(body));
    check(`${label} → ${wantMode}`, env.__conv.calls.modes[0]?.mode === wantMode, String(env.__conv.calls.modes[0]?.mode));
    const stored = env.__r2.store.get(body.codes[0]);
    check(`${label} → R2 contentType 확장자 추론값(${wantContentType})`, stored?.httpMetadata?.contentType === wantContentType, String(stored?.httpMetadata?.contentType));
  }
}

console.log('\n[U3] 음성 파일(audio/* 또는 oga/wma/amr/aiff/ape/alac 포함 확장자 폴백) → 업로드 허용 + censor-audio 검열');
{
  // [파일명, 브라우저가 보낸 MIME, R2 에 저장되어야 할 contentType]
  const cases = [
    ['song.mp3', 'audio/mpeg', 'audio/mpeg'],
    ['song.wav', '', 'audio/wav'],
    ['song.flac', 'application/octet-stream', 'audio/flac'],
    ['voice.m4a', 'audio/mp4', 'audio/mp4'],
    ['x.opus', '', 'audio/ogg'],
    ['x.aac', '', 'audio/aac'],
    ['x.oga', '', 'audio/ogg'],
    ['x.wma', '', 'audio/wma'],
    ['x.amr', '', 'audio/amr'],
    ['x.aiff', '', 'audio/x-aiff'],
    ['x.ape', '', 'audio/ape'],
    ['x.alac', '', 'audio/alac']
  ];
  for (const [name, type, wantContentType] of cases) {
    const env = makeEnv();
    const r = await handleUpload(request([small(name, type)]), env);
    const body = await r.json();
    const label = `${name} (${type || '빈 MIME'})`;
    check(`${label} → 200 success`, r.status === 200 && body.success === true && body.codes?.length === 1, JSON.stringify(body));
    check(`${label} → 검열 1회 호출`, env.__ai.calls.run === 1, String(env.__ai.calls.run));
    check(`${label} → 컨테이너 censor-audio`, env.__conv.calls.modes[0]?.mode === 'censor-audio', String(env.__conv.calls.modes[0]?.mode));
    const stored = env.__r2.store.get(body.codes[0]);
    check(`${label} → R2 contentType(${wantContentType})`, stored?.httpMetadata?.contentType === wantContentType, String(stored?.httpMetadata?.contentType));
    check(`${label} → R2에 원본 바이트 그대로 저장(16B)`, stored?.size === 16 && stored?.sizeOpt === 16, `${stored?.size}/${stored?.sizeOpt}`);
  }
}
{
  // .ogg 는 VIDEO_EXTENSION_TYPES 에 먼저 매칭되어 영상으로 분류된다 (ogg/oga 를 AUDIO 목록에 추가해도 도달하지 않음).
  // 분류 우선순위를 바꾸면 기존 .ogg 영상 업로드 동작이 바뀌므로 여기서는 현재 동작을 고정만 한다.
  const env = makeEnv();
  const r = await handleUpload(request([small('x.ogg', '')]), env);
  const body = await r.json();
  check('.ogg(빈 MIME) → 현재는 video/ogg 로 분류(영상 경로, censor-video)', r.status === 200 && env.__r2.store.get(body.codes?.[0])?.httpMetadata?.contentType === 'video/ogg' && env.__conv.calls.modes[0]?.mode === 'censor-video', JSON.stringify([body, env.__conv.calls.modes[0]?.mode]));
}
{
  // 음성 검열 실패(부적절) → 단일 파일 즉시 400 + R2 미저장 (이미지/영상과 동일한 경로)
  const env = makeEnv({ answerFactory: oneBad });
  const r = await handleUpload(request([small('bad.mp3', 'audio/mpeg')]), env);
  const body = await r.json();
  check('음성 부적절 → 400 거부', r.status === 400 && body.success === false, JSON.stringify(body));
  check('음성 부적절 → R2 미저장', env.__r2.store.size === 0, String(env.__r2.store.size));
}
{
  // 음성 컨테이너 변환 실패 → 단일 파일 즉시 400
  const env = makeEnv({ failFor: 'broken.ogg' });
  const r = await handleUpload(request([small('broken.ogg', 'audio/ogg')]), env);
  const body = await r.json();
  check('음성 변환 실패 → 400 거부', r.status === 400 && body.success === false, JSON.stringify(body));
  check('음성 변환 실패 → 사유 전달', body.error === '파일 검열 실패: broken.ogg 변환 실패', body.error);
}

console.log('\n[U4] 기타 파일(exe/pdf/확장자 없음) → 400 한국어 안내');
{
  for (const [name, type] of [['setup.exe', 'application/vnd.microsoft.portable-executable'], ['doc.pdf', 'application/pdf'], ['noext', ''], ['archive.zip', 'application/zip']]) {
    const env = makeEnv();
    const r = await handleUpload(request([small(name, type)]), env);
    const body = await r.json();
    check(`${name} → 400 거부`, r.status === 400 && body.success === false, JSON.stringify(body));
    check(`${name} → 안내 메시지`, body.error === UNSUPPORTED_MSG, body.error);
    check(`${name} → 검열/변환/R2 미호출`, env.__ai.calls.run === 0 && env.__conv.calls.convert === 0 && env.__r2.store.size === 0);
  }
}

console.log('\n[U5] 파일당 10GB 상한');
{
  const env = makeEnv();
  const r = await handleUpload(request([sizedFile('big.mp4', 'video/mp4', 10737418240 + 1)], undefined, { raw: true }), env);
  const body = await r.json();
  check('10GB+1B → 400 거부', r.status === 400 && body.success === false, JSON.stringify(body));
  check('10GB 안내 메시지', body.error.includes('10GB'), body.error);
  check('검열/변환/R2 미호출', env.__ai.calls.run === 0 && env.__conv.calls.convert === 0 && env.__r2.store.size === 0);
}
{
  const env = makeEnv();
  const r = await handleUpload(request([sizedFile('edge.mp4', 'video/mp4', 10737418240)], undefined, { raw: true }), env);
  const body = await r.json();
  check('정확히 10GB → 허용', r.status === 200 && body.success === true, JSON.stringify(body));
}
{
  // 여러 파일 중 하나만 초과 → 전체 거부 (기존 형식 검사와 동일한 즉시 중단 동작)
  const env = makeEnv();
  const r = await handleUpload(request([small('ok.png', 'image/png'), sizedFile('big.mov', 'video/quicktime', 10737418240 + 1)], undefined, { raw: true }), env);
  check('다중 업로드 중 1개 초과 → 400 거부', r.status === 400, String(r.status));
}

console.log('\n[U6] 다중 파일 — 일부 실패 집계 유지 (성공 파일은 업로드, 실패 파일은 failedFiles)');
{
  const env = makeEnv({ failFor: 'broken.mkv' });
  const files = [
    small('ok1.png', 'image/png'),
    small('broken.mkv', 'video/x-matroska'),
    small('ok2.mp4', 'video/mp4')
  ];
  const r = await handleUpload(request(files), env);
  const body = await r.json();
  check('200 + success(true)', r.status === 200 && body.success === true, JSON.stringify(body));
  check('2개 업로드 성공', body.codes?.length === 2 && body.successCount === 2, JSON.stringify(body.codes));
  check('1개 실패 집계', body.failureCount === 1 && body.failedFiles?.length === 1, JSON.stringify(body.failedFiles));
  check('실패 파일 = broken.mkv (index 2)', body.failedFiles?.[0]?.name === 'broken.mkv' && body.failedFiles?.[0]?.index === 2, JSON.stringify(body.failedFiles?.[0]));
  check('실패 사유 = 컨테이너 에러 메시지', body.failedFiles?.[0]?.error === 'broken.mkv 변환 실패', body.failedFiles?.[0]?.error);
  check('uploadedFiles = ok1.png, ok2.mp4', body.uploadedFiles?.map(f => f.name).join(',') === 'ok1.png,ok2.mp4', JSON.stringify(body.uploadedFiles));
  check('totalFiles=3', body.totalFiles === 3, String(body.totalFiles));
  check('rawUrls 2개', body.rawUrls?.length === 2, JSON.stringify(body.rawUrls));
  check('R2에 2개만 저장', env.__r2.store.size === 2, String(env.__r2.store.size));
  check('집계 메시지', body.message === '2개 파일 업로드 성공, 1개 파일 실패', body.message);
}

console.log('\n[U7] 단일 파일 변환 실패 → 즉시 400 (검열 실패)');
{
  const env = makeEnv({ failFor: 'bad.heic' });
  const r = await handleUpload(request([small('bad.heic', 'image/heic')]), env);
  const body = await r.json();
  check('400 거부', r.status === 400 && body.success === false, JSON.stringify(body));
  check('검열 실패 메시지 + 사유', body.error === '파일 검열 실패: bad.heic 변환 실패', body.error);
  check('R2 미저장', env.__r2.store.size === 0);
}

console.log('\n[U8] 부적절 콘텐츠 → 거부 (검열 결과 반영)');
{
  const env = makeEnv({ answerFactory: oneBad });
  const r = await handleUpload(request([small('x.avif', 'image/avif')]), env);
  const body = await r.json();
  check('400 거부', r.status === 400 && body.success === false, JSON.stringify(body));
  check('부적절 사유 포함', body.error.includes('성적/노출'), body.error);
  check('R2 미저장', env.__r2.store.size === 0);
}

console.log('\n[U9] 기존 동작 무변경 — 파일 없음 / 커스텀 이름 / 커스텀 이름 중복');
{
  const env = makeEnv();
  const r = await handleUpload(request([]), env);
  const body = await r.json();
  check('파일 없음 → 400', r.status === 400 && body.error === '파일이 제공되지 않았습니다.', JSON.stringify(body));
}
{
  const env = makeEnv();
  const r = await handleUpload(request([small('pic.heic', 'image/heic')], 'my pic 1'), env);
  const body = await r.json();
  check('커스텀 이름 공백→언더스코어', r.status === 200 && body.codes?.[0] === 'my_pic_1', JSON.stringify(body.codes));
  const stored = env.__r2.store.get('my_pic_1');
  check('커스텀 키로 저장 + contentType 원본 MIME', stored?.httpMetadata?.contentType === 'image/heic', JSON.stringify(stored?.httpMetadata));
}
{
  const env = makeEnv();
  env.__r2.store.set('taken', { key: 'taken' });
  const r = await handleUpload(request([small('pic.png', 'image/png')], 'taken'), env);
  const body = await r.json();
  check('커스텀 이름 중복 → 400', r.status === 400 && body.error === '이미 사용 중인 이름입니다. 다른 이름을 선택해주세요.', JSON.stringify(body));
}

console.log('\n[U10] 이미지 형식이어도 MIME이 video/*면 영상 경로 (MIME 우선, 확장자 무시)');
{
  const env = makeEnv();
  // 확장자는 .png 지만 MIME이 video/mp4 → video로 분류
  await handleUpload(request([small('weird.png', 'video/mp4')]), env);
  check('video/mp4 → censor-video', env.__conv.calls.modes[0]?.mode === 'censor-video', String(env.__conv.calls.modes[0]?.mode));
  const stored = [...env.__r2.store.values()][0];
  check('R2 contentType=MIME(video/mp4)', stored?.httpMetadata?.contentType === 'video/mp4', String(stored?.httpMetadata?.contentType));
}

console.log(`\n===== ${passed} passed, ${failed} failed =====`);
process.exit(failed?1:0);

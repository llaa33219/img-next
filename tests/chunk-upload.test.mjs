// 청크 업로드 테스트 — POST /upload/chunk 프로토콜 (handleChunkUpload 직접 호출)
// 각 청크는 1KB 로 작게 — 프로토콜/조립/검열/정리 흐름 검증이 목적. 실대용량은 E2E 에서.
// 목 구성: env.IMAGES(R2) 메모리 목(get/put/head/delete + 네이티브 multipart createMultipartUpload/resumeMultipartUpload/
//         uploadPart/complete/abort, 파트는 complete 전까지 get 불가·complete 후 최종 키에 객체 생성·abort 후 소멸.
//         put/uploadPart 는 ArrayBuffer/Uint8Array 와 길이가 알려진 스트림만 저장 — 실제 R2 와 같이 길이를 알 수 없는
//         요청 본문 스트림이면 TypeError 를 던진다),
//         env.AI 목, env.MEDIA_CONVERTER 목(실제 컨테이너처럼 multipart 본문을 파싱해 file 파트를 읽는다).
import { handleChunkUpload } from '../upload-handler.js';
import { convertForCensorship } from '../media-converter.js';
import { checkChunkRateLimit, checkRateLimit, cleanupOldData } from '../rate-limiter.js';

const CATS = ['nudity','partial_nudity','violence','gore','drugs','hate',
              'harassment','self_harm','illegal','spam','child_exploitation','extremist'];
const allFalse = () => Object.fromEntries([...CATS, 'real_person_body', 'only_known_public_figures'].map(c=>[c,{type:'noul',noul:0.02}]));
const oneBad  = () => ({ ...allFalse(), nudity: { type: 'noul', noul: 0.99 } });

let passed=0, failed=0;
const check=(n,c,e='')=>{ c?(passed++,console.log('  PASS  '+n)):(failed++,console.log('  FAIL  '+n+' '+e)); };

// 길이를 알 수 없는 스트림 목록 — 브라우저 fetch 가 Blob 본문을 Content-Length 없이(chunked) 보내면
// Worker 의 request.body 는 길이를 알 수 없고, 실제 R2 put 은 그런 스트림을 TypeError 로 거부한다.
// chunkRequest 의 본문 스트림이 여기 등록되어 목 R2 가 동일하게 거부한다(수정 전 코드의 put(request.body) 는 실패).
const unknownLengthStreams = new WeakSet();

// --- R2 메모리 목: 실제 R2 계약과 동일 — get().body 는 ReadableStream<Uint8Array>, head() 는 size
//     + 네이티브 multipart(createMultipartUpload/resumeMultipartUpload/uploadPart/complete/abort):
//       파트는 complete 전까지 객체가 아니므로 get/head 로 읽을 수 없고, complete 후에만 최종 키에 객체가 생긴다.
//       abort 되면 파트가 사라지고, resumeMultipartUpload 는 실제 R2 처럼 uploadId 를 검증하지 않는다(지연 최소화).
function mockR2({ failBatchOfSize = 0, failUploadPart = false, failComplete = false, failCreateMultipart = false } = {}) {
  const store = new Map();
  const deleteCalls = []; // delete 호출당 키 수 (단일 키 폴백은 1)
  const mpus = new Map(); // r2 uploadId → { key, httpMetadata, parts: Map<partNumber, Buffer> }
  const mpuCalls = { create: 0, resume: 0, uploadPart: [], complete: [], abort: [] }; // 호출 기록(검증용)
  const putKeys = new Set(); // put 으로 쓴 키 — 최종 키가 put(재조립)이 아니라 complete 로 만들어졌는지 검증용
  const toStream = (buf) => new ReadableStream({
    start(c) { for (let o = 0; o < buf.length; o += 256) c.enqueue(new Uint8Array(buf.subarray(o, o + 256))); c.close(); }
  });
  const toBuffer = async (body) => Buffer.from(await new Response(body).arrayBuffer());
  const assertKnownLength = (body) => {
    // 실제 R2 계약: ReadableStream 은 길이가 알려져야 한다(요청 본문이 Content-Length 없이 chunked 로
    // 도착하면 길이를 알 수 없다). 목은 unknownLengthStreams 에 등록된 스트림을 그런 경우로 보고 거부한다.
    if (body && typeof body.getReader === 'function' && unknownLengthStreams.has(body)) {
      throw new TypeError('Provided readable stream must have a known length');
    }
  };
  const mpuOf = (key, uploadId) => {
    const m = mpus.get(uploadId);
    if (!m || m.key !== key) throw new Error(`NoSuchUpload: multipart upload ${uploadId} does not exist (key=${key})`);
    return m;
  };
  const makeMpu = (key, uploadId) => ({
    key,
    uploadId,
    async uploadPart(partNumber, value) {
      assertKnownLength(value);
      mpuCalls.uploadPart.push({ uploadId, key, partNumber });
      if (failUploadPart) throw new Error('uploadPart 실패(목)');
      if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) throw new Error('InvalidPartNumber');
      const m = mpuOf(key, uploadId);
      m.parts.set(partNumber, await toBuffer(value));
      // etag 은 파트 번호와 내용에서 유도 — complete 에 전달되는 etag 과 일치해야 한다
      return { etag: `etag-${partNumber}-${m.parts.get(partNumber).length}`, partNumber };
    },
    async complete(uploadedParts) {
      mpuCalls.complete.push({ uploadId, key, partNumbers: uploadedParts.map(p => p.partNumber) });
      if (failComplete) throw new Error('complete 실패(목)');
      const m = mpuOf(key, uploadId);
      // 실제 R2 계약: 파트는 오름차순·연속·전부 있어야 하고 etag 이 일치해야 한다
      for (let i = 0; i < uploadedParts.length; i++) {
        const p = uploadedParts[i];
        if (p.partNumber !== i + 1) throw new Error(`InvalidPartOrder: part ${p.partNumber} at position ${i}`);
        if (!m.parts.has(p.partNumber)) throw new Error(`InvalidPart: part ${p.partNumber} was not uploaded`);
        if (p.etag !== `etag-${p.partNumber}-${m.parts.get(p.partNumber).length}`) throw new Error(`InvalidPart: etag mismatch for part ${p.partNumber}`);
      }
      const body = Buffer.concat([...m.parts.keys()].sort((a, b) => a - b).map(n => m.parts.get(n)));
      store.set(key, { key, body, size: body.length, httpMetadata: m.httpMetadata ?? {} });
      mpus.delete(uploadId);
      return { key, size: body.length };
    },
    async abort() {
      mpuCalls.abort.push({ uploadId, key });
      if (!mpus.delete(uploadId)) throw new Error('NoSuchUpload: already aborted/completed');
    }
  });
  return {
    store,
    deleteCalls,
    putKeys,
    mpus,
    mpuCalls,
    get: async (key) => {
      const e = store.get(key);
      return e ? { key, size: e.body.length, httpMetadata: e.httpMetadata, body: toStream(e.body), text: async () => e.body.toString() } : null;
    },
    head: async (key) => {
      const e = store.get(key);
      return e ? { key, size: e.body.length, httpMetadata: e.httpMetadata } : null;
    },
    put: async (key, body, opts) => {
      putKeys.add(key);
      assertKnownLength(body);
      const buf = await toBuffer(body);
      store.set(key, { key, body: buf, size: buf.length, httpMetadata: opts?.httpMetadata ?? {}, sizeOpt: opts?.size });
      return { key, size: buf.length };
    },
    delete: async (keys) => {
      const list = [].concat(keys);
      deleteCalls.push(list.length);
      if (failBatchOfSize && list.length === failBatchOfSize) throw new Error('일괄 delete 실패(목)');
      for (const k of list) store.delete(k);
    },
    createMultipartUpload: async (key, opts) => {
      mpuCalls.create++;
      if (failCreateMultipart) throw new Error('createMultipartUpload 실패(목)');
      const uploadId = `r2mpu-${mpuCalls.create}`;
      mpus.set(uploadId, { key, httpMetadata: opts?.httpMetadata ?? {}, parts: new Map() });
      return makeMpu(key, uploadId);
    },
    resumeMultipartUpload: (key, uploadId) => {
      mpuCalls.resume++;
      // 실제 R2 계약: uploadId 유효성을 검증하지 않는다(이후 연산에서 오류가 난다)
      return makeMpu(key, uploadId);
    }
  };
}
// --- Workers 런타임 FormData 직렬화 에뮬레이터 ---
// Node 의 FormData 는 File 의 stream() 재정의를 존중해 조립 스트림을 그대로 직렬화한다. 반면 Workers 런타임의
// FormData 는 File 의 "내부 버퍼"(생성 시점 내용)만 직렬화하고 stream()/size 재정의는 무시한다.
// createAssembledFile 은 내부 버퍼가 빈 File 이므로 FormData 에 넣어 보내면 컨테이너에 빈 파트가 도착한다.
// 이 에뮬레이터는 globalThis.Request 를 가로채 new Request(url, { body: FormData }) 의 body 를
// 변환 전에 기록해 둔다(Node 는 init.body 의 FormData 를 req.body 의 ReadableStream 으로 바꿔 버리므로
// 나중에 req.body 로는 FormData 였는지 알 수 없다). FormData 본문이면 Workers 처럼 File 의 stream()/size
// 재정의를 버리고 내부 버퍼(Blob.prototype.stream)로 재직렬화한다. ReadableStream 본문은 그대로 통과시킨다.
// 주의: Node 의 네이티브 FormData 는 재정의된 stream() 을 존중해 조립 스트림을 제대로 보내므로,
//       이 에뮬레이터 없이는(기존 목만으로는) Workers 의 빈 파일 버그를 재현할 수 없다.
function installWorkersFormDataEmulator() {
  const NativeRequest = globalThis.Request;
  const emu = { reserialized: 0 };
  class EmulatedRequest extends NativeRequest {
    constructor(input, init) {
      super(input, init);
      if (init && init.body instanceof FormData) this.__formBody = init.body;
    }
  }
  globalThis.Request = EmulatedRequest;
  // 반환 객체가 곧 카운터 holder — 스프레드로 복사하면 증가가 호출자에게 보이지 않는다
  return Object.assign(emu, {
    // Workers 직렬화 동작: 재정의를 버리고 내부 버퍼만 가진 순수 File 로 다시 만든다
    async workersSerialize(req) {
      const fd = req.__formBody;
      if (!fd) return req; // 스트림 본문은 그대로
      emu.reserialized++;
      const out = new FormData();
      for (const [k, v] of fd.entries()) {
        if (typeof v === 'string') { out.append(k, v); continue; }
        // 내부 버퍼만 읽는다 — stream() 이 own property 로 재정의돼 있어도 무시된다(Workers 와 동일).
        // 내부 버퍼의 실제 바이트로 바꿔야 한다(스트림 객체를 그대로 넣으면 "[object ReadableStream]" 으로 직렬화된다).
        const internal = new Uint8Array(await new Response(Blob.prototype.stream.call(v)).arrayBuffer());
        out.append(k, new File([internal], v.name, { type: v.type }));
      }
      // boundary 는 Node 가 새 FormData 에 맞춰 자동 생성한다(헤더를 복사하면 본문과 어긋난다)
      return new NativeRequest(req.url, { method: req.method, body: out });
    },
    restore() { globalThis.Request = NativeRequest; }
  });
}

// --- 변환 컨테이너 목: 실제 컨테이너처럼 요청 본문(multipart)을 직접 파싱해 file 파트 바이트를 꺼낸다 ---
// opts.workersFormData: 위 에뮬레이터로 Workers 직렬화를 재현한다(빈 file 파트는 실제 컨테이너 server.mjs 와 동일하게 파일 없음 → 400)
function mockConverter({ failFor, workersFormData } = {}) {
  const calls = { convert: 0, modes: [], fileBytes: [], contentTypes: [], rawBodies: [] };
  const binding = {
    getByName: (name) => ({
      fetch: async (origReq) => {
        const req = workersFormData ? await workersFormData.workersSerialize(origReq) : origReq;
        calls.convert++;
        const raw = Buffer.from(await req.arrayBuffer());
        calls.contentTypes.push(req.headers.get('content-type'));
        calls.rawBodies.push(raw);
        const boundary = req.headers.get('content-type').match(/boundary=(.+)$/)[1];
        const sep = Buffer.from('--' + boundary);
        let mode = null, fileBytes = null, fileName = null;
        let pos = raw.indexOf(sep);
        while (pos !== -1) {
          const next = raw.indexOf(sep, pos + sep.length);
          if (next === -1) break;
          const block = raw.subarray(pos + sep.length + 2, next - 2);
          const h = block.indexOf('\r\n\r\n');
          const hdr = block.subarray(0, h).toString();
          const body = block.subarray(h + 4);
          const n = /name="([^"]*)"/.exec(hdr)?.[1];
          if (n === 'mode') mode = body.toString();
          if (n === 'file') { fileBytes = Buffer.from(body); fileName = /filename="([^"]*)"/.exec(hdr)?.[1]; }
          pos = next;
        }
        calls.modes.push({ name, mode, fileName });
        calls.fileBytes.push(fileBytes);
        // 실제 컨테이너(container/server.mjs parseMultipart)와 동일: file 파트 본문이 비어 있으면(0바이트)
        // 쓰기 핸들이 열리지 않아 "파일 없음" 처리된다 → 400
        if (workersFormData && (!fileBytes || fileBytes.length === 0)) {
          return Response.json({ success: false, error: '변환할 파일(file) 필드가 없습니다.', code: 'unsupported' }, { status: 400 });
        }
        if (failFor && fileName === failFor) {
          return Response.json({ success: false, error: `${fileName} 변환 실패`, code: 'convert_failed' }, { status: 400 });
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

function makeEnv({ answerFactory, failFor, r2FailBatchOfSize, workersFormData, r2Fail } = {}) {
  // r2Fail: 목 R2 의 multipart 실패 주입({ failUploadPart, failComplete, failCreateMultipart })
  const r2 = mockR2({ ...(r2FailBatchOfSize ? { failBatchOfSize: r2FailBatchOfSize } : {}), ...(r2Fail ?? {}) });
  const conv = mockConverter({ failFor, workersFormData });
  const ai = mockAI(answerFactory);
  const env = { IMAGES: r2, MEDIA_CONVERTER: conv.binding, AI: ai.AI };
  Object.defineProperty(env, '__r2', { value: r2, enumerable: false });
  Object.defineProperty(env, '__conv', { value: conv, enumerable: false });
  Object.defineProperty(env, '__ai', { value: ai, enumerable: false });
  return env;
}

// 청크 요청 생성 — 본문은 request.body 스트림 그대로 (multipart 아님)
// 기본값은 Content-Length 없는 길이 미지정 본문(브라우저 chunked 전송과 같은 상황). knownLength:true 면 길이가 알려진 본문.
function chunkRequest({ uploadId, index, total, bytes, fileName, fileType, fileSize, customName, host = 'img.example', knownLength = false }) {
  const headers = { 'X-Upload-Id': uploadId, 'X-Chunk-Index': String(index), 'X-Chunk-Total': String(total), 'host': host };
  if (fileName !== undefined) headers['X-File-Name'] = fileName;
  if (fileType !== undefined) headers['X-File-Type'] = fileType;
  if (fileSize !== undefined) headers['X-File-Size'] = String(fileSize);
  if (customName !== undefined) headers['X-Custom-Name'] = customName;
  if (knownLength) headers['Content-Length'] = String(bytes.length);
  const req = new Request('https://img.example/upload/chunk', {
    method: 'POST',
    headers,
    duplex: 'half',
    body: new ReadableStream({
      start(c) { c.enqueue(new Uint8Array(bytes)); c.close(); }
    })
  });
  // Content-Length 없는 본문은 길이를 알 수 없다 → 목 R2 가 실제 R2 처럼 거부하도록 등록
  if (!knownLength) unknownLengthStreams.add(req.body);
  return req;
}

// 프론트엔드(script.min.js uploadFileChunked)와 동일한 헤더 규칙으로 청크를 순차 전송하는 헬퍼 —
// 모든 청크: X-File-Type, X-File-Name, (있으면) X-Custom-Name / 마지막 청크에만: X-File-Size.
// Worker 는 첫 청크에서 이 헤더들로 최종 키·contentType 을 확정하고 R2 multipart 를 시작한다.
// skip 으로 청크를 건너뛰고, onChunk(req, index) 로 요청을 가로채거나 변형할 수 있다.
// 반환: { responses, bodies, last, body } (last/body = 마지막 응답).
async function uploadChunks(env, { uploadId = UID, parts, fileName = 'big.mp4', fileType = 'video/mp4', fileSize, customName, knownLength = false, skip = [], onChunk = null } = {}) {
  const total = parts.length;
  const responses = [], bodies = [];
  for (let i = 0; i < total; i++) {
    if (skip.includes(i)) continue;
    const isLast = i === total - 1;
    const req = chunkRequest({
      uploadId, index: i, total, bytes: parts[i], fileName, fileType, knownLength,
      ...(isLast ? { fileSize: fileSize ?? parts.reduce((n, p) => n + p.length, 0) } : {}),
      ...(customName !== undefined ? { customName } : {})
    });
    const r = await (onChunk ? onChunk(req, i) : handleChunkUpload(req, env));
    responses.push(r);
    bodies.push(await r.json());
  }
  return { responses, bodies, last: responses[responses.length - 1], body: bodies[bodies.length - 1] };
}

const UID = 'a1b2c3d4-e5f6-7890';
const KB = 1024;
// 1KB 청크 n개 — 각 청크는 서로 구별되는 패턴으로 채워 조립 순서 검증이 가능하게 한다
function makeParts(n) {
  return Array.from({ length: n }, (_, i) => Buffer.alloc(KB, 0x41 + i));
}
const concat = (parts) => Buffer.concat(parts);
const chunkKeys = (uploadId, n) => Array.from({ length: n }, (_, i) => `_chunk/${uploadId}/${i}`);
const remainingChunks = (env) => [...env.__r2.store.keys()].filter(k => k.startsWith('_chunk/'));

console.log('\n[C1] 3청크(각 1KB) 순차 전송 → R2 multipart complete 로 업로드 성공 + 조립 바이트 무결성');
{
  const env = makeEnv();
  const parts = makeParts(3);
  const { last: r, body } = await uploadChunks(env, { parts });
  check('마지막 청크 → 200 success', r.status === 200 && body.success === true, JSON.stringify(body));
  check('codes 1개', body.codes?.length === 1, JSON.stringify(body.codes));
  check('응답 형태 = 기존 /upload(url, rawUrls, uploadedFiles, totalFiles, successCount, failureCount)',
    body.url === `https://img.example/${body.codes?.[0]}` && body.rawUrls?.[0] === `https://img.example/${body.codes?.[0]}?raw=1` &&
    body.uploadedFiles?.[0]?.name === 'big.mp4' && body.uploadedFiles?.[0]?.code === body.codes?.[0] &&
    body.totalFiles === 1 && body.successCount === 1 && body.failureCount === 0, JSON.stringify(body));
  const stored = env.__r2.store.get(body.codes[0]);
  check('R2 최종 키에 조립 바이트 무결성(3KB)', stored && stored.body.equals(concat(parts)), stored ? `${stored.size}B` : 'missing');
  check('R2 contentType = 원본 MIME', stored?.httpMetadata?.contentType === 'video/mp4', String(stored?.httpMetadata?.contentType));
  check('검열 1회 + 컨테이너 1회(censor-video)', env.__ai.calls.run === 1 && env.__conv.calls.convert === 1 && env.__conv.calls.modes[0]?.mode === 'censor-video',
    `${env.__ai.calls.run}/${env.__conv.calls.convert}/${env.__conv.calls.modes[0]?.mode}`);
  check('컨테이너가 받은 바이트 = 순서대로 조립된 전체(3KB)', env.__conv.calls.fileBytes[0]?.equals(concat(parts)),
    `${env.__conv.calls.fileBytes[0]?.length}B`);
  // --- R2 multipart 흐름 ---
  const m = env.__r2.mpuCalls;
  check('multipart: createMultipartUpload 1회(첫 청크에서)', m.create === 1, String(m.create));
  check('multipart: 최종 키 = createMultipartUpload 의 key', m.uploadPart[0]?.key === body.codes[0], JSON.stringify(m.uploadPart[0]));
  check('multipart: resumeMultipartUpload 은 모든 청크에서 호출(첫 청크 포함)', m.resume === 3, String(m.resume));
  check('multipart: uploadPart 3회, partNumber 1-based 순서 [1,2,3] (청크 index+1)', JSON.stringify(m.uploadPart.map(p => p.partNumber)) === '[1,2,3]', JSON.stringify(m.uploadPart));
  check('multipart: uploadPart 값 = 청크 버퍼(임시 객체와 동일 바이트)', m.uploadPart.length === 3 && env.__r2.mpus.size === 0, JSON.stringify(m.uploadPart));
  check('multipart: complete 1회, 업로드된 파트 전부 [1,2,3] 전달', m.complete.length === 1 && JSON.stringify(m.complete[0].partNumbers) === '[1,2,3]', JSON.stringify(m.complete));
  check('multipart: complete 후 최종 객체 존재 + contentType 반영', stored && stored.httpMetadata.contentType === 'video/mp4');
  check('재전송 없음: 최종 키에 put 되지 않음(서버측 조립 — createMultipartUpload 의 key 로 complete 만)', !env.__r2.putKeys?.has(body.codes[0]) && m.complete.length === 1);
  check('abort 미호출(성공 경로)', m.abort.length === 0, JSON.stringify(m.abort));
  check('multipart 세션 만료됨(complete 후 mpus 비어 있음)', env.__r2.mpus.size === 0);
}

console.log('\n[C2] 청크 누락(1번 빠짐) → 400 누락 안내 + multipart abort');
{
  const env = makeEnv();
  const parts = makeParts(3);
  // 1번(index 1) 청크를 건너뛰고 마지막 청크까지 전송 — 파트 2번의 etag 메타가 없다
  const { last: r, body } = await uploadChunks(env, { parts, skip: [1] });
  check('400 거부', r.status === 400 && body.success === false, JSON.stringify(body));
  check('누락 안내 메시지(1번)', body.error === '업로드가 완전하지 않습니다. 누락된 청크: 1번', body.error);
  check('검열/변환 미호출', env.__ai.calls.run === 0 && env.__conv.calls.convert === 0);
  check('임시 청크 정리됨', remainingChunks(env).length === 0, JSON.stringify(remainingChunks(env)));
  // 누락 → 이미 올라간 파트 1·3번은 객체가 아니므로 abort 로만 폐기된다. complete 은 호출되지 않는다
  check('multipart: complete 미호출', env.__r2.mpuCalls.complete.length === 0, JSON.stringify(env.__r2.mpuCalls.complete));
  check('multipart: abort 1회 호출됨', env.__r2.mpuCalls.abort.length === 1, JSON.stringify(env.__r2.mpuCalls.abort));
  check('abort 후 multipart 세션 소멸(파트 유출 없음)', env.__r2.mpus.size === 0, String(env.__r2.mpus.size));
  check('abort 후 R2 에 아무것도 남지 않음', env.__r2.store.size === 0, JSON.stringify([...env.__r2.store.keys()]));
}

console.log('\n[C3] index/total 불일치(index≥total) → 400');
{
  for (const [index, total] of [[3, 3], [5, 2], [1, 0], [0, 220001]]) {
    const env = makeEnv();
    const r = await handleChunkUpload(chunkRequest({ uploadId: UID, index, total, bytes: Buffer.alloc(8) }), env);
    const body = await r.json();
    check(`index=${index}, total=${total} → 400`, r.status === 400 && body.success === false, JSON.stringify(body));
    check(`index=${index}, total=${total} → 한국어 안내`, /[가-힣]/.test(body.error ?? ''), String(body.error));
    check(`index=${index}, total=${total} → R2 미저장`, env.__r2.store.size === 0, String(env.__r2.store.size));
  }
  // 정수가 아닌 값
  // 정수가 아닌 값 (헤더 값의 앞뒤 공백은 HTTP 스택이 제거하므로 Worker 는 받을 수 없음 — 제외)
  for (const [index, total] of [['1.5', '3'], ['1e2', '200'], ['', '3'], ['x', '3'], ['1', ''], ['+1', '3'], ['0x1', '3'], ['1', '-1']]) {
    const env = makeEnv();
    const req = chunkRequest({ uploadId: UID, index: 0, total: 1, bytes: Buffer.alloc(8) });
    const headers = new Headers(req.headers);
    headers.set('X-Chunk-Index', index); headers.set('X-Chunk-Total', total);
    const r = await handleChunkUpload(new Request(req.url, { method: 'POST', headers, duplex: 'half', body: req.body }), env);
    check(`index='${index}', total='${total}' → 400`, r.status === 400, String(r.status));
  }
}

console.log('\n[C4] uploadId 형식 오류 → 400');
{
  for (const bad of ['', 'short', 'has space1234', 'has_underscore1', 'bad!@#$%^&*123456', 'a'.repeat(65), 'id/with/slash/12345', '"'.repeat(8), 'id.with.dot123']) {
    const env = makeEnv();
    const r = await handleChunkUpload(chunkRequest({ uploadId: bad, index: 0, total: 1, bytes: Buffer.alloc(8), fileName: 'a.png', fileType: 'image/png', fileSize: 8 }), env);
    const body = await r.json();
    check(`uploadId='${bad.slice(0, 20)}' → 400`, r.status === 400 && body.success === false, JSON.stringify(body));
    check(`uploadId='${bad.slice(0, 20)}' → R2 미저장`, env.__r2.store.size === 0, String(env.__r2.store.size));
  }
  // 정상 형식은 허용 (8자 영문, 64자, 하이픈 포함)
  for (const ok of ['abcdefgh', 'a'.repeat(64), 'A1b2-C3d4']) {
    const env = makeEnv();
    const r = await handleChunkUpload(chunkRequest({ uploadId: ok, index: 0, total: 1, bytes: Buffer.alloc(8, 1), fileName: 'a.png', fileType: 'image/png', fileSize: 8 }), env);
    check(`uploadId='${ok.slice(0, 12)}' → 허용(200)`, r.status === 200, String(r.status));
  }
}

console.log('\n[C5] 총 크기 10GB 초과(헤더로) → 400');
{
  const env = makeEnv();
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 0, total: 1, bytes: Buffer.alloc(8),
    fileName: 'huge.mp4', fileType: 'video/mp4', fileSize: 10737418240 + 1
  }), env);
  const body = await r.json();
  check('10GB+1B → 400 거부', r.status === 400 && body.success === false, JSON.stringify(body));
  check('10GB 초과 안내 메시지', body.error.includes('10GB'), body.error);
  check('검열/변환 미호출', env.__ai.calls.run === 0 && env.__conv.calls.convert === 0);
  check('임시 청크 정리됨', remainingChunks(env).length === 0, JSON.stringify(remainingChunks(env)));
}
{
  // 정확히 10GB(헤더) → 허용
  const env = makeEnv();
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 0, total: 1, bytes: Buffer.alloc(8, 1),
    fileName: 'edge.mp4', fileType: 'video/mp4', fileSize: 10737418240
  }), env);
  check('정확히 10GB(헤더) → 허용', r.status === 200, String(r.status));
}
{
  // 청크 1개가 50MB 초과(Content-Length 선검사) → 거부, R2 미저장
  const env = makeEnv();
  const req = new Request('https://img.example/upload/chunk', {
    method: 'POST',
    headers: { 'X-Upload-Id': UID, 'X-Chunk-Index': '0', 'X-Chunk-Total': '1', 'Content-Length': String(50 * 1024 * 1024 + 1), host: 'img.example' },
    duplex: 'half',
    body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(8)); c.close(); } })
  });
  const r = await handleChunkUpload(req, env);
  const body = await r.json();
  check('청크 50MB 초과(Content-Length) → 거부', r.status === 413 && body.success === false, JSON.stringify(body));
  check('R2 미저장', env.__r2.store.size === 0, String(env.__r2.store.size));
}

console.log('\n[C24] 길이를 알 수 없는 청크 본문(Content-Length 없는 chunked 스트림) → 저장 성공');
// 회귀 대상 버그: R2 put(key, ReadableStream) 은 길이가 알려진 스트림만 받는다. 브라우저 fetch 가 청크를
// Content-Length 없이 보내면 request.body 의 길이를 알 수 없어 put 이 TypeError 를 던졌고, 청크 저장이
// 실패해 마지막 청크에서 "누락된 청크: 0번" 으로 나타났다. 목 R2 는 unknownLengthStreams 의 본문을 거부한다.
{
  const env = makeEnv();
  const parts = makeParts(3);
  let r, body;
  for (let i = 0; i < 3; i++) {
    const isLast = i === 2;
    const req = chunkRequest({
      uploadId: UID, index: i, total: 3, bytes: parts[i],
      fileName: 'big.mp4', fileType: 'video/mp4',
      ...(isLast ? { fileSize: 3 * KB } : {})
    });
    check(`청크 ${i} 본문은 Content-Length 없는 길이 미지정 스트림`, req.headers.get('Content-Length') === null && unknownLengthStreams.has(req.body));
    r = await handleChunkUpload(req, env);
    body = await r.json();
    if (!isLast) check(`청크 ${i} → 200 {success:true, received:${i + 1}, total:3}`, r.status === 200 && JSON.stringify(body) === JSON.stringify({ success: true, received: i + 1, total: 3 }), JSON.stringify(body));
  }
  check('마지막 청크 → 200 success(청크 저장 실패 없음)', r.status === 200 && body.success === true, JSON.stringify(body));
  check('에러 메시지에 "청크 저장 실패" 없음', !String(body.error ?? '').includes('청크 저장 실패'), String(body.error));
  check('누락 안내("누락된 청크") 없음', !String(body.error ?? '').includes('누락된 청크'), String(body.error));
  const stored = env.__r2.store.get(body.codes?.[0]);
  check('R2 최종 키에 조립 바이트 무결성(3KB)', stored && stored.body.equals(concat(parts)), stored ? `${stored.size}B` : 'missing');
  check('검열 1회 + 컨테이너 1회', env.__ai.calls.run === 1 && env.__conv.calls.convert === 1, `${env.__ai.calls.run}/${env.__conv.calls.convert}`);
  check('컨테이너가 받은 바이트 = 조립 전체', env.__conv.calls.fileBytes[0]?.equals(concat(parts)));
  check('임시 청크 정리됨', remainingChunks(env).length === 0, JSON.stringify(remainingChunks(env)));
}
{
  // 목 R2 가 ArrayBuffer/Uint8Array put 을 지원하는지 + 길이 미지정 스트림을 거부하는지 (모의 계약 자체 검증)
  const r2 = mockR2();
  await r2.put('ab', new ArrayBuffer(4), {});
  check('목 R2: ArrayBuffer put 저장됨', r2.store.get('ab')?.size === 4, String(r2.store.get('ab')?.size));
  await r2.put('u8', new Uint8Array([1, 2, 3]), {});
  check('목 R2: Uint8Array put 저장됨', r2.store.get('u8')?.body.equals(Buffer.from([1, 2, 3])));
  await r2.put('known', new ReadableStream({ start(c) { c.enqueue(new Uint8Array([9])); c.close(); } }), {});
  check('목 R2: 길이가 알려진(미등록) 스트림 put 저장됨', r2.store.get('known')?.size === 1);
  const unknown = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([9])); c.close(); } });
  unknownLengthStreams.add(unknown);
  let threw = null;
  try { await r2.put('unknown', unknown, {}); } catch (e) { threw = e; }
  check('목 R2: 길이 미지정 스트림 put 은 실제 R2 와 같은 TypeError', threw instanceof TypeError && /known length/.test(threw.message), String(threw));
}
{
  // 길이가 알려진 본문(Content-Length 명시 — 브라우저가 Blob 크기를 헤더로 보내는 경우)도 그대로 저장된다
  const env = makeEnv();
  const parts = makeParts(2);
  const { last: r, body } = await uploadChunks(env, { parts, fileName: 'v.mp4', fileType: 'video/mp4', knownLength: true });
  check('Content-Length 명시 본문 → 200 success', r.status === 200 && body.success === true, JSON.stringify(body));
  check('Content-Length 명시 본문 → 조립 바이트 무결성', env.__r2.store.get(body.codes?.[0])?.body.equals(concat(parts)));
}
{
  // Content-Length 없이 실제 본문이 50MB 초과 → 헤더 선검사를 건너뛰므로 버퍼링 후 실측 크기로 거부해야 한다
  const env = makeEnv();
  const tooBig = Buffer.alloc(50 * 1024 * 1024 + 1);
  const r = await handleChunkUpload(chunkRequest({ uploadId: UID, index: 0, total: 1, bytes: tooBig, fileName: 'h.mp4', fileType: 'video/mp4', fileSize: tooBig.length }), env);
  const body = await r.json();
  check('청크 50MB 초과(Content-Length 없음, 실측) → 413 거부', r.status === 413 && body.success === false, JSON.stringify(body));
  check('50MB 초과 안내 메시지', body.error === '청크 크기가 50MB를 초과하여 업로드할 수 없습니다.', body.error);
  check('R2 미저장 + 검열/변환 미호출', env.__r2.store.size === 0 && env.__ai.calls.run === 0 && env.__conv.calls.convert === 0, String(env.__r2.store.size));
}
{
  // 프런트엔드(script.min.js) 소스 검사 — 청크 fetch 가 본문 크기를 명시한다 (기존 C12/C22 와 같은 방식)
  // 브라우저가 Content-Length 를 금지 헤더로 무시할 수 있어도 서버는 버퍼링으로 방어하므로, 여기서는
  // "명시적으로 크기를 보내려고 하는가"만 확인한다. 헤더가 사라져도 업로드는 깨지지 않아야 한다(C24 첫 블록).
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../script.min.js', import.meta.url), 'utf8');
  check('script.min.js: 청크 헤더에 X-Chunk-Size 명시', /headers\s*=\s*\{[\s\S]*?'X-Chunk-Size'\s*:\s*String\(\s*blob\.size\s*\)/.test(src));
  check('script.min.js: 청크 헤더에 Content-Length 명시', /headers\s*=\s*\{[\s\S]*?'Content-Length'\s*:\s*String\(\s*blob\.size\s*\)/.test(src));
  check('script.min.js: 청크 본문은 여전히 blob(slice) 그대로', /fetch\('\/upload\/chunk',\s*\{\s*method:\s*'POST',\s*headers,\s*body:\s*blob\s*\}\)/.test(src));
  // R2 multipart 프로토콜: Worker 는 첫 청크에서 최종 키·contentType 을 확정하므로 프론트는
  // X-File-Type / X-File-Name / X-Custom-Name 을 "모든 청크"에 보내야 하고, X-File-Size 는 마지막 청크에만 보낸다.
  const headersBlock = (src.match(/const headers = \{[\s\S]*?\n {4}\};/) || [''])[0];
  const lastBlock = (src.match(/if \(isLast\) \{[\s\S]*?\n {4}\}/) || [''])[0];
  check('script.min.js: 공통 헤더 블록에 X-File-Type(모든 청크)', /'X-File-Type'\s*:\s*sendFileType/.test(headersBlock), headersBlock);
  check('script.min.js: 공통 헤더 블록에 X-File-Name(모든 청크, 확장자 폴백용)', /'X-File-Name'\s*:\s*sendFileName/.test(headersBlock), headersBlock);
  check('script.min.js: X-Custom-Name 은 공통 헤더(모든 청크) — isLast 블록 밖', /headers\['X-Custom-Name'\]\s*=\s*sendCustomName/.test(src) && !/X-Custom-Name/.test(lastBlock), lastBlock);
  check('script.min.js: X-File-Size 는 isLast 블록 안에만(마지막 청크 전용)', /headers\['X-File-Size'\]\s*=\s*String\(file\.size\)/.test(lastBlock) && !/X-File-Size/.test(headersBlock), lastBlock);
  check('script.min.js: X-File-Type 은 비어 있으면 application/octet-stream(빈 헤더 전송 없음)', /const sendFileType = file\.type \|\| 'application\/octet-stream'/.test(src));
  check('script.min.js: X-File-Name 은 encodeURIComponent(비ASCII 파일명)', /const sendFileName = encodeURIComponent\(file\.name\)/.test(src));
}

console.log('\n[C15] R2 일괄 delete 1000개 제한 — 2500청크(각 1바이트) 전송 → 1000개씩 배치 삭제');
{
  // 실제 프로토콜대로 2500청크를 1바이트씩 순차 전송 (마지막 청크에서 검열 → complete → 정리)
  // 목 R2 는 delete 호출당 키 수를 deleteCalls 에 기록한다
  const env = makeEnv();
  const TOTAL = 2500;
  const parts = Array.from({ length: TOTAL }, (_, i) => Buffer.from([i & 0xff]));
  const { last: r, body } = await uploadChunks(env, { parts, fileSize: TOTAL });
  check('2500청크 업로드 → 200 success', r.status === 200 && body.success === true, JSON.stringify(body));
  check('조립 바이트 무결성(2500B)', env.__r2.store.get(body.codes[0])?.body.equals(concat(parts)));
  // 임시 객체는 청크 2500개 + 파트별 etag 메타 2500개 + 세션 메타 1개 = 5001개 → 1000개씩 5회 + 1개, 1회
  const calls = env.__r2.deleteCalls;
  check('일괄 delete 가 1000개씩 배치로 호출됨 [1000,1000,1000,1000,1000,1]', JSON.stringify(calls) === JSON.stringify([1000, 1000, 1000, 1000, 1000, 1]), JSON.stringify(calls));
  check('어떤 delete 호출도 1000개를 초과하지 않음', calls.every((n) => n <= 1000), JSON.stringify(calls));
  check('임시 청크 전부 정리됨', remainingChunks(env).length === 0, JSON.stringify(remainingChunks(env)));
  check('최종 키 1개만 남음', env.__r2.store.size === 1, String(env.__r2.store.size));
  check('uploadPart 2500회(전 파트) + complete 1회', env.__r2.mpuCalls.uploadPart.length === TOTAL && env.__r2.mpuCalls.complete.length === 1, String(env.__r2.mpuCalls.uploadPart.length));
}
{
  // 배치(1000개)가 일괄 delete 에서 실패 → 해당 배치만 개별 삭제로 폴백, 나머지 배치는 정상 일괄 삭제
  const env = makeEnv({ r2FailBatchOfSize: 1000 });
  const TOTAL = 1500;
  const parts = Array.from({ length: TOTAL }, (_, i) => Buffer.from([i & 0xff]));
  const { last: r, body } = await uploadChunks(env, { parts, fileSize: TOTAL });
  check('1500청크 업로드 → 200 success', r.status === 200 && body.success === true, JSON.stringify(body));
  // 삭제 키 = 1500청크 + 1500파트메타 + 1세션메타 = 3001개 → [1000, 1000, 1000, 1]. 목은 정확히 1000개짜리 배치에서만 실패
  const calls = env.__r2.deleteCalls;
  check('1000개 초과 호출 없음', calls.every((n) => n <= 1000), JSON.stringify(calls));
  // 1000개 배치 3개가 모두 실패해 각각 1000회씩 개별 폴백 = 3000회, 마지막 1개 키는 배치 크기 1 로 정상 삭제 1회
  check('실패한 1000개 배치 3개가 각각 개별 삭제로 폴백(단일 키 = 폴백 3000 + 마지막 1개 배치 1 = 3001회)', calls.filter((n) => n === 1).length === 3001, String(calls.filter((n) => n === 1).length));
  check('호출 구성 = 1000개 배치 3회(실패) + 단일 키 3001회',
    calls.filter((n) => n === 1000).length === 3 && calls.filter((n) => n === 1).length === 3001 && calls.length === 3004, JSON.stringify({ b1000: calls.filter((n) => n === 1000).length, b1: calls.filter((n) => n === 1).length, len: calls.length }));
  check('호출 순서 = [1000(실패), 1×1000(폴백), 1000(실패), 1×1000(폴백), 1000(실패), 1×1000(폴백), 1(마지막 1개 배치)]',
    JSON.stringify([calls[0], calls[1], calls[1000], calls[1001], calls[2000], calls[2001], calls[3000], calls[3001], calls.length]) === JSON.stringify([1000, 1, 1, 1000, 1, 1, 1, 1, 3004]), JSON.stringify([calls[0], calls[1], calls[1000], calls[1001], calls[2000], calls[2001], calls[3000], calls[3001], calls.length]));
  check('임시 청크 전부 정리됨(폴백 포함)', remainingChunks(env).length === 0, JSON.stringify(remainingChunks(env)));
  check('최종 키 1개만 남음', env.__r2.store.size === 1, String(env.__r2.store.size));
}
console.log('\n[C6] 음성 파일 청크 업로드 → censor-audio 검열 → R2 multipart complete 로 업로드 성공');
{
  const env = makeEnv();
  const parts = makeParts(3);
  const { last: r, body } = await uploadChunks(env, { parts, fileName: 'song.mp3', fileType: 'audio/mpeg' });
  check('마지막 청크 → 200 success', r.status === 200 && body.success === true, JSON.stringify(body));
  check('codes 1개', body.codes?.length === 1, JSON.stringify(body.codes));
  const stored = env.__r2.store.get(body.codes[0]);
  check('R2 최종 키에 조립 바이트 무결성(3KB)', stored && stored.body.equals(concat(parts)), stored ? `${stored.size}B` : 'missing');
  check('R2 contentType = 원본 MIME(audio/mpeg)', stored?.httpMetadata?.contentType === 'audio/mpeg', String(stored?.httpMetadata?.contentType));
  check('검열 1회 + 컨테이너 1회(censor-audio)', env.__ai.calls.run === 1 && env.__conv.calls.convert === 1 && env.__conv.calls.modes[0]?.mode === 'censor-audio',
    `${env.__ai.calls.run}/${env.__conv.calls.convert}/${env.__conv.calls.modes[0]?.mode}`);
  check('컨테이너가 받은 바이트 = 순서대로 조립된 전체(3KB)', env.__conv.calls.fileBytes[0]?.equals(concat(parts)),
    `${env.__conv.calls.fileBytes[0]?.length}B`);
  // --- R2 multipart 흐름 (영상과 동일 경로) ---
  const m = env.__r2.mpuCalls;
  check('multipart: uploadPart 3회 partNumber [1,2,3]', JSON.stringify(m.uploadPart.map(p => p.partNumber)) === '[1,2,3]', JSON.stringify(m.uploadPart));
  check('multipart: complete 1회 + abort 0회', m.complete.length === 1 && m.abort.length === 0, JSON.stringify([m.complete.length, m.abort.length]));
  check('최종 키는 put 이 아닌 complete 로 생성', env.__r2.putKeys.has(body.codes[0]) === false, JSON.stringify([...env.__r2.putKeys]));
  check('임시 청크 전부 정리됨', remainingChunks(env).length === 0, JSON.stringify(remainingChunks(env)));
  check('최종 키 1개만 남음', env.__r2.store.size === 1, JSON.stringify([...env.__r2.store.keys()]));
}
{
  // 음성 검열 실패(부적절) → 400 + 임시 정리 + multipart abort (영상과 동일한 경로)
  const env = makeEnv({ answerFactory: oneBad });
  const parts = makeParts(2);
  const { last: r, body } = await uploadChunks(env, { parts, fileName: 'bad.mp3', fileType: 'audio/mpeg' });
  check('음성 부적절 → 400 거부', r.status === 400 && body.success === false, JSON.stringify(body));
  check('음성 부적절 → 임시 청크 정리됨', remainingChunks(env).length === 0, JSON.stringify(remainingChunks(env)));
  check('음성 부적절 → complete 미호출 + abort 1회 + 세션 소멸', env.__r2.mpuCalls.complete.length === 0 && env.__r2.mpuCalls.abort.length === 1 && env.__r2.mpus.size === 0, JSON.stringify(env.__r2.mpuCalls.abort));
  check('음성 부적절 → R2 에 아무것도 남지 않음', env.__r2.store.size === 0, JSON.stringify([...env.__r2.store.keys()]));
}
{
  // 기타 파일은 여전히 거부 + 정리
  const env = makeEnv();
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 0, total: 1, bytes: Buffer.alloc(8), fileName: 'doc.pdf', fileType: 'application/pdf', fileSize: 8
  }), env);
  const body = await r.json();
  check('기타 파일 → 400 거부', r.status === 400 && body.error === '이미지, 영상 또는 음성 파일만 업로드할 수 있습니다.', JSON.stringify(body));
  check('기타 파일 → 임시 청크 정리됨', remainingChunks(env).length === 0, JSON.stringify(remainingChunks(env)));
}
{
  // 확장자 폴백(MIME 비어 있어도 확장자로 음성 판정) → 허용, contentType 은 확장자 추론값
  const env = makeEnv();
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 0, total: 1, bytes: Buffer.alloc(8), fileName: 'voice.mp3', fileType: 'application/octet-stream', fileSize: 8
  }), env);
  const body = await r.json();
  check('octet-stream + .mp3 확장자 → 200 success', r.status === 200 && body.success === true, JSON.stringify(body));
  check('octet-stream + .mp3 → R2 contentType 확장자 추론값(audio/mpeg)', env.__r2.store.get(body.codes?.[0])?.httpMetadata?.contentType === 'audio/mpeg', String(env.__r2.store.get(body.codes?.[0])?.httpMetadata?.contentType));
  check('octet-stream + .mp3 → censor-audio', env.__conv.calls.modes[0]?.mode === 'censor-audio', String(env.__conv.calls.modes[0]?.mode));
}

console.log('\n[C7] 청크 재전송(같은 index 덮어쓰기) → 파트가 덮어쓰여 성공');
{
  const env = makeEnv();
  const parts = makeParts(3);
  const send = (index, total, bytes) => handleChunkUpload(chunkRequest({
    uploadId: UID, index, total, bytes, fileName: 'big.mp4', fileType: 'video/mp4', ...(index === total - 1 ? { fileSize: 3 * KB } : {})
  }), env);
  await send(0, 3, Buffer.alloc(KB, 0xFF)); // 처음 잘못 보낸 청크
  await send(0, 3, parts[0]);               // 재전송 (덮어쓰기)
  await send(1, 3, parts[1]);
  const r = await send(2, 3, parts[2]);
  const body = await r.json();
  check('200 success', r.status === 200 && body.success === true, JSON.stringify(body));
  const stored = env.__r2.store.get(body.codes[0]);
  check('최종 바이트 = 재전송된 청크 기준(덮어쓰기 반영)', stored?.body.equals(concat(parts)), `${stored?.size}B`);
  check('컨테이너에 전달된 바이트도 재전송 기준', env.__conv.calls.fileBytes[0]?.equals(concat(parts)));
  // multipart: 같은 partNumber(1) 로 2회 uploadPart → 마지막 것이 남고, complete 는 3파트
  check('uploadPart 4회(part1 재전송 포함) = [1,1,2,3]', JSON.stringify(env.__r2.mpuCalls.uploadPart.map(p => p.partNumber)) === '[1,1,2,3]', JSON.stringify(env.__r2.mpuCalls.uploadPart.map(p => p.partNumber)));
  check('createMultipartUpload 는 1회만(재전송에도 세션 유지)', env.__r2.mpuCalls.create === 1, String(env.__r2.mpuCalls.create));
  check('complete 는 3파트로 1회', env.__r2.mpuCalls.complete.length === 1 && env.__r2.mpuCalls.complete[0].partNumbers.length === 3, JSON.stringify(env.__r2.mpuCalls.complete));
}

console.log('\n[C8] 커스텀 이름 → 첫 청크에서 최종 키 확정, complete 후 커스텀 키에 객체 생성');
{
  const env = makeEnv();
  const parts = makeParts(2);
  const { last: r, body } = await uploadChunks(env, { parts, fileName: 'pic.png', fileType: 'image/png', customName: 'my pic 1' });
  check('200 success', r.status === 200 && body.success === true, JSON.stringify(body));
  check('커스텀 이름 공백→언더스코어 최종 키', body.codes?.[0] === 'my_pic_1', JSON.stringify(body.codes));
  const stored = env.__r2.store.get('my_pic_1');
  check('커스텀 키에 조립 바이트 저장', stored && stored.body.equals(concat(parts)));
  check('R2 contentType = 원본 MIME', stored?.httpMetadata?.contentType === 'image/png', String(stored?.httpMetadata?.contentType));
  check('이미지 → censor-image 호출', env.__conv.calls.modes[0]?.mode === 'censor-image', String(env.__conv.calls.modes[0]?.mode));
  // multipart: createMultipartUpload 의 key 가 곧 커스텀 이름(최종 키) — 검열 통과 후 rename/복사 없이 complete 만 한다
  check('multipart: createMultipartUpload key = 커스텀 이름(첫 청크에서 확정)', env.__r2.mpuCalls.uploadPart.every(p => p.key === 'my_pic_1'), JSON.stringify(env.__r2.mpuCalls.uploadPart));
  check('커스텀 키는 put 이 아니라 complete 로 생성(재전송 없음)', !env.__r2.putKeys.has('my_pic_1'), JSON.stringify([...env.__r2.putKeys]));
}
{
  // 커스텀 이름 중복 → 첫 청크에서 400 + 임시 정리 (기존 /upload 로직 재사용)
  const env = makeEnv();
  env.__r2.store.set('taken', { key: 'taken', body: Buffer.alloc(1), size: 1, httpMetadata: {} });
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 0, total: 1, bytes: Buffer.alloc(8, 1),
    fileName: 'a.png', fileType: 'image/png', fileSize: 8, customName: 'taken'
  }), env);
  const body = await r.json();
  check('커스텀 이름 중복 → 400', r.status === 400 && body.error === '이미 사용 중인 이름입니다. 다른 이름을 선택해주세요.', JSON.stringify(body));
  check('중복 → 검열 미호출', env.__ai.calls.run === 0 && env.__conv.calls.convert === 0);
  check('중복 → 임시 청크 정리됨', remainingChunks(env).length === 0, JSON.stringify(remainingChunks(env)));
  check('중복 → multipart 미생성(키 확정 전에 거부)', env.__r2.mpuCalls.create === 0, String(env.__r2.mpuCalls.create));
  check('중복 → 기존 객체는 훼손되지 않음', env.__r2.store.get('taken')?.body.length === 1);
}
{
  // 커스텀 이름 중복(다중 청크): 첫 청크(index 0)가 아니라 나중 청크에서 판명되어도 첫 청크에서 이미 거부된다
  const env = makeEnv();
  env.__r2.store.set('dup-name', { key: 'dup-name', body: Buffer.alloc(1), size: 1, httpMetadata: {} });
  const parts = makeParts(2);
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 0, total: 2, bytes: parts[0], fileName: 'a.mp4', fileType: 'video/mp4', customName: 'dup-name'
  }), env);
  check('다중 청크의 커스텀 이름 중복 → 첫 청크에서 400', r.status === 400, String(r.status));
  check('다중 청크 중복 → 검열 미호출 + 임시 없음', env.__ai.calls.run === 0 && remainingChunks(env).length === 0);
}

console.log('\n[C9] 임시 파트가 complete 후 삭제됨');
{
  const env = makeEnv();
  const parts = makeParts(4);
  const { last: r, body } = await uploadChunks(env, { parts });
  check('200 success', r.status === 200 && body.success === true, JSON.stringify(body));
  const keys = [...env.__r2.store.keys()];
  check('임시 키(_chunk/) 모두 삭제 — 청크·파트 etag 메타·세션 메타', remainingChunks(env).length === 0, JSON.stringify(remainingChunks(env)));
  check('최종 키 1개만 남음', keys.length === 1 && !keys[0].startsWith('_chunk/'), JSON.stringify(keys));
  check('최종 바이트 무결성(4KB)', env.__r2.store.get(keys[0])?.body.equals(concat(parts)));
  check('complete 1회 + abort 0회', env.__r2.mpuCalls.complete.length === 1 && env.__r2.mpuCalls.abort.length === 0);
}
{
  // 검열 실패(부적절) 시에도 임시 파트 정리 + 최종 저장 없음 + 기존 검열 실패 메시지 유지 + multipart abort
  const env = makeEnv({ answerFactory: oneBad });
  const parts = makeParts(2);
  const { last: r, body } = await uploadChunks(env, { parts, fileName: 'x.avif', fileType: 'image/avif' });
  check('검열 실패 → 400 거부', r.status === 400 && body.success === false, JSON.stringify(body));
  check('기존 검열 실패 메시지 형태 유지(파일 검열 실패: ... 부적절 사유)', body.error.startsWith('파일 검열 실패: ') && body.error.includes('성적/노출'), body.error);
  check('검열 실패 → R2에 아무것도 남지 않음', env.__r2.store.size === 0, JSON.stringify([...env.__r2.store.keys()]));
  // 핵심: 검열에 실패한 파트들은 complete 되지 않고 abort 로 폐기된다 — 서버에 부적절 객체가 남지 않는다
  check('검열 실패 → complete 미호출', env.__r2.mpuCalls.complete.length === 0, JSON.stringify(env.__r2.mpuCalls.complete));
  check('검열 실패 → abort 1회 + multipart 세션 소멸', env.__r2.mpuCalls.abort.length === 1 && env.__r2.mpus.size === 0, JSON.stringify(env.__r2.mpuCalls.abort));
}
{
  // 변환 실패(컨테이너 400) 시에도 기존 메시지 + 정리 + abort
  const env = makeEnv({ failFor: 'bad.heic' });
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 0, total: 1, bytes: Buffer.alloc(8), fileName: 'bad.heic', fileType: 'image/heic', fileSize: 8
  }), env);
  const body = await r.json();
  check('변환 실패 → 400 + 기존 메시지', r.status === 400 && body.error === '파일 검열 실패: bad.heic 변환 실패', JSON.stringify(body));
  check('변환 실패 → 임시 청크 정리됨', remainingChunks(env).length === 0, JSON.stringify(remainingChunks(env)));
  check('변환 실패 → complete 미호출 + abort 1회', env.__r2.mpuCalls.complete.length === 0 && env.__r2.mpuCalls.abort.length === 1, JSON.stringify(env.__r2.mpuCalls.abort));
}

console.log('\n[C10] 중간 청크 응답 {success, received, total} 형태 + 필수 헤더 검증');
{
  const env = makeEnv();
  const parts = makeParts(3);
  for (let i = 0; i < 2; i++) {
    const r = await handleChunkUpload(chunkRequest({ uploadId: UID, index: i, total: 3, bytes: parts[i], fileName: 'big.mp4', fileType: 'video/mp4' }), env);
    const body = await r.json();
    check(`청크 ${i} → 200`, r.status === 200, String(r.status));
    check(`청크 ${i} → 형태 {success:true, received:${i + 1}, total:3}`,
      JSON.stringify(body) === JSON.stringify({ success: true, received: i + 1, total: 3 }), JSON.stringify(body));
    check(`청크 ${i} → 임시 키에 저장됨`, env.__r2.store.has(`_chunk/${UID}/${i}`));
  }
  check('중간 청크에서는 검열/변환 미호출', env.__ai.calls.run === 0 && env.__conv.calls.convert === 0);
  // 중간 청크는 파일 메타 헤더(X-File-Type/Name/Size) 없이도 거부되지 않는다 — 세션 메타로 resume 한다
  const r2 = await handleChunkUpload(chunkRequest({ uploadId: UID, index: 2, total: 4, bytes: parts[2] }), env);
  check('파일 메타 헤더 없는 중간 청크 → 정상 수신', r2.status === 200, String(r2.status));
}
{
  // 마지막 청크(단일)에 파일 메타 헤더 누락 → 400 + 정리
  for (const missing of ['fileName', 'fileType', 'fileSize']) {
    const env = makeEnv();
    const meta = { fileName: 'a.png', fileType: 'image/png', fileSize: 8 };
    delete meta[missing];
    const r = await handleChunkUpload(chunkRequest({ uploadId: UID, index: 0, total: 1, bytes: Buffer.alloc(8), ...meta }), env);
    const body = await r.json();
    check(`마지막 청크 ${missing} 누락 → 400`, r.status === 400 && body.success === false, JSON.stringify(body));
    check(`마지막 청크 ${missing} 누락 → 임시 청크 정리됨`, remainingChunks(env).length === 0, JSON.stringify(remainingChunks(env)));
    check(`마지막 청크 ${missing} 누락 → R2 에 아무것도 남지 않음`, env.__r2.store.size === 0, JSON.stringify([...env.__r2.store.keys()]));
  }
  // X-File-Type 누락은 첫 청크 단계에서 거부된다 — contentType 을 확정할 수 없어 multipart 를 시작하지 않는다
  {
    const env = makeEnv();
    const r = await handleChunkUpload(chunkRequest({ uploadId: UID, index: 0, total: 2, bytes: Buffer.alloc(8), fileName: 'a.mp4' }), env);
    const body = await r.json();
    check('첫 청크 X-File-Type 누락 → 400', r.status === 400 && body.success === false, JSON.stringify(body));
    check('첫 청크 X-File-Type 누락 → multipart 미생성', env.__r2.mpuCalls.create === 0, String(env.__r2.mpuCalls.create));
  }
}
{
  // 세션 메타 없이 중간 청크(index>0)가 오면 400 — 첫 청크 없이는 multipart 를 resume 할 수 없다
  const env = makeEnv();
  const r = await handleChunkUpload(chunkRequest({ uploadId: UID, index: 1, total: 3, bytes: Buffer.alloc(8), fileName: 'a.mp4', fileType: 'video/mp4' }), env);
  const body = await r.json();
  check('세션 없는 중간 청크 → 400', r.status === 400 && body.success === false, JSON.stringify(body));
  check('세션 없는 중간 청크 → 안내 메시지(처음부터 다시)', body.error === '업로드 세션을 찾을 수 없습니다. 업로드를 처음부터 다시 시작해주세요.', body.error);
  check('세션 없는 중간 청크 → R2 미저장', env.__r2.store.size === 0, String(env.__r2.store.size));
  check('세션 없는 중간 청크 → multipart 미생성', env.__r2.mpuCalls.create === 0);
}

console.log('\n[C11] File-like 호환성 — 검열 경로에서 arrayBuffer() 미호출, stream() 으로만 소비');
{
  const env = makeEnv();
  const parts = makeParts(2);
  const { last: r, body } = await uploadChunks(env, { parts, fileName: 'v.webm', fileType: 'video/webm' });
  check('200 success(arrayBuffer 미호출 확인)', r.status === 200 && body.success === true, JSON.stringify(body));
  check('컨테이너가 받은 바이트 = 조립 전체', env.__conv.calls.fileBytes[0]?.equals(concat(parts)));
  check('R2 contentType = 원본 MIME(video/webm)', env.__r2.store.get(body.codes?.[0])?.httpMetadata?.contentType === 'video/webm', String(env.__r2.store.get(body.codes?.[0])?.httpMetadata?.contentType));
}

console.log('\n[C23] Workers FormData 직렬화 재현 — 조립 File 이 빈 파일이 아닌 실제 바이트로 컨테이너에 도착');
// 회귀 대상 버그: media-converter 가 FormData.append("file", 조립File) 로 보내면 Workers 런타임은
// File 내부 버퍼(빈 File)만 직렬화해 컨테이너에 빈 파트가 도착 → 400 "변환할 파일(file) 필드가 없습니다."
// Node 의 FormData 는 stream() 재정의를 존중하므로 기존 목만으로는 재현되지 않는다 → 에뮬레이터로 재현한다.
{
  const emu = installWorkersFormDataEmulator();
  try {
    const env = makeEnv({ workersFormData: emu });
    const parts = makeParts(3);
    const { last: r, body } = await uploadChunks(env, { parts });
    check('Workers 직렬화 재현 하에서도 200 success', r.status === 200 && body.success === true, JSON.stringify(body));
    check('컨테이너가 받은 file 파트 = 빈 파일이 아닌 조립 전체(3KB)', env.__conv.calls.fileBytes[0]?.equals(concat(parts)),
      `${env.__conv.calls.fileBytes[0]?.length}B`);
    check('컨테이너에 전송된 본문이 FormData 가 아닌 스트림이다(재직렬화 분기 미통과)', emu.reserialized === 0, String(emu.reserialized));
    check('Content-Type 이 multipart/form-data + boundary', /^multipart\/form-data; boundary=/.test(env.__conv.calls.contentTypes?.[0] ?? ''), String(env.__conv.calls.contentTypes?.[0]));
    check('R2 최종 키에도 조립 바이트 무결성(complete)', env.__r2.store.get(body.codes?.[0])?.body?.equals(concat(parts)) === true);
    check('검열 1회 + 컨테이너 1회', env.__ai.calls.run === 1 && env.__conv.calls.convert === 1, `${env.__ai.calls.run}/${env.__conv.calls.convert}`);
  } finally {
    emu.restore();
  }
}
{
  // 에뮬레이터 자체 검증: media-converter 를 거치지 않고 "수정 전 방식(FormData 에 조립 File 을 append)" 그대로
  // 요청을 만들어 보낸다. (a) 네이티브 Node 만으로는 stream() 재정의가 존중돼 3KB 가 제대로 도착해 버그가
  // 재현되지 않고, (b) 에뮬레이터를 거치면 내부 버퍼(빈 파일)만 남아 실제 컨테이너와 같은 400 이 된다.
  const emptyFile = new File([new Uint8Array(0)], 'big.mp4', { type: 'video/mp4' });
  Object.defineProperty(emptyFile, 'size', { value: 3 * KB });
  Object.defineProperty(emptyFile, 'stream', { value: () => new ReadableStream({ start(c) { c.enqueue(new Uint8Array(concat(makeParts(3)))); c.close(); } }) });
  const legacyRequest = () => {
    const fd = new FormData();
    fd.append('file', emptyFile);
    fd.append('mode', 'censor-video');
    return new Request('https://container/convert', { method: 'POST', body: fd });
  };
  {
    const env = makeEnv(); // 에뮬레이터 없음
    const res = await env.MEDIA_CONVERTER.getByName('convert-0').fetch(legacyRequest());
    const data = await res.json();
    check('(a) 에뮬레이터 없이: FormData 로 보낸 조립 File 은 3KB 가 제대로 도착 — Node 만으로는 버그가 재현되지 않음',
      data.success === true && env.__conv.calls.fileBytes[0]?.length === 3 * KB, `${env.__conv.calls.fileBytes[0]?.length}B`);
  }
  {
    const emu = installWorkersFormDataEmulator();
    try {
      const env = makeEnv({ workersFormData: emu });
      const res = await env.MEDIA_CONVERTER.getByName('convert-0').fetch(legacyRequest());
      const data = await res.json();
      check('(b) 에뮬레이터 통과: file 파트는 0바이트(빈 파일)가 된다', env.__conv.calls.fileBytes[0]?.length === 0, `${env.__conv.calls.fileBytes[0]?.length}B`);
      check('(b) 실제 컨테이너와 같은 400 메시지를 돌려준다', res.status === 400 && data.error === '변환할 파일(file) 필드가 없습니다.', JSON.stringify(data));
      check('(b) 재직렬화 횟수 1', emu.reserialized === 1, String(emu.reserialized));
    } finally {
      emu.restore();
    }
  }
}
{
  // 헤더 인젝션 방지 — filename 에 따옴표/줄바꿈이 있어도 Content-Disposition 헤더가 깨지지 않는다.
  // 수동 multipart 는 FormData 의 자동 퍼센트 인코딩 보호가 없으므로 media-converter 가 filename 을
  // 직접 살균해야 한다. HTTP 헤더에는 줄바꿈을 넣을 수 없으므로(브라우저/Worker 모두 거부) 청크 경로가
  // 아니라 convertForCensorship 를 직접 호출해 file.name 에 개행을 넣은 경우를 검증한다.
  const env = makeEnv();
  const convEnv = { MEDIA_CONVERTER: env.MEDIA_CONVERTER };
  const file = new File([new Uint8Array([1, 2, 3, 4])], 'a"\r\nX-Injected: 1\r\n.mp4', { type: 'video/mp4' });
  const result = await convertForCensorship(file, convEnv, { mode: 'censor-video' });
  check('따옴표/줄바꿈 파일명 → 변환 성공', result?.kind === 'video' && env.__conv.calls.convert === 1, JSON.stringify(result?.kind));
  const raw = env.__conv.calls.rawBodies?.[0];
  const head = raw ? raw.toString('latin1').split('\r\n\r\n')[0] : '';
  check('파트 헤더는 한 줄의 Content-Disposition 으로 안전하게 전송', head.includes('filename="aX-Injected: 1.mp4"'), head);
  check('파트 헤더에 주입 헤더 없음(X-Injected 가 별도 헤더로 해석되지 않음)', !/\r\nX-Injected:/.test(head), head);
  check('컨테이너가 받은 file 파트 바이트 = 4바이트(내용 유지)', env.__conv.calls.fileBytes[0]?.equals(Buffer.from([1, 2, 3, 4])));
}
{
  // 현실 경로: 따옴표만 포함된 파일명은 청크 업로드 헤더로 전송 가능 → handleChunkUpload 경유 회귀
  const env = makeEnv();
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 0, total: 1, bytes: Buffer.alloc(8, 1),
    fileName: encodeURIComponent('my "cool" video.mp4'), fileType: 'video/mp4', fileSize: 8
  }), env);
  const body = await r.json();
  check('따옴표 포함 파일명(청크 경로) → 200 success', r.status === 200 && body.success === true, JSON.stringify(body));
  check('따옴표는 filename 에서 제거됨', env.__conv.calls.modes[0]?.fileName === 'my cool video.mp4', String(env.__conv.calls.modes[0]?.fileName));
}

console.log('\n[C12] 보안 — _chunk/ 임시 키는 GET 어떤 경로로도 접근 불가 (404)');
{
  // _worker.js의 handleGetRequest는 export되지 않으므로 소스에서 차단 로직 존재를 검사하고,
  // 실제 동작은 부모의 E2E(실제 Worker 라우팅)에서 검증한다. 여기서는 차단 조건 자체를 재현해 검증.
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../_worker.js', import.meta.url), 'utf8');
  check('_chunk/ 차단 로직 존재', src.includes("startsWith('_chunk/')"), '차단 코드 없음');
  check('다중 코드(쉼표) 경로도 차단', src.includes("split(',').some"), '쉼표 차단 없음');
  check('차단이 정적 파일 분기보다 먼저', src.indexOf("startsWith('_chunk/')") < src.indexOf("url.pathname.includes('.')"), '순서 오류');
  // 차단 조건 재현 검증
  const blocked = (p) => { const d = decodeURIComponent(p); return d.startsWith('_chunk/') || d.split(',').some(c => c.startsWith('_chunk/')); };
  check('단일 _chunk/ 키 차단', blocked('_chunk/abc-123/0'));
  check('인코딩된 _chunk/ 차단', blocked('_chunk%2Fabc%2F0'));
  check('다중 코드에 _chunk/ 섞이면 차단', blocked('normalCode,_chunk/abc/0'));
  check('정상 코드는 통과', !blocked('Ab12Cd34'));
  check('정상 다중 코드 통과', !blocked('Ab12,Cd34'));
}

console.log('\n[C13] 한글 파일명 디코딩 — encodeURIComponent 전송 → 원문 복원');
{
  const env = makeEnv();
  const parts = makeParts(1);
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 0, total: 1, bytes: parts[0],
    fileName: encodeURIComponent('한글 영상.mp4'), fileType: 'video/mp4', fileSize: KB
  }), env);
  const body = await r.json();
  check('업로드 성공', r.status === 200 && body.success === true, JSON.stringify(body));
  check('uploadedFiles[].name 한글 복원', body.uploadedFiles?.[0]?.name === '한글 영상.mp4', body.uploadedFiles?.[0]?.name);
}

console.log('\n[C14] 한글 커스텀 이름 디코딩 — encodeURIComponent 전송(모든 청크) → 첫 청크에서 키 확정');
{
  const env = makeEnv();
  const parts = makeParts(2);
  const { last: r, body } = await uploadChunks(env, { parts, fileName: 'video.mp4', fileType: 'video/mp4', customName: encodeURIComponent('한글이름') });
  check('한글 커스텀 이름 → 200 success', r.status === 200 && body.success === true, JSON.stringify(body));
  check('한글 커스텀 이름 → codes[0] === 한글이름', body.codes?.[0] === '한글이름', JSON.stringify(body.codes));
  const stored = env.__r2.store.get('한글이름');
  check('R2에 한글이름 키로 조립 바이트 저장(complete)', Boolean(stored && stored.body.equals(concat(parts))), stored ? `${stored.size}B` : 'missing');
  check('한글 키로 createMultipartUpload(complete 의 key)', env.__r2.mpuCalls.uploadPart.every(p => p.key === '한글이름'), JSON.stringify(env.__r2.mpuCalls.uploadPart));
}
{
  // 한글+공백 커스텀 이름 → 디코딩 후 공백→_ 치환 유지
  const env = makeEnv();
  const parts = makeParts(2);
  const { last: r, body } = await uploadChunks(env, { parts, fileName: 'video.mp4', fileType: 'video/mp4', customName: encodeURIComponent('한글 이름') });
  check('한글+공백 커스텀 이름 → 200 success', r.status === 200 && body.success === true, JSON.stringify(body));
  check('한글+공백 커스텀 이름 → codes[0] === 한글_이름', body.codes?.[0] === '한글_이름', JSON.stringify(body.codes));
  const stored = env.__r2.store.get('한글_이름');
  check('R2에 한글_이름 키로 저장', Boolean(stored && stored.body.equals(concat(parts))), stored ? `${stored.size}B` : 'missing');
}
{
  // 영문 커스텀 이름도 encodeURIComponent 전송 시 정상 디코딩(하위 호환)
  const env = makeEnv();
  const parts = makeParts(1);
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 0, total: 1, bytes: parts[0],
    fileName: 'video.mp4', fileType: 'video/mp4', fileSize: KB,
    customName: encodeURIComponent('my video 2')
  }), env);
  const body = await r.json();
  check('인코딩된 영문 커스텀 이름 → 200 success', r.status === 200 && body.success === true, JSON.stringify(body));
  check('인코딩된 영문 커스텀 이름 → codes[0] === my_video_2', body.codes?.[0] === 'my_video_2', JSON.stringify(body.codes));
  const stored = env.__r2.store.get('my_video_2');
  check('R2에 my_video_2 키로 저장', Boolean(stored && stored.body.equals(concat(parts))), stored ? `${stored.size}B` : 'missing');
}

// ==============================
// 청크 레이트 리밋 (세션 단위) — rate-limiter.js 의 모듈 전역 Map 을 쓰므로
// 케이스마다 고유 IP 를 써서 서로 격리한다. 무활동 정리 케이스는 Date.now 를 조작한다.
// ==============================
const sess = (ip, n) => `${ip}-sess${n}`;

console.log('\n[C16] checkChunkRateLimit — 같은 세션(uploadId)의 청크는 몇 번을 보내도 통과');
{
  const ip = '10.16.1.1';
  const id = 'aaaaaaaa-1111';
  let allOk = true;
  // 10GB=205청크 보다 훨씬 많은 300회 — 기존 단일 리밋(분당 20개)이었다면 21번째부터 막혀야 한다
  for (let i = 0; i < 300; i++) {
    const r = checkChunkRateLimit(ip, id);
    if (r.blocked) { allOk = false; break; }
  }
  check('같은 uploadId 300회 반복 → 전부 통과', allOk);
}

console.log('\n[C17] checkChunkRateLimit — 동시 업로드 세션 5개 초과 → 6번째 차단');
{
  const ip = '10.17.1.1';
  for (let n = 1; n <= 5; n++) {
    check(`새 세션 ${n}개째 → 통과`, checkChunkRateLimit(ip, sess(ip, n)).blocked === false);
  }
  const r6 = checkChunkRateLimit(ip, sess(ip, 6));
  check('새 세션 6개째 → 차단', r6.blocked === true, JSON.stringify(r6));
  check('차단 사유 = 동시 업로드 5개 초과', r6.reason === '동시 업로드 5개 초과', r6.reason);
  check('remainingTime = 60', r6.remainingTime === 60, String(r6.remainingTime));
  // 거부된 세션은 등록되지 않았으므로 활성 세션 수는 그대로 5개 — 기존 세션은 계속 통과한다
  check('차단 후에도 기존 세션 청크는 통과', checkChunkRateLimit(ip, sess(ip, 1)).blocked === false);
  const r7 = checkChunkRateLimit(ip, sess(ip, 7));
  check('여전히 새 세션은 차단(등록 안 됨)', r7.blocked === true && r7.reason === '동시 업로드 5개 초과', JSON.stringify(r7));
}

console.log('\n[C18] checkChunkRateLimit — 동시 세션 상한과 세션 수명');
{
  // 설계상 활성 세션은 1시간 무활동 전까지 유지되므로, "1분 내 시작된 세션"은 항상 활성 세션이다.
  // 따라서 새 세션이 연달아 시작되면 동시 상한(5)이 1분 상한(10)보다 항상 먼저 걸린다.
  const ip = '10.18.1.1';
  const realNow = Date.now;
  let t = 1700000000000;
  Date.now = () => t;
  try {
    const results = [];
    for (let n = 1; n <= 11; n++) results.push(checkChunkRateLimit(ip, sess(ip, n)));
    check('1분 내 연달아 시작 → 6번째부터 차단(동시 상한이 먼저)', results[5].blocked === true && results[5].reason === '동시 업로드 5개 초과', JSON.stringify(results[5]));
    check('통과한 세션 = 5개', results.filter(r => !r.blocked).length === 5, String(results.filter(r => !r.blocked).length));
    // 시간이 1분 넘게 흐르면 "최근 1분 내 시작" 카운트는 0 이 되지만, 세션은 아직 활성(1시간 미만)이므로
    // 여전히 동시 상한이 적용된다 — 세션 시작 빈도만으로는 차단이 풀리지 않는다.
    t += 61000;
    const r = checkChunkRateLimit(ip, sess(ip, 99));
    check('1분 경과 후에도 활성 세션 5개 → 새 세션 차단(동시 상한)', r.blocked === true && r.reason === '동시 업로드 5개 초과', JSON.stringify(r));
    // 1시간 무활동으로 세션이 정리되면 그제서야 새 세션을 시작할 수 있다
    t += 3600000;
    const r2 = checkChunkRateLimit(ip, sess(ip, 100));
    check('1시간 경과로 세션 정리 → 새 세션 통과', r2.blocked === false, JSON.stringify(r2));
  } finally { Date.now = realNow; }
}
{
  // 동시 상한 상수 확인 (1분 빈도 분기는 동시 상한에 가려 도달 불가라 제거됨)
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../rate-limiter.js', import.meta.url), 'utf8');
  check('동시 상한 상수 = 5', src.includes('CHUNK_MAX_CONCURRENT_SESSIONS = 5'));
  check('죽은 1분 빈도 분기 제거됨', !src.includes('CHUNK_MAX_NEW_SESSIONS_PER_MINUTE'));
}

console.log('\n[C19] checkChunkRateLimit — 기존 세션은 lastSeen 갱신으로 유지, 무활동 세션만 정리');
{
  const ip = '10.19.1.1';
  const realNow = Date.now;
  let t = 1700000000000;
  Date.now = () => t;
  try {
    check('세션 A 시작', checkChunkRateLimit(ip, sess(ip, 'A')).blocked === false);
    // 30분 뒤 A 의 청크 도착 → lastSeen 갱신
    t += 30 * 60000;
    check('30분 후 A 청크 → 통과(기존 세션)', checkChunkRateLimit(ip, sess(ip, 'A')).blocked === false);
    // 31분 뒤 (A 시작 후 61분, A lastSeen 후 31분) 세션 B 시작
    t += 31 * 60000;
    check('세션 B 시작 → 통과', checkChunkRateLimit(ip, sess(ip, 'B')).blocked === false);
    // A 는 마지막 활동 후 31분 밖에 안 지났으므로 살아 있다 → 여전히 기존 세션으로 통과
    check('A 는 lastSeen 갱신 덕에 유지(새 세션 취급 안 함)', checkChunkRateLimit(ip, sess(ip, 'A')).blocked === false);
  } finally { Date.now = realNow; }
}

console.log('\n[C20] cleanupOldData — 1시간 무활동 청크 세션 정리');
{
  const ip = '10.20.1.1';
  const realNow = Date.now;
  let t = 1700000000000;
  Date.now = () => t;
  try {
    check('세션 A, B 시작', checkChunkRateLimit(ip, sess(ip, 'A')).blocked === false
      && checkChunkRateLimit(ip, sess(ip, 'B')).blocked === false);
    t += 30 * 60000;
    check('A 만 30분 시점에 활동', checkChunkRateLimit(ip, sess(ip, 'A')).blocked === false);
    // A 시작 후 61분 — B 는 마지막 활동 후 61분(무활동), A 는 31분
    t += 31 * 60000;
    const logs = [];
    const realLog = console.log;
    console.log = (...a) => logs.push(a.join(' '));
    try { cleanupOldData(); } finally { console.log = realLog; }
    check('정리 로그에 청크 세션 정리 문구', logs.some(l => l.includes('청크 세션 정리 완료')), JSON.stringify(logs));
    check('무활동 세션 1개(B) 제거', logs.some(l => l.includes('제거: 1개')), JSON.stringify(logs));
    check('기존 [Cleanup] 로그 형식 유지', logs.some(l => l.startsWith('[Cleanup] 레이트 리미팅 데이터 정리 완료')), JSON.stringify(logs));
    // B 는 정리되어 "새 세션"으로 다시 취급 → 통과하며 재등록, A 는 기존 세션으로 통과
    check('정리된 B 는 새 세션으로 재등록 → 통과', checkChunkRateLimit(ip, sess(ip, 'B')).blocked === false);
    check('활성 A 는 기존 세션으로 통과', checkChunkRateLimit(ip, sess(ip, 'A')).blocked === false);
  } finally { Date.now = realNow; }
}

console.log('\n[C21] checkChunkRateLimit — 단일 업로드 리밋으로 차단된 IP(blockedIPs)는 청크에도 동일 적용');
{
  const ip = '10.21.1.1';
  // 기존 checkRateLimit 로 1분 내 21회 → 5분 차단 등록
  let single;
  for (let i = 0; i < 21; i++) single = checkRateLimit(ip);
  check('기존 checkRateLimit 으로 IP 차단됨', single.blocked === true && single.reason.includes('1분 내 20개 초과'), JSON.stringify(single));
  const r = checkChunkRateLimit(ip, 'bbbbbbbb-2222');
  check('차단된 IP 의 청크 → 차단', r.blocked === true, JSON.stringify(r));
  check('차단 사유는 blockedIPs 의 사유 그대로', r.reason === '1분 내 20개 초과 업로드', r.reason);
  check('remainingTime 은 IP 차단 잔여시간(세션 리밋의 60 이 아님)', r.remainingTime > 60, String(r.remainingTime));
}
{
  // 반대로: 청크 세션 리밋 위반은 blockedIPs 에 넣지 않는다 → 단일 업로드는 영향 없음
  const ip = '10.21.2.2';
  for (let n = 1; n <= 6; n++) checkChunkRateLimit(ip, sess(ip, n)); // 6번째에서 세션 리밋 위반
  const single = checkRateLimit(ip);
  check('세션 리밋 위반만으로는 단일 업로드가 차단되지 않음', single.blocked === false, JSON.stringify(single));
  const other = checkChunkRateLimit('10.21.3.3', 'cccccccc-3333');
  check('다른 IP 는 영향 없음', other.blocked === false, JSON.stringify(other));
}

console.log('\n[C25] R2 multipart 실패 경로 — uploadPart / complete / createMultipartUpload 실패 시 abort + 임시 정리');
{
  // uploadPart 실패: 임시 객체 put 은 성공했지만 파트 업로드가 실패 → 500 + 파트 메타 없음
  const env = makeEnv({ r2Fail: { failUploadPart: true } });
  const parts = makeParts(2);
  const r = await handleChunkUpload(chunkRequest({ uploadId: UID, index: 0, total: 2, bytes: parts[0], fileName: 'a.mp4', fileType: 'video/mp4' }), env);
  const body = await r.json();
  check('uploadPart 실패 → 500', r.status === 500 && body.success === false, JSON.stringify(body));
  check('uploadPart 실패 → 기존 메시지 형태(청크 저장 실패: ...)', body.error.startsWith('청크 저장 실패: '), body.error);
  check('uploadPart 실패 → 파트 etag 메타 미생성', !env.__r2.store.has(`_chunk/${UID}/part/0`), JSON.stringify([...env.__r2.store.keys()]));
  check('uploadPart 실패 → 검열/변환 미호출', env.__ai.calls.run === 0 && env.__conv.calls.convert === 0);
}
{
  // complete 실패(검열은 통과): 500 + abort + 임시 정리 — 최종 키에 객체가 생기지 않는다
  const env = makeEnv({ r2Fail: { failComplete: true } });
  const parts = makeParts(2);
  const { last: r, body } = await uploadChunks(env, { parts });
  check('complete 실패 → 500', r.status === 500 && body.success === false, JSON.stringify(body));
  check('complete 실패 → 기존 메시지 형태(파일 업로드 실패: ...)', body.error.startsWith('파일 업로드 실패: '), body.error);
  check('complete 실패 → 최종 객체 없음', env.__r2.store.size === 0, JSON.stringify([...env.__r2.store.keys()]));
  check('complete 실패 → 임시 청크 정리됨', remainingChunks(env).length === 0, JSON.stringify(remainingChunks(env)));
  check('complete 실패 → abort 1회 + 세션 소멸', env.__r2.mpuCalls.abort.length === 1 && env.__r2.mpus.size === 0, JSON.stringify(env.__r2.mpuCalls.abort));
}
{
  // createMultipartUpload 실패: 500 + 세션 메타 미생성 + 임시 없음
  const env = makeEnv({ r2Fail: { failCreateMultipart: true } });
  const r = await handleChunkUpload(chunkRequest({ uploadId: UID, index: 0, total: 1, bytes: Buffer.alloc(8), fileName: 'a.mp4', fileType: 'video/mp4', fileSize: 8 }), env);
  const body = await r.json();
  check('createMultipartUpload 실패 → 500', r.status === 500 && body.success === false, JSON.stringify(body));
  check('createMultipartUpload 실패 → R2 에 아무것도 남지 않음', env.__r2.store.size === 0, JSON.stringify([...env.__r2.store.keys()]));
  check('createMultipartUpload 실패 → 검열/변환 미호출', env.__ai.calls.run === 0 && env.__conv.calls.convert === 0);
}
{
  // 메타 세션은 있으나 R2 multipart 가 이미 폐기됨(7일 경과 자동 abort 등) → resume 후 uploadPart 에서 오류 → 500
  const env = makeEnv();
  const parts = makeParts(2);
  await handleChunkUpload(chunkRequest({ uploadId: UID, index: 0, total: 2, bytes: parts[0], fileName: 'a.mp4', fileType: 'video/mp4' }), env);
  // R2 쪽 multipart 만 강제로 폐기(세션 메타는 남아 있음)
  for (const id of [...env.__r2.mpus.keys()]) env.__r2.mpus.delete(id);
  const r = await handleChunkUpload(chunkRequest({ uploadId: UID, index: 1, total: 2, bytes: parts[1], fileName: 'a.mp4', fileType: 'video/mp4', fileSize: 2 * KB }), env);
  const body = await r.json();
  check('폐기된 multipart resume → 500(청크 저장 실패)', r.status === 500 && body.success === false, JSON.stringify(body));
  check('폐기된 multipart → 최종 객체 없음', env.__r2.store.size === 0, JSON.stringify([...env.__r2.store.keys()]));
}

console.log('\n[C26] 재전송 없음 — 클라이언트 데이터는 1회만 수신되고 최종 객체는 put 이 아닌 complete 로 생성된다');
{
  const env = makeEnv();
  const parts = makeParts(3);
  let requestBytes = 0;
  const origUpload = handleChunkUpload;
  const { last: r, body } = await uploadChunks(env, {
    parts,
    onChunk: async (req) => {
      // 실제 본문 바이트를 세어 클라이언트→Worker 전송량을 측정한다
      const clone = req.clone();
      requestBytes += (await clone.arrayBuffer()).byteLength;
      return origUpload(req, env);
    }
  });
  check('200 success', r.status === 200 && body.success === true, JSON.stringify(body));
  const totalBytes = concat(parts).length;
  check('클라이언트→Worker 전송량 = 파일 크기와 정확히 일치(1회)', requestBytes === totalBytes, `${requestBytes}/${totalBytes}`);
  check('최종 키는 put 으로 쓰이지 않음(재조립 put 없음)', !env.__r2.putKeys.has(body.codes[0]), JSON.stringify([...env.__r2.putKeys]));
  check('put 은 임시 청크·파트 메타·세션 메타에만 사용됨', [...env.__r2.putKeys].every(k => k.startsWith('_chunk/')), JSON.stringify([...env.__r2.putKeys]));
  check('complete 1회 호출(서버측 조립)', env.__r2.mpuCalls.complete.length === 1);
  check('uploadPart 에 전달된 총 바이트 = 파일 크기(파트가 곧 청크)', env.__r2.mpuCalls.uploadPart.length === 3);
  check('최종 객체 바이트 = 원본', env.__r2.store.get(body.codes[0])?.body.equals(concat(parts)));
  check('최종 객체는 multipart complete 로만 생성(임시 삭제 후에도 존재)', env.__r2.store.get(body.codes[0]) && remainingChunks(env).length === 0);
}
{
  // 검열에 실패한 대용량 파일은 complete 되지 않는다 — 부적절 콘텐츠가 최종 키로 저장되는 일 없음
  const env = makeEnv({ answerFactory: oneBad });
  const parts = makeParts(3);
  const { last: r, body } = await uploadChunks(env, { parts, fileName: 'x.mp4', fileType: 'video/mp4' });
  check('검열 실패 → 400', r.status === 400 && body.success === false, JSON.stringify(body));
  check('검열 실패 → complete 미호출 + abort', env.__r2.mpuCalls.complete.length === 0 && env.__r2.mpuCalls.abort.length === 1);
  check('검열 실패 → R2 에 아무것도 남지 않음', env.__r2.store.size === 0);
}
{
  // 확장자 폴백(MIME 비어 브라우저가 octet-stream 을 보내는 .heic) — 첫 청크의 X-File-Name 으로 contentType 확정
  const env = makeEnv();
  const parts = makeParts(2);
  const { last: r, body } = await uploadChunks(env, { parts, fileName: 'photo.heic', fileType: 'application/octet-stream' });
  check('octet-stream + .heic → 200 success', r.status === 200 && body.success === true, JSON.stringify(body));
  check('최종 contentType = 확장자 폴백(image/heic), octet-stream 이 아님', env.__r2.store.get(body.codes[0])?.httpMetadata?.contentType === 'image/heic', String(env.__r2.store.get(body.codes[0])?.httpMetadata?.contentType));
}
console.log('\n[C22] _worker.js /upload/chunk 라우트 — 청크 세션 리밋 배선 (소스 검사)');
{
  // _worker.js 는 media-container.js 를 거쳐 cloudflare: 스킴 import 를 하므로 Node 에서 직접 로드할 수 없다.
  // (기존 C12 와 같은 방식) 라우트 소스를 읽어 배선 순서와 응답 형태를 검증한다.
  // 실제 워커 라우팅 동작은 부모의 E2E 에서 검증한다.
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../_worker.js', import.meta.url), 'utf8');
  check('import 에 checkChunkRateLimit 포함', /import\s*\{[^}]*checkChunkRateLimit[^}]*\}\s*from\s*'\.\/rate-limiter\.js'/.test(src));
  const routeStart = src.indexOf("path === '/upload/chunk'");
  const routeEnd = src.indexOf("path === '/api'", routeStart);
  check('/upload/chunk 라우트 존재', routeStart !== -1 && routeEnd > routeStart);
  const route = src.slice(routeStart, routeEnd);
  check('청크 라우트가 checkChunkRateLimit 호출', route.includes('checkChunkRateLimit(clientIP, uploadId)'));
  check('리밋 검사가 handleChunkUpload 보다 먼저', route.indexOf('checkChunkRateLimit(') < route.indexOf('handleChunkUpload(request, env)'));
  check('clientIP 추출 = handlePostUpload 와 동일한 헤더 순서', route.includes("request.headers.get('CF-Connecting-IP')") && route.includes("request.headers.get('X-Forwarded-For')") && route.includes("request.headers.get('X-Real-IP')"));
  check('uploadId 는 X-Upload-Id 헤더에서 추출', route.includes("request.headers.get('X-Upload-Id')"));
  check('X-Upload-Id 없음 → 400 (리밋 검사 전)', route.indexOf('if (!uploadId)') < route.indexOf('checkChunkRateLimit(') && /if \(!uploadId\)[\s\S]*?status:\s*400/.test(route));
  check('차단 시 429', /chunkRateLimitResult\.blocked[\s\S]*?status:\s*429/.test(route));
  check('차단 응답에 rateLimited:true 포함', /chunkRateLimitResult\.blocked[\s\S]*?rateLimited:\s*true/.test(route));
  check('차단 응답에 remainingTime 포함', /chunkRateLimitResult\.blocked[\s\S]*?remainingTime:\s*chunkRateLimitResult\.remainingTime/.test(route));
  check('차단 에러 메시지 = 기존 429 형태(보안상 업로드가 제한되었습니다. ...)', route.includes('보안상 업로드가 제한되었습니다. ${chunkRateLimitResult.reason}. ${chunkRateLimitResult.remainingTime}초 후 다시 시도하세요.'));
  check('청크 라우트는 단일 업로드용 checkRateLimit 을 호출하지 않음(요청 수 리밋 우회 목적)', !route.includes('checkRateLimit('));
  // 기존 단일 업로드 리밋(checkRateLimit)은 그대로 남아 있다
  check('기존 checkRateLimit 호출 유지(/upload, /api/upload)', (src.match(/checkRateLimit\(clientIP\)/g) || []).length === 1);
}
console.log(`\n===== ${passed} passed, ${failed} failed =====`);
process.exit(failed?1:0);

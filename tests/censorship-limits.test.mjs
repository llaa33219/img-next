// clef-omni 하드캡 재검증 경계 테스트 — 변환 컨테이너(env.MEDIA_CONVERTER)가 돌려준 파트 기준
// 서버가 targetBytes(이미지 3MiB / 영상 14MiB)를 보장하지만, Worker는 모델 하드캡(4MiB/16MiB·60초)을 다시 확인한다.
import { handleVideoCensorship, handleImageCensorship } from '../censorship.js';

const CATS = ['nudity','partial_nudity','violence','gore','drugs','hate',
              'harassment','self_harm','illegal','spam','child_exploitation','extremist'];
const allFalse = () => Object.fromEntries([...CATS, 'real_person_body', 'only_known_public_figures'].map(c=>[c,{type:'noul',noul:0.02}]));

let passed=0, failed=0;
const check=(n,c,e='')=>{ c?(passed++,console.log('  PASS  '+n)):(failed++,console.log('  FAIL  '+n+' '+e)); };

const MiB = 1024 * 1024;
const IMAGE_MAX = 4 * MiB;
const VIDEO_MAX = 16 * MiB;
const VIDEO_MAX_SEC = 60;

// 정확히 n바이트에 해당하는 base64 문자열 (패딩 포함 — 실제 인코더 출력과 동일한 형태)
function b64OfBytes(n) {
  return Buffer.alloc(n, 0x41).toString('base64');
}

// 컨테이너 변환 목 — 계약 형태 그대로 응답. 실제 globalThis.fetch는 건드리지 않는다.
function mockEnv(partsFn, { kind = 'video', failWith } = {}) {
  const calls = { convert: 0, model: 0, lastForm: null };
  const env = {
    AI: { run: async () => { calls.model++; return { model:'clef-omni', answers: allFalse(), usage:{input_tokens:1,output_tokens:1} }; } },
    MEDIA_CONVERTER: {
      getByName: (name) => ({
        fetch: async (req) => {
          calls.convert++;
          calls.lastForm = await req.formData();
          if (failWith) return Response.json({ success:false, error: failWith, code: 'convert_failed' }, { status: 400 });
          const parts = partsFn();
          return Response.json({ success:true, kind, mimeType: parts[0].mimeType, duration: 10, width: 1, height: 1, parts });
        }
      })
    },
    __calls: calls
  };
  return env;
}

const imagePart = (b64, mimeType = 'image/png') => ({ base64: b64, mimeType, duration: 0, bytes: Buffer.from(b64, 'base64').length });
const videoPart = (b64, duration = 30, mimeType = 'video/mp4') => ({ base64: b64, mimeType, duration, bytes: Buffer.from(b64, 'base64').length });
const fileOf = (bytes, type, name) => new File([new Uint8Array(bytes)], name, { type });

console.log('\n[14] 영상 60초 경계 — 컨테이너가 돌려준 파트 duration 기준');
{
  // 길이 판단은 컨테이너 파트의 duration으로 한다 (Worker는 MP4 파싱을 하지 않는다)
  const short = mockEnv(() => [videoPart(b64OfBytes(1024), 5)]);
  const r = await handleVideoCensorship(fileOf(4096, 'video/mp4', 's.mp4'), short);
  check('5초 파트 → 통과', r.ok===true, JSON.stringify(r));
  check('컨테이너 1회 + 모델 1회', short.__calls.convert===1 && short.__calls.model===1, `${short.__calls.convert}/${short.__calls.model}`);
}
{
  const exact = mockEnv(() => [videoPart(b64OfBytes(1024), VIDEO_MAX_SEC)]);
  const r = await handleVideoCensorship(fileOf(4096, 'video/mp4', 'e.mp4'), exact);
  check('정확히 60초 파트 → 통과', r.ok===true, JSON.stringify(r));
}
{
  // Worker는 길이를 미리 알지 못한다 — 원본이 아무리 길어도 파트가 규격이면 통과
  const long = mockEnv(() => [videoPart(b64OfBytes(1024), 50), videoPart(b64OfBytes(1024), 45)]);
  const r = await handleVideoCensorship(fileOf(8192, 'video/mp4', 'l.mp4'), long);
  check('긴 영상(파트 2개, 각 50/45초) → 거부 아닌 통과', r.ok===true, JSON.stringify(r));
}
{
  const over = mockEnv(() => [videoPart(b64OfBytes(1024), 40), videoPart(b64OfBytes(1024), VIDEO_MAX_SEC + 0.5)]);
  const r = await handleVideoCensorship(fileOf(8192, 'video/mp4', 'o.mp4'), over);
  check('60.5초 파트 포함 → 거부(fail-closed)', r.ok===false, JSON.stringify(r));
  const b = JSON.parse(await r.response.text());
  check('60초 초과 안내', b.error.includes('60초'), b.error);
  check('모델 미호출', over.__calls.model===0, String(over.__calls.model));
}
{
  const failing = mockEnv(() => [videoPart(b64OfBytes(1024), 30)], { failWith: '영상을 디코딩할 수 없습니다.' });
  const r = await handleVideoCensorship(fileOf(8192, 'video/mp4', 'f.mp4'), failing);
  check('변환 실패 시에만 거부', r.ok===false);
  const b = JSON.parse(await r.response.text());
  check('서버 에러 메시지 전달', b.error.includes('디코딩할 수 없습니다'), b.error);
  check('status 400', r.response.status===400);
}

console.log('\n[15] base64 크기 경계 — 정확한 디코딩 바이트 계산 (패딩 반영)');
{
  // 4MiB + 1바이트 → 하드캡 초과 거부 (서버가 target을 어긴 경우를 Worker가 걸러낸다)
  const env = mockEnv(() => [imagePart(b64OfBytes(IMAGE_MAX + 1), 'image/jpeg')], { kind: 'image' });
  const r = await handleImageCensorship(fileOf(64, 'image/jpeg', 'big.jpg'), env);
  check('4MiB+1B → 거부', r.ok===false, JSON.stringify(r));
  if (!r.ok) { const b=JSON.parse(await r.response.text()); check('용량 초과 메시지', b.error.includes('용량'), b.error); }
  check('모델 미호출', env.__calls.model===0);
}
{
  // 정확히 4MiB → 통과 (경계 포함)
  const env = mockEnv(() => [imagePart(b64OfBytes(IMAGE_MAX), 'image/png')], { kind: 'image' });
  const r = await handleImageCensorship(fileOf(64, 'image/png', 'exact.png'), env);
  check('정확히 4MiB → 통과', r.ok===true, JSON.stringify(r));
}
{
  // 4MiB − 1바이트: base64 패딩 '==' — 패딩 공식이 틀리면 여기서 걸림
  const env = mockEnv(() => [imagePart(b64OfBytes(IMAGE_MAX - 1), 'image/webp')], { kind: 'image' });
  const r = await handleImageCensorship(fileOf(64, 'image/webp', 'ok.webp'), env);
  check('4MiB−1B (패딩 "==") → 통과', r.ok===true, JSON.stringify(r));
}
{
  // 4MiB − 2바이트: base64 패딩 '='
  const env = mockEnv(() => [imagePart(b64OfBytes(IMAGE_MAX - 2), 'image/png')], { kind: 'image' });
  const r = await handleImageCensorship(fileOf(64, 'image/png', 'ok2.png'), env);
  check('4MiB−2B (패딩 "=") → 통과', r.ok===true, JSON.stringify(r));
}

console.log('\n[15b] 영상 파트 16MiB 경계');
{
  const env = mockEnv(() => [videoPart(b64OfBytes(VIDEO_MAX), 30)]);
  const r = await handleVideoCensorship(fileOf(64, 'video/mp4', 'v.mp4'), env);
  check('정확히 16MiB → 통과', r.ok===true, JSON.stringify(r));
}
{
  const env = mockEnv(() => [videoPart(b64OfBytes(1024), 10), videoPart(b64OfBytes(VIDEO_MAX + 1), 10)]);
  const r = await handleVideoCensorship(fileOf(64, 'video/mp4', 'v.mp4'), env);
  check('16MiB+1B 파트 포함 → 거부', r.ok===false, JSON.stringify(r));
  const b = JSON.parse(await r.response.text());
  check('용량 제한 안내', b.error.includes('용량 제한'), b.error);
}

console.log('\n[15c] 계약 위반 응답 → 모델에 넘기지 않고 거부');
{
  const bad = mockEnv(() => [videoPart(b64OfBytes(1024), 30)]);
  bad.MEDIA_CONVERTER.getByName = () => ({ fetch: async () => Response.json({ success:true, kind:'video', mimeType:'video/mp4', parts: [{ base64:'QUJD', mimeType:'video/mp4', duration:30 }] }) });
  const r = await handleVideoCensorship(fileOf(64, 'video/mp4', 'v.mp4'), bad);
  check('bytes 누락 → 거부', r.ok===false, JSON.stringify(r));
  check('모델 미호출', bad.__calls.model===0);
}
{
  const http500 = mockEnv(() => [videoPart(b64OfBytes(1024), 30)]);
  http500.MEDIA_CONVERTER.getByName = () => ({ fetch: async () => new Response('internal error', { status: 500 }) });
  const r = await handleVideoCensorship(fileOf(64, 'video/mp4', 'v.mp4'), http500);
  check('HTTP 500 (JSON 아님) → 거부', r.ok===false, JSON.stringify(r));
  const b = JSON.parse(await r.response.text());
  check('상태코드 포함 일반 메시지', b.error.includes('500'), b.error);
}
{
  const status413 = mockEnv(() => [videoPart(b64OfBytes(1024), 30)]);
  status413.MEDIA_CONVERTER.getByName = () => ({ fetch: async () => new Response(null, { status: 413 }) });
  const r = await handleVideoCensorship(fileOf(64, 'video/mp4', 'v.mp4'), status413);
  check('HTTP 413 (본문 없음) → 거부', r.ok===false, JSON.stringify(r));
  const b = JSON.parse(await r.response.text());
  check('413 포함 일반 메시지', b.error.includes('413'), b.error);
}

console.log('\n[15d] 서버에 전달되는 변환 파라미터');
{
  const env = mockEnv(() => [videoPart(b64OfBytes(1024), 30)]);
  await handleVideoCensorship(fileOf(64, 'video/mp4', 'v.mp4'), env);
  const f = env.__calls.lastForm;
  check('mode=censor-video', f.get('mode')==='censor-video', String(f.get('mode')));
  check('targetBytes=14680064(14MiB)', f.get('targetBytes')==='14680064', String(f.get('targetBytes')));
  check('maxSeconds=50', f.get('maxSeconds')==='50', String(f.get('maxSeconds')));
  check('file 필드 원본 그대로', f.get('file') instanceof File && f.get('file').name==='v.mp4' && f.get('file').size===64);
}
{
  const env = mockEnv(() => [imagePart(b64OfBytes(1024))], { kind: 'image' });
  await handleImageCensorship(fileOf(64, 'image/heic', 'p.heic'), env);
  const f = env.__calls.lastForm;
  check('mode=censor-image', f.get('mode')==='censor-image', String(f.get('mode')));
  check('targetBytes=3145728(3MiB)', f.get('targetBytes')==='3145728', String(f.get('targetBytes')));
  check('maxSeconds 미전송', f.get('maxSeconds')===null, String(f.get('maxSeconds')));
}

console.log(`\n===== ${passed} passed, ${failed} failed =====`);
process.exit(failed?1:0);

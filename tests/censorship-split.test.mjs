// 60초 초과 영상을 거부하지 않고 컨테이너가 분할한 파트로 검열하는지 검증
// "분할"은 이제 변환 컨테이너(env.MEDIA_CONVERTER)가 돌려주는 MP4 파트 배열이다.
import { handleVideoCensorship } from '../censorship.js';

const CATS = ['nudity','partial_nudity','violence','gore','drugs','hate',
              'harassment','self_harm','illegal','spam','child_exploitation','extremist'];
const allFalse = () => Object.fromEntries([...CATS, 'real_person_body', 'only_known_public_figures'].map(c=>[c,{type:'noul',noul:0.02}]));
const oneBad  = () => ({...allFalse(), nudity:{type:'noul',noul:0.95}});

let passed=0, failed=0;
const check=(n,c,e='')=>{ c?(passed++,console.log('  PASS  '+n)):(failed++,console.log('  FAIL  '+n+' '+e)); };

const MiB = 1024 * 1024;

// k번째 파트 (내용은 'PART<k>' — 어느 파트가 선택됐는지 식별용)
function part(k, duration = 30, bytes = 1024) {
  // 내용 = 'PART<k>' + 0x41 패딩 → 디코딩해서 어느 파트가 선택됐는지 식별
  const buf = Buffer.alloc(bytes, 0x41);
  buf.write(`PART${k}`, 0, 'ascii');
  const b64 = buf.toString('base64');
  return { base64: b64, mimeType: 'video/mp4', duration, bytes, __k: k };
}
// 파트 배열 → 계약 응답 (식별자는 별도 맵으로 유지; 응답 본문에는 포함하지 않는다)
function response(parts, extra = {}) {
  const clean = parts.map(({ __k, ...p }) => { void __k; return p; });
  return Response.json({ success: true, kind: 'video', mimeType: 'video/mp4', duration: parts.reduce((s, p) => s + p.duration, 0), width: 1280, height: 720, parts: clean, ...extra });
}
const decode = (dataUrl) => Buffer.from(dataUrl.split(',')[1], 'base64').toString('ascii').replace(/A+$/, '');
const selectedK = (env) => env.__calls.modelBody.videos.map(u => decode(u));

function makeEnv(answerFactory = allFalse, { partsFn, failWith, httpStatus } = {}) {
  const calls = { convert: 0, model: 0, modelBody: null, names: [] };
  const env = {
    AI: { run: async (m, b) => { calls.model++; calls.modelBody = b;
      return { model:'clef-omni', answers: answerFactory(), usage:{input_tokens:1,output_tokens:1} }; } },
    MEDIA_CONVERTER: {
      getByName: (name) => ({ fetch: async (req) => {
        calls.convert++; calls.names.push(name);
        await req.formData();
        if (httpStatus) return new Response(null, { status: httpStatus });
        if (failWith) return Response.json({ success: false, error: failWith, code: 'convert_failed' }, { status: 400 });
        return response(partsFn());
      } })
    },
    __calls: calls
  };
  return env;
}
const mp4 = (bytes = 4096) => new File([new Uint8Array(bytes)], 'v.mp4', { type: 'video/mp4' });
// 기존 균등 샘플링 공식 그대로 (1-based 파트 번호 기대값)
const expectedPick = (n) => n <= 2 ? Array.from({ length: n }, (_, i) => i + 1)
  : Array.from({ length: 2 }, (_, i) => Math.round((i * (n - 1)) / (2 - 1)) + 1);

console.log('\n[16] 60초 이하 영상 → 파트 1개 그대로 검열');
{
  const env = makeEnv(allFalse, { partsFn: () => [part(1, 30)] });
  const r = await handleVideoCensorship(mp4(), env);
  check('ok=true', r.ok===true, JSON.stringify(r));
  check('컨테이너 변환 1회', env.__calls.convert===1, `convert=${env.__calls.convert}`);
  check('videos 1개', env.__calls.modelBody?.videos?.length===1);
  check('data:video/mp4 형태', String(env.__calls.modelBody?.videos?.[0]).startsWith('data:video/mp4;base64,'));
}

console.log('\n[17] 긴 영상 → 거부하지 않고 분할 파트로 검열 (videos ≤ 2)');
{
  const env = makeEnv(allFalse, { partsFn: () => [part(1, 50), part(2, 50), part(3, 45)] });
  const r = await handleVideoCensorship(mp4(9 * MiB), env);
  check('ok=true (거부 아님)', r.ok===true, JSON.stringify(r));
  check('컨테이너 변환 1회', env.__calls.convert===1, `convert=${env.__calls.convert}`);
  check('videos 최대 2개', env.__calls.modelBody?.videos?.length===2, `n=${env.__calls.modelBody?.videos?.length}`);
}

console.log('\n[18] 분할된 구간에서 부적절 콘텐츠 → 거부');
{
  const env = makeEnv(oneBad, { partsFn: () => [part(1, 50), part(2, 50), part(3, 45)] });
  const r = await handleVideoCensorship(mp4(), env);
  check('ok=false', r.ok===false);
  const b = JSON.parse(await r.response.text());
  check('성적/노출 사유', b.error.includes('성적/노출'), b.error);
  check('status 400', r.response.status===400);
}

console.log('\n[19] 파트가 2개 이하면 그대로 전달');
{
  const env = makeEnv(allFalse, { partsFn: () => [part(1, 50), part(2, 50)] });
  await handleVideoCensorship(mp4(), env);
  check('videos 2개', env.__calls.modelBody?.videos?.length===2, `n=${env.__calls.modelBody?.videos?.length}`);
  check('파트 순서 보존(PART1, PART2)', selectedK(env).join(',')==='PART1,PART2', selectedK(env).join(','));
}
{
  const env = makeEnv(allFalse, { partsFn: () => [part(1, 50)] });
  await handleVideoCensorship(mp4(), env);
  check('videos 1개', env.__calls.modelBody?.videos?.length===1, `n=${env.__calls.modelBody?.videos?.length}`);
}

console.log('\n[20] 변환 실패 시에만 명확한 안내와 함께 거부 (fail-closed)');
{
  const env = makeEnv(allFalse, { failWith: '영상 변환에 실패했습니다.' });
  const r = await handleVideoCensorship(mp4(), env);
  check('ok=false', r.ok===false);
  const b = JSON.parse(await r.response.text());
  check('서버의 에러 메시지 그대로', b.error==='영상 변환에 실패했습니다.', b.error);
  check('status 400', r.response.status===400);
  check('모델 미호출', env.__calls.model===0, `model=${env.__calls.model}`);
}
{
  const env = makeEnv(allFalse, { httpStatus: 500 });
  const r = await handleVideoCensorship(mp4(), env);
  check('HTTP 500 → 거부', r.ok===false);
  const b = JSON.parse(await r.response.text());
  check('상태코드 포함 일반 메시지', b.error.includes('500'), b.error);
  check('status 400', r.response.status===400);
}
{
  const r = await handleVideoCensorship(mp4(), { AI: { run: async () => { throw new Error('model must not be called'); } } });
  check('MEDIA_CONVERTER 미바인딩 → 거부', r.ok===false, JSON.stringify(r));
  const b = JSON.parse(await r.response.text());
  check('바인딩 안내', b.error.includes('MEDIA_CONVERTER'), b.error);
}

console.log('\n[21] 균등 샘플링 — 양끝 구간 커버 (앞편 편향 없음)');
{
  const env = makeEnv(allFalse, { partsFn: () => Array.from({ length: 6 }, (_, i) => part(i + 1, 50)) });
  await handleVideoCensorship(mp4(), env);
  const got = selectedK(env);
  // 6개 중 2개 균등 선택 → 첫 번째(PART1)와 마지막(PART6)
  check('2개 선택', got.length===2);
  check('첫 구간(PART1) 포함', got[0]==='PART1', got[0]);
  check('마지막 구간(PART6) 포함', got[1]==='PART6', got[1]);
  check('중간 구간 아님', got[0]!=='PART2' && got[1]!=='PART5', got.join(','));
  check('서로 다른 구간', got[0]!==got[1]);
}

console.log('\n[21b] 균등 샘플링 공식 — 파트 수별 기대값 (n ≤ 2는 전부, n > 2는 양끝)');
for (const n of [1, 2, 3, 4, 6, 7, 10, 25]) {
  const env = makeEnv(allFalse, { partsFn: () => Array.from({ length: n }, (_, i) => part(i + 1, Math.min(50, 100 / n))) });
  await handleVideoCensorship(mp4(), env);
  const got = selectedK(env).map(s => Number(s.slice(4)));
  const exp = expectedPick(n);
  check(`n=${n} → ${exp.map(k => 'PART' + k).join(',')}`, JSON.stringify(got)===JSON.stringify(exp), `got=${got.join(',')}`);
  check(`n=${n} → videos ≤ 2`, got.length<=2, `n=${got.length}`);
}

console.log('\n[22] 60초 초과 파트는 안전하게 거부 (서버가 maxSeconds=50을 어긴 경우)');
{
  const env = makeEnv(allFalse, { partsFn: () => [part(1, 18.8, 70), part(2, 95.0, 70)] });
  const r = await handleVideoCensorship(mp4(), env);
  check('60초 초과 파트 → 거부', r.ok===false, JSON.stringify(r));
  const b = JSON.parse(await r.response.text());
  check('초과 안내 메시지', b.error.includes('60초'), b.error);
  check('모델 미호출', env.__calls.model===0);
  check('status 400', r.response.status===400);
}
{
  // 16MiB 초과 파트 → 거부
  const big = Buffer.alloc(16 * MiB + 1, 0x41).toString('base64');
  const env = makeEnv(allFalse, { partsFn: () => [part(1, 20), { base64: big, mimeType: 'video/mp4', duration: 20, bytes: 16 * MiB + 1 }] });
  const r = await handleVideoCensorship(mp4(), env);
  check('16MiB 초과 파트 → 거부', r.ok===false, JSON.stringify(r));
  const b = JSON.parse(await r.response.text());
  check('용량 제한 안내', b.error.includes('용량 제한'), b.error);
}
{
  // 경계: 정확히 60초·16MiB 파트는 허용
  const exact = Buffer.alloc(16 * MiB, 0x41).toString('base64');
  const env = makeEnv(allFalse, { partsFn: () => [{ base64: exact, mimeType: 'video/mp4', duration: 60, bytes: 16 * MiB }] });
  const r = await handleVideoCensorship(mp4(), env);
  check('정확히 60초·16MiB 파트 → 통과', r.ok===true, JSON.stringify(r));
}

console.log('\n[22b] 변환 요청 계약 — censor-video, targetBytes=14MiB, maxSeconds=50');
{
  let form = null;
  const env = makeEnv(allFalse, { partsFn: () => [part(1, 50), part(2, 50), part(3, 45)] });
  const inner = env.MEDIA_CONVERTER.getByName;
  env.MEDIA_CONVERTER.getByName = (name) => { const s = inner(name); return { fetch: async (req) => { form = await req.formData(); return s.fetch(req); } }; };
  await handleVideoCensorship(mp4(), env);
  check('mode=censor-video', form.get('mode')==='censor-video', String(form.get('mode')));
  check('targetBytes=14680064', form.get('targetBytes')==='14680064', String(form.get('targetBytes')));
  check('maxSeconds=50', form.get('maxSeconds')==='50', String(form.get('maxSeconds')));
  check('file 원본 그대로', form.get('file') instanceof File && form.get('file').name==='v.mp4');
  check('인스턴스 이름 convert-0..2', env.__calls.names.every(n => /^convert-[0-2]$/.test(n)), env.__calls.names.join(','));
}

console.log(`\n===== ${passed} passed, ${failed} failed =====`);
process.exit(failed?1:0);

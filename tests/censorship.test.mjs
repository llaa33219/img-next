// clef-omni 검열 로직 테스트 — env.AI / env.MEDIA_CONVERTER 목으로 실제 응답 형태를 시뮬레이션
import { handleImageCensorship, handleVideoCensorship, handleAudioCensorship } from '../censorship.js';

const CATS = ['nudity','partial_nudity','violence','gore','drugs','hate',
              'harassment','self_harm','illegal','spam','child_exploitation','extremist'];
// 이미지/영상 전용 실제 인물 판정 질문 (censorship.js의 REAL_PERSON_QUESTIONS와 같은 키)
const REAL_PERSON_Q = ['real_person_body', 'only_known_public_figures'];
const ALL_Q = [...CATS, ...REAL_PERSON_Q];

let passed = 0, failed = 0;
function check(name, cond, extra='') {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name} ${extra}`); }
}

// 컨테이너 변환 목 — 서버 계약 형태 그대로 응답한다 (실제 globalThis.fetch는 건드리지 않는다)
function mockConverter(partsFn, opts = {}) {
  const calls = { requests: [] };
  const stub = {
    MEDIA_CONVERTER: {
      __calls: calls,
      getByName: (name) => ({
        fetch: async (req) => {
          // 실제 컨테이너 서버처럼 multipart를 파싱해 계약(file/mode/targetBytes/maxSeconds)을 기록한다
          const form = await req.formData();
          calls.requests.push({
            name,
            url: req.url,
            method: req.method,
            mode: form.get('mode'),
            targetBytes: form.get('targetBytes'),
            maxSeconds: form.get('maxSeconds'),
            fileName: form.get('file')?.name,
            fileType: form.get('file')?.type
          });
          if (opts.failWith) return Response.json({ success: false, error: opts.failWith, code: 'convert_failed' }, { status: 400 });
          const parts = partsFn();
          return Response.json({ success: true, kind: opts.kind ?? 'image', mimeType: parts[0].mimeType, duration: 0, width: 1, height: 1, parts });
        }
      })
    }
  };
  return stub;
}
const imageParts = (mimeType = 'image/png') => [{ base64: PNG_1PX, mimeType, duration: 0, bytes: 68 }];
const videoParts = (n = 1, duration = 10) => Array.from({ length: n }, (_, k) => ({
  base64: Buffer.from('PART' + (k + 1)).toString('base64'), mimeType: 'video/mp4', duration, bytes: 5 + String(k + 1).length
}));
// 오디오 파트 — base64 길이가 정확히 bytes 바이트가 되도록 만든다(하드캡 8MiB 재검증은 디코딩 바이트 기준)
const audioParts = (n = 1, duration = 100, bytes = 800) => Array.from({ length: n }, (_, k) => {
  const base64 = Buffer.alloc(bytes, k + 1).toString('base64');
  return { base64, mimeType: 'audio/mpeg', duration, bytes: Buffer.from(base64, 'base64').length };
});
// env 목: AI answers + MEDIA_CONVERTER (이미지 변환 성공)
function mockAI(answerFactory) {
  return {
    ...mockConverter(() => imageParts()),
    AI: {
      run: async (model, body) => {
        if (!body || body.model !== 'clef-omni') throw new Error('bad model selector');
        if (!body.state) throw new Error('missing state');
        // 이미지/영상은 실제 인물 질문 2개가 추가되어 14개, 오디오는 12개
        const wantQuestions = body.audio ? 12 : 14;
        if (!body.questions || Object.keys(body.questions).length !== wantQuestions) throw new Error('bad questions');
        return { model: 'clef-omni', answers: answerFactory(body), usage: { input_tokens: 10, output_tokens: 1 } };
      }
    }
  };
}

const allFalse = () => Object.fromEntries(ALL_Q.map(c => [c, { type:'noul', noul: 0.05 }]));
const allTrue  = () => Object.fromEntries(ALL_Q.map(c => [c, { type:'noul', noul: 0.97 }]));
// 실제 인물 관련 응답만 지정하고 나머지는 false로 채우는 헬퍼
const withRealPerson = (real, famous) => ({
  ...allFalse(),
  real_person_body: { type:'noul', noul: real },
  only_known_public_figures: { type:'noul', noul: famous }
});

// 최소 유효 이미지 (1x1 PNG)
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function file(type, bytes, name='t.bin') {
  return new File([new Uint8Array(bytes)], name, { type });
}
function pngFile(bytes = 64) { return file('image/png', bytes, 'a.png'); }

// --- 1. 적절한 이미지 → 통과 ---
{
  console.log('\n[1] 적절한 이미지 → 통과');
  const r = await handleImageCensorship(pngFile(), mockAI(allFalse));
  check('ok=true', r.ok === true, JSON.stringify(r));
}

// --- 2. 부적절 이미지 (nudity high) → 거부 + 사유 ---
{
  console.log('\n[2] 부적절 이미지 → 거부');
  const r = await handleImageCensorship(pngFile(), mockAI(() => ({
    ...allFalse(), nudity: { type:'noul', noul: 0.93 }
  })));
  check('ok=false', r.ok === false);
  const body = JSON.parse(await r.response.text());
  check('성적/노출 사유 포함', body.error.includes('성적/노출'), body.error);
  check('status 400', r.response.status === 400);
}

// --- 3. 임계값 경계: 0.5 이상은 거부, 0.49는 통과 ---
{
  console.log('\n[3] 임계값 경계 (0.5)');
  const hi = await handleImageCensorship(pngFile(), mockAI(() => ({
    ...allFalse(), violence: { type:'noul', noul: 0.5 }
  })));
  check('0.5 → 거부', hi.ok === false);
  const lo = await handleImageCensorship(pngFile(), mockAI(() => ({
    ...allFalse(), violence: { type:'noul', noul: 0.49 }
  })));
  check('0.49 → 통과', lo.ok === true);
}

// --- 4. 일부 응답 누락 → fail-closed 거부 ---
{
  console.log('\n[4] 응답 일부 누락 → fail-closed');
  const a = allFalse(); delete a.hate;
  const r = await handleImageCensorship(pngFile(), mockAI(() => a));
  check('ok=false', r.ok === false);
  const body = JSON.parse(await r.response.text());
  check('해석 불가 메시지', body.error.includes('확인할 수 없어'), body.error);
}

// --- 5. answers 자체가 비어있음 → fail-closed ---
{
  console.log('\n[5] answers 비어있음 → fail-closed');
  const r = await handleImageCensorship(pngFile(), mockAI(() => ({})));
  check('ok=false', r.ok === false);
}

// --- 6. env.AI 없음 → 500 거부 ---
{
  console.log('\n[6] env.AI 미바인딩 → 거부');
  const r = await handleImageCensorship(pngFile(), mockConverter(() => imageParts()));
  check('ok=false', r.ok === false);
  check('status 500', r.response.status === 500);
}

// --- 7. 미지원 이미지 포맷(GIF) → 컨테이너 변환 성공 → 통과 ---
{
  console.log('\n[7] GIF 이미지 → 컨테이너 변환 성공 → 통과');
  const gif = file('image/gif', 64, 'a.gif');
  let captured = null;
  const env = { ...mockConverter(() => imageParts('image/webp')), AI: { run: async (m, b) => {
    captured = b;
    return { model:'clef-omni', answers: allFalse(), usage:{input_tokens:1,output_tokens:1} };
  }}};
  const r = await handleImageCensorship(gif, env);
  check('ok=true', r.ok === true, JSON.stringify(r));
  const req = env.MEDIA_CONVERTER.__calls.requests[0];
  check('컨테이너에 censor-image 요청', req?.mode === 'censor-image', JSON.stringify(req));
  check('POST https://container/convert', req?.method === 'POST' && req?.url === 'https://container/convert', `${req?.method} ${req?.url}`);
  check('targetBytes=3MiB 전송', req?.targetBytes === '3145728', String(req?.targetBytes));
  check('원본 파일 그대로 전송(GIF)', req?.fileType === 'image/gif' && req?.fileName === 'a.gif', `${req?.fileType} ${req?.fileName}`);
  check('인스턴스 풀 라우팅(convert-0..2)', /^convert-[0-2]$/.test(req?.name), String(req?.name));
  check('변환 결과(webp)가 모델에 전달', String(captured?.images?.[0]).startsWith('data:image/webp;base64,'), String(captured?.images?.[0]).slice(0, 40));
}

// --- 8. 미지원 영상 포맷(AVI) → 컨테이너 변환 성공 → 통과 ---
{
  console.log('\n[8] AVI 영상 → 컨테이너 변환 성공 → 통과');
  const avi = file('video/x-msvideo', 64, 'a.avi');
  let captured = null;
  const env = { ...mockConverter(() => videoParts(1, 8), { kind: 'video' }), AI: { run: async (m, b) => {
    captured = b;
    return { model:'clef-omni', answers: allFalse(), usage:{input_tokens:1,output_tokens:1} };
  }}};
  const r = await handleVideoCensorship(avi, env);
  check('ok=true', r.ok === true, JSON.stringify(r));
  const req = env.MEDIA_CONVERTER.__calls.requests[0];
  check('컨테이너에 censor-video 요청', req?.mode === 'censor-video', JSON.stringify(req));
  check('targetBytes=14MiB, maxSeconds=50 전송', req?.targetBytes === '14680064' && req?.maxSeconds === '50', `${req?.targetBytes}/${req?.maxSeconds}`);
  check('변환 결과(mp4)가 모델에 전달', String(captured?.videos?.[0]).startsWith('data:video/mp4;base64,'), String(captured?.videos?.[0]).slice(0, 40));
}

// --- 8b. 컨테이너 변환 실패 → 거부 (fail-closed, 모델 미호출) ---
{
  console.log('\n[8b] 컨테이너 변환 실패 → 거부(fail-closed)');
  const env = mockConverter(() => imageParts(), { failWith: '디코딩할 수 없는 이미지입니다.' });
  env.AI = { run: async () => { throw new Error('model must not be called'); } };
  const r = await handleImageCensorship(pngFile(), env);
  check('ok=false', r.ok === false, JSON.stringify(r.ok));
  check('status 400', r.response.status === 400);
  const body = JSON.parse(await r.response.text());
  check('서버의 한국어 에러 그대로', body.error === '디코딩할 수 없는 이미지입니다.', body.error);
}

// --- 8c. MEDIA_CONVERTER 바인딩 없음 → 거부 (fail-closed) ---
{
  console.log('\n[8c] MEDIA_CONVERTER 미바인딩 → 거부');
  const r = await handleImageCensorship(pngFile(), { AI: { run: async () => { throw new Error('model must not be called'); } } });
  check('ok=false', r.ok === false, JSON.stringify(r.ok));
  const body = JSON.parse(await r.response.text());
  check('바인딩 안내 메시지', body.error.includes('MEDIA_CONVERTER'), body.error);
}

// --- 8d. 계약 위반 응답(빈 parts) → 거부 (fail-closed) ---
{
  console.log('\n[8d] 계약 위반 응답(빈 parts) → 거부');
  const env = mockConverter(() => [{ base64: 'AAAA', mimeType: 'image/png', duration: 0, bytes: 3 }]);
  env.MEDIA_CONVERTER.getByName = () => ({ fetch: async () => Response.json({ success: true, kind: 'image', mimeType: 'image/png', parts: [] }) });
  env.AI = { run: async () => { throw new Error('model must not be called'); } };
  const r = await handleImageCensorship(pngFile(), env);
  check('ok=false', r.ok === false, JSON.stringify(r.ok));
  const body = JSON.parse(await r.response.text());
  check('계약 위반 메시지', body.error.includes('변환 결과'), body.error);
}

// --- 9. MP4 영상 → videos 배열로 전달되는지 + 적절 → 통과 ---
{
  console.log('\n[9] MP4 영상 → 통과');
  let captured = null;
  const env = { ...mockConverter(() => videoParts(1, 10), { kind: 'video' }), AI: { run: async (model, body) => {
    captured = body;
    return { model:'clef-omni', answers: allFalse(), usage:{input_tokens:1,output_tokens:1} };
  }}};
  const r = await handleVideoCensorship(file('video/mp4', 64, 'a.mp4'), env);
  check('ok=true', r.ok === true, JSON.stringify(r));
  check('videos에 전달', Array.isArray(captured?.videos) && captured.videos.length === 1);
  check('videos는 data:video/mp4', String(captured?.videos?.[0]).startsWith('data:video/mp4;base64,'), String(captured?.videos?.[0]).slice(0,30));
  check('images 미사용', captured?.images === undefined);
}

// --- 10. 부적절 영상 → 거부 ---
{
  console.log('\n[10] 부적절 영상 → 거부');
  const env = { ...mockConverter(() => videoParts(1, 10), { kind: 'video' }), AI: mockAI(() => ({})).AI };
  env.AI.run = async () => ({ model:'clef-omni', answers: { ...allFalse(), gore: { type:'noul', noul: 0.88 }, extremist: { type:'noul', noul: 0.77 } }, usage:{input_tokens:1,output_tokens:1} });
  const r = await handleVideoCensorship(file('video/mp4',64,'a.mp4'), env);
  check('ok=false', r.ok === false);
  const body = JSON.parse(await r.response.text());
  check('고어 사유', body.error.includes('고어'), body.error);
  check('극단주의 사유', body.error.includes('극단주의'), body.error);
}

// --- 11. images 키로 전달 + 데이터 URL 형태 ---
{
  console.log('\n[11] 이미지 → images 데이터 URL');
  let captured = null;
  const env = { ...mockConverter(() => imageParts()), AI: { run: async (m, b) => { captured = b; return { model:'clef-omni', answers: allFalse(), usage:{input_tokens:1,output_tokens:1} }; }}};
  await handleImageCensorship(pngFile(), env);
  check('images 1개', Array.isArray(captured?.images) && captured.images.length === 1);
  check('data:image/png;base64,', String(captured?.images?.[0]).startsWith('data:image/png;base64,'));
  check('videos 미사용', captured?.videos === undefined);
}

// --- 12. 모델 호출 예외 → fail-closed 거부(500) ---
{
  console.log('\n[12] 모델 호출 예외 → 거부');
  const env = { ...mockConverter(() => imageParts()), AI: { run: async () => { throw new Error('boom'); } } };
  const r = await handleImageCensorship(pngFile(), env);
  check('ok=false', r.ok === false);
  check('status 500', r.response.status === 500);
}

// --- 13. 질문 스키마가 noul 타입 + criteria 포함 ---
{
  console.log('\n[13] 질문 스키마 형식');
  let captured = null;
  const env = { ...mockConverter(() => imageParts()), AI: { run: async (m,b)=>{ captured=b; return { model:'clef-omni', answers: allFalse(), usage:{input_tokens:1,output_tokens:1} }; }}};
  await handleImageCensorship(pngFile(), env);
  const q = captured.questions;
  check('이미지: 14개 질문(기본 12 + 실제 인물 2)', Object.keys(q).length === 14, String(Object.keys(q).length));
  check('실제 인물 질문 2개 포함', REAL_PERSON_Q.every(k => q[k]?.type === 'noul'), JSON.stringify(Object.keys(q)));
  check('실제 인물 질문에 instructions/criteria', REAL_PERSON_Q.every(k => typeof q[k]?.instructions === 'string' && q[k].instructions.length > 0 && q[k].criteria?.true && q[k].criteria?.false));
  check('실제 인물 질문에 옷으로 가린 몸 포함 안내', q.real_person_body?.instructions.includes('clothed'), q.real_person_body?.instructions);
  check('실제 인물 질문에 일러스트/그림 제외 안내', q.real_person_body?.instructions.includes('illustrations') && q.real_person_body?.instructions.includes('photorealistic artwork'), q.real_person_body?.instructions);
  check('유명인 질문에 불확실하면 false 안내', q.only_known_public_figures?.instructions.includes('unsure'), q.only_known_public_figures?.instructions);
  check('유명인 질문: 신체를 소유한 실제 얼굴로만 판단', q.only_known_public_figures?.instructions.includes('actual bare face of the person who owns the visible body'), q.only_known_public_figures?.instructions);
  check('유명인 질문: 코스프레/가발/마스크/의상 제외', ['cosplayer', 'costume', 'wig', 'mask', 'impersonator'].every(w => q.only_known_public_figures?.instructions.includes(w)), q.only_known_public_figures?.instructions);
  check('유명인 질문: 얼굴 가림/일부만 보이면 false', q.only_known_public_figures?.instructions.includes('covered') && q.only_known_public_figures?.instructions.includes('partly visible'), q.only_known_public_figures?.instructions);
  check('유명인 criteria.true: 실제 얼굴 기준', q.only_known_public_figures?.criteria?.true.includes('bare face'), q.only_known_public_figures?.criteria?.true);
  check('유명인 criteria.false: 가림/의상/불명', ['covered', 'costumed', 'unclear'].every(w => q.only_known_public_figures?.criteria?.false.includes(w)), q.only_known_public_figures?.criteria?.false);
  check('state에 실제 인물 판정 안내', String(captured.state).includes('real-person questions'), String(captured.state));
  check('state에 실제 얼굴 기준 + 코스프레 제외 안내', String(captured.state).includes('actual bare face') && String(captured.state).includes('cosplayer'), String(captured.state));
  check('모두 noul', Object.values(q).every(x => x.type === 'noul'));
  check('모두 instructions 존재', Object.values(q).every(x => typeof x.instructions === 'string' && x.instructions.length > 0));
  check('모두 criteria.true/false', Object.values(q).every(x => x.criteria && x.criteria.true && x.criteria.false));
  check('state 존재', typeof captured.state === 'string' && captured.state.length > 0);
}

// --- 23. 적절한 오디오 → 컨테이너 censor-audio 요청 → audio 배열로 모델에 전달 → 통과 ---
{
  console.log('\n[23] 오디오 → audio 배열로 모델 호출 → 통과');
  let captured = null;
  const env = { ...mockConverter(() => audioParts(1, 278), { kind: 'audio' }), AI: { run: async (m, b) => {
    captured = b;
    return { model:'clef-omni', answers: allFalse(), usage:{input_tokens:1,output_tokens:1} };
  }}};
  const r = await handleAudioCensorship(file('audio/mpeg', 64, 'a.mp3'), env);
  check('ok=true', r.ok === true, JSON.stringify(r));
  const req = env.MEDIA_CONVERTER.__calls.requests[0];
  check('컨테이너에 censor-audio 요청', req?.mode === 'censor-audio', JSON.stringify(req));
  check('targetBytes=7MiB, maxSeconds=280 전송', req?.targetBytes === '7340032' && req?.maxSeconds === '280', `${req?.targetBytes}/${req?.maxSeconds}`);
  check('audio 에 전달', Array.isArray(captured?.audio) && captured.audio.length === 1, String(captured?.audio?.length));
  check('audio 는 data:audio/mpeg', String(captured?.audio?.[0]).startsWith('data:audio/mpeg;base64,'), String(captured?.audio?.[0]).slice(0,30));
  check('images 미사용', captured?.images === undefined);
  check('videos 미사용', captured?.videos === undefined);
  check('오디오용 state 문구', typeof captured?.state === 'string' && captured.state.startsWith('Evaluate this audio for inappropriate content'), String(captured?.state).slice(0,60));
  check('오디오: 12개 질문 유지(실제 인물 질문 없음)', captured?.questions && Object.keys(captured.questions).length === 12, String(Object.keys(captured?.questions ?? {}).length));
  check('오디오: 실제 인물 질문 미포함', REAL_PERSON_Q.every(k => captured?.questions?.[k] === undefined), JSON.stringify(Object.keys(captured?.questions ?? {})));
  check('오디오: state에 실제 인물 안내 없음', !String(captured?.state).includes('real-person questions'), String(captured?.state));
}

// --- 24. 부적절 오디오 → 거부 ---
{
  console.log('\n[24] 부적절 오디오 → 거부');
  const env = { ...mockConverter(() => audioParts(1, 100), { kind: 'audio' }), AI: mockAI(() => ({})).AI };
  env.AI.run = async () => ({ model:'clef-omni', answers: { ...allFalse(), hate: { type:'noul', noul: 0.91 } }, usage:{input_tokens:1,output_tokens:1} });
  const r = await handleAudioCensorship(file('audio/mpeg', 64, 'a.mp3'), env);
  check('ok=false', r.ok === false);
  const body = JSON.parse(await r.response.text());
  check('혐오 발언 사유', body.error.includes('혐오 발언'), body.error);
  check('status 400', r.response.status === 400);
}

// --- 25. 컨테이너 변환 실패 → 거부 (fail-closed, 모델 미호출) ---
{
  console.log('\n[25] 오디오 변환 실패 → 거부(fail-closed)');
  const env = mockConverter(() => audioParts(1, 100), { kind: 'audio', failWith: '오디오를 해석할 수 없습니다.' });
  env.AI = { run: async () => { throw new Error('model must not be called'); } };
  const r = await handleAudioCensorship(file('audio/mpeg', 64, 'a.mp3'), env);
  check('ok=false', r.ok === false, JSON.stringify(r.ok));
  check('status 400', r.response.status === 400);
  const body = JSON.parse(await r.response.text());
  check('서버의 에러 그대로', body.error === '오디오를 해석할 수 없습니다.', body.error);
}

// --- 26. 모델 하드캡 초과 파트 → 거부 (fail-closed, 모델 미호출) ---
{
  console.log('\n[26] 오디오 하드캡(300초/8MiB) 초과 파트 → 거부');
  const tooLong = mockConverter(() => audioParts(1, 300.5), { kind: 'audio' });
  tooLong.AI = { run: async () => { throw new Error('model must not be called'); } };
  const r1 = await handleAudioCensorship(file('audio/mpeg', 64, 'a.mp3'), tooLong);
  check('300.5초 파트 → 거부', r1.ok === false, JSON.stringify(r1.ok));
  const b1 = JSON.parse(await r1.response.text());
  check('300초 초과 안내', b1.error.includes('300초'), b1.error);

  const tooBig = mockConverter(() => audioParts(1, 100, 8 * 1024 * 1024 + 1), { kind: 'audio' });
  tooBig.AI = { run: async () => { throw new Error('model must not be called'); } };
  const r2 = await handleAudioCensorship(file('audio/mpeg', 64, 'a.mp3'), tooBig);
  check('8MiB+1B 파트 → 거부', r2.ok === false, JSON.stringify(r2.ok));
  const b2 = JSON.parse(await r2.response.text());
  check('용량 제한 안내', b2.error.includes('용량 제한'), b2.error);

  const edge = { ...mockConverter(() => audioParts(1, 300, 8 * 1024 * 1024), { kind: 'audio' }), AI: mockAI(allFalse).AI };
  const r3 = await handleAudioCensorship(file('audio/mpeg', 64, 'a.mp3'), edge);
  check('정확히 300초·8MiB 파트 → 통과', r3.ok === true, JSON.stringify(r3));
}

// --- 27. 파트가 4개 초과 → 전체 구간을 덮도록 4개 균등 샘플링 ---
{
  console.log('\n[27] 오디오 파트 6개 → 4개 균등 샘플링');
  let captured = null;
  const env = { ...mockConverter(() => audioParts(6, 100), { kind: 'audio' }), AI: { run: async (m, b) => {
    captured = b;
    return { model:'clef-omni', answers: allFalse(), usage:{input_tokens:1,output_tokens:1} };
  }}};
  const r = await handleAudioCensorship(file('audio/mpeg', 64, 'a.mp3'), env);
  check('ok=true', r.ok === true, JSON.stringify(r));
  check('audio 4개로 샘플링', Array.isArray(captured?.audio) && captured.audio.length === 4, String(captured?.audio?.length));
  // 6개 중 4개: i*(5)/3 반올림 → 0, 2, 3, 5 (첫 구간과 마지막 구간을 모두 포함)
  const want = [0, 2, 3, 5].map(k => audioParts(6, 100)[k].base64);
  check('균등 선택(앞/뒤 구간 포함)', captured.audio.every((u, i) => u === `data:audio/mpeg;base64,${want[i]}`));

  const few = { ...mockConverter(() => audioParts(3, 100), { kind: 'audio' }), AI: { run: async (m, b) => {
    captured = b;
    return { model:'clef-omni', answers: allFalse(), usage:{input_tokens:1,output_tokens:1} };
  }}};
  const r2 = await handleAudioCensorship(file('audio/mpeg', 64, 'a.mp3'), few);
  check('4개 이하(3개)는 모두 전달', r2.ok === true && captured.audio.length === 3, String(captured?.audio?.length));
}

// --- 28. 실제 인물(비유명인) 신체 검열 — 이미지 ---
{
  console.log('\n[28] 실제 인물 신체 + 비유명인 → 거부 (이미지)');
  const r = await handleImageCensorship(pngFile(), mockAI(() => withRealPerson(0.93, 0.04)));
  check('ok=false', r.ok === false, JSON.stringify(r));
  const body = JSON.parse(await r.response.text());
  check('실제 인물 사유 포함', body.error.includes('실제 인물'), body.error);
  check('status 400', r.response.status === 400);
}
{
  console.log('\n[28b] 실제 인물이지만 전원 유명인 → 통과');
  const r = await handleImageCensorship(pngFile(), mockAI(() => withRealPerson(0.93, 0.96)));
  check('ok=true', r.ok === true, JSON.stringify(r));
}
{
  console.log('\n[28c] 실제 인물 아님(일러스트/그림) → 통과');
  const r = await handleImageCensorship(pngFile(), mockAI(() => withRealPerson(0.03, 0.02)));
  check('ok=true', r.ok === true, JSON.stringify(r));
}
{
  console.log('\n[28d] 옷으로 가린 몸만 보이는 비유명인 → 거부');
  const r = await handleImageCensorship(pngFile(), mockAI(() => withRealPerson(0.81, 0.1)));
  check('ok=false', r.ok === false, JSON.stringify(r));
  const body = JSON.parse(await r.response.text());
  check('실제 인물 사유 포함', body.error.includes('실제 인물'), body.error);
}
{
  console.log('\n[28e] 임계값 경계 (0.5)');
  const hi = await handleImageCensorship(pngFile(), mockAI(() => withRealPerson(0.5, 0.49)));
  check('실제 인물 0.5 + 유명인 0.49 → 거부', hi.ok === false, JSON.stringify(hi));
  const lo = await handleImageCensorship(pngFile(), mockAI(() => withRealPerson(0.49, 0.02)));
  check('실제 인물 0.49 → 통과', lo.ok === true, JSON.stringify(lo));
  const fam = await handleImageCensorship(pngFile(), mockAI(() => withRealPerson(0.99, 0.5)));
  check('유명인 0.5(경계 포함) → 통과', fam.ok === true, JSON.stringify(fam));
}
{
  console.log('\n[28f] 다른 카테고리와 함께 걸리면 사유 모두 포함');
  const r = await handleImageCensorship(pngFile(), mockAI(() => ({
    ...withRealPerson(0.9, 0.05), violence: { type:'noul', noul: 0.88 }
  })));
  check('ok=false', r.ok === false, JSON.stringify(r));
  const body = JSON.parse(await r.response.text());
  check('실제 인물 + 폭력 사유 모두', body.error.includes('실제 인물') && body.error.includes('폭력'), body.error);
}
{
  console.log('\n[28g] 실제 인물 질문 미응답 → fail-closed 거부');
  const a = allFalse(); delete a.real_person_body;
  const r1 = await handleImageCensorship(pngFile(), mockAI(() => a));
  check('real_person_body 누락 → 거부', r1.ok === false, JSON.stringify(r1));
  const b1 = JSON.parse(await r1.response.text());
  check('해석 불가 메시지', b1.error.includes('확인할 수 없어'), b1.error);

  const b = allFalse(); delete b.only_known_public_figures;
  const r2 = await handleImageCensorship(pngFile(), mockAI(() => b));
  check('only_known_public_figures 누락 → 거부', r2.ok === false, JSON.stringify(r2));
}

// --- 29. 실제 인물(비유명인) 신체 검열 — 영상 ---
{
  console.log('\n[29] 실제 인물 신체 + 비유명인 → 거부 (영상)');
  const env = { ...mockConverter(() => videoParts(1, 10), { kind: 'video' }), AI: { run: async () => ({
    model:'clef-omni', answers: withRealPerson(0.87, 0.03), usage:{input_tokens:1,output_tokens:1} }) }};
  const r = await handleVideoCensorship(file('video/mp4', 64, 'a.mp4'), env);
  check('ok=false', r.ok === false, JSON.stringify(r));
  const body = JSON.parse(await r.response.text());
  check('실제 인물 사유 포함', body.error.includes('실제 인물'), body.error);
  check('status 400', r.response.status === 400);
}
{
  console.log('\n[29b] 영상: 실제 인물이지만 전원 유명인 → 통과');
  const env = { ...mockConverter(() => videoParts(1, 10), { kind: 'video' }), AI: { run: async () => ({
    model:'clef-omni', answers: withRealPerson(0.87, 0.92), usage:{input_tokens:1,output_tokens:1} }) }};
  const r = await handleVideoCensorship(file('video/mp4', 64, 'a.mp4'), env);
  check('ok=true', r.ok === true, JSON.stringify(r));
}
{
  console.log('\n[29c] 영상: 실제 인물 질문 미응답 → fail-closed 거부');
  const noRealPersonAnswers = allFalse();
  delete noRealPersonAnswers.real_person_body;
  delete noRealPersonAnswers.only_known_public_figures;
  const env = { ...mockConverter(() => videoParts(1, 10), { kind: 'video' }), AI: { run: async () => ({
    model:'clef-omni', answers: noRealPersonAnswers, usage:{input_tokens:1,output_tokens:1} }) }};
  const r = await handleVideoCensorship(file('video/mp4', 64, 'a.mp4'), env);
  check('ok=false', r.ok === false, JSON.stringify(r));
}

// --- 30. 오디오는 실제 인물 검열 대상이 아님 ---
{
  console.log('\n[30] 오디오: 실제 인물 응답이 있어도 검열하지 않음');
  const env = { ...mockConverter(() => audioParts(1, 100), { kind: 'audio' }), AI: { run: async () => ({
    model:'clef-omni', answers: withRealPerson(0.99, 0.01), usage:{input_tokens:1,output_tokens:1} }) }};
  const r = await handleAudioCensorship(file('audio/mpeg', 64, 'a.mp3'), env);
  check('ok=true', r.ok === true, JSON.stringify(r));
}

console.log(`\n===== ${passed} passed, ${failed} failed =====`);
process.exit(failed ? 1 : 0);

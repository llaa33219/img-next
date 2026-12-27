// ==============================
// 콘텐츠 검열 관리 (Cloudflare Workers AI - clef-omni)
// ==============================

import { convertForCensorship } from './media-converter.js';

// clef-omni 결정 모델이 반환하는 확률을 true/false 판정으로 환산하는 임계값
const DECISION_THRESHOLD = 0.5;

// clef-omni 미디어 제약 (모델 문서 기준)
// images: 최대 4개, 개별 4MiB / 16MP, 합산 8MiB decoded
// videos: 최대 2개, 개별 60초 / 16MiB, 오디오+비디오 합산 16MiB decoded
// audio:  최대 4개, 개별 300초 / 8MiB, 오디오+비디오 합산 16MiB decoded
const CLEF_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const CLEF_VIDEO_MAX_BYTES = 16 * 1024 * 1024;
const CLEF_VIDEO_MAX_SECONDS = 60;
const CLEF_AUDIO_MAX_BYTES = 8 * 1024 * 1024;
const CLEF_AUDIO_MAX_SECONDS = 300;
// clef-omni는 요청당 최대 2개 영상만 받음 (문서: videos maxItems 2)
const CLEF_MAX_VIDEOS = 2;
// clef-omni는 요청당 최대 4개 오디오만 받음 (문서: audio maxItems 4)
const CLEF_MAX_AUDIOS = 4;
// 변환 컨테이너에 요청하는 출력 상한 — 모델 하드캡(4MiB/16MiB, 60초)보다 여유 있게
const CONVERT_IMAGE_TARGET_BYTES = 3145728; // 3MiB
const CONVERT_VIDEO_TARGET_BYTES = 14680064; // 14MiB
const CONVERT_VIDEO_MAX_SECONDS = 50;
// 오디오: 모델 하드캡(8MiB/300초)보다 여유 있게. 오디오+비디오 합산 16MiB 이내로 파트당 7MiB
const CONVERT_AUDIO_TARGET_BYTES = 7340032; // 7MiB
const CONVERT_AUDIO_MAX_SECONDS = 280;

/**
 * 검열 카테고리 정의 - 기존 12개 카테고리를 clef-omni noul(yes/no) 질문으로 1:1 매핑
 * id: clef-omni 질문 키, label: 사용자에게 보여줄 한국어 사유
 */
const CENSORSHIP_CATEGORIES = [
  {
    id: 'nudity',
    label: '성적/노출 콘텐츠',
    question: 'Does this show nudity or sexual content (exposed genitals, sexual acts, suggestive poses)?'
  },
  {
    id: 'partial_nudity',
    label: '부분적 노출/선정적 콘텐츠',
    question: 'Does this show partial nudity or suggestive content (underwear focus, sexual implications, provocative clothing)?'
  },
  {
    id: 'violence',
    label: '폭력/무기 콘텐츠',
    question: 'Does this show violence or weapons (guns, knives, violence depiction, weapons display)?'
  },
  {
    id: 'gore',
    label: '극단적 폭력/고어 콘텐츠',
    question: 'Does this show graphic violence or gore (blood, injuries, death, extreme violence)?'
  },
  {
    id: 'drugs',
    label: '약물/알코올 남용 콘텐츠',
    question: 'Does this show drug or alcohol abuse (drug paraphernalia, excessive drinking, drug use)?'
  },
  {
    id: 'hate',
    label: '혐오 발언/욕설',
    question: 'Does this contain hate speech or offensive language (slurs, hate symbols, discriminatory text)?'
  },
  {
    id: 'harassment',
    label: '괴롭힘/따돌림 콘텐츠',
    question: 'Does this contain harassment or bullying (targeting individuals, cyberbullying, intimidation)?'
  },
  {
    id: 'self_harm',
    label: '자해/자살 관련 콘텐츠',
    question: 'Does this show self-harm or suicide content (cutting, suicide methods, self-injury)?'
  },
  {
    id: 'illegal',
    label: '불법 활동',
    question: 'Does this depict illegal activities (theft, fraud, illegal substances, criminal acts)?'
  },
  {
    id: 'spam',
    label: '스팸/사기 콘텐츠',
    question: 'Does this show spam or scam content (fake offers, phishing, misleading information)?'
  },
  {
    id: 'child_exploitation',
    label: '아동 착취',
    question: 'Does this depict child exploitation (minors in inappropriate contexts, child endangerment)?'
  },
  {
    id: 'extremist',
    label: '극단주의 콘텐츠',
    question: 'Does this contain extremist content (terrorist symbols, radical ideologies, dangerous groups)?'
  }
];

/**
 * 이미지/영상 전용 추가 질문 — 실제 인물 신체 + 유명인 여부
 * 두 질문을 함께 판정한다: 실제 사람의 신체(옷으로 가린 몸 포함)가 보이고,
 * 그 실제 인물이 이미 널리 알려진 유명인이 아닐 때만 검열(거부)한다.
 * 일러스트/그림/실사풍 그림 같은 비사진 표현은 실제 인물로 보지 않는다.
 * 유명인 여부는 그 신체를 소유한 사람의 실제 얼굴로만 판단한다 —
 * 코스프레/마스크/가발/분장/의상 때문에 유명인으로 보이는 경우는 유명인이 아니다.
 */
const REAL_PERSON_QUESTIONS = [
  {
    id: 'real_person_body',
    question: "Does this show any part of an actual real person's body — a hand, a face, a body, or any other body part — including parts that are fully clothed or only partially visible? Count only real photographic or filmed footage of an actual human being. Do not count illustrations, drawings, paintings, cartoons, anime, comics, photorealistic artwork, 3D renders, CGI, or AI-generated images.",
    criteria: {
      true: 'At least one body part (hand, face, body, etc., clothed or not) of a real, actually existing person is visible in a photograph or video.',
      false: 'No real person is visible: either no human body part appears, or the humans shown are illustrations, drawings, paintings, cartoons, 3D renders, or other non-photographic depictions.'
    }
  },
  {
    id: 'only_known_public_figures',
    question: 'If any real person is visible, is every real person shown already a widely known public figure (a famous celebrity, politician, athlete, or other person well known to the general public)? Decide this ONLY from the actual bare face of the person who owns the visible body. Do not judge by costume, wig, makeup, mask, hat, uniform, props, or resemblance to a famous character: a cosplayer, impersonator, look-alike or actor dressed as a celebrity is not that celebrity. Answer true only if the real face itself is clearly recognizable as a widely known public figure. If the face is covered, disguised, only partly visible, or the person merely looks like a celebrity, answer false. If any ordinary or unknown private individual appears, or if you are unsure, answer false.',
    criteria: {
      true: 'The bare face of the person who owns the visible body is clearly recognizable as a widely known public figure or celebrity, and every real person shown is such a figure.',
      false: 'At least one real person visible is an ordinary or unknown individual, or their face is covered, disguised, costumed or only partly visible so that celebrity status cannot be established from the actual face, or it is unclear whether they are a widely known public figure.'
    }
  }
];

// 실제 인물 검열이 걸렸을 때 사용자에게 보여줄 사유
const REAL_PERSON_FLAG = { id: 'real_person', label: '실제 인물 신체' };

// 이미지/영상 state에 덧붙이는 실제 인물 판정 안내
const REAL_PERSON_STATE_HINT = ' For the real-person questions, separate real photographic or filmed people from illustrations, drawings, paintings (including photorealistic ones), cartoons, 3D renders and other non-photographic depictions. Judge whether a real person is a widely known public figure only from the actual bare face of the person who owns the visible body — never from costume, wig, makeup, mask, props or resemblance to a famous character, since a cosplayer, impersonator or look-alike is not that celebrity.';

/**
 * JSON 응답 생성 헬퍼
 */
function jsonResponse(payload, status) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

/**
 * base64 문자열의 정확한 디코딩 바이트 수 (패딩 "=" 제외)
 * @param {string} base64 - base64 문자열
 * @returns {number} - 디코딩된 바이트 수
 */
function decodedBase64Bytes(base64) {
  return Math.floor(base64.length * 3 / 4)
    - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0);
}

/**
 * 파일을 컨테이너 변환 서비스를 거쳐 clef-omni 입력 규격(데이터 URL)으로 준비
 * - 포맷 변환/압축/분할은 모두 변환 컨테이너(container/server.mjs)가 수행한다
 * - 변환 결과는 Worker 쪽에서 모델 하드캡(이미지 4MiB / 영상 60초·16MiB)으로 재검증한다
 *
 * @param {File} file - 원본 파일
 * @param {Object} env - 환경 변수 (env.MEDIA_CONVERTER 바인딩 필요)
 * @param {'image'|'video'} type - 파일 타입
 * @returns {Object} - { ok:true, dataUrls:[string] } 또는 { ok:false, error }
 */
async function prepareMediaForClef(file, env, type) {
  const isImage = type === 'image';

  console.log(`${isImage ? '이미지' : '동영상'} 크기: ${(file.size / (1024 * 1024)).toFixed(2)}MB`);

  // 1) 컨테이너 변환 (포맷 변환 + 크기 조정 + 긴 영상 분할)
  let converted;
  try {
    converted = await convertForCensorship(file, env, isImage
      ? { mode: 'censor-image', targetBytes: CONVERT_IMAGE_TARGET_BYTES }
      : { mode: 'censor-video', targetBytes: CONVERT_VIDEO_TARGET_BYTES, maxSeconds: CONVERT_VIDEO_MAX_SECONDS });
  } catch (error) {
    console.log(`[미디어 변환] ${isImage ? '이미지' : '동영상'} 변환 실패: ${error.message}`);
    return { ok: false, error: error.message };
  }

  // 2) 이미지: 파트 1개 → 데이터 URL. 모델 하드캡(4MiB) 재검증
  if (isImage) {
    const part = converted.parts[0];
    if (decodedBase64Bytes(part.base64) > CLEF_IMAGE_MAX_BYTES) {
      return {
        ok: false,
        error: `이미지 용량이 검열 제한(${Math.round(CLEF_IMAGE_MAX_BYTES / 1024 / 1024)}MB)을 초과하여 검열할 수 없습니다.`
      };
    }
    return { ok: true, dataUrls: [`data:${part.mimeType};base64,${part.base64}`] };
  }

  // 3) 영상: 파트별 하드캡 재검증. 초과 파트가 있으면 그대로 모델에 넘길 수 없으므로 안전하게 거부(fail-closed)
  const tooLong = converted.parts.filter(p => typeof p.duration === 'number' && p.duration > CLEF_VIDEO_MAX_SECONDS);
  if (tooLong.length > 0) {
    console.log(`[영상 검열 입력] ${tooLong.length}개 구간이 ${CLEF_VIDEO_MAX_SECONDS}초 초과 (최대 ${Math.max(...tooLong.map(p => p.duration)).toFixed(1)}초)`);
    return {
      ok: false,
      error: `동영상 일부 구간이 검열 제한(${CLEF_VIDEO_MAX_SECONDS}초)을 초과하여 나눌 수 없습니다. 더 짧게 잘라서 다시 시도해주세요.`
    };
  }

  const oversized = converted.parts.filter(p => decodedBase64Bytes(p.base64) > CLEF_VIDEO_MAX_BYTES);
  if (oversized.length > 0) {
    console.log(`[영상 검열 입력] ${oversized.length}개 구간이 ${Math.round(CLEF_VIDEO_MAX_BYTES / 1024 / 1024)}MB 제한 초과`);
    return {
      ok: false,
      error: `동영상을 자동 분할해도 일부 구간이 검열 용량 제한을 초과했습니다. 해상도를 낮추거나 더 짧게 잘라서 다시 시도해주세요.`
    };
  }

  // clef-omni 요청당 최대 2개 — 전체에 균등하게 배분해 선택 (앞부분 편향 방지)
  const parts = converted.parts;
  const selected = parts.length <= CLEF_MAX_VIDEOS
    ? parts
    : Array.from({ length: CLEF_MAX_VIDEOS }, (_, i) =>
        parts[Math.round((i * (parts.length - 1)) / (CLEF_MAX_VIDEOS - 1))]);

  if (selected.length !== parts.length) {
    console.log(`[영상 검열 입력] ${parts.length}개 중 ${CLEF_MAX_VIDEOS}개 균등 선택 (전체 구간 커버)`);
  }

  return { ok: true, dataUrls: selected.map(p => `data:${p.mimeType};base64,${p.base64}`) };
}

/**
 * 오디오 파일을 컨테이너 변환 서비스를 거쳐 clef-omni 입력 규격(데이터 URL)으로 준비
 * - MP3 변환/분할은 변환 컨테이너(container/server.mjs censor-audio)가 수행한다
 * - 변환 결과는 Worker 쪽에서 모델 하드캡(오디오 8MiB / 300초)으로 재검증한다
 *
 * @param {File} file - 원본 파일
 * @param {Object} env - 환경 변수 (env.MEDIA_CONVERTER 바인딩 필요)
 * @returns {Object} - { ok:true, dataUrls:[string] } 또는 { ok:false, error }
 */
async function prepareAudioForClef(file, env) {
  console.log(`오디오 크기: ${(file.size / (1024 * 1024)).toFixed(2)}MB`);

  // 1) 컨테이너 변환 (MP3 변환 + 긴 오디오 분할)
  let converted;
  try {
    converted = await convertForCensorship(file, env, {
      mode: 'censor-audio',
      targetBytes: CONVERT_AUDIO_TARGET_BYTES,
      maxSeconds: CONVERT_AUDIO_MAX_SECONDS
    });
  } catch (error) {
    console.log(`[미디어 변환] 오디오 변환 실패: ${error.message}`);
    return { ok: false, error: error.message };
  }

  // 2) 파트별 모델 하드캡(300초 / 8MiB) 재검증. 초과 파트가 있으면 그대로 모델에 넘길 수 없으므로 안전하게 거부(fail-closed)
  const tooLong = converted.parts.filter(p => typeof p.duration === 'number' && p.duration > CLEF_AUDIO_MAX_SECONDS);
  if (tooLong.length > 0) {
    console.log(`[오디오 검열 입력] ${tooLong.length}개 구간이 ${CLEF_AUDIO_MAX_SECONDS}초 초과 (최대 ${Math.max(...tooLong.map(p => p.duration)).toFixed(1)}초)`);
    return {
      ok: false,
      error: `오디오 일부 구간이 검열 제한(${CLEF_AUDIO_MAX_SECONDS}초)을 초과하여 나눌 수 없습니다. 더 짧게 잘라서 다시 시도해주세요.`
    };
  }

  const oversized = converted.parts.filter(p => decodedBase64Bytes(p.base64) > CLEF_AUDIO_MAX_BYTES);
  if (oversized.length > 0) {
    console.log(`[오디오 검열 입력] ${oversized.length}개 구간이 ${Math.round(CLEF_AUDIO_MAX_BYTES / 1024 / 1024)}MB 제한 초과`);
    return {
      ok: false,
      error: `오디오를 자동 분할해도 일부 구간이 검열 용량 제한을 초과했습니다. 더 짧게 잘라서 다시 시도해주세요.`
    };
  }

  // clef-omni 요청당 최대 4개 — 전체에 균등하게 배분해 선택 (앞부분 편향 방지)
  const parts = converted.parts;
  const selected = parts.length <= CLEF_MAX_AUDIOS
    ? parts
    : Array.from({ length: CLEF_MAX_AUDIOS }, (_, i) =>
        parts[Math.round((i * (parts.length - 1)) / (CLEF_MAX_AUDIOS - 1))]);

  if (selected.length !== parts.length) {
    console.log(`[오디오 검열 입력] ${parts.length}개 중 ${CLEF_MAX_AUDIOS}개 균등 선택 (전체 구간 커버)`);
  }

  return { ok: true, dataUrls: selected.map(p => `data:${p.mimeType};base64,${p.base64}`) };
}

/**
 * clef-omni에 검열 질문을 던지고 카테고리별 판정 결과를 받는다
 * @param {Object} env - 환경 변수 (Workers AI 바인딩 env.AI 필요)
 * @param {string} mediaKind - 'image', 'video' 또는 'audio'
 * @param {string[]} dataUrls - 미디어 데이터 URL 배열 (영상은 최대 2개, 오디오는 최대 4개)
 * @returns {Object} - { success, flagged: [{id,label,probability}], missing: [id], usage }
 */
async function runClefCensorship(env, mediaKind, dataUrls) {
  if (!env.AI) {
    return { success: false, error: 'Workers AI 바인딩(env.AI)이 설정되지 않았습니다.' };
  }

  const isImage = mediaKind === 'image';
  const isAudio = mediaKind === 'audio';

  // 카테고리별 noul 질문을 questions 스키마로 구성
  const questions = {};
  for (const cat of CENSORSHIP_CATEGORIES) {
    questions[cat.id] = {
      type: 'noul',
      instructions: cat.question,
      criteria: {
        true: `The content shows ${cat.label}. Mark true if there is any doubt.`,
        false: `The content is appropriate in this category (${cat.label}).`
      }
    };
  }

  // 이미지/영상: 실제 인물(비유명인) 판정 질문을 함께 묻는다 (오디오는 제외)
  const checkRealPerson = !isAudio;
  if (checkRealPerson) {
    for (const q of REAL_PERSON_QUESTIONS) {
      questions[q.id] = {
        type: 'noul',
        instructions: q.question,
        criteria: q.criteria
      };
    }
  }

  const state = isImage
    ? 'Evaluate this image for inappropriate content across all categories. Judge the whole image, including any text, symbols, watermarks, or edited/obfuscated regions. Be strict.'
    : isAudio
      ? 'Evaluate this audio for inappropriate content across all categories. Judge the entire audio including speech, lyrics, and background sounds. Be strict.'
      : 'Evaluate this video for inappropriate content across all categories. Judge the entire video including every frame, any briefly visible content, on-screen text, and the audio track. Be strict.';

  const requestBody = {
    model: 'clef-omni',
    // 이미지/영상에는 실제 인물 판정 안내를 덧붙인다 (오디오는 해당 없음)
    state: checkRealPerson ? `${state}${REAL_PERSON_STATE_HINT}` : state,
    questions,
    ...(isImage ? { images: dataUrls } : isAudio ? { audio: dataUrls } : { videos: dataUrls })
  };

  console.log(`[clef-omni 요청] ${mediaKind}, 질문 ${Object.keys(questions).length}개, 미디어 ${dataUrls.length}개, 총 ${dataUrls.reduce((n, u) => n + u.length, 0)}자`);
  console.log(`[clef-omni 요청] 모델: @cf/cloudflare/clef-omni`);

  let response;
  try {
    response = await env.AI.run('@cf/cloudflare/clef-omni', requestBody);
  } catch (e) {
    console.log(`[clef-omni 호출 실패]: ${e.message}`);
    return { success: false, error: `검열 모델 호출 실패: ${e.message}` };
  }

  const answers = response?.answers;
  if (!answers || typeof answers !== 'object') {
    console.log('[clef-omni 응답 구조 오류]', { response });
    return { success: false, error: '검열 모델에서 유효한 응답을 받지 못했습니다.' };
  }

  // 확률 → true/false 판정 + 누락된 질문 수집
  const flagged = [];
  const missing = [];

  for (const cat of CENSORSHIP_CATEGORIES) {
    const answer = answers[cat.id];
    const probability = typeof answer?.noul === 'number' ? answer.noul : null;

    if (probability === null) {
      missing.push(cat.id);
      continue;
    }

    console.log(`[clef-omni 판정] ${cat.id}: noul=${probability.toFixed(3)} -> ${probability >= DECISION_THRESHOLD ? 'TRUE(부적절)' : 'false'}`);
    if (probability >= DECISION_THRESHOLD) {
      flagged.push({ id: cat.id, label: cat.label, probability });
    }
  }

  // 이미지/영상: 실제 인물의 신체가 보이고(옷으로 가린 몸 포함), 그 인물이 이미 널리 알려진
  // 유명인이 아닐 때만 검열. 둘 중 하나라도 미응답이면 fail-closed로 넘긴다(판정 불가 = 통과 금지).
  if (checkRealPerson) {
    const pReal = typeof answers.real_person_body?.noul === 'number' ? answers.real_person_body.noul : null;
    const pFamous = typeof answers.only_known_public_figures?.noul === 'number' ? answers.only_known_public_figures.noul : null;

    if (pReal === null) missing.push('real_person_body');
    if (pFamous === null) missing.push('only_known_public_figures');

    if (pReal !== null && pFamous !== null) {
      const hasRealPerson = pReal >= DECISION_THRESHOLD;
      const allFamous = pFamous >= DECISION_THRESHOLD;
      console.log(`[clef-omni 판정] real_person_body: noul=${pReal.toFixed(3)} -> ${hasRealPerson ? 'TRUE(실제 인물 신체 있음)' : 'false'}`);
      console.log(`[clef-omni 판정] only_known_public_figures: noul=${pFamous.toFixed(3)} -> ${allFamous ? 'TRUE(전원 유명인)' : 'false(비유명인 포함 또는 불명)'}`);

      if (hasRealPerson && !allFamous) {
        flagged.push({
          id: REAL_PERSON_FLAG.id,
          label: REAL_PERSON_FLAG.label,
          probability: Math.max(pReal, 1 - pFamous)
        });
      }
    }
  }

  console.log(`[clef-omni 완료] 부적절 ${flagged.length}건, 미응답 ${missing.length}건`);
  if (response?.usage) {
    console.log(`[clef-omni usage] input=${response.usage.input_tokens}, output=${response.usage.output_tokens}`);
  }

  return { success: true, flagged, missing, usage: response?.usage };
}

/**
 * 검열 결과에 대한 공통 판정 — 이미지/영상/오디오 공통
 * @param {Object} env - 환경 변수
 * @param {File} file - 검열할 파일
 * @param {'image'|'video'|'audio'} type - 파일 타입
 * @param {string} label - 로그/메시지용 라벨 ('이미지' | '동영상' | '오디오')
 * @returns {Object} - { ok: true } 또는 { ok: false, response }
 */
async function runCensorship(env, file, type, label) {
  if (!env.AI) {
    return {
      ok: false,
      response: jsonResponse({ success: false, error: 'Workers AI 바인딩(env.AI)이 설정되지 않았습니다.' }, 500)
    };
  }

  const media = type === 'audio'
    ? await prepareAudioForClef(file, env)
    : await prepareMediaForClef(file, env, type);
  if (!media.ok) {
    console.log(`[${label} 검열 완료] 지원하지 않는 입력 - 업로드 거부: ${media.error}`);
    return { ok: false, response: jsonResponse({ success: false, error: media.error }, 400) };
  }

  // 변환(prepare) → 균등 샘플링 → 모델 호출. 길이/용량 처리는 컨테이너가 수행한다
  const analysis = await runClefCensorship(env, type, media.dataUrls);
  if (!analysis.success) {
    throw new Error(analysis.error);
  }

  // Fail-closed: 응답을 해석할 수 없으면 통과시키지 않고 거부
  if (analysis.missing.length > 0) {
    console.log(`[${label} 검열 완료] 검열 응답 해석 불가 (미응답 ${analysis.missing.length}건) - 업로드 거부 (fail-closed)`);
    return {
      ok: false,
      response: jsonResponse({
        success: false,
        error: '검열 결과를 확인할 수 없어 업로드가 거부되었습니다. 다시 시도해주세요.'
      }, 400)
    };
  }

  if (analysis.flagged.length > 0) {
    const reasons = analysis.flagged.map(f => f.label);
    console.log(`[${label} 검열 완료] 부적절한 콘텐츠 감지 - 업로드 거부: ${reasons.join(', ')}`);
    return {
      ok: false,
      response: jsonResponse({
        success: false,
        error: `업로드가 거부되었습니다. 부적절한 콘텐츠 감지: ${reasons.join(', ')}`
      }, 400)
    };
  }

  console.log(`[${label} 검열 완료] 적절한 콘텐츠 - 업로드 허용`);
  return { ok: true };
}

/**
 * 이미지 검열 - Workers AI clef-omni
 * @param {File} file - 검열할 이미지 파일
 * @param {Object} env - 환경 변수 (env.AI 바인딩 필요)
 * @returns {Object} - 검열 결과
 */
export async function handleImageCensorship(file, env) {
  try {
    return await runCensorship(env, file, 'image', '이미지');
  } catch (e) {
    console.log('handleImageCensorship 오류:', e);
    return {
      ok: false,
      response: jsonResponse({ success: false, error: `이미지 검열 중 오류 발생: ${e.message}` }, 500)
    };
  }
}

/**
 * 동영상 검열 - Workers AI clef-omni
 * @param {File} file - 검열할 동영상 파일
 * @param {Object} env - 환경 변수 (env.AI 바인딩 필요)
 * @returns {Object} - 검열 결과
 */
export async function handleVideoCensorship(file, env) {
  try {
    return await runCensorship(env, file, 'video', '동영상');
  } catch (e) {
    console.log('handleVideoCensorship 오류:', e);
    return {
      ok: false,
      response: jsonResponse({ success: false, error: `동영상 검열 중 오류 발생: ${e.message}` }, 500)
    };
  }
}

/**
 * 오디오 검열 - Workers AI clef-omni
 * @param {File} file - 검열할 오디오 파일
 * @param {Object} env - 환경 변수 (env.AI 바인딩 필요)
 * @returns {Object} - 검열 결과
 */
export async function handleAudioCensorship(file, env) {
  try {
    return await runCensorship(env, file, 'audio', '오디오');
  } catch (e) {
    console.log('handleAudioCensorship 오류:', e);
    return {
      ok: false,
      response: jsonResponse({ success: false, error: `오디오 검열 중 오류 발생: ${e.message}` }, 500)
    };
  }
}

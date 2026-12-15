// ==============================
// Worker → 미디어 변환 컨테이너 클라이언트
// ==============================

// 컨테이너 인스턴스 풀 크기 (고정 풀, 자동 스케일링 아님)
const INSTANCE_COUNT = 3;
const CONVERT_URL = 'https://container/convert';

/**
 * 파일을 clef-omni 검열 입력 규격으로 변환한다.
 * 디코딩/리사이즈/인코딩은 Worker가 아니라 컨테이너의 변환 서버(container/server.mjs)가 수행한다.
 *
 * 서버 계약:
 *   POST /convert  multipart(file, mode, targetBytes?, maxSeconds?)
 *   → 200 { success:true, kind, mimeType, duration, width, height,
 *           parts:[{ base64, mimeType, duration, bytes }] }
 *   → 400 { success:false, error, code } / 413 / 500
 *
 * @param {File} file - 원본 파일
 * @param {Object} env - 환경 변수 (env.MEDIA_CONVERTER 바인딩 필요)
 * @param {Object} options - { mode:'censor-image'|'censor-video', targetBytes?, maxSeconds? }
 * @returns {Promise<Object>} - { kind, mimeType, duration, width, height, parts }
 */
export async function convertForCensorship(file, env, { mode, targetBytes, maxSeconds }) {
  if (!env.MEDIA_CONVERTER) {
    throw new Error('미디어 변환 컨테이너 바인딩(MEDIA_CONVERTER)이 설정되지 않았습니다.');
  }

  // FormData 에 File 을 append 하지 않고 multipart 본문을 직접 조립한다.
  // Workers 런타임의 FormData 는 File 의 내부 버퍼만 직렬화하고 stream() 재정의는 무시한다.
  // 청크 업로드의 조립 File(upload-handler.js createAssembledFile)은 내부 버퍼가 빈 File 이므로
  // FormData 로 보내면 컨테이너에 빈 파트가 도착해 "변환할 파일(file) 필드가 없습니다" 400 이 된다.
  // file.stream() 을 그대로 본문에 끼워 넣어 메모리에 적재하지 않고 스트리밍으로 전송한다.
  const boundary = '----imgnext' + Date.now().toString(36) + Math.random().toString(36).slice(2);
  const encoder = new TextEncoder();
  // 헤더 인젝션 방지: filename 과 Content-Type 에서 따옴표/줄바꿈을 제거한다
  const safeName = String(file.name ?? '').replace(/["\r\n]/g, '');
  const safeType = String(file.type || 'application/octet-stream').replace(/[\r\n]/g, '');
  const partHeader = (disposition) =>
    encoder.encode(`--${boundary}\r\nContent-Disposition: form-data; ${disposition}\r\nContent-Type: ${safeType}\r\n\r\n`);
  // 필드 값은 본문이지만 파트 경계를 위조할 수 없게 줄바꿈을 제거한다
  const field = (name, value) => encoder.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${String(value).replace(/[\r\n]/g, '')}\r\n`);

  // multipart 규격: 각 파트 본문 뒤에는 \r\n--boundary 가 온다
  const head = partHeader(`name="file"; filename="${safeName}"`);
  const fileEnd = encoder.encode('\r\n');
  const tail = [field('mode', mode)];
  if (targetBytes !== undefined && targetBytes !== null) {
    tail.push(field('targetBytes', targetBytes));
  }
  if (maxSeconds !== undefined && maxSeconds !== null) {
    tail.push(field('maxSeconds', maxSeconds));
  }
  const closing = encoder.encode(`--${boundary}--\r\n`);

  // 앞(head) → file.stream() → 뒤(fileEnd + mode/targetBytes/maxSeconds + 종료 경계) 순서로 이어붙인 스트림.
  // pull 기반으로 한 청크씩만 내보내 소비 속도에 맞춰 역압이 유지된다(대용량에서 큐 무제한 증가 방지).
  const reader = file.stream().getReader();
  let sentHead = false, sentFile = false, sentEnd = false, sentClosing = false;
  const body = new ReadableStream({
    async pull(controller) {
      try {
        if (!sentHead) { sentHead = true; controller.enqueue(head); return; }
        if (!sentFile) {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) { sentFile = true; break; }
            if (value && value.byteLength > 0) { controller.enqueue(value); return; }
          }
        }
        if (!sentEnd) { sentEnd = true; controller.enqueue(fileEnd); return; }
        if (tail.length > 0) { controller.enqueue(tail.shift()); return; }
        if (!sentClosing) { sentClosing = true; controller.enqueue(closing); return; }
        controller.close();
      } catch (e) {
        controller.error(e);
      }
    },
    cancel() {
      reader.cancel().catch(() => {});
    }
  });

  const index = Math.floor(Math.random() * INSTANCE_COUNT);
  const response = await env.MEDIA_CONVERTER
    .getByName(`convert-${index}`)
    .fetch(new Request(CONVERT_URL, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
      body,
      duplex: 'half'
    }));

  let result = null;
  try {
    result = await response.json();
  } catch (e) {
    console.log('[미디어 변환] 컨테이너 응답을 JSON으로 해석할 수 없음');
  }

  if (!response.ok || result?.success !== true) {
    const fallback = `미디어 변환에 실패했습니다. (HTTP ${response.status})`;
    const message = typeof result?.error === 'string' && result.error ? result.error : fallback;
    console.log(`[미디어 변환] 실패 - status=${response.status}, code=${result?.code ?? '-'}, error=${message}`);
    throw new Error(message);
  }

  // 응답 계약 검증 — 형식이 어긋난 결과는 검열 입력으로 쓸 수 없으므로 예외로 전환(fail-closed)
  if (!Array.isArray(result.parts) || result.parts.length === 0) {
    throw new Error('미디어 변환 결과(parts)가 비어 있습니다.');
  }
  for (const part of result.parts) {
    if (typeof part?.base64 !== 'string' || part.base64.length === 0) {
      throw new Error('미디어 변환 결과의 base64 데이터가 올바르지 않습니다.');
    }
    if (typeof part?.mimeType !== 'string' || part.mimeType.length === 0) {
      throw new Error('미디어 변환 결과의 mimeType이 올바르지 않습니다.');
    }
    if (typeof part?.bytes !== 'number' || !Number.isFinite(part.bytes) || part.bytes <= 0) {
      throw new Error('미디어 변환 결과의 bytes가 올바르지 않습니다.');
    }
  }
  if (typeof result.mimeType !== 'string' || result.mimeType.length === 0) {
    throw new Error('미디어 변환 결과의 mimeType이 올바르지 않습니다.');
  }

  return {
    kind: result.kind,
    mimeType: result.mimeType,
    duration: result.duration,
    width: result.width,
    height: result.height,
    parts: result.parts
  };
}

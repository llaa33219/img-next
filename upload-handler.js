// ==============================
// 업로드 처리 관리
// ==============================

import { handleImageCensorship, handleVideoCensorship, handleAudioCensorship } from './censorship.js';
import { generateUniqueCode } from './utils.js';

// 확장자 → MIME 매핑 (브라우저가 MIME을 비워 보내거나 application/octet-stream으로 보낼 때의 폴백)
const IMAGE_EXTENSION_TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', heic: 'image/heic', heif: 'image/heif', jxl: 'image/jxl', bmp: 'image/bmp',
  tif: 'image/tiff', tiff: 'image/tiff', ico: 'image/x-icon', svg: 'image/svg+xml', psd: 'image/vnd.adobe.photoshop'
};
const VIDEO_EXTENSION_TYPES = {
  mp4: 'video/mp4', m4v: 'video/x-m4v', webm: 'video/webm', ogg: 'video/ogg', ogv: 'video/ogg',
  avi: 'video/x-msvideo', mov: 'video/quicktime', mkv: 'video/x-matroska', flv: 'video/x-flv',
  wmv: 'video/x-ms-wmv', ts: 'video/mp2t', mts: 'video/mp2t', m2ts: 'video/mp2t',
  '3gp': 'video/3gpp', '3g2': 'video/3gpp2', mpg: 'video/mpeg', mpeg: 'video/mpeg'
};
const AUDIO_EXTENSION_TYPES = ['mp3', 'wav', 'flac', 'm4a', 'aac', 'opus', 'ogg', 'oga', 'wma', 'amr', 'aiff', 'ape', 'alac'];
// 확장자 폴백 시 브라우저가 재생하는 표준 MIME으로 매핑 (audio/m4a·audio/opus는 뷰어에서 폴백되므로)
const AUDIO_EXTENSION_MIME = { m4a: 'audio/mp4', aac: 'audio/aac', opus: 'audio/ogg', oga: 'audio/ogg', mp3: 'audio/mpeg', aiff: 'audio/x-aiff' };
const GENERIC_TYPES = ['', 'application/octet-stream'];

// 파일 1개당 업로드 상한
const MAX_FILE_BYTES = 10737418240; // 10GB (청크 업로드 상한과 동일)

// 청크 업로드(/upload/chunk) 상수 — 청크는 각각 별도 요청으로 보내져 플랜별 요청 본문 한도를 우회한다
const CHUNK_PREFIX = '_chunk'; // 임시 청크·세션 메타 객체 접두어(검열 전 데이터 소스)
const CHUNK_MAX_BYTES = 50 * 1024 * 1024; // 청크 1개 상한
const CHUNK_UPLOAD_MAX_BYTES = 10737418240; // 조립 결과 상한 10GB
const CHUNK_MAX_PARTS = 220000; // 10GB / 50MB = 204800 + 여유
const UPLOAD_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

function fileExtension(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name || '');
  return m ? m[1].toLowerCase() : '';
}

/**
 * 업로드 파일을 image / video / audio / unsupported 로 분류하고 저장용 contentType을 정한다
 * @param {File} file
 * @returns {{kind:string, contentType:string}} - kind: 'image'|'video'|'audio'|'unsupported'
 */
function classifyUploadFile(file) {
  const type = (file.type || '').toLowerCase();
  const extension = fileExtension(file.name);

  if (type.startsWith('image/')) return { kind: 'image', contentType: type };
  if (type.startsWith('video/')) return { kind: 'video', contentType: type };
  if (type.startsWith('audio/')) return { kind: 'audio', contentType: type };

  // MIME이 비었거나 범용 값이면 확장자로 판단한다
  if (GENERIC_TYPES.includes(type)) {
    if (IMAGE_EXTENSION_TYPES[extension]) return { kind: 'image', contentType: IMAGE_EXTENSION_TYPES[extension] };
    if (VIDEO_EXTENSION_TYPES[extension]) return { kind: 'video', contentType: VIDEO_EXTENSION_TYPES[extension] };
    if (AUDIO_EXTENSION_TYPES.includes(extension)) return { kind: 'audio', contentType: AUDIO_EXTENSION_MIME[extension] || `audio/${extension}` };
  }

  return { kind: 'unsupported', contentType: type };
}
/**
 * 메인 업로드 처리 함수
 * @param {Request} request - 요청 객체
 * @param {Object} env - 환경 변수
 * @returns {Response} - 응답 객체
 */
export async function handleUpload(request, env) {
  const formData = await request.formData();
  const files = formData.getAll('file');
  let customName = formData.get('customName');

  if (!files || files.length === 0) {
    return new Response(JSON.stringify({ success: false, error: '파일이 제공되지 않았습니다.' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  // 1개 파일당 10GB 상한
  for (const file of files) {
    if (file.size > MAX_FILE_BYTES) {
      return new Response(JSON.stringify({ success: false, error: '파일 크기가 10GB를 초과하여 업로드할 수 없습니다.' }), {
        status: 400, headers: { 'Content-Type': 'application/json' }
      });
    }
  }

  // 이미지/영상이면 모든 형식 허용. 검열 입력 변환은 컨테이너(MediaConverter)가 수행한다.
  // MIME이 비었거나 application/octet-stream이면 확장자로 분류한다.
  const classified = new Map();
  for (const file of files) {
    const { kind, contentType } = classifyUploadFile(file);
    if (kind === 'unsupported') {
      return new Response(JSON.stringify({ success: false, error: '이미지, 영상 또는 음성 파일만 업로드할 수 있습니다.' }), {
        status: 400, headers: { 'Content-Type': 'application/json' }
      });
    }
    classified.set(file, { kind, contentType });
  }

  // 1) 검열 - 다중 업로드시 실패한 파일 수집, 단일 업로드시 즉시 중단
  console.log(`[검열 시작] ${files.length}개 파일 검열 시작`);
  const validFiles = [];
  const failedFiles = [];

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    console.log(`[검열 진행] ${i + 1}/${files.length} - ${file.name || 'Unknown'}, ${classified.get(file).kind}, ${(file.size / 1024 / 1024).toFixed(2)}MB`);

    try {
      // 분류된 kind 기준으로 검열 경로 선택 (MIME이 비어 있어도 확장자 분류 결과를 따른다)
      const { kind } = classified.get(file);
      const r = kind === 'image'
        ? await handleImageCensorship(file, env)
        : kind === 'audio'
          ? await handleAudioCensorship(file, env)
          : await handleVideoCensorship(file, env);

      if (!r.ok) {
        console.log(`[검열 실패] ${i + 1}번째 파일에서 검열 실패`);
        // 기존 응답에서 에러 메시지 추출
        let errorMessage = '알 수 없는 오류';
        try {
          const responseText = await r.response.text();
          const errorData = JSON.parse(responseText);
          errorMessage = errorData.error || errorMessage;
        } catch (e) {
          console.log('에러 메시지 파싱 실패:', e);
        }

        const fileInfo = {
          index: i + 1,
          name: file.name || 'Unknown',
          error: errorMessage
        };
        failedFiles.push(fileInfo);

        // 단일 파일 업로드시에만 즉시 중단
        if (files.length === 1) {
          return new Response(JSON.stringify({
            success: false,
            error: `파일 검열 실패: ${errorMessage}`
          }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }
      } else {
        console.log(`[검열 통과] ${i + 1}번째 파일 검열 통과`);
        validFiles.push({ file, index: i + 1, contentType: classified.get(file).contentType });
      }
    } catch (e) {
      console.log(`[검열 오류] ${i + 1}번째 파일 검열 중 오류:`, e);
      const fileInfo = {
        index: i + 1,
        name: file.name || 'Unknown',
        error: `검열 중 오류: ${e.message}`
      };
      failedFiles.push(fileInfo);

      // 단일 파일 업로드시에만 즉시 중단
      if (files.length === 1) {
        return new Response(JSON.stringify({
          success: false,
          error: `파일 검열 중 오류: ${e.message}`
        }), { status: 500, headers: { 'Content-Type': 'application/json' } });
      }
    }
  }

  console.log(`[검열 완료] ${validFiles.length}개 파일 검열 통과, ${failedFiles.length}개 파일 실패`);

  // 모든 파일이 실패한 경우
  if (validFiles.length === 0) {
    return new Response(JSON.stringify({
      success: false,
      error: '모든 파일이 검열에 실패했습니다.',
      failedFiles: failedFiles
    }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  }

  // 2) R2 업로드 - 검열 통과한 파일들만 업로드
  let codes = [];
  const uploadSuccessFiles = [];
  const uploadFailedFiles = [];

  if (customName && validFiles.length === 1) {
    customName = customName.replace(/ /g, "_");
    try {
      if (await env.IMAGES.get(customName)) {
        return new Response(JSON.stringify({
          success: false,
          error: '이미 사용 중인 이름입니다. 다른 이름을 선택해주세요.'
        }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      console.log(`[R2 업로드] 커스텀 이름으로 업로드 시작: ${customName}`);
      await env.IMAGES.put(customName, validFiles[0].file.stream(), {
        httpMetadata: { contentType: validFiles[0].contentType },
        size: validFiles[0].file.size
      });
      codes.push(customName);
      uploadSuccessFiles.push({
        index: validFiles[0].index,
        name: validFiles[0].file.name || 'Unknown',
        code: customName
      });
      console.log(`[R2 업로드] 커스텀 이름 업로드 완료: ${customName}`);
    } catch (e) {
      console.log(`[R2 업로드 실패] 커스텀 이름 업로드 오류:`, e);
      return new Response(JSON.stringify({
        success: false,
        error: `파일 업로드 실패: ${e.message}`
      }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    }
  } else {
    console.log(`[R2 업로드] ${validFiles.length}개 파일 업로드 시작`);
    for (let i = 0; i < validFiles.length; i++) {
      const { file, index, contentType } = validFiles[i];
      try {
        console.log(`[R2 업로드] ${i + 1}/${validFiles.length} - ${file.name || 'Unknown'} 업로드 중...`);
        const code = await generateUniqueCode(env);
        await env.IMAGES.put(code, file.stream(), {
          httpMetadata: { contentType },
          size: file.size
        });
        codes.push(code);
        uploadSuccessFiles.push({
          index: index,
          name: file.name || 'Unknown',
          code: code
        });
        console.log(`[R2 업로드] ${i + 1}/${validFiles.length} - 업로드 완료: ${code}`);
      } catch (e) {
        console.log(`[R2 업로드 실패] ${index}번째 파일 업로드 오류:`, e);
        uploadFailedFiles.push({
          index: index,
          name: file.name || 'Unknown',
          error: `업로드 실패: ${e.message}`
        });

        // 단일 파일 업로드시에만 즉시 중단
        if (validFiles.length === 1) {
          return new Response(JSON.stringify({
            success: false,
            error: `파일 업로드 실패: ${e.message}`
          }), { status: 500, headers: { 'Content-Type': 'application/json' } });
        }
      }
    }
    console.log(`[R2 업로드] ${uploadSuccessFiles.length}개 파일 업로드 성공, ${uploadFailedFiles.length}개 파일 업로드 실패`);
  }

  // 모든 업로드가 실패한 경우
  if (codes.length === 0) {
    return new Response(JSON.stringify({
      success: false,
      error: '모든 파일 업로드에 실패했습니다.',
      failedFiles: [...failedFiles, ...uploadFailedFiles]
    }), { status: 500, headers: { 'Content-Type': 'application/json' } });
  }

  const host = request.headers.get('host') || 'example.com';
  const finalUrl = codes.length > 0 ? `https://${host}/${codes.join(",")}` : null;
  const rawUrls = codes.map(code => `https://${host}/${code}?raw=1`);
  console.log(">>> 업로드 완료 =>", finalUrl);

  // 전체 실패한 파일 목록 (검열 실패 + 업로드 실패)
  const allFailedFiles = [...failedFiles, ...uploadFailedFiles];

  // API 응답에 성공/실패 정보 포함
  const responseData = {
    success: codes.length > 0,
    url: finalUrl,
    rawUrls: rawUrls,
    codes: codes,
    uploadedFiles: uploadSuccessFiles,
    totalFiles: files.length,
    successCount: uploadSuccessFiles.length,
    failureCount: allFailedFiles.length
  };

  // 실패한 파일이 있으면 추가 정보 포함
  if (allFailedFiles.length > 0) {
    responseData.failedFiles = allFailedFiles;
    responseData.message = `${uploadSuccessFiles.length}개 파일 업로드 성공, ${allFailedFiles.length}개 파일 실패`;
  }

  return new Response(JSON.stringify(responseData), {
    headers: { 'Content-Type': 'application/json' }
  });
}

// ==============================
// 대용량 청크 업로드 (/upload/chunk)
// ==============================
// 프로토콜: POST /upload/chunk  본문 = 청크 바이너리 스트림(request.body 그대로, multipart 아님)
//   헤더: X-Upload-Id(영숫자/- 8~64자), X-Chunk-Index(0-based), X-Chunk-Total(양의 정수),
//         모든 청크 — X-File-Type(MIME), X-File-Name(확장자 폴백용), 선택 — X-Custom-Name
//         마지막 청크에만 추가 필수 — X-File-Size(전체 바이트)
//   응답: 중간 청크 {success, received, total} / 마지막 청크는 기존 /upload 응답과 동일 형태
// 청크(≤50MB)는 버퍼링해 R2 임시 키 `_chunk/{uploadId}/{index}`에 저장하고(R2 put은 길이 미지정 스트림 거부),
// 동시에 R2 네이티브 multipart 의 파트로 올린다. 검열은 임시 객체의 조립 스트림으로 수행하고,
// 통과하면 complete()만 호출해 서버측 조립한다 — 클라이언트→Worker 전송은 1회이고 재조립 put 이 없다.
// 세션 메타(`_chunk/{uploadId}/meta`)에 최종 키·R2 uploadId 를 두고, 파트 etag 는 `_chunk/{uploadId}/part/{index}`에 파트별로 저장한다.

/**
 * 청크 헤더를 검증해 파싱한다
 * @param {Request} request
 * @returns {Object|null} - { uploadId, index, total } 또는 null(형식 오류)
 */
function parseChunkHeaders(request) {
  const h = request.headers;
  const uploadId = h.get('X-Upload-Id') || '';
  const indexStr = h.get('X-Chunk-Index') || '';
  const totalStr = h.get('X-Chunk-Total') || '';
  if (!UPLOAD_ID_RE.test(uploadId)) return null;
  // 정수만 허용 ('1.5', '1e3', ' 3' 같은 값 거부)
  if (!/^\d+$/.test(indexStr) || !/^\d+$/.test(totalStr)) return null;
  const index = Number(indexStr);
  const total = Number(totalStr);
  if (total < 1 || total > CHUNK_MAX_PARTS) return null;
  if (index >= total) return null;
  return { uploadId, index, total };
}

function chunkJson(payload, status) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function chunkKey(uploadId, index) {
  return `${CHUNK_PREFIX}/${uploadId}/${index}`;
}

// 세션 메타: 최종 키와 R2 multipart uploadId (첫 청크에서 생성, 이후 청크가 읽어 resume 한다)
function chunkMetaKey(uploadId) {
  return `${CHUNK_PREFIX}/${uploadId}/meta`;
}

// 파트별 메타: uploadPart 가 돌려준 {etag, partNumber} (파트당 1개 객체 — 메타 read-modify-write 경합 없음)
function chunkPartMetaKey(uploadId, index) {
  return `${CHUNK_PREFIX}/${uploadId}/part/${index}`;
}

/**
 * 임시 청크 파트 전체 삭제 (성공/실패 모두에서 호출) — 세션 메타와 파트별 etag 메타도 함께 지운다
 * R2 list 는 최종 일관성이 보장되지 않아 방금 put 한 파트가 누락될 수 있으므로 0..total-1 키를 직접 삭제한다
 */
async function deleteChunks(env, uploadId, total) {
  const keys = [];
  for (let i = 0; i < total; i++) keys.push(chunkKey(uploadId, i), chunkPartMetaKey(uploadId, i));
  keys.push(chunkMetaKey(uploadId));
  // R2 일괄 delete 는 호출당 최대 1000개 키까지이므로 1000개씩 나눠 삭제한다
  for (let i = 0; i < keys.length; i += 1000) {
    const batch = keys.slice(i, i + 1000);
    try {
      await env.IMAGES.delete(batch);
    } catch (e) {
      // 일괄 삭제 미지원/실패 시 해당 배치만 개별 삭제로 폴백
      await Promise.allSettled(batch.map(k => env.IMAGES.delete(k)));
    }
  }
}

/**
 * 업로드 실패 정리 — 진행 중이던 R2 multipart 업로드를 폐기하고(파트는 complete 전까지 객체가 아니므로 abort 로만 사라진다)
 * 임시 청크·세션 메타·파트 메타를 모두 삭제한다. abort 는 이미 폐기된 업로드일 수 있어(7일 자동 abort, 병행 호출) 실패를 무시한다.
 */
async function cleanupFailedChunkUpload(env, uploadId, total, mpu) {
  try {
    await mpu.abort();
  } catch (e) {
    console.log(`[청크 업로드] multipart abort 실패(무시) uploadId=${uploadId}:`, e);
  }
  await deleteChunks(env, uploadId, total);
}

/**
 * 파트들을 순서대로 이어붙인 새 조립 스트림을 만든다 (검열용 — 호출마다 별도 스트림)
 * 파트당 메모리는 R2 가 내보내는 chunk 단위에 한정된다.
 * @param {Object} env
 * @param {string} uploadId
 * @param {number} total
 * @returns {ReadableStream}
 */
function createAssembledStream(env, uploadId, total) {
  return new ReadableStream({
    async start(controller) {
      try {
        for (let i = 0; i < total; i++) {
          const obj = await env.IMAGES.get(chunkKey(uploadId, i));
          if (!obj) throw new Error(`청크 ${i}번을 읽을 수 없습니다.`);
          for await (const chunk of obj.body) controller.enqueue(chunk);
        }
        controller.close();
      } catch (e) {
        controller.error(e);
      }
    }
  });
}

/**
 * 조립 스트림을 기존 File 인터페이스와 호환되는 객체로 감싼다.
 * censorship.js → media-converter.js 는 file 을 FormData 에 넣지 않고 stream() 을 multipart 본문으로 직접 스트리밍한다.
 * 내부 버퍼는 빈 File 이고 size/stream 만 재정의한다 — Workers 의 FormData 직렬화는 내부 버퍼를 쓰므로
 * 이 객체를 FormData 로 보내면 안 된다(media-converter.js 참고).
 * stream() 은 호출될 때마다 새 조립 스트림을 반환한다(한 번 소비된 스트림 재사용 방지).
 * arrayBuffer() 는 대용량에서 메모리를 초과하므로 명확한 에러를 던진다.
 * @param {Object} env
 * @param {string} uploadId
 * @param {number} total
 * @param {Object} meta - { name, type, size }
 * @returns {File}
 */
function createAssembledFile(env, uploadId, total, { name, type, size }) {
  const file = new File([new Uint8Array(0)], name, { type });
  Object.defineProperty(file, 'size', { value: size });
  Object.defineProperty(file, 'stream', {
    value: () => createAssembledStream(env, uploadId, total)
  });
  Object.defineProperty(file, 'arrayBuffer', {
    value: async () => { throw new Error('청크 업로드 파일은 arrayBuffer()로 읽을 수 없습니다.'); }
  });
  return file;
}

/**
 * 청크 업로드 처리 함수
 * @param {Request} request
 * @param {Object} env
 * @returns {Response}
 */
export async function handleChunkUpload(request, env) {
  const parsed = parseChunkHeaders(request);
  if (!parsed) {
    return chunkJson({ success: false, error: '청크 헤더가 올바르지 않습니다. (X-Upload-Id / X-Chunk-Index / X-Chunk-Total)' }, 400);
  }
  const { uploadId, index, total } = parsed;

  // 선검사: Content-Length 가 명시적으로 상한을 넘으면 본문을 읽기 전에 거부
  const declared = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > CHUNK_MAX_BYTES) {
    return chunkJson({ success: false, error: '청크 크기가 50MB를 초과하여 업로드할 수 없습니다.' }, 413);
  }

  // 청크(≤50MB)를 버퍼링한다 — R2 put/uploadPart 는 길이 미지정 스트림을 거부한다.
  // 브라우저가 Content-Length 없이 chunked 로 전송하면 request.body 의 길이를 알 수 없다.
  let buf;
  try {
    buf = await request.arrayBuffer();
  } catch (e) {
    console.log(`[청크 업로드] 본문 읽기 실패 uploadId=${uploadId} index=${index}:`, e);
    return chunkJson({ success: false, error: `청크 저장 실패: ${e.message}` }, 500);
  }
  if (buf.byteLength > CHUNK_MAX_BYTES) {
    return chunkJson({ success: false, error: '청크 크기가 50MB를 초과하여 업로드할 수 없습니다.' }, 413);
  }

  // 1) 세션 확정 — 첫 청크(index 0)에서 최종 키를 정하고 R2 multipart 업로드를 만든다.
  //    최종 키는 커스텀 이름(중복 검사) 또는 generateUniqueCode. 이후 청크는 세션 메타의 키·uploadId 로 resume 한다.
  //    contentType 은 multipart 생성 시 확정되므로 X-File-Type 을 모든 청크가 보낸다(프론트가 보장).
  const isLast = index === total - 1;
  const fileType = (request.headers.get('X-File-Type') || '').toLowerCase();
  // 세션 메타가 이미 있으면(첫 청크 재전송) 그 키·uploadId 를 그대로 재사용한다 — multipart 를 새로 만들지 않는다
  const existingMeta = await env.IMAGES.get(chunkMetaKey(uploadId));
  let meta;
  if (existingMeta) {
    meta = JSON.parse(await existingMeta.text());
  } else if (index === 0) {
    // 첫 청크에서 contentType 이 확정되므로 X-File-Type 은 필수다 (프론트가 모든 청크에 보낸다)
    if (!fileType) {
      return chunkJson({ success: false, error: "첫 청크에는 X-File-Type 헤더가 필요합니다." }, 400);
    }
    // 파일명은 선택 — 브라우저가 MIME 을 비워 보내면(.heic 등) 확장자로 contentType 을 판정하는 데 쓰인다
    let firstFileName = request.headers.get('X-File-Name') || '';
    try { firstFileName = decodeURIComponent(firstFileName); } catch (e) { /* 인코딩이 아닌 원문은 그대로 */ }
    let customName = request.headers.get('X-Custom-Name') || '';
    try { customName = decodeURIComponent(customName); } catch (e) { /* 인코딩이 아닌 원문은 그대로 */ }
    if (customName) customName = customName.replace(/ /g, "_");
    const { contentType } = classifyUploadFile({ name: firstFileName, type: fileType });
    let finalKey;
    let mpu0;
    try {
      if (customName) {
        if (await env.IMAGES.get(customName)) {
          return chunkJson({ success: false, error: '이미 사용 중인 이름입니다. 다른 이름을 선택해주세요.' }, 400);
        }
        finalKey = customName;
        console.log(`[청크 업로드] 커스텀 이름으로 업로드 시작: ${customName}`);
      } else {
        finalKey = await generateUniqueCode(env);
      }
      const mpu = await env.IMAGES.createMultipartUpload(finalKey, { httpMetadata: { contentType } });
      mpu0 = mpu;
      meta = { r2UploadId: mpu.uploadId, key: finalKey, total };
      await env.IMAGES.put(chunkMetaKey(uploadId), JSON.stringify(meta), { httpMetadata: { contentType: 'application/json' } });
    } catch (e) {
      console.log(`[청크 업로드] multipart 생성 실패 uploadId=${uploadId}:`, e);
      if (mpu0) { try { await mpu0.abort(); } catch (e2) { /* 이미 폐기됨 */ } }
      return chunkJson({ success: false, error: `청크 저장 실패: ${e.message}` }, 500);
    }
  } else {
    return chunkJson({ success: false, error: '업로드 세션을 찾을 수 없습니다. 업로드를 처음부터 다시 시작해주세요.' }, 400);
  }
  const mpu = env.IMAGES.resumeMultipartUpload(meta.key, meta.r2UploadId);

  // 2) 청크 저장 — 검열용 임시 객체(조립 스트림의 데이터 소스) + R2 multipart 파트(서버측 조립용)
  try {
    await env.IMAGES.put(chunkKey(uploadId, index), buf, {
      httpMetadata: { contentType: 'application/octet-stream' }
    });
    const part = await mpu.uploadPart(index + 1, buf);
    await env.IMAGES.put(chunkPartMetaKey(uploadId, index), JSON.stringify({ etag: part.etag, partNumber: part.partNumber }), {
      httpMetadata: { contentType: 'application/json' }
    });
  } catch (e) {
    // 파트 업로드에 실패한 세션은 더 이상 complete 할 수 없다(multipart 가 이미 폐기됐을 수도 있다) —
    // 임시 객체·세션 메타까지 지워 재시도 시 "처음부터 다시 시작"으로 명확하게 복구되게 한다
    console.log(`[청크 업로드] R2 저장 실패 uploadId=${uploadId} index=${index}:`, e);
    await cleanupFailedChunkUpload(env, uploadId, total, mpu);
    return chunkJson({ success: false, error: `청크 저장 실패: ${e.message}` }, 500);
  }

  // 마지막 청크가 아니면 여기서 응답하고 끝
  if (!isLast) {
    return chunkJson({ success: true, received: index + 1, total }, 200);
  }

  // ---- 마지막 청크 ----
  // a) 파일 메타데이터 필수 검증 + 총 크기 상한 (10GB)
  // 프론트엔드가 비ASCII 파일명을 encodeURIComponent로 전송하므로 디코딩 (헤더는 ISO-8859-1만 허용)
  let fileName = request.headers.get('X-File-Name') || '';
  try { fileName = decodeURIComponent(fileName); } catch (e) { /* 인코딩이 아닌 원문은 그대로 사용 */ }
  const fileSizeStr = request.headers.get('X-File-Size') || '';
  if (!fileName || !fileType || !/^\d+$/.test(fileSizeStr)) {
    await cleanupFailedChunkUpload(env, uploadId, total, mpu);
    return chunkJson({ success: false, error: '마지막 청크에는 X-File-Name / X-File-Type / X-File-Size 헤더가 필요합니다.' }, 400);
  }
  const fileSize = Number(fileSizeStr);
  if (fileSize > CHUNK_UPLOAD_MAX_BYTES) {
    await cleanupFailedChunkUpload(env, uploadId, total, mpu);
    return chunkJson({ success: false, error: '파일 크기가 10GB를 초과하여 업로드할 수 없습니다.' }, 400);
  }

  // b) 전 파트 존재 확인 — 파트별 etag 메타가 있어야 complete 가능하다
  const uploadedParts = [];
  for (let i = 0; i < total; i++) {
    const partMeta = await env.IMAGES.get(chunkPartMetaKey(uploadId, i));
    if (!partMeta) {
      await cleanupFailedChunkUpload(env, uploadId, total, mpu);
      return chunkJson({ success: false, error: `업로드가 완전하지 않습니다. 누락된 청크: ${i}번` }, 400);
    }
    uploadedParts.push(JSON.parse(await partMeta.text()));
  }

  // c) 분류: 기타(이미지/영상/음성이 아닌 파일) → 400 + 임시 정리
  const { kind } = classifyUploadFile({ name: fileName, type: fileType });
  if (kind === 'unsupported') {
    await cleanupFailedChunkUpload(env, uploadId, total, mpu);
    return chunkJson({
      success: false,
      error: '이미지, 영상 또는 음성 파일만 업로드할 수 있습니다.'
    }, 400);
  }

  // d) 검열: 조립 스트림을 File 형태로 감싸 기존 검열 경로 재사용 (censorship.js 무변경)
  console.log(`[청크 업로드] 조립 완료 → 검열 시작: ${fileName}, ${kind}, ${(fileSize / 1024 / 1024).toFixed(2)}MB (${total}청크)`);
  const file = createAssembledFile(env, uploadId, total, { name: fileName, type: fileType, size: fileSize });
  let r;
  try {
    r = kind === 'image'
      ? await handleImageCensorship(file, env)
      : kind === 'audio'
        ? await handleAudioCensorship(file, env)
        : await handleVideoCensorship(file, env);
  } catch (e) {
    console.log(`[청크 업로드] 검열 중 오류:`, e);
    await cleanupFailedChunkUpload(env, uploadId, total, mpu);
    return chunkJson({ success: false, error: `파일 검열 중 오류: ${e.message}` }, 500);
  }
  if (!r.ok) {
    // 기존 /upload 와 동일하게 응답 본문에서 에러 메시지 추출
    let errorMessage = '알 수 없는 오류';
    try {
      const responseText = await r.response.text();
      errorMessage = JSON.parse(responseText).error || errorMessage;
    } catch (e) {
      console.log('에러 메시지 파싱 실패:', e);
    }
    console.log(`[청크 업로드] 검열 실패 - 임시 청크 정리: ${errorMessage}`);
    await cleanupFailedChunkUpload(env, uploadId, total, mpu);
    return chunkJson({ success: false, error: `파일 검열 실패: ${errorMessage}` }, 400);
  }

  // e) 검열 통과 → complete(): 이미 올라간 파트들을 R2 서버측에서 조립한다(데이터 재전송 없음)
  try {
    await mpu.complete(uploadedParts);
  } catch (e) {
    console.log(`[청크 업로드] multipart complete 실패:`, e);
    await cleanupFailedChunkUpload(env, uploadId, total, mpu);
    return chunkJson({ success: false, error: `파일 업로드 실패: ${e.message}` }, 500);
  }

  // f) 임시 파트 전체 삭제
  await deleteChunks(env, uploadId, total);

  // g) 응답: 기존 /upload 응답 형태 그대로 (단일 파일)
  const host = request.headers.get('host') || 'example.com';
  const finalKey = meta.key;
  const finalUrl = `https://${host}/${finalKey}`;
  console.log(`[청크 업로드] 완료 (${total}청크) =>`, finalUrl);

  const uploadSuccessFiles = [{ index: 1, name: fileName, code: finalKey }];
  return chunkJson({
    success: true,
    url: finalUrl,
    rawUrls: [`https://${host}/${finalKey}?raw=1`],
    codes: [finalKey],
    uploadedFiles: uploadSuccessFiles,
    totalFiles: 1,
    successCount: 1,
    failureCount: 0
  }, 200);
}


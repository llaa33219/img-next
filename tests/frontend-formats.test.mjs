// 뷰어 미디어 태그 렌더링, API 문서, 프런트엔드/워커 소스 형식 지원 테스트
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderMediaTag, renderHTML, renderApiDocs } from '../html-templates.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

let passed = 0, failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name} ${extra}`); }
}

// --- 1. renderMediaTag 테스트 ---
console.log('\n[1] renderMediaTag');
{
  const jpeg = renderMediaTag('abc123', 'image/jpeg', 'example.com');
  check('image/jpeg → <img', jpeg.startsWith('<img ') && jpeg.includes('https://example.com/abc123?raw=1'), jpeg);

  const mp4 = renderMediaTag('vid1', 'video/mp4', 'example.com');
  check('video/mp4 → <video', mp4.startsWith('<video ') && mp4.includes('https://example.com/vid1?raw=1'), mp4);

  const webm = renderMediaTag('vid2', 'video/webm', 'example.com');
  check('video/webm → <video', webm.startsWith('<video ') && webm.includes('https://example.com/vid2?raw=1'), webm);

  const heic = renderMediaTag('pic1', 'image/heic', 'example.com');
  check('image/heic → media-fallback + download', heic.includes('media-fallback') && heic.includes('download') && heic.includes('https://example.com/pic1?raw=1'), heic);

  const jxl = renderMediaTag('pic2', 'image/jxl', 'example.com');
  check('image/jxl → fallback', jxl.includes('media-fallback') && jxl.includes('download'), jxl);

  const avi = renderMediaTag('vid3', 'video/x-msvideo', 'example.com');
  check('video/x-msvideo → fallback', avi.includes('media-fallback') && avi.includes('download'), avi);

  const mkv = renderMediaTag('vid4', 'video/x-matroska', 'example.com');
  check('video/x-matroska → fallback', mkv.includes('media-fallback') && mkv.includes('download'), mkv);

  const svg = renderMediaTag('vec1', 'image/svg+xml', 'example.com');
  check('image/svg+xml → <img', svg.startsWith('<img ') && svg.includes('https://example.com/vec1?raw=1'), svg);

  const xss = renderMediaTag('<script>', 'image/png', 'example.com');
  check('XSS code 이스케이프 (&lt;script&gt;)', xss.includes('&lt;script&gt;') && !xss.includes('<script>'), xss);

  const normalized = renderMediaTag('norm1', 'IMAGE/PNG; charset=x', 'example.com');
  check('contentType 대문자/파라미터 정규화 → <img', normalized.startsWith('<img ') && normalized.includes('https://example.com/norm1?raw=1'), normalized);

  const mp3 = renderMediaTag('snd1', 'audio/mpeg', 'example.com');
  check('audio/mpeg → <audio', mp3.startsWith('<audio ') && mp3.includes('src="https://example.com/snd1?raw=1"') && mp3.includes('controls'), mp3);

  const wav = renderMediaTag('snd2', 'audio/wav', 'example.com');
  check('audio/wav → <audio', wav.startsWith('<audio ') && wav.includes('https://example.com/snd2?raw=1'), wav);

  const wma = renderMediaTag('snd3', 'audio/x-ms-wma', 'example.com');
  check('audio/x-ms-wma(미지원) → media-fallback + download', wma.includes('media-fallback') && wma.includes('download') && !wma.includes('<audio'), wma);

  const audioXss = renderMediaTag('<script>', 'audio/mpeg', 'example.com');
  check('audio 태그도 XSS code 이스케이프 (&lt;script&gt;)', audioXss.includes('&lt;script&gt;') && !audioXss.includes('<script>'), audioXss);
}

// --- 2. renderApiDocs 테스트 ---
console.log('\n[2] renderApiDocs');
{
  const docs = renderApiDocs('host');
  check("'모든 이미지 형식' 포함", docs.includes('모든 이미지 형식'));
  check("'모든 동영상 형식' 포함", docs.includes('모든 동영상 형식'));
  check("'모든 음성 형식' 포함", docs.includes('모든 음성 형식'));
  check("'파일당 최대 10GB' 포함", docs.includes('파일당 최대 10GB'));
  check("옛 한정 목록('이미지: JPEG, PNG, GIF, WEBP') 부재", !docs.includes('이미지: JPEG, PNG, GIF, WEBP'));
}

// --- 3. 소스 파일 검사 ---
console.log('\n[3] 소스 파일 검사');
{
  const scriptMin = fs.readFileSync(path.join(rootDir, 'script.min.js'), 'utf8');
  const compressMatches = scriptMin.match(/용량 조정/g) || [];
  check("script.min.js에 '용량 조정' 0건", compressMatches.length === 0, `count=${compressMatches.length}`);
  check("script.min.js: response.json() 직접 호출 부재", !/response\s*\.\s*json\s*\(/.test(scriptMin));
  check("script.min.js: 비JSON 응답을 위한 JSON.parse 사용", /JSON\s*\.\s*parse\s*\(/.test(scriptMin));
  check("script.min.js: 상태코드 413 분기 존재", /response\s*\.\s*status\s*===\s*413\b/.test(scriptMin));
  check("script.min.js: 청크 업로드 엔드포인트 'upload/chunk' 존재", scriptMin.includes('upload/chunk'));
  check("script.min.js: 청크 헤더 'X-Upload-Id' 존재", scriptMin.includes('X-Upload-Id'));
  check("script.min.js: 청크 크기 상수(CHUNK_SIZE 또는 50*1024*1024) 존재", /CHUNK_SIZE|50\s*\*\s*1024\s*\*\s*1024/.test(scriptMin));
  check("script.min.js: 업로드 ID 생성 'crypto.randomUUID' 존재", scriptMin.includes('crypto.randomUUID'));
  check("script.min.js: 파일 분할 'slice(' 존재", scriptMin.includes('slice('));
  check("script.min.js: 재시도 로직(MAX_RETRIES 또는 retries) 존재", /\b(MAX_RETRIES|retries)\b/.test(scriptMin));
  check("script.min.js: 10GB 파일 크기 상한 검사 존재", /10737418240|10\s*\*\s*1024\s*\*\s*1024\s*\*\s*1024/.test(scriptMin));
  check("script.min.js: 커스텀 이름 사전 차단 문구('영문, 숫자, 기호만') 부재", !scriptMin.includes('영문, 숫자, 기호만'));
  // 진행 표시: 실제 검열(분석) 단계만 '검열 중(세부 내용)...', 전송·저장 단계는 '업로드 중...' — 저장을 검열이라고 표시하면 오해를 부른다
  check("script.min.js: 청크 진행 문구 '업로드 중... (' 부재", !scriptMin.includes("업로드 중... ("));
  check("script.min.js: 구형 진행 문구 '검열 중...' 부재(세부 내용 괄호 필수)", !scriptMin.includes("검열 중..."));
  check("script.min.js: 청크 전송 단계 '업로드 중(파일 전송 N/M)...' 존재", scriptMin.includes("업로드 중(파일 전송 ${index + 1}/${total})..."));
  check("script.min.js: 청크 전송 단계 옛 문구 '검열 중(파일 전송' 부재", !scriptMin.includes("검열 중(파일 전송"));
  check("script.min.js: 서버 검열 대기 '검열 중(콘텐츠 분석)...' 존재", scriptMin.includes("검열 중(콘텐츠 분석)..."));
  check("script.min.js: 저장 단계 '업로드 중...' 존재", scriptMin.includes("'업로드 중...'"));
  check("script.min.js: 저장 단계 옛 문구 '검열 중(저장)' 부재", !scriptMin.includes("검열 중(저장)"));
  check(
    "script.min.js: X-Custom-Name을 encodeURIComponent로 전송",
    /headers\['X-Custom-Name'\]\s*=\s*encodeURIComponent\s*\(/.test(scriptMin) ||
      (/const\s+sendCustomName\s*=\s*customName\s*\?\s*encodeURIComponent\s*\(\s*customName\s*\)\s*:\s*''/.test(scriptMin) &&
        /headers\['X-Custom-Name'\]\s*=\s*sendCustomName/.test(scriptMin))
  );

  const indexHtml = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  const acceptMatch = indexHtml.match(/accept="([^"]*)"/);
  check("index.html accept에 '.heic' 포함", Boolean(acceptMatch && acceptMatch[1].includes('.heic')), acceptMatch ? acceptMatch[1] : 'no accept');
  check("index.html accept에 'audio/*' 포함", Boolean(acceptMatch && acceptMatch[1].split(',').includes('audio/*')), acceptMatch ? acceptMatch[1] : 'no accept');
  check("index.html accept에 음성 확장자(.mp3/.wav/.flac/.m4a) 포함", Boolean(acceptMatch && ['.mp3', '.wav', '.flac', '.m4a'].every(ext => acceptMatch[1].split(',').includes(ext))), acceptMatch ? acceptMatch[1] : 'no accept');

  const workerJs = fs.readFileSync(path.join(rootDir, '_worker.js'), 'utf8');
  check('_worker.js에 "export { MediaConverter }" 존재', workerJs.includes('export { MediaConverter }'));
}

// --- 4. renderHTML 테스트 ---
console.log('\n[4] renderHTML');
{
  const html = renderHTML('<img>', 'host');
  check('renderHTML 문자열 반환', typeof html === 'string' && html.includes('<img>'));
  check('.media-fallback CSS 포함', html.includes('.media-fallback'));
}

// --- 5. Cloudflare Workers 전환 설정 검사 ---
console.log('\n[5] Cloudflare Workers 전환 설정');
{
  const wranglerConfig = fs.readFileSync(path.join(rootDir, 'wrangler.jsonc'), 'utf8');
  check('wrangler.jsonc에 "binding": "ASSETS" 포함', wranglerConfig.includes('"binding": "ASSETS"'));
  check('wrangler.jsonc에 "run_worker_first": true 포함', wranglerConfig.includes('"run_worker_first": true'));
  check('wrangler.jsonc에 "bucket_name": "my-image-bucket" 포함', wranglerConfig.includes('"bucket_name": "my-image-bucket"'));

  const assetsIgnorePath = path.join(rootDir, '.assetsignore');
  const assetsIgnoreExists = fs.existsSync(assetsIgnorePath);
  check('.assetsignore 파일 존재', assetsIgnoreExists);
  if (assetsIgnoreExists) {
    const assetsIgnoreLines = fs.readFileSync(assetsIgnorePath, 'utf8')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean);
    check(".assetsignore에 '_worker.js' 포함", assetsIgnoreLines.includes('_worker.js'));
    check(".assetsignore에 'container/' 포함", assetsIgnoreLines.includes('container/'));
    check(".assetsignore에 'tests/' 포함", assetsIgnoreLines.includes('tests/'));
    check(".assetsignore에 'index.html' 미포함", !assetsIgnoreLines.includes('index.html'));
    check(".assetsignore에 'script.min.js' 미포함", !assetsIgnoreLines.includes('script.min.js'));
  }

  const workerJs = fs.readFileSync(path.join(rootDir, '_worker.js'), 'utf8');
  check("_worker.js에 'Content-Security-Policy' 포함", workerJs.includes('Content-Security-Policy'));
  const workerCspMatch = workerJs.match(/const\s+CSP_POLICY\s*=\s*"([^"]+)"/);
  check('_worker.js에 CSP_POLICY 상수 존재', Boolean(workerCspMatch));

  const headersFile = fs.readFileSync(path.join(rootDir, '_headers'), 'utf8');
  const headersCspMatch = headersFile.match(/Content-Security-Policy:\s*(.+)/);
  const headersCsp = headersCspMatch ? headersCspMatch[1].trim() : null;
  const workerCsp = workerCspMatch ? workerCspMatch[1] : null;
  check(
    '_headers와 _worker.js CSP_POLICY 값 일치',
    Boolean(headersCsp && workerCsp && headersCsp === workerCsp),
    `headers=${JSON.stringify(headersCsp)} worker=${JSON.stringify(workerCsp)}`
  );
}

console.log(`\n===== ${passed} passed, ${failed} failed =====`);
process.exit(failed ? 1 : 0);

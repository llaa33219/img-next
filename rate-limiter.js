// ==============================
// 레이트 리미팅 관리
// ==============================

// IP별 요청 기록 및 차단 관리
const rateLimitData = new Map();
const blockedIPs = new Map();

// 청크 업로드 세션 추적: Map<ip, Map<uploadId, {startedAt, lastSeen}>>
// 청크는 요청 수가 아니라 "동시 진행 업로드 세션 수"와 "세션 시작 빈도"로 제한한다.
const chunkSessionData = new Map();
const CHUNK_MAX_CONCURRENT_SESSIONS = 5;
const CHUNK_SESSION_TTL_MS = 3600000; // 1시간 무활동 세션은 정리

/**
 * 레이트 리미팅 검사 함수
 * @param {string} clientIP - 클라이언트 IP 주소
 * @returns {Object} - 차단 여부와 관련 정보
 */
export function checkRateLimit(clientIP) {
  const now = Date.now();
  
  // 차단된 IP 확인
  if (blockedIPs.has(clientIP)) {
    const blockInfo = blockedIPs.get(clientIP);
    if (now < blockInfo.unblockTime) {
      const remainingTime = Math.ceil((blockInfo.unblockTime - now) / 1000);
      return {
        blocked: true,
        reason: blockInfo.reason,
        remainingTime: remainingTime
      };
    } else {
      // 차단 시간이 지났으므로 해제
      blockedIPs.delete(clientIP);
    }
  }
  
  // 현재 IP의 요청 기록 가져오기 또는 생성
  if (!rateLimitData.has(clientIP)) {
    rateLimitData.set(clientIP, {
      requests: [],
      lastCleanup: now
    });
  }
  
  const ipData = rateLimitData.get(clientIP);
  
  // 오래된 요청 기록 정리 (1시간 이상 된 것)
  if (now - ipData.lastCleanup > 60000) { // 1분마다 정리
    ipData.requests = ipData.requests.filter(time => now - time < 3600000); // 1시간
    ipData.lastCleanup = now;
  }
  
  // 현재 요청 추가
  ipData.requests.push(now);
  
  // 1분 내 요청 수 확인 (20개 초과시 5분 차단)
  const oneMinuteAgo = now - 60000;
  const recentRequests = ipData.requests.filter(time => time > oneMinuteAgo);
  
  if (recentRequests.length > 20) {
    const unblockTime = now + (5 * 60 * 1000); // 5분 후
    blockedIPs.set(clientIP, {
      unblockTime: unblockTime,
      reason: '1분 내 20개 초과 업로드'
    });
    return {
      blocked: true,
      reason: '1분 내 20개 초과 업로드로 인한 5분 차단',
      remainingTime: 300
    };
  }
  
  // 1시간 내 요청 수 확인 (100개 초과시 1시간 차단)
  const oneHourAgo = now - 3600000;
  const hourlyRequests = ipData.requests.filter(time => time > oneHourAgo);
  
  if (hourlyRequests.length > 100) {
    const unblockTime = now + (60 * 60 * 1000); // 1시간 후
    blockedIPs.set(clientIP, {
      unblockTime: unblockTime,
      reason: '1시간 내 100개 초과 업로드'
    });
    return {
      blocked: true,
      reason: '1시간 내 100개 초과 업로드로 인한 1시간 차단',
      remainingTime: 3600
    };
  }
  
  return { blocked: false };
}

/**
 * 청크 업로드 세션 단위 레이트 리미팅 검사
 * 청크는 한 파일이 수백 개 요청으로 나뉘므로 요청 수 기반(단일 업로드용) 리밋을 그대로 적용할 수 없다.
  * 대신 "동시 진행 업로드 세션 수"로 제한한다.
 * - 기존 세션(uploadId)의 청크는 lastSeen 만 갱신하고 제한하지 않는다.
 * - 새 세션은 활성 세션 수가 상한을 넘으면 거부한다.
 * - 세션 리밋 위반은 blockedIPs 에 넣지 않는다(세션 단위 거부 — 기존 단일 리밋 위반만 IP 차단).
 * @param {string} clientIP - 클라이언트 IP 주소
 * @param {string} uploadId - 업로드 세션 식별자 (X-Upload-Id)
 * @returns {Object} - 차단 여부와 관련 정보
 */
export function checkChunkRateLimit(clientIP, uploadId) {
  const now = Date.now();

  // 차단된 IP 는 청크에도 동일 적용 (단일 업로드 리밋으로 차단된 IP)
  if (blockedIPs.has(clientIP)) {
    const blockInfo = blockedIPs.get(clientIP);
    if (now < blockInfo.unblockTime) {
      const remainingTime = Math.ceil((blockInfo.unblockTime - now) / 1000);
      return {
        blocked: true,
        reason: blockInfo.reason,
        remainingTime: remainingTime
      };
    } else {
      // 차단 시간이 지났으므로 해제
      blockedIPs.delete(clientIP);
    }
  }

  // 해당 IP 의 세션 맵 가져오기 또는 생성
  if (!chunkSessionData.has(clientIP)) {
    chunkSessionData.set(clientIP, new Map());
  }
  const sessions = chunkSessionData.get(clientIP);

  // 1) 1시간 이상 lastSeen 이 없는(비활성) 세션 정리
  for (const [id, session] of sessions.entries()) {
    if (now - session.lastSeen >= CHUNK_SESSION_TTL_MS) {
      sessions.delete(id);
    }
  }

  // 2) 기존 세션의 청크 → lastSeen 갱신 후 통과 (기존 세션의 청크는 제한 없음)
  if (sessions.has(uploadId)) {
    sessions.get(uploadId).lastSeen = now;
    return { blocked: false };
  }

  // 3) 새 세션 — 동시 진행 세션 수 상한
  if (sessions.size >= CHUNK_MAX_CONCURRENT_SESSIONS) {
    return {
      blocked: true,
      reason: '동시 업로드 5개 초과',
      remainingTime: 60
    };
  }

  // 4) 세션 등록 → 통과
  sessions.set(uploadId, { startedAt: now, lastSeen: now });
  return { blocked: false };
}

/**
 * 메모리 정리 함수 (주기적으로 호출)
 */
export function cleanupOldData() {
  const now = Date.now();
  const oneHourAgo = now - 3600000;
  
  // 오래된 요청 기록 정리
  for (const [ip, data] of rateLimitData.entries()) {
    data.requests = data.requests.filter(time => time > oneHourAgo);
    if (data.requests.length === 0) {
      rateLimitData.delete(ip);
    }
  }
  
  // 1시간 이상 비활성 청크 업로드 세션 정리 (해당 IP 의 세션이 모두 없어지면 IP 항목도 삭제)
  let removedSessions = 0;
  for (const [ip, sessions] of chunkSessionData.entries()) {
    for (const [id, session] of sessions.entries()) {
      if (now - session.lastSeen >= CHUNK_SESSION_TTL_MS) {
        sessions.delete(id);
        removedSessions++;
      }
    }
    if (sessions.size === 0) {
      chunkSessionData.delete(ip);
    }
  }
  
  // 만료된 차단 기록 정리
  for (const [ip, blockInfo] of blockedIPs.entries()) {
    if (now >= blockInfo.unblockTime) {
      blockedIPs.delete(ip);
    }
  }
  
  console.log(`[Cleanup] 레이트 리미팅 데이터 정리 완료. 활성 IP: ${rateLimitData.size}, 차단된 IP: ${blockedIPs.size}`);
  console.log(`[Cleanup] 청크 세션 정리 완료. 제거: ${removedSessions}개, 활성 세션 IP: ${chunkSessionData.size}`);
}


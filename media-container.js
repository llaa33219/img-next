// ==============================
// Cloudflare Containers Durable Object — 미디어 변환 컨테이너
// ==============================

import { DurableObject } from 'cloudflare:workers';

const INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;
const HEALTH_CHECK_ATTEMPTS = 150;
const HEALTH_CHECK_INTERVAL_MS = 500;
const HEALTH_CHECK_TIMEOUT_MS = 1000;
const CONTAINER_PORT = 8080;

export class MediaConverter extends DurableObject {
  starting;

  constructor(ctx, env) {
    super(ctx, env);
    const container = ctx.container;
    if (container?.running) {
      void ctx.blockConcurrencyWhile(() =>
        container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS)
      );
    }
  }

  async fetch(request) {
    // Concurrent requests share startup and readiness checks.
    this.starting ??= this.startAndWaitForPort().finally(() => {
      this.starting = undefined;
    });
    await this.starting;

    const url = new URL(request.url);
    url.protocol = 'http:';
    url.host = 'container';
    const forwarded = new Request(url, request);
    forwarded.headers.delete('host');
    return this.ctx.container.getTcpPort(CONTAINER_PORT).fetch(forwarded);
  }

  async startAndWaitForPort() {
    const container = this.ctx.container;
    if (!container.running) {
      container.start({
        image: container.images.base,
        // 대용량(최대 10GB) 변환용 최대 인스턴스: 4 vCPU / 12GiB / 20GB 디스크(계정 최대 디스크)
        instance: 'standard-4',
        enableInternet: false
      });
    }
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);

    const port = container.getTcpPort(CONTAINER_PORT);
    let lastError;
    for (let attempt = 0; attempt < HEALTH_CHECK_ATTEMPTS; attempt++) {
      try {
        const response = await port.fetch('http://container/health', {
          signal: AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS)
        });
        await response.body?.cancel();
        if (!response.ok) {
          throw new Error(`Health check returned ${response.status}`);
        }
        return;
      } catch (error) {
        lastError = error;
        await scheduler.wait(HEALTH_CHECK_INTERVAL_MS);
      }
    }
    throw new Error(`Container did not become ready on port ${CONTAINER_PORT}`, {
      cause: lastError
    });
  }
}

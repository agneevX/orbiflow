import { performance } from 'node:perf_hooks';
import type { SpeedTestPhase } from '../src/types/telemetry';

export const SPEED_TEST_SCHEDULE_OPTIONS = [0, 60, 360, 720, 1440] as const;

export function sanitizeSpeedTestScheduleMin(val: unknown): number {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  for (const opt of SPEED_TEST_SCHEDULE_OPTIONS) {
    if (opt > 0 && n === opt) return opt;
  }
  return 0;
}

export function formatSpeedTestScheduleLabel(minutes: number): string {
  switch (minutes) {
    case 60:
      return 'Every 1h';
    case 360:
      return 'Every 6h';
    case 720:
      return 'Every 12h';
    case 1440:
      return 'Every 24h';
    default:
      return 'Off';
  }
}

export interface SpeedTestProgressUpdate {
  phase: SpeedTestPhase;
  progressPct: number;
  livePingMs?: number;
  liveDownloadMbps?: number;
  liveUploadMbps?: number;
  serverLocation?: string;
}

export interface RunSpeedTestOptions {
  signal?: AbortSignal;
  onProgress?: (update: SpeedTestProgressUpdate) => void;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
  downloadDurationMs?: number;
  uploadDurationMs?: number;
  latencySamples?: number;
  concurrency?: number;
}

export interface RunSpeedTestResult {
  downloadMbps: number;
  uploadMbps: number;
  pingMs: number;
  jitterMs: number;
  serverLocation?: string;
}

const CLOUDFLARE_DOWN_URL = 'https://speed.cloudflare.com/__down';
const CLOUDFLARE_UP_URL = 'https://speed.cloudflare.com/__up';
const CLOUDFLARE_META_URL = 'https://speed.cloudflare.com/meta';

function createAbortError(message = 'Speed test cancelled'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

function parseCfRayColo(cfRayHeader: string | null): string | undefined {
  if (!cfRayHeader) return undefined;
  const idx = cfRayHeader.lastIndexOf('-');
  if (idx === -1) return undefined;
  const colo = cfRayHeader.slice(idx + 1).trim().toUpperCase();
  return /^[A-Z]{3}$/.test(colo) ? colo : undefined;
}

function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function computeJitter(samples: number[]): number {
  if (samples.length < 2) return 0;
  let sum = 0;
  for (let i = 1; i < samples.length; i += 1) {
    sum += Math.abs(samples[i] - samples[i - 1]);
  }
  return sum / (samples.length - 1);
}

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  outerSignal?: AbortSignal
): Promise<Response> {
  throwIfAborted(outerSignal);
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(outerSignal?.reason);
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('Request timed out')), timeoutMs);
  timer.unref?.();
  try {
    return await fetchFn(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}

async function resolveEdgeLocation(
  fetchFn: typeof fetch,
  fallbackColo: string | undefined,
  outerSignal?: AbortSignal
): Promise<string | undefined> {
  try {
    const resp = await fetchWithTimeout(
      fetchFn,
      CLOUDFLARE_META_URL,
      { method: 'GET', cache: 'no-store' },
      1800,
      outerSignal
    );
    if (resp.ok) {
      const meta = (await resp.json()) as {
        city?: string;
        colo?: string;
        country?: string;
      };
      const city = typeof meta.city === 'string' ? meta.city.trim() : '';
      const colo = typeof meta.colo === 'string' ? meta.colo.trim().toUpperCase() : fallbackColo;
      if (city && colo) return `${city} (${colo})`;
      if (city) return city;
      if (colo) return `Cloudflare (${colo})`;
    }
  } catch {
    if (outerSignal?.aborted) throw createAbortError();
  }
  return fallbackColo ? `Cloudflare (${fallbackColo})` : undefined;
}

export async function runCloudflareSpeedTest(
  options: RunSpeedTestOptions = {}
): Promise<RunSpeedTestResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const nowFn = options.nowFn ?? (() => performance.now());
  const signal = options.signal;
  const downloadDurationMs = Math.max(100, options.downloadDurationMs ?? 5500);
  const uploadDurationMs = Math.max(100, options.uploadDurationMs ?? 4500);
  const latencySamples = Math.max(2, options.latencySamples ?? 6);
  const concurrency = Math.max(1, Math.min(4, options.concurrency ?? 3));

  const emitProgress = (update: SpeedTestProgressUpdate) => {
    options.onProgress?.({
      ...update,
      progressPct: Math.max(0, Math.min(100, Math.round(update.progressPct))),
    });
  };

  throwIfAborted(signal);
  emitProgress({ phase: 'latency', progressPct: 3 });

  // Phase 1: Latency, jitter, and Cloudflare edge identification
  let detectedColo: string | undefined;
  try {
    const warmResp = await fetchWithTimeout(
      fetchFn,
      `${CLOUDFLARE_DOWN_URL}?bytes=0&r=${Date.now()}`,
      { method: 'GET', cache: 'no-store' },
      5000,
      signal
    );
    detectedColo = parseCfRayColo(warmResp.headers.get('cf-ray'));
    await warmResp.arrayBuffer();
  } catch (err) {
    if (signal?.aborted) throw createAbortError();
    throw new Error(
      err instanceof Error ? `Unable to reach speed.cloudflare.com: ${err.message}` : 'Unable to reach Cloudflare speed test edge'
    );
  }

  const rtts: number[] = [];
  for (let i = 0; i < latencySamples; i += 1) {
    throwIfAborted(signal);
    const t0 = nowFn();
    const resp = await fetchWithTimeout(
      fetchFn,
      `${CLOUDFLARE_DOWN_URL}?bytes=0&seq=${i}&r=${Date.now()}`,
      { method: 'GET', cache: 'no-store' },
      5000,
      signal
    );
    if (!resp.ok) {
      throw new Error(`Latency probe failed with HTTP ${resp.status}`);
    }
    if (!detectedColo) {
      detectedColo = parseCfRayColo(resp.headers.get('cf-ray'));
    }
    await resp.arrayBuffer();
    const elapsedMs = Math.max(0.1, nowFn() - t0);
    rtts.push(elapsedMs);
    emitProgress({
      phase: 'latency',
      progressPct: 5 + ((i + 1) / latencySamples) * 10,
      livePingMs: Number(computeMedian(rtts).toFixed(1)),
      ...(detectedColo ? { serverLocation: `Cloudflare (${detectedColo})` } : {}),
    });
  }

  const pingMs = Number(computeMedian(rtts).toFixed(1));
  const jitterMs = Number(computeJitter(rtts).toFixed(1));
  const serverLocation = await resolveEdgeLocation(fetchFn, detectedColo, signal);

  emitProgress({
    phase: 'download',
    progressPct: 16,
    livePingMs: pingMs,
    ...(serverLocation ? { serverLocation } : {}),
  });

  // Phase 2: Multi-stream HTTP Download throughput test
  const dlStart = nowFn();
  let dlBytes = 0;
  let dlChunkSize = 2_000_000;
  let dlLastProgressAt = dlStart;
  let dlSeq = 0;
  let dlSuccessStreams = 0;
  let dlLastError: Error | null = null;

  const maybeEmitDownloadProgress = () => {
    const now = nowFn();
    const elapsedMs = Math.max(1, now - dlStart);
    if (now - dlLastProgressAt >= 200) {
      dlLastProgressAt = now;
      const frac = Math.min(1, elapsedMs / downloadDurationMs);
      const mbps = Number(((dlBytes * 8) / (elapsedMs / 1000) / 1_000_000).toFixed(1));
      emitProgress({
        phase: 'download',
        progressPct: 16 + frac * 42,
        livePingMs: pingMs,
        liveDownloadMbps: mbps,
        ...(serverLocation ? { serverLocation } : {}),
      });
    }
  };

  const runDownloadWorker = async () => {
    while (nowFn() - dlStart < downloadDurationMs) {
      throwIfAborted(signal);
      const bytesToFetch = dlChunkSize;
      const reqStart = nowFn();
      try {
        const resp = await fetchWithTimeout(
          fetchFn,
          `${CLOUDFLARE_DOWN_URL}?bytes=${bytesToFetch}&seq=${dlSeq++}`,
          { method: 'GET', cache: 'no-store' },
          Math.max(4000, downloadDurationMs + 2000),
          signal
        );
        if (!resp.ok) {
          throw new Error(`Download stream returned HTTP ${resp.status}`);
        }
        if (resp.body && typeof resp.body.getReader === 'function') {
          const reader = resp.body.getReader();
          try {
            while (true) {
              throwIfAborted(signal);
              const { done, value } = await reader.read();
              if (done) break;
              if (value) {
                dlBytes += value.byteLength;
                maybeEmitDownloadProgress();
              }
              if (nowFn() - dlStart >= downloadDurationMs + 250) {
                await reader.cancel().catch(() => {});
                break;
              }
            }
          } finally {
            reader.releaseLock?.();
          }
        } else {
          const buf = await resp.arrayBuffer();
          dlBytes += buf.byteLength;
          maybeEmitDownloadProgress();
        }
        dlSuccessStreams += 1;
        const reqElapsed = nowFn() - reqStart;
        if (reqElapsed < 500 && dlChunkSize < 20_000_000) {
          dlChunkSize = Math.min(20_000_000, dlChunkSize * 2);
        }
      } catch (err) {
        if (signal?.aborted) throw createAbortError();
        dlLastError = err instanceof Error ? err : new Error('Download stream failed');
        break;
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runDownloadWorker()));
  throwIfAborted(signal);
  if (dlSuccessStreams === 0 && dlBytes === 0) {
    throw dlLastError || new Error('Download speed test failed');
  }

  const dlElapsedSec = Math.max(0.05, (nowFn() - dlStart) / 1000);
  const downloadMbps = Number(((dlBytes * 8) / dlElapsedSec / 1_000_000).toFixed(1));

  emitProgress({
    phase: 'upload',
    progressPct: 58,
    livePingMs: pingMs,
    liveDownloadMbps: downloadMbps,
    ...(serverLocation ? { serverLocation } : {}),
  });

  // Phase 3: Multi-stream HTTP Upload throughput test
  const ulStart = nowFn();
  let ulBytes = 0;
  let ulChunkSize = 1_000_000;
  let ulLastProgressAt = ulStart;
  let ulSuccessStreams = 0;
  let ulLastError: Error | null = null;
  const payloadBuffers = new Map<number, Uint8Array>();

  const getPayloadBuffer = (size: number): Uint8Array => {
    let buf = payloadBuffers.get(size);
    if (!buf) {
      buf = new Uint8Array(size);
      // Light repeating pattern avoids degenerate zero-only compression
      for (let i = 0; i < size; i += 4096) {
        buf[i] = (i >> 8) & 0xff;
      }
      payloadBuffers.set(size, buf);
    }
    return buf;
  };

  const maybeEmitUploadProgress = () => {
    const now = nowFn();
    const elapsedMs = Math.max(1, now - ulStart);
    if (now - ulLastProgressAt >= 200) {
      ulLastProgressAt = now;
      const frac = Math.min(1, elapsedMs / uploadDurationMs);
      const mbps = Number(((ulBytes * 8) / (elapsedMs / 1000) / 1_000_000).toFixed(1));
      emitProgress({
        phase: 'upload',
        progressPct: 58 + frac * 40,
        livePingMs: pingMs,
        liveDownloadMbps: downloadMbps,
        liveUploadMbps: mbps,
        ...(serverLocation ? { serverLocation } : {}),
      });
    }
  };

  const runUploadWorker = async () => {
    while (nowFn() - ulStart < uploadDurationMs) {
      throwIfAborted(signal);
      const bytesToSend = ulChunkSize;
      const payload = getPayloadBuffer(bytesToSend);
      const reqStart = nowFn();
      try {
        const resp = await fetchWithTimeout(
          fetchFn,
          CLOUDFLARE_UP_URL,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: payload as unknown as BodyInit,
            cache: 'no-store',
          },
          Math.max(4000, uploadDurationMs + 2500),
          signal
        );
        if (!resp.ok) {
          throw new Error(`Upload stream returned HTTP ${resp.status}`);
        }
        await resp.arrayBuffer().catch(() => {});
        ulBytes += bytesToSend;
        ulSuccessStreams += 1;
        maybeEmitUploadProgress();
        const reqElapsed = nowFn() - reqStart;
        if (reqElapsed < 450 && ulChunkSize < 8_000_000) {
          ulChunkSize = Math.min(8_000_000, ulChunkSize * 2);
        }
      } catch (err) {
        if (signal?.aborted) throw createAbortError();
        ulLastError = err instanceof Error ? err : new Error('Upload stream failed');
        break;
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runUploadWorker()));
  throwIfAborted(signal);
  if (ulSuccessStreams === 0 && ulBytes === 0) {
    throw ulLastError || new Error('Upload speed test failed');
  }

  const ulElapsedSec = Math.max(0.05, (nowFn() - ulStart) / 1000);
  const uploadMbps = Number(((ulBytes * 8) / ulElapsedSec / 1_000_000).toFixed(1));

  emitProgress({
    phase: 'upload',
    progressPct: 100,
    livePingMs: pingMs,
    liveDownloadMbps: downloadMbps,
    liveUploadMbps: uploadMbps,
    ...(serverLocation ? { serverLocation } : {}),
  });

  return {
    downloadMbps,
    uploadMbps,
    pingMs,
    jitterMs,
    ...(serverLocation ? { serverLocation } : {}),
  };
}

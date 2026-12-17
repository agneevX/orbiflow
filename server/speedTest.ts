import https from 'node:https';
import { performance } from 'node:perf_hooks';
import type {
  SpeedTestMode,
  SpeedTestPhase,
  SpeedTestStreamMode,
} from '../src/types/telemetry';

export const SPEED_TEST_SCHEDULE_OPTIONS = [0, 60, 360, 720, 1440] as const;
export const SPEED_TEST_MODES: readonly SpeedTestMode[] = ['both', 'multi', 'single'] as const;
export const DEFAULT_MULTI_STREAMS = 8;
export const MAX_MULTI_STREAMS = 16;

export function sanitizeSpeedTestMode(val: unknown): SpeedTestMode {
  if (val === 'multi' || val === 'single' || val === 'both') return val;
  return 'both';
}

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
  mode?: SpeedTestMode;
  activeStreamMode?: SpeedTestStreamMode;
  multiStreams?: number;
  progressPct: number;
  livePingMs?: number;
  liveJitterMs?: number;
  liveDownloadMbps?: number;
  liveSingleDownloadMbps?: number;
  liveUploadMbps?: number;
  liveSingleUploadMbps?: number;
  serverLocation?: string;
}

export interface RunSpeedTestOptions {
  mode?: SpeedTestMode;
  signal?: AbortSignal;
  onProgress?: (update: SpeedTestProgressUpdate) => void;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
  downloadDurationMs?: number;
  uploadDurationMs?: number;
  warmupDurationMs?: number;
  latencySamples?: number;
  concurrency?: number;
}

export interface RunSpeedTestResult {
  mode: SpeedTestMode;
  downloadMbps: number;
  uploadMbps: number;
  singleDownloadMbps?: number;
  singleUploadMbps?: number;
  multiStreams?: number;
  pingMs: number;
  jitterMs: number;
  serverLocation?: string;
}

export interface ParsedServerTiming {
  tcpRttMs?: number;
  tcpMinRttMs?: number;
  tcpRttVarMs?: number;
  serverProcessingMs?: number;
}

const CLOUDFLARE_HOST = 'speed.cloudflare.com';
const CLOUDFLARE_DOWN_URL = `https://${CLOUDFLARE_HOST}/__down`;
const CLOUDFLARE_UP_URL = `https://${CLOUDFLARE_HOST}/__up`;
const CLOUDFLARE_META_URL = `https://${CLOUDFLARE_HOST}/meta`;

// 1 MB Node stream buffer avoids 64 KB drain micro-stalls on multi-gigabit TLS sockets
const SOCKET_HIGH_WATER_MARK = 1_048_576;

// Cloudflare /__down returns HTTP 403 at bytes >= 100,000,000 and may 429-limit >= 10 MB
// under heavy repeated testing; snap to verified payload tiers and step down cleanly on 429/403.
export const MAX_DOWN_REQUEST_BYTES = 90_000_000;
const INITIAL_DOWN_REQUEST_BYTES = 25_000_000;
const DOWN_SIZE_LADDER = [1_000_000, 4_000_000, 9_000_000, 25_000_000, 50_000_000, MAX_DOWN_REQUEST_BYTES] as const;

// Upload payload bounds (Cloudflare Workers accept 32-64 MB POSTs cleanly; adaptive sizing keeps
// slow links free of kernel SO_SNDBUF bloat while giving fast links continuous >500ms streams)
const MIN_UP_POST_BYTES = 512_000;
const INITIAL_UP_POST_BYTES_MULTI = 1_000_000;
const INITIAL_UP_POST_BYTES_SINGLE = 2_000_000;
export const MAX_UP_POST_BYTES_MULTI = 32_000_000;
export const MAX_UP_POST_BYTES_SINGLE = 64_000_000;

// Shared 512 KB non-zero pseudo-random buffer for upload streaming (zero per-request allocation)
const UPLOAD_CHUNK_SIZE = 524_288;
const SHARED_UPLOAD_CHUNK = (() => {
  const buf = Buffer.allocUnsafe(UPLOAD_CHUNK_SIZE);
  let state = 0x9e3779b9;
  for (let i = 0; i < buf.length; i += 4) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    buf.writeUInt32LE(state, i);
  }
  return buf;
})();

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

function parseCfRayColo(cfRayHeader: string | string[] | null | undefined): string | undefined {
  const raw = Array.isArray(cfRayHeader) ? cfRayHeader[0] : cfRayHeader;
  if (!raw) return undefined;
  const idx = raw.lastIndexOf('-');
  if (idx === -1) return undefined;
  const colo = raw.slice(idx + 1).trim().toUpperCase();
  return /^[A-Z]{3}$/.test(colo) ? colo : undefined;
}

/**
 * Parses Cloudflare's `Server-Timing` response header to extract:
 * - `cfL4` kernel TCP RTT (`rtt`, `min_rtt`, `rtt_var` in microseconds -> ms)
 * - Cloudflare edge/worker processing overhead (`cfRequestDuration`, `cfSpeedEdge`, `cfSpeedWorker`)
 * Subtracting edge worker processing prevents 20-50ms JS worker time from inflating ping & jitter.
 */
export function parseCloudflareServerTiming(
  header: string | string[] | null | undefined
): ParsedServerTiming {
  const raw = Array.isArray(header) ? header.join(', ') : header || '';
  if (!raw) return {};

  const out: ParsedServerTiming = {};

  // Parse cfL4 kernel TCP telemetry (values are in microseconds)
  const l4Match = raw.match(/cfL4;desc="([^"]+)"/i);
  if (l4Match) {
    const desc = l4Match[1];
    const rttMatch = desc.match(/(?:^|[?&])rtt=(\d+(?:\.\d+)?)/);
    const minRttMatch = desc.match(/(?:^|[?&])min_rtt=(\d+(?:\.\d+)?)/);
    const rttVarMatch = desc.match(/(?:^|[?&])rtt_var=(\d+(?:\.\d+)?)/);
    if (rttMatch) {
      const us = Number(rttMatch[1]);
      if (Number.isFinite(us) && us > 0 && us < 5_000_000) {
        out.tcpRttMs = us / 1000;
      }
    }
    if (minRttMatch) {
      const us = Number(minRttMatch[1]);
      if (Number.isFinite(us) && us > 0 && us < 5_000_000) {
        out.tcpMinRttMs = us / 1000;
      }
    }
    if (rttVarMatch) {
      const us = Number(rttVarMatch[1]);
      if (Number.isFinite(us) && us >= 0 && us < 5_000_000) {
        out.tcpRttVarMs = us / 1000;
      }
    }
  }

  // Parse Cloudflare server-side processing durations (in milliseconds)
  const reqDurMatch = raw.match(/cfRequestDuration;dur=(\d+(?:\.\d+)?)/i);
  if (reqDurMatch) {
    const ms = Number(reqDurMatch[1]);
    if (Number.isFinite(ms) && ms >= 0) {
      out.serverProcessingMs = ms;
    }
  } else {
    const edgeMatch = raw.match(/cfSpeedEdge;dur=(\d+(?:\.\d+)?)/i);
    const workerMatch = raw.match(/cfSpeedWorker;dur=(\d+(?:\.\d+)?)/i);
    const edgeMs = edgeMatch ? Number(edgeMatch[1]) : 0;
    const workerMs = workerMatch ? Number(workerMatch[1]) : 0;
    const combined = (Number.isFinite(edgeMs) ? edgeMs : 0) + (Number.isFinite(workerMs) ? workerMs : 0);
    if (combined > 0) {
      out.serverProcessingMs = combined;
    }
  }

  return out;
}

export function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function computeJitter(samples: number[]): number {
  if (samples.length < 2) return 0;
  let sum = 0;
  for (let i = 1; i < samples.length; i += 1) {
    sum += Math.abs(samples[i] - samples[i - 1]);
  }
  return sum / (samples.length - 1);
}

/**
 * Computes steady-state throughput (Mbps) from rolling 200ms slices by discarding
 * TCP slow-start ramp-up / retransmit dips (lowest 45%) and transient spikes (top 5%),
 * closely matching Ookla & Cloudflare Speedtest plateau methodology.
 */
export function computeSteadyStateMbps(slices: number[], fallbackMbps: number): number {
  const valid = slices.filter((v) => Number.isFinite(v) && v > 0);
  if (valid.length === 0) {
    return Number(Math.max(0, fallbackMbps).toFixed(1));
  }
  if (valid.length < 4) {
    const avg = valid.reduce((a, b) => a + b, 0) / valid.length;
    return Number(Math.max(avg, fallbackMbps).toFixed(1));
  }
  const sorted = [...valid].sort((a, b) => a - b);
  const lowIdx = Math.floor(sorted.length * 0.45);
  const highIdx = Math.max(lowIdx + 1, Math.ceil(sorted.length * 0.95));
  const core = sorted.slice(lowIdx, highIdx);
  const mean = core.reduce((a, b) => a + b, 0) / core.length;
  return Number(mean.toFixed(1));
}

/**
 * Scales download chunk size based on measured per-request transfer speed so fast links
 * quickly jump to ~1.8s continuous transfers without ever exceeding Cloudflare's 100 MB cap.
 */
export function computeAdaptiveDownBytes(
  currentBytes: number,
  receivedBytes: number,
  reqElapsedMs: number,
  maxBytes = MAX_DOWN_REQUEST_BYTES
): number {
  const safeMax = Math.max(1_000_000, maxBytes);
  if (!Number.isFinite(receivedBytes) || receivedBytes <= 0 || reqElapsedMs >= 1500) {
    return Math.min(safeMax, currentBytes);
  }
  const bytesPerSec = receivedBytes / Math.max(0.01, reqElapsedMs / 1000);
  const target = Math.round(bytesPerSec * 1.8);
  const desired = Math.min(safeMax, Math.max(currentBytes * 2, target));
  // Snap up to the highest verified Cloudflare payload tier <= safeMax (or target)
  let chosen = Math.min(safeMax, currentBytes);
  for (const tier of DOWN_SIZE_LADDER) {
    if (tier <= safeMax && (tier <= desired || tier === currentBytes)) {
      chosen = Math.max(chosen, tier);
    }
  }
  if (desired >= safeMax && safeMax >= MAX_DOWN_REQUEST_BYTES) {
    return MAX_DOWN_REQUEST_BYTES;
  }
  return Math.min(safeMax, Math.max(chosen, currentBytes));
}

function stepDownDownBytes(failedBytes: number): number {
  for (let i = DOWN_SIZE_LADDER.length - 1; i >= 0; i -= 1) {
    if (DOWN_SIZE_LADDER[i] < failedBytes) {
      return DOWN_SIZE_LADDER[i];
    }
  }
  return 1_000_000;
}

/**
 * Scales upload POST size based on confirmed HTTP-200 completion speed, targeting ~700ms per
 * request so fast connections avoid RTT turnaround stalls while slow links stay responsive.
 */
export function computeAdaptivePostBytes(
  currentBytes: number,
  completedBytes: number,
  reqElapsedMs: number,
  maxBytes: number
): number {
  const safeMax = Math.max(MIN_UP_POST_BYTES, maxBytes);
  if (!Number.isFinite(completedBytes) || completedBytes <= 0 || !Number.isFinite(reqElapsedMs)) {
    return Math.min(safeMax, Math.max(MIN_UP_POST_BYTES, currentBytes));
  }
  const bytesPerSec = completedBytes / Math.max(0.01, reqElapsedMs / 1000);
  const target = Math.round(bytesPerSec * 0.7);
  const clamped = Math.max(MIN_UP_POST_BYTES, Math.min(safeMax, target));
  return clamped > currentBytes ? clamped : Math.min(safeMax, currentBytes);
}

/**
 * Trims upper-tail spike outliers from latency probes while preserving chronological order
 * for consecutive-difference jitter calculation.
 */
function trimLatencyOutliers(samples: number[]): number[] {
  if (samples.length <= 5) return samples;
  const sorted = [...samples].sort((a, b) => a - b);
  const p75 = sorted[Math.floor(sorted.length * 0.75)];
  const p25 = sorted[Math.floor(sorted.length * 0.25)];
  const iqr = Math.max(0.5, p75 - p25);
  const upperFence = p75 + Math.max(iqr * 1.5, p75 * 0.6);
  const filtered = samples.filter((v) => v <= upperFence);
  return filtered.length >= 3 ? filtered : samples;
}

// ============================================================================
// Native node:https high-performance engine (zero WHATWG stream / fetch overhead)
// ============================================================================

function nativeHttpsRequest(
  agent: https.Agent,
  path: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  headerElapsedMs: number;
  bodyText: string;
}> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }

    let settled = false;
    const t0 = performance.now();
    let tHeader = t0;

    const req = https.request(
      {
        hostname: CLOUDFLARE_HOST,
        path,
        method: 'GET',
        agent,
        headers: {
          'Cache-Control': 'no-store',
          'Accept-Encoding': 'identity',
          'User-Agent': 'OrbiFlow-SpeedTest/2.0',
        },
      },
      (res) => {
        tHeader = performance.now();
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          if (chunks.length < 32) chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            headerElapsedMs: Math.max(0.1, tHeader - t0),
            bodyText: chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '',
          });
        });
        res.on('error', (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        });
      }
    );

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      req.destroy();
      reject(createAbortError());
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      req.destroy();
      reject(new Error('Request timed out'));
    }, timeoutMs);
    timer.unref?.();

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('socket', (sock) => {
      sock.setNoDelay(true);
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    req.end();
  });
}

async function prewarmAgentSockets(
  agent: https.Agent,
  count: number,
  tag: string,
  signal?: AbortSignal
): Promise<void> {
  await Promise.all(
    Array.from({ length: count }, (_, i) =>
      nativeHttpsRequest(
        agent,
        `/__down?bytes=0&warm=${tag}_${i}&r=${Date.now()}`,
        4500,
        signal
      ).catch((err) => {
        if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw createAbortError();
        }
      })
    )
  );
}

async function measureLatencyNative(options: {
  samples: number;
  signal?: AbortSignal;
  onSample?: (pingMs: number, jitterMs: number, progressFrac: number, colo?: string) => void;
}): Promise<{
  pingMs: number;
  jitterMs: number;
  serverLocation?: string;
}> {
  const agent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 15_000,
    maxSockets: 1,
    maxFreeSockets: 1,
  });

  try {
    let detectedColo: string | undefined;

    // 2 warm-up probes on the exact persistent TLS socket to eliminate DNS/TCP/TLS/Worker cold start
    for (let w = 0; w < 2; w += 1) {
      throwIfAborted(options.signal);
      try {
        const warm = await nativeHttpsRequest(
          agent,
          `/__down?bytes=0&warm=${w}&r=${Date.now()}`,
          5000,
          options.signal
        );
        if (!detectedColo) {
          detectedColo = parseCfRayColo(warm.headers['cf-ray']);
        }
      } catch (err) {
        if (options.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw createAbortError();
        }
        throw new Error(
          err instanceof Error
            ? `Unable to reach speed.cloudflare.com: ${err.message}`
            : 'Unable to reach Cloudflare speed test edge'
        );
      }
    }

    const tcpRtts: number[] = [];
    const tcpVars: number[] = [];
    const adjustedHttpRtts: number[] = [];

    for (let i = 0; i < options.samples; i += 1) {
      throwIfAborted(options.signal);
      const res = await nativeHttpsRequest(
        agent,
        `/__down?bytes=0&seq=${i}&r=${Date.now()}`,
        5000,
        options.signal
      );
      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new Error(`Latency probe failed with HTTP ${res.statusCode}`);
      }
      if (!detectedColo) {
        detectedColo = parseCfRayColo(res.headers['cf-ray']);
      }

      const timing = parseCloudflareServerTiming(res.headers['server-timing']);
      if (timing.tcpRttMs !== undefined) {
        tcpRtts.push(timing.tcpRttMs);
      }
      if (timing.tcpRttVarMs !== undefined) {
        tcpVars.push(timing.tcpRttVarMs);
      }

      // Subtract Cloudflare edge/worker processing duration when available
      const netHttpMs =
        timing.serverProcessingMs !== undefined && timing.serverProcessingMs < res.headerElapsedMs
          ? Math.max(0.5, res.headerElapsedMs - timing.serverProcessingMs)
          : res.headerElapsedMs;
      adjustedHttpRtts.push(netHttpMs);

      const livePing =
        tcpRtts.length > 0
          ? Number(computeMedian(tcpRtts).toFixed(1))
          : Number(computeMedian(trimLatencyOutliers(adjustedHttpRtts)).toFixed(1));
      const liveJitter =
        tcpVars.length > 0
          ? Number(computeMedian(tcpVars).toFixed(1))
          : Number(computeJitter(trimLatencyOutliers(adjustedHttpRtts)).toFixed(1));

      options.onSample?.(livePing, liveJitter, (i + 1) / options.samples, detectedColo);
    }

    let pingMs: number;
    let jitterMs: number;
    if (tcpRtts.length >= 3) {
      pingMs = Number(computeMedian(tcpRtts).toFixed(1));
      jitterMs =
        tcpVars.length >= 2
          ? Number(computeMedian(tcpVars).toFixed(1))
          : Number(computeJitter(trimLatencyOutliers(tcpRtts)).toFixed(1));
    } else {
      const cleaned = trimLatencyOutliers(adjustedHttpRtts);
      pingMs = Number(computeMedian(cleaned).toFixed(1));
      jitterMs = Number(computeJitter(cleaned).toFixed(1));
    }

    // Resolve human-readable edge city via /meta on the same warm socket
    let serverLocation = detectedColo ? `Cloudflare (${detectedColo})` : undefined;
    try {
      const metaRes = await nativeHttpsRequest(agent, '/meta', 2000, options.signal);
      if (metaRes.statusCode >= 200 && metaRes.statusCode < 300 && metaRes.bodyText) {
        const meta = JSON.parse(metaRes.bodyText) as { city?: string; colo?: string };
        const city = typeof meta.city === 'string' ? meta.city.trim() : '';
        const colo =
          typeof meta.colo === 'string' && meta.colo.trim()
            ? meta.colo.trim().toUpperCase()
            : detectedColo;
        if (city && colo) serverLocation = `${city} (${colo})`;
        else if (city) serverLocation = city;
        else if (colo) serverLocation = `Cloudflare (${colo})`;
      }
    } catch (err) {
      if (options.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw createAbortError();
      }
    }

    return { pingMs, jitterMs, serverLocation };
  } finally {
    agent.destroy();
  }
}

async function measureDownloadNative(options: {
  streams: number;
  maxAdaptiveStreams?: number;
  warmupMs: number;
  measureMs: number;
  signal?: AbortSignal;
  onProgress?: (liveMbps: number, frac: number, activeStreams: number) => void;
}): Promise<{ mbps: number; peakStreams: number }> {
  const { streams, warmupMs, measureMs, signal, onProgress } = options;
  const maxAdaptiveStreams = Math.max(streams, options.maxAdaptiveStreams ?? streams);
  const totalMs = warmupMs + measureMs;
  const agent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 15_000,
    maxSockets: maxAdaptiveStreams,
    maxFreeSockets: maxAdaptiveStreams,
    highWaterMark: SOCKET_HIGH_WATER_MARK,
  } as https.AgentOptions);

  try {
    throwIfAborted(signal);
    // Pre-warm initial sockets in parallel so TLS handshakes do not depress throughput
    await prewarmAgentSockets(agent, streams, `dl${streams}`, signal);
    throwIfAborted(signal);

    const start = performance.now();
    let totalBytes = 0;
    let steadyStartBytes = 0;
    let steadyStartTime = 0;
    let lastSliceBytes = 0;
    let lastSliceTime = start;
    const slices: number[] = [];
    let maxChunkCap = MAX_DOWN_REQUEST_BYTES;
    let chunkSize = INITIAL_DOWN_REQUEST_BYTES;
    let seq = 0;
    let lastError: Error | null = null;
    const activeReqs = new Set<ReturnType<typeof https.request>>();
    let finished = false;
    let launchedWorkers = streams;
    const extraWorkerPromises: Promise<void>[] = [];

    const destroyAllActive = () => {
      finished = true;
      for (const req of activeReqs) {
        try {
          req.destroy();
        } catch {
          // ignore
        }
      }
      activeReqs.clear();
    };

    const onAbort = () => destroyAllActive();
    signal?.addEventListener('abort', onAbort, { once: true });

    const worker = async (workerIdx: number) => {
      while (!finished && performance.now() - start < totalMs) {
        if (signal?.aborted) break;
        const reqBytes = Math.min(chunkSize, maxChunkCap);
        const reqStart = performance.now();
        let rateLimited = false;
        await new Promise<void>((resolve) => {
          let resolved = false;
          let reqReceived = 0;
          const done = () => {
            if (!resolved) {
              resolved = true;
              resolve();
            }
          };

          const req = https.request(
            {
              hostname: CLOUDFLARE_HOST,
              path: `/__down?bytes=${reqBytes}&s=${workerIdx}_${seq++}&r=${Date.now()}`,
              method: 'GET',
              agent,
              highWaterMark: SOCKET_HIGH_WATER_MARK,
              headers: {
                'Cache-Control': 'no-store',
                'Accept-Encoding': 'identity',
                'User-Agent': 'OrbiFlow-SpeedTest/2.0',
              },
            } as https.RequestOptions,
            (res) => {
              if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
                if ((res.statusCode === 429 || res.statusCode === 403) && reqBytes > 1_000_000) {
                  // Cloudflare rate-limits >=10MB per-IP after heavy bursts (429) or rejects >=100MB (403);
                  // immediately step down to smaller verified tiers (9MB / 4MB / 1MB) that stay open.
                  const stepped = res.statusCode === 429 && reqBytes >= 10_000_000
                    ? 9_000_000
                    : stepDownDownBytes(reqBytes);
                  maxChunkCap = Math.min(maxChunkCap, stepped);
                  chunkSize = Math.min(chunkSize, maxChunkCap);
                  if (res.statusCode === 429 && stepped <= 1_000_000) {
                    rateLimited = true;
                  }
                  lastError = new Error(
                    res.statusCode === 429
                      ? 'Cloudflare rate-limited the speed test (HTTP 429)'
                      : `Download stream returned HTTP ${res.statusCode}`
                  );
                } else if (res.statusCode === 429) {
                  rateLimited = true;
                  lastError = new Error('Cloudflare rate-limited the speed test (HTTP 429)');
                } else if (res.statusCode && res.statusCode >= 400 && reqBytes > 4_000_000) {
                  maxChunkCap = Math.min(maxChunkCap, stepDownDownBytes(reqBytes));
                  chunkSize = Math.min(chunkSize, maxChunkCap);
                } else {
                  lastError = new Error(`Download stream returned HTTP ${res.statusCode ?? 0}`);
                }
                res.resume();
                done();
                return;
              }
              res.on('data', (chunk: Buffer) => {
                totalBytes += chunk.length;
                reqReceived += chunk.length;
                if (finished || performance.now() - start >= totalMs) {
                  req.destroy();
                  done();
                }
              });
              res.on('end', () => {
                const reqElapsed = performance.now() - reqStart;
                chunkSize = computeAdaptiveDownBytes(chunkSize, reqReceived, reqElapsed, maxChunkCap);
                done();
              });
              res.on('error', (err) => {
                if (!finished && !signal?.aborted) lastError = err;
                done();
              });
            }
          );

          activeReqs.add(req);
          req.setTimeout(5000, () => {
            req.destroy();
            done();
          });
          req.on('socket', (sock) => sock.setNoDelay(true));
          req.on('error', (err) => {
            if (!finished && !signal?.aborted) lastError = err;
            done();
          });
          req.on('close', () => {
            activeReqs.delete(req);
            done();
          });
          req.end();
        });
        if (rateLimited && !finished && !signal?.aborted) {
          await new Promise<void>((r) => {
            const t = setTimeout(r, 350);
            if (finished || signal?.aborted) {
              clearTimeout(t);
              r();
            }
          });
        }
      }
    };

    const maybeScaleWorkers = (elapsed: number, liveMbps: number) => {
      if (
        finished ||
        maxAdaptiveStreams <= launchedWorkers ||
        elapsed < 500 ||
        elapsed > warmupMs - 250
      ) {
        return;
      }
      const desired =
        liveMbps >= 600
          ? maxAdaptiveStreams
          : liveMbps >= 250
            ? Math.min(maxAdaptiveStreams, Math.max(launchedWorkers, 12))
            : launchedWorkers;
      if (desired > launchedWorkers) {
        const fromIdx = launchedWorkers;
        launchedWorkers = desired;
        for (let idx = fromIdx; idx < desired; idx += 1) {
          extraWorkerPromises.push(worker(idx));
        }
      }
    };

    const sampler = setInterval(() => {
      if (finished) return;
      const now = performance.now();
      const elapsed = now - start;
      const dtSec = (now - lastSliceTime) / 1000;
      const db = totalBytes - lastSliceBytes;
      lastSliceBytes = totalBytes;
      lastSliceTime = now;

      if (elapsed >= warmupMs) {
        if (steadyStartTime === 0) {
          steadyStartTime = now;
          steadyStartBytes = totalBytes;
        }
        if (dtSec >= 0.05) {
          slices.push((db * 8) / dtSec / 1_000_000);
        }
      }

      const frac = Math.min(1, elapsed / totalMs);
      const instantMbps = (totalBytes * 8) / Math.max(0.05, elapsed / 1000) / 1_000_000;
      const liveMbps =
        slices.length >= 2
          ? computeSteadyStateMbps(slices, instantMbps)
          : Number(instantMbps.toFixed(1));
      maybeScaleWorkers(elapsed, liveMbps);
      onProgress?.(liveMbps, frac, launchedWorkers);
    }, 200);
    sampler.unref?.();

    const stopper = setTimeout(destroyAllActive, totalMs + 100);
    stopper.unref?.();

    try {
      const initialPromises = Array.from({ length: streams }, (_, idx) => worker(idx));
      await Promise.all(initialPromises);
      if (extraWorkerPromises.length > 0) {
        await Promise.all(extraWorkerPromises);
      }
    } finally {
      clearTimeout(stopper);
      clearInterval(sampler);
      signal?.removeEventListener('abort', onAbort);
      destroyAllActive();
    }

    throwIfAborted(signal);
    if (totalBytes === 0) {
      throw lastError || new Error('Download speed test failed');
    }

    const endNow = performance.now();
    const steadyMbps =
      steadyStartTime > 0 && endNow - steadyStartTime >= 250
        ? ((totalBytes - steadyStartBytes) * 8) / ((endNow - steadyStartTime) / 1000) / 1_000_000
        : (totalBytes * 8) / Math.max(0.05, (endNow - start) / 1000) / 1_000_000;

    return {
      mbps: computeSteadyStateMbps(slices, steadyMbps),
      peakStreams: launchedWorkers,
    };
  } finally {
    agent.destroy();
  }
}

async function measureUploadNative(options: {
  streams: number;
  maxAdaptiveStreams?: number;
  warmupMs: number;
  measureMs: number;
  signal?: AbortSignal;
  onProgress?: (liveMbps: number, frac: number, activeStreams: number) => void;
}): Promise<{ mbps: number; peakStreams: number }> {
  const { streams, warmupMs, measureMs, signal, onProgress } = options;
  const maxAdaptiveStreams = Math.max(streams, options.maxAdaptiveStreams ?? streams);
  const totalMs = warmupMs + measureMs;
  const agent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 15_000,
    maxSockets: maxAdaptiveStreams,
    maxFreeSockets: maxAdaptiveStreams,
    highWaterMark: SOCKET_HIGH_WATER_MARK,
  } as https.AgentOptions);

  try {
    throwIfAborted(signal);
    // Pre-warm initial sockets in parallel before starting upload timer
    await prewarmAgentSockets(agent, streams, `ul${streams}`, signal);
    throwIfAborted(signal);

    const start = performance.now();
    // Track actual bytes pushed to TCP sockets (excluding JS-buffered writableLength)
    const socketBaselines = new Map<import('node:net').Socket, number>();
    let archivedWireBytes = 0;

    const getTotalWireBytes = (): number => {
      let current = archivedWireBytes;
      for (const [sock, base] of socketBaselines.entries()) {
        const jsQueued = typeof sock.writableLength === 'number' ? sock.writableLength : 0;
        current += Math.max(0, sock.bytesWritten - jsQueued - base);
      }
      return current;
    };

    let confirmedBytes = 0;
    let steadyStartBytes = 0;
    let steadyStartTime = 0;
    let lastSliceBytes = 0;
    let lastSliceTime = start;
    const slices: number[] = [];
    let lastError: Error | null = null;
    const activeReqs = new Set<ReturnType<typeof https.request>>();
    let finished = false;
    let maxAllowedPostBytes =
      streams === 1 ? MAX_UP_POST_BYTES_SINGLE : MAX_UP_POST_BYTES_MULTI;
    let currentPostBytes =
      streams === 1 ? INITIAL_UP_POST_BYTES_SINGLE : INITIAL_UP_POST_BYTES_MULTI;
    let launchedWorkers = streams;
    const extraWorkerPromises: Promise<void>[] = [];

    const destroyAllActive = () => {
      finished = true;
      for (const req of activeReqs) {
        try {
          req.destroy();
        } catch {
          // ignore
        }
      }
      activeReqs.clear();
    };

    const onAbort = () => destroyAllActive();
    signal?.addEventListener('abort', onAbort, { once: true });

    const computeUploadMbps = (now: number, totalWire: number): number => {
      const overallMbps = (totalWire * 8) / Math.max(0.05, (now - start) / 1000) / 1_000_000;
      const steadyDeltaBytes = steadyStartTime > 0 ? totalWire - steadyStartBytes : 0;
      const steadyElapsedSec = steadyStartTime > 0 ? (now - steadyStartTime) / 1000 : 0;
      const steadyWindowMbps =
        steadyElapsedSec >= 0.25 && steadyDeltaBytes > 0
          ? (steadyDeltaBytes * 8) / steadyElapsedSec / 1_000_000
          : overallMbps;

      const activeSlices = slices.filter((v) => Number.isFinite(v) && v > 0);
      // Use plateau slice scoring when upload flow is continuously streaming (>=70% active ticks);
      // otherwise use the sustained post-warmup wire rate to avoid inflating on SO_SNDBUF burst+drain cycles.
      if (slices.length >= 4 && activeSlices.length / slices.length >= 0.7) {
        return computeSteadyStateMbps(slices, steadyWindowMbps);
      }
      return Number(Math.max(0, steadyWindowMbps).toFixed(1));
    };

    const worker = async (workerIdx: number) => {
      let seq = 0;
      while (!finished && performance.now() - start < totalMs) {
        if (signal?.aborted) break;
        const postBytes = Math.min(currentPostBytes, maxAllowedPostBytes);
        const reqStart = performance.now();
        seq += 1;

        let rateLimited = false;
        await new Promise<void>((resolve) => {
          let resolved = false;
          const done = () => {
            if (!resolved) {
              resolved = true;
              resolve();
            }
          };

          const req = https.request(
            {
              hostname: CLOUDFLARE_HOST,
              path: `/__up?w=${workerIdx}&n=${seq}`,
              method: 'POST',
              agent,
              highWaterMark: SOCKET_HIGH_WATER_MARK,
              headers: {
                'Content-Type': 'application/octet-stream',
                'Content-Length': postBytes,
                'Cache-Control': 'no-store',
                'User-Agent': 'OrbiFlow-SpeedTest/2.0',
              },
            } as https.RequestOptions,
            (res) => {
              const okStatus = Boolean(res.statusCode && res.statusCode >= 200 && res.statusCode < 300);
              if (!okStatus) {
                if (res.statusCode === 429) {
                  rateLimited = true;
                  lastError = new Error('Cloudflare rate-limited the speed test (HTTP 429)');
                } else if (res.statusCode && res.statusCode >= 400 && postBytes > 2_000_000) {
                  maxAllowedPostBytes = Math.max(2_000_000, Math.floor(postBytes * 0.5));
                  currentPostBytes = Math.min(currentPostBytes, maxAllowedPostBytes);
                } else {
                  lastError = new Error(`Upload stream returned HTTP ${res.statusCode ?? 0}`);
                }
              }
              res.resume();
              res.on('end', () => {
                if (okStatus) {
                  confirmedBytes += postBytes;
                  const reqMs = performance.now() - reqStart;
                  currentPostBytes = computeAdaptivePostBytes(
                    currentPostBytes,
                    postBytes,
                    reqMs,
                    maxAllowedPostBytes
                  );
                }
                done();
              });
              res.on('error', done);
            }
          );

          activeReqs.add(req);

          // Recover cleanly if an edge POST stalls on slow links or WAF limit
          req.setTimeout(3500, () => {
            if (postBytes > 2_000_000) {
              maxAllowedPostBytes = Math.max(2_000_000, Math.floor(postBytes * 0.5));
              currentPostBytes = Math.min(currentPostBytes, maxAllowedPostBytes);
            }
            req.destroy();
            done();
          });

          req.on('socket', (sock) => {
            sock.setNoDelay(true);
            if (!socketBaselines.has(sock)) {
              socketBaselines.set(sock, sock.bytesWritten);
              sock.once('close', () => {
                const base = socketBaselines.get(sock);
                if (base !== undefined) {
                  archivedWireBytes += Math.max(0, sock.bytesWritten - base);
                  socketBaselines.delete(sock);
                }
              });
            }
          });

          req.on('error', (err) => {
            if (!finished && !signal?.aborted) lastError = err;
            done();
          });
          req.on('close', () => {
            activeReqs.delete(req);
            done();
          });

          let sent = 0;
          const pump = () => {
            while (!finished && !resolved && performance.now() - start < totalMs && sent < postBytes) {
              const remaining = postBytes - sent;
              const slice =
                remaining >= SHARED_UPLOAD_CHUNK.length
                  ? SHARED_UPLOAD_CHUNK
                  : SHARED_UPLOAD_CHUNK.subarray(0, remaining);
              sent += slice.length;
              const ok = req.write(slice);
              if (!ok) {
                req.once('drain', pump);
                return;
              }
            }
            if (finished || performance.now() - start >= totalMs) {
              req.destroy();
              done();
            } else if (sent >= postBytes) {
              req.end();
            }
          };

          pump();
        });
        if (rateLimited && !finished && !signal?.aborted) {
          await new Promise<void>((r) => {
            const t = setTimeout(r, 350);
            if (finished || signal?.aborted) {
              clearTimeout(t);
              r();
            }
          });
        }
      }
    };

    const maybeScaleWorkers = (elapsed: number) => {
      if (
        finished ||
        maxAdaptiveStreams <= launchedWorkers ||
        elapsed < 500 ||
        elapsed > warmupMs - 250 ||
        confirmedBytes === 0
      ) {
        return;
      }
      // Scale concurrency only when confirmed HTTP-200 throughput proves fast link capacity,
      // avoiding bufferbloat on slow connections where SO_SNDBUF initially buffers writes.
      const confirmedMbps = (confirmedBytes * 8) / Math.max(0.05, elapsed / 1000) / 1_000_000;
      const desired =
        confirmedMbps >= 500
          ? maxAdaptiveStreams
          : confirmedMbps >= 200
            ? Math.min(maxAdaptiveStreams, Math.max(launchedWorkers, 12))
            : launchedWorkers;
      if (desired > launchedWorkers) {
        const fromIdx = launchedWorkers;
        launchedWorkers = desired;
        for (let idx = fromIdx; idx < desired; idx += 1) {
          extraWorkerPromises.push(worker(idx));
        }
      }
    };

    const sampler = setInterval(() => {
      if (finished) return;
      const now = performance.now();
      const elapsed = now - start;
      const totalWire = getTotalWireBytes();
      const dtSec = (now - lastSliceTime) / 1000;
      const db = Math.max(0, totalWire - lastSliceBytes);
      lastSliceBytes = totalWire;
      lastSliceTime = now;

      if (elapsed >= warmupMs) {
        if (steadyStartTime === 0) {
          steadyStartTime = now;
          steadyStartBytes = totalWire;
        }
        if (dtSec >= 0.05) {
          slices.push((db * 8) / dtSec / 1_000_000);
        }
      }

      maybeScaleWorkers(elapsed);
      const frac = Math.min(1, elapsed / totalMs);
      onProgress?.(computeUploadMbps(now, totalWire), frac, launchedWorkers);
    }, 200);
    sampler.unref?.();

    const stopper = setTimeout(destroyAllActive, totalMs + 100);
    stopper.unref?.();

    try {
      const initialPromises = Array.from({ length: streams }, (_, idx) => worker(idx));
      await Promise.all(initialPromises);
      if (extraWorkerPromises.length > 0) {
        await Promise.all(extraWorkerPromises);
      }
    } finally {
      clearTimeout(stopper);
      clearInterval(sampler);
      signal?.removeEventListener('abort', onAbort);
      destroyAllActive();
    }

    throwIfAborted(signal);
    const totalWire = getTotalWireBytes();
    if (totalWire === 0) {
      throw lastError || new Error('Upload speed test failed');
    }

    return {
      mbps: computeUploadMbps(performance.now(), totalWire),
      peakStreams: launchedWorkers,
    };
  } finally {
    agent.destroy();
  }
}

// ============================================================================
// Mock-compatible fetchFn path (used in deterministic unit tests)
// ============================================================================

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

async function runWithCustomFetch(
  options: RunSpeedTestOptions & { fetchFn: typeof fetch }
): Promise<RunSpeedTestResult> {
  const fetchFn = options.fetchFn;
  const nowFn = options.nowFn ?? (() => performance.now());
  const signal = options.signal;
  const mode = sanitizeSpeedTestMode(options.mode ?? 'multi');
  const downloadDurationMs = Math.max(100, options.downloadDurationMs ?? 4500);
  const uploadDurationMs = Math.max(100, options.uploadDurationMs ?? 4000);
  const latencySamples = Math.max(2, options.latencySamples ?? 8);
  const multiStreams = Math.max(1, Math.min(12, options.concurrency ?? DEFAULT_MULTI_STREAMS));

  const emit = (update: SpeedTestProgressUpdate) => {
    options.onProgress?.({
      ...update,
      mode,
      progressPct: Math.max(0, Math.min(100, Math.round(update.progressPct))),
    });
  };

  throwIfAborted(signal);
  emit({ phase: 'latency', progressPct: 2 });

  // Warm-up
  let detectedColo: string | undefined;
  const warmResp = await fetchWithTimeout(
    fetchFn,
    `${CLOUDFLARE_DOWN_URL}?bytes=0&r=${Date.now()}`,
    { method: 'GET', cache: 'no-store' },
    5000,
    signal
  );
  detectedColo = parseCfRayColo(warmResp.headers.get('cf-ray'));
  await warmResp.arrayBuffer();

  const tcpRtts: number[] = [];
  const tcpVars: number[] = [];
  const httpRtts: number[] = [];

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
    if (!resp.ok) throw new Error(`Latency probe failed with HTTP ${resp.status}`);
    if (!detectedColo) detectedColo = parseCfRayColo(resp.headers.get('cf-ray'));
    await resp.arrayBuffer();
    const elapsedMs = Math.max(0.1, nowFn() - t0);
    const timing = parseCloudflareServerTiming(resp.headers.get('server-timing'));
    if (timing.tcpRttMs !== undefined) tcpRtts.push(timing.tcpRttMs);
    if (timing.tcpRttVarMs !== undefined) tcpVars.push(timing.tcpRttVarMs);
    const netMs =
      timing.serverProcessingMs !== undefined && timing.serverProcessingMs < elapsedMs
        ? Math.max(0.5, elapsedMs - timing.serverProcessingMs)
        : elapsedMs;
    httpRtts.push(netMs);
    emit({
      phase: 'latency',
      progressPct: 3 + ((i + 1) / latencySamples) * 10,
      livePingMs: Number(computeMedian(tcpRtts.length > 0 ? tcpRtts : httpRtts).toFixed(1)),
      liveJitterMs: Number(
        (tcpVars.length > 0 ? computeMedian(tcpVars) : computeJitter(httpRtts)).toFixed(1)
      ),
      ...(detectedColo ? { serverLocation: `Cloudflare (${detectedColo})` } : {}),
    });
  }

  const pingMs =
    tcpRtts.length >= 2
      ? Number(computeMedian(tcpRtts).toFixed(1))
      : Number(computeMedian(httpRtts).toFixed(1));
  const jitterMs =
    tcpVars.length >= 2
      ? Number(computeMedian(tcpVars).toFixed(1))
      : Number(computeJitter(httpRtts).toFixed(1));

  let serverLocation = detectedColo ? `Cloudflare (${detectedColo})` : undefined;
  try {
    const metaResp = await fetchWithTimeout(
      fetchFn,
      CLOUDFLARE_META_URL,
      { method: 'GET', cache: 'no-store' },
      1800,
      signal
    );
    if (metaResp.ok) {
      const meta = (await metaResp.json()) as { city?: string; colo?: string };
      const city = typeof meta.city === 'string' ? meta.city.trim() : '';
      const colo = typeof meta.colo === 'string' ? meta.colo.trim().toUpperCase() : detectedColo;
      if (city && colo) serverLocation = `${city} (${colo})`;
      else if (city) serverLocation = city;
      else if (colo) serverLocation = `Cloudflare (${colo})`;
    }
  } catch {
    if (signal?.aborted) throw createAbortError();
  }

  const runDlFetch = async (streams: number, pctStart: number, pctSpan: number, streamMode: SpeedTestStreamMode) => {
    const start = nowFn();
    let bytes = 0;
    let seq = 0;
    const worker = async () => {
      while (nowFn() - start < downloadDurationMs) {
        throwIfAborted(signal);
        const resp = await fetchWithTimeout(
          fetchFn,
          `${CLOUDFLARE_DOWN_URL}?bytes=2000000&seq=${seq++}`,
          { method: 'GET', cache: 'no-store' },
          Math.max(4000, downloadDurationMs + 2000),
          signal
        );
        if (!resp.ok) throw new Error(`Download stream returned HTTP ${resp.status}`);
        const buf = await resp.arrayBuffer();
        bytes += buf.byteLength;
        const elapsed = Math.max(1, nowFn() - start);
        const mbps = Number(((bytes * 8) / (elapsed / 1000) / 1_000_000).toFixed(1));
        emit({
          phase: 'download',
          activeStreamMode: streamMode,
          progressPct: pctStart + Math.min(1, elapsed / downloadDurationMs) * pctSpan,
          livePingMs: pingMs,
          liveJitterMs: jitterMs,
          ...(streamMode === 'single' ? { liveSingleDownloadMbps: mbps } : { liveDownloadMbps: mbps }),
          ...(serverLocation ? { serverLocation } : {}),
        });
      }
    };
    await Promise.all(Array.from({ length: streams }, () => worker()));
    const sec = Math.max(0.05, (nowFn() - start) / 1000);
    return Number(((bytes * 8) / sec / 1_000_000).toFixed(1));
  };

  const runUlFetch = async (streams: number, pctStart: number, pctSpan: number, streamMode: SpeedTestStreamMode, dlVal: number, singleDlVal?: number) => {
    const start = nowFn();
    let bytes = 0;
    const payload = new Uint8Array(1_000_000);
    const worker = async () => {
      while (nowFn() - start < uploadDurationMs) {
        throwIfAborted(signal);
        const resp = await fetchWithTimeout(
          fetchFn,
          CLOUDFLARE_UP_URL,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: payload as unknown as BodyInit,
            cache: 'no-store',
          },
          Math.max(4000, uploadDurationMs + 2000),
          signal
        );
        if (!resp.ok) throw new Error(`Upload stream returned HTTP ${resp.status}`);
        await resp.arrayBuffer().catch(() => {});
        bytes += payload.byteLength;
        const elapsed = Math.max(1, nowFn() - start);
        const mbps = Number(((bytes * 8) / (elapsed / 1000) / 1_000_000).toFixed(1));
        emit({
          phase: 'upload',
          activeStreamMode: streamMode,
          progressPct: pctStart + Math.min(1, elapsed / uploadDurationMs) * pctSpan,
          livePingMs: pingMs,
          liveJitterMs: jitterMs,
          liveDownloadMbps: dlVal,
          ...(singleDlVal !== undefined ? { liveSingleDownloadMbps: singleDlVal } : {}),
          ...(streamMode === 'single' ? { liveSingleUploadMbps: mbps } : { liveUploadMbps: mbps }),
          ...(serverLocation ? { serverLocation } : {}),
        });
      }
    };
    await Promise.all(Array.from({ length: streams }, () => worker()));
    const sec = Math.max(0.05, (nowFn() - start) / 1000);
    return Number(((bytes * 8) / sec / 1_000_000).toFixed(1));
  };

  let downloadMbps = 0;
  let singleDownloadMbps: number | undefined;
  let uploadMbps = 0;
  let singleUploadMbps: number | undefined;

  if (mode === 'both') {
    downloadMbps = await runDlFetch(multiStreams, 14, 22, 'multi');
    singleDownloadMbps = await runDlFetch(1, 36, 20, 'single');
    uploadMbps = await runUlFetch(multiStreams, 56, 22, 'multi', downloadMbps, singleDownloadMbps);
    singleUploadMbps = await runUlFetch(1, 78, 22, 'single', downloadMbps, singleDownloadMbps);
  } else if (mode === 'single') {
    singleDownloadMbps = await runDlFetch(1, 14, 42, 'single');
    downloadMbps = singleDownloadMbps;
    singleUploadMbps = await runUlFetch(1, 56, 44, 'single', downloadMbps, singleDownloadMbps);
    uploadMbps = singleUploadMbps;
  } else {
    downloadMbps = await runDlFetch(multiStreams, 14, 42, 'multi');
    uploadMbps = await runUlFetch(multiStreams, 56, 44, 'multi', downloadMbps);
  }

  return {
    mode,
    downloadMbps,
    uploadMbps,
    ...(singleDownloadMbps !== undefined ? { singleDownloadMbps } : {}),
    ...(singleUploadMbps !== undefined ? { singleUploadMbps } : {}),
    ...(mode !== 'single' ? { multiStreams } : {}),
    pingMs,
    jitterMs,
    ...(serverLocation ? { serverLocation } : {}),
  };
}

// ============================================================================
// Public entry point
// ============================================================================

export async function runCloudflareSpeedTest(
  options: RunSpeedTestOptions = {}
): Promise<RunSpeedTestResult> {
  if (options.fetchFn) {
    return runWithCustomFetch({ ...options, fetchFn: options.fetchFn });
  }

  const mode = sanitizeSpeedTestMode(options.mode ?? 'both');
  const signal = options.signal;
  const hasExplicitConcurrency = options.concurrency !== undefined;
  const baseMultiStreams = Math.max(2, Math.min(24, options.concurrency ?? DEFAULT_MULTI_STREAMS));
  const maxMultiAdaptiveStreams = hasExplicitConcurrency
    ? baseMultiStreams
    : Math.max(baseMultiStreams, MAX_MULTI_STREAMS);
  const latencySamples = Math.max(4, options.latencySamples ?? 10);
  const multiWarmupMs = Math.max(300, options.warmupDurationMs ?? 1500);
  const singleWarmupMs = Math.max(300, options.warmupDurationMs ?? 1800);
  const defaultPhaseMs = mode === 'both' ? 4800 : 6200;
  const dlMeasureMs = Math.max(1000, options.downloadDurationMs ?? defaultPhaseMs);
  const ulMeasureMs = Math.max(1000, options.uploadDurationMs ?? defaultPhaseMs);

  const emit = (update: SpeedTestProgressUpdate) => {
    options.onProgress?.({
      ...update,
      mode,
      progressPct: Math.max(0, Math.min(100, Math.round(update.progressPct))),
    });
  };

  throwIfAborted(signal);
  emit({ phase: 'latency', progressPct: 2 });

  // Phase 1: Persistent keep-alive TCP_NODELAY latency + jitter (cfL4 / Server-Timing adjusted)
  const { pingMs, jitterMs, serverLocation } = await measureLatencyNative({
    samples: latencySamples,
    signal,
    onSample: (livePingMs, liveJitterMs, frac, colo) => {
      emit({
        phase: 'latency',
        progressPct: 2 + frac * 10,
        livePingMs,
        liveJitterMs,
        ...(colo ? { serverLocation: `Cloudflare (${colo})` } : {}),
      });
    },
  });

  let downloadMbps = 0;
  let singleDownloadMbps: number | undefined;
  let uploadMbps = 0;
  let singleUploadMbps: number | undefined;
  let peakMultiStreams = baseMultiStreams;

  if (mode === 'both') {
    // Phase 2a: Multi-threaded Download (8->16 adaptive pre-warmed streams)
    emit({
      phase: 'download',
      activeStreamMode: 'multi',
      multiStreams: peakMultiStreams,
      progressPct: 12,
      livePingMs: pingMs,
      liveJitterMs: jitterMs,
      ...(serverLocation ? { serverLocation } : {}),
    });
    const dlMulti = await measureDownloadNative({
      streams: baseMultiStreams,
      maxAdaptiveStreams: maxMultiAdaptiveStreams,
      warmupMs: multiWarmupMs,
      measureMs: dlMeasureMs,
      signal,
      onProgress: (liveDownloadMbps, frac, activeStreams) => {
        peakMultiStreams = Math.max(peakMultiStreams, activeStreams);
        emit({
          phase: 'download',
          activeStreamMode: 'multi',
          multiStreams: activeStreams,
          progressPct: 12 + frac * 22,
          livePingMs: pingMs,
          liveJitterMs: jitterMs,
          liveDownloadMbps,
          ...(serverLocation ? { serverLocation } : {}),
        });
      },
    });
    downloadMbps = dlMulti.mbps;
    peakMultiStreams = Math.max(peakMultiStreams, dlMulti.peakStreams);

    // Phase 2b: Single-threaded Download (1 pre-warmed stream)
    emit({
      phase: 'download',
      activeStreamMode: 'single',
      multiStreams: peakMultiStreams,
      progressPct: 34,
      livePingMs: pingMs,
      liveJitterMs: jitterMs,
      liveDownloadMbps: downloadMbps,
      ...(serverLocation ? { serverLocation } : {}),
    });
    const dlSingle = await measureDownloadNative({
      streams: 1,
      warmupMs: singleWarmupMs,
      measureMs: dlMeasureMs,
      signal,
      onProgress: (liveSingleDownloadMbps, frac) => {
        emit({
          phase: 'download',
          activeStreamMode: 'single',
          multiStreams: peakMultiStreams,
          progressPct: 34 + frac * 20,
          livePingMs: pingMs,
          liveJitterMs: jitterMs,
          liveDownloadMbps: downloadMbps,
          liveSingleDownloadMbps,
          ...(serverLocation ? { serverLocation } : {}),
        });
      },
    });
    singleDownloadMbps = dlSingle.mbps;

    // Phase 3a: Multi-threaded Upload (adaptive 8->16 pre-warmed streams)
    emit({
      phase: 'upload',
      activeStreamMode: 'multi',
      multiStreams: peakMultiStreams,
      progressPct: 54,
      livePingMs: pingMs,
      liveJitterMs: jitterMs,
      liveDownloadMbps: downloadMbps,
      liveSingleDownloadMbps: singleDownloadMbps,
      ...(serverLocation ? { serverLocation } : {}),
    });
    const ulMulti = await measureUploadNative({
      streams: baseMultiStreams,
      maxAdaptiveStreams: maxMultiAdaptiveStreams,
      warmupMs: multiWarmupMs,
      measureMs: ulMeasureMs,
      signal,
      onProgress: (liveUploadMbps, frac, activeStreams) => {
        peakMultiStreams = Math.max(peakMultiStreams, activeStreams);
        emit({
          phase: 'upload',
          activeStreamMode: 'multi',
          multiStreams: activeStreams,
          progressPct: 54 + frac * 23,
          livePingMs: pingMs,
          liveJitterMs: jitterMs,
          liveDownloadMbps: downloadMbps,
          liveSingleDownloadMbps: singleDownloadMbps,
          liveUploadMbps,
          ...(serverLocation ? { serverLocation } : {}),
        });
      },
    });
    uploadMbps = ulMulti.mbps;
    peakMultiStreams = Math.max(peakMultiStreams, ulMulti.peakStreams);

    // Phase 3b: Single-threaded Upload (1 pre-warmed stream)
    emit({
      phase: 'upload',
      activeStreamMode: 'single',
      multiStreams: peakMultiStreams,
      progressPct: 77,
      livePingMs: pingMs,
      liveJitterMs: jitterMs,
      liveDownloadMbps: downloadMbps,
      liveSingleDownloadMbps: singleDownloadMbps,
      liveUploadMbps: uploadMbps,
      ...(serverLocation ? { serverLocation } : {}),
    });
    const ulSingle = await measureUploadNative({
      streams: 1,
      warmupMs: singleWarmupMs,
      measureMs: ulMeasureMs,
      signal,
      onProgress: (liveSingleUploadMbps, frac) => {
        emit({
          phase: 'upload',
          activeStreamMode: 'single',
          multiStreams: peakMultiStreams,
          progressPct: 77 + frac * 22,
          livePingMs: pingMs,
          liveJitterMs: jitterMs,
          liveDownloadMbps: downloadMbps,
          liveSingleDownloadMbps: singleDownloadMbps,
          liveUploadMbps: uploadMbps,
          liveSingleUploadMbps,
          ...(serverLocation ? { serverLocation } : {}),
        });
      },
    });
    singleUploadMbps = ulSingle.mbps;
  } else if (mode === 'single') {
    emit({
      phase: 'download',
      activeStreamMode: 'single',
      progressPct: 12,
      livePingMs: pingMs,
      liveJitterMs: jitterMs,
      ...(serverLocation ? { serverLocation } : {}),
    });
    const dlSingle = await measureDownloadNative({
      streams: 1,
      warmupMs: singleWarmupMs,
      measureMs: dlMeasureMs,
      signal,
      onProgress: (liveSingleDownloadMbps, frac) => {
        emit({
          phase: 'download',
          activeStreamMode: 'single',
          progressPct: 12 + frac * 44,
          livePingMs: pingMs,
          liveJitterMs: jitterMs,
          liveDownloadMbps: liveSingleDownloadMbps,
          liveSingleDownloadMbps,
          ...(serverLocation ? { serverLocation } : {}),
        });
      },
    });
    singleDownloadMbps = dlSingle.mbps;
    downloadMbps = singleDownloadMbps;

    emit({
      phase: 'upload',
      activeStreamMode: 'single',
      progressPct: 56,
      livePingMs: pingMs,
      liveJitterMs: jitterMs,
      liveDownloadMbps: downloadMbps,
      liveSingleDownloadMbps: singleDownloadMbps,
      ...(serverLocation ? { serverLocation } : {}),
    });
    const ulSingle = await measureUploadNative({
      streams: 1,
      warmupMs: singleWarmupMs,
      measureMs: ulMeasureMs,
      signal,
      onProgress: (liveSingleUploadMbps, frac) => {
        emit({
          phase: 'upload',
          activeStreamMode: 'single',
          progressPct: 56 + frac * 43,
          livePingMs: pingMs,
          liveJitterMs: jitterMs,
          liveDownloadMbps: downloadMbps,
          liveSingleDownloadMbps: singleDownloadMbps,
          liveUploadMbps: liveSingleUploadMbps,
          liveSingleUploadMbps,
          ...(serverLocation ? { serverLocation } : {}),
        });
      },
    });
    singleUploadMbps = ulSingle.mbps;
    uploadMbps = singleUploadMbps;
  } else {
    emit({
      phase: 'download',
      activeStreamMode: 'multi',
      multiStreams: peakMultiStreams,
      progressPct: 12,
      livePingMs: pingMs,
      liveJitterMs: jitterMs,
      ...(serverLocation ? { serverLocation } : {}),
    });
    const dlMulti = await measureDownloadNative({
      streams: baseMultiStreams,
      maxAdaptiveStreams: maxMultiAdaptiveStreams,
      warmupMs: multiWarmupMs,
      measureMs: dlMeasureMs,
      signal,
      onProgress: (liveDownloadMbps, frac, activeStreams) => {
        peakMultiStreams = Math.max(peakMultiStreams, activeStreams);
        emit({
          phase: 'download',
          activeStreamMode: 'multi',
          multiStreams: activeStreams,
          progressPct: 12 + frac * 44,
          livePingMs: pingMs,
          liveJitterMs: jitterMs,
          liveDownloadMbps,
          ...(serverLocation ? { serverLocation } : {}),
        });
      },
    });
    downloadMbps = dlMulti.mbps;
    peakMultiStreams = Math.max(peakMultiStreams, dlMulti.peakStreams);

    emit({
      phase: 'upload',
      activeStreamMode: 'multi',
      multiStreams: peakMultiStreams,
      progressPct: 56,
      livePingMs: pingMs,
      liveJitterMs: jitterMs,
      liveDownloadMbps: downloadMbps,
      ...(serverLocation ? { serverLocation } : {}),
    });
    const ulMulti = await measureUploadNative({
      streams: baseMultiStreams,
      maxAdaptiveStreams: maxMultiAdaptiveStreams,
      warmupMs: multiWarmupMs,
      measureMs: ulMeasureMs,
      signal,
      onProgress: (liveUploadMbps, frac, activeStreams) => {
        peakMultiStreams = Math.max(peakMultiStreams, activeStreams);
        emit({
          phase: 'upload',
          activeStreamMode: 'multi',
          multiStreams: activeStreams,
          progressPct: 56 + frac * 43,
          livePingMs: pingMs,
          liveJitterMs: jitterMs,
          liveDownloadMbps: downloadMbps,
          liveUploadMbps,
          ...(serverLocation ? { serverLocation } : {}),
        });
      },
    });
    uploadMbps = ulMulti.mbps;
    peakMultiStreams = Math.max(peakMultiStreams, ulMulti.peakStreams);
  }

  emit({
    phase: 'upload',
    ...(mode !== 'single' ? { multiStreams: peakMultiStreams } : {}),
    progressPct: 100,
    livePingMs: pingMs,
    liveJitterMs: jitterMs,
    liveDownloadMbps: downloadMbps,
    ...(singleDownloadMbps !== undefined ? { liveSingleDownloadMbps: singleDownloadMbps } : {}),
    liveUploadMbps: uploadMbps,
    ...(singleUploadMbps !== undefined ? { liveSingleUploadMbps: singleUploadMbps } : {}),
    ...(serverLocation ? { serverLocation } : {}),
  });

  return {
    mode,
    downloadMbps,
    uploadMbps,
    ...(singleDownloadMbps !== undefined ? { singleDownloadMbps } : {}),
    ...(singleUploadMbps !== undefined ? { singleUploadMbps } : {}),
    ...(mode !== 'single' ? { multiStreams: peakMultiStreams } : {}),
    pingMs,
    jitterMs,
    ...(serverLocation ? { serverLocation } : {}),
  };
}

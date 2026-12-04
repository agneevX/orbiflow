import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatSpeedTestScheduleLabel,
  runCloudflareSpeedTest,
  sanitizeSpeedTestScheduleMin,
} from '../../server/speedTest';

test('sanitizeSpeedTestScheduleMin and formatSpeedTestScheduleLabel handle allowed intervals cleanly', () => {
  assert.equal(sanitizeSpeedTestScheduleMin(undefined), 0);
  assert.equal(sanitizeSpeedTestScheduleMin(-10), 0);
  assert.equal(sanitizeSpeedTestScheduleMin(45), 0);
  assert.equal(sanitizeSpeedTestScheduleMin(60), 60);
  assert.equal(sanitizeSpeedTestScheduleMin('360'), 360);
  assert.equal(sanitizeSpeedTestScheduleMin(720), 720);
  assert.equal(sanitizeSpeedTestScheduleMin(1440), 1440);

  assert.equal(formatSpeedTestScheduleLabel(0), 'Off');
  assert.equal(formatSpeedTestScheduleLabel(60), 'Every 1h');
  assert.equal(formatSpeedTestScheduleLabel(360), 'Every 6h');
  assert.equal(formatSpeedTestScheduleLabel(720), 'Every 12h');
  assert.equal(formatSpeedTestScheduleLabel(1440), 'Every 24h');
});

test('runCloudflareSpeedTest measures latency, jitter, download, upload, and Cloudflare edge location', async () => {
  let simClock = 0;
  const rttStepBySeq = [10, 14, 12, 16, 12]; // median = 12, jitter avg diff = (4+2+4+4)/4 = 3.5
  let latencySeq = 0;
  const phasesSeen: string[] = [];

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (init?.signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }

    if (url.includes('/meta')) {
      return new Response(JSON.stringify({ city: 'San Jose', colo: 'SJC' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/__down?bytes=0')) {
      if (url.includes('&seq=')) {
        const dt = rttStepBySeq[latencySeq % rttStepBySeq.length] ?? 12;
        latencySeq += 1;
        simClock += dt;
      } else {
        simClock += 8;
      }
      return new Response(new Uint8Array(0), {
        status: 200,
        headers: { 'cf-ray': '8abc9999-SJC' },
      });
    }

    if (url.includes('/__down?bytes=')) {
      simClock += 120;
      const chunk = new Uint8Array(1_500_000); // 1.5 MB per stream
      return new Response(chunk, {
        status: 200,
        headers: { 'cf-ray': '8abc9999-SJC' },
      });
    }

    if (url.includes('/__up')) {
      simClock += 110;
      return new Response('ok', { status: 200 });
    }

    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const result = await runCloudflareSpeedTest({
    fetchFn: mockFetch,
    nowFn: () => simClock,
    latencySamples: 5,
    downloadDurationMs: 250,
    uploadDurationMs: 250,
    concurrency: 2,
    onProgress: (p) => {
      if (!phasesSeen.includes(p.phase)) phasesSeen.push(p.phase);
    },
  });

  assert.deepEqual(phasesSeen, ['latency', 'download', 'upload']);
  assert.equal(result.serverLocation, 'San Jose (SJC)');
  assert.equal(result.pingMs, 12);
  assert.equal(result.jitterMs, 3.5);
  assert.ok(result.downloadMbps > 0, `expected positive downloadMbps, got ${result.downloadMbps}`);
  assert.ok(result.uploadMbps > 0, `expected positive uploadMbps, got ${result.uploadMbps}`);
});

test('runCloudflareSpeedTest aborts cleanly when cancelled mid-flight', async () => {
  const controller = new AbortController();
  let calls = 0;

  const mockFetch = (async () => {
    calls += 1;
    if (calls >= 2) {
      controller.abort();
    }
    return new Response(new Uint8Array(0), {
      status: 200,
      headers: { 'cf-ray': '123-LAX' },
    });
  }) as typeof fetch;

  await assert.rejects(
    () =>
      runCloudflareSpeedTest({
        signal: controller.signal,
        fetchFn: mockFetch,
      }),
    (err: unknown) => err instanceof Error && err.name === 'AbortError'
  );
});

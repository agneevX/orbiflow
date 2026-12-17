import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeAdaptiveDownBytes,
  computeAdaptivePostBytes,
  computeSteadyStateMbps,
  formatSpeedTestScheduleLabel,
  MAX_DOWN_REQUEST_BYTES,
  MAX_UP_POST_BYTES_MULTI,
  MAX_UP_POST_BYTES_SINGLE,
  parseCloudflareServerTiming,
  runCloudflareSpeedTest,
  sanitizeSpeedTestMode,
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

test('sanitizeSpeedTestMode defaults unknown values to both', () => {
  assert.equal(sanitizeSpeedTestMode('both'), 'both');
  assert.equal(sanitizeSpeedTestMode('multi'), 'multi');
  assert.equal(sanitizeSpeedTestMode('single'), 'single');
  assert.equal(sanitizeSpeedTestMode(undefined), 'both');
  assert.equal(sanitizeSpeedTestMode('turbo'), 'both');
});

test('parseCloudflareServerTiming extracts kernel TCP RTT/jitter and worker processing time', () => {
  const parsed = parseCloudflareServerTiming(
    'cfSpeedEdge;dur=4.5, cfSpeedWorker;dur=22.5, cfL4;desc="?proto=TCP&rtt=1561&min_rtt=1556&rtt_var=448&sent=10"'
  );
  assert.ok(parsed.tcpRttMs !== undefined && Math.abs(parsed.tcpRttMs - 1.561) < 0.001);
  assert.ok(parsed.tcpMinRttMs !== undefined && Math.abs(parsed.tcpMinRttMs - 1.556) < 0.001);
  assert.ok(parsed.tcpRttVarMs !== undefined && Math.abs(parsed.tcpRttVarMs - 0.448) < 0.001);
  assert.equal(parsed.serverProcessingMs, 27);

  const fallbackParsed = parseCloudflareServerTiming('cfRequestDuration;dur=19.25');
  assert.equal(fallbackParsed.tcpRttMs, undefined);
  assert.equal(fallbackParsed.serverProcessingMs, 19.25);

  assert.deepEqual(parseCloudflareServerTiming(null), {});
});

test('computeSteadyStateMbps trims initial slow-start dips and transient spikes', () => {
  // 20 samples: 5 slow-start low dips, 14 steady samples near 500 Mbps, 1 high spike
  const slices = [
    40, 90, 150, 220, 310,
    490, 495, 500, 500, 502, 504, 505, 506, 508, 510, 512, 514, 516, 518,
    900,
  ];
  const steady = computeSteadyStateMbps(slices, 300);
  assert.ok(steady > 495 && steady < 515, `expected steady ~505 Mbps, got ${steady}`);

  // Climbing single-stream TCP slow-start slices should reflect the upper plateau, not early ramp
  const rampSlices = [
    150, 280, 410, 540, 670, 790, 880, 920,
    935, 940, 942, 938, 941, 939, 940, 943,
  ];
  const rampSteady = computeSteadyStateMbps(rampSlices, 650);
  assert.ok(rampSteady >= 920 && rampSteady <= 945, `expected plateau ~939 Mbps, got ${rampSteady}`);
});

test('computeAdaptiveDownBytes scales aggressively without exceeding Cloudflare 100MB limit', () => {
  // 25 MB in 200ms (~1 Gbps) should jump directly to MAX_DOWN_REQUEST_BYTES (90 MB < 100 MB 403 cliff)
  const scaled = computeAdaptiveDownBytes(25_000_000, 25_000_000, 200);
  assert.equal(scaled, MAX_DOWN_REQUEST_BYTES);
  assert.ok(scaled < 100_000_000);

  // Slow requests (>= 1500ms) keep current size
  assert.equal(computeAdaptiveDownBytes(25_000_000, 25_000_000, 2200), 25_000_000);
});

test('computeAdaptivePostBytes scales fast uploads above legacy 4MB cap while protecting slow links', () => {
  // Single stream 2 MB in 20ms (~800 Mbps) scales cleanly to MAX_UP_POST_BYTES_SINGLE (64 MB)
  const fastSingle = computeAdaptivePostBytes(2_000_000, 2_000_000, 20, MAX_UP_POST_BYTES_SINGLE);
  assert.equal(fastSingle, MAX_UP_POST_BYTES_SINGLE);

  // Multi-stream worker 1 MB in 50ms (~160 Mbps/worker) scales toward 14 MB (up to 32 MB cap)
  const fastMulti = computeAdaptivePostBytes(1_000_000, 1_000_000, 50, MAX_UP_POST_BYTES_MULTI);
  assert.equal(fastMulti, 14_000_000);

  // Slow upload (1 MB in 1000ms = 8 Mbps) stays compact so SO_SNDBUF does not bloat
  const slow = computeAdaptivePostBytes(512_000, 1_000_000, 1000, MAX_UP_POST_BYTES_MULTI);
  assert.equal(slow, 700_000);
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
    mode: 'multi',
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
  assert.equal(result.mode, 'multi');
  assert.equal(result.multiStreams, 2);
  assert.equal(result.singleDownloadMbps, undefined);
  assert.equal(result.singleUploadMbps, undefined);
  assert.equal(result.serverLocation, 'San Jose (SJC)');
  assert.equal(result.pingMs, 12);
  assert.equal(result.jitterMs, 3.5);
  assert.ok(result.downloadMbps > 0, `expected positive downloadMbps, got ${result.downloadMbps}`);
  assert.ok(result.uploadMbps > 0, `expected positive uploadMbps, got ${result.uploadMbps}`);
});

test('runCloudflareSpeedTest mode=both runs multi and single streams and uses cfL4 TCP RTT', async () => {
  let simClock = 0;
  const streamModesSeen = new Set<string>();

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (init?.signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }

    if (url.includes('/meta')) {
      return new Response(JSON.stringify({ city: 'Newark', colo: 'EWR' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/__down?bytes=0')) {
      // Simulate inflated Worker execution time (45ms raw) while kernel TCP RTT is 2.4ms ±0.4ms
      simClock += 45;
      return new Response(new Uint8Array(0), {
        status: 200,
        headers: {
          'cf-ray': '9def1234-EWR',
          'server-timing':
            'cfSpeedEdge;dur=6, cfSpeedWorker;dur=35, cfL4;desc="?proto=TCP&rtt=2400&min_rtt=2100&rtt_var=400"',
        },
      });
    }

    if (url.includes('/__down?bytes=')) {
      simClock += 100;
      return new Response(new Uint8Array(1_000_000), {
        status: 200,
        headers: { 'cf-ray': '9def1234-EWR' },
      });
    }

    if (url.includes('/__up')) {
      simClock += 100;
      return new Response('ok', { status: 200 });
    }

    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const result = await runCloudflareSpeedTest({
    mode: 'both',
    fetchFn: mockFetch,
    nowFn: () => simClock,
    latencySamples: 6,
    downloadDurationMs: 220,
    uploadDurationMs: 220,
    concurrency: 4,
    onProgress: (p) => {
      if (p.activeStreamMode) streamModesSeen.add(`${p.phase}:${p.activeStreamMode}`);
    },
  });

  assert.equal(result.mode, 'both');
  assert.equal(result.multiStreams, 4);
  assert.equal(result.serverLocation, 'Newark (EWR)');
  assert.equal(result.pingMs, 2.4);
  assert.equal(result.jitterMs, 0.4);
  assert.ok(result.downloadMbps > 0);
  assert.ok(result.uploadMbps > 0);
  assert.ok(result.singleDownloadMbps !== undefined && result.singleDownloadMbps > 0);
  assert.ok(result.singleUploadMbps !== undefined && result.singleUploadMbps > 0);
  assert.ok(streamModesSeen.has('download:multi'));
  assert.ok(streamModesSeen.has('download:single'));
  assert.ok(streamModesSeen.has('upload:multi'));
  assert.ok(streamModesSeen.has('upload:single'));
});

test('runCloudflareSpeedTest mode=single runs 1-stream download and upload only', async () => {
  let simClock = 0;
  const streamModesSeen = new Set<string>();

  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/meta')) {
      return new Response(JSON.stringify({ city: 'Chicago', colo: 'ORD' }), { status: 200 });
    }
    if (url.includes('/__down?bytes=0')) {
      simClock += 15;
      return new Response(new Uint8Array(0), {
        status: 200,
        headers: { 'cf-ray': '111-ORD' },
      });
    }
    if (url.includes('/__down?bytes=')) {
      simClock += 100;
      return new Response(new Uint8Array(500_000), { status: 200 });
    }
    if (url.includes('/__up')) {
      simClock += 100;
      return new Response('ok', { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const result = await runCloudflareSpeedTest({
    mode: 'single',
    fetchFn: mockFetch,
    nowFn: () => simClock,
    latencySamples: 4,
    downloadDurationMs: 200,
    uploadDurationMs: 200,
    onProgress: (p) => {
      if (p.activeStreamMode) streamModesSeen.add(`${p.phase}:${p.activeStreamMode}`);
    },
  });

  assert.equal(result.mode, 'single');
  assert.equal(result.multiStreams, undefined);
  assert.equal(result.singleDownloadMbps, result.downloadMbps);
  assert.equal(result.singleUploadMbps, result.uploadMbps);
  assert.ok(streamModesSeen.has('download:single'));
  assert.ok(streamModesSeen.has('upload:single'));
  assert.ok(!streamModesSeen.has('download:multi'));
  assert.ok(!streamModesSeen.has('upload:multi'));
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

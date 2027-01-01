import test from 'node:test';
import assert from 'node:assert/strict';
import type { ClientDestinationLink, FlowSampleSnapshot } from '../types/telemetry';
import {
  MIN_LIVE_FLOW_BPS,
  computeCenteredAnchorYs,
  computeFlowDiagramLayout,
  selectFlowsForGraphView,
} from './flowDiagramLayout';

function makeLink(
  clientIp: string,
  clientName: string,
  service: string,
  totalBps: number,
  overrides?: Partial<ClientDestinationLink>
): ClientDestinationLink {
  return {
    clientIp,
    clientName,
    service,
    category: 'Streaming',
    scope: 'internet',
    dstIp: '142.250.72.206',
    rxBps: Math.round(totalBps * 0.8),
    txBps: Math.round(totalBps * 0.2),
    totalBps,
    totalBytes: totalBps * 10,
    flowCount: 2,
    ...overrides,
  };
}

test('computeCenteredAnchorYs places a single ribbon at the exact vertical center of the node', () => {
  const ys = computeCenteredAnchorYs(40, 60, [8]);
  assert.deepEqual(ys, [70]);
});

test('computeCenteredAnchorYs centers multiple ribbons symmetrically around node midpoint', () => {
  const nodeY = 50;
  const nodeH = 64;
  const centerY = nodeY + nodeH / 2; // 82
  const ys = computeCenteredAnchorYs(nodeY, nodeH, [6, 10, 6]);
  assert.equal(ys.length, 3);
  assert.ok(ys[0] < ys[1] && ys[1] < ys[2], 'anchors should be ordered top to bottom');
  assert.ok(Math.abs(ys[1] - centerY) < 0.05, 'middle ribbon must sit at exact vertical center');
  const mean = (ys[0] + ys[1] + ys[2]) / 3;
  assert.ok(Math.abs(mean - centerY) < 0.05, 'bundle mean must equal node midpoint');
  // Ensure ribbons are NOT pinned near the top edge (nodeY + 8 = 58)
  assert.ok(ys[0] > nodeY + 18, `top ribbon (${ys[0]}) should be near middle, not top (${nodeY + 8})`);
});

test('computeFlowDiagramLayout attaches 1-to-1 ribbons from middle of left node to middle of right node', () => {
  const links = [
    makeLink('192.168.1.10', 'MacBook Pro', 'YouTube', 4_500_000),
    makeLink('192.168.1.20', 'Apple TV', 'Netflix', 2_500_000),
  ];
  const layout = computeFlowDiagramLayout(links, {
    ribbonColors: ['#38bdf8', '#a78bfa'],
    rxColor: '#38bdf8',
  });

  assert.equal(layout.clientNodes.length, 2);
  assert.equal(layout.serviceNodes.length, 2);
  assert.equal(layout.ribbons.length, 2);

  for (const r of layout.ribbons) {
    const src = layout.clientNodes.find((n) => n.id === r.link.clientIp)!;
    const dst = layout.serviceNodes.find((n) => n.id === r.link.service)!;
    assert.equal(r.y1, src.y + src.height / 2);
    assert.equal(r.y2, dst.y + dst.height / 2);
  }
});

test('selectFlowsForGraphView in live mode tracks the exact latest graph sample with zero ghost links', () => {
  const t0 = 1_700_000_000_000;
  const ytLink = makeLink('192.168.1.10', 'MacBook Pro', 'YouTube', 5_000_000);
  const lowActiveLink = makeLink('192.168.1.20', 'iPhone', 'iCloud', MIN_LIVE_FLOW_BPS + 32);

  const flowHistory: FlowSampleSnapshot[] = [
    { timestamp: t0, rxBps: 5_000_000, txBps: 200_000, links: [ytLink] },
    { timestamp: t0 + 3_000, rxBps: 0, txBps: 0, links: [] },
  ];

  // Live tick at t0 + 3s has empty clientLinks -> MUST NOT hold stale YouTube ghost from t0
  const quiet = selectFlowsForGraphView({
    selection: { mode: 'live' },
    flowHistory,
    latestClientLinks: [],
    latestClientLinksTimestamp: t0 + 3_000,
    latestGraphPoint: { timestamp: t0 + 3_000, rxBps: 0, txBps: 0, activeFlows: 0 },
  });
  assert.equal(quiet.mode, 'live');
  assert.equal(quiet.sampleTimestamp, t0 + 3_000);
  assert.equal(quiet.links.length, 0, 'quiet tick must not show stale held ghost ribbons');

  // Next tick (+6s) with a new link at MIN_LIVE_FLOW_BPS+32 immediately appears
  const active = selectFlowsForGraphView({
    selection: { mode: 'live' },
    flowHistory: [
      ...flowHistory,
      { timestamp: t0 + 6_000, rxBps: 200, txBps: 50, links: [lowActiveLink] },
    ],
    latestClientLinks: [lowActiveLink],
    latestClientLinksTimestamp: t0 + 6_000,
    latestGraphPoint: { timestamp: t0 + 6_000, rxBps: 200, txBps: 50, activeFlows: 1 },
  });
  assert.equal(active.links.length, 1);
  assert.equal(active.links[0].service, 'iCloud');
  assert.equal(active.links[0].totalBps, MIN_LIVE_FLOW_BPS + 32);
});

test('selectFlowsForGraphView resolves hovered graph points and zoomed ranges accurately', () => {
  const t0 = 1_700_000_000_000;
  const yt = makeLink('192.168.1.10', 'MacBook Pro', 'YouTube', 4_000_000);
  const nf = makeLink('192.168.1.20', 'Apple TV', 'Netflix', 6_000_000);

  const flowHistory: FlowSampleSnapshot[] = [
    { timestamp: t0, rxBps: 4_000_000, txBps: 100_000, links: [yt] },
    { timestamp: t0 + 3_000, rxBps: 6_000_000, txBps: 120_000, links: [nf] },
    { timestamp: t0 + 6_000, rxBps: 2_000_000, txBps: 50_000, links: [makeLink('192.168.1.10', 'MacBook Pro', 'YouTube', 2_000_000)] },
  ];

  // Hovering t0 returns YouTube's exact sample
  const hovered = selectFlowsForGraphView({
    selection: { mode: 'point', timestamp: t0 + 500, rxBps: 4_000_000, txBps: 100_000 },
    flowHistory,
    latestClientLinks: flowHistory[2].links,
    latestClientLinksTimestamp: t0 + 6_000,
  });
  assert.equal(hovered.mode, 'point');
  assert.equal(hovered.hasSampleCoverage, true);
  assert.equal(hovered.sampleTimestamp, t0);
  assert.equal(hovered.links.length, 1);
  assert.equal(hovered.links[0].service, 'YouTube');

  // Hovering far outside recorded flowHistory reports hasSampleCoverage=false
  const outOfRange = selectFlowsForGraphView({
    selection: { mode: 'point', timestamp: t0 - 30 * 60_000 },
    flowHistory,
    latestClientLinks: flowHistory[2].links,
    latestClientLinksTimestamp: t0 + 6_000,
  });
  assert.equal(outOfRange.hasSampleCoverage, false);
  assert.equal(outOfRange.links.length, 0);

  // Zooming across [t0, t0 + 6_000] averages YouTube (4M + 0 + 2M)/3 = 2M and Netflix (0 + 6M + 0)/3 = 2M
  const ranged = selectFlowsForGraphView({
    selection: { mode: 'range', start: t0, end: t0 + 6_000 },
    flowHistory,
    latestClientLinks: flowHistory[2].links,
    latestClientLinksTimestamp: t0 + 6_000,
  });
  assert.equal(ranged.mode, 'range');
  assert.equal(ranged.hasSampleCoverage, true);
  assert.equal(ranged.sampleCount, 3);
  assert.equal(ranged.links.length, 2);
  const ytAgg = ranged.links.find((l) => l.service === 'YouTube');
  const nfAgg = ranged.links.find((l) => l.service === 'Netflix');
  assert.equal(ytAgg?.totalBps, 2_000_000);
  assert.equal(nfAgg?.totalBps, 2_000_000);
});

test('computeFlowDiagramLayout keeps svgHeight and per-column node heights constant across bps swings', () => {
  const palette = { ribbonColors: ['#16a34a', '#2563eb', '#ea580c'], rxColor: '#16a34a' };
  const sampleA = computeFlowDiagramLayout(
    [
      makeLink('192.168.1.10', 'MacBook Pro', 'YouTube', 50_000_000),
      makeLink('192.168.1.20', 'Apple TV', 'Netflix', 100_000),
    ],
    palette
  );
  const sampleB = computeFlowDiagramLayout(
    [
      makeLink('192.168.1.10', 'MacBook Pro', 'YouTube', 100_000),
      makeLink('192.168.1.20', 'Apple TV', 'Netflix', 50_000_000),
    ],
    palette
  );

  assert.equal(sampleA.svgHeight, sampleB.svgHeight);
  assert.equal(sampleA.clientNodes[0].height, sampleA.clientNodes[1].height);
  assert.equal(sampleA.clientNodes[0].height, sampleB.clientNodes[0].height);
  assert.equal(sampleA.serviceNodes[0].height, sampleA.serviceNodes[1].height);
  assert.equal(sampleA.serviceNodes[0].height, sampleB.serviceNodes[0].height);
});


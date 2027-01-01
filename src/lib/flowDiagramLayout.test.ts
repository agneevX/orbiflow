import test from 'node:test';
import assert from 'node:assert/strict';
import type { ClientDestinationLink, FlowSampleSnapshot } from '../types/telemetry';
import {
  FLOW_DIAGRAM_HEIGHT,
  MIN_LIVE_FLOW_BPS,
  OTHER_CLIENTS_NODE_ID,
  OTHER_SERVICES_NODE_ID,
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

test('computeFlowDiagramLayout rolls overflow devices and services into +N other nodes while conserving totals', () => {
  const links = [
    makeLink('192.168.1.10', 'MacBook', 'YouTube', 5_000_000, { rxBps: 4_500_000, txBps: 500_000, flowCount: 3 }),
    makeLink('192.168.1.11', 'Apple TV', 'Netflix', 4_000_000, { rxBps: 3_800_000, txBps: 200_000, flowCount: 2 }),
    makeLink('192.168.1.12', 'PS5', 'Steam', 3_000_000, { rxBps: 2_500_000, txBps: 500_000, flowCount: 4 }),
    makeLink('192.168.1.13', 'iPhone', 'Twitch', 2_000_000, { rxBps: 1_900_000, txBps: 100_000, flowCount: 1 }),
    makeLink('192.168.1.14', 'iPad', 'Disney+', 1_500_000, { rxBps: 1_400_000, txBps: 100_000, flowCount: 1 }),
    makeLink('192.168.1.10', 'MacBook', 'iCloud', 1_000_000, { rxBps: 200_000, txBps: 800_000, flowCount: 2 }),
    makeLink('192.168.1.11', 'Apple TV', 'Spotify', 500_000, { rxBps: 400_000, txBps: 100_000, flowCount: 1 }),
  ];

  const layout = computeFlowDiagramLayout(links, {
    ribbonColors: ['#16a34a', '#2563eb', '#ea580c'],
    rxColor: '#16a34a',
  });

  // 3 visible devices + 1 "+2 other devices" node
  assert.equal(layout.clientNodes.length, 4);
  const otherClient = layout.clientNodes.find((n) => n.id === OTHER_CLIENTS_NODE_ID);
  assert.ok(otherClient, 'expected +N other devices node');
  assert.equal(otherClient.isOther, true);
  assert.equal(otherClient.otherCount, 2);
  assert.equal(otherClient.label, '+2 other devices');
  assert.equal(otherClient.bps, 3_500_000);

  // 5 visible services + 1 "+2 other services" node
  assert.equal(layout.serviceNodes.length, 6);
  const otherService = layout.serviceNodes.find((n) => n.id === OTHER_SERVICES_NODE_ID);
  assert.ok(otherService, 'expected +N other services node');
  assert.equal(otherService.isOther, true);
  assert.equal(otherService.otherCount, 2);
  assert.equal(otherService.label, '+2 other services');

  // Exact conservation across totals, clients, services, and ribbons
  const sum = (arr: number[]) => arr.reduce((a, b) => a + b, 0);
  const expectedTotal = sum(links.map((l) => l.totalBps));
  const expectedRx = sum(links.map((l) => l.rxBps));
  const expectedTx = sum(links.map((l) => l.txBps));
  const expectedFlows = sum(links.map((l) => l.flowCount));

  assert.equal(layout.totalBps, expectedTotal);
  assert.equal(layout.totalRxBps, expectedRx);
  assert.equal(layout.totalTxBps, expectedTx);
  assert.equal(layout.totalFlowCount, expectedFlows);
  assert.equal(sum(layout.clientNodes.map((n) => n.bps)), expectedTotal);
  assert.equal(sum(layout.serviceNodes.map((n) => n.bps)), expectedTotal);
  assert.equal(sum(layout.ribbons.map((r) => r.link.totalBps)), expectedTotal);
  assert.equal(sum(layout.ribbons.map((r) => r.link.rxBps)), expectedRx);
  assert.equal(sum(layout.ribbons.map((r) => r.link.txBps)), expectedTx);

  // Height stays strictly constant and nodes keep uniform height per column
  assert.equal(layout.svgHeight, FLOW_DIAGRAM_HEIGHT);
  assert.ok(layout.clientNodes.every((n) => n.height === layout.clientNodes[0].height));
  assert.ok(layout.serviceNodes.every((n) => n.height === layout.serviceNodes[0].height));
  // Ensure every node fits inside SVG bounds
  for (const n of [...layout.clientNodes, ...layout.serviceNodes]) {
    assert.ok(n.y >= 0 && n.y + n.height <= FLOW_DIAGRAM_HEIGHT);
  }
});

test('computeFlowDiagramLayout keeps explicit node IDs when a service name mimics the other label', () => {
  const links = [
    makeLink('192.168.1.10', 'MacBook', '+1 other service', 6_000_000),
    makeLink('192.168.1.11', 'TV', 'Netflix', 5_000_000),
    makeLink('192.168.1.12', 'PS5', 'Steam', 4_000_000),
    makeLink('192.168.1.10', 'MacBook', 'YouTube', 3_000_000),
    makeLink('192.168.1.11', 'TV', 'Twitch', 2_000_000),
    makeLink('192.168.1.12', 'PS5', 'Spotify', 1_000_000),
  ];

  const layout = computeFlowDiagramLayout(links, {
    ribbonColors: ['#16a34a', '#2563eb', '#ea580c'],
    rxColor: '#16a34a',
  });

  const mimicRibbon = layout.ribbons.find((r) => r.key === 'internet:192.168.1.10=>+1 other service');
  const otherRibbon = layout.ribbons.find((r) => r.key === `internet:192.168.1.12=>${OTHER_SERVICES_NODE_ID}`);
  assert.ok(mimicRibbon, 'visible service named "+1 other service" must link to its own node');
  assert.equal(mimicRibbon.involvesOther, false);
  assert.ok(otherRibbon, 'overflow service must link to OTHER_SERVICES_NODE_ID');
  assert.equal(otherRibbon.involvesOther, true);
});



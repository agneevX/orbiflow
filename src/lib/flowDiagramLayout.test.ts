import test from 'node:test';
import assert from 'node:assert/strict';
import type { ClientDestinationLink } from '../types/telemetry';
import {
  FLOW_PAUSE_GRACE_MS,
  computeCenteredAnchorYs,
  computeFlowDiagramLayout,
  createFlowStabilizerState,
  stabilizeFlowLinks,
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

test('stabilizeFlowLinks never swallows catch-up links arriving with the same sampleTimestamp', () => {
  const ts = 1_700_000_000_000;
  // Mount on Overview while client:subscribe catch-up has not arrived yet (links = [])
  const mount = stabilizeFlowLinks(createFlowStabilizerState(), [], ts);
  assert.equal(mount.links.length, 0);

  // 15ms later, traffic:delta delivers clientLinks with the EXACT same sampleTimestamp
  const catchup = stabilizeFlowLinks(
    mount.nextState,
    [makeLink('192.168.1.10', 'MacBook Pro', 'YouTube', 3_000_000)],
    ts
  );
  assert.equal(catchup.links.length, 1);
  assert.equal(catchup.links[0].totalBps, 3_000_000);
  assert.equal(catchup.links[0]._isHeld, false);
});

test('stabilizeFlowLinks preserves exact live throughput, holds across brief chunk pause, and clears when idle', () => {
  const t0 = 1_700_000_000_000;
  const s1 = stabilizeFlowLinks(
    createFlowStabilizerState(),
    [makeLink('192.168.1.10', 'MacBook Pro', 'YouTube', 5_000_000)],
    t0
  );
  assert.equal(s1.links.length, 1);
  assert.equal(s1.links[0].totalBps, 5_000_000);
  assert.equal(s1.links[0]._isHeld, false);

  // Next tick (+3s): video player pauses between chunks -> links empty temporarily
  const s2 = stabilizeFlowLinks(s1.nextState, [], t0 + 3_000);
  assert.equal(s2.links.length, 1, 'should hold link across a single 3s burst pause');
  assert.equal(s2.links[0]._isHeld, true);
  assert.ok(s2.links[0].totalBps < 5_000_000);

  // Next tick (+6s): live chunk resumes -> immediately displays exact live throughput
  const s3 = stabilizeFlowLinks(
    s2.nextState,
    [makeLink('192.168.1.10', 'MacBook Pro', 'YouTube', 8_200_000)],
    t0 + 6_000
  );
  assert.equal(s3.links.length, 1);
  assert.equal(s3.links[0].totalBps, 8_200_000);
  assert.equal(s3.links[0]._isHeld, false);

  // Truly idle past FLOW_PAUSE_GRACE_MS -> cleanly clears to empty
  const s4 = stabilizeFlowLinks(s3.nextState, [], t0 + 6_000 + FLOW_PAUSE_GRACE_MS + 1_000);
  assert.equal(s4.links.length, 0);
});

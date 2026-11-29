import type {
  ClientDestinationLink,
  FlowSampleSnapshot,
  TrafficPoint,
} from '../types/telemetry';
import { MIN_TANGIBLE_BPS, formatBytes, isPrivateIp } from './formatters';

export interface PositionedFlowNode {
  id: string;
  label: string;
  subLabel: string;
  bps: number;
  bytes: number;
  x: number;
  y: number;
  height: number;
  color: string;
}

export interface FlowRibbonGeometry {
  key: string;
  link: ClientDestinationLink;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  path: string;
  thickness: number;
  color: string;
}

export interface FlowDiagramLayout {
  svgWidth: number;
  svgHeight: number;
  clientNodes: PositionedFlowNode[];
  serviceNodes: PositionedFlowNode[];
  ribbons: FlowRibbonGeometry[];
}

export type GraphFlowSelection =
  | { mode: 'live' }
  | { mode: 'point'; timestamp: number; rxBps?: number; txBps?: number }
  | { mode: 'range'; start: number; end: number };

export interface ResolvedGraphFlows {
  mode: 'live' | 'point' | 'range';
  links: ClientDestinationLink[];
  sampleTimestamp: number;
  sampleCount: number;
  sampleRxBps: number;
  sampleTxBps: number;
  hasSampleCoverage: boolean;
}

export const MAX_FLOW_DEVICES = 3;
export const MAX_FLOW_DESTINATIONS = 5;
export const MIN_LIVE_FLOW_BPS = MIN_TANGIBLE_BPS;
export const FLOW_NODE_WIDTH = 180;
export const POINT_MATCH_TOLERANCE_MS = 6_000;

export function isInternetFlowLink(link: ClientDestinationLink): boolean {
  if (link.scope === 'lan') return false;
  if (link.scope === 'internet') return true;
  if (link.category === 'Local Network') return false;
  if (link.dstIp && isPrivateIp(link.dstIp)) return false;
  return true;
}

function filterLiveInternetLinks(links: ClientDestinationLink[]): ClientDestinationLink[] {
  return links
    .filter((l) => isInternetFlowLink(l) && l.totalBps >= MIN_LIVE_FLOW_BPS)
    .sort((a, b) => b.totalBps - a.totalBps || b.totalBytes - a.totalBytes);
}

/**
 * Pure, deterministic resolver that binds the Flows diagram strictly 1:1 to the
 * Internet traffic graph above:
 * - `'live'`: returns the exact internet flow links recorded for the newest graph sample
 *   (zero ghost-holding, zero fabricated decayed speeds, zero 1-tick lag).
 * - `'point'`: returns the exact flow sample recorded at (or nearest within tolerance of)
 *   a hovered graph data point.
 * - `'range'`: aggregates average throughput across every flow sample inside a zoomed/brushed
 *   graph time range `[start, end]`.
 */
export function selectFlowsForGraphView(params: {
  selection: GraphFlowSelection;
  flowHistory?: FlowSampleSnapshot[];
  latestClientLinks: ClientDestinationLink[];
  latestClientLinksTimestamp?: number;
  latestGraphPoint?: TrafficPoint | null;
  fallbackRxBps?: number;
  fallbackTxBps?: number;
}): ResolvedGraphFlows {
  const {
    selection,
    flowHistory = [],
    latestClientLinks,
    latestClientLinksTimestamp = 0,
    latestGraphPoint = null,
    fallbackRxBps = 0,
    fallbackTxBps = 0,
  } = params;

  if (selection.mode === 'point') {
    let bestSample: FlowSampleSnapshot | null = null;
    let bestDist = Infinity;
    for (const sample of flowHistory) {
      const dist = Math.abs(sample.timestamp - selection.timestamp);
      if (dist <= POINT_MATCH_TOLERANCE_MS && dist < bestDist) {
        bestDist = dist;
        bestSample = sample;
      }
    }

    // Also allow matching the latest live sample if flowHistory hasn't included it yet
    if (
      !bestSample &&
      latestClientLinksTimestamp > 0 &&
      Math.abs(latestClientLinksTimestamp - selection.timestamp) <= POINT_MATCH_TOLERANCE_MS
    ) {
      return {
        mode: 'point',
        links: filterLiveInternetLinks(latestClientLinks),
        sampleTimestamp: latestClientLinksTimestamp,
        sampleCount: 1,
        sampleRxBps: selection.rxBps ?? latestGraphPoint?.rxBps ?? fallbackRxBps,
        sampleTxBps: selection.txBps ?? latestGraphPoint?.txBps ?? fallbackTxBps,
        hasSampleCoverage: true,
      };
    }

    if (!bestSample) {
      return {
        mode: 'point',
        links: [],
        sampleTimestamp: selection.timestamp,
        sampleCount: 0,
        sampleRxBps: selection.rxBps ?? 0,
        sampleTxBps: selection.txBps ?? 0,
        hasSampleCoverage: false,
      };
    }

    return {
      mode: 'point',
      links: filterLiveInternetLinks(bestSample.links),
      sampleTimestamp: bestSample.timestamp,
      sampleCount: 1,
      sampleRxBps: selection.rxBps ?? bestSample.rxBps,
      sampleTxBps: selection.txBps ?? bestSample.txBps,
      hasSampleCoverage: true,
    };
  }

  if (selection.mode === 'range') {
    const start = Math.min(selection.start, selection.end);
    const end = Math.max(selection.start, selection.end);
    const matched = flowHistory.filter(
      (s) => s.timestamp >= start - 2_000 && s.timestamp <= end + 2_000
    );

    if (matched.length === 0) {
      return {
        mode: 'range',
        links: [],
        sampleTimestamp: end,
        sampleCount: 0,
        sampleRxBps: 0,
        sampleTxBps: 0,
        hasSampleCoverage: false,
      };
    }

    const aggMap = new Map<
      string,
      {
        clientIp: string;
        clientName: string;
        service: string;
        category: ClientDestinationLink['category'];
        dstIp?: string;
        sumRxBps: number;
        sumTxBps: number;
        sumTotalBps: number;
        maxBytes: number;
        maxFlowCount: number;
      }
    >();

    let sumSampleRx = 0;
    let sumSampleTx = 0;

    for (const sample of matched) {
      sumSampleRx += sample.rxBps;
      sumSampleTx += sample.txBps;
      for (const l of sample.links) {
        if (!isInternetFlowLink(l) || l.totalBps < MIN_LIVE_FLOW_BPS) continue;
        const key = `${l.clientIp}=>${l.service}`;
        const cur = aggMap.get(key) || {
          clientIp: l.clientIp,
          clientName: l.clientName,
          service: l.service,
          category: l.category,
          dstIp: l.dstIp,
          sumRxBps: 0,
          sumTxBps: 0,
          sumTotalBps: 0,
          maxBytes: 0,
          maxFlowCount: 0,
        };
        cur.clientName = l.clientName || cur.clientName;
        cur.sumRxBps += l.rxBps;
        cur.sumTxBps += l.txBps;
        cur.sumTotalBps += l.totalBps;
        cur.maxBytes = Math.max(cur.maxBytes, l.totalBytes);
        cur.maxFlowCount = Math.max(cur.maxFlowCount, l.flowCount);
        aggMap.set(key, cur);
      }
    }

    const sampleCount = matched.length;
    const aggregatedLinks: ClientDestinationLink[] = Array.from(aggMap.values())
      .map((entry) => ({
        clientIp: entry.clientIp,
        clientName: entry.clientName,
        service: entry.service,
        category: entry.category,
        scope: 'internet' as const,
        dstIp: entry.dstIp,
        rxBps: Math.round(entry.sumRxBps / sampleCount),
        txBps: Math.round(entry.sumTxBps / sampleCount),
        totalBps: Math.round(entry.sumTotalBps / sampleCount),
        totalBytes: entry.maxBytes,
        flowCount: entry.maxFlowCount,
      }))
      .filter((l) => l.totalBps > 0)
      .sort((a, b) => b.totalBps - a.totalBps || b.totalBytes - a.totalBytes);

    return {
      mode: 'range',
      links: aggregatedLinks,
      sampleTimestamp: matched[matched.length - 1].timestamp,
      sampleCount,
      sampleRxBps: Math.round(sumSampleRx / sampleCount),
      sampleTxBps: Math.round(sumSampleTx / sampleCount),
      hasSampleCoverage: true,
    };
  }

  // Live mode: bind strictly to the latest graph sample (never hold stale ghost links)
  const targetTs = latestGraphPoint?.timestamp || latestClientLinksTimestamp || 0;
  let chosenLinks: ClientDestinationLink[] = [];
  let chosenTs = targetTs;
  let chosenRx = latestGraphPoint?.rxBps ?? fallbackRxBps;
  let chosenTx = latestGraphPoint?.txBps ?? fallbackTxBps;

  if (latestGraphPoint && latestClientLinksTimestamp === latestGraphPoint.timestamp) {
    chosenLinks = latestClientLinks;
    chosenTs = latestGraphPoint.timestamp;
  } else if (latestGraphPoint && flowHistory.length > 0) {
    let matched: FlowSampleSnapshot | null = null;
    let bestDist = Infinity;
    for (let i = flowHistory.length - 1; i >= 0; i--) {
      const sample = flowHistory[i];
      const dist = Math.abs(sample.timestamp - latestGraphPoint.timestamp);
      if (dist <= POINT_MATCH_TOLERANCE_MS && dist < bestDist) {
        bestDist = dist;
        matched = sample;
        if (dist === 0) break;
      }
    }
    if (matched) {
      chosenLinks = matched.links;
      chosenTs = matched.timestamp;
    } else if (
      latestClientLinksTimestamp === 0 ||
      Math.abs(latestClientLinksTimestamp - latestGraphPoint.timestamp) <= 10_000
    ) {
      chosenLinks = latestClientLinks;
      chosenTs = latestClientLinksTimestamp || latestGraphPoint.timestamp;
    }
  } else {
    chosenLinks = latestClientLinks;
    chosenTs = latestClientLinksTimestamp || targetTs;
  }

  return {
    mode: 'live',
    links: filterLiveInternetLinks(chosenLinks),
    sampleTimestamp: chosenTs,
    sampleCount: chosenTs > 0 ? 1 : 0,
    sampleRxBps: chosenRx,
    sampleTxBps: chosenTx,
    hasSampleCoverage: true,
  };
}

/**
 * Deterministic color index from client IP so a device's ribbon color stays stable
 * even when devices enter, leave, or change rank.
 */
export function pickStableRibbonColor(clientIp: string, palette: string[]): string {
  if (!palette.length) return '#38bdf8';
  let hash = 2166136261;
  for (let i = 0; i < clientIp.length; i++) {
    hash ^= clientIp.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return palette[Math.abs(hash) % palette.length];
}

/**
 * Computes symmetrically center-anchored attachment Y coordinates on a node's edge.
 * - Single ribbon: exact vertical center `node.y + node.height / 2`.
 * - Multiple ribbons: tightly fanned and centered around `node.y + node.height / 2`
 *   so the bundle always emerges from / touches the middle of the node (never the top).
 */
export function computeCenteredAnchorYs(
  nodeY: number,
  nodeHeight: number,
  thicknesses: number[]
): number[] {
  const count = thicknesses.length;
  if (count === 0) return [];
  const centerY = nodeY + nodeHeight / 2;
  if (count === 1) return [centerY];

  // Tightly pack ribbons symmetrically around centerY while respecting node padding
  const gap = 2;
  const maxAllowedSpan = Math.max(0, nodeHeight - 16);
  const rawSteps = thicknesses.map((t) => Math.max(3, Math.min(8, t * 0.65)));
  const rawTotal = rawSteps.reduce((acc, s) => acc + s, 0) + gap * (count - 1);
  const scale = rawTotal > maxAllowedSpan && rawTotal > 0 ? maxAllowedSpan / rawTotal : 1;

  const scaledSteps = rawSteps.map((s) => s * scale);
  const scaledGap = gap * scale;
  const effectiveSpan = scaledSteps.reduce((acc, s) => acc + s, 0) + scaledGap * (count - 1);

  let cursor = centerY - effectiveSpan / 2;
  return scaledSteps.map((step) => {
    const y = cursor + step / 2;
    cursor += step + scaledGap;
    return Number(y.toFixed(2));
  });
}

export function computeFlowDiagramLayout(
  scopedLinks: ClientDestinationLink[],
  options: {
    ribbonColors: string[];
    rxColor: string;
    svgWidth?: number;
    svgHeight?: number;
  }
): FlowDiagramLayout {
  const svgWidth = options.svgWidth ?? 860;
  const svgHeight = options.svgHeight ?? 256;
  const padY = 10;
  const gap = 8;
  const usableH = svgHeight - padY * 2;

  const internetLinks = scopedLinks.filter(
    (l) => isInternetFlowLink(l) && l.totalBps > 0
  );

  const clientTotals = new Map<string, { name: string; bps: number; bytes: number }>();
  for (const l of internetLinks) {
    const c = clientTotals.get(l.clientIp) || { name: l.clientName, bps: 0, bytes: 0 };
    c.name = l.clientName;
    c.bps += l.totalBps;
    c.bytes += l.totalBytes;
    clientTotals.set(l.clientIp, c);
  }

  const topClients = Array.from(clientTotals.entries())
    .sort(
      (a, b) =>
        b[1].bps - a[1].bps ||
        b[1].bytes - a[1].bytes ||
        a[0].localeCompare(b[0])
    )
    .slice(0, MAX_FLOW_DEVICES);

  const clientSet = new Set(topClients.map(([ip]) => ip));
  const linksForTopClients = internetLinks.filter((l) => clientSet.has(l.clientIp));

  const serviceTotals = new Map<string, { bps: number; bytes: number }>();
  for (const l of linksForTopClients) {
    const s = serviceTotals.get(l.service) || { bps: 0, bytes: 0 };
    s.bps += l.totalBps;
    s.bytes += l.totalBytes;
    serviceTotals.set(l.service, s);
  }

  const guaranteedServices = new Set<string>();
  for (const [clientIp] of topClients) {
    const bestForClient = linksForTopClients
      .filter((l) => l.clientIp === clientIp)
      .sort(
        (a, b) =>
          b.totalBps - a.totalBps ||
          b.totalBytes - a.totalBytes ||
          a.service.localeCompare(b.service)
      )[0];
    if (bestForClient) {
      guaranteedServices.add(bestForClient.service);
    }
  }

  const sortedServices = Array.from(serviceTotals.entries()).sort(
    (a, b) =>
      b[1].bps - a[1].bps ||
      b[1].bytes - a[1].bytes ||
      a[0].localeCompare(b[0])
  );

  const chosenServices: Array<[string, { bps: number; bytes: number }]> = [];
  const chosenServiceKeys = new Set<string>();

  for (const entry of sortedServices) {
    if (guaranteedServices.has(entry[0]) && !chosenServiceKeys.has(entry[0])) {
      chosenServices.push(entry);
      chosenServiceKeys.add(entry[0]);
    }
  }
  for (const entry of sortedServices) {
    if (chosenServices.length >= MAX_FLOW_DESTINATIONS) break;
    if (!chosenServiceKeys.has(entry[0])) {
      chosenServices.push(entry);
      chosenServiceKeys.add(entry[0]);
    }
  }

  const topServices = chosenServices
    .sort(
      (a, b) =>
        b[1].bps - a[1].bps ||
        b[1].bytes - a[1].bytes ||
        a[0].localeCompare(b[0])
    )
    .slice(0, MAX_FLOW_DESTINATIONS);

  const serviceSet = new Set(topServices.map(([srv]) => srv));

  const distributeNodes = <T,>(
    items: Array<[string, T]>,
    getWeight: (v: T) => number,
    getLabel: (k: string, v: T) => { label: string; sub: string; bps: number; bytes: number },
    x: number,
    usePalette: boolean
  ): PositionedFlowNode[] => {
    if (items.length === 0) return [];
    const count = items.length;
    const totalGap = gap * Math.max(0, count - 1);
    const avail = Math.max(44, usableH - totalGap);
    const weights = items.map(([, v]) => Math.max(1, getWeight(v)));
    const sumW = weights.reduce((a, b) => a + b, 0);

    const minH = Math.min(36, Math.floor(avail / count));
    const maxH = Math.min(68, Math.floor(avail - minH * (count - 1)));
    const rawHeights = weights.map((w) => {
      const proportional = (w / sumW) * avail;
      return Math.max(minH, Math.min(maxH, proportional));
    });
    const sumRaw = rawHeights.reduce((a, b) => a + b, 0);
    const scale = sumRaw > avail ? avail / sumRaw : 1;
    const heights = rawHeights.map((h) => Math.max(26, Math.floor(h * scale)));

    let cursorY = padY;
    return items.map(([key, v], idx) => {
      const h = heights[idx];
      const info = getLabel(key, v);
      const node: PositionedFlowNode = {
        id: key,
        label: info.label,
        subLabel: info.sub,
        bps: info.bps,
        bytes: info.bytes,
        x,
        y: cursorY,
        height: h,
        color: usePalette ? pickStableRibbonColor(key, options.ribbonColors) : options.rxColor,
      };
      cursorY += h + gap;
      return node;
    });
  };

  const clientNodes = distributeNodes(
    topClients,
    (v) => Math.max(1, v.bps),
    (ip, v) => ({ label: v.name, sub: ip, bps: v.bps, bytes: v.bytes }),
    1,
    true
  );

  const serviceNodes = distributeNodes(
    topServices,
    (v) => Math.max(1, v.bps),
    (srv, v) => ({ label: srv, sub: formatBytes(v.bytes), bps: v.bps, bytes: v.bytes }),
    svgWidth - (FLOW_NODE_WIDTH + 1),
    false
  );

  const centerColumn = (nodes: PositionedFlowNode[]) => {
    if (nodes.length === 0) return;
    const last = nodes[nodes.length - 1];
    const totalSpan = last.y + last.height - nodes[0].y;
    const targetStart = Math.max(padY, (svgHeight - totalSpan) / 2);
    const offset = targetStart - nodes[0].y;
    for (const n of nodes) n.y += offset;
  };
  centerColumn(clientNodes);
  centerColumn(serviceNodes);

  const clientNodeMap = new Map(clientNodes.map((n) => [n.id, n]));
  const serviceNodeMap = new Map(serviceNodes.map((n) => [n.id, n]));

  const filteredLinks = linksForTopClients
    .filter((l) => clientSet.has(l.clientIp) && serviceSet.has(l.service))
    .sort((a, b) => a.clientIp.localeCompare(b.clientIp) || a.service.localeCompare(b.service));

  const maxLinkWeight = Math.max(1, ...filteredLinks.map((l) => l.totalBps));

  interface RibbonCandidate {
    key: string;
    link: ClientDestinationLink;
    src: PositionedFlowNode;
    dst: PositionedFlowNode;
    thickness: number;
  }

  const candidates: RibbonCandidate[] = filteredLinks.map((l) => {
    const src = clientNodeMap.get(l.clientIp)!;
    const dst = serviceNodeMap.get(l.service)!;
    const weight = Math.max(1, l.totalBps);
    const thickness = Math.max(2.5, Math.min(13, (weight / maxLinkWeight) * 12));
    return {
      key: `internet:${l.clientIp}=>${l.service}`,
      link: l,
      src,
      dst,
      thickness,
    };
  });

  // Group outgoing ribbons per source node, sorted by destination center Y to minimize crossings
  const y1ByKey = new Map<string, number>();
  const bySource = new Map<string, RibbonCandidate[]>();
  for (const c of candidates) {
    const list = bySource.get(c.src.id) || [];
    list.push(c);
    bySource.set(c.src.id, list);
  }
  for (const list of bySource.values()) {
    list.sort(
      (a, b) =>
        a.dst.y + a.dst.height / 2 - (b.dst.y + b.dst.height / 2) ||
        a.key.localeCompare(b.key)
    );
    const src = list[0].src;
    const ys = computeCenteredAnchorYs(
      src.y,
      src.height,
      list.map((c) => c.thickness)
    );
    list.forEach((c, idx) => y1ByKey.set(c.key, ys[idx]));
  }

  // Group incoming ribbons per destination node, sorted by source center Y to minimize crossings
  const y2ByKey = new Map<string, number>();
  const byDest = new Map<string, RibbonCandidate[]>();
  for (const c of candidates) {
    const list = byDest.get(c.dst.id) || [];
    list.push(c);
    byDest.set(c.dst.id, list);
  }
  for (const list of byDest.values()) {
    list.sort(
      (a, b) =>
        a.src.y + a.src.height / 2 - (b.src.y + b.src.height / 2) ||
        a.key.localeCompare(b.key)
    );
    const dst = list[0].dst;
    const ys = computeCenteredAnchorYs(
      dst.y,
      dst.height,
      list.map((c) => c.thickness)
    );
    list.forEach((c, idx) => y2ByKey.set(c.key, ys[idx]));
  }

  const ribbons: FlowRibbonGeometry[] = candidates.map((c) => {
    const x1 = c.src.x + FLOW_NODE_WIDTH;
    const x2 = c.dst.x;
    const y1 = y1ByKey.get(c.key) ?? c.src.y + c.src.height / 2;
    const y2 = y2ByKey.get(c.key) ?? c.dst.y + c.dst.height / 2;
    const mx = (x1 + x2) / 2;

    return {
      key: c.key,
      link: c.link,
      x1,
      y1,
      x2,
      y2,
      path: `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`,
      thickness: c.thickness,
      color: c.src.color,
    };
  });

  return { svgWidth, svgHeight, clientNodes, serviceNodes, ribbons };
}

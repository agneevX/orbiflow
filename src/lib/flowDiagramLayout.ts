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
  rxBps: number;
  txBps: number;
  bytes: number;
  flowCount: number;
  x: number;
  y: number;
  height: number;
  color: string;
  isOther?: boolean;
  otherCount?: number;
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
  involvesOther?: boolean;
}

export interface FlowDiagramLayout {
  svgWidth: number;
  svgHeight: number;
  clientNodes: PositionedFlowNode[];
  serviceNodes: PositionedFlowNode[];
  ribbons: FlowRibbonGeometry[];
  totalBps: number;
  totalRxBps: number;
  totalTxBps: number;
  totalBytes: number;
  totalFlowCount: number;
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
export const FLOW_NODE_WIDTH = 192;
export const FLOW_DIAGRAM_WIDTH = 860;
export const FLOW_DIAGRAM_HEIGHT = 264;
export const OTHER_CLIENTS_NODE_ID = '__other_clients__';
export const OTHER_SERVICES_NODE_ID = '__other_services__';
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
  const svgWidth = options.svgWidth ?? FLOW_DIAGRAM_WIDTH;
  const svgHeight = options.svgHeight ?? FLOW_DIAGRAM_HEIGHT;
  const padY = 8;
  const gap = 6;
  const usableH = svgHeight - padY * 2;
  const otherColor = '#71717a';

  const internetLinks = scopedLinks.filter(
    (l) => isInternetFlowLink(l) && l.totalBps > 0
  );

  let totalBps = 0;
  let totalRxBps = 0;
  let totalTxBps = 0;
  let totalBytes = 0;
  let totalFlowCount = 0;

  interface NodeAgg {
    name: string;
    bps: number;
    rxBps: number;
    txBps: number;
    bytes: number;
    flowCount: number;
    isOther?: boolean;
    otherCount?: number;
  }

  const clientTotals = new Map<string, NodeAgg>();
  for (const l of internetLinks) {
    totalBps += l.totalBps;
    totalRxBps += l.rxBps;
    totalTxBps += l.txBps;
    totalBytes += l.totalBytes;
    totalFlowCount += l.flowCount;

    const c = clientTotals.get(l.clientIp) || {
      name: l.clientName,
      bps: 0,
      rxBps: 0,
      txBps: 0,
      bytes: 0,
      flowCount: 0,
    };
    c.name = l.clientName || c.name;
    c.bps += l.totalBps;
    c.rxBps += l.rxBps;
    c.txBps += l.txBps;
    c.bytes += l.totalBytes;
    c.flowCount += l.flowCount;
    clientTotals.set(l.clientIp, c);
  }

  const sortedClients = Array.from(clientTotals.entries()).sort(
    (a, b) =>
      b[1].bps - a[1].bps ||
      b[1].bytes - a[1].bytes ||
      a[0].localeCompare(b[0])
  );

  const visibleClients = sortedClients.slice(0, MAX_FLOW_DEVICES);
  const overflowClients = sortedClients.slice(MAX_FLOW_DEVICES);
  const visibleClientSet = new Set(visibleClients.map(([ip]) => ip));

  const clientEntries: Array<[string, NodeAgg]> = [...visibleClients];
  if (overflowClients.length > 0) {
    const otherAgg: NodeAgg = {
      name: `+${overflowClients.length} other ${overflowClients.length === 1 ? 'device' : 'devices'}`,
      bps: 0,
      rxBps: 0,
      txBps: 0,
      bytes: 0,
      flowCount: 0,
      isOther: true,
      otherCount: overflowClients.length,
    };
    for (const [, v] of overflowClients) {
      otherAgg.bps += v.bps;
      otherAgg.rxBps += v.rxBps;
      otherAgg.txBps += v.txBps;
      otherAgg.bytes += v.bytes;
      otherAgg.flowCount += v.flowCount;
    }
    clientEntries.push([OTHER_CLIENTS_NODE_ID, otherAgg]);
  }

  // Group ALL internet services across both top and overflow clients so totals match 100%
  const serviceTotals = new Map<string, NodeAgg>();
  for (const l of internetLinks) {
    const s = serviceTotals.get(l.service) || {
      name: l.service,
      bps: 0,
      rxBps: 0,
      txBps: 0,
      bytes: 0,
      flowCount: 0,
    };
    s.bps += l.totalBps;
    s.rxBps += l.rxBps;
    s.txBps += l.txBps;
    s.bytes += l.totalBytes;
    s.flowCount += l.flowCount;
    serviceTotals.set(l.service, s);
  }

  // Guarantee the top service of each visible top client stays visible
  const guaranteedServices = new Set<string>();
  for (const [clientIp] of visibleClients) {
    const bestForClient = internetLinks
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

  const chosenServices: Array<[string, NodeAgg]> = [];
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

  const visibleServices = chosenServices
    .sort(
      (a, b) =>
        b[1].bps - a[1].bps ||
        b[1].bytes - a[1].bytes ||
        a[0].localeCompare(b[0])
    )
    .slice(0, MAX_FLOW_DESTINATIONS);

  const visibleServiceSet = new Set(visibleServices.map(([srv]) => srv));
  const overflowServices = sortedServices.filter(([srv]) => !visibleServiceSet.has(srv));

  const serviceEntries: Array<[string, NodeAgg]> = [...visibleServices];
  if (overflowServices.length > 0) {
    const otherSrvAgg: NodeAgg = {
      name: `+${overflowServices.length} other ${overflowServices.length === 1 ? 'service' : 'services'}`,
      bps: 0,
      rxBps: 0,
      txBps: 0,
      bytes: 0,
      flowCount: 0,
      isOther: true,
      otherCount: overflowServices.length,
    };
    for (const [, v] of overflowServices) {
      otherSrvAgg.bps += v.bps;
      otherSrvAgg.rxBps += v.rxBps;
      otherSrvAgg.txBps += v.txBps;
      otherSrvAgg.bytes += v.bytes;
      otherSrvAgg.flowCount += v.flowCount;
    }
    serviceEntries.push([OTHER_SERVICES_NODE_ID, otherSrvAgg]);
  }

  const distributeNodes = (
    items: Array<[string, NodeAgg]>,
    getSubLabel: (v: NodeAgg) => string,
    x: number,
    usePalette: boolean,
    preferredHeight: number
  ): PositionedFlowNode[] => {
    if (items.length === 0) return [];
    const count = items.length;
    const totalGap = gap * Math.max(0, count - 1);
    const avail = Math.max(44, usableH - totalGap);
    // Uniform heights per column independent of instantaneous bps so 3s ticks never bounce.
    const nodeH = Math.max(36, Math.min(preferredHeight, Math.floor(avail / count)));

    let cursorY = padY;
    return items.map(([key, v]) => {
      const node: PositionedFlowNode = {
        id: key,
        label: v.name,
        subLabel: getSubLabel(v),
        bps: v.bps,
        rxBps: v.rxBps,
        txBps: v.txBps,
        bytes: v.bytes,
        flowCount: v.flowCount,
        x,
        y: cursorY,
        height: nodeH,
        color: v.isOther
          ? otherColor
          : usePalette
            ? pickStableRibbonColor(key, options.ribbonColors)
            : options.rxColor,
        isOther: v.isOther,
        otherCount: v.otherCount,
      };
      cursorY += nodeH + gap;
      return node;
    });
  };

  const clientNodes = distributeNodes(
    clientEntries,
    (v) => (v.isOther ? `${v.flowCount} conn` : v.name),
    1,
    true,
    50
  );

  const serviceNodes = distributeNodes(
    serviceEntries,
    (v) => formatBytes(v.bytes),
    svgWidth - (FLOW_NODE_WIDTH + 1),
    false,
    40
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

  // Roll links through visible or +N other nodes so every bps is accounted for accurately
  interface MergedLinkEntry {
    srcId: string;
    dstId: string;
    link: ClientDestinationLink;
  }
  const mergedLinkMap = new Map<string, MergedLinkEntry>();
  for (const l of internetLinks) {
    const srcId = visibleClientSet.has(l.clientIp) ? l.clientIp : OTHER_CLIENTS_NODE_ID;
    const dstId = visibleServiceSet.has(l.service) ? l.service : OTHER_SERVICES_NODE_ID;
    if (!clientNodeMap.has(srcId) || !serviceNodeMap.has(dstId)) continue;

    const srcNode = clientNodeMap.get(srcId)!;
    const dstNode = serviceNodeMap.get(dstId)!;
    const key = `internet:${srcId}=>${dstId}`;
    const cur = mergedLinkMap.get(key);
    if (cur) {
      cur.link.rxBps += l.rxBps;
      cur.link.txBps += l.txBps;
      cur.link.totalBps += l.totalBps;
      cur.link.totalBytes += l.totalBytes;
      cur.link.flowCount += l.flowCount;
    } else {
      mergedLinkMap.set(key, {
        srcId,
        dstId,
        link: {
          clientIp: srcId,
          clientName: srcNode.label,
          service: dstId === OTHER_SERVICES_NODE_ID ? dstNode.label : l.service,
          category: dstId === OTHER_SERVICES_NODE_ID ? 'Other' : l.category,
          scope: 'internet',
          dstIp: dstId === OTHER_SERVICES_NODE_ID ? undefined : l.dstIp,
          rxBps: l.rxBps,
          txBps: l.txBps,
          totalBps: l.totalBps,
          totalBytes: l.totalBytes,
          flowCount: l.flowCount,
        },
      });
    }
  }

  const filteredEntries = Array.from(mergedLinkMap.values()).sort(
    (a, b) => a.srcId.localeCompare(b.srcId) || a.dstId.localeCompare(b.dstId)
  );

  const maxLinkWeight = Math.max(1, ...filteredEntries.map((e) => e.link.totalBps));

  interface RibbonCandidate {
    key: string;
    link: ClientDestinationLink;
    src: PositionedFlowNode;
    dst: PositionedFlowNode;
    thickness: number;
    involvesOther: boolean;
  }

  const candidates: RibbonCandidate[] = filteredEntries.map(({ srcId, dstId, link: l }) => {
    const src = clientNodeMap.get(srcId)!;
    const dst = serviceNodeMap.get(dstId)!;
    const weight = Math.max(1, l.totalBps);
    const thickness = Math.max(2.5, Math.min(13, (weight / maxLinkWeight) * 12));
    return {
      key: `internet:${src.id}=>${dst.id}`,
      link: l,
      src,
      dst,
      thickness,
      involvesOther: Boolean(src.isOther || dst.isOther),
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
      involvesOther: c.involvesOther,
    };
  });

  return {
    svgWidth,
    svgHeight,
    clientNodes,
    serviceNodes,
    ribbons,
    totalBps,
    totalRxBps,
    totalTxBps,
    totalBytes,
    totalFlowCount,
  };
}

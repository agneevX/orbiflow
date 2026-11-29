import type { ClientDestinationLink } from '../types/telemetry';
import { formatBytes, isPrivateIp } from './formatters';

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
  isHeld: boolean;
}

export interface FlowDiagramLayout {
  svgWidth: number;
  svgHeight: number;
  clientNodes: PositionedFlowNode[];
  serviceNodes: PositionedFlowNode[];
  ribbons: FlowRibbonGeometry[];
}

export interface FlowStabilizerEntry {
  link: ClientDestinationLink;
  lastLiveTs: number;
  lastLiveBps: number;
}

export interface FlowStabilizerState {
  lastSampleTs: number;
  entries: Map<string, FlowStabilizerEntry>;
}

export const MAX_FLOW_DEVICES = 3;
export const MAX_FLOW_DESTINATIONS = 5;
export const MIN_LIVE_FLOW_BPS = 512;
export const FLOW_PAUSE_GRACE_MS = 6_500;
export const FLOW_NODE_WIDTH = 180;

export function isInternetFlowLink(link: ClientDestinationLink): boolean {
  if (link.scope === 'lan') return false;
  if (link.scope === 'internet') return true;
  if (link.category === 'Local Network') return false;
  if (link.dstIp && isPrivateIp(link.dstIp)) return false;
  return true;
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

export function createFlowStabilizerState(): FlowStabilizerState {
  return {
    lastSampleTs: 0,
    entries: new Map(),
  };
}

/**
 * Stabilizes live internet flow links across 3-second telemetry ticks without hiding
 * live throughput changes or dropping tab-switch catch-up deltas:
 * - Active links (>= 512 B/s) ALWAYS use their exact instantaneous live throughput so
 *   numbers stay 1:1 with the graph above (zero EMA lag).
 * - Incoming non-empty links are NEVER discarded even when `sampleTimestamp` equals the
 *   previous render's timestamp (fixes tab-switch `client:subscribe` catch-up updates).
 * - Links that pause briefly during chunked transfers (e.g. DASH/HLS video buffering)
 *   are held for up to `FLOW_PAUSE_GRACE_MS` (~2 ticks / 6.5s) at a gently decayed visual
 *   weight, then pruned cleanly once genuinely idle.
 */
export function stabilizeFlowLinks(
  prevState: FlowStabilizerState,
  links: ClientDestinationLink[],
  sampleTimestamp: number
): {
  nextState: FlowStabilizerState;
  links: Array<ClientDestinationLink & { _isHeld?: boolean }>;
} {
  const effectiveTs =
    typeof sampleTimestamp === 'number' && Number.isFinite(sampleTimestamp) && sampleTimestamp > 0
      ? sampleTimestamp
      : prevState.lastSampleTs;

  // If the stream jumped backward or was idle for >20s, start fresh
  const resetHistory =
    prevState.lastSampleTs > 0 &&
    effectiveTs > 0 &&
    (effectiveTs < prevState.lastSampleTs - 5_000 ||
      effectiveTs - prevState.lastSampleTs > 20_000);

  const nextEntries = new Map<string, FlowStabilizerEntry>();
  if (!resetHistory) {
    for (const [k, v] of prevState.entries.entries()) {
      nextEntries.set(k, { ...v });
    }
  }

  const liveInternetLinks = links.filter(
    (l) => isInternetFlowLink(l) && l.totalBps >= MIN_LIVE_FLOW_BPS
  );
  const liveKeys = new Set<string>();
  const latestNamesByIp = new Map<string, string>();
  for (const l of links) {
    if (l.clientIp && l.clientName) {
      latestNamesByIp.set(l.clientIp, l.clientName);
    }
  }

  for (const l of liveInternetLinks) {
    const key = `internet:${l.clientIp}=>${l.service}`;
    liveKeys.add(key);
    nextEntries.set(key, {
      link: l,
      lastLiveTs: effectiveTs,
      lastLiveBps: l.totalBps,
    });
  }

  // Keep recently active links across 1-2 quiet ticks (chunked streaming pauses) and prune stale ones
  const result: Array<ClientDestinationLink & { _isHeld?: boolean }> = [];
  for (const [key, entry] of Array.from(nextEntries.entries())) {
    const refreshedName = latestNamesByIp.get(entry.link.clientIp);
    const updatedLink =
      refreshedName && refreshedName !== entry.link.clientName
        ? { ...entry.link, clientName: refreshedName }
        : entry.link;

    if (liveKeys.has(key)) {
      nextEntries.set(key, { ...entry, link: updatedLink });
      result.push({ ...updatedLink, _isHeld: false });
      continue;
    }

    const ageMs = effectiveTs > 0 && entry.lastLiveTs > 0 ? effectiveTs - entry.lastLiveTs : 0;
    if (ageMs >= 0 && ageMs <= FLOW_PAUSE_GRACE_MS) {
      // Gently decay held visual weight so live links always outrank paused links
      const decayFactor = ageMs <= 3_500 ? 0.35 : 0.18;
      const heldBps = Math.max(MIN_LIVE_FLOW_BPS, Math.round(entry.lastLiveBps * decayFactor));
      nextEntries.set(key, { ...entry, link: updatedLink });
      result.push({
        ...updatedLink,
        totalBps: heldBps,
        _isHeld: true,
      });
    } else {
      nextEntries.delete(key);
    }
  }

  return {
    nextState: {
      lastSampleTs: Math.max(prevState.lastSampleTs, effectiveTs),
      entries: nextEntries,
    },
    links: result,
  };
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
  scopedLinks: Array<ClientDestinationLink & { _isHeld?: boolean }>,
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

  const clientTotals = new Map<string, { name: string; bps: number; bytes: number; liveBps: number }>();
  for (const l of scopedLinks) {
    const c = clientTotals.get(l.clientIp) || { name: l.clientName, bps: 0, bytes: 0, liveBps: 0 };
    c.name = l.clientName;
    c.bps += l.totalBps;
    c.bytes += l.totalBytes;
    if (!l._isHeld) c.liveBps += l.totalBps;
    clientTotals.set(l.clientIp, c);
  }

  const topClients = Array.from(clientTotals.entries())
    .sort(
      (a, b) =>
        b[1].liveBps - a[1].liveBps ||
        b[1].bps - a[1].bps ||
        b[1].bytes - a[1].bytes ||
        a[0].localeCompare(b[0])
    )
    .slice(0, MAX_FLOW_DEVICES);

  const clientSet = new Set(topClients.map(([ip]) => ip));
  const linksForTopClients = scopedLinks.filter((l) => clientSet.has(l.clientIp));

  const serviceTotals = new Map<string, { bps: number; bytes: number; liveBps: number }>();
  for (const l of linksForTopClients) {
    const s = serviceTotals.get(l.service) || { bps: 0, bytes: 0, liveBps: 0 };
    s.bps += l.totalBps;
    s.bytes += l.totalBytes;
    if (!l._isHeld) s.liveBps += l.totalBps;
    serviceTotals.set(l.service, s);
  }

  const guaranteedServices = new Set<string>();
  for (const [clientIp] of topClients) {
    const bestForClient = linksForTopClients
      .filter((l) => l.clientIp === clientIp)
      .sort(
        (a, b) =>
          (a._isHeld ? 0 : 1) - (b._isHeld ? 0 : 1) === 0
            ? b.totalBps - a.totalBps || b.totalBytes - a.totalBytes || a.service.localeCompare(b.service)
            : (b._isHeld ? 0 : 1) - (a._isHeld ? 0 : 1)
      )[0];
    if (bestForClient) {
      guaranteedServices.add(bestForClient.service);
    }
  }

  const sortedServices = Array.from(serviceTotals.entries()).sort(
    (a, b) =>
      b[1].liveBps - a[1].liveBps ||
      b[1].bps - a[1].bps ||
      b[1].bytes - a[1].bytes ||
      a[0].localeCompare(b[0])
  );

  const chosenServices: Array<[string, { bps: number; bytes: number; liveBps: number }]> = [];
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
        b[1].liveBps - a[1].liveBps ||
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
    link: ClientDestinationLink & { _isHeld?: boolean };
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
      isHeld: Boolean(c.link._isHeld),
    };
  });

  return { svgWidth, svgHeight, clientNodes, serviceNodes, ribbons };
}

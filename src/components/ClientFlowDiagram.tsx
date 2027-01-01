import { useMemo, useState } from 'react';
import { ArrowRight } from 'lucide-react';
import type { BandwidthUnit, ClientDestinationLink } from '../types/telemetry';
import type { ThemePalette } from '../lib/themes';
import { formatBandwidth, formatBytes } from '../lib/formatters';
import {
  FLOW_DIAGRAM_HEIGHT,
  FLOW_NODE_WIDTH,
  OTHER_CLIENTS_NODE_ID,
  OTHER_SERVICES_NODE_ID,
  computeFlowDiagramLayout,
  type FlowRibbonGeometry,
} from '../lib/flowDiagramLayout';

interface ClientFlowDiagramProps {
  links: ClientDestinationLink[];
  sampleTimestamp?: number;
  mode?: 'live' | 'point' | 'range';
  emptyMessage?: string;
  unit: BandwidthUnit;
  theme: ThemePalette;
  onSelectFilter: (query: string) => void;
  onOpenHosts?: () => void;
  onViewAllFlows?: () => void;
}

export function ClientFlowDiagram({
  links,
  sampleTimestamp = 0,
  mode = 'live',
  emptyMessage = 'No active internet flows in this sample.',
  unit,
  theme,
  onSelectFilter,
  onOpenHosts,
  onViewAllFlows,
}: ClientFlowDiagramProps) {
  const [hoveredClient, setHoveredClient] = useState<string | null>(null);
  const [hoveredService, setHoveredService] = useState<string | null>(null);
  const [hoveredLinkKey, setHoveredLinkKey] = useState<string | null>(null);

  const layout = useMemo(
    () =>
      computeFlowDiagramLayout(links, {
        ribbonColors: theme.ribbonColors,
        rxColor: theme.rxColor,
        svgHeight: FLOW_DIAGRAM_HEIGHT,
      }),
    [links, theme]
  );

  const activeLink = useMemo(() => {
    if (!hoveredLinkKey) return null;
    return layout.ribbons.find((r) => r.key === hoveredLinkKey) || null;
  }, [hoveredLinkKey, layout.ribbons]);

  const activeClient = useMemo(() => {
    if (!hoveredClient) return null;
    return layout.clientNodes.find((n) => n.id === hoveredClient) || null;
  }, [hoveredClient, layout.clientNodes]);

  const activeService = useMemo(() => {
    if (!hoveredService) return null;
    return layout.serviceNodes.find((n) => n.id === hoveredService) || null;
  }, [hoveredService, layout.serviceNodes]);

  const maxNodeBps = useMemo(() => {
    return Math.max(1, ...layout.clientNodes.map((n) => n.bps));
  }, [layout.clientNodes]);

  // Top individual links for compact stacked mobile layout (no horizontal scroll)
  const mobileRows = useMemo(() => {
    const sorted = [...links].sort((a, b) => b.totalBps - a.totalBps || b.totalBytes - a.totalBytes);
    const maxBps = Math.max(1, sorted[0]?.totalBps || 1);
    const visible = sorted.slice(0, 4);
    const overflow = sorted.slice(4);
    return { visible, overflowCount: overflow.length, maxBps };
  }, [links]);

  const handleRibbonClick = (r: FlowRibbonGeometry) => {
    const srcIsOther = r.link.clientIp === OTHER_CLIENTS_NODE_ID;
    const dstIsOther = r.key.endsWith(`=>${OTHER_SERVICES_NODE_ID}`);
    if (srcIsOther && dstIsOther) {
      onViewAllFlows?.();
    } else if (srcIsOther) {
      onSelectFilter(r.link.service);
    } else if (dstIsOther) {
      onSelectFilter(r.link.clientIp);
    } else {
      onSelectFilter(`${r.link.clientIp} ${r.link.service}`);
    }
  };

  const handleClientClick = (id: string, isOther?: boolean) => {
    if (isOther) {
      if (onOpenHosts) onOpenHosts();
      else onViewAllFlows?.();
    } else {
      onSelectFilter(id);
    }
  };

  const handleServiceClick = (id: string, isOther?: boolean) => {
    if (isOther) {
      onViewAllFlows?.();
    } else {
      onSelectFilter(id);
    }
  };

  const labelFill = theme.isDark ? '#f4f4f6' : '#111827';
  const trackFill = theme.isDark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(17, 24, 39, 0.06)';
  const otherFill = theme.isDark ? '#1b1b20' : '#fafbfc';
  const otherStroke = theme.isDark ? '#383842' : '#d4d7de';

  const hasFlows = layout.clientNodes.length > 0 && layout.serviceNodes.length > 0;
  const sharePct = (bps: number) =>
    layout.totalBps > 0 ? Math.max(1, Math.round((bps / layout.totalBps) * 100)) : 0;

  // Reserved inline status / hover inspector strip (constant h-8 height, zero overlap)
  const renderInspectorBar = () => {
    if (!hasFlows) {
      return (
        <div
          data-testid="flow-inspector-bar"
          className="mt-2 h-8 px-3 rounded-[8px] border app-border-frame app-surface-subtle flex items-center justify-between gap-3 text-[11px] app-text-muted overflow-hidden"
        >
          <span className="truncate">Waiting for active internet flows</span>
          <span className="hidden sm:inline shrink-0 font-mono">0 bps</span>
        </div>
      );
    }

    if (activeLink) {
      const l = activeLink.link;
      const pct = sharePct(l.totalBps);
      const srcIsOther = l.clientIp === OTHER_CLIENTS_NODE_ID;
      const dstIsOther = activeLink.key.endsWith(`=>${OTHER_SERVICES_NODE_ID}`);
      const hint =
        srcIsOther && dstIsOther
          ? 'Click to view all'
          : srcIsOther
            ? `Click to filter ${l.service}`
            : dstIsOther
              ? `Click to filter ${l.clientName}`
              : 'Click to view in Connections';

      return (
        <div
          data-testid="flow-inspector-bar"
          className="mt-2 h-8 px-3 rounded-[8px] border app-border-frame app-surface-subtle flex items-center justify-between gap-3 text-[11px] tabular-nums overflow-hidden"
        >
          <div className="flex items-center gap-2 min-w-0 truncate">
            <span className="font-semibold app-text-strong truncate">{l.clientName}</span>
            <ArrowRight className="h-3 w-3 app-text-faint shrink-0" aria-hidden="true" />
            <span className="font-semibold app-text-strong truncate">{l.service}</span>
            <span className="app-text-faint shrink-0">·</span>
            <span className="font-mono shrink-0" style={{ color: theme.rxColor }}>
              ↓ {formatBandwidth(l.rxBps, unit)}
            </span>
            <span className="font-mono shrink-0" style={{ color: theme.txColor }}>
              ↑ {formatBandwidth(l.txBps, unit)}
            </span>
            <span className="hidden md:inline app-text-muted shrink-0">
              · {pct}% of flows · {l.flowCount} conn
            </span>
          </div>
          <span className="hidden lg:inline app-text-muted shrink-0 whitespace-nowrap">{hint}</span>
        </div>
      );
    }

    if (activeClient) {
      const pct = sharePct(activeClient.bps);
      return (
        <div
          data-testid="flow-inspector-bar"
          className="mt-2 h-8 px-3 rounded-[8px] border app-border-frame app-surface-subtle flex items-center justify-between gap-3 text-[11px] tabular-nums overflow-hidden"
        >
          <div className="flex items-center gap-2 min-w-0 truncate">
            <span className="font-semibold app-text-strong truncate">{activeClient.label}</span>
            {!activeClient.isOther && (
              <span className="font-mono app-text-muted shrink-0">{activeClient.id}</span>
            )}
            <span className="app-text-faint shrink-0">·</span>
            <span className="font-mono shrink-0" style={{ color: theme.rxColor }}>
              ↓ {formatBandwidth(activeClient.rxBps, unit)}
            </span>
            <span className="font-mono shrink-0" style={{ color: theme.txColor }}>
              ↑ {formatBandwidth(activeClient.txBps, unit)}
            </span>
            <span className="hidden md:inline app-text-muted shrink-0">
              · {pct}% · {activeClient.flowCount} conn
            </span>
          </div>
          <span className="hidden lg:inline app-text-muted shrink-0 whitespace-nowrap">
            {activeClient.isOther ? 'Click to view Devices' : 'Click to filter Connections'}
          </span>
        </div>
      );
    }

    if (activeService) {
      const pct = sharePct(activeService.bps);
      return (
        <div
          data-testid="flow-inspector-bar"
          className="mt-2 h-8 px-3 rounded-[8px] border app-border-frame app-surface-subtle flex items-center justify-between gap-3 text-[11px] tabular-nums overflow-hidden"
        >
          <div className="flex items-center gap-2 min-w-0 truncate">
            <span className="font-semibold app-text-strong truncate">{activeService.label}</span>
            <span className="app-text-faint shrink-0">·</span>
            <span className="font-mono shrink-0" style={{ color: theme.rxColor }}>
              ↓ {formatBandwidth(activeService.rxBps, unit)}
            </span>
            <span className="font-mono shrink-0" style={{ color: theme.txColor }}>
              ↑ {formatBandwidth(activeService.txBps, unit)}
            </span>
            <span className="hidden md:inline app-text-muted shrink-0">
              · {pct}% · {formatBytes(activeService.bytes)}
            </span>
          </div>
          <span className="hidden lg:inline app-text-muted shrink-0 whitespace-nowrap">
            {activeService.isOther ? 'Click to view all' : 'Click to filter Connections'}
          </span>
        </div>
      );
    }

    return (
      <div
        data-testid="flow-inspector-bar"
        className="mt-2 h-8 px-3 rounded-[8px] border app-border-frame app-surface-subtle flex items-center justify-between gap-3 text-[11px] tabular-nums overflow-hidden"
      >
        <div className="flex items-center gap-2 min-w-0 truncate">
          <span className="app-text-muted shrink-0">Active total</span>
          <span className="font-mono font-medium shrink-0" style={{ color: theme.rxColor }}>
            ↓ {formatBandwidth(layout.totalRxBps, unit)}
          </span>
          <span className="font-mono font-medium shrink-0" style={{ color: theme.txColor }}>
            ↑ {formatBandwidth(layout.totalTxBps, unit)}
          </span>
          <span className="hidden md:inline app-text-muted shrink-0">
            · {layout.totalFlowCount} conn
          </span>
        </div>
        <span className="hidden sm:inline app-text-muted shrink-0 whitespace-nowrap">
          Hover flow to inspect · Click to filter
        </span>
      </div>
    );
  };

  if (!hasFlows) {
    return (
      <div>
        <div
          data-testid="client-flow-empty"
          data-sample-ts={sampleTimestamp}
          data-flow-mode={mode}
          style={{ height: `${FLOW_DIAGRAM_HEIGHT}px` }}
          className="w-full rounded-[12px] border border-dashed app-border-frame app-surface-subtle flex items-center justify-center px-6 text-center text-xs app-text-muted"
        >
          <div className="max-w-md leading-relaxed">{emptyMessage}</div>
        </div>
        {renderInspectorBar()}
      </div>
    );
  }

  return (
    <div
      data-testid="client-flow-diagram"
      data-scope="internet"
      data-sample-ts={sampleTimestamp}
      data-flow-mode={mode}
      data-client-count={layout.clientNodes.length}
      data-ribbon-count={layout.ribbons.length}
    >
      {/* Mobile Stacked Flow List (< 640px) — zero horizontal scrolling, exact same fixed height */}
      <div
        className="sm:hidden flex flex-col justify-between overflow-hidden"
        style={{ height: `${FLOW_DIAGRAM_HEIGHT}px` }}
        data-testid="mobile-flow-list"
      >
        <div className="space-y-1.5 min-h-0">
          {mobileRows.visible.map((l) => {
            const pct = Math.max(4, Math.round((l.totalBps / mobileRows.maxBps) * 100));
            const rxShare =
              l.totalBps > 0 ? Math.round((l.rxBps / l.totalBps) * 100) : 100;
            return (
              <button
                key={`m:${l.clientIp}=>${l.service}`}
                type="button"
                onClick={() => onSelectFilter(`${l.clientIp} ${l.service}`)}
                className="w-full h-[54px] px-3 rounded-[10px] border app-border-frame app-surface-subtle app-row-hover transition-colors flex flex-col justify-center gap-1.5 text-left"
              >
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <div className="flex items-center gap-1.5 min-w-0 text-[12px]">
                    <span className="font-semibold truncate">{l.clientName}</span>
                    <ArrowRight className="h-3 w-3 app-text-faint shrink-0" aria-hidden="true" />
                    <span className="app-text-secondary truncate">{l.service}</span>
                  </div>
                  <div className="font-mono text-[10.5px] shrink-0 tabular-nums whitespace-nowrap">
                    <span style={{ color: theme.rxColor }}>↓{formatBandwidth(l.rxBps, unit)}</span>
                    {' '}
                    <span style={{ color: theme.txColor }}>↑{formatBandwidth(l.txBps, unit)}</span>
                  </div>
                </div>
                <div className="h-[4px] w-full rounded-full app-bar-track overflow-hidden flex">
                  <div
                    className="h-full"
                    style={{
                      width: `${Math.max(2, (pct * rxShare) / 100)}%`,
                      backgroundColor: theme.rxColor,
                    }}
                  />
                  <div
                    className="h-full"
                    style={{
                      width: `${(pct * (100 - rxShare)) / 100}%`,
                      backgroundColor: theme.txColor,
                    }}
                  />
                </div>
              </button>
            );
          })}
        </div>

        {mobileRows.overflowCount > 0 && (
          <button
            type="button"
            onClick={() => onViewAllFlows?.()}
            className="w-full h-8 rounded-[8px] border border-dashed app-border-frame text-[11px] font-medium app-text-secondary app-row-hover transition-colors"
          >
            +{mobileRows.overflowCount} more active{' '}
            {mobileRows.overflowCount === 1 ? 'flow' : 'flows'} · View all
          </button>
        )}
      </div>

      {/* Desktop / Tablet SVG Flow Diagram (>= 640px) */}
      <div
        className="hidden sm:block w-full overflow-hidden"
        style={{ height: `${FLOW_DIAGRAM_HEIGHT}px` }}
      >
        <svg
          viewBox={`0 0 ${layout.svgWidth} ${layout.svgHeight}`}
          preserveAspectRatio="xMidYMid meet"
          className="w-full h-full block select-none"
          role="img"
          aria-label="Client to internet service traffic flow diagram"
        >
          {/* Curved Flow Ribbons — anchored symmetrically at node vertical centers */}
          <g>
            {layout.ribbons.map((r) => {
              const isHighlighted =
                hoveredLinkKey === r.key ||
                hoveredClient === r.link.clientIp ||
                (hoveredService !== null && r.key.endsWith(`=>${hoveredService}`));
              const anyHover = Boolean(hoveredLinkKey || hoveredClient || hoveredService);
              const opacity = anyHover
                ? isHighlighted
                  ? 0.85
                  : 0.08
                : r.involvesOther
                  ? 0.28
                  : 0.48;
              const isDownloadDominant = r.link.rxBps >= r.link.txBps;
              const dashClass = isDownloadDominant ? 'flow-dash-rx' : 'flow-dash-tx';
              const dirColor = isDownloadDominant ? theme.rxColor : theme.txColor;

              return (
                <g key={r.key}>
                  <path
                    data-testid="flow-ribbon-path"
                    data-y1={r.y1}
                    data-y2={r.y2}
                    data-src-id={r.link.clientIp}
                    data-dst-id={r.link.service}
                    d={r.path}
                    fill="none"
                    stroke={r.color}
                    strokeWidth={r.thickness}
                    strokeOpacity={opacity}
                    strokeLinecap="butt"
                    className="transition-[stroke-opacity] duration-150 cursor-pointer"
                    onMouseEnter={() => setHoveredLinkKey(r.key)}
                    onMouseLeave={() => setHoveredLinkKey(null)}
                    onClick={() => handleRibbonClick(r)}
                  />
                  {anyHover && isHighlighted && (
                    <path
                      d={r.path}
                      fill="none"
                      stroke={dirColor}
                      strokeWidth={Math.min(3, Math.max(1.5, r.thickness * 0.4))}
                      strokeLinecap="round"
                      strokeOpacity={0.95}
                      className={`pointer-events-none ${dashClass}`}
                    />
                  )}
                </g>
              );
            })}
          </g>

          {/* Left Column: Active Source Devices (Max 3 + optional +N other) */}
          <g>
            {layout.clientNodes.map((n) => {
              const active = hoveredClient === n.id;
              const barW = FLOW_NODE_WIDTH - 24;
              const totalShareW = Math.max(4, Math.round((n.bps / maxNodeBps) * barW));
              const rxFrac = n.bps > 0 ? n.rxBps / n.bps : 1;
              const rxW = Math.max(0, Math.round(totalShareW * rxFrac));
              const txW = Math.max(0, totalShareW - rxW);

              return (
                <g
                  key={n.id}
                  data-testid={`flow-client-node-${n.id}`}
                  data-node-y={n.y}
                  data-node-h={n.height}
                  data-node-bps={n.bps}
                  transform={`translate(${n.x}, ${n.y})`}
                  className="cursor-pointer"
                  onMouseEnter={() => setHoveredClient(n.id)}
                  onMouseLeave={() => setHoveredClient(null)}
                  onClick={() => handleClientClick(n.id, n.isOther)}
                >
                  <rect
                    width={FLOW_NODE_WIDTH}
                    height={n.height}
                    rx={10}
                    fill={n.isOther ? otherFill : theme.nodeFill}
                    stroke={active ? (n.isOther ? theme.axisTextColor : n.color) : n.isOther ? otherStroke : theme.nodeBorder}
                    strokeWidth={active ? 1.4 : 1}
                    strokeDasharray={n.isOther ? '4 3' : undefined}
                  />
                  {!n.isOther && (
                    <rect
                      x={7}
                      y={9}
                      width={3}
                      height={Math.max(12, n.height - 18)}
                      rx={1.5}
                      fill={n.color}
                    />
                  )}
                  <text
                    x={n.isOther ? 13 : 16}
                    y={n.height / 2 - 4}
                    fontSize={12}
                    fontWeight={600}
                    fill={n.isOther ? theme.axisTextColor : labelFill}
                  >
                    {n.label.length > 18 ? `${n.label.slice(0, 17)}…` : n.label}
                  </text>
                  <text
                    x={n.isOther ? 13 : 16}
                    y={n.height / 2 + 10}
                    fontSize={10}
                    fontFamily="JetBrains Mono, monospace"
                    fill={theme.axisTextColor}
                  >
                    {formatBandwidth(n.bps, unit)}
                    {n.isOther ? ` · ${n.subLabel}` : ''}
                  </text>
                  {!n.isOther && (
                    <>
                      <rect
                        x={16}
                        y={n.height - 6}
                        width={barW}
                        height={2}
                        rx={1}
                        fill={trackFill}
                      />
                      {rxW > 0 && (
                        <rect
                          x={16}
                          y={n.height - 6}
                          width={rxW}
                          height={2}
                          rx={1}
                          fill={theme.rxColor}
                          opacity={0.85}
                        />
                      )}
                      {txW > 0 && (
                        <rect
                          x={16 + rxW}
                          y={n.height - 6}
                          width={txW}
                          height={2}
                          rx={1}
                          fill={theme.txColor}
                          opacity={0.85}
                        />
                      )}
                    </>
                  )}
                </g>
              );
            })}
          </g>

          {/* Right Column: Destination Services (Max 5 + optional +N other) */}
          <g>
            {layout.serviceNodes.map((n) => {
              const active = hoveredService === n.id;
              return (
                <g
                  key={n.id}
                  data-testid={`flow-service-node-${n.id}`}
                  data-node-y={n.y}
                  data-node-h={n.height}
                  data-node-bps={n.bps}
                  transform={`translate(${n.x}, ${n.y})`}
                  className="cursor-pointer"
                  onMouseEnter={() => setHoveredService(n.id)}
                  onMouseLeave={() => setHoveredService(null)}
                  onClick={() => handleServiceClick(n.id, n.isOther)}
                >
                  <rect
                    width={FLOW_NODE_WIDTH}
                    height={n.height}
                    rx={10}
                    fill={n.isOther ? otherFill : theme.nodeFill}
                    stroke={active ? (n.isOther ? theme.axisTextColor : theme.rxColor) : n.isOther ? otherStroke : theme.nodeBorder}
                    strokeWidth={active ? 1.4 : 1}
                    strokeDasharray={n.isOther ? '4 3' : undefined}
                  />
                  <text
                    x={13}
                    y={n.height / 2 - 4}
                    fontSize={12}
                    fontWeight={600}
                    fill={n.isOther ? theme.axisTextColor : labelFill}
                  >
                    {n.label.length > 19 ? `${n.label.slice(0, 18)}…` : n.label}
                  </text>
                  <text
                    x={13}
                    y={n.height / 2 + 10}
                    fontSize={10}
                    fontFamily="JetBrains Mono, monospace"
                    fill={theme.axisTextColor}
                  >
                    {formatBandwidth(n.bps, unit)} · {n.subLabel}
                  </text>
                </g>
              );
            })}
          </g>
        </svg>
      </div>

      {/* Reserved Inline Hover / Totals Bar (never overlaps nodes, constant height) */}
      {renderInspectorBar()}
    </div>
  );
}

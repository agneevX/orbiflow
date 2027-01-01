import { useMemo, useState } from 'react';
import type { BandwidthUnit, ClientDestinationLink } from '../types/telemetry';
import type { ThemePalette } from '../lib/themes';
import { formatBandwidth, formatBytes } from '../lib/formatters';
import {
  FLOW_DIAGRAM_HEIGHT,
  FLOW_NODE_WIDTH,
  computeFlowDiagramLayout,
} from '../lib/flowDiagramLayout';

interface ClientFlowDiagramProps {
  links: ClientDestinationLink[];
  sampleTimestamp?: number;
  mode?: 'live' | 'point' | 'range';
  emptyMessage?: string;
  unit: BandwidthUnit;
  theme: ThemePalette;
  onSelectFilter: (query: string) => void;
}

export function ClientFlowDiagram({
  links,
  sampleTimestamp = 0,
  mode = 'live',
  emptyMessage = 'No active internet flows in this sample.',
  unit,
  theme,
  onSelectFilter,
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
    return layout.ribbons.find((r) => r.key === hoveredLinkKey)?.link || null;
  }, [hoveredLinkKey, layout.ribbons]);

  const maxNodeBps = useMemo(() => {
    return Math.max(1, ...layout.clientNodes.map((n) => n.bps));
  }, [layout.clientNodes]);

  if (layout.clientNodes.length === 0 || layout.serviceNodes.length === 0) {
    return (
      <div
        data-testid="client-flow-empty"
        data-sample-ts={sampleTimestamp}
        data-flow-mode={mode}
        style={{ height: `${FLOW_DIAGRAM_HEIGHT}px` }}
        className="w-full rounded-[12px] border border-dashed app-border-frame app-surface-subtle flex items-center justify-center px-6 text-center text-xs app-text-muted"
      >
        <div className="max-w-md leading-relaxed">{emptyMessage}</div>
      </div>
    );
  }

  const labelFill = theme.isDark ? '#f4f4f6' : '#111827';
  const trackFill = theme.isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(17, 24, 39, 0.05)';

  return (
    <div
      className="relative"
      data-testid="client-flow-diagram"
      data-scope="internet"
      data-sample-ts={sampleTimestamp}
      data-flow-mode={mode}
      data-client-count={layout.clientNodes.length}
      data-ribbon-count={layout.ribbons.length}
      style={{ height: `${FLOW_DIAGRAM_HEIGHT}px` }}
    >
      {activeLink && (
        <div className="pointer-events-none absolute right-2 top-1 z-10 px-2.5 py-1 rounded-[8px] border app-border-frame app-floating-bar text-[11px] tabular-nums app-text-secondary">
          <span className="font-medium app-text-strong">{activeLink.clientName}</span>
          {' → '}
          <span className="font-medium app-text-strong">{activeLink.service}</span>
          {' · '}
          <span className="font-mono">{formatBandwidth(activeLink.totalBps, unit)}</span>
          {' · '}
          <span className="font-mono">{formatBytes(activeLink.totalBytes)}</span>
          {` (${activeLink.flowCount} conn)`}
        </div>
      )}

      <div className="w-full h-full overflow-x-auto overflow-y-hidden stable-scroll-table">
        <svg
          viewBox={`0 0 ${layout.svgWidth} ${layout.svgHeight}`}
          preserveAspectRatio="xMidYMid meet"
          className="w-full h-full min-w-[600px] block select-none"
          role="img"
          aria-label="Client to internet service traffic flow diagram"
        >
          {/* Curved Flow Ribbons — anchored symmetrically at node vertical centers */}
          <g>
            {layout.ribbons.map((r) => {
              const isHighlighted =
                hoveredLinkKey === r.key ||
                hoveredClient === r.link.clientIp ||
                hoveredService === r.link.service;
              const anyHover = Boolean(hoveredLinkKey || hoveredClient || hoveredService);
              const opacity = anyHover ? (isHighlighted ? 0.85 : 0.08) : 0.48;

              return (
                <path
                  key={r.key}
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
                  onClick={() => onSelectFilter(r.link.clientIp)}
                />
              );
            })}
          </g>

          {/* Left Column: Active Source Devices (Max 3, uniform stable height) */}
          <g>
            {layout.clientNodes.map((n) => {
              const active = hoveredClient === n.id;
              const shareW = Math.max(
                4,
                Math.round(((n.bps / maxNodeBps) * (FLOW_NODE_WIDTH - 24)))
              );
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
                  onClick={() => onSelectFilter(n.id)}
                >
                  <rect
                    width={FLOW_NODE_WIDTH}
                    height={n.height}
                    rx={10}
                    fill={theme.nodeFill}
                    stroke={active ? n.color : theme.nodeBorder}
                    strokeWidth={active ? 1.4 : 1}
                  />
                  <rect
                    x={7}
                    y={9}
                    width={3}
                    height={Math.max(12, n.height - 18)}
                    rx={1.5}
                    fill={n.color}
                  />
                  <text
                    x={16}
                    y={n.height / 2 - 4}
                    fontSize={12}
                    fontWeight={600}
                    fill={labelFill}
                  >
                    {n.label.length > 18 ? `${n.label.slice(0, 17)}…` : n.label}
                  </text>
                  <text
                    x={16}
                    y={n.height / 2 + 10}
                    fontSize={10}
                    fontFamily="JetBrains Mono, monospace"
                    fill={theme.axisTextColor}
                  >
                    {formatBandwidth(n.bps, unit)}
                  </text>
                  <rect
                    x={16}
                    y={n.height - 6}
                    width={FLOW_NODE_WIDTH - 24}
                    height={2}
                    rx={1}
                    fill={trackFill}
                  />
                  <rect
                    x={16}
                    y={n.height - 6}
                    width={shareW}
                    height={2}
                    rx={1}
                    fill={n.color}
                    opacity={0.75}
                  />
                </g>
              );
            })}
          </g>

          {/* Right Column: Destination Services (uniform stable height) */}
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
                  onClick={() => onSelectFilter(n.id)}
                >
                  <rect
                    width={FLOW_NODE_WIDTH}
                    height={n.height}
                    rx={10}
                    fill={theme.nodeFill}
                    stroke={active ? theme.rxColor : theme.nodeBorder}
                    strokeWidth={active ? 1.4 : 1}
                  />
                  <text
                    x={13}
                    y={n.height / 2 - 4}
                    fontSize={12}
                    fontWeight={600}
                    fill={labelFill}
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
    </div>
  );
}

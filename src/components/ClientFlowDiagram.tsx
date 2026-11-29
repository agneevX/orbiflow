import { useMemo, useRef, useState } from 'react';
import type { BandwidthUnit, ClientDestinationLink } from '../types/telemetry';
import type { ThemePalette } from '../lib/themes';
import { formatBandwidth, formatBytes } from '../lib/formatters';
import {
  FLOW_NODE_WIDTH,
  computeFlowDiagramLayout,
  createFlowStabilizerState,
  stabilizeFlowLinks,
  type FlowStabilizerState,
} from '../lib/flowDiagramLayout';

interface ClientFlowDiagramProps {
  links: ClientDestinationLink[];
  sampleTimestamp?: number;
  unit: BandwidthUnit;
  theme: ThemePalette;
  onSelectFilter: (query: string) => void;
}

export function ClientFlowDiagram({
  links,
  sampleTimestamp = 0,
  unit,
  theme,
  onSelectFilter,
}: ClientFlowDiagramProps) {
  const [hoveredClient, setHoveredClient] = useState<string | null>(null);
  const [hoveredService, setHoveredService] = useState<string | null>(null);
  const [hoveredLinkKey, setHoveredLinkKey] = useState<string | null>(null);

  const stabilizerRef = useRef<FlowStabilizerState>(createFlowStabilizerState());

  const layout = useMemo(() => {
    const stabilized = stabilizeFlowLinks(stabilizerRef.current, links, sampleTimestamp);
    stabilizerRef.current = stabilized.nextState;

    return computeFlowDiagramLayout(stabilized.links, {
      ribbonColors: theme.ribbonColors,
      rxColor: theme.rxColor,
    });
  }, [links, sampleTimestamp, theme]);

  const activeLink = useMemo(() => {
    if (!hoveredLinkKey) return null;
    return layout.ribbons.find((r) => r.key === hoveredLinkKey)?.link || null;
  }, [hoveredLinkKey, layout.ribbons]);

  if (layout.clientNodes.length === 0 || layout.serviceNodes.length === 0) {
    return (
      <div
        data-testid="client-flow-empty"
        className="py-8 text-center text-xs app-text-muted space-y-1.5"
      >
        <div>Waiting for active internet traffic flows...</div>
      </div>
    );
  }

  return (
    <div
      className="relative"
      data-testid="client-flow-diagram"
      data-scope="internet"
      data-client-count={layout.clientNodes.length}
      data-ribbon-count={layout.ribbons.length}
    >
      {activeLink && (
        <div className="pointer-events-none absolute right-2 top-1 z-10 px-2.5 py-1 rounded-lg border app-border app-floating-bar shadow text-[11px] tabular-nums app-text-secondary">
          {activeLink.clientName} → {activeLink.service} ·{' '}
          {formatBandwidth(activeLink.totalBps, unit)} · {formatBytes(activeLink.totalBytes)} (
          {activeLink.flowCount} conn)
        </div>
      )}

      <div className="w-full overflow-x-auto">
        <svg
          viewBox={`0 0 ${layout.svgWidth} ${layout.svgHeight}`}
          className="w-full min-w-[600px] max-h-[260px] h-auto block select-none"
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
              const baseOpacity = r.isHeld ? 0.24 : 0.48;
              const opacity = anyHover ? (isHighlighted ? 0.85 : 0.1) : baseOpacity;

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
                  className="transition-[stroke-opacity,stroke-width] duration-200 cursor-pointer"
                  onMouseEnter={() => setHoveredLinkKey(r.key)}
                  onMouseLeave={() => setHoveredLinkKey(null)}
                  onClick={() => onSelectFilter(r.link.clientIp)}
                />
              );
            })}
          </g>

          {/* Left Column: Active Source Devices (Max 3) */}
          <g>
            {layout.clientNodes.map((n) => {
              const active = hoveredClient === n.id;
              return (
                <g
                  key={n.id}
                  data-testid={`flow-client-node-${n.id}`}
                  data-node-y={n.y}
                  data-node-h={n.height}
                  transform={`translate(${n.x}, ${n.y})`}
                  className="cursor-pointer"
                  onMouseEnter={() => setHoveredClient(n.id)}
                  onMouseLeave={() => setHoveredClient(null)}
                  onClick={() => onSelectFilter(n.id)}
                >
                  <rect
                    width={FLOW_NODE_WIDTH}
                    height={n.height}
                    rx={12}
                    fill={theme.nodeFill}
                    stroke={active ? n.color : theme.nodeBorder}
                    strokeWidth={active ? 1.5 : 1}
                  />
                  <rect
                    x={6}
                    y={Math.min(6, n.height * 0.2)}
                    width={3.5}
                    height={Math.max(10, n.height - Math.min(12, n.height * 0.4))}
                    rx={2}
                    fill={n.color}
                  />
                  <text
                    x={16}
                    y={n.height / 2 - (n.height >= 34 ? 4 : -4)}
                    fontSize={12}
                    fontWeight={600}
                    fill={theme.isDark ? '#F8FAFC' : '#0F172A'}
                  >
                    {n.label.length > 17 ? `${n.label.slice(0, 16)}…` : n.label}
                  </text>
                  {n.height >= 34 && (
                    <text
                      x={16}
                      y={n.height / 2 + 11}
                      fontSize={10}
                      fontFamily="JetBrains Mono, monospace"
                      fill={theme.axisTextColor}
                    >
                      {formatBandwidth(n.bps, unit)}
                    </text>
                  )}
                </g>
              );
            })}
          </g>

          {/* Right Column: Destination Services */}
          <g>
            {layout.serviceNodes.map((n) => {
              const active = hoveredService === n.id;
              return (
                <g
                  key={n.id}
                  data-testid={`flow-service-node-${n.id}`}
                  data-node-y={n.y}
                  data-node-h={n.height}
                  transform={`translate(${n.x}, ${n.y})`}
                  className="cursor-pointer"
                  onMouseEnter={() => setHoveredService(n.id)}
                  onMouseLeave={() => setHoveredService(null)}
                  onClick={() => onSelectFilter(n.id)}
                >
                  <rect
                    width={FLOW_NODE_WIDTH}
                    height={n.height}
                    rx={12}
                    fill={theme.nodeFill}
                    stroke={active ? theme.rxColor : theme.nodeBorder}
                    strokeWidth={active ? 1.5 : 1}
                  />
                  <text
                    x={14}
                    y={n.height / 2 - (n.height >= 34 ? 4 : -4)}
                    fontSize={12}
                    fontWeight={600}
                    fill={theme.isDark ? '#F8FAFC' : '#0F172A'}
                  >
                    {n.label.length > 18 ? `${n.label.slice(0, 17)}…` : n.label}
                  </text>
                  {n.height >= 34 && (
                    <text
                      x={14}
                      y={n.height / 2 + 11}
                      fontSize={10}
                      fontFamily="JetBrains Mono, monospace"
                      fill={theme.axisTextColor}
                    >
                      {formatBandwidth(n.bps, unit)} · {n.subLabel}
                    </text>
                  )}
                </g>
              );
            })}
          </g>
        </svg>
      </div>
    </div>
  );
}

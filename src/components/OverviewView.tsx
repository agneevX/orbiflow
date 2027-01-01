import { useMemo, useState } from 'react';
import { ArrowDownRight, ArrowRight, ArrowUpRight, MonitorSmartphone } from 'lucide-react';
import type {
  BandwidthUnit,
  DashboardSnapshot,
  FeatureVisibility,
  HostSummary,
  SpeedTestMode,
  TimeFormat,
  TimeWindow,
  TrafficPoint,
} from '../types/telemetry';
import type { ThemePalette } from '../lib/themes';
import {
  ALL_TIME_WINDOWS,
  analyzeTimeWindow,
  type TimeRange,
  type TimeWindowAnalysis,
} from '../lib/timeWindowUtils';
import { DEFAULT_FEATURE_VISIBILITY } from '../lib/tablePreferences';
import { ThroughputChart } from './ThroughputChart';
import { ClientFlowDiagram } from './ClientFlowDiagram';
import { SpeedTestPanel } from './SpeedTestPanel';
import {
  selectFlowsForGraphView,
  type GraphFlowSelection,
} from '../lib/flowDiagramLayout';
import {
  computeWindowPeaks,
  formatBandwidth,
  formatBytes,
  formatDuration,
  formatMbpsAlways,
  formatTimestamp,
  hasTangibleTraffic,
} from '../lib/formatters';

interface OverviewViewProps {
  snapshot: DashboardSnapshot;
  timeWindow: TimeWindow;
  windowAvailability: Record<TimeWindow, TimeWindowAnalysis>;
  onChangeTimeWindow?: (w: TimeWindow) => void;
  unit: BandwidthUnit;
  timeFormat: TimeFormat;
  theme: ThemePalette;
  featureVisibility?: FeatureVisibility;
  onSelectHost: (host: HostSummary) => void;
  onSelectFilter: (query: string) => void;
  onViewAllFlows: () => void;
  onOpenHosts?: () => void;
  onRunSpeedTest?: (mode?: SpeedTestMode) => Promise<void>;
  onCancelSpeedTest?: () => Promise<void>;
  onClearSpeedTestHistory?: () => Promise<void>;
  onUpdateSpeedTestSchedule?: (intervalMin: number) => Promise<void>;
}

const DOT_COLS = 18;
const DOT_ROWS = 5;

function DotMatrixBar({
  values,
  tone,
}: {
  values: number[];
  tone: 'green' | 'orange';
}) {
  const cols = useMemo(() => {
    const slice = values.slice(-DOT_COLS);
    const padded =
      slice.length < DOT_COLS
        ? [...Array<number>(DOT_COLS - slice.length).fill(0), ...slice]
        : slice;
    const peak = Math.max(1, ...padded);
    return padded.map((v) => {
      if (v <= 0) return 0;
      return Math.max(1, Math.min(DOT_ROWS, Math.ceil((v / peak) * DOT_ROWS)));
    });
  }, [values]);

  const baseColor = tone === 'green' ? 'rgba(34, 197, 94, 0.58)' : 'rgba(251, 146, 60, 0.65)';
  const peakColor = tone === 'green' ? '#16a34a' : '#ea580c';

  return (
    <div
      aria-hidden="true"
      className="flex items-end justify-between gap-[3px] pt-2.5 h-[36px]"
    >
      {cols.map((level, colIdx) => (
        <div key={colIdx} className="flex flex-col-reverse gap-[2.5px]">
          {Array.from({ length: DOT_ROWS }).map((_, rowIdx) => {
            const active = rowIdx < level;
            const isPeak = active && rowIdx === level - 1 && level >= 4;
            return (
              <span
                key={rowIdx}
                className={`h-[3.5px] w-[3.5px] rounded-full ${active ? '' : 'lx-dot-off'}`}
                style={
                  active
                    ? { backgroundColor: isPeak ? peakColor : baseColor }
                    : undefined
                }
              />
            );
          })}
        </div>
      ))}
    </div>
  );
}

export function OverviewView({
  snapshot,
  timeWindow,
  windowAvailability,
  onChangeTimeWindow,
  unit,
  timeFormat,
  theme,
  featureVisibility = DEFAULT_FEATURE_VISIBILITY,
  onSelectHost,
  onSelectFilter,
  onViewAllFlows,
  onOpenHosts,
  onRunSpeedTest,
  onCancelSpeedTest,
  onClearSpeedTestHistory,
  onUpdateSpeedTestSchedule,
}: OverviewViewProps) {
  const [hoveredGraphPoint, setHoveredGraphPoint] = useState<TrafficPoint | null>(null);
  const [inspectedGraphRange, setInspectedGraphRange] = useState<TimeRange | null>(null);

  const isLongWindow = timeWindow === '1h' || timeWindow === '3h' || timeWindow === '6h';
  const activeAnalysis =
    windowAvailability[timeWindow] ||
    analyzeTimeWindow(timeWindow, snapshot.history, snapshot.rollupHistory);

  const latestGraphPoint = useMemo(() => {
    if (snapshot.history.length > 0) {
      return snapshot.history[snapshot.history.length - 1];
    }
    return activeAnalysis.points.length > 0
      ? activeAnalysis.points[activeAnalysis.points.length - 1]
      : null;
  }, [snapshot.history, activeAnalysis.points]);

  const resolvedFlows = useMemo(() => {
    const selection: GraphFlowSelection = hoveredGraphPoint
      ? {
          mode: 'point',
          timestamp: hoveredGraphPoint.timestamp,
          rxBps: hoveredGraphPoint.rxBps,
          txBps: hoveredGraphPoint.txBps,
        }
      : inspectedGraphRange
        ? {
            mode: 'range',
            start: inspectedGraphRange.start,
            end: inspectedGraphRange.end,
          }
        : { mode: 'live' };

    return selectFlowsForGraphView({
      selection,
      flowHistory: snapshot.flowHistory,
      latestClientLinks: snapshot.clientLinks,
      latestClientLinksTimestamp: snapshot.clientLinksTimestamp,
      latestGraphPoint,
      fallbackRxBps: snapshot.kpis.rxBps,
      fallbackTxBps: snapshot.kpis.txBps,
    });
  }, [
    hoveredGraphPoint,
    inspectedGraphRange,
    snapshot.flowHistory,
    snapshot.clientLinks,
    snapshot.clientLinksTimestamp,
    latestGraphPoint,
    snapshot.kpis.rxBps,
    snapshot.kpis.txBps,
  ]);

  const flowsSubtitle = useMemo(() => {
    if (resolvedFlows.mode === 'point' && resolvedFlows.sampleTimestamp > 0) {
      return `Showing internet flows at ${formatTimestamp(
        resolvedFlows.sampleTimestamp,
        false,
        false,
        timeFormat
      )} · ↓ ${formatBandwidth(resolvedFlows.sampleRxBps, unit)} · ↑ ${formatBandwidth(
        resolvedFlows.sampleTxBps,
        unit
      )}`;
    }
    if (resolvedFlows.mode === 'range' && inspectedGraphRange) {
      const startLabel = formatTimestamp(inspectedGraphRange.start, false, false, timeFormat);
      const endLabel = formatTimestamp(inspectedGraphRange.end, false, false, timeFormat);
      return `Showing internet flows for ${startLabel} – ${endLabel}${
        resolvedFlows.sampleCount > 0 ? ` (${resolvedFlows.sampleCount} samples)` : ''
      }`;
    }
    if (resolvedFlows.sampleTimestamp > 0) {
      return `Synced with latest graph sample · ${formatTimestamp(
        resolvedFlows.sampleTimestamp,
        false,
        false,
        timeFormat
      )}`;
    }
    return 'Live internet traffic paths from top active local devices';
  }, [resolvedFlows, inspectedGraphRange, timeFormat, unit]);

  const flowsEmptyMessage = useMemo(() => {
    if (!resolvedFlows.hasSampleCoverage) {
      return 'Per-device flow breakdown is retained for the most recent ~6 minutes of live samples.';
    }
    const sampleTotalBps = resolvedFlows.sampleRxBps + resolvedFlows.sampleTxBps;
    if (hasTangibleTraffic(resolvedFlows.sampleRxBps, resolvedFlows.sampleTxBps)) {
      return `Active WAN traffic (${formatBandwidth(sampleTotalBps, unit)}) — awaiting per-device flow attribution for this sample.`;
    }
    if (resolvedFlows.mode === 'point') {
      return 'No active internet flows recorded at this timestamp.';
    }
    if (resolvedFlows.mode === 'range') {
      return 'No active internet flows recorded in the selected time range.';
    }
    return 'No active internet traffic flows in the latest sample.';
  }, [resolvedFlows, unit]);

  const windowPeaks = computeWindowPeaks(activeAnalysis.points, {
    rxBps: snapshot.kpis.rxBps,
    txBps: snapshot.kpis.txBps,
    routerLoadPct: 0,
  });

  const rxSpark = useMemo(
    () => activeAnalysis.points.slice(-DOT_COLS).map((p) => p.rxBps),
    [activeAnalysis.points]
  );
  const txSpark = useMemo(
    () => activeAnalysis.points.slice(-DOT_COLS).map((p) => p.txBps),
    [activeAnalysis.points]
  );

  const onlineClientsCount = snapshot.hosts.length;
  const activeClientsCount = snapshot.kpis.activeHosts;
  const activePct =
    onlineClientsCount > 0
      ? Math.min(100, Math.round((activeClientsCount / onlineClientsCount) * 100))
      : 0;
  const conntrackPct =
    snapshot.probe.conntrackMax > 0
      ? Math.min(
          100,
          Math.round((snapshot.probe.conntrackCount / snapshot.probe.conntrackMax) * 100)
        )
      : 0;

  const topHosts = snapshot.hosts
    .filter((h) => hasTangibleTraffic(h.rxBps, h.txBps))
    .slice(0, 5);

  const topServices = (() => {
    const map = new Map<
      string,
      { service: string; category: string; bps: number; bytes: number; flows: number }
    >();
    for (const l of resolvedFlows.links) {
      if (l.scope === 'lan' || l.category === 'Local Network') continue;
      const cur = map.get(l.service) || {
        service: l.service,
        category: l.category,
        bps: 0,
        bytes: 0,
        flows: 0,
      };
      cur.bps += l.totalBps;
      cur.bytes += l.totalBytes;
      cur.flows += l.flowCount;
      map.set(l.service, cur);
    }
    return Array.from(map.values())
      .sort((a, b) => b.bps - a.bps || b.bytes - a.bytes)
      .slice(0, 5);
  })();

  return (
    <div className="space-y-5">
      {/* Signature luci-theme-lxinwrt device header */}
      <div className="flex flex-wrap items-end justify-between gap-2 pb-0.5">
        <div className="min-w-0">
          <h2 className="font-display text-[21px] sm:text-[22px] font-semibold tracking-[-0.025em] leading-tight truncate">
            {snapshot.probe.hostname}
          </h2>
          <p className="text-[13px] app-text-muted mt-1 tabular-nums truncate">
            {snapshot.probe.iface.toUpperCase()} · Uptime {formatDuration(snapshot.probe.uptimeSec)} · Load{' '}
            {snapshot.probe.load1m.toFixed(2)}
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <span className="lx-pill lx-pill-neutral">
            <span className="uppercase">{snapshot.probe.iface}</span>
          </span>
          <span className="lx-pill lx-pill-blue">
            {snapshot.kpis.activeFlows} {snapshot.kpis.activeFlows === 1 ? 'flow' : 'flows'}
          </span>
        </div>
      </div>

      {/* KPI Cards: Download, Upload, Clients Online (lxinwrt 18px radius + dot-matrix sparkline) */}
      <section
        aria-label="Live internet speeds and clients online"
        data-testid="home-kpi-cards"
        className="grid grid-cols-1 sm:grid-cols-3 gap-3.5"
      >
        {/* Download */}
        <div className="app-surface app-card-hover border rounded-[18px] px-[18px] py-4 flex flex-col justify-between min-w-0">
          <div>
            <div className="flex items-center justify-between gap-2 mb-2.5">
              <span className="inline-flex items-center gap-1.5 text-[13px] font-medium app-text-secondary">
                <ArrowDownRight className="h-4 w-4 shrink-0" style={{ color: theme.rxColor }} aria-hidden="true" />
                <span>Download</span>
              </span>
              <span className="lx-pill lx-pill-green">RX</span>
            </div>

            <div
              data-testid="kpi-download-live"
              className="font-display text-[22px] sm:text-[24px] font-bold tracking-[-0.025em] leading-tight tabular-nums min-w-[9ch]"
            >
              {formatMbpsAlways(snapshot.kpis.rxBps)}
            </div>

            <div
              data-testid="kpi-download-peak"
              className="mt-2 flex items-center gap-2 text-[11.5px] app-text-muted tabular-nums"
            >
              <span className="lx-pill lx-pill-green !py-0 !px-2">
                Peak {formatMbpsAlways(windowPeaks.peakRxBps)}
              </span>
              <span className="truncate">{timeWindow} window</span>
            </div>
          </div>

          <DotMatrixBar values={rxSpark} tone="green" />
        </div>

        {/* Upload */}
        <div className="app-surface app-card-hover border rounded-[18px] px-[18px] py-4 flex flex-col justify-between min-w-0">
          <div>
            <div className="flex items-center justify-between gap-2 mb-2.5">
              <span className="inline-flex items-center gap-1.5 text-[13px] font-medium app-text-secondary">
                <ArrowUpRight className="h-4 w-4 shrink-0" style={{ color: theme.txColor }} aria-hidden="true" />
                <span>Upload</span>
              </span>
              <span className="lx-pill lx-pill-orange">TX</span>
            </div>

            <div
              data-testid="kpi-upload-live"
              className="font-display text-[22px] sm:text-[24px] font-bold tracking-[-0.025em] leading-tight tabular-nums min-w-[9ch]"
            >
              {formatMbpsAlways(snapshot.kpis.txBps)}
            </div>

            <div
              data-testid="kpi-upload-peak"
              className="mt-2 flex items-center gap-2 text-[11.5px] app-text-muted tabular-nums"
            >
              <span className="lx-pill lx-pill-orange !py-0 !px-2">
                Peak {formatMbpsAlways(windowPeaks.peakTxBps)}
              </span>
              <span className="truncate">{timeWindow} window</span>
            </div>
          </div>

          <DotMatrixBar values={txSpark} tone="orange" />
        </div>

        {/* Clients Online */}
        <button
          type="button"
          data-testid="kpi-clients-online-card"
          disabled={!featureVisibility.devices && !featureVisibility.trafficMap}
          onClick={() => {
            if (featureVisibility.devices || featureVisibility.trafficMap) onOpenHosts?.();
          }}
          className={`app-surface app-card-hover border rounded-[18px] px-[18px] py-4 flex flex-col justify-between text-left min-w-0 ${
            featureVisibility.devices || featureVisibility.trafficMap
              ? 'cursor-pointer'
              : 'cursor-default'
          }`}
        >
          <div className="w-full">
            <div className="flex items-center justify-between gap-2 mb-2.5">
              <span className="inline-flex items-center gap-1.5 text-[13px] font-medium app-text-secondary">
                <MonitorSmartphone className="h-4 w-4 shrink-0 app-text-secondary" aria-hidden="true" />
                <span>Clients Online</span>
              </span>
              <span className="lx-pill lx-pill-green">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
                LAN
              </span>
            </div>

            <div className="flex items-baseline gap-2">
              <span
                data-testid="kpi-clients-online-count"
                className="font-display text-[22px] sm:text-[24px] font-bold tracking-[-0.025em] leading-tight tabular-nums min-w-[2.5ch]"
              >
                {onlineClientsCount}
              </span>
              <span className="text-[12.5px] app-text-muted tabular-nums">
                {activeClientsCount} active ({activePct}%)
              </span>
            </div>
          </div>

          <div className="w-full pt-4 space-y-2">
            <div className="h-[5px] w-full rounded-full app-bar-track overflow-hidden">
              <div
                className="h-full rounded-full"
                style={{
                  width: `${Math.max(4, conntrackPct)}%`,
                  backgroundColor: 'var(--lx-green)',
                }}
              />
            </div>
            <div className="flex items-center justify-between gap-2 text-[11px] app-text-muted tabular-nums">
              <span>Conntrack</span>
              <span className="font-mono app-text-secondary">
                {snapshot.probe.conntrackCount} / {snapshot.probe.conntrackMax}
              </span>
            </div>
          </div>
        </button>
      </section>

      {/* Primary Focal Anchor: Throughput Chart */}
      <section className="app-surface border rounded-[18px] p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="font-display text-[14px] font-semibold">Throughput</h2>
              <span className="lx-pill lx-pill-neutral !py-0 !px-2 !text-[10.5px]">
                {timeWindow}
              </span>
            </div>
            <p className="text-xs app-text-muted mt-0.5">
              Real-time download and upload throughput across the {timeWindow} window
              {activeAnalysis.status !== 'full' && (
                <>
                  {' · '}
                  <span
                    data-testid="window-coverage-note"
                    className={
                      activeAnalysis.status === 'empty' ? 'text-amber-600 dark:text-amber-400 font-medium' : ''
                    }
                  >
                    {activeAnalysis.summaryText}
                  </span>
                </>
              )}
            </p>
          </div>
          {onChangeTimeWindow && (
            <div
              role="group"
              aria-label="Mobile chart time window"
              className="flex lg:hidden items-center h-8 app-surface-subtle border app-border-frame rounded-[8px] p-0.5"
            >
              {ALL_TIME_WINDOWS.map((w) => {
                const info = windowAvailability[w];
                const isEmpty = info?.status === 'empty';
                const isPartial = info?.status === 'partial';
                return (
                  <button
                    key={w}
                    type="button"
                    aria-label={isEmpty ? `${w} (no data)` : isPartial ? `${w} (partial data)` : w}
                    onClick={() => onChangeTimeWindow(w)}
                    className={`inline-flex items-center gap-1 h-full px-2 text-xs font-medium tabular-nums rounded-[6px] transition-colors ${
                      timeWindow === w
                        ? 'app-surface border app-border-frame shadow-[var(--shadow-xs)] font-semibold'
                        : isEmpty
                          ? 'app-text-muted border border-transparent opacity-45'
                          : 'app-text-muted border border-transparent'
                    }`}
                  >
                    <span>{w}</span>
                    {isPartial && (
                      <span
                        className="w-1 h-1 rounded-full bg-amber-500"
                        aria-hidden="true"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
        <ThroughputChart
          analysis={activeAnalysis}
          fullHistory={snapshot.history}
          fullRollupHistory={snapshot.rollupHistory}
          unit={unit}
          timeFormat={timeFormat}
          theme={theme}
          longWindow={isLongWindow}
          height={250}
          onHoverPointChange={setHoveredGraphPoint}
          onInspectedRangeChange={setInspectedGraphRange}
        />
      </section>

      {/* Device to Destination Flow Diagram */}
      {featureVisibility.flows && (
        <section className="app-surface border rounded-[18px] p-4 sm:p-5">
          <div className="flex items-center justify-between gap-3 mb-2.5">
            <div className="min-w-0">
              <h2 className="font-display text-[14px] font-semibold">Flows</h2>
              <p
                data-testid="flows-sync-subtitle"
                className="text-xs app-text-muted mt-0.5 leading-4 h-4 truncate tabular-nums"
              >
                {flowsSubtitle}
              </p>
            </div>
            {featureVisibility.connections && (
              <button
                type="button"
                data-testid="inspect-connections-btn"
                onClick={onViewAllFlows}
                className="inline-flex items-center gap-1 text-xs font-medium app-text-secondary hover:text-[var(--text-primary)] transition-colors whitespace-nowrap"
              >
                <span>Inspect</span>
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>

          <ClientFlowDiagram
            links={resolvedFlows.links}
            sampleTimestamp={resolvedFlows.sampleTimestamp}
            mode={resolvedFlows.mode}
            emptyMessage={flowsEmptyMessage}
            unit={unit}
            theme={theme}
            onSelectFilter={onSelectFilter}
            onOpenHosts={onOpenHosts}
            onViewAllFlows={onViewAllFlows}
          />
        </section>
      )}

      {/* Internet Speed Test Panel */}
      {featureVisibility.speedTest && (
        <SpeedTestPanel
          status={snapshot.speedTestStatus || { state: 'idle', progressPct: 0 }}
          history={snapshot.speedTestHistory || []}
          ispName={snapshot.serverConfig.ispName}
          ispMaxDownMbps={snapshot.serverConfig.ispMaxDownMbps}
          ispMaxUpMbps={snapshot.serverConfig.ispMaxUpMbps}
          scheduleIntervalMin={snapshot.serverConfig.speedTestScheduleIntervalMin || 0}
          timeFormat={timeFormat}
          theme={theme}
          onRun={onRunSpeedTest || (async () => {})}
          onCancel={onCancelSpeedTest || (async () => {})}
          onClearHistory={onClearSpeedTestHistory || (async () => {})}
          onChangeSchedule={onUpdateSpeedTestSchedule || (async () => {})}
        />
      )}

      {/* Two-Column Summary: Top Devices & Top Destinations */}
      {(featureVisibility.topDevices || featureVisibility.topDestinations) && (
        <div
          className={`grid grid-cols-1 ${
            featureVisibility.topDevices && featureVisibility.topDestinations
              ? 'lg:grid-cols-2'
              : 'lg:grid-cols-1'
          } gap-4 items-stretch`}
        >
          {featureVisibility.topDevices && (
            <section className="app-surface border rounded-[18px] p-4 sm:p-5 flex flex-col">
              <div className="mb-3 flex items-center justify-between gap-2">
                <div>
                  <h2 className="font-display text-[14px] font-semibold">Top Devices</h2>
                  <p className="text-xs app-text-muted mt-0.5">
                    Local clients transferring the most bandwidth right now
                  </p>
                </div>
                <span className="lx-pill lx-pill-neutral">{topHosts.length}</span>
              </div>

              {topHosts.length === 0 ? (
                <div className="flex-1 flex items-center justify-center py-8 text-sm app-text-muted">
                  No active local devices detected yet.
                </div>
              ) : (
                <div className="divide-y app-border">
                  {topHosts.map((host) => (
                    <button
                      key={host.ip}
                      type="button"
                      onClick={() => onSelectHost(host)}
                      className="w-full h-[54px] py-0 px-2.5 -mx-2.5 rounded-[10px] app-row-hover transition-colors flex items-center justify-between gap-4 text-left overflow-hidden"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 leading-4">
                          <span className="text-[13.5px] font-medium truncate">{host.hostname}</span>
                          <span className="text-[11.5px] font-mono app-text-muted tabular-nums shrink-0">{host.ip}</span>
                        </div>
                        <div className="text-[11.5px] leading-4 app-text-muted mt-0.5 truncate">
                          {host.vendor} · {host.activeFlows} connections
                        </div>
                      </div>
                      <div className="text-right font-mono text-[11.5px] leading-4 font-medium tabular-nums shrink-0 min-w-[10ch]">
                        <div style={{ color: theme.rxColor }}>↓ {formatBandwidth(host.rxBps, unit)}</div>
                        <div className="app-text-muted">↑ {formatBandwidth(host.txBps, unit)}</div>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </section>
          )}

          {featureVisibility.topDestinations && (
            <section className="app-surface border rounded-[18px] p-4 sm:p-5 flex flex-col">
              <div className="mb-3 flex items-center justify-between gap-2">
                <div>
                  <h2 className="font-display text-[14px] font-semibold">Top Destinations</h2>
                  <p className="text-xs app-text-muted mt-0.5">
                    Internet services receiving the highest active traffic
                  </p>
                </div>
                <span className="lx-pill lx-pill-neutral">{topServices.length}</span>
              </div>

              {topServices.length === 0 ? (
                <div className="flex-1 flex items-center justify-center py-8 text-sm app-text-muted">
                  No destination services observed yet.
                </div>
              ) : (
                <div className="divide-y app-border">
                  {topServices.map((srv) => (
                    <button
                      key={srv.service}
                      type="button"
                      onClick={() => onSelectFilter(srv.service)}
                      className="w-full h-[54px] py-0 px-2.5 -mx-2.5 rounded-[10px] app-row-hover transition-colors flex items-center justify-between gap-4 text-left overflow-hidden"
                    >
                      <div className="min-w-0">
                        <div className="text-[13.5px] leading-4 font-medium truncate">{srv.service}</div>
                        <div className="text-[11.5px] leading-4 app-text-muted mt-0.5 truncate">
                          {srv.category} · {srv.flows} active connections · {formatBytes(srv.bytes)}
                        </div>
                      </div>
                      <div className="text-right font-mono text-[11.5px] leading-4 font-medium tabular-nums shrink-0 min-w-[9ch]">
                        {formatBandwidth(srv.bps, unit)}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </section>
          )}
        </div>
      )}
    </div>
  );
}

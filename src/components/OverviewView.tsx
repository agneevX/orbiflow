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

  const onlineClientsCount = snapshot.hosts.length;
  const activeClientsCount = snapshot.kpis.activeHosts;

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
    <div className="space-y-6">
      {/* KPI Cards: Download, Upload, Clients Online */}
      <section
        aria-label="Live internet speeds and clients online"
        data-testid="home-kpi-cards"
        className="grid grid-cols-1 sm:grid-cols-3 gap-4"
      >
        <div className="app-surface border rounded-2xl px-4 py-2.5 sm:px-4 sm:py-3 flex flex-col justify-between gap-1">
          <div className="flex items-center justify-between gap-2 text-xs app-text-muted">
            <span className="font-medium">Download</span>
            <ArrowDownRight className="h-3.5 w-3.5 shrink-0 app-text-muted" aria-hidden="true" />
          </div>
          <div
            data-testid="kpi-download-live"
            className="font-display text-lg sm:text-xl font-semibold tracking-tight leading-snug tabular-nums"
          >
            {formatMbpsAlways(snapshot.kpis.rxBps)}
          </div>
          <div
            data-testid="kpi-download-peak"
            className="text-[11px] app-text-muted tabular-nums truncate"
          >
            {timeWindow} peak:{' '}
            <span className="font-medium app-text-secondary">
              {formatMbpsAlways(windowPeaks.peakRxBps)}
            </span>
          </div>
        </div>

        <div className="app-surface border rounded-2xl px-4 py-2.5 sm:px-4 sm:py-3 flex flex-col justify-between gap-1">
          <div className="flex items-center justify-between gap-2 text-xs app-text-muted">
            <span className="font-medium">Upload</span>
            <ArrowUpRight className="h-3.5 w-3.5 shrink-0 app-text-muted" aria-hidden="true" />
          </div>
          <div
            data-testid="kpi-upload-live"
            className="font-display text-lg sm:text-xl font-semibold tracking-tight leading-snug tabular-nums"
          >
            {formatMbpsAlways(snapshot.kpis.txBps)}
          </div>
          <div
            data-testid="kpi-upload-peak"
            className="text-[11px] app-text-muted tabular-nums truncate"
          >
            {timeWindow} peak:{' '}
            <span className="font-medium app-text-secondary">
              {formatMbpsAlways(windowPeaks.peakTxBps)}
            </span>
          </div>
        </div>

        <button
          type="button"
          data-testid="kpi-clients-online-card"
          disabled={!featureVisibility.devices && !featureVisibility.trafficMap}
          onClick={() => {
            if (featureVisibility.devices || featureVisibility.trafficMap) onOpenHosts?.();
          }}
          className={`app-surface border rounded-2xl px-4 py-2.5 sm:px-4 sm:py-3 flex flex-col justify-between gap-1 text-left transition-colors ${
            featureVisibility.devices || featureVisibility.trafficMap
              ? 'app-row-hover cursor-pointer'
              : 'cursor-default'
          }`}
        >
          <div className="flex items-center justify-between gap-2 text-xs app-text-muted w-full">
            <span className="font-medium">Clients Online</span>
            <MonitorSmartphone className="h-3.5 w-3.5 shrink-0 app-text-muted" aria-hidden="true" />
          </div>
          <div
            data-testid="kpi-clients-online-count"
            className="font-display text-lg sm:text-xl font-semibold tracking-tight leading-snug tabular-nums"
          >
            {onlineClientsCount}
          </div>
          <div className="flex items-center justify-between gap-2 text-[11px] app-text-muted tabular-nums w-full min-w-0">
            <span className="truncate">
              <span className="font-medium app-text-secondary">{activeClientsCount}</span> active
            </span>
            <span className="shrink-0">
              {snapshot.kpis.activeFlows}{' '}
              {snapshot.kpis.activeFlows === 1 ? 'connection' : 'connections'}
            </span>
          </div>
        </button>
      </section>

      {/* Primary Focal Anchor: Throughput Chart */}
      <section className="app-surface border rounded-2xl p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div>
            <h2 className="font-display text-sm font-semibold">Throughput</h2>
            <p className="text-xs app-text-muted mt-0.5">
              Real-time download and upload throughput across the {timeWindow} window
              {activeAnalysis.status !== 'full' && (
                <>
                  {' · '}
                  <span
                    data-testid="window-coverage-note"
                    className={
                      activeAnalysis.status === 'empty' ? 'text-amber-500 font-medium' : ''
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
              className="flex lg:hidden items-center h-9 app-input border rounded-xl p-1"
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
                    className={`inline-flex items-center gap-1 h-full px-2 text-xs font-medium tabular-nums rounded-lg transition-colors ${
                      timeWindow === w
                        ? 'bg-sky-500/15 text-sky-500 font-semibold'
                        : isEmpty
                          ? 'app-text-muted opacity-45'
                          : 'app-text-muted'
                    }`}
                  >
                    <span>{w}</span>
                    {isEmpty && (
                      <span
                        className="w-1 h-1 rounded-full border border-current opacity-80"
                        aria-hidden="true"
                      />
                    )}
                    {isPartial && (
                      <span
                        className="w-1 h-1 rounded-full bg-amber-400/80"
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
        <section className="app-surface border rounded-2xl p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-2.5">
            <div>
              <h2 className="font-display text-sm font-semibold">Flows</h2>
              <p
                data-testid="flows-sync-subtitle"
                className="text-xs app-text-muted mt-0.5 tabular-nums"
              >
                {flowsSubtitle}
              </p>
            </div>
            {featureVisibility.connections && (
              <button
                type="button"
                data-testid="inspect-connections-btn"
                onClick={onViewAllFlows}
                className="inline-flex items-center gap-1 text-xs font-medium text-sky-500 hover:text-sky-400 transition-colors whitespace-nowrap"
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
          />
        </section>
      )}

      {/* Compact Internet Speed Test Panel */}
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

      {/* Compact Two-Column Summary: Top Devices & Top Destinations */}
      {(featureVisibility.topDevices || featureVisibility.topDestinations) && (
        <div
          className={`grid grid-cols-1 ${
            featureVisibility.topDevices && featureVisibility.topDestinations
              ? 'lg:grid-cols-2'
              : 'lg:grid-cols-1'
          } gap-6 items-stretch`}
        >
          {featureVisibility.topDevices && (
            <section className="app-surface border rounded-2xl p-4 sm:p-5 flex flex-col">
              <div className="mb-3">
                <h2 className="font-display text-sm font-semibold">Top Devices</h2>
                <p className="text-xs app-text-muted mt-0.5">
                  Local clients transferring the most bandwidth right now
                </p>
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
                      className="w-full h-[52px] py-0 px-2.5 -mx-2.5 rounded-xl app-row-hover transition-colors flex items-center justify-between gap-4 text-left overflow-hidden"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 leading-4">
                          <span className="text-sm font-medium truncate">{host.hostname}</span>
                          <span className="text-xs app-text-muted tabular-nums shrink-0">{host.ip}</span>
                        </div>
                        <div className="text-xs leading-4 app-text-muted mt-0.5 truncate">
                          {host.vendor} · {host.activeFlows} connections
                        </div>
                      </div>
                      <div className="text-right text-xs leading-4 font-medium tabular-nums shrink-0">
                        <div>{formatBandwidth(host.rxBps, unit)} ↓</div>
                        <div className="app-text-muted">{formatBandwidth(host.txBps, unit)} ↑</div>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </section>
          )}

          {featureVisibility.topDestinations && (
            <section className="app-surface border rounded-2xl p-4 sm:p-5 flex flex-col">
              <div className="mb-3">
                <h2 className="font-display text-sm font-semibold">Top Destinations</h2>
                <p className="text-xs app-text-muted mt-0.5">
                  Internet services receiving the highest active traffic
                </p>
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
                      className="w-full h-[52px] py-0 px-2.5 -mx-2.5 rounded-xl app-row-hover transition-colors flex items-center justify-between gap-4 text-left overflow-hidden"
                    >
                      <div className="min-w-0">
                        <div className="text-sm leading-4 font-medium truncate">{srv.service}</div>
                        <div className="text-xs leading-4 app-text-muted mt-0.5 truncate">
                          {srv.category} · {srv.flows} active connections · {formatBytes(srv.bytes)}
                        </div>
                      </div>
                      <div className="text-xs leading-4 font-medium tabular-nums shrink-0">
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

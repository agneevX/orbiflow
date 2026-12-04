import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Gauge,
  History,
  Loader2,
  Play,
  Square,
  Trash2,
} from 'lucide-react';
import type {
  SpeedTestPhase,
  SpeedTestResult,
  SpeedTestStatus,
  TimeFormat,
} from '../types/telemetry';
import type { ThemePalette } from '../lib/themes';
import { formatTimestamp } from '../lib/formatters';

interface SpeedTestPanelProps {
  status: SpeedTestStatus;
  history: SpeedTestResult[];
  ispName: string;
  ispMaxDownMbps: number;
  ispMaxUpMbps: number;
  scheduleIntervalMin: number;
  timeFormat: TimeFormat;
  theme: ThemePalette;
  onRun: () => Promise<void>;
  onCancel: () => Promise<void>;
  onClearHistory: () => Promise<void>;
  onChangeSchedule: (intervalMin: number) => Promise<void>;
}

const SCHEDULE_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 0, label: 'Schedule: Off' },
  { value: 60, label: 'Every 1h' },
  { value: 360, label: 'Every 6h' },
  { value: 720, label: 'Every 12h' },
  { value: 1440, label: 'Every 24h' },
];

const PHASES: Array<{ id: SpeedTestPhase; label: string }> = [
  { id: 'latency', label: 'Latency' },
  { id: 'download', label: 'Download' },
  { id: 'upload', label: 'Upload' },
];

function classifyPlanDelivery(pct: number): {
  label: 'Nominal' | 'Below Plan' | 'Degraded';
  textClass: string;
  barClass: string;
} {
  if (pct >= 80) {
    return {
      label: 'Nominal',
      textClass: 'text-emerald-500',
      barClass: 'bg-emerald-500',
    };
  }
  if (pct >= 50) {
    return {
      label: 'Below Plan',
      textClass: 'text-amber-500',
      barClass: 'bg-amber-500',
    };
  }
  return {
    label: 'Degraded',
    textClass: 'text-rose-500',
    barClass: 'bg-rose-500',
  };
}

function formatMbpsReadout(mbps: number): string {
  if (!Number.isFinite(mbps)) return '0 Mbps';
  if (mbps >= 100) return `${Math.round(mbps)} Mbps`;
  return `${mbps.toFixed(1)} Mbps`;
}

function formatScheduleCountdown(nextRunAt: number | undefined, timeFormat: TimeFormat): string | null {
  if (!nextRunAt || !Number.isFinite(nextRunAt)) return null;
  const deltaMin = Math.round((nextRunAt - Date.now()) / 60_000);
  if (deltaMin <= 1) return 'Next run due soon';
  if (deltaMin < 60) return `Next in ${deltaMin}m`;
  return `Next ${formatTimestamp(nextRunAt, false, false, timeFormat)}`;
}

export function SpeedTestPanel({
  status,
  history,
  ispName,
  ispMaxDownMbps,
  ispMaxUpMbps,
  scheduleIntervalMin,
  timeFormat,
  theme,
  onRun,
  onCancel,
  onClearHistory,
  onChangeSchedule,
}: SpeedTestPanelProps) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<'run' | 'cancel' | 'clear' | 'schedule' | null>(null);

  const isRunning = status.state === 'running';
  const latest = history[0] ?? null;

  const activeDownPct = useMemo(() => {
    if (!latest) return 0;
    const plan = Math.max(1, ispMaxDownMbps || latest.ispMaxDownMbps || 1000);
    return Math.round((latest.downloadMbps / plan) * 100);
  }, [latest, ispMaxDownMbps]);

  const activeUpPct = useMemo(() => {
    if (!latest) return 0;
    const plan = Math.max(1, ispMaxUpMbps || latest.ispMaxUpMbps || 200);
    return Math.round((latest.uploadMbps / plan) * 100);
  }, [latest, ispMaxUpMbps]);

  const downTier = classifyPlanDelivery(activeDownPct);
  const upTier = classifyPlanDelivery(activeUpPct);
  const nextRunText =
    scheduleIntervalMin > 0 ? formatScheduleCountdown(status.nextScheduledRunAt, timeFormat) : null;

  // Compact trend sparkline data (chronological oldest -> newest, up to 20 runs)
  const sparkPoints = useMemo(() => {
    if (history.length < 2) return null;
    const ordered = history.slice(0, 20).reverse();
    const maxMbps = Math.max(
      10,
      ispMaxDownMbps || 0,
      ...ordered.map((r) => Math.max(r.downloadMbps, r.uploadMbps))
    );
    const width = 260;
    const height = 40;
    const padX = 4;
    const padY = 4;
    const usableW = width - padX * 2;
    const usableH = height - padY * 2;
    const toCoords = (vals: number[]) =>
      vals
        .map((v, idx) => {
          const x =
            ordered.length === 1
              ? padX + usableW / 2
              : padX + (idx / (ordered.length - 1)) * usableW;
          const y = padY + usableH - (Math.min(maxMbps, Math.max(0, v)) / maxMbps) * usableH;
          return `${x.toFixed(1)},${y.toFixed(1)}`;
        })
        .join(' ');
    return {
      width,
      height,
      downPolyline: toCoords(ordered.map((r) => r.downloadMbps)),
      upPolyline: toCoords(ordered.map((r) => r.uploadMbps)),
    };
  }, [history, ispMaxDownMbps]);

  const handleRun = async () => {
    setPendingAction('run');
    try {
      await onRun();
    } finally {
      setPendingAction(null);
    }
  };

  const handleCancel = async () => {
    setPendingAction('cancel');
    try {
      await onCancel();
    } finally {
      setPendingAction(null);
    }
  };

  const handleClear = async () => {
    setPendingAction('clear');
    try {
      await onClearHistory();
      setHistoryOpen(false);
    } finally {
      setPendingAction(null);
    }
  };

  const handleScheduleChange = async (val: number) => {
    setPendingAction('schedule');
    try {
      await onChangeSchedule(val);
    } finally {
      setPendingAction(null);
    }
  };

  return (
    <section
      aria-label="Internet Speed Test"
      data-testid="speed-test-panel"
      className="app-surface border rounded-2xl overflow-hidden"
    >
      {/* Compact Header & Action Strip */}
      <div className="px-4 sm:px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 border-b app-border">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Gauge className="h-4 w-4 text-sky-500 shrink-0" aria-hidden="true" />
            <h2 className="font-display text-sm font-semibold">Internet Speed Test</h2>
          </div>
          <p
            data-testid="speed-test-subtitle"
            className="text-xs app-text-muted mt-0.5 tabular-nums truncate"
          >
            {isRunning ? (
              <>
                Testing via Cloudflare HTTP
                {status.serverLocation ? ` · ${status.serverLocation}` : ''}
                {status.trigger === 'scheduled' ? ' · Scheduled' : ''}
              </>
            ) : latest ? (
              <>
                {formatTimestamp(latest.timestamp, false, false, timeFormat)}
                {latest.serverLocation ? ` · ${latest.serverLocation}` : ''}
                {' · '}
                {latest.trigger === 'scheduled' ? 'Scheduled' : 'Manual'}
                {nextRunText ? ` · ${nextRunText}` : ''}
              </>
            ) : (
              <>
                Cloudflare HTTP benchmark vs {ispName || 'ISP'} plan ({ispMaxDownMbps} / {ispMaxUpMbps} Mbps)
                {nextRunText ? ` · ${nextRunText}` : ''}
              </>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Clock
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 app-text-muted"
              aria-hidden="true"
            />
            <select
              aria-label="Automatic speed test schedule"
              data-testid="speed-test-schedule-select"
              value={scheduleIntervalMin}
              disabled={pendingAction === 'schedule'}
              onChange={(e) => void handleScheduleChange(Number(e.target.value) || 0)}
              className="h-8 appearance-none app-input border rounded-xl pl-8 pr-7 text-xs font-medium focus:outline-none focus:border-sky-500 cursor-pointer whitespace-nowrap"
            >
              {SCHEDULE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <ChevronDown
              className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 h-3.5 w-3.5 app-text-muted"
              aria-hidden="true"
            />
          </div>

          {history.length > 0 && (
            <button
              type="button"
              data-testid="speed-test-history-toggle"
              aria-expanded={historyOpen}
              onClick={() => setHistoryOpen((v) => !v)}
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-xl border app-border app-row-hover text-xs font-medium whitespace-nowrap transition-colors tabular-nums"
            >
              <History className="h-3.5 w-3.5 app-text-muted" aria-hidden="true" />
              <span>History ({history.length})</span>
              {historyOpen ? (
                <ChevronUp className="h-3.5 w-3.5 app-text-muted" aria-hidden="true" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 app-text-muted" aria-hidden="true" />
              )}
            </button>
          )}

          {isRunning ? (
            <button
              type="button"
              data-testid="speed-test-cancel-btn"
              disabled={pendingAction === 'cancel'}
              onClick={() => void handleCancel()}
              className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-xl border app-border app-row-hover text-xs font-semibold whitespace-nowrap transition-colors"
            >
              {pendingAction === 'cancel' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Square className="h-3 w-3 text-rose-500" aria-hidden="true" />
              )}
              <span>Cancel</span>
            </button>
          ) : (
            <button
              type="button"
              data-testid="speed-test-run-btn"
              disabled={pendingAction === 'run'}
              onClick={() => void handleRun()}
              className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-xl app-btn-primary disabled:opacity-60 text-xs font-semibold whitespace-nowrap transition-colors"
            >
              {pendingAction === 'run' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>Run Speed Test</span>
            </button>
          )}
        </div>
      </div>

      {/* Active Running Progress Strip */}
      {isRunning && (
        <div
          data-testid="speed-test-progress"
          className="px-4 sm:px-5 py-3 border-b app-border space-y-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-3">
              {PHASES.map((step, idx) => {
                const activeIdx = PHASES.findIndex((p) => p.id === (status.phase || 'latency'));
                const isDone = idx < activeIdx;
                const isActive = idx === activeIdx;
                return (
                  <span
                    key={step.id}
                    className={`inline-flex items-center gap-1.5 font-medium ${
                      isActive
                        ? 'text-sky-500'
                        : isDone
                          ? 'text-emerald-500'
                          : 'app-text-muted opacity-60'
                    }`}
                  >
                    {isActive ? (
                      <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                    ) : isDone ? (
                      <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                    ) : (
                      <span className="h-1.5 w-1.5 rounded-full bg-current opacity-50" />
                    )}
                    <span>{step.label}</span>
                  </span>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-3 font-mono text-xs tabular-nums app-text-secondary">
              {status.livePingMs !== undefined && <span>Ping {status.livePingMs} ms</span>}
              {status.liveDownloadMbps !== undefined && (
                <span>↓ {formatMbpsReadout(status.liveDownloadMbps)}</span>
              )}
              {status.liveUploadMbps !== undefined && (
                <span>↑ {formatMbpsReadout(status.liveUploadMbps)}</span>
              )}
              <span className="app-text-muted">{status.progressPct}%</span>
            </div>
          </div>

          <div className="h-1.5 w-full rounded-full bg-sky-500/15 overflow-hidden">
            <div
              className="h-full bg-sky-500 rounded-full transition-all duration-200"
              style={{ width: `${Math.max(4, status.progressPct)}%` }}
            />
          </div>
        </div>
      )}

      {/* Error Banner (non-destructive; keeps last successful metrics visible below) */}
      {status.state === 'error' && status.lastError && (
        <div
          role="alert"
          data-testid="speed-test-error"
          className="px-4 sm:px-5 py-2.5 border-b app-border flex flex-wrap items-center justify-between gap-2 text-xs text-rose-500"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{status.lastError}</span>
          </div>
          <button
            type="button"
            onClick={() => void handleRun()}
            className="text-xs font-semibold text-sky-500 hover:text-sky-400 whitespace-nowrap"
          >
            Retry
          </button>
        </div>
      )}

      {/* Compact Latest Result + ISP Plan Comparison */}
      {latest ? (
        <div
          data-testid="speed-test-latest"
          className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 sm:divide-x app-border"
        >
          {/* Download */}
          <div className="px-4 sm:px-5 py-3.5 space-y-1.5">
            <div className="flex items-center justify-between gap-2 text-xs app-text-muted">
              <span className="font-medium">Download</span>
              <ArrowDownRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            </div>
            <div
              data-testid="speed-test-down-value"
              className="font-display text-lg font-semibold tracking-tight tabular-nums"
            >
              {formatMbpsReadout(latest.downloadMbps)}
            </div>
            <div className="space-y-1">
              <div className="h-1 w-full rounded-full bg-slate-500/15 overflow-hidden">
                <div
                  className={`h-full rounded-full ${downTier.barClass}`}
                  style={{ width: `${Math.min(100, Math.max(4, activeDownPct))}%` }}
                />
              </div>
              <div className="flex items-center justify-between gap-1 text-[11px] tabular-nums">
                <span className="app-text-muted truncate">
                  {activeDownPct}% of {ispMaxDownMbps} Mbps plan
                </span>
                <span className={`font-medium shrink-0 ${downTier.textClass}`}>
                  {downTier.label}
                </span>
              </div>
            </div>
          </div>

          {/* Upload */}
          <div className="px-4 sm:px-5 py-3.5 space-y-1.5">
            <div className="flex items-center justify-between gap-2 text-xs app-text-muted">
              <span className="font-medium">Upload</span>
              <ArrowUpRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            </div>
            <div
              data-testid="speed-test-up-value"
              className="font-display text-lg font-semibold tracking-tight tabular-nums"
            >
              {formatMbpsReadout(latest.uploadMbps)}
            </div>
            <div className="space-y-1">
              <div className="h-1 w-full rounded-full bg-slate-500/15 overflow-hidden">
                <div
                  className={`h-full rounded-full ${upTier.barClass}`}
                  style={{ width: `${Math.min(100, Math.max(4, activeUpPct))}%` }}
                />
              </div>
              <div className="flex items-center justify-between gap-1 text-[11px] tabular-nums">
                <span className="app-text-muted truncate">
                  {activeUpPct}% of {ispMaxUpMbps} Mbps plan
                </span>
                <span className={`font-medium shrink-0 ${upTier.textClass}`}>
                  {upTier.label}
                </span>
              </div>
            </div>
          </div>

          {/* Latency */}
          <div className="px-4 sm:px-5 py-3.5 flex flex-col justify-between gap-1">
            <div className="text-xs font-medium app-text-muted">Latency (Ping)</div>
            <div
              data-testid="speed-test-ping-value"
              className="font-display text-lg font-semibold tracking-tight tabular-nums"
            >
              {latest.pingMs} ms
            </div>
            <div className="text-[11px] app-text-muted">Unloaded HTTP RTT</div>
          </div>

          {/* Jitter */}
          <div className="px-4 sm:px-5 py-3.5 flex flex-col justify-between gap-1">
            <div className="text-xs font-medium app-text-muted">Jitter</div>
            <div
              data-testid="speed-test-jitter-value"
              className="font-display text-lg font-semibold tracking-tight tabular-nums"
            >
              {latest.jitterMs} ms
            </div>
            <div className="text-[11px] app-text-muted">Consecutive RTT variance</div>
          </div>
        </div>
      ) : (
        !isRunning && (
          <div className="px-4 sm:px-5 py-4 flex flex-wrap items-center justify-between gap-2 text-xs app-text-muted">
            <span>
              No speed tests recorded yet. Measures real WAN throughput directly from the OrbiFlow
              server via Cloudflare HTTP.
            </span>
            <span className="font-mono tabular-nums">
              Plan baseline: ↓ {ispMaxDownMbps} / ↑ {ispMaxUpMbps} Mbps
            </span>
          </div>
        )
      )}

      {/* Collapsible History Drawer */}
      {historyOpen && history.length > 0 && (
        <div
          data-testid="speed-test-history-drawer"
          className="border-t app-border divide-y app-border"
        >
          <div className="px-4 sm:px-5 py-2.5 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-4 min-w-0">
              <span className="text-xs font-semibold">Recent Results ({history.length})</span>
              {sparkPoints && (
                <div className="hidden sm:flex items-center gap-2">
                  <svg
                    width={sparkPoints.width}
                    height={sparkPoints.height}
                    viewBox={`0 0 ${sparkPoints.width} ${sparkPoints.height}`}
                    aria-label="Speed test trend chart"
                    className="overflow-visible"
                  >
                    <polyline
                      fill="none"
                      stroke={theme.rxColor}
                      strokeWidth="1.75"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      points={sparkPoints.downPolyline}
                    />
                    <polyline
                      fill="none"
                      stroke={theme.txColor}
                      strokeWidth="1.5"
                      strokeDasharray="3 2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      points={sparkPoints.upPolyline}
                    />
                  </svg>
                  <span className="text-[11px] app-text-muted whitespace-nowrap">
                    Solid ↓ · Dashed ↑
                  </span>
                </div>
              )}
            </div>

            <button
              type="button"
              data-testid="speed-test-clear-history-btn"
              disabled={pendingAction === 'clear'}
              onClick={() => void handleClear()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl border app-border app-row-hover text-xs font-medium whitespace-nowrap transition-colors"
            >
              <Trash2 className="h-3 w-3 app-text-muted" aria-hidden="true" />
              <span>Clear History</span>
            </button>
          </div>

          <div className="overflow-x-auto max-h-64">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b app-border text-[11px] app-text-muted">
                  <th className="py-2 px-4 sm:px-5 font-medium">Time</th>
                  <th className="py-2 px-3 font-medium">Download</th>
                  <th className="py-2 px-3 font-medium">Upload</th>
                  <th className="py-2 px-3 font-medium">Ping / Jitter</th>
                  <th className="py-2 px-3 font-medium">Server</th>
                  <th className="py-2 px-4 sm:px-5 font-medium text-right">Trigger</th>
                </tr>
              </thead>
              <tbody className="divide-y app-border tabular-nums">
                {history.map((item) => (
                  <tr key={item.id} className="h-10 app-row-hover transition-colors">
                    <td className="py-2 px-4 sm:px-5 whitespace-nowrap">
                      {formatTimestamp(item.timestamp, false, false, timeFormat)}
                    </td>
                    <td className="py-2 px-3 whitespace-nowrap font-medium">
                      {formatMbpsReadout(item.downloadMbps)}{' '}
                      <span className="app-text-muted font-normal">({item.downPlanPct}%)</span>
                    </td>
                    <td className="py-2 px-3 whitespace-nowrap font-medium">
                      {formatMbpsReadout(item.uploadMbps)}{' '}
                      <span className="app-text-muted font-normal">({item.upPlanPct}%)</span>
                    </td>
                    <td className="py-2 px-3 whitespace-nowrap app-text-secondary">
                      {item.pingMs} ms / {item.jitterMs} ms
                    </td>
                    <td className="py-2 px-3 whitespace-nowrap app-text-muted">
                      {item.serverLocation || 'Cloudflare'}
                    </td>
                    <td className="py-2 px-4 sm:px-5 whitespace-nowrap text-right app-text-muted">
                      {item.trigger === 'scheduled' ? 'Scheduled' : 'Manual'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}

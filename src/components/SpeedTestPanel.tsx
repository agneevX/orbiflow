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
  SpeedTestMode,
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
  onRun: (mode?: SpeedTestMode) => Promise<void>;
  onCancel: () => Promise<void>;
  onClearHistory: () => Promise<void>;
  onChangeSchedule: (intervalMin: number) => Promise<void>;
}

const SPEED_TEST_MODE_STORAGE_KEY = 'orbiflow:speedTestMode';

const MODE_OPTIONS: Array<{ value: SpeedTestMode; label: string; title: string }> = [
  { value: 'both', label: 'Both', title: 'Run both adaptive multi-stream (8–16x) and single-stream (1x) tests' },
  { value: 'multi', label: 'Multi', title: 'Run adaptive multi-stream (8–16x) throughput test only' },
  { value: 'single', label: 'Single', title: 'Run single-stream (1x) throughput test only' },
];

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

function loadInitialMode(): SpeedTestMode {
  if (typeof window === 'undefined') return 'both';
  try {
    const saved = window.localStorage.getItem(SPEED_TEST_MODE_STORAGE_KEY);
    if (saved === 'both' || saved === 'multi' || saved === 'single') return saved;
  } catch {
    // ignore storage errors
  }
  return 'both';
}

function formatModeLabel(mode: SpeedTestMode | undefined, multiStreams?: number): string {
  const streams = multiStreams && multiStreams > 1 ? multiStreams : 8;
  if (mode === 'single') return 'Single (1x)';
  if (mode === 'multi') return `Multi (${streams}x)`;
  if (mode === 'both') return `Multi (${streams}x) + Single`;
  return 'Multi';
}

function formatModeShort(mode: SpeedTestMode | undefined): string {
  if (mode === 'single') return 'Single';
  if (mode === 'multi') return 'Multi';
  if (mode === 'both') return 'Both';
  return 'Multi';
}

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
  return `Next ${formatTimestamp(nextRunAt, true, false, timeFormat)}`;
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
  const [selectedMode, setSelectedMode] = useState<SpeedTestMode>(loadInitialMode);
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

  const handleSelectMode = (mode: SpeedTestMode) => {
    setSelectedMode(mode);
    try {
      window.localStorage.setItem(SPEED_TEST_MODE_STORAGE_KEY, mode);
    } catch {
      // ignore storage errors
    }
  };

  const handleRun = async () => {
    setPendingAction('run');
    try {
      await onRun(selectedMode);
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

  const runningMode = status.mode ?? selectedMode;
  const runningMultiStreams =
    status.multiStreams && status.multiStreams > 1 ? status.multiStreams : 8;
  const activeStreamSuffix =
    status.activeStreamMode === 'single'
      ? ' · 1x'
      : status.activeStreamMode === 'multi'
        ? ` · ${runningMultiStreams}x`
        : '';

  const latestStreamsLabel =
    latest?.mode === 'single'
      ? '1x'
      : `${latest?.multiStreams && latest.multiStreams > 1 ? latest.multiStreams : 8}x`;

  return (
    <section
      aria-label="Internet Speed Test"
      data-testid="speed-test-panel"
      className="app-surface border rounded-[18px] overflow-hidden"
    >
      {/* Compact Header & Action Strip */}
      <div className="px-4 sm:px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 border-b app-border">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Gauge className="h-4 w-4 app-text-secondary shrink-0" aria-hidden="true" />
            <h2 className="font-display text-[14px] font-semibold">Internet Speed Test</h2>
          </div>
          <p
            data-testid="speed-test-subtitle"
            className="text-xs app-text-muted mt-0.5 tabular-nums truncate"
          >
            {isRunning ? (
              <>
                Testing via Cloudflare ({formatModeLabel(runningMode, status.multiStreams)})
                {status.serverLocation ? ` · ${status.serverLocation}` : ''}
                {status.trigger === 'scheduled' ? ' · Scheduled' : ''}
              </>
            ) : latest ? (
              <>
                {formatTimestamp(latest.timestamp, true, false, timeFormat)}
                {latest.serverLocation ? ` · ${latest.serverLocation}` : ''}
                {' · '}
                {formatModeLabel(latest.mode, latest.multiStreams)}
                {' · '}
                {latest.trigger === 'scheduled' ? 'Scheduled' : 'Manual'}
                {nextRunText ? ` · ${nextRunText}` : ''}
              </>
            ) : (
              <>
                Cloudflare benchmark vs {ispName || 'ISP'} plan ({ispMaxDownMbps} / {ispMaxUpMbps} Mbps)
                {nextRunText ? ` · ${nextRunText}` : ''}
              </>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Stream Mode Segmented Control */}
          <div
            role="group"
            aria-label="Speed test stream mode"
            data-testid="speed-test-mode-group"
            className="inline-flex items-center h-8 app-surface-subtle border app-border-frame rounded-[8px] p-0.5"
          >
            {MODE_OPTIONS.map((opt) => {
              const active = selectedMode === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  title={opt.title}
                  aria-pressed={active}
                  disabled={isRunning}
                  data-testid={`speed-test-mode-${opt.value}`}
                  onClick={() => handleSelectMode(opt.value)}
                  className={`h-full px-2.5 text-xs font-medium rounded-[6px] transition-colors whitespace-nowrap disabled:opacity-55 ${
                    active
                      ? 'app-surface border app-border-frame shadow-[var(--shadow-xs)] font-semibold'
                      : 'app-text-muted border border-transparent hover:text-[var(--text-primary)]'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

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
              className="h-8 appearance-none app-input border rounded-[8px] pl-8 pr-7 text-xs font-medium focus:outline-none cursor-pointer whitespace-nowrap"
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
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border app-border app-row-hover text-xs font-medium whitespace-nowrap transition-colors tabular-nums"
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
              className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-lg border app-border app-row-hover text-xs font-semibold whitespace-nowrap transition-colors"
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
              className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-lg app-btn-primary disabled:opacity-60 text-xs font-semibold whitespace-nowrap transition-colors"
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
                const phaseLabel =
                  isActive && step.id !== 'latency' && activeStreamSuffix
                    ? `${step.label}${activeStreamSuffix}`
                    : step.label;
                return (
                  <span
                    key={step.id}
                    className={`inline-flex items-center gap-1.5 font-medium ${
                      isActive
                        ? 'app-text-strong font-semibold'
                        : isDone
                          ? 'text-emerald-600 dark:text-emerald-400'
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
                    <span>{phaseLabel}</span>
                  </span>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-3 font-mono text-xs tabular-nums app-text-secondary">
              {status.livePingMs !== undefined && (
                <span>
                  Ping {status.livePingMs} ms
                  {status.liveJitterMs !== undefined ? ` / ±${status.liveJitterMs} ms` : ''}
                </span>
              )}
              {status.liveDownloadMbps !== undefined && (
                <span>
                  ↓ {runningMode === 'single' ? '1x ' : runningMode === 'both' ? `${runningMultiStreams}x ` : ''}
                  {formatMbpsReadout(status.liveDownloadMbps)}
                </span>
              )}
              {status.liveSingleDownloadMbps !== undefined && runningMode === 'both' && (
                <span className="app-text-muted">
                  1x {formatMbpsReadout(status.liveSingleDownloadMbps)}
                </span>
              )}
              {status.liveUploadMbps !== undefined && (
                <span>
                  ↑ {runningMode === 'single' ? '1x ' : runningMode === 'both' ? `${runningMultiStreams}x ` : ''}
                  {formatMbpsReadout(status.liveUploadMbps)}
                </span>
              )}
              {status.liveSingleUploadMbps !== undefined && runningMode === 'both' && (
                <span className="app-text-muted">
                  1x {formatMbpsReadout(status.liveSingleUploadMbps)}
                </span>
              )}
              <span className="app-text-muted">{status.progressPct}%</span>
            </div>
          </div>

          <div className="h-[5px] w-full rounded-full app-bar-track overflow-hidden">
            <div
              className="h-full rounded-full transition-all duration-200"
              style={{
                width: `${Math.max(4, status.progressPct)}%`,
                backgroundColor: theme.rxColor,
              }}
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
            className="text-xs font-semibold app-text-strong hover:underline whitespace-nowrap"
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
              <span className="font-medium">
                Download{latest.mode ? ` · ${latestStreamsLabel}` : ''}
              </span>
              <ArrowDownRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            </div>
            <div>
              <div
                data-testid="speed-test-down-value"
                className="font-display text-[20px] font-bold tracking-[-0.025em] tabular-nums"
              >
                {formatMbpsReadout(latest.downloadMbps)}
              </div>
              {latest.mode === 'both' && latest.singleDownloadMbps !== undefined && (
                <div
                  data-testid="speed-test-single-down-value"
                  className="text-[11px] font-mono tabular-nums app-text-secondary mt-0.5"
                >
                  Single (1x): {formatMbpsReadout(latest.singleDownloadMbps)}
                </div>
              )}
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
              <span className="font-medium">
                Upload{latest.mode ? ` · ${latestStreamsLabel}` : ''}
              </span>
              <ArrowUpRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            </div>
            <div>
              <div
                data-testid="speed-test-up-value"
                className="font-display text-[20px] font-bold tracking-[-0.025em] tabular-nums"
              >
                {formatMbpsReadout(latest.uploadMbps)}
              </div>
              {latest.mode === 'both' && latest.singleUploadMbps !== undefined && (
                <div
                  data-testid="speed-test-single-up-value"
                  className="text-[11px] font-mono tabular-nums app-text-secondary mt-0.5"
                >
                  Single (1x): {formatMbpsReadout(latest.singleUploadMbps)}
                </div>
              )}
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
              className="font-display text-[20px] font-bold tracking-[-0.025em] tabular-nums"
            >
              {latest.pingMs} ms
            </div>
            <div className="text-[11px] app-text-muted">Unloaded TCP RTT</div>
          </div>

          {/* Jitter */}
          <div className="px-4 sm:px-5 py-3.5 flex flex-col justify-between gap-1">
            <div className="text-xs font-medium app-text-muted">Jitter</div>
            <div
              data-testid="speed-test-jitter-value"
              className="font-display text-[20px] font-bold tracking-[-0.025em] tabular-nums"
            >
              {latest.jitterMs} ms
            </div>
            <div className="text-[11px] app-text-muted">TCP RTT variance</div>
          </div>
        </div>
      ) : (
        !isRunning && (
          <div className="px-4 sm:px-5 py-4 flex flex-wrap items-center justify-between gap-2 text-xs app-text-muted">
            <span>
              No speed tests recorded yet. Measures multi-stream and single-stream WAN throughput
              and TCP latency via Cloudflare.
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
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border app-border app-row-hover text-xs font-medium whitespace-nowrap transition-colors"
            >
              <Trash2 className="h-3 w-3 app-text-muted" aria-hidden="true" />
              <span>Clear History</span>
            </button>
          </div>

          <div className="stable-scroll-table overflow-x-auto max-h-64">
            <table className="w-full text-left border-collapse text-xs">
              <thead className="sticky top-0 z-10 app-surface-subtle">
                <tr className="border-b app-border-frame text-[11px] app-text-muted">
                  <th className="py-2 px-4 sm:px-5 font-medium">Time</th>
                  <th className="py-2 px-3 font-medium">Mode</th>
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
                      {formatTimestamp(item.timestamp, true, false, timeFormat)}
                    </td>
                    <td className="py-2 px-3 whitespace-nowrap app-text-muted">
                      {formatModeShort(item.mode)}
                    </td>
                    <td className="py-2 px-3 whitespace-nowrap font-medium">
                      <span>{formatMbpsReadout(item.downloadMbps)}</span>{' '}
                      <span className="app-text-muted font-normal">({item.downPlanPct}%)</span>
                      {item.mode === 'both' && item.singleDownloadMbps !== undefined && (
                        <span className="app-text-muted font-normal ml-1.5">
                          · 1x {formatMbpsReadout(item.singleDownloadMbps)}
                        </span>
                      )}
                    </td>
                    <td className="py-2 px-3 whitespace-nowrap font-medium">
                      <span>{formatMbpsReadout(item.uploadMbps)}</span>{' '}
                      <span className="app-text-muted font-normal">({item.upPlanPct}%)</span>
                      {item.mode === 'both' && item.singleUploadMbps !== undefined && (
                        <span className="app-text-muted font-normal ml-1.5">
                          · 1x {formatMbpsReadout(item.singleUploadMbps)}
                        </span>
                      )}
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

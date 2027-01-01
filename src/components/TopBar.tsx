import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  Bell,
  Check,
  Home,
  Menu,
  Network,
  Pause,
  Play,
  Router,
  Search,
  Sliders,
  Waypoints,
} from 'lucide-react';
import type { NavTab } from './Sidebar';
import type { BandwidthUnit, ProbeStatus, ServerConfig, TimeWindow } from '../types/telemetry';
import { ALL_TIME_WINDOWS, type TimeWindowAnalysis } from '../lib/timeWindowUtils';
import { computeIspUtilization } from '../lib/topology';
import { computePerceivedRouterLoadPct, formatBandwidth } from '../lib/formatters';
import type { ThemePalette } from '../lib/themes';

interface TopBarProps {
  activeTab: NavTab;
  timeWindow: TimeWindow;
  onChangeTimeWindow: (w: TimeWindow) => void;
  windowAvailability?: Record<TimeWindow, TimeWindowAnalysis>;
  paused: boolean;
  onTogglePause: () => void;
  onOpenMobileMenu: () => void;
  onOpenCommandPalette: () => void;
  rxBps: number;
  txBps: number;
  probe: ProbeStatus;
  unit: BandwidthUnit;
  theme: ThemePalette;
  serverConfig: ServerConfig;
  onSaveSettings: (cfg: Partial<ServerConfig>) => Promise<void>;
}

const TAB_META: Record<NavTab, { title: string; parent?: string; icon: typeof Home }> = {
  overview: { title: 'Home', icon: Home },
  flows: { title: 'Connections', parent: 'Traffic', icon: ArrowLeftRight },
  hosts: { title: 'Devices', parent: 'Traffic', icon: Network },
  map: { title: 'Network Map', parent: 'Traffic', icon: Waypoints },
  alerts: { title: 'Alerts', parent: 'System', icon: Bell },
  setup: { title: 'Routers & Agent', parent: 'System', icon: Router },
  settings: { title: 'Settings', parent: 'System', icon: Sliders },
};

const PAUSABLE_TABS = new Set<NavTab>(['overview', 'flows', 'hosts', 'map']);

export function TopBar({
  activeTab,
  timeWindow,
  onChangeTimeWindow,
  windowAvailability,
  paused,
  onTogglePause,
  onOpenMobileMenu,
  onOpenCommandPalette,
  rxBps,
  txBps,
  probe,
  unit,
  theme,
  serverConfig,
  onSaveSettings,
}: TopBarProps) {
  const showPauseButton = PAUSABLE_TABS.has(activeTab);
  const meta = TAB_META[activeTab];
  const PageIcon = meta.icon;

  const util = computeIspUtilization(
    rxBps,
    txBps,
    serverConfig.ispMaxDownMbps,
    serverConfig.ispMaxUpMbps
  );
  const routerLoadPct = computePerceivedRouterLoadPct({
    load1m: probe.load1m,
    memUsedPct: probe.memUsedPct,
    conntrackCount: probe.conntrackCount,
    conntrackMax: probe.conntrackMax,
  });

  const [popoverOpen, setPopoverOpen] = useState(false);
  const [downLimit, setDownLimit] = useState(String(serverConfig.ispMaxDownMbps || 1000));
  const [upLimit, setUpLimit] = useState(String(serverConfig.ispMaxUpMbps || 200));
  const [saving, setSaving] = useState(false);
  const popRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setDownLimit(String(serverConfig.ispMaxDownMbps || 1000));
    setUpLimit(String(serverConfig.ispMaxUpMbps || 200));
  }, [serverConfig.ispMaxDownMbps, serverConfig.ispMaxUpMbps]);

  useEffect(() => {
    if (!popoverOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (popRef.current && !popRef.current.contains(e.target as Node)) {
        setPopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPopoverOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [popoverOpen]);

  const handleSaveSpeed = async (e: React.FormEvent) => {
    e.preventDefault();
    const downNum = Math.max(1, Math.min(100_000, Math.round(Number(downLimit) || 1000)));
    const upNum = Math.max(1, Math.min(100_000, Math.round(Number(upLimit) || 200)));
    setSaving(true);
    try {
      await onSaveSettings({
        ispMaxDownMbps: downNum,
        ispMaxUpMbps: upNum,
      });
      setPopoverOpen(false);
    } finally {
      setSaving(false);
    }
  };

  const wanBarColor =
    util.peakPct >= 85 ? 'var(--lx-rose)' : util.peakPct >= 65 ? 'var(--lx-amber)' : theme.rxColor;
  const loadBarColor =
    routerLoadPct >= 80
      ? 'var(--lx-rose)'
      : routerLoadPct >= 60
        ? 'var(--lx-amber)'
        : 'var(--lx-blue)';

  return (
    <header className="sticky top-0 z-30 h-[54px] app-topbar border-b lg:rounded-t-[13px] px-3.5 sm:px-6 flex items-center justify-between gap-2.5 sm:gap-4">
      {/* Left: Mobile drawer button + lxinwrt Breadcrumb */}
      <div className="flex items-center gap-2.5 min-w-0 shrink-0">
        <button
          type="button"
          onClick={onOpenMobileMenu}
          aria-label="Open navigation menu"
          className="lg:hidden inline-flex items-center justify-center h-8 w-8 rounded-[7px] border app-border-frame app-surface app-text-secondary app-row-hover transition-colors shrink-0"
        >
          <Menu className="h-4 w-4" strokeWidth={1.85} aria-hidden="true" />
        </button>

        <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 min-w-0 text-[13.5px]">
          {meta.parent && (
            <>
              <span className="hidden sm:inline app-text-muted font-normal shrink-0">
                {meta.parent}
              </span>
              <span className="hidden sm:inline app-text-faint shrink-0">/</span>
            </>
          )}
          <span className="inline-flex items-center gap-1.5 min-w-0 font-medium">
            <PageIcon className="h-[15px] w-[15px] app-text-secondary shrink-0" aria-hidden="true" />
            <h1 className="font-display text-[14px] font-medium truncate">{meta.title}</h1>
          </span>
        </nav>
      </div>

      {/* Right: Compact WAN/Load readout, Time Window, lxinwrt ⌘K Search Trigger, Pause */}
      <div className="flex items-center gap-2 min-w-0 shrink-0">
        {/* Compact WAN & Load Meter */}
        <div ref={popRef} className="relative hidden md:block">
          <button
            type="button"
            data-testid="topbar-utilization-btn"
            onClick={() => setPopoverOpen((v) => !v)}
            aria-expanded={popoverOpen}
            aria-label={`Internet usage ${Math.round(util.peakPct)}% (${formatBandwidth(rxBps, unit)} down, ${formatBandwidth(txBps, unit)} up) and router load ${routerLoadPct}%. Click to configure internet plan speeds.`}
            className="h-[31px] px-2.5 rounded-[8px] border app-border-frame app-surface-subtle app-row-hover transition-colors flex items-center gap-3 text-[11.5px] tabular-nums"
          >
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
              <span
                className="h-1.5 w-1.5 rounded-full shrink-0"
                style={{ backgroundColor: wanBarColor }}
              />
              <span className="app-text-muted">WAN</span>
              <span
                data-testid="topbar-utilization-pct"
                className="font-semibold min-w-[3.1ch] text-right"
              >
                {Math.round(util.peakPct)}%
              </span>
            </span>
            <span className="h-3 w-px bg-[var(--border-hairline)]" aria-hidden="true" />
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
              <span
                className="h-1.5 w-1.5 rounded-full shrink-0"
                style={{ backgroundColor: loadBarColor }}
              />
              <span className="app-text-muted">Load</span>
              <span
                data-testid="topbar-load-pct"
                className="font-semibold min-w-[3.1ch] text-right"
              >
                {routerLoadPct}%
              </span>
            </span>
          </button>

          {popoverOpen && (
            <form
              onSubmit={handleSaveSpeed}
              data-testid="isp-speed-popover"
              className="palette-panel absolute right-0 top-full mt-2 w-72 p-4 rounded-[14px] border app-border-frame app-floating-bar z-40 space-y-3"
            >
              <div>
                <div className="text-xs font-semibold">Internet Plan Speeds</div>
                <p className="text-[11px] app-text-muted mt-0.5">
                  Used to calculate live WAN utilization and speed test baseline.
                </p>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label htmlFor="topbar-max-down" className="block text-[11px] app-text-muted mb-1">
                    Download (Mbps)
                  </label>
                  <input
                    id="topbar-max-down"
                    data-testid="topbar-max-down-input"
                    type="number"
                    min={1}
                    max={100000}
                    value={downLimit}
                    onChange={(e) => setDownLimit(e.target.value)}
                    className="w-full app-input border rounded-[8px] px-2.5 py-1.5 text-xs font-mono tabular-nums focus:outline-none"
                  />
                </div>
                <div>
                  <label htmlFor="topbar-max-up" className="block text-[11px] app-text-muted mb-1">
                    Upload (Mbps)
                  </label>
                  <input
                    id="topbar-max-up"
                    data-testid="topbar-max-up-input"
                    type="number"
                    min={1}
                    max={100000}
                    value={upLimit}
                    onChange={(e) => setUpLimit(e.target.value)}
                    className="w-full app-input border rounded-[8px] px-2.5 py-1.5 text-xs font-mono tabular-nums focus:outline-none"
                  />
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setPopoverOpen(false)}
                  className="px-2.5 py-1.5 rounded-[7px] text-xs app-text-muted hover:text-[var(--text-primary)]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  data-testid="topbar-save-speed-btn"
                  disabled={saving}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-[7px] app-btn-primary text-xs font-medium disabled:opacity-60"
                >
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  {saving ? 'Saving...' : 'Save'}
                </button>
              </div>
            </form>
          )}
        </div>

        {/* Time Window (Home lg+) */}
        {activeTab === 'overview' && (
          <div
            role="group"
            aria-label="Chart time window"
            data-testid="time-window-bar"
            className="hidden lg:flex items-center h-[31px] app-surface-subtle border app-border-frame rounded-[8px] p-0.5"
          >
            {ALL_TIME_WINDOWS.map((w) => {
              const info = windowAvailability?.[w];
              const isEmpty = info?.status === 'empty';
              const isPartial = info?.status === 'partial';
              const selected = timeWindow === w;
              const statusLabel = isEmpty
                ? `${w} — No data`
                : isPartial
                  ? `${w} — Partial data (${info.coveragePct}%)`
                  : `${w} — Complete data`;

              return (
                <button
                  key={w}
                  type="button"
                  title={statusLabel}
                  aria-label={isEmpty ? `${w} (no data)` : isPartial ? `${w} (partial data)` : w}
                  onClick={() => onChangeTimeWindow(w)}
                  className={`inline-flex items-center gap-1 h-full px-2 text-[11.5px] font-medium tabular-nums rounded-[6px] transition-colors whitespace-nowrap ${
                    selected
                      ? 'app-surface border app-border-frame shadow-[var(--shadow-xs)] font-semibold'
                      : isEmpty
                        ? 'app-text-muted border border-transparent opacity-45 hover:opacity-80'
                        : 'app-text-muted border border-transparent hover:text-[var(--text-primary)]'
                  }`}
                >
                  <span>{w}</span>
                  {isPartial && (
                    <span className="w-1 h-1 rounded-full bg-amber-500" aria-hidden="true" />
                  )}
                </button>
              );
            })}
          </div>
        )}

        {/* Signature luci-theme-lxinwrt topbar search / command palette trigger */}
        <button
          type="button"
          data-testid="topbar-command-btn"
          onClick={onOpenCommandPalette}
          aria-label="Open command palette"
          title="Search menu & devices (⌘K)"
          className="inline-flex items-center justify-center sm:justify-between gap-2 h-[31px] w-[31px] sm:w-auto sm:pl-2.5 sm:pr-2 rounded-[8px] border app-border-frame app-surface-subtle app-text-muted app-row-hover hover:text-[var(--text-primary)] transition-colors shrink-0 text-[12.5px]"
        >
          <span className="inline-flex items-center gap-1.5">
            <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="hidden sm:inline whitespace-nowrap">Search...</span>
          </span>
          <kbd className="hidden sm:inline-flex items-center px-1.5 py-0.5 rounded-[5px] text-[10.5px] leading-none app-surface border app-border-frame app-text-secondary">
            ⌘K
          </kbd>
        </button>

        {/* Live / Pause pill (matching lxinwrt live toggle feel) */}
        {showPauseButton && (
          <button
            type="button"
            data-testid="pause-stream-btn"
            onClick={onTogglePause}
            aria-label={
              paused
                ? 'Resume live display (background collection active)'
                : 'Pause display updates (background collection continues)'
            }
            title={
              paused
                ? 'Resume live display (data still collecting in background)'
                : 'Pause display updates (data continues collecting in background)'
            }
            className={`inline-flex items-center gap-1.5 h-[31px] px-2.5 rounded-full border text-[11.5px] font-medium transition-colors shrink-0 whitespace-nowrap ${
              paused
                ? 'app-surface-muted app-border-frame app-text-muted'
                : 'lx-pill-green'
            }`}
          >
            {paused ? (
              <>
                <Play className="h-3 w-3" aria-hidden="true" />
                <span className="hidden sm:inline">Paused</span>
              </>
            ) : (
              <>
                <span className="lx-pulse-dot" aria-hidden="true" />
                <span className="hidden sm:inline">Live</span>
                <Pause className="h-3 w-3 sm:hidden" aria-hidden="true" />
              </>
            )}
          </button>
        )}
      </div>
    </header>
  );
}

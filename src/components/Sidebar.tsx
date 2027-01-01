import {
  ArrowLeftRight,
  Bell,
  ChevronDown,
  Home,
  Monitor,
  Moon,
  Network,
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  Router,
  Sliders,
  Sun,
  Waypoints,
  X,
} from 'lucide-react';
import type { FeatureVisibility, ProbeStatus } from '../types/telemetry';
import {
  AUTO_THEME_PAIRS,
  DARK_THEMES,
  LIGHT_THEMES,
  findAutoThemePair,
  type AutoThemePair,
  type ThemeId,
  type ThemeMode,
} from '../lib/themes';
import { DEFAULT_FEATURE_VISIBILITY } from '../lib/tablePreferences';
import { formatDuration } from '../lib/formatters';
import { TechTerm } from './TechTerm';

export type NavTab = 'overview' | 'flows' | 'hosts' | 'map' | 'alerts' | 'setup' | 'settings';

interface SidebarProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  probe: ProbeStatus;
  unackAlerts: number;
  themeMode: ThemeMode;
  effectiveIsDark: boolean;
  activeThemeId: ThemeId;
  darkThemeId: ThemeId;
  onChangeThemeMode: (mode: ThemeMode) => void;
  onChangeActiveTheme: (themeId: ThemeId) => void;
  onSelectAutoThemePair: (pair: AutoThemePair) => void;
  onToggleSimulator: (enabled: boolean) => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  featureVisibility?: FeatureVisibility;
}

interface NavItemDef {
  id: NavTab;
  label: string;
  icon: typeof Home;
  featureKey?: keyof FeatureVisibility;
}

interface NavGroupDef {
  id: string;
  label: string;
  items: NavItemDef[];
}

const NAV_GROUPS: NavGroupDef[] = [
  {
    id: 'monitor',
    label: 'Monitor',
    items: [
      { id: 'overview', label: 'Home', icon: Home },
      { id: 'flows', label: 'Connections', icon: ArrowLeftRight, featureKey: 'connections' },
      { id: 'hosts', label: 'Devices', icon: Network, featureKey: 'devices' },
      { id: 'map', label: 'Network Map', icon: Waypoints, featureKey: 'trafficMap' },
    ],
  },
  {
    id: 'system',
    label: 'System',
    items: [
      { id: 'alerts', label: 'Alerts', icon: Bell, featureKey: 'alerts' },
      { id: 'setup', label: 'Routers & Agent', icon: Router, featureKey: 'agent' },
      { id: 'settings', label: 'Settings', icon: Sliders },
    ],
  },
];

const THEME_MODES: Array<{ id: ThemeMode; label: string; icon: typeof Monitor }> = [
  { id: 'auto', label: 'Auto', icon: Monitor },
  { id: 'dark', label: 'Dark', icon: Moon },
  { id: 'light', label: 'Light', icon: Sun },
];

function OrbiFlowMark({ className = 'h-[22px] w-[22px]' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <circle
        cx="12"
        cy="12"
        r="9"
        stroke="currentColor"
        strokeOpacity="0.24"
        strokeWidth="1.75"
      />
      <path
        d="M12 3a9 9 0 0 1 8.48 6"
        stroke="var(--accent-primary)"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <path
        d="M20.48 15A9 9 0 0 1 6 18.7"
        stroke="var(--accent-tx)"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <circle cx="12" cy="12" r="2.75" fill="var(--accent-primary)" />
    </svg>
  );
}

export function Sidebar({
  activeTab,
  onSelectTab,
  probe,
  unackAlerts,
  themeMode,
  effectiveIsDark,
  activeThemeId,
  darkThemeId,
  onChangeThemeMode,
  onChangeActiveTheme,
  onSelectAutoThemePair,
  onToggleSimulator,
  collapsed,
  onToggleCollapse,
  mobileOpen,
  onCloseMobile,
  featureVisibility = DEFAULT_FEATURE_VISIBILITY,
}: SidebarProps) {
  const visibleGroups = NAV_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter(
      (item) => !item.featureKey || featureVisibility[item.featureKey]
    ),
  })).filter((group) => group.items.length > 0);

  const conntrackPct =
    probe.conntrackMax > 0
      ? Math.min(100, Math.round((probe.conntrackCount / probe.conntrackMax) * 100))
      : 0;

  const statusText =
    probe.mode === 'live'
      ? 'Live'
      : probe.mode === 'simulator'
        ? 'Dev Simulator'
        : 'Awaiting Agent';

  const statusTextColor =
    probe.mode === 'live'
      ? 'text-emerald-500'
      : probe.mode === 'simulator'
        ? 'text-sky-500'
        : 'text-amber-500';

  const statusDotColor =
    probe.mode === 'live'
      ? 'bg-emerald-500'
      : probe.mode === 'simulator'
        ? 'bg-sky-500'
        : 'bg-amber-500';

  const availableThemes = effectiveIsDark ? DARK_THEMES : LIGHT_THEMES;
  const activeAutoPair = findAutoThemePair(darkThemeId);

  const handleGoHome = () => {
    onSelectTab('overview');
    onCloseMobile();
  };

  const renderNavContent = (isCollapsed: boolean) => (
    <div className="flex h-full flex-col app-sidebar border-r">
      {/* Brand header — borderless to align cleanly with the TopBar */}
      <div
        className={`flex items-center h-16 shrink-0 ${
          isCollapsed ? 'justify-center px-2' : 'justify-between pl-4 pr-3'
        }`}
      >
        <button
          type="button"
          onClick={handleGoHome}
          aria-label="OrbiFlow Home"
          title={isCollapsed ? 'OrbiFlow' : undefined}
          className={`group flex items-center rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/60 transition-opacity hover:opacity-90 ${
            isCollapsed ? 'justify-center h-9 w-9' : 'gap-2.5 min-w-0 py-1'
          }`}
        >
          <OrbiFlowMark className="h-[22px] w-[22px] shrink-0" />
          {!isCollapsed && (
            <span className="font-display text-[19px] font-bold tracking-[-0.03em] leading-none whitespace-nowrap">
              Orbi<span className="app-accent font-semibold">Flow</span>
            </span>
          )}
        </button>

        {!isCollapsed && (
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              data-testid="sidebar-collapse-btn"
              onClick={onToggleCollapse}
              aria-label="Collapse sidebar"
              title="Collapse sidebar"
              className="hidden lg:inline-flex items-center justify-center h-8 w-8 rounded-lg app-text-muted app-row-hover transition-colors"
            >
              <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={onCloseMobile}
              aria-label="Close navigation menu"
              className="lg:hidden inline-flex items-center justify-center h-8 w-8 app-text-muted app-row-hover rounded-lg transition-colors"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        )}
      </div>

      {/* Grouped primary navigation */}
      <nav
        aria-label="Primary navigation"
        className={`flex-1 overflow-y-auto pt-1 pb-3 ${isCollapsed ? 'px-2' : 'px-3'}`}
      >
        {visibleGroups.map((group, groupIndex) => (
          <div
            key={group.id}
            className={groupIndex > 0 ? (isCollapsed ? 'mt-2.5 pt-2.5 border-t app-border' : 'mt-5') : ''}
          >
            {!isCollapsed && (
              <div className="px-3 mb-1.5 text-[11px] font-medium app-text-muted">
                {group.label}
              </div>
            )}
            <div className="space-y-0.5">
              {group.items.map((item) => {
                const Icon = item.icon;
                const isActive = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-testid={`nav-item-${item.id}`}
                    onClick={() => {
                      onSelectTab(item.id);
                      onCloseMobile();
                    }}
                    title={isCollapsed ? item.label : undefined}
                    aria-label={isCollapsed ? item.label : undefined}
                    aria-current={isActive ? 'page' : undefined}
                    className={`relative w-full h-9 flex items-center rounded-xl text-[13.5px] transition-colors whitespace-nowrap ${
                      isCollapsed
                        ? 'justify-center px-0'
                        : 'justify-between px-3'
                    } ${
                      isActive
                        ? 'app-nav-active font-semibold'
                        : 'app-text-muted font-medium app-row-hover hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <span className={`flex items-center ${isCollapsed ? 'justify-center' : 'gap-2.5'}`}>
                      <Icon
                        className={`h-4 w-4 shrink-0 transition-colors ${
                          isActive ? 'app-accent' : 'opacity-80'
                        }`}
                        aria-hidden="true"
                      />
                      {!isCollapsed && <span>{item.label}</span>}
                    </span>
                    {item.id === 'alerts' && unackAlerts > 0 && (
                      isCollapsed ? (
                        <span
                          className="absolute top-1.5 right-2 h-2 w-2 rounded-full bg-amber-500"
                          aria-label={`${unackAlerts} unacknowledged alerts`}
                        />
                      ) : (
                        <span className="font-mono text-xs font-semibold text-amber-500 tabular-nums">
                          {unackAlerts}
                        </span>
                      )
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      {/* Appearance controls (anchored directly above Agent details footer) */}
      {!isCollapsed && (
        <div
          data-testid="sidebar-appearance"
          className="px-3.5 py-2.5 border-t app-border space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium app-text-muted">Appearance</span>
            {themeMode === 'auto' && (
              <span
                data-testid="auto-mode-resolved"
                className="text-[11px] font-mono app-text-muted"
              >
                {effectiveIsDark ? 'Dark' : 'Light'}
              </span>
            )}
          </div>

          <div
            role="group"
            aria-label="Appearance mode"
            className="grid grid-cols-3 h-8 app-input border rounded-xl p-0.5"
          >
            {THEME_MODES.map((m) => {
              const ModeIcon = m.icon;
              const active = themeMode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  data-testid={`theme-mode-${m.id}`}
                  aria-pressed={active}
                  onClick={() => onChangeThemeMode(m.id)}
                  className={`inline-flex items-center justify-center gap-1 h-full text-[11px] rounded-[9px] transition-colors ${
                    active ? 'app-surface font-semibold' : 'app-text-muted font-medium'
                  }`}
                >
                  <ModeIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>{m.label}</span>
                </button>
              );
            })}
          </div>

          {themeMode !== 'light' && (
            <div className="relative">
              <Palette
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 app-text-muted"
                aria-hidden="true"
              />
              {themeMode === 'auto' ? (
                <select
                  id="theme-palette-select"
                  data-testid="theme-palette-select"
                  aria-label="Theme palette"
                  value={activeAutoPair.id}
                  onChange={(e) => {
                    const pair = AUTO_THEME_PAIRS.find((p) => p.id === e.target.value);
                    if (pair) onSelectAutoThemePair(pair);
                  }}
                  className="w-full h-8 appearance-none app-input border rounded-xl pl-8 pr-7 text-xs focus:outline-none focus:border-sky-500 cursor-pointer"
                >
                  {AUTO_THEME_PAIRS.map((pair) => (
                    <option key={pair.id} value={pair.id}>
                      {pair.label}
                    </option>
                  ))}
                </select>
              ) : (
                <select
                  id="theme-palette-select"
                  data-testid="theme-palette-select"
                  aria-label="Theme palette"
                  value={activeThemeId}
                  onChange={(e) => onChangeActiveTheme(e.target.value as ThemeId)}
                  className="w-full h-8 appearance-none app-input border rounded-xl pl-8 pr-7 text-xs focus:outline-none focus:border-sky-500 cursor-pointer"
                >
                  {availableThemes.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label}
                    </option>
                  ))}
                </select>
              )}
              <ChevronDown
                className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 app-text-muted"
                aria-hidden="true"
              />
            </div>
          )}
        </div>
      )}

      {/* Router / Agent status footer */}
      {isCollapsed ? (
        <div
          data-testid="sidebar-footer"
          className="py-3 px-2 border-t app-border flex flex-col items-center gap-2"
        >
          <button
            type="button"
            onClick={() => onSelectTab('setup')}
            title={`Agent Feed: ${statusText} · Router: ${probe.hostname}`}
            aria-label={`Agent status: ${statusText}`}
            className="inline-flex items-center justify-center h-9 w-9 rounded-xl border app-border app-input app-row-hover transition-colors"
          >
            <span className={`h-2.5 w-2.5 rounded-full ${statusDotColor}`} />
          </button>
          <button
            type="button"
            data-testid="sidebar-collapse-btn"
            onClick={onToggleCollapse}
            aria-label="Expand sidebar"
            title="Expand sidebar"
            className="inline-flex items-center justify-center h-9 w-9 rounded-xl border app-border app-surface app-text-secondary app-row-hover transition-colors"
          >
            <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      ) : (
        <div
          data-testid="sidebar-footer"
          className="px-3.5 py-3 border-t app-border space-y-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 min-w-0">
              <span className={`h-2 w-2 rounded-full shrink-0 ${statusDotColor}`} />
              <span className={`text-xs font-medium whitespace-nowrap ${statusTextColor}`}>
                {statusText}
              </span>
            </span>
            <span
              title={probe.hostname}
              className="font-mono text-[11px] app-text-secondary truncate max-w-[112px]"
            >
              {probe.hostname}
            </span>
          </div>

          <div className="space-y-1.5 text-[11px] app-text-muted">
            <div className="flex items-center justify-between gap-2">
              <TechTerm
                label="Internet Port"
                tip="The router network interface connected to your ISP modem (commonly eth0 or wan)."
              />
              <span className="font-mono app-text-secondary">
                <TechTerm
                  label={probe.iface}
                  tip={`Linux kernel network interface "${probe.iface}" carrying all inbound and outbound internet traffic.`}
                />
              </span>
            </div>

            <div className="flex items-center justify-between gap-2">
              <TechTerm
                label="CPU / Up"
                tip="1-minute average router processor load followed by total time since the last router reboot."
              />
              <span className="font-mono app-text-secondary tabular-nums">
                {probe.load1m.toFixed(2)} · {formatDuration(probe.uptimeSec)}
              </span>
            </div>

            <div className="space-y-1 pt-0.5">
              <div className="flex items-center justify-between gap-2">
                <TechTerm
                  label="nf_conntrack"
                  tip="Linux Netfilter connection tracking table on your router. Shows active tracked internet connections versus the kernel table limit."
                />
                <span className="font-mono tabular-nums app-text-secondary">
                  {probe.conntrackCount} / {probe.conntrackMax}
                </span>
              </div>
              <div className="h-1 w-full app-bar-track rounded-full overflow-hidden">
                <div
                  className="h-full app-accent-bg rounded-full transition-all duration-300"
                  style={{ width: `${Math.max(2, conntrackPct)}%` }}
                />
              </div>
            </div>
          </div>

          {probe.simulatorAvailable && probe.mode !== 'live' && (
            <button
              type="button"
              data-testid="toggle-simulator-btn"
              onClick={() => onToggleSimulator(!probe.simulatorEnabled)}
              className="w-full h-8 px-3 rounded-lg border app-border app-surface app-row-hover text-xs font-medium transition-colors whitespace-nowrap"
            >
              {probe.simulatorEnabled ? 'Stop Test Stream' : 'Start Test Stream'}
            </button>
          )}
        </div>
      )}
    </div>
  );

  return (
    <>
      <aside
        data-testid="desktop-sidebar"
        data-collapsed={collapsed ? 'true' : 'false'}
        className={`hidden lg:block shrink-0 h-screen sticky top-0 transition-[width] duration-200 ${
          collapsed ? 'w-[68px]' : 'w-60'
        }`}
      >
        {renderNavContent(collapsed)}
      </aside>

      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/60"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <div className="relative w-64 max-w-[82vw] h-full z-10">
            {renderNavContent(false)}
          </div>
        </div>
      )}
    </>
  );
}

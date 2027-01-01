import { useEffect, useState } from 'react';
import {
  Activity,
  ArrowLeftRight,
  Bell,
  ChevronRight,
  Home,
  Monitor,
  Moon,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Router,
  Sliders,
  Sun,
  Waypoints,
  X,
} from 'lucide-react';
import type { FeatureVisibility, ProbeStatus } from '../types/telemetry';
import type { ThemeMode } from '../lib/themes';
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
  onChangeThemeMode: (mode: ThemeMode) => void;
  onToggleSimulator: (enabled: boolean) => void;
  onOpenCommandPalette: () => void;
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
  icon: typeof Activity;
  items: NavItemDef[];
}

const NAV_GROUPS: NavGroupDef[] = [
  {
    id: 'monitor',
    label: 'Traffic',
    icon: Activity,
    items: [
      { id: 'flows', label: 'Connections', icon: ArrowLeftRight, featureKey: 'connections' },
      { id: 'hosts', label: 'Devices', icon: Network, featureKey: 'devices' },
      { id: 'map', label: 'Network Map', icon: Waypoints, featureKey: 'trafficMap' },
    ],
  },
  {
    id: 'system',
    label: 'System',
    icon: Sliders,
    items: [
      { id: 'alerts', label: 'Alerts', icon: Bell, featureKey: 'alerts' },
      { id: 'setup', label: 'Routers & Agent', icon: Router, featureKey: 'agent' },
      { id: 'settings', label: 'Settings', icon: Sliders },
    ],
  },
];

const THEME_MODES: Array<{ id: ThemeMode; label: string; icon: typeof Monitor }> = [
  { id: 'auto', label: 'Auto', icon: Monitor },
  { id: 'light', label: 'Light', icon: Sun },
  { id: 'dark', label: 'Dark', icon: Moon },
];

function OrbiFlowMark({ className = 'h-5 w-5' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <g stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
        <path d="M12 3.2v3.6" />
        <path d="M12 17.2v3.6" opacity="0.45" />
        <path d="M3.2 12h3.6" opacity="0.7" />
        <path d="M17.2 12h3.6" />
        <path d="M5.78 5.78l2.55 2.55" opacity="0.85" />
        <path d="M15.67 15.67l2.55 2.55" opacity="0.55" />
        <path d="M18.22 5.78l-2.55 2.55" opacity="0.65" />
        <path d="M8.33 15.67l-2.55 2.55" opacity="0.35" />
      </g>
      <circle cx="12" cy="12" r="2.2" fill="var(--lx-online)" />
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
  onChangeThemeMode,
  onToggleSimulator,
  collapsed,
  onToggleCollapse,
  mobileOpen,
  onCloseMobile,
  featureVisibility = DEFAULT_FEATURE_VISIBILITY,
}: SidebarProps) {
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({
    monitor: true,
    system: true,
  });

  useEffect(() => {
    if (!mobileOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseMobile();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [mobileOpen, onCloseMobile]);

  const toggleGroup = (id: string) => {
    setOpenGroups((prev) => ({ ...prev, [id]: !prev[id] }));
  };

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
        ? 'Simulator'
        : 'Awaiting';

  const statusDotColor =
    probe.mode === 'live'
      ? 'bg-emerald-500'
      : probe.mode === 'simulator'
        ? 'bg-blue-500'
        : 'bg-amber-500';

  const handleGoHome = () => {
    onSelectTab('overview');
    onCloseMobile();
  };

  const renderNavContent = (isCollapsed: boolean, isMobileDrawer: boolean) => (
    <div
      className={`flex h-full flex-col app-sidebar select-none ${
        isMobileDrawer ? 'border-r app-border-frame' : ''
      }`}
    >
      {/* Brand header aligned with TopBar (54px, lxinwrt style) */}
      <div
        className={`flex items-center h-[54px] shrink-0 ${
          isCollapsed ? 'justify-center px-2' : 'justify-between pl-4 pr-3'
        }`}
      >
        <button
          type="button"
          onClick={handleGoHome}
          aria-label="OrbiFlow Home"
          title={isCollapsed ? 'OrbiFlow' : undefined}
          className={`flex items-center rounded-lg transition-opacity hover:opacity-80 ${
            isCollapsed ? 'justify-center h-9 w-9' : 'gap-2.5 min-w-0 py-1'
          }`}
        >
          <OrbiFlowMark className="h-[22px] w-[22px] shrink-0" />
          {!isCollapsed && (
            <span className="font-display text-[16px] font-semibold tracking-[-0.025em] leading-none whitespace-nowrap">
              OrbiFlow
            </span>
          )}
        </button>

        {isMobileDrawer && (
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label="Close navigation menu"
            className="inline-flex items-center justify-center h-9 w-9 app-text-muted app-nav-hover rounded-lg transition-colors"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Primary navigation with signature luci-theme-lxinwrt tree-line connectors */}
      <nav
        aria-label="Primary navigation"
        className={`flex-1 overflow-y-auto pt-1.5 pb-4 ${isCollapsed ? 'px-2' : 'px-2.5'}`}
      >
        {/* Direct Home link */}
        <button
          type="button"
          data-testid="nav-item-overview"
          onClick={() => {
            onSelectTab('overview');
            onCloseMobile();
          }}
          title={isCollapsed ? 'Home' : undefined}
          aria-label={isCollapsed ? 'Home' : undefined}
          aria-current={activeTab === 'overview' ? 'page' : undefined}
          className={`w-full flex items-center rounded-[8px] text-[13.5px] transition-colors whitespace-nowrap mb-1 ${
            isMobileDrawer ? 'h-10' : 'h-[34px]'
          } ${
            isCollapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5'
          } ${
            activeTab === 'overview'
              ? 'app-nav-active font-medium'
              : 'app-text-strong font-medium app-nav-hover'
          }`}
        >
          <Home
            className={`h-[17px] w-[17px] shrink-0 ${
              activeTab === 'overview' ? 'opacity-100' : 'app-text-secondary'
            }`}
            strokeWidth={1.85}
            aria-hidden="true"
          />
          {!isCollapsed && <span className="truncate">Home</span>}
        </button>

        {/* Tree-connected groups (matching luci-theme-lxinwrt .lx-nav-group + .lx-tree) */}
        {visibleGroups.map((group) => {
          const GroupIcon = group.icon;
          const groupActive = group.items.some((i) => i.id === activeTab);
          const isOpen = Boolean(openGroups[group.id]) || groupActive;

          if (isCollapsed) {
            return (
              <div key={group.id} className="mt-2 pt-2 border-t app-border-frame space-y-1">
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
                      title={item.label}
                      aria-label={item.label}
                      aria-current={isActive ? 'page' : undefined}
                      className={`relative w-full h-[34px] flex items-center justify-center rounded-[8px] transition-colors ${
                        isActive
                          ? 'app-nav-active'
                          : 'app-text-secondary app-nav-hover hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <Icon className="h-[17px] w-[17px] shrink-0" strokeWidth={1.8} aria-hidden="true" />
                      {item.id === 'alerts' && unackAlerts > 0 && (
                        <span
                          className="absolute top-1.5 right-2 h-1.5 w-1.5 rounded-full bg-amber-500"
                          aria-label={`${unackAlerts} unacknowledged alerts`}
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            );
          }

          return (
            <div key={group.id} className="mb-1">
              <button
                type="button"
                onClick={() => toggleGroup(group.id)}
                aria-expanded={isOpen}
                className={`w-full flex items-center justify-between gap-2 rounded-[8px] px-2.5 text-[13.5px] font-medium transition-colors whitespace-nowrap ${
                  isMobileDrawer ? 'h-10' : 'h-[34px]'
                } app-text-strong app-nav-hover`}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <GroupIcon
                    className={`h-[17px] w-[17px] shrink-0 ${
                      groupActive ? 'opacity-100' : 'app-text-secondary'
                    }`}
                    strokeWidth={1.8}
                    aria-hidden="true"
                  />
                  <span className="truncate">{group.label}</span>
                </span>
                <ChevronRight
                  className={`h-3.5 w-3.5 app-text-faint shrink-0 transition-transform duration-150 ${
                    isOpen ? 'rotate-90 app-text-muted' : ''
                  }`}
                  aria-hidden="true"
                />
              </button>

              {isOpen && (
                <ul className="lx-tree">
                  {group.items.map((item) => {
                    const Icon = item.icon;
                    const isActive = activeTab === item.id;
                    return (
                      <li key={item.id} className="lx-tree-item">
                        <button
                          type="button"
                          data-testid={`nav-item-${item.id}`}
                          onClick={() => {
                            onSelectTab(item.id);
                            onCloseMobile();
                          }}
                          aria-current={isActive ? 'page' : undefined}
                          className={`w-full flex items-center justify-between gap-2 px-2.5 rounded-[7px] text-[13px] transition-colors whitespace-nowrap ${
                            isMobileDrawer ? 'h-9' : 'h-[32px]'
                          } ${
                            isActive
                              ? 'app-nav-active font-medium'
                              : 'app-text-secondary font-normal app-nav-hover hover:text-[var(--text-primary)]'
                          }`}
                        >
                          <span className="flex items-center gap-2 min-w-0">
                            <Icon
                              className={`h-[15px] w-[15px] shrink-0 ${
                                isActive ? 'opacity-100' : 'app-text-muted'
                              }`}
                              strokeWidth={1.8}
                              aria-hidden="true"
                            />
                            <span className="truncate">{item.label}</span>
                          </span>
                          {item.id === 'alerts' && unackAlerts > 0 && (
                            <span className="lx-pill lx-pill-amber !py-0 !px-1.5 !text-[10px]">
                              {unackAlerts}
                            </span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          );
        })}
      </nav>

      {/* Router / Agent status + Theme & Collapse footer row (matching lxinwrt) */}
      {isCollapsed ? (
        <div
          data-testid="sidebar-footer"
          className="py-2.5 px-2 flex flex-col items-center gap-1.5"
        >
          <button
            type="button"
            onClick={() => onSelectTab('setup')}
            title={`Agent: ${statusText} · ${probe.hostname}`}
            aria-label={`Agent status: ${statusText}`}
            className="inline-flex items-center justify-center h-8 w-8 rounded-[7px] app-nav-hover transition-colors"
          >
            <span className={`h-2 w-2 rounded-full ${statusDotColor}`} />
          </button>
          <button
            type="button"
            onClick={() =>
              onChangeThemeMode(
                themeMode === 'auto' ? 'light' : themeMode === 'light' ? 'dark' : 'auto'
              )
            }
            title={`Theme: ${themeMode} (click to cycle)`}
            aria-label={`Theme mode: ${themeMode}`}
            className="inline-flex items-center justify-center h-8 w-8 rounded-[7px] app-text-muted app-nav-hover hover:text-[var(--text-primary)] transition-colors"
          >
            {effectiveIsDark ? (
              <Sun className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Moon className="h-4 w-4" aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            data-testid="sidebar-collapse-btn"
            onClick={onToggleCollapse}
            aria-label="Expand sidebar"
            title="Expand sidebar"
            className="inline-flex items-center justify-center h-8 w-8 rounded-[7px] app-text-muted app-nav-hover hover:text-[var(--text-primary)] transition-colors"
          >
            <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      ) : (
        <div
          className="px-3 pb-3 pt-2 space-y-2.5 shrink-0"
          style={
            isMobileDrawer
              ? { paddingBottom: 'max(0.85rem, env(safe-area-inset-bottom))' }
              : undefined
          }
        >
          {/* Compact quiet router telemetry card */}
          <div
            data-testid="sidebar-footer"
            className="rounded-[10px] border app-border-frame app-surface-subtle p-2.5 space-y-1.5"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 min-w-0">
                <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${statusDotColor}`} />
                <span className="text-[11.5px] font-medium app-text-strong whitespace-nowrap">
                  {statusText}
                </span>
              </span>
              <span
                title={probe.hostname}
                className="font-mono text-[10.5px] app-text-muted truncate max-w-[116px]"
              >
                {probe.hostname}
              </span>
            </div>

            <div className="space-y-1 text-[10.5px] app-text-muted">
              <div className="flex items-center justify-between gap-2">
                <TechTerm
                  label="Load / Up"
                  tip="1-minute average router processor load followed by uptime since last reboot."
                />
                <span className="font-mono app-text-secondary tabular-nums">
                  {probe.load1m.toFixed(2)} · {formatDuration(probe.uptimeSec)}
                </span>
              </div>
              <div className="space-y-1 pt-0.5">
                <div className="flex items-center justify-between gap-2">
                  <TechTerm
                    label="Conntrack"
                    tip="Linux Netfilter connection tracking table on your router showing active tracked sessions versus the kernel limit."
                  />
                  <span className="font-mono tabular-nums app-text-secondary">
                    {probe.conntrackCount} / {probe.conntrackMax}
                  </span>
                </div>
                <div className="h-[3px] w-full app-bar-track rounded-full overflow-hidden">
                  <div
                    className="h-full rounded-full transition-opacity duration-200"
                    style={{
                      width: `${Math.max(2, conntrackPct)}%`,
                      backgroundColor: 'var(--lx-online)',
                    }}
                  />
                </div>
              </div>
            </div>

            {probe.simulatorAvailable && probe.mode !== 'live' && (
              <button
                type="button"
                data-testid="toggle-simulator-btn"
                onClick={() => onToggleSimulator(!probe.simulatorEnabled)}
                className="w-full h-7 px-2.5 rounded-[7px] border app-border-frame app-surface app-row-hover text-[11px] font-medium transition-colors whitespace-nowrap mt-1"
              >
                {probe.simulatorEnabled ? 'Stop Test Stream' : 'Start Test Stream'}
              </button>
            )}
          </div>

          {/* Theme mode & Collapse icon bar (lxinwrt signature footer) */}
          <div
            data-testid="sidebar-appearance"
            className="flex items-center justify-between gap-2"
          >
            <div
              role="group"
              aria-label="Theme mode"
              className="flex-1 grid grid-cols-3 h-[28px] rounded-[7px] border app-border-frame app-surface-subtle p-0.5"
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
                    title={
                      m.id === 'auto'
                        ? `Auto (${effectiveIsDark ? 'Dark' : 'Light'})`
                        : m.label
                    }
                    onClick={() => onChangeThemeMode(m.id)}
                    className={`inline-flex items-center justify-center gap-1 h-full text-[11px] rounded-[5px] transition-colors whitespace-nowrap ${
                      active
                        ? 'app-surface font-medium shadow-[var(--shadow-xs)] border app-border-frame'
                        : 'app-text-muted border border-transparent hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <ModeIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>{m.label}</span>
                  </button>
                );
              })}
            </div>

            {!isMobileDrawer && (
              <button
                type="button"
                data-testid="sidebar-collapse-btn"
                onClick={onToggleCollapse}
                aria-label="Collapse sidebar"
                title="Collapse sidebar"
                className="inline-flex items-center justify-center h-[28px] w-[28px] rounded-[7px] app-text-muted app-nav-hover hover:text-[var(--text-primary)] transition-colors shrink-0"
              >
                <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
          </div>
          {themeMode === 'auto' && (
            <span data-testid="auto-mode-resolved" className="sr-only">
              {effectiveIsDark ? 'Dark' : 'Light'}
            </span>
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
        className={`hidden lg:block shrink-0 h-screen sticky top-0 transition-[width] duration-150 ${
          collapsed ? 'w-[64px]' : 'w-[248px]'
        }`}
      >
        {renderNavContent(collapsed, false)}
      </aside>

      {mobileOpen && (
        <div
          className="fixed inset-0 z-50 lg:hidden flex"
          role="dialog"
          aria-modal="true"
          aria-label="Navigation menu"
        >
          <div
            className="drawer-backdrop fixed inset-0 bg-black/40 backdrop-blur-[2px]"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <div className="drawer-panel-left relative w-[min(17rem,84vw)] h-full z-10 shadow-[var(--shadow-md)]">
            {renderNavContent(false, true)}
          </div>
        </div>
      )}
    </>
  );
}

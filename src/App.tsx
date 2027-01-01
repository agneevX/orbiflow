import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Loader2, RefreshCw, X } from 'lucide-react';
import { Sidebar, type NavTab } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { OverviewView } from './components/OverviewView';
import { TrafficMapView } from './components/TrafficMapView';
import { FlowsView } from './components/FlowsView';
import { HostsView } from './components/HostsView';
import { AlertsView } from './components/AlertsView';
import { SetupView, type RoutersSection } from './components/SetupView';
import { SettingsView, type SettingsSectionId } from './components/SettingsView';
import { FlowInspectorDrawer } from './components/FlowInspectorDrawer';
import { CommandPalette } from './components/CommandPalette';
import type { PaletteAction } from './lib/commandPalette';
import type { SatelliteSavePayload } from './components/SatelliteManager';
import {
  THEMES,
  applyThemeToDocument,
  getSystemPrefersDark,
  normalizeThemeMode,
  resolveEffectiveIsDark,
  resolveThemeId,
  type ThemeMode,
} from './lib/themes';
import {
  ALL_TIME_WINDOWS,
  analyzeTimeWindow,
  type TimeWindowAnalysis,
} from './lib/timeWindowUtils';
import {
  DEFAULT_TABLE_PREFERENCES,
  sanitizeFeatureVisibility,
} from './lib/tablePreferences';
import {
  buildRouteUrl,
  getDocumentTitle,
  parseRouteFromLocation,
  type DevicesSubTab,
} from './lib/routing';
import { applyDashboardDelta, type DashboardDelta } from './lib/wsProtocol';
import type {
  AlertRule,
  BandwidthUnit,
  ConnectionsTablePrefs,
  DashboardSnapshot,
  DevicesTablePrefs,
  EnrichedFlow,
  HostSummary,
  NotificationConfig,
  ServerConfig,
  SpeedTestMode,
  TablePreferences,
  TimeWindow,
} from './types/telemetry';

function loadInitialThemeMode(): ThemeMode {
  if (typeof window === 'undefined') return 'auto';
  return normalizeThemeMode(localStorage.getItem('orbiflow:themeMode'));
}

export default function App() {
  const initialRoute = useMemo(() => {
    if (typeof window === 'undefined') {
      return { tab: 'overview' as NavTab, devicesSubTab: 'list' as DevicesSubTab, query: '' };
    }
    return parseRouteFromLocation(window.location.pathname, window.location.search);
  }, []);

  const [activeTab, setActiveTab] = useState<NavTab>(initialRoute.tab);
  const [devicesSubTab, setDevicesSubTab] = useState<DevicesSubTab>(initialRoute.devicesSubTab);
  const [routersSection, setRoutersSection] = useState<RoutersSection>('agent');
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>('general');
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [timeWindow, setTimeWindow] = useState<TimeWindow>('5m');
  const [paused, setPaused] = useState(false);
  const pausedRef = useRef(false);
  const wsRef = useRef<WebSocket | null>(null);
  const activeTabRef = useRef<NavTab>(initialRoute.tab);
  const devicesSubTabRef = useRef<DevicesSubTab>(initialRoute.devicesSubTab);
  const latestSnapshotRef = useRef<DashboardSnapshot | null>(null);
  const pendingTablePrefsRef = useRef<{ prefs: TablePreferences; until: number } | null>(null);

  const [themeMode, setThemeMode] = useState<ThemeMode>(() => loadInitialThemeMode());
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(() => getSystemPrefersDark());

  const [unit, setUnit] = useState<BandwidthUnit>(() => {
    const saved = typeof window !== 'undefined' ? localStorage.getItem('orbiflow:unit') : null;
    return saved === 'MB/s' ? 'MB/s' : 'Mbps';
  });

  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return localStorage.getItem('orbiflow:sidebarCollapsed') === 'true';
  });

  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [selectedFlow, setSelectedFlow] = useState<EnrichedFlow | null>(null);
  const [flowSearchSeed, setFlowSearchSeed] = useState(initialRoute.query);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [flowsRefreshing, setFlowsRefreshing] = useState(false);
  const flowsRefreshStartRef = useRef<number>(0);
  const flowsRefreshFinishTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flowsRefreshSafetyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevTabForRefreshRef = useRef<NavTab>(initialRoute.tab);

  const clearFlowsRefreshTimers = () => {
    if (flowsRefreshFinishTimerRef.current) {
      clearTimeout(flowsRefreshFinishTimerRef.current);
      flowsRefreshFinishTimerRef.current = null;
    }
    if (flowsRefreshSafetyTimerRef.current) {
      clearTimeout(flowsRefreshSafetyTimerRef.current);
      flowsRefreshSafetyTimerRef.current = null;
    }
  };

  const finishFlowsRefresh = () => {
    if (flowsRefreshStartRef.current === 0) return;
    if (flowsRefreshSafetyTimerRef.current) {
      clearTimeout(flowsRefreshSafetyTimerRef.current);
      flowsRefreshSafetyTimerRef.current = null;
    }
    const elapsed = Date.now() - flowsRefreshStartRef.current;
    const minSkeletonMs = 200;
    const remaining = Math.max(0, minSkeletonMs - elapsed);
    if (flowsRefreshFinishTimerRef.current) {
      clearTimeout(flowsRefreshFinishTimerRef.current);
    }
    if (remaining === 0) {
      flowsRefreshStartRef.current = 0;
      setFlowsRefreshing(false);
    } else {
      flowsRefreshFinishTimerRef.current = setTimeout(() => {
        flowsRefreshFinishTimerRef.current = null;
        flowsRefreshStartRef.current = 0;
        setFlowsRefreshing(false);
      }, remaining);
    }
  };

  const beginFlowsRefresh = (sendNow = false) => {
    clearFlowsRefreshTimers();
    flowsRefreshStartRef.current = Date.now();
    setFlowsRefreshing(true);
    flowsRefreshSafetyTimerRef.current = setTimeout(() => {
      flowsRefreshSafetyTimerRef.current = null;
      flowsRefreshStartRef.current = 0;
      setFlowsRefreshing(false);
    }, 2500);

    if (sendNow) {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'client:subscribe',
            tab: 'flows',
            subTab: devicesSubTabRef.current,
            visible: typeof document === 'undefined' ? true : !document.hidden,
            forceRefresh: true,
          })
        );
      } else {
        fetch(
          `/api/state?tab=flows&subTab=${encodeURIComponent(devicesSubTabRef.current)}`
        )
          .then((res) => (res.ok ? res.json() : null))
          .then((data: DashboardSnapshot | null) => {
            if (data) {
              latestSnapshotRef.current = data;
              if (!pausedRef.current) {
                setSnapshot(data);
              }
            }
            finishFlowsRefresh();
          })
          .catch(() => {
            finishFlowsRefresh();
          });
      }
    }
  };

  const navigate = (
    tab: NavTab,
    subTab: DevicesSubTab = tab === 'hosts' ? devicesSubTab : 'list',
    query = '',
    replace = false
  ) => {
    setActiveTab(tab);
    if (tab === 'hosts') {
      setDevicesSubTab(subTab);
    }
    if (tab === 'flows') {
      setFlowSearchSeed(query);
    } else {
      setFlowSearchSeed('');
    }
    if (typeof window !== 'undefined') {
      const targetUrl = buildRouteUrl(tab, subTab, tab === 'flows' ? query : '');
      const currentUrl = `${window.location.pathname}${window.location.search}`;
      if (targetUrl !== currentUrl) {
        if (replace) {
          window.history.replaceState(null, '', targetUrl);
        } else {
          window.history.pushState(null, '', targetUrl);
        }
      }
    }
  };

  const openRoutersAndAgent = (section: RoutersSection) => {
    setRoutersSection(section);
    navigate('setup', 'list', '');
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      const parsed = parseRouteFromLocation(window.location.pathname, window.location.search);
      setActiveTab(parsed.tab);
      setDevicesSubTab(parsed.devicesSubTab);
      setFlowSearchSeed(parsed.query);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.title = getDocumentTitle(activeTab, devicesSubTab);
    }
  }, [activeTab, devicesSubTab]);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.scrollTo(0, 0);
    }
  }, [activeTab, devicesSubTab]);

  const effectiveIsDark = resolveEffectiveIsDark(themeMode, systemPrefersDark);
  const effectiveThemeId = resolveThemeId(themeMode, systemPrefersDark);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    setSystemPrefersDark(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setSystemPrefersDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    applyThemeToDocument(effectiveThemeId);
  }, [effectiveThemeId]);

  useEffect(() => {
    localStorage.setItem('orbiflow:themeMode', themeMode);
    localStorage.removeItem('orbiflow:darkTheme');
    localStorage.removeItem('orbiflow:lightTheme');
    localStorage.removeItem('orbiflow:autoDarkTheme');
    localStorage.removeItem('orbiflow:autoLightTheme');
    localStorage.removeItem('orbiflow:theme');
  }, [themeMode]);

  useEffect(() => {
    localStorage.setItem('orbiflow:unit', unit);
  }, [unit]);

  useEffect(() => {
    localStorage.setItem('orbiflow:sidebarCollapsed', String(sidebarCollapsed));
  }, [sidebarCollapsed]);

  useEffect(() => {
    pausedRef.current = paused;
    if (!paused && latestSnapshotRef.current) {
      setSnapshot(latestSnapshotRef.current);
      setNowTick(Date.now());
    }
  }, [paused]);

  useEffect(() => {
    const prevTab = prevTabForRefreshRef.current;
    prevTabForRefreshRef.current = activeTab;
    activeTabRef.current = activeTab;
    devicesSubTabRef.current = devicesSubTab;

    const enteredFlows = activeTab === 'flows' && prevTab !== 'flows';
    if (enteredFlows) {
      beginFlowsRefresh(false);
    } else if (activeTab !== 'flows') {
      clearFlowsRefreshTimers();
      flowsRefreshStartRef.current = 0;
      setFlowsRefreshing(false);
    }

    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: 'client:subscribe',
          tab: activeTab,
          subTab: devicesSubTab,
          visible: typeof document === 'undefined' ? true : !document.hidden,
          ...(enteredFlows ? { forceRefresh: true } : {}),
        })
      );
    }
  }, [activeTab, devicesSubTab]);

  useEffect(() => {
    let active = true;
    let ws: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let fallbackFetchTimer: ReturnType<typeof setTimeout> | null = null;
    let receivedInit = false;

    const mergePendingPrefs = (incoming: DashboardSnapshot): DashboardSnapshot => {
      const pending = pendingTablePrefsRef.current;
      if (!pending) return incoming;
      if (Date.now() > pending.until) {
        pendingTablePrefsRef.current = null;
        return incoming;
      }
      const incomingSig = JSON.stringify(incoming.serverConfig?.tablePreferences || null);
      const pendingSig = JSON.stringify(pending.prefs);
      if (incomingSig === pendingSig) {
        pendingTablePrefsRef.current = null;
        return incoming;
      }
      return {
        ...incoming,
        serverConfig: {
          ...incoming.serverConfig,
          tablePreferences: pending.prefs,
        },
      };
    };

    const sendSubscribe = (socket: WebSocket | null) => {
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      socket.send(
        JSON.stringify({
          type: 'client:subscribe',
          tab: activeTabRef.current,
          subTab: devicesSubTabRef.current,
          visible: typeof document === 'undefined' ? true : !document.hidden,
        })
      );
    };

    // Only fall back to HTTP /api/state if WebSocket init hasn't arrived within 2s
    fallbackFetchTimer = setTimeout(() => {
      if (!active || receivedInit) return;
      fetch(
        `/api/state?tab=${encodeURIComponent(activeTabRef.current)}&subTab=${encodeURIComponent(devicesSubTabRef.current)}`
      )
        .then((res) => (res.ok ? res.json() : null))
        .then((data: DashboardSnapshot | null) => {
          if (active && !receivedInit && data) {
            receivedInit = true;
            const merged = mergePendingPrefs(data);
            latestSnapshotRef.current = merged;
            setSnapshot(merged);
          }
        })
        .catch(() => {});
    }, 2000);

    const onVisibilityChange = () => {
      sendSubscribe(wsRef.current);
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    const connect = () => {
      if (!active) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const visibleParam = typeof document === 'undefined' || !document.hidden ? '1' : '0';
      const qs = new URLSearchParams({
        tab: activeTabRef.current,
        subTab: devicesSubTabRef.current,
        visible: visibleParam,
      });
      const url = `${proto}//${window.location.host}/ws/dashboard?${qs.toString()}`;
      ws = new WebSocket(url);
      wsRef.current = ws;

      ws.onmessage = (evt) => {
        if (!active) return;
        try {
          const msg = JSON.parse(evt.data);
          if (msg.type === 'traffic:init') {
            receivedInit = true;
            const merged = mergePendingPrefs(msg.data);
            latestSnapshotRef.current = merged;
            if (!pausedRef.current) {
              setSnapshot(merged);
            }
            if (activeTabRef.current === 'flows') {
              finishFlowsRefresh();
            }
          } else if (msg.type === 'traffic:delta') {
            const base = latestSnapshotRef.current;
            if (!base) return;
            const next = mergePendingPrefs(applyDashboardDelta(base, msg.data));
            latestSnapshotRef.current = next;
            if (!pausedRef.current) {
              setSnapshot(next);
            } else if (flowsRefreshStartRef.current > 0 && Array.isArray(msg.data?.flows)) {
              setSnapshot((prev) => (prev ? { ...prev, flows: next.flows } : prev));
            }
            if (Array.isArray(msg.data?.flows)) {
              finishFlowsRefresh();
            }
          } else if (msg.type === 'traffic:tick') {
            // Backwards-compatible full-snapshot tick fallback
            const merged = mergePendingPrefs(msg.data);
            latestSnapshotRef.current = merged;
            if (!pausedRef.current) {
              setSnapshot(merged);
            }
            if (activeTabRef.current === 'flows') {
              finishFlowsRefresh();
            }
          }
        } catch {
          // Ignore invalid JSON frame
        }
      };

      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null;
        if (!active) return;
        retryTimer = setTimeout(connect, 2000);
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    connect();

    return () => {
      active = false;
      clearFlowsRefreshTimers();
      if (retryTimer) clearTimeout(retryTimer);
      if (fallbackFetchTimer) clearTimeout(fallbackFetchTimer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      wsRef.current = null;
      ws?.close();
    };
  }, []);

  const applyUserSnapshot = (next: DashboardSnapshot) => {
    latestSnapshotRef.current = next;
    setSnapshot(next);
  };

  const applyUserDelta = (delta: DashboardDelta) => {
    if (latestSnapshotRef.current) {
      latestSnapshotRef.current = applyDashboardDelta(latestSnapshotRef.current, delta);
    }
    setSnapshot((prev) => (prev ? applyDashboardDelta(prev, delta) : prev));
  };

  const handleToggleSimulator = async (enabled: boolean) => {
    const res = await fetch('/api/simulator', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    if (res.ok) {
      const data = await res.json();
      if (data.delta) applyUserDelta(data.delta);
      else if (data.snapshot) applyUserSnapshot(data.snapshot);
    }
  };

  const handleSaveRules = async (rules: AlertRule[]) => {
    const res = await fetch('/api/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rules }),
    });
    if (res.ok && snapshot) {
      const data = await res.json();
      applyUserDelta({ rules: data.rules });
    }
  };

  const handleSaveSettings = async (cfg: Partial<ServerConfig>) => {
    const res = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cfg),
    });
    if (res.ok && snapshot) {
      const data = await res.json();
      if (data.delta) {
        applyUserDelta(data.delta);
      } else if (data.snapshot) {
        applyUserSnapshot(data.snapshot);
      } else {
        applyUserDelta({
          serverConfig: data.serverConfig,
          serverStats: data.serverStats,
        });
      }
    }
  };

  const applyOptimisticTablePrefs = (nextTablePrefs: TablePreferences) => {
    pendingTablePrefsRef.current = {
      prefs: nextTablePrefs,
      until: Date.now() + 8000,
    };
    if (latestSnapshotRef.current) {
      latestSnapshotRef.current = {
        ...latestSnapshotRef.current,
        serverConfig: {
          ...latestSnapshotRef.current.serverConfig,
          tablePreferences: nextTablePrefs,
        },
      };
    }
    setSnapshot((prev) =>
      prev
        ? {
            ...prev,
            serverConfig: {
              ...prev.serverConfig,
              tablePreferences: nextTablePrefs,
            },
          }
        : prev
    );
  };

  const handleUpdateConnectionsPrefs = async (next: ConnectionsTablePrefs) => {
    const base =
      pendingTablePrefsRef.current?.prefs ||
      latestSnapshotRef.current?.serverConfig.tablePreferences ||
      snapshot?.serverConfig.tablePreferences ||
      DEFAULT_TABLE_PREFERENCES;
    const nextTablePrefs: TablePreferences = {
      ...base,
      connections: next,
    };
    applyOptimisticTablePrefs(nextTablePrefs);
    await handleSaveSettings({ tablePreferences: nextTablePrefs });
  };

  const handleUpdateDevicesPrefs = async (next: DevicesTablePrefs) => {
    const base =
      pendingTablePrefsRef.current?.prefs ||
      latestSnapshotRef.current?.serverConfig.tablePreferences ||
      snapshot?.serverConfig.tablePreferences ||
      DEFAULT_TABLE_PREFERENCES;
    const nextTablePrefs: TablePreferences = {
      ...base,
      devices: next,
    };
    applyOptimisticTablePrefs(nextTablePrefs);
    await handleSaveSettings({ tablePreferences: nextTablePrefs });
  };

  const handleSaveNotifications = async (notifications: NotificationConfig) => {
    const res = await fetch('/api/notifications', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(notifications),
    });
    if (res.ok && snapshot) {
      const data = await res.json();
      if (latestSnapshotRef.current) {
        latestSnapshotRef.current = {
          ...latestSnapshotRef.current,
          notifications: data.notifications,
        };
      }
      setSnapshot({ ...snapshot, notifications: data.notifications });
    }
  };

  const handleTestNotification = async (
    channel: 'ntfy' | 'telegram',
    config: NotificationConfig
  ): Promise<{ ok: boolean; error?: string; detail?: string }> => {
    const res = await fetch('/api/notifications/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel, config }),
    });
    return res
      .json()
      .catch(() => ({ ok: false, error: 'Unable to parse server response' }));
  };

  const handleAcknowledgeAlert = async (id: string) => {
    await fetch(`/api/alerts/${encodeURIComponent(id)}/ack`, { method: 'POST' });
    if (latestSnapshotRef.current) {
      latestSnapshotRef.current = {
        ...latestSnapshotRef.current,
        alerts: latestSnapshotRef.current.alerts.map((a) =>
          a.id === id ? { ...a, acknowledged: true } : a
        ),
      };
    }
    if (snapshot) {
      setSnapshot({
        ...snapshot,
        alerts: snapshot.alerts.map((a) => (a.id === id ? { ...a, acknowledged: true } : a)),
      });
    }
  };

  const handleClearAlerts = async () => {
    await fetch('/api/alerts/clear', { method: 'POST' });
    if (latestSnapshotRef.current) {
      latestSnapshotRef.current = { ...latestSnapshotRef.current, alerts: [] };
    }
    if (snapshot) {
      setSnapshot({ ...snapshot, alerts: [] });
    }
  };

  const handleSaveDeviceAlias = async (alias: {
    key: string;
    matchBy: 'mac' | 'ip';
    name: string;
  }) => {
    const res = await fetch('/api/devices/alias', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(alias),
    });
    const data = await res.json();
    if (data.delta) {
      applyUserDelta(data.delta);
    } else if (data.snapshot) {
      applyUserSnapshot(data.snapshot);
    }
  };

  const handleDeleteDeviceAlias = async (key: string) => {
    const res = await fetch(`/api/devices/alias/${encodeURIComponent(key)}`, {
      method: 'DELETE',
    });
    const data = await res.json();
    if (data.delta) {
      applyUserDelta(data.delta);
    } else if (data.snapshot) {
      applyUserSnapshot(data.snapshot);
    }
  };

  const featureVisibility = useMemo(
    () => sanitizeFeatureVisibility(snapshot?.serverConfig.featureVisibility),
    [snapshot?.serverConfig.featureVisibility]
  );

  useEffect(() => {
    const tabDisabled =
      (activeTab === 'flows' && !featureVisibility.connections) ||
      (activeTab === 'hosts' && !featureVisibility.devices) ||
      (activeTab === 'map' && !featureVisibility.trafficMap) ||
      (activeTab === 'alerts' && !featureVisibility.alerts) ||
      (activeTab === 'setup' && !featureVisibility.agent);
    if (tabDisabled) {
      navigate('overview', 'list', '', true);
    }
  }, [activeTab, featureVisibility]);

  const handleFilterConnections = (query: string) => {
    if (!featureVisibility.connections) return;
    navigate('flows', 'list', query);
  };

  const handleSelectHost = (host: HostSummary) => {
    if (!featureVisibility.connections) return;
    handleFilterConnections(host.ip);
  };

  const handleSaveSatellite = async (
    payload: SatelliteSavePayload
  ): Promise<{ ok: boolean; error?: string }> => {
    const res = await fetch('/api/satellites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({ ok: false, error: 'Invalid server response' }));
    if (res.ok && (data.delta || data.snapshot)) {
      if (data.delta) applyUserDelta(data.delta);
      else if (data.snapshot) applyUserSnapshot(data.snapshot);
      return { ok: true };
    }
    return { ok: false, error: data.error || 'Failed to save satellite' };
  };

  const handleDeleteSatellite = async (id: string) => {
    const res = await fetch(`/api/satellites/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      if (data.delta) applyUserDelta(data.delta);
      else if (data.snapshot) applyUserSnapshot(data.snapshot);
    }
  };

  const handleTestSatellite = async (
    payload: SatelliteSavePayload
  ): Promise<{
    ok: boolean;
    error?: string;
    summary?: string;
    discoveredPorts?: import('./types/telemetry').DiscoveredSatellitePort[];
    telemetry?: import('./types/telemetry').SatelliteTelemetry;
  }> => {
    const res = await fetch('/api/satellites/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return res.json().catch(() => ({ ok: false, error: 'Unable to parse server response' }));
  };

  const handleRunSpeedTest = async (mode: SpeedTestMode = 'both') => {
    const res = await fetch('/api/speedtest/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    });
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data?.status) {
        if (latestSnapshotRef.current) {
          latestSnapshotRef.current = {
            ...latestSnapshotRef.current,
            speedTestStatus: data.status,
          };
        }
        setSnapshot((prev) => (prev ? { ...prev, speedTestStatus: data.status } : prev));
      }
    }
  };

  const handleCancelSpeedTest = async () => {
    const res = await fetch('/api/speedtest/cancel', { method: 'POST' });
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data?.status) {
        if (latestSnapshotRef.current) {
          latestSnapshotRef.current = {
            ...latestSnapshotRef.current,
            speedTestStatus: data.status,
          };
        }
        setSnapshot((prev) => (prev ? { ...prev, speedTestStatus: data.status } : prev));
      }
    }
  };

  const handleClearSpeedTestHistory = async () => {
    const res = await fetch('/api/speedtest/history', { method: 'DELETE' });
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data?.delta) {
        applyUserDelta(data.delta);
      } else if (data?.snapshot) {
        applyUserSnapshot(data.snapshot);
      }
    }
  };

  const handleUpdateSpeedTestSchedule = async (intervalMin: number) => {
    await handleSaveSettings({ speedTestScheduleIntervalMin: intervalMin });
  };

  const [dismissedProbeUpdateKey, setDismissedProbeUpdateKey] = useState<string>('');
  const [triggeringProbeUpdate, setTriggeringProbeUpdate] = useState(false);

  const handleTriggerProbeUpdate = async (): Promise<{
    ok: boolean;
    error?: string;
    code?: string;
  }> => {
    setTriggeringProbeUpdate(true);
    try {
      const res = await fetch('/api/probe/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await res
        .json()
        .catch(() => ({ ok: false, error: 'Unable to parse server response' }));
      if (data?.delta) {
        applyUserDelta(data.delta);
      }
      return {
        ok: Boolean(res.ok && data?.ok),
        error: typeof data?.error === 'string' ? data.error : undefined,
        code: typeof data?.code === 'string' ? data.code : undefined,
      };
    } catch {
      return { ok: false, error: 'Network error communicating with OrbiFlow server.' };
    } finally {
      setTriggeringProbeUpdate(false);
    }
  };

  const [nowTick, setNowTick] = useState(() => Date.now());
  const lastSampleClockRef = useRef<{ sampleTs: number; receivedAt: number }>({
    sampleTs: 0,
    receivedAt: Date.now(),
  });

  useEffect(() => {
    if (paused) return;
    // Only advance local clock when live samples have been silent >30s so active WS ticks never double-render App
    const id = setInterval(() => {
      const now = Date.now();
      if (now - lastSampleClockRef.current.receivedAt > 30_000) {
        setNowTick(now);
      }
    }, 10_000);
    return () => clearInterval(id);
  }, [paused]);

  const windowAvailability = useMemo(() => {
    if (activeTab !== 'overview') {
      return {} as Record<TimeWindow, TimeWindowAnalysis>;
    }
    const history = snapshot?.history ?? [];
    const rollupHistory = snapshot?.rollupHistory ?? [];
    const lastHistoryTs = history.length > 0 ? history[history.length - 1].timestamp : 0;
    const lastRollupTs =
      rollupHistory.length > 0 ? rollupHistory[rollupHistory.length - 1].timestamp : 0;
    const latestTs =
      lastHistoryTs > 0 || lastRollupTs > 0 ? Math.max(lastHistoryTs, lastRollupTs) : 0;

    if (latestTs > 0 && latestTs !== lastSampleClockRef.current.sampleTs) {
      lastSampleClockRef.current = { sampleTs: latestTs, receivedAt: Date.now() };
    }

    // Anchor the right edge strictly to the newest incoming sample timestamp while live data is arriving,
    // immune to browser-vs-router clock skew. Advance only if no new sample arrives for >30s locally.
    const localIdleMs = Math.max(0, nowTick - lastSampleClockRef.current.receivedAt);
    const referenceNow =
      latestTs > 0
        ? localIdleMs > 30_000
          ? latestTs + localIdleMs
          : latestTs
        : nowTick;

    const entries = ALL_TIME_WINDOWS.map((w) => [
      w,
      analyzeTimeWindow(w, history, rollupHistory, referenceNow),
    ]);
    return Object.fromEntries(entries) as Record<TimeWindow, TimeWindowAnalysis>;
  }, [activeTab, snapshot?.history, snapshot?.rollupHistory, nowTick]);

  const activeTheme = THEMES[effectiveThemeId] || THEMES.dark;

  const handlePaletteAction = (action: PaletteAction) => {
    switch (action.kind) {
      case 'navigate':
        navigate(action.tab, 'list', '');
        break;
      case 'routers':
        openRoutersAndAgent(action.section);
        break;
      case 'settings':
        setSettingsSection(action.section);
        navigate('settings', 'list', '');
        break;
      case 'device':
        if (featureVisibility.connections) {
          handleSelectHost(action.host);
        } else if (featureVisibility.devices) {
          navigate('hosts', 'list', '');
        }
        break;
      case 'theme':
        setThemeMode(action.mode);
        break;
      case 'togglePause':
        setPaused((p) => !p);
        break;
      case 'toggleSidebar':
        setSidebarCollapsed((c) => !c);
        break;
      case 'runSpeedTest':
        navigate('overview', 'list', '');
        void handleRunSpeedTest();
        break;
    }
  };

  if (!snapshot) {
    return (
      <div className="min-h-screen app-canvas flex items-center justify-center p-6">
        <div className="text-center space-y-2">
          <p className="font-display text-base font-semibold">
            Connecting to OrbiFlow Network Monitor
          </p>
          <p className="text-xs app-text-muted">Opening live update stream...</p>
        </div>
      </div>
    );
  }

  const unackAlerts = snapshot.alerts.filter((a) => !a.acknowledged).length;
  const activeTimeFormat = snapshot.serverConfig.timeFormat || '12h';

  return (
    <div className="min-h-screen app-shell flex">
      <Sidebar
        activeTab={activeTab}
        onSelectTab={(tab) => navigate(tab, 'list', '')}
        probe={snapshot.probe}
        unackAlerts={unackAlerts}
        themeMode={themeMode}
        effectiveIsDark={effectiveIsDark}
        onChangeThemeMode={setThemeMode}
        onToggleSimulator={handleToggleSimulator}
        onOpenCommandPalette={() => setCommandPaletteOpen(true)}
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((c) => !c)}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
        featureVisibility={featureVisibility}
      />

      <div className="app-main-sheet flex-1 min-w-0 flex flex-col lg:my-2 lg:mr-2 lg:rounded-[14px] lg:border min-h-screen lg:min-h-[calc(100vh-16px)]">
        <TopBar
          activeTab={activeTab}
          timeWindow={timeWindow}
          onChangeTimeWindow={setTimeWindow}
          windowAvailability={windowAvailability}
          paused={paused}
          onTogglePause={() => setPaused((p) => !p)}
          onOpenMobileMenu={() => setMobileMenuOpen(true)}
          onOpenCommandPalette={() => setCommandPaletteOpen(true)}
          rxBps={snapshot.kpis.rxBps}
          txBps={snapshot.kpis.txBps}
          probe={snapshot.probe}
          unit={unit}
          theme={activeTheme}
          serverConfig={snapshot.serverConfig}
          onSaveSettings={handleSaveSettings}
        />

        <main className="flex-1 px-3.5 py-4 sm:px-6 sm:py-6 max-w-[1440px] w-full mx-auto">
          {(() => {
            const p = snapshot.probe;
            const isLive = p.connected && p.mode === 'live';
            const isUpdating = p.updateState === 'updating' || triggeringProbeUpdate;
            const isError = p.updateState === 'error';
            const showStrip =
              activeTab !== 'setup' &&
              (isUpdating || (isLive && (p.updateAvailable || isError)));
            if (!showStrip) return null;
            const dismissKey = `${p.scriptHash || 'legacy'}:${p.latestScriptHash || ''}:${p.updateState || 'idle'}`;
            if (!isUpdating && dismissedProbeUpdateKey === dismissKey) return null;
            return (
              <div
                data-testid="probe-update-banner"
                className="mb-4 app-surface border rounded-[14px] px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  {isUpdating ? (
                    <Loader2 className="h-4 w-4 text-sky-500 animate-spin shrink-0" aria-hidden="true" />
                  ) : (
                    <AlertCircle
                      className={`h-4 w-4 shrink-0 ${isError ? 'text-rose-500' : 'text-amber-500'}`}
                      aria-hidden="true"
                    />
                  )}
                  <span className="truncate">
                    {isUpdating
                      ? p.updateMessage || `Updating router script to v${p.latestScriptVersion || ''}...`
                      : isError
                        ? p.updateMessage || 'Router script update failed.'
                        : p.selfUpdateSupported
                          ? `Router script update available (${p.scriptVersion ? `v${p.scriptVersion}` : 'outdated'} → v${p.latestScriptVersion || ''}).`
                          : `Outdated router script detected — run a one-time SSH update to enable automatic updates.`}
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {!isUpdating && p.selfUpdateSupported && (
                    <button
                      type="button"
                      onClick={() => void handleTriggerProbeUpdate()}
                      className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg app-btn-primary text-xs font-semibold"
                    >
                      <RefreshCw className="h-3 w-3" aria-hidden="true" />
                      <span>Update Now</span>
                    </button>
                  )}
                  {!isUpdating && !p.selfUpdateSupported && featureVisibility.agent && (
                    <button
                      type="button"
                      onClick={() => openRoutersAndAgent('agent')}
                      className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg app-btn-primary text-xs font-semibold"
                    >
                      <span>Update via SSH</span>
                    </button>
                  )}
                  {!isUpdating && (
                    <button
                      type="button"
                      aria-label="Dismiss update notice"
                      onClick={() => setDismissedProbeUpdateKey(dismissKey)}
                      className="p-1 rounded-lg app-text-muted hover:text-current transition-colors"
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
            );
          })()}

          {activeTab === 'overview' && (
            <OverviewView
              snapshot={snapshot}
              timeWindow={timeWindow}
              windowAvailability={windowAvailability}
              onChangeTimeWindow={setTimeWindow}
              unit={unit}
              timeFormat={activeTimeFormat}
              theme={activeTheme}
              featureVisibility={featureVisibility}
              onSelectHost={handleSelectHost}
              onSelectFilter={handleFilterConnections}
              onViewAllFlows={() => {
                if (!featureVisibility.connections) return;
                navigate('flows', 'list', '');
              }}
              onOpenHosts={() => {
                if (featureVisibility.devices) {
                  navigate('hosts', 'list', '');
                } else if (featureVisibility.trafficMap) {
                  navigate('map', 'list', '');
                }
              }}
              onRunSpeedTest={handleRunSpeedTest}
              onCancelSpeedTest={handleCancelSpeedTest}
              onClearSpeedTestHistory={handleClearSpeedTestHistory}
              onUpdateSpeedTestSchedule={handleUpdateSpeedTestSchedule}
            />
          )}

          {activeTab === 'flows' && featureVisibility.connections && (
            <FlowsView
              key={flowSearchSeed}
              flows={snapshot.flows}
              unit={unit}
              theme={activeTheme}
              initialSearch={flowSearchSeed}
              isRefreshing={flowsRefreshing}
              onRefresh={() => beginFlowsRefresh(true)}
              prefs={
                snapshot.serverConfig.tablePreferences?.connections ||
                DEFAULT_TABLE_PREFERENCES.connections
              }
              onUpdatePrefs={handleUpdateConnectionsPrefs}
              onSelectFlow={setSelectedFlow}
            />
          )}

          {activeTab === 'hosts' && featureVisibility.devices && (
            <HostsView
              hosts={snapshot.hosts}
              detectedSubnets={snapshot.detectedSubnets || []}
              unit={unit}
              theme={activeTheme}
              prefs={
                snapshot.serverConfig.tablePreferences?.devices ||
                DEFAULT_TABLE_PREFERENCES.devices
              }
              onUpdatePrefs={handleUpdateDevicesPrefs}
              onInspectHostFlows={handleSelectHost}
              onSaveAlias={handleSaveDeviceAlias}
              onDeleteAlias={handleDeleteDeviceAlias}
            />
          )}

          {activeTab === 'map' && featureVisibility.trafficMap && (
            <TrafficMapView
              snapshot={snapshot}
              unit={unit}
              theme={activeTheme}
              paused={paused}
              connectionsEnabled={featureVisibility.connections}
              onInspectHostFlows={handleSelectHost}
              onManageRouters={
                featureVisibility.agent ? () => openRoutersAndAgent('satellites') : undefined
              }
            />
          )}

          {activeTab === 'alerts' && featureVisibility.alerts && (
            <AlertsView
              rules={snapshot.rules}
              alerts={snapshot.alerts}
              notifications={snapshot.notifications}
              timeFormat={activeTimeFormat}
              onSaveRules={handleSaveRules}
              onSaveNotifications={handleSaveNotifications}
              onTestNotification={handleTestNotification}
              onAcknowledgeAlert={handleAcknowledgeAlert}
              onClearAlerts={handleClearAlerts}
            />
          )}

          {activeTab === 'setup' && featureVisibility.agent && (
            <SetupView
              defaultToken={snapshot.serverConfig.probeToken}
              defaultDhcpLeasesPath={snapshot.serverConfig.dhcpLeasesPath}
              probe={snapshot.probe}
              probeAutoUpdate={snapshot.serverConfig.probeAutoUpdate !== false}
              onToggleAutoUpdate={async (enabled) => {
                await handleSaveSettings({ probeAutoUpdate: enabled });
              }}
              onTriggerProbeUpdate={handleTriggerProbeUpdate}
              activeSection={routersSection}
              onChangeSection={setRoutersSection}
              satellites={snapshot.topology?.satellites || []}
              satelliteConfigs={snapshot.topology?.satelliteConfigs || []}
              unit={unit}
              onSaveSatellite={handleSaveSatellite}
              onDeleteSatellite={handleDeleteSatellite}
              onTestSatellite={handleTestSatellite}
            />
          )}

          {activeTab === 'settings' && (
            <SettingsView
              serverConfig={snapshot.serverConfig}
              serverStats={snapshot.serverStats}
              detectedSubnets={snapshot.detectedSubnets || []}
              sampleHostIp={snapshot.hosts[0]?.ip}
              unit={unit}
              onChangeUnit={setUnit}
              onSaveSettings={handleSaveSettings}
              onOpenRoutersTab={featureVisibility.agent ? openRoutersAndAgent : undefined}
              activeSection={settingsSection}
              onChangeSection={setSettingsSection}
            />
          )}
        </main>
        <footer className="px-4 sm:px-6 py-3.5 border-t app-border-frame lg:rounded-b-[13px] flex flex-wrap items-center justify-between gap-2 text-[11px] app-text-muted">
          <span className="tabular-nums">
            OrbiFlow · {snapshot.probe.hostname} ({snapshot.probe.iface})
          </span>
          <span className="font-mono tabular-nums">
            {snapshot.probe.mode === 'live'
              ? 'Live telemetry stream'
              : snapshot.probe.mode === 'simulator'
                ? 'Simulator active'
                : 'Awaiting router agent'}
          </span>
        </footer>
      </div>

      <FlowInspectorDrawer
        flow={selectedFlow}
        unit={unit}
        timeFormat={activeTimeFormat}
        theme={activeTheme}
        onClose={() => setSelectedFlow(null)}
        onFilterByHost={handleFilterConnections}
      />

      <CommandPalette
        open={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
        hosts={snapshot.hosts}
        featureVisibility={featureVisibility}
        paused={paused}
        themeMode={themeMode}
        sidebarCollapsed={sidebarCollapsed}
        canRunSpeedTest={featureVisibility.speedTest}
        onExecute={handlePaletteAction}
      />
    </div>
  );
}

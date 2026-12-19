import express from 'express';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'http';
import net from 'node:net';
import path from 'path';
import { performance } from 'node:perf_hooks';
import zlib from 'node:zlib';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import { TrafficMonitorEngine, exportFlowsToCsv } from './src/lib/telemetryEngine';
import { generatePythonProbe, getCanonicalProbeScriptInfo } from './src/lib/probeTemplates';
import { OrbiProbeSimulator } from './server/simulator';
import { RdnsCache } from './server/rdnsCache';
import { LanResolver } from './server/lanResolver';
import {
  DEFAULT_SERVICE_DISCOVERY_ENABLED,
  DEFAULT_SERVICE_DISCOVERY_INTERVAL_SEC,
  LanServiceDiscovery,
  clampServiceDiscoveryIntervalSec,
} from './server/serviceDiscovery';
import { NotificationDispatcher } from './server/notifications';
import {
  SatelliteSshPoller,
  hasSatelliteParentCycle,
  sanitizeSatelliteParentId,
  sanitizeSatellitePortsConfig,
  validateSatelliteInput,
} from './server/satellitePoller';
import { deployAndRestartRouterAgent } from './server/routerDeployer';
import {
  runCloudflareSpeedTest,
  sanitizeSpeedTestMode,
  sanitizeSpeedTestScheduleMin,
} from './server/speedTest';
import { toPublicSatelliteConfig } from './src/lib/topology';
import {
  DEFAULT_FEATURE_VISIBILITY,
  DEFAULT_TABLE_PREFERENCES,
  sanitizeFeatureVisibility,
  sanitizeTablePreferences,
  validateDhcpLeasesPath,
  validateDnsServer,
} from './src/lib/tablePreferences';
import {
  DEFAULT_CACHE_DIR,
  DEFAULT_CONFIG_DIR,
  LEGACY_STATIC_PROBE_TOKEN,
  PersistenceStore,
  generateRandomProbeToken,
} from './server/storage';
import { sanitizeVlanConfigs } from './src/lib/vlanUtils';
import { isPrivateIp } from './src/lib/formatters';
import {
  buildDeltaPayload,
  buildInitPayload,
  filterWireClientLinks,
  parseClientSubscription,
  type DashboardDelta,
  type WsClientState,
} from './src/lib/wsProtocol';
import type {
  AlertEvent,
  AlertRule,
  NotificationConfig,
  PersistenceMode,
  ProbeSnapshot,
  SatelliteConfig,
  SpeedTestMode,
  SpeedTestTrigger,
  TimeFormat,
  VlanConfig,
} from './src/types/telemetry';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function readCliFlag(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  const prefix = `${flag}=`;
  const eqArg = process.argv.find((a) => a.startsWith(prefix));
  return eqArg ? eqArg.slice(prefix.length) : undefined;
}

const parsedPort = Number(readCliFlag('--port') || process.env.PORT || 3000);
const SERVER_PORT =
  Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 3000;
const SERVER_HOST = readCliFlag('--host') || '0.0.0.0';
const DIST_PATH = path.resolve(__dirname, 'dist');
const IS_DEV =
  process.argv.includes('--dev') || !fs.existsSync(path.join(DIST_PATH, 'index.html'));

const DEFAULT_STORAGE_MODE: PersistenceMode = 'memory';
const DEFAULT_RDNS_ENABLED = true;
const DEFAULT_RDNS_TTL_SEC = 3600;
const DEFAULT_LAN_DNS_ENABLED = true;
const DEFAULT_LAN_DNS_SERVER = '';
const DEFAULT_LAN_DNS_TTL_SEC = 300;
const DEFAULT_STRIP_LAN_DOMAIN = true;
const DEFAULT_INFER_DEVICE_NAMES = true;
const DEFAULT_ISP_NAME = 'Internet';
const DEFAULT_ISP_MAX_DOWN_MBPS = 1000;
const DEFAULT_ISP_MAX_UP_MBPS = 200;
const DEFAULT_TIME_FORMAT: TimeFormat = '12h';

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  // Lightweight zero-dependency gzip compression for /api JSON responses > 1 KB
  app.use('/api', (req, res, next) => {
    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    if (!/\bgzip\b/i.test(acceptEncoding)) {
      next();
      return;
    }
    const origJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      const jsonStr = JSON.stringify(body);
      if (jsonStr.length < 1024) {
        return origJson(body);
      }
      const compressed = zlib.gzipSync(Buffer.from(jsonStr, 'utf8'), { level: 6 });
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', String(compressed.length));
      return res.send(compressed);
    }) as typeof res.json;
    next();
  });

  const storage = new PersistenceStore(
    DEFAULT_STORAGE_MODE,
    DEFAULT_CONFIG_DIR,
    DEFAULT_CACHE_DIR
  );
  const rdnsCache = new RdnsCache({
    enabled: DEFAULT_RDNS_ENABLED,
    ttlSec: DEFAULT_RDNS_TTL_SEC,
    skipPrivate: true,
  });
  const lanResolver = new LanResolver({
    enabled: DEFAULT_LAN_DNS_ENABLED,
    server: DEFAULT_LAN_DNS_SERVER,
    ttlSec: DEFAULT_LAN_DNS_TTL_SEC,
    stripDomain: DEFAULT_STRIP_LAN_DOMAIN,
  });
  const serviceDiscovery = new LanServiceDiscovery({
    enabled: DEFAULT_SERVICE_DISCOVERY_ENABLED,
    intervalSec: DEFAULT_SERVICE_DISCOVERY_INTERVAL_SEC,
  });
  const notifier = new NotificationDispatcher();

  const engine = new TrafficMonitorEngine();
  engine.setSimulatorAvailable(IS_DEV);

  let activeProbeToken = '';
  let needsInitialConfigWrite = false;
  let initialProbeAutoUpdate = true;
  let initialSimulatorEnabled = IS_DEV;
  let initialInferDeviceNames = DEFAULT_INFER_DEVICE_NAMES;
  let initialDhcpLeasesPath = '';
  let initialIspName = DEFAULT_ISP_NAME;
  let initialIspMaxDownMbps = DEFAULT_ISP_MAX_DOWN_MBPS;
  let initialIspMaxUpMbps = DEFAULT_ISP_MAX_UP_MBPS;
  let initialSpeedTestScheduleMin = 0;
  let initialTimeFormat: TimeFormat = DEFAULT_TIME_FORMAT;
  let initialVlans: VlanConfig[] = [];
  let initialTablePreferences = sanitizeTablePreferences(DEFAULT_TABLE_PREFERENCES);
  let initialFeatureVisibility = sanitizeFeatureVisibility(DEFAULT_FEATURE_VISIBILITY);
  let initialSatellites: SatelliteConfig[] = [];

  // Load persistent user config from /config/config.json before loading cached traffic history
  const savedUserConfig = storage.loadUserConfig();
  if (savedUserConfig) {
    const savedToken =
      typeof savedUserConfig.probeToken === 'string' ? savedUserConfig.probeToken.trim() : '';
    if (savedToken && savedToken !== LEGACY_STATIC_PROBE_TOKEN) {
      activeProbeToken = savedToken;
    } else {
      activeProbeToken = generateRandomProbeToken();
      needsInitialConfigWrite = true;
    }

    if (typeof savedUserConfig.probeAutoUpdate === 'boolean') {
      initialProbeAutoUpdate = savedUserConfig.probeAutoUpdate;
    }
    if (IS_DEV && typeof savedUserConfig.simulatorEnabled === 'boolean') {
      initialSimulatorEnabled = savedUserConfig.simulatorEnabled;
    }
    if (savedUserConfig.persistenceMode === 'memory' || savedUserConfig.persistenceMode === 'disk') {
      storage.setMode(savedUserConfig.persistenceMode);
    }
    if (typeof savedUserConfig.cacheDir === 'string' && savedUserConfig.cacheDir.trim()) {
      storage.setCacheDir(savedUserConfig.cacheDir);
    }
    const savedRdnsServer =
      typeof savedUserConfig.rdnsServer === 'string'
        ? validateDnsServer(savedUserConfig.rdnsServer)
        : { ok: true, value: '' };
    rdnsCache.updateConfig({
      enabled: true,
      server: savedRdnsServer.ok ? savedRdnsServer.value : '',
      ttlSec:
        typeof savedUserConfig.rdnsTtlSec === 'number' ? savedUserConfig.rdnsTtlSec : undefined,
      skipPrivate:
        typeof savedUserConfig.rdnsSkipPrivate === 'boolean'
          ? savedUserConfig.rdnsSkipPrivate
          : undefined,
    });
    lanResolver.updateConfig({
      enabled:
        typeof savedUserConfig.lanDnsEnabled === 'boolean'
          ? savedUserConfig.lanDnsEnabled
          : undefined,
      server:
        typeof savedUserConfig.lanDnsServer === 'string'
          ? savedUserConfig.lanDnsServer
          : undefined,
      ttlSec:
        typeof savedUserConfig.lanDnsTtlSec === 'number'
          ? savedUserConfig.lanDnsTtlSec
          : undefined,
      stripDomain:
        typeof savedUserConfig.stripLanDomain === 'boolean'
          ? savedUserConfig.stripLanDomain
          : undefined,
    });
    if (
      typeof savedUserConfig.serviceDiscoveryEnabled === 'boolean' ||
      savedUserConfig.serviceDiscoveryIntervalSec !== undefined
    ) {
      serviceDiscovery.updateConfig({
        enabled:
          typeof savedUserConfig.serviceDiscoveryEnabled === 'boolean'
            ? savedUserConfig.serviceDiscoveryEnabled
            : undefined,
        intervalSec:
          savedUserConfig.serviceDiscoveryIntervalSec !== undefined
            ? clampServiceDiscoveryIntervalSec(savedUserConfig.serviceDiscoveryIntervalSec)
            : undefined,
      });
    }
    if (typeof savedUserConfig.inferDeviceNames === 'boolean') {
      initialInferDeviceNames = savedUserConfig.inferDeviceNames;
    }
    if (typeof savedUserConfig.dhcpLeasesPath === 'string') {
      const validated = validateDhcpLeasesPath(savedUserConfig.dhcpLeasesPath);
      if (validated.ok) {
        initialDhcpLeasesPath = validated.value;
      }
    }
    if (typeof savedUserConfig.ispName === 'string' && savedUserConfig.ispName.trim()) {
      initialIspName = savedUserConfig.ispName.trim().slice(0, 48);
    }
    if (
      typeof savedUserConfig.ispMaxDownMbps === 'number' &&
      savedUserConfig.ispMaxDownMbps >= 1 &&
      savedUserConfig.ispMaxDownMbps <= 100_000
    ) {
      initialIspMaxDownMbps = Math.round(savedUserConfig.ispMaxDownMbps);
    }
    if (
      typeof savedUserConfig.ispMaxUpMbps === 'number' &&
      savedUserConfig.ispMaxUpMbps >= 1 &&
      savedUserConfig.ispMaxUpMbps <= 100_000
    ) {
      initialIspMaxUpMbps = Math.round(savedUserConfig.ispMaxUpMbps);
    }
    if (savedUserConfig.speedTestScheduleIntervalMin !== undefined) {
      initialSpeedTestScheduleMin = sanitizeSpeedTestScheduleMin(
        savedUserConfig.speedTestScheduleIntervalMin
      );
    }
    if (Array.isArray(savedUserConfig.speedTestHistory)) {
      engine.setSpeedTestHistory(savedUserConfig.speedTestHistory);
    }
    if (savedUserConfig.timeFormat === '12h' || savedUserConfig.timeFormat === '24h') {
      initialTimeFormat = savedUserConfig.timeFormat;
    }
    if (Array.isArray(savedUserConfig.vlans)) {
      initialVlans = sanitizeVlanConfigs(savedUserConfig.vlans);
    }
    if (savedUserConfig.tablePreferences) {
      initialTablePreferences = sanitizeTablePreferences(savedUserConfig.tablePreferences);
    }
    if (savedUserConfig.featureVisibility) {
      initialFeatureVisibility = sanitizeFeatureVisibility(savedUserConfig.featureVisibility);
    }
    if (Array.isArray(savedUserConfig.satellites)) {
      initialSatellites = savedUserConfig.satellites.filter(
        (s) => s && typeof s.id === 'string' && typeof s.host === 'string'
      );
    }
    if (savedUserConfig.deviceAliases && typeof savedUserConfig.deviceAliases === 'object') {
      engine.setDeviceAliases(savedUserConfig.deviceAliases);
    }
    if (savedUserConfig.notifications) {
      const cleanNotif = notifier.updateConfig(savedUserConfig.notifications);
      engine.updateNotifications(cleanNotif);
    }
    if (Array.isArray(savedUserConfig.rules) && savedUserConfig.rules.length > 0) {
      engine.mergeWithDefaultRules(savedUserConfig.rules);
    }
  } else {
    activeProbeToken = generateRandomProbeToken();
    needsInitialConfigWrite = true;
  }

  // Strictly disable simulator in production builds regardless of prior config
  engine.setSimulatorEnabled(IS_DEV ? initialSimulatorEnabled : false);

  engine.updateServerConfig({
    probeToken: activeProbeToken,
    probeAutoUpdate: initialProbeAutoUpdate,
    persistenceMode: storage.getMode(),
    cacheDir: storage.getConfiguredCacheDir(),
    rdnsEnabled: rdnsCache.getConfig().enabled,
    rdnsServer: rdnsCache.getConfig().server,
    rdnsTtlSec: rdnsCache.getConfig().ttlSec,
    rdnsSkipPrivate: rdnsCache.getConfig().skipPrivate,
    lanDnsEnabled: lanResolver.getConfig().enabled,
    lanDnsServer: lanResolver.getConfig().server,
    lanDnsTtlSec: lanResolver.getConfig().ttlSec,
    stripLanDomain: lanResolver.getConfig().stripDomain,
    serviceDiscoveryEnabled: serviceDiscovery.getConfig().enabled,
    serviceDiscoveryIntervalSec: serviceDiscovery.getConfig().intervalSec,
    inferDeviceNames: initialInferDeviceNames,
    dhcpLeasesPath: initialDhcpLeasesPath,
    ispName: initialIspName,
    ispMaxDownMbps: initialIspMaxDownMbps,
    ispMaxUpMbps: initialIspMaxUpMbps,
    speedTestScheduleIntervalMin: initialSpeedTestScheduleMin,
    timeFormat: initialTimeFormat,
    vlans: initialVlans,
    tablePreferences: initialTablePreferences,
    featureVisibility: initialFeatureVisibility,
  });

  // Restore cached traffic history if disk persistence is active
  const savedState = storage.loadState();
  if (savedState) {
    engine.hydrateFromStorage({
      ...savedState,
      rules: engine.getSnapshot().rules,
      serverConfig: engine.getSnapshot().serverConfig,
    });
  }

  const server = http.createServer(app);
  const ingestWss = new WebSocketServer({ noServer: true });
  const dashboardWss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: {
      zlibDeflateOptions: { level: 3, memLevel: 7 },
      threshold: 512,
    },
  });

  const dashboardClients = new WeakMap<WebSocket, WsClientState>();
  const WS_BACKPRESSURE_LIMIT_BYTES = 256 * 1024;

  const broadcastDashboardEvent = (event: { type: string; data: unknown }) => {
    if (dashboardWss.clients.size === 0) return;
    const msg = JSON.stringify(event);
    for (const client of dashboardWss.clients) {
      if (client.readyState === WebSocket.OPEN && client.bufferedAmount <= WS_BACKPRESSURE_LIMIT_BYTES) {
        client.send(msg);
      }
    }
  };

  const sendDeltaToClient = (
    client: WebSocket,
    snap: ReturnType<TrafficMonitorEngine['getSnapshot']>,
    revs: ReturnType<TrafficMonitorEngine['getRevisions']>,
    forceProbeKpis: boolean
  ) => {
    if (client.readyState !== WebSocket.OPEN) return;
    const state = dashboardClients.get(client);
    if (!state) return;

    // Backpressure protection: drop frames for congested/sleeping tabs and resync cleanly once drained
    if (client.bufferedAmount > WS_BACKPRESSURE_LIMIT_BYTES) {
      state.needsHistoryResync = true;
      return;
    }

    const delta = buildDeltaPayload(snap, revs, state, { forceProbeKpis });
    if (!delta) return;
    client.send(JSON.stringify({ type: 'traffic:delta', data: delta }));
  };

  let lastTelemetryBroadcastAt = 0;
  let telemetryBroadcastTimer: ReturnType<typeof setTimeout> | null = null;
  const MIN_TELEMETRY_BROADCAST_MS = 2_200;
  const TARGET_TELEMETRY_PACE_MS = 3_000;

  const broadcastDashboardDelta = (forceProbeKpis = false) => {
    if (dashboardWss.clients.size === 0) return;
    const snap = engine.getSnapshot();
    const revs = engine.getRevisions();
    for (const client of dashboardWss.clients) {
      sendDeltaToClient(client, snap, revs, forceProbeKpis);
    }
  };

  const scheduleTelemetryBroadcast = () => {
    const now = Date.now();
    const elapsed = now - lastTelemetryBroadcastAt;
    if (elapsed >= MIN_TELEMETRY_BROADCAST_MS) {
      if (telemetryBroadcastTimer) {
        clearTimeout(telemetryBroadcastTimer);
        telemetryBroadcastTimer = null;
      }
      lastTelemetryBroadcastAt = now;
      broadcastDashboardDelta(true);
      return;
    }
    if (telemetryBroadcastTimer) return;
    const delay = Math.max(250, TARGET_TELEMETRY_PACE_MS - elapsed);
    telemetryBroadcastTimer = setTimeout(() => {
      telemetryBroadcastTimer = null;
      lastTelemetryBroadcastAt = Date.now();
      broadcastDashboardDelta(true);
    }, delay);
  };

  const satellitePoller = new SatelliteSshPoller((satellites) => {
    engine.setSshSatellites(satellites);
    const activelyTicking = engine.hasActiveLiveProbe() || engine.isSimulatorEnabled();
    if (!activelyTicking) {
      broadcastDashboardDelta(false);
    }
  });

  if (initialSatellites.length > 0) {
    satellitePoller.setConfigs(initialSatellites);
    engine.setSatelliteConfigs(satellitePoller.getConfigs().map(toPublicSatelliteConfig));
  }

  const measureIcmpPingMs = (target: string): Promise<number | null> =>
    new Promise((resolve) => {
      execFile(
        'ping',
        ['-c', '1', '-W', '2', target],
        { timeout: 3000, maxBuffer: 4096 },
        (err, stdout) => {
          if (err || !stdout) {
            resolve(null);
            return;
          }
          const match = stdout.match(/time\s*([=<])\s*([\d.]+)\s*ms/i);
          if (!match) {
            resolve(null);
            return;
          }
          const op = match[1];
          const val = parseFloat(match[2]);
          if (!Number.isFinite(val) || val < 0) {
            resolve(null);
            return;
          }
          if (op === '<' && val <= 1) {
            resolve(0.5);
            return;
          }
          resolve(val < 1 ? Math.min(0.99, Number(val.toFixed(2))) : Math.round(val));
        }
      );
    });

  let wanPingInFlight = false;
  let lastServerPingTarget = '';
  const pollServerWanPing = async () => {
    if (wanPingInFlight) return;
    if (!engine.hasActiveLiveProbe() && engine.isSimulatorEnabled()) return;
    const wanIp = engine.getSnapshot().topology?.wan?.ip?.trim();
    if (!wanIp || net.isIP(wanIp) === 0) return;
    wanPingInFlight = true;
    try {
      const rtt = await measureIcmpPingMs(wanIp);
      if (rtt !== null) {
        lastServerPingTarget = wanIp;
        const changed = engine.setServerWanPing(rtt, wanIp);
        if (changed) {
          broadcastDashboardDelta(false);
        }
      }
    } finally {
      wanPingInFlight = false;
    }
  };
  void pollServerWanPing();
  const wanPingTimer = setInterval(() => {
    void pollServerWanPing();
  }, 15_000);
  wanPingTimer.unref?.();

  const persistUserConfig = () => {
    const snap = engine.getSnapshot();
    storage.saveUserConfig({
      probeToken: snap.serverConfig.probeToken,
      probeAutoUpdate: snap.serverConfig.probeAutoUpdate !== false,
      simulatorEnabled: IS_DEV ? engine.isSimulatorEnabled() : false,
      persistenceMode: snap.serverConfig.persistenceMode,
      cacheDir: snap.serverConfig.cacheDir,
      rdnsEnabled: snap.serverConfig.rdnsEnabled,
      rdnsServer: snap.serverConfig.rdnsServer,
      rdnsTtlSec: snap.serverConfig.rdnsTtlSec,
      rdnsSkipPrivate: snap.serverConfig.rdnsSkipPrivate,
      lanDnsEnabled: snap.serverConfig.lanDnsEnabled,
      lanDnsServer: snap.serverConfig.lanDnsServer,
      lanDnsTtlSec: snap.serverConfig.lanDnsTtlSec,
      stripLanDomain: snap.serverConfig.stripLanDomain,
      serviceDiscoveryEnabled: snap.serverConfig.serviceDiscoveryEnabled,
      serviceDiscoveryIntervalSec: snap.serverConfig.serviceDiscoveryIntervalSec,
      inferDeviceNames: snap.serverConfig.inferDeviceNames,
      dhcpLeasesPath: snap.serverConfig.dhcpLeasesPath,
      ispName: snap.serverConfig.ispName,
      ispMaxDownMbps: snap.serverConfig.ispMaxDownMbps,
      ispMaxUpMbps: snap.serverConfig.ispMaxUpMbps,
      speedTestScheduleIntervalMin: snap.serverConfig.speedTestScheduleIntervalMin,
      speedTestHistory: snap.speedTestHistory,
      timeFormat: snap.serverConfig.timeFormat,
      vlans: snap.serverConfig.vlans || [],
      tablePreferences: snap.serverConfig.tablePreferences,
      featureVisibility: snap.serverConfig.featureVisibility,
      satellites: satellitePoller.getConfigs(),
      deviceAliases: engine.getDeviceAliases(),
      notifications: notifier.getConfig(),
      rules: snap.rules,
    });
  };

  if (needsInitialConfigWrite) {
    persistUserConfig();
  }

  // Dev-only simulator (never instantiated or seeded in production builds)
  const simulator = IS_DEV ? new OrbiProbeSimulator() : null;

  let lanDnsRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleLanHostnameBroadcast = () => {
    if (lanDnsRefreshTimer) return;
    lanDnsRefreshTimer = setTimeout(() => {
      lanDnsRefreshTimer = null;
      const updated = engine.refreshLanHostnames(
        (ip) => lanResolver.lookup(ip),
        (ip) => serviceDiscovery.lookup(ip)
      );
      syncStatsAndPersist();
      // While a live probe or simulator is actively ticking every 3s, let the updated hostnames
      // ride on the very next synchronized telemetry tick so Flows & Connections stay in strict
      // lockstep with the graph cadence instead of flashing mid-tick.
      const activelyTicking = engine.hasActiveLiveProbe() || engine.isSimulatorEnabled();
      if (updated && !activelyTicking) {
        broadcastDashboardDelta(false);
      }
    }, 350);
  };

  lanResolver.setOnResolved(() => {
    scheduleLanHostnameBroadcast();
  });
  serviceDiscovery.setOnDiscovered(() => {
    scheduleLanHostnameBroadcast();
  });
  if (serviceDiscovery.isEnabled()) {
    serviceDiscovery.start();
  }

  const deriveLanFallbackDnsServers = (
    wanDns?: string[],
    lanSubnets?: Array<{ cidr: string; iface?: string; vlanId?: number }>
  ): string[] => {
    const candidates: string[] = [];
    if (Array.isArray(wanDns)) {
      for (const ip of wanDns) {
        if (typeof ip === 'string' && isPrivateIp(ip.trim()) && !ip.trim().startsWith('127.')) {
          candidates.push(ip.trim());
        }
      }
    }
    const snap = engine.getSnapshot();
    const primarySubnet =
      snap.detectedSubnets?.find((s) => s.isPrimary) || snap.detectedSubnets?.[0];
    const probePrimary = Array.isArray(lanSubnets)
      ? lanSubnets.find(
          (s) => s.vlanId === undefined && (s.iface === 'br0' || s.iface === 'br-lan' || s.iface === 'eth1')
        ) || lanSubnets[0]
      : undefined;
    const cidr = primarySubnet?.cidr || probePrimary?.cidr;
    if (cidr) {
      const base = cidr.split('/')[0];
      const parts = base.split('.');
      if (parts.length === 4) {
        const gw = `${parts[0]}.${parts[1]}.${parts[2]}.1`;
        if (isPrivateIp(gw)) candidates.push(gw);
      }
    }
    return Array.from(new Set(candidates));
  };

  const needsSimulatorSeed =
    IS_DEV && Boolean(simulator) && engine.isSimulatorEnabled() && engine.getSnapshot().history.length === 0;
  let simulatorSeedDone = !needsSimulatorSeed;

  const seedSimulatorHistoryAsync = async () => {
    if (!needsSimulatorSeed || !simulator) return;
    try {
      const now = Date.now();
      const sixHoursAgo = now - 360 * 60_000;
      const CHUNK_SIZE = 120;

      // Seed 298 minutes of 1m rollups followed by 62 minutes of 3s high-res samples
      // in non-blocking chunks so port 3000 responds immediately during startup.
      for (let m = 0; m < 298; m++) {
        if (engine.hasActiveLiveProbe() || !engine.isSimulatorEnabled()) break;
        engine.ingest(simulator.nextSnapshot(sixHoursAgo + m * 60_000, 60));
        if ((m + 1) % CHUNK_SIZE === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      const totalRecentTicks = 1240; // 62 minutes at 3s intervals
      const startRecent = now - totalRecentTicks * 3_000;
      for (let s = 0; s <= totalRecentTicks; s++) {
        if (engine.hasActiveLiveProbe() || !engine.isSimulatorEnabled()) break;
        const resolveNames = s >= totalRecentTicks - 10;
        engine.ingest(
          simulator.nextSnapshot(startRecent + s * 3_000, 3),
          resolveNames ? (ip) => rdnsCache.lookup(ip) : undefined,
          resolveNames ? (ip) => lanResolver.lookup(ip) : undefined
        );
        if ((s + 1) % CHUNK_SIZE === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      lanResolver.setFallbackServers(deriveLanFallbackDnsServers());
      for (const client of dashboardWss.clients) {
        const st = dashboardClients.get(client);
        if (st) st.needsHistoryResync = true;
      }
      broadcastDashboardDelta(true);
    } finally {
      simulatorSeedDone = true;
    }
  };

  const dispatchAlertsAsync = (alerts: AlertEvent[]) => {
    for (const alert of alerts) {
      broadcastDashboardEvent({ type: 'alert:fired', data: alert });
      void notifier.dispatchAlert(alert).catch(() => {});
    }
  };

  let activeSpeedTestAbort: AbortController | null = null;
  let speedTestScheduleTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSpeedTestProgressBroadcastAt = 0;

  const configureSpeedTestScheduler = () => {
    if (speedTestScheduleTimer) {
      clearTimeout(speedTestScheduleTimer);
      speedTestScheduleTimer = null;
    }
    const intervalMin = sanitizeSpeedTestScheduleMin(
      engine.getSnapshot().serverConfig.speedTestScheduleIntervalMin
    );
    if (intervalMin <= 0) {
      engine.setSpeedTestStatus({ nextScheduledRunAt: undefined });
      return;
    }
    const delayMs = intervalMin * 60_000;
    const nextRunAt = Date.now() + delayMs;
    engine.setSpeedTestStatus({ nextScheduledRunAt: nextRunAt });
    speedTestScheduleTimer = setTimeout(() => {
      speedTestScheduleTimer = null;
      void executeSpeedTest('scheduled');
    }, delayMs);
    speedTestScheduleTimer.unref?.();
  };

  const executeSpeedTest = async (trigger: SpeedTestTrigger, requestedMode?: SpeedTestMode) => {
    if (activeSpeedTestAbort) {
      return engine.getSpeedTestStatus();
    }
    const mode = sanitizeSpeedTestMode(requestedMode);
    const controller = new AbortController();
    activeSpeedTestAbort = controller;
    lastSpeedTestProgressBroadcastAt = 0;

    engine.setSpeedTestStatus({
      state: 'running',
      phase: 'latency',
      mode,
      activeStreamMode: undefined,
      multiStreams: undefined,
      progressPct: 2,
      trigger,
      startedAt: Date.now(),
      liveDownloadMbps: undefined,
      liveSingleDownloadMbps: undefined,
      liveUploadMbps: undefined,
      liveSingleUploadMbps: undefined,
      livePingMs: undefined,
      liveJitterMs: undefined,
      lastError: undefined,
    });
    broadcastDashboardDelta(false);

    try {
      const result = await runCloudflareSpeedTest({
        mode,
        signal: controller.signal,
        onProgress: (update) => {
          if (controller.signal.aborted) return;
          engine.setSpeedTestStatus({
            state: 'running',
            phase: update.phase,
            mode: update.mode ?? mode,
            activeStreamMode: update.activeStreamMode,
            ...(update.multiStreams !== undefined ? { multiStreams: update.multiStreams } : {}),
            progressPct: update.progressPct,
            ...(update.livePingMs !== undefined ? { livePingMs: update.livePingMs } : {}),
            ...(update.liveJitterMs !== undefined ? { liveJitterMs: update.liveJitterMs } : {}),
            ...(update.liveDownloadMbps !== undefined
              ? { liveDownloadMbps: update.liveDownloadMbps }
              : {}),
            ...(update.liveSingleDownloadMbps !== undefined
              ? { liveSingleDownloadMbps: update.liveSingleDownloadMbps }
              : {}),
            ...(update.liveUploadMbps !== undefined
              ? { liveUploadMbps: update.liveUploadMbps }
              : {}),
            ...(update.liveSingleUploadMbps !== undefined
              ? { liveSingleUploadMbps: update.liveSingleUploadMbps }
              : {}),
            ...(update.serverLocation ? { serverLocation: update.serverLocation } : {}),
          });
          const now = Date.now();
          if (now - lastSpeedTestProgressBroadcastAt >= 280) {
            lastSpeedTestProgressBroadcastAt = now;
            broadcastDashboardDelta(false);
          }
        },
      });

      const { newAlerts } = engine.recordSpeedTestResult({
        trigger,
        ...result,
      });
      configureSpeedTestScheduler();
      persistUserConfig();
      storage.saveState(engine.getExportableState(), true);
      broadcastDashboardDelta(false);
      dispatchAlertsAsync(newAlerts);
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        engine.setSpeedTestStatus({ state: 'idle' });
      } else {
        engine.setSpeedTestStatus({
          state: 'error',
          progressPct: 0,
          lastError: err instanceof Error ? err.message : 'Speed test failed',
        });
      }
      configureSpeedTestScheduler();
      broadcastDashboardDelta(false);
    } finally {
      if (activeSpeedTestAbort === controller) {
        activeSpeedTestAbort = null;
      }
    }
    return engine.getSpeedTestStatus();
  };

  configureSpeedTestScheduler();

  const syncStatsAndPersist = () => {
    const rStats = rdnsCache.getStats();
    const lStats = lanResolver.getStats();
    const sStats = storage.getStats();
    engine.setServerStats({
      configPath: sStats.configPath,
      activeCacheDir: sStats.activeCacheDir,
      persistedSnapshots: sStats.persistedSnapshots,
      diskLogSizeBytes: sStats.diskLogSizeBytes,
      rdnsCacheSize: rStats.size,
      rdnsHits: rStats.hits,
      rdnsMisses: rStats.misses,
      lanDnsCacheSize: lStats.size,
      lanDnsHits: lStats.hits,
      lanDnsMisses: lStats.misses,
      lanDnsResolved: lStats.resolved,
      serviceDiscoveryCount: serviceDiscovery.getStats().discoveredCount,
    });
  };

  const handleIngestSnapshot = (snapshot: ProbeSnapshot) => {
    lanResolver.setFallbackServers(
      deriveLanFallbackDnsServers(snapshot.wan?.dns, snapshot.subnets)
    );
    const { dashboard, newAlerts } = engine.ingest(
      snapshot,
      (ip) => rdnsCache.lookup(ip),
      (ip) => lanResolver.lookup(ip),
      (ip) => (serviceDiscovery.isEnabled() ? serviceDiscovery.lookup(ip) : null)
    );
    // Trigger lightweight unicast NetBIOS/mDNS probes for live LAN hosts without a resolved name
    if (snapshot.source === 'live' && serviceDiscovery.isEnabled()) {
      const probeTargets = dashboard.hosts
        .filter((h) => h.nameSource === 'ip' || h.nameSource === 'fingerprint')
        .map((h) => h.ip);
      if (probeTargets.length > 0) {
        serviceDiscovery.probeIps(probeTargets);
      }
    }
    // Refresh fallbacks after ingest in case detectedSubnets just identified the primary LAN
    lanResolver.setFallbackServers(
      deriveLanFallbackDnsServers(snapshot.wan?.dns, snapshot.subnets)
    );
    if (
      snapshot.source === 'live' &&
      snapshot.wan?.ip &&
      net.isIP(snapshot.wan.ip.trim()) !== 0 &&
      snapshot.wan.ip.trim() !== lastServerPingTarget
    ) {
      void pollServerWanPing();
    }
    storage.appendSnapshotLog({
      timestamp: snapshot.timestamp,
      rxBps: dashboard.kpis.rxBps,
      txBps: dashboard.kpis.txBps,
      activeFlows: dashboard.kpis.activeFlows,
      source: snapshot.source,
    });
    syncStatsAndPersist();
    storage.saveState(engine.getExportableState());

    scheduleTelemetryBroadcast();
    dispatchAlertsAsync(newAlerts);
  };

  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    const protocolHeader = request.headers['sec-websocket-protocol'];
    const protocols = (Array.isArray(protocolHeader) ? protocolHeader.join(',') : protocolHeader || '')
      .split(',')
      .map((p) => p.trim());

    if (url.pathname === '/ws/ingest') {
      const tokenHeader = request.headers['x-probe-token'];
      const queryToken = url.searchParams.get('token');
      const providedToken = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader || queryToken;

      const expectedToken = engine.getSnapshot().serverConfig.probeToken;
      if (expectedToken && providedToken !== expectedToken) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      ingestWss.handleUpgrade(request, socket, head, (ws) => {
        ingestWss.emit('connection', ws, request);
      });
    } else if (url.pathname === '/ws/dashboard') {
      dashboardWss.handleUpgrade(request, socket, head, (ws) => {
        dashboardWss.emit('connection', ws, request);
      });
    } else if (IS_DEV && (protocols.includes('vite-hmr') || protocols.includes('vite-ping'))) {
      return;
    } else {
      socket.destroy();
    }
  });

  const normalizeLiveTimestamp = (rawTs: unknown): number => {
    const serverNow = Date.now();
    if (typeof rawTs !== 'number' || !Number.isFinite(rawTs) || rawTs <= 0) {
      return serverNow;
    }
    // If router clock is skewed >15s from server time (e.g. NTP drift/step), align to server clock
    // so live charts and browser time windows stay strictly synchronized without false edge gaps.
    if (Math.abs(rawTs - serverNow) > 15_000) {
      return serverNow;
    }
    return Math.round(rawTs);
  };

  interface ConnectedProbeMeta {
    probeId: string;
    wsUrl: string;
    iface: string;
    intervalSec: number;
    dhcpLeasesPath: string;
    scriptVersion?: string;
    scriptHash?: string;
    selfUpdateSupported: boolean;
    scriptPath?: string;
    connectedAt: number;
  }

  interface AutoUpdateAttemptState {
    targetHash: string;
    attempts: number;
    lastAttemptAt: number;
    failed: boolean;
  }

  const canonicalProbeInfo = getCanonicalProbeScriptInfo();
  const AUTO_UPDATE_COOLDOWN_MS = 5 * 60_000;
  const AUTO_UPDATE_MAX_ATTEMPTS = 2;
  const UPDATE_CONFIRM_TIMEOUT_MS = 25_000;

  const activeProbeSocketsById = new Map<string, WebSocket>();
  const activeProbeMetaById = new Map<string, ConnectedProbeMeta>();
  const autoUpdateAttemptsByProbe = new Map<string, AutoUpdateAttemptState>();
  const probeUpdateTimersById = new Map<string, ReturnType<typeof setTimeout>>();
  const probeAutoScheduleTimersById = new Map<string, ReturnType<typeof setTimeout>>();

  const sanitizeProbeWsUrl = (rawUrl: unknown, requestHost?: string, forwardedProto?: string): string => {
    if (typeof rawUrl === 'string' && rawUrl.trim() && rawUrl.trim().length <= 512) {
      try {
        const parsed = new URL(rawUrl.trim());
        if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
          return parsed.toString();
        }
      } catch {
        // Fall through to derived host URL
      }
    }
    const cleanHost = (requestHost || `127.0.0.1:${SERVER_PORT}`).replace(/[^\w.:[\]-]/g, '');
    const proto = forwardedProto && forwardedProto.toLowerCase().includes('https') ? 'wss' : 'ws';
    return `${proto}://${cleanHost}/ws/ingest`;
  };

  const deriveHttpIngestUrl = (wsUrl: string): string => {
    try {
      const parsed = new URL(wsUrl);
      const httpProto = parsed.protocol === 'wss:' ? 'https:' : 'http:';
      return `${httpProto}//${parsed.host}/api/ingest`;
    } catch {
      return `http://127.0.0.1:${SERVER_PORT}/api/ingest`;
    }
  };

  const clearProbeUpdateTimers = (probeId: string) => {
    const watchdog = probeUpdateTimersById.get(probeId);
    if (watchdog) {
      clearTimeout(watchdog);
      probeUpdateTimersById.delete(probeId);
    }
    const autoTimer = probeAutoScheduleTimersById.get(probeId);
    if (autoTimer) {
      clearTimeout(autoTimer);
      probeAutoScheduleTimersById.delete(probeId);
    }
  };

  const triggerProbeSelfUpdate = (
    probeId: string,
    reason: 'auto' | 'manual'
  ): {
    ok: boolean;
    alreadyUpToDate?: boolean;
    skippedReason?: string;
    code?: 'disconnected' | 'legacy_probe' | 'already_updating' | 'cooldown';
    error?: string;
    targetVersion?: string;
    targetHash?: string;
  } => {
    const ws = activeProbeSocketsById.get(probeId);
    const meta = activeProbeMetaById.get(probeId);
    if (!ws || ws.readyState !== WebSocket.OPEN || !meta) {
      return {
        ok: false,
        code: 'disconnected',
        error: 'No live router agent is currently connected.',
      };
    }

    if (meta.scriptHash && meta.scriptHash === canonicalProbeInfo.hash) {
      return {
        ok: true,
        alreadyUpToDate: true,
        targetVersion: canonicalProbeInfo.version,
        targetHash: canonicalProbeInfo.hash,
      };
    }

    if (!meta.selfUpdateSupported) {
      return {
        ok: false,
        code: 'legacy_probe',
        error:
          'Connected router agent predates automatic over-the-air updates. Run a one-time SSH update from the Agent tab to enable automatic updates.',
      };
    }

    if (engine.getSnapshot().probe.updateState === 'updating' && probeUpdateTimersById.has(probeId)) {
      return {
        ok: false,
        code: 'already_updating',
        error: 'Router script update is already in progress.',
      };
    }

    const now = Date.now();
    const prevAttempt = autoUpdateAttemptsByProbe.get(probeId);
    if (reason === 'auto' && prevAttempt && prevAttempt.targetHash === canonicalProbeInfo.hash) {
      if (prevAttempt.attempts >= AUTO_UPDATE_MAX_ATTEMPTS && now - prevAttempt.lastAttemptAt < AUTO_UPDATE_COOLDOWN_MS) {
        return {
          ok: false,
          code: 'cooldown',
          skippedReason: 'Auto-update paused briefly after previous attempt.',
        };
      }
      if (now - prevAttempt.lastAttemptAt < 15_000) {
        return {
          ok: false,
          code: 'cooldown',
          skippedReason: 'Update attempt already triggered moments ago.',
        };
      }
    }

    const cfg = engine.getSnapshot().serverConfig;
    const script = generatePythonProbe({
      wsUrl: meta.wsUrl,
      httpUrl: deriveHttpIngestUrl(meta.wsUrl),
      token: cfg.probeToken,
      iface: meta.iface,
      intervalSec: meta.intervalSec,
      probeId: meta.probeId,
      dhcpLeasesPath: meta.dhcpLeasesPath || cfg.dhcpLeasesPath,
    });
    const sha256 = crypto.createHash('sha256').update(script, 'utf8').digest('hex');

    const nextAttempts =
      prevAttempt && prevAttempt.targetHash === canonicalProbeInfo.hash
        ? prevAttempt.attempts + 1
        : 1;
    autoUpdateAttemptsByProbe.set(probeId, {
      targetHash: canonicalProbeInfo.hash,
      attempts: reason === 'manual' ? 1 : nextAttempts,
      lastAttemptAt: now,
      failed: false,
    });

    try {
      ws.send(
        JSON.stringify({
          type: 'probe:update',
          version: canonicalProbeInfo.version,
          hash: canonicalProbeInfo.hash,
          sha256,
          script,
        })
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to send update over WebSocket';
      engine.setProbeUpdateState('error', msg);
      broadcastDashboardDelta(true);
      return { ok: false, error: msg };
    }

    clearProbeUpdateTimers(probeId);
    engine.setProbeUpdateState(
      'updating',
      reason === 'auto'
        ? `Auto-updating router script to v${canonicalProbeInfo.version}...`
        : `Updating router script to v${canonicalProbeInfo.version}...`
    );
    broadcastDashboardDelta(true);

    const watchdog = setTimeout(() => {
      probeUpdateTimersById.delete(probeId);
      const curProbe = engine.getSnapshot().probe;
      if (curProbe.updateState === 'updating' && curProbe.scriptHash !== canonicalProbeInfo.hash) {
        const curAttempt = autoUpdateAttemptsByProbe.get(probeId);
        if (curAttempt) curAttempt.failed = true;
        engine.setProbeUpdateState(
          'error',
          'Router agent did not reconnect with the updated script within 25s'
        );
        broadcastDashboardDelta(true);
      }
    }, UPDATE_CONFIRM_TIMEOUT_MS);
    watchdog.unref?.();
    probeUpdateTimersById.set(probeId, watchdog);

    return {
      ok: true,
      targetVersion: canonicalProbeInfo.version,
      targetHash: canonicalProbeInfo.hash,
    };
  };

  const claimProbeSocket = (probeId: string, ws: WebSocket) => {
    const existing = activeProbeSocketsById.get(probeId);
    if (existing && existing !== ws) {
      try {
        existing.terminate();
      } catch {
        // Ignore already-closed stale probe socket
      }
    }
    activeProbeSocketsById.set(probeId, ws);
  };

  ingestWss.on('connection', (ws, request) => {
    let connectedProbeId = 'router-wan';
    const requestHost = typeof request.headers.host === 'string' ? request.headers.host : undefined;
    const forwardedProto = Array.isArray(request.headers['x-forwarded-proto'])
      ? request.headers['x-forwarded-proto'][0]
      : request.headers['x-forwarded-proto'];

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'probe:hello') {
          const cleanProbeId =
            typeof msg.probeId === 'string' && msg.probeId.trim()
              ? msg.probeId.trim().slice(0, 64)
              : connectedProbeId;
          connectedProbeId = cleanProbeId;
          claimProbeSocket(connectedProbeId, ws);

          const rawIface = typeof msg.iface === 'string' ? msg.iface.trim() : '';
          const cleanIface = /^[a-zA-Z0-9._-]{1,32}$/.test(rawIface) ? rawIface : 'eth0';
          const rawInterval = Number(msg.intervalSec);
          const cleanInterval =
            Number.isFinite(rawInterval) && rawInterval >= 1 && rawInterval <= 60
              ? Math.round(rawInterval)
              : 3;
          const leasesCheck = validateDhcpLeasesPath(msg.dhcpLeasesPath);
          const cleanDhcpLeases = leasesCheck.ok ? leasesCheck.value : '';
          const cleanWsUrl = sanitizeProbeWsUrl(msg.wsUrl, requestHost, forwardedProto);

          const probeMeta: ConnectedProbeMeta = {
            probeId: connectedProbeId,
            wsUrl: cleanWsUrl,
            iface: cleanIface,
            intervalSec: cleanInterval,
            dhcpLeasesPath: cleanDhcpLeases,
            scriptVersion:
              typeof msg.scriptVersion === 'string' && msg.scriptVersion.trim()
                ? msg.scriptVersion.trim().slice(0, 32)
                : undefined,
            scriptHash:
              typeof msg.scriptHash === 'string' && msg.scriptHash.trim()
                ? msg.scriptHash.trim().toLowerCase().slice(0, 64)
                : undefined,
            selfUpdateSupported: msg.selfUpdateSupported === true,
            scriptPath:
              typeof msg.scriptPath === 'string' && msg.scriptPath.trim()
                ? msg.scriptPath.trim().slice(0, 240)
                : undefined,
            connectedAt: Date.now(),
          };
          activeProbeMetaById.set(connectedProbeId, probeMeta);

          const status = engine.recordProbeHello({
            probeId: probeMeta.probeId,
            iface: probeMeta.iface,
            scriptVersion: probeMeta.scriptVersion,
            scriptHash: probeMeta.scriptHash,
            selfUpdateSupported: probeMeta.selfUpdateSupported,
            scriptPath: probeMeta.scriptPath,
          });

          if (!status.updateAvailable) {
            clearProbeUpdateTimers(connectedProbeId);
            autoUpdateAttemptsByProbe.delete(connectedProbeId);
          } else if (
            probeMeta.selfUpdateSupported &&
            engine.getSnapshot().serverConfig.probeAutoUpdate !== false
          ) {
            const existingTimer = probeAutoScheduleTimersById.get(connectedProbeId);
            if (existingTimer) clearTimeout(existingTimer);
            const autoTimer = setTimeout(() => {
              probeAutoScheduleTimersById.delete(connectedProbeId);
              if (engine.getSnapshot().serverConfig.probeAutoUpdate === false) return;
              triggerProbeSelfUpdate(connectedProbeId, 'auto');
            }, 1500);
            autoTimer.unref?.();
            probeAutoScheduleTimersById.set(connectedProbeId, autoTimer);
          }

          broadcastDashboardDelta(true);
          return;
        }

        if (msg.type === 'probe:update-ack') {
          const ackProbeId =
            typeof msg.probeId === 'string' && msg.probeId.trim()
              ? msg.probeId.trim().slice(0, 64)
              : connectedProbeId;
          const statusStr = typeof msg.status === 'string' ? msg.status : '';
          if (statusStr === 'restarting') {
            engine.setProbeUpdateState(
              'updating',
              `Applying v${canonicalProbeInfo.version} and restarting router agent...`
            );
            broadcastDashboardDelta(true);
          } else if (statusStr === 'error') {
            clearProbeUpdateTimers(ackProbeId);
            const attempt = autoUpdateAttemptsByProbe.get(ackProbeId);
            if (attempt) attempt.failed = true;
            const errMsg =
              typeof msg.error === 'string' && msg.error.trim()
                ? msg.error.trim().slice(0, 240)
                : 'Router agent rejected update';
            engine.setProbeUpdateState('error', errMsg);
            broadcastDashboardDelta(true);
          }
          return;
        }

        if (msg.type === 'probe:snapshot' && msg.data) {
          const snap: ProbeSnapshot = {
            ...msg.data,
            source: 'live',
            timestamp: normalizeLiveTimestamp(msg.data.timestamp),
          };
          connectedProbeId = snap.probeId || connectedProbeId;
          claimProbeSocket(connectedProbeId, ws);
          if (!activeProbeMetaById.has(connectedProbeId)) {
            activeProbeMetaById.set(connectedProbeId, {
              probeId: connectedProbeId,
              wsUrl: sanitizeProbeWsUrl(undefined, requestHost, forwardedProto),
              iface: snap.iface?.iface || 'eth0',
              intervalSec: 3,
              dhcpLeasesPath: '',
              selfUpdateSupported: false,
              connectedAt: Date.now(),
            });
          }
          handleIngestSnapshot(snap);
        }
      } catch {
        // Ignore malformed packets
      }
    });

    ws.on('close', () => {
      if (activeProbeSocketsById.get(connectedProbeId) === ws) {
        activeProbeSocketsById.delete(connectedProbeId);
        activeProbeMetaById.delete(connectedProbeId);
        const autoTimer = probeAutoScheduleTimersById.get(connectedProbeId);
        if (autoTimer) {
          clearTimeout(autoTimer);
          probeAutoScheduleTimersById.delete(connectedProbeId);
        }
        const offlineAlerts = engine.markProbeDisconnected(connectedProbeId);
        broadcastDashboardDelta(true);
        dispatchAlertsAsync(offlineAlerts);
      }
    });
  });

  dashboardWss.on('connection', (ws, request) => {
    const reqUrl = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    const initialSub = parseClientSubscription({
      tab: reqUrl.searchParams.get('tab'),
      subTab: reqUrl.searchParams.get('subTab'),
      visible: reqUrl.searchParams.get('visible'),
    });
    syncStatsAndPersist();
    const { payload, state } = buildInitPayload(
      engine.getSnapshot(),
      engine.getRevisions(),
      initialSub
    );
    dashboardClients.set(ws, state);
    ws.send(JSON.stringify({ type: 'traffic:init', data: payload }));

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg && msg.type === 'client:subscribe') {
          const cur = dashboardClients.get(ws);
          if (!cur) return;
          cur.sub = parseClientSubscription(msg);
          if (msg.forceRefresh === true) {
            if (cur.sub.tab === 'flows') cur.sentRevs.flows = -1;
            if (cur.sub.tab === 'overview') cur.sentRevs.clientLinks = -1;
            if (cur.sub.tab === 'hosts') {
              cur.sentRevs.hosts = -1;
              cur.sentRevs.topology = -1;
            }
          }
          sendDeltaToClient(ws, engine.getSnapshot(), engine.getRevisions(), false);
        }
      } catch {
        // Ignore malformed client control frames
      }
    });
  });

  // Dev-only simulator cadence (3s live updates)
  const simTimer =
    IS_DEV && simulator
      ? setInterval(() => {
          if (!simulatorSeedDone) return;
          if (engine.hasActiveLiveProbe()) return;
          if (!engine.isSimulatorEnabled()) return;
          handleIngestSnapshot(simulator.nextSnapshot(Date.now(), 3));
        }, 3000)
      : null;

  app.get('/api/health', (_req, res) => {
    const snap = engine.getSnapshot();
    res.json({
      ok: true,
      mode: IS_DEV ? 'development' : 'production',
      uid: typeof process.getuid === 'function' ? process.getuid() : null,
      gid: typeof process.getgid === 'function' ? process.getgid() : null,
      probeMode: snap.probe.mode,
      activeFlows: snap.kpis.activeFlows,
      storageMode: storage.getMode(),
      configPath: storage.getConfigPath(),
      cacheDir: storage.getActiveCacheDir(),
    });
  });

  app.get('/api/state', (req, res) => {
    syncStatsAndPersist();
    const sub = parseClientSubscription({
      tab: typeof req.query.tab === 'string' ? req.query.tab : 'overview',
      subTab: typeof req.query.subTab === 'string' ? req.query.subTab : 'list',
      visible: true,
    });
    const { payload } = buildInitPayload(engine.getSnapshot(), engine.getRevisions(), sub);
    res.json(payload);
  });

  app.post('/api/ingest', (req, res) => {
    const token = req.headers['x-probe-token'] || req.query.token;
    const expectedToken = engine.getSnapshot().serverConfig.probeToken;
    if (expectedToken && token !== expectedToken) {
      res.status(401).json({ error: 'Invalid probe token' });
      return;
    }
    const body = req.body as ProbeSnapshot;
    if (!body || !body.iface) {
      res.status(400).json({ error: 'Missing iface payload' });
      return;
    }
    handleIngestSnapshot({
      ...body,
      source: 'live',
      timestamp: normalizeLiveTimestamp(body.timestamp),
    });
    res.json({ ok: true });
  });

  app.post('/api/simulator', (req, res) => {
    if (!IS_DEV || !simulator) {
      res.status(403).json({
        error: 'Simulator is disabled in production',
        enabled: false,
      });
      return;
    }
    const enabled = Boolean(req.body?.enabled);
    engine.setSimulatorEnabled(enabled);
    persistUserConfig();
    if (enabled && !engine.hasActiveLiveProbe()) {
      handleIngestSnapshot(simulator.nextSnapshot(Date.now(), 2));
    } else {
      broadcastDashboardDelta(true);
    }
    const snap = engine.getSnapshot();
    const delta: DashboardDelta = {
      probe: snap.probe,
      kpis: snap.kpis,
      lanSummary: snap.lanSummary ?? null,
    };
    res.json({ ok: true, enabled: engine.isSimulatorEnabled(), delta });
  });

  app.post('/api/settings', (req, res) => {
    const body = req.body || {};
    const nextProbeToken =
      typeof body.probeToken === 'string' && body.probeToken.trim()
        ? body.probeToken.trim()
        : engine.getSnapshot().serverConfig.probeToken;

    const currentCfg = engine.getSnapshot().serverConfig;
    const nextProbeAutoUpdate =
      typeof body.probeAutoUpdate === 'boolean'
        ? body.probeAutoUpdate
        : currentCfg.probeAutoUpdate !== false;
    const nextServiceDiscoveryEnabled =
      typeof body.serviceDiscoveryEnabled === 'boolean'
        ? body.serviceDiscoveryEnabled
        : currentCfg.serviceDiscoveryEnabled;
    const nextServiceDiscoveryIntervalSec =
      body.serviceDiscoveryIntervalSec !== undefined
        ? clampServiceDiscoveryIntervalSec(body.serviceDiscoveryIntervalSec)
        : currentCfg.serviceDiscoveryIntervalSec;
    serviceDiscovery.updateConfig({
      enabled: nextServiceDiscoveryEnabled,
      intervalSec: nextServiceDiscoveryIntervalSec,
    });

    const nextInferDeviceNames =
      typeof body.inferDeviceNames === 'boolean'
        ? body.inferDeviceNames
        : currentCfg.inferDeviceNames;

    let nextDhcpLeasesPath = currentCfg.dhcpLeasesPath;
    if (body.dhcpLeasesPath !== undefined) {
      const pathCheck = validateDhcpLeasesPath(body.dhcpLeasesPath);
      if (!pathCheck.ok) {
        res.status(400).json({ error: pathCheck.error || 'Invalid DHCP leases path' });
        return;
      }
      nextDhcpLeasesPath = pathCheck.value;
    }

    let nextRdnsServer = currentCfg.rdnsServer;
    if (body.rdnsServer !== undefined) {
      const dnsCheck = validateDnsServer(body.rdnsServer);
      if (!dnsCheck.ok) {
        res.status(400).json({ error: dnsCheck.error || 'Invalid reverse DNS server address' });
        return;
      }
      nextRdnsServer = dnsCheck.value;
      rdnsCache.updateConfig({ server: nextRdnsServer });
    }

    const nextLanDnsEnabled =
      typeof body.lanDnsEnabled === 'boolean'
        ? body.lanDnsEnabled
        : currentCfg.lanDnsEnabled;

    let nextLanDnsServer = currentCfg.lanDnsServer;
    if (body.lanDnsServer !== undefined) {
      const lanDnsCheck = validateDnsServer(body.lanDnsServer);
      if (!lanDnsCheck.ok) {
        res.status(400).json({ error: lanDnsCheck.error || 'Invalid private reverse DNS server address' });
        return;
      }
      nextLanDnsServer = lanDnsCheck.value;
    }

    const nextStripLanDomain =
      typeof body.stripLanDomain === 'boolean'
        ? body.stripLanDomain
        : currentCfg.stripLanDomain;

    lanResolver.updateConfig({
      enabled: nextLanDnsEnabled,
      server: nextLanDnsServer,
      stripDomain: nextStripLanDomain,
    });

    const nextVlans =
      body.vlans !== undefined
        ? sanitizeVlanConfigs(body.vlans)
        : currentCfg.vlans || [];

    const nextTimeFormat: TimeFormat =
      body.timeFormat === '12h' || body.timeFormat === '24h'
        ? body.timeFormat
        : currentCfg.timeFormat;

    const nextIspName =
      typeof body.ispName === 'string' && body.ispName.trim()
        ? body.ispName.trim().slice(0, 48)
        : currentCfg.ispName;
    const rawDown = Number(body.ispMaxDownMbps);
    const nextIspMaxDownMbps =
      Number.isFinite(rawDown) && rawDown >= 1 && rawDown <= 100_000
        ? Math.round(rawDown)
        : currentCfg.ispMaxDownMbps;
    const rawUp = Number(body.ispMaxUpMbps);
    const nextIspMaxUpMbps =
      Number.isFinite(rawUp) && rawUp >= 1 && rawUp <= 100_000
        ? Math.round(rawUp)
        : currentCfg.ispMaxUpMbps;
    const nextSpeedTestScheduleMin =
      body.speedTestScheduleIntervalMin !== undefined
        ? sanitizeSpeedTestScheduleMin(body.speedTestScheduleIntervalMin)
        : currentCfg.speedTestScheduleIntervalMin;
    const nextTablePreferences =
      body.tablePreferences !== undefined
        ? sanitizeTablePreferences(body.tablePreferences, currentCfg.tablePreferences)
        : currentCfg.tablePreferences;
    const nextFeatureVisibility =
      body.featureVisibility !== undefined
        ? sanitizeFeatureVisibility(body.featureVisibility, currentCfg.featureVisibility)
        : currentCfg.featureVisibility;

    // Copy/merge cached history bidirectionally when switching between memory and disk storage (or changing cacheDir)
    const prevMode = storage.getMode();
    const prevActiveCacheDir = storage.getActiveCacheDir();
    const requestedMode: PersistenceMode =
      body.persistenceMode === 'memory' || body.persistenceMode === 'disk'
        ? body.persistenceMode
        : prevMode;

    if (typeof body.cacheDir === 'string' && body.cacheDir.trim()) {
      storage.setCacheDir(body.cacheDir);
    }
    const nextActiveCacheDir = storage.getActiveCacheDir();
    const dirChanged = nextActiveCacheDir !== prevActiveCacheDir;

    let historyMergedFromDisk = false;
    let storageMigration: {
      direction: 'memory-to-disk' | 'disk-to-memory' | 'dir-change';
      historyPoints: number;
      rollupPoints: number;
    } | null = null;

    if (prevMode === 'disk' && requestedMode === 'memory') {
      // Storage -> Memory: copy any disk-stored history/rollups/flows into RAM before switching to memory-only
      const diskState =
        storage.loadStateFromDisk(prevActiveCacheDir) ||
        (dirChanged ? storage.loadStateFromDisk(nextActiveCacheDir) : null);
      if (diskState) {
        const merged = engine.mergeFromStorage(diskState);
        if (merged.addedHistory > 0 || merged.addedRollup > 0 || merged.addedFlowHistory > 0) {
          historyMergedFromDisk = true;
        }
      }
      storage.setMode('memory');
      const exported = engine.getExportableState();
      storageMigration = {
        direction: 'disk-to-memory',
        historyPoints: exported.history.length,
        rollupPoints: exported.rollupHistory.length,
      };
    } else if (prevMode === 'memory' && requestedMode === 'disk') {
      // Memory -> Storage: preserve any non-overlapping older disk history, then copy full RAM cache to disk
      storage.setMode('disk');
      const existingDiskState = storage.loadStateFromDisk();
      if (existingDiskState) {
        const merged = engine.mergeFromStorage(existingDiskState);
        if (merged.addedHistory > 0 || merged.addedRollup > 0 || merged.addedFlowHistory > 0) {
          historyMergedFromDisk = true;
        }
      }
      const exported = engine.getExportableState();
      storageMigration = {
        direction: 'memory-to-disk',
        historyPoints: exported.history.length,
        rollupPoints: exported.rollupHistory.length,
      };
    } else {
      storage.setMode(requestedMode);
      if (requestedMode === 'disk' && dirChanged) {
        const oldDiskState = storage.loadStateFromDisk(prevActiveCacheDir);
        const newDiskState = storage.loadStateFromDisk(nextActiveCacheDir);
        if (oldDiskState) {
          const m1 = engine.mergeFromStorage(oldDiskState);
          if (m1.addedHistory > 0 || m1.addedRollup > 0 || m1.addedFlowHistory > 0) {
            historyMergedFromDisk = true;
          }
        }
        if (newDiskState) {
          const m2 = engine.mergeFromStorage(newDiskState);
          if (m2.addedHistory > 0 || m2.addedRollup > 0 || m2.addedFlowHistory > 0) {
            historyMergedFromDisk = true;
          }
        }
        storage.copyDiskLogFrom(prevActiveCacheDir);
        const exported = engine.getExportableState();
        storageMigration = {
          direction: 'dir-change',
          historyPoints: exported.history.length,
          rollupPoints: exported.rollupHistory.length,
        };
      }
    }

    engine.updateServerConfig({
      probeToken: nextProbeToken,
      probeAutoUpdate: nextProbeAutoUpdate,
      persistenceMode: storage.getMode(),
      cacheDir: storage.getConfiguredCacheDir(),
      rdnsServer: nextRdnsServer,
      lanDnsEnabled: lanResolver.getConfig().enabled,
      lanDnsServer: lanResolver.getConfig().server,
      stripLanDomain: lanResolver.getConfig().stripDomain,
      serviceDiscoveryEnabled: serviceDiscovery.getConfig().enabled,
      serviceDiscoveryIntervalSec: serviceDiscovery.getConfig().intervalSec,
      inferDeviceNames: nextInferDeviceNames,
      dhcpLeasesPath: nextDhcpLeasesPath,
      ispName: nextIspName,
      ispMaxDownMbps: nextIspMaxDownMbps,
      ispMaxUpMbps: nextIspMaxUpMbps,
      speedTestScheduleIntervalMin: nextSpeedTestScheduleMin,
      timeFormat: nextTimeFormat,
      vlans: nextVlans,
      tablePreferences: nextTablePreferences,
      featureVisibility: nextFeatureVisibility,
    });
    if (nextProbeAutoUpdate && currentCfg.probeAutoUpdate === false) {
      const curProbe = engine.getSnapshot().probe;
      if (curProbe.connected && curProbe.mode === 'live' && curProbe.updateAvailable && curProbe.selfUpdateSupported) {
        triggerProbeSelfUpdate(curProbe.probeId, 'auto');
      }
    }
    if (nextSpeedTestScheduleMin !== currentCfg.speedTestScheduleIntervalMin) {
      configureSpeedTestScheduler();
    }
    if (lanResolver.getConfig().enabled) {
      lanResolver.prefetchIps(engine.getSnapshot().hosts.map((h) => h.ip));
    }
    const hostnamesUpdated = engine.refreshLanHostnames(
      (ip) => lanResolver.lookup(ip),
      (ip) => (serviceDiscovery.isEnabled() ? serviceDiscovery.lookup(ip) : null)
    );
    const vlansChanged = body.vlans !== undefined;
    persistUserConfig();

    // Flush state & backfill snapshot log to disk BEFORE reading disk stats so UI immediately sees copied size
    if (storage.getMode() === 'disk') {
      const exportState = engine.getExportableState();
      storage.saveState(exportState, true);
      if (storageMigration?.direction === 'memory-to-disk' || storageMigration?.direction === 'dir-change') {
        storage.seedSnapshotLogFromHistory(exportState.history, engine.getSnapshot().probe.mode);
      }
    }

    syncStatsAndPersist();

    if (historyMergedFromDisk) {
      for (const client of dashboardWss.clients) {
        const wsState = dashboardClients.get(client);
        if (wsState) wsState.needsHistoryResync = true;
      }
    }

    const snap = engine.getSnapshot();
    broadcastDashboardDelta(false);
    const delta: DashboardDelta = {
      serverConfig: snap.serverConfig,
      serverStats: snap.serverStats,
      speedTestStatus: snap.speedTestStatus,
      ...(hostnamesUpdated || vlansChanged
        ? { hosts: snap.hosts, clientLinks: filterWireClientLinks(snap.clientLinks) }
        : {}),
      ...(historyMergedFromDisk
        ? { historyReplace: snap.history, rollupReplace: snap.rollupHistory }
        : {}),
    };
    res.json({
      ok: true,
      delta,
      ...(storageMigration ? { storageMigration } : {}),
    });
  });

  app.post('/api/discovery/scan', (_req, res) => {
    if (!serviceDiscovery.isEnabled()) {
      res.status(400).json({ ok: false, error: 'Local service discovery is disabled' });
      return;
    }
    const unresolvedIps = engine
      .getSnapshot()
      .hosts.filter((h) => h.nameSource === 'ip' || h.nameSource === 'fingerprint')
      .map((h) => h.ip);
    serviceDiscovery.scanNow(unresolvedIps);
    syncStatsAndPersist();
    res.json({
      ok: true,
      probedCount: unresolvedIps.length,
      discoveredCount: serviceDiscovery.getStats().discoveredCount,
    });
  });

  app.post('/api/dns/test', async (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const ip = typeof body.ip === 'string' ? body.ip.trim() : '';
    if (!ip || ip.length > 64) {
      res.status(400).json({ ok: false, error: 'Enter a valid IPv4 or IPv6 address' });
      return;
    }

    let overrideServer: string | undefined;
    if (typeof body.server === 'string') {
      const check = validateDnsServer(body.server);
      if (!check.ok) {
        res.status(400).json({ ok: false, error: check.error || 'Invalid DNS server address' });
        return;
      }
      overrideServer = check.value;
    }

    const result = await lanResolver.testLookup(ip, overrideServer);
    syncStatsAndPersist();
    res.json(result);
  });

  app.post('/api/satellites', (req, res) => {
    const body = req.body || {};
    const validation = validateSatelliteInput(body);
    if (!validation.ok) {
      res.status(400).json({ error: validation.error });
      return;
    }

    const id =
      typeof body.id === 'string' && body.id.trim()
        ? body.id.trim().slice(0, 48)
        : `sat-${Date.now().toString(36)}`;
    const parentId = sanitizeSatelliteParentId(body.parentId, id);
    if (hasSatelliteParentCycle(id, parentId, satellitePoller.getConfigs())) {
      res.status(400).json({ error: 'Upstream AP selection creates a circular link.' });
      return;
    }
    const ports = sanitizeSatellitePortsConfig(body.ports);

    const nextCfg: SatelliteConfig = {
      id,
      name: String(body.name).trim().slice(0, 48),
      host: String(body.host).trim(),
      port: Math.max(1, Math.min(65535, Number(body.port) || 22)),
      username: String(body.username || 'root').trim(),
      authMethod: body.authMethod === 'key' ? 'key' : 'password',
      password: typeof body.password === 'string' ? body.password : undefined,
      privateKey: typeof body.privateKey === 'string' ? body.privateKey : undefined,
      backhaulInterface:
        typeof body.backhaulInterface === 'string' ? body.backhaulInterface.trim() : '',
      parentId,
      ...(ports.length > 0 ? { ports } : {}),
      pollIntervalSec: Math.max(3, Math.min(60, Number(body.pollIntervalSec) || 5)),
      enabled: body.enabled !== false,
    };

    satellitePoller.upsertSatellite(nextCfg);
    engine.setSatelliteConfigs(satellitePoller.getConfigs().map(toPublicSatelliteConfig));
    persistUserConfig();
    const snap = engine.getSnapshot();
    broadcastDashboardDelta(false);
    const delta: DashboardDelta = { topology: snap.topology };
    res.json({ ok: true, delta });
  });

  app.delete('/api/satellites/:id', (req, res) => {
    const id = decodeURIComponent(req.params.id || '').trim();
    if (!id) {
      res.status(400).json({ error: 'Missing satellite id' });
      return;
    }
    satellitePoller.removeSatellite(id);
    engine.setSatelliteConfigs(satellitePoller.getConfigs().map(toPublicSatelliteConfig));
    persistUserConfig();
    const snap = engine.getSnapshot();
    broadcastDashboardDelta(false);
    const delta: DashboardDelta = { topology: snap.topology };
    res.json({ ok: true, delta });
  });

  app.post('/api/satellites/test', async (req, res) => {
    const body = req.body || {};
    const id = typeof body.id === 'string' ? body.id.trim() : 'test';
    const ports = sanitizeSatellitePortsConfig(body.ports);
    const cfg: SatelliteConfig = {
      id,
      name: String(body.name || 'Access Point').trim(),
      host: String(body.host || '').trim(),
      port: Number(body.port) || 22,
      username: String(body.username || 'root').trim(),
      authMethod: body.authMethod === 'key' ? 'key' : 'password',
      password: typeof body.password === 'string' ? body.password : undefined,
      privateKey: typeof body.privateKey === 'string' ? body.privateKey : undefined,
      backhaulInterface:
        typeof body.backhaulInterface === 'string' ? body.backhaulInterface.trim() : '',
      parentId: sanitizeSatelliteParentId(body.parentId, id),
      ...(ports.length > 0 ? { ports } : {}),
      pollIntervalSec: 5,
      enabled: true,
    };
    const result = await satellitePoller.testConnection(cfg);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/probe/deploy', async (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const currentCfg = engine.getSnapshot().serverConfig;
    const result = await deployAndRestartRouterAgent({
      host: typeof body.host === 'string' ? body.host : '',
      port: typeof body.port === 'number' || typeof body.port === 'string' ? Number(body.port) : 22,
      username: typeof body.username === 'string' ? body.username : 'root',
      authMethod: body.authMethod === 'key' ? 'key' : 'password',
      password: typeof body.password === 'string' ? body.password : undefined,
      privateKey: typeof body.privateKey === 'string' ? body.privateKey : undefined,
      remotePath: typeof body.remotePath === 'string' ? body.remotePath : '/opt/bin/orbi_probe.py',
      restartAgent: body.restartAgent !== false,
      wsUrl: typeof body.wsUrl === 'string' ? body.wsUrl : '',
      httpUrl: typeof body.httpUrl === 'string' ? body.httpUrl : undefined,
      token:
        typeof body.token === 'string' && body.token.trim()
          ? body.token
          : currentCfg.probeToken,
      iface: typeof body.iface === 'string' ? body.iface : 'eth0',
      intervalSec:
        typeof body.intervalSec === 'number' || typeof body.intervalSec === 'string'
          ? Number(body.intervalSec)
          : 3,
      probeId: typeof body.probeId === 'string' ? body.probeId : undefined,
      dhcpLeasesPath:
        typeof body.dhcpLeasesPath === 'string'
          ? body.dhcpLeasesPath
          : currentCfg.dhcpLeasesPath,
    });
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/probe/update', (req, res) => {
    const requestedId =
      typeof req.body?.probeId === 'string' && req.body.probeId.trim()
        ? req.body.probeId.trim().slice(0, 64)
        : '';
    const liveProbeId =
      requestedId ||
      (activeProbeSocketsById.has(engine.getSnapshot().probe.probeId)
        ? engine.getSnapshot().probe.probeId
        : Array.from(activeProbeSocketsById.keys())[0] || engine.getSnapshot().probe.probeId);

    const result = triggerProbeSelfUpdate(liveProbeId, 'manual');
    const snap = engine.getSnapshot();
    const statusCode = result.ok
      ? 200
      : result.code === 'legacy_probe' || result.code === 'already_updating'
        ? 409
        : 400;
    res.status(statusCode).json({
      ...result,
      delta: { probe: snap.probe },
    });
  });

  app.post('/api/notifications', (req, res) => {
    const body = req.body as Partial<NotificationConfig> | undefined;
    const updated = notifier.updateConfig(body);
    engine.updateNotifications(updated);
    persistUserConfig();
    const snap = engine.getSnapshot();
    broadcastDashboardDelta(false);
    res.json({ ok: true, notifications: updated });
  });

  app.post('/api/notifications/test', async (req, res) => {
    const channel = req.body?.channel === 'telegram' ? 'telegram' : 'ntfy';
    const override = req.body?.config as Partial<NotificationConfig> | undefined;
    const testAlert: AlertEvent = {
      id: `test-${Date.now()}`,
      ruleId: 'test',
      ruleName: 'Test Notification',
      severity: 'warning',
      message: 'OrbiFlow alert delivery test succeeded.',
      value: 1,
      threshold: 1,
      timestamp: Date.now(),
      acknowledged: true,
    };

    const result =
      channel === 'telegram'
        ? await notifier.sendTelegram(testAlert, override?.telegram)
        : await notifier.sendNtfy(testAlert, override?.ntfy);

    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/devices/alias', (req, res) => {
    const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
    const matchBy = req.body?.matchBy === 'ip' ? 'ip' : 'mac';
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!key) {
      res.status(400).json({ error: 'Missing device alias key' });
      return;
    }
    const aliases = engine.setDeviceAlias({ key, matchBy, name });
    persistUserConfig();
    const snap = engine.getSnapshot();
    broadcastDashboardDelta(false);
    const delta: DashboardDelta = { deviceAliases: aliases, hosts: snap.hosts };
    res.json({ ok: true, delta });
  });

  app.delete('/api/devices/alias/:key', (req, res) => {
    const key = decodeURIComponent(req.params.key || '');
    const aliases = engine.deleteDeviceAlias(key);
    persistUserConfig();
    const snap = engine.getSnapshot();
    broadcastDashboardDelta(false);
    const delta: DashboardDelta = { deviceAliases: aliases, hosts: snap.hosts };
    res.json({ ok: true, delta });
  });

  app.post('/api/rules', (req, res) => {
    const rules = req.body?.rules as AlertRule[] | undefined;
    if (!Array.isArray(rules)) {
      res.status(400).json({ error: 'Invalid rules array' });
      return;
    }
    const updated = engine.updateRules(rules);
    persistUserConfig();
    storage.saveState(engine.getExportableState(), true);
    broadcastDashboardDelta(false);
    res.json({ rules: updated });
  });

  app.post('/api/alerts/:id/ack', (req, res) => {
    engine.acknowledgeAlert(req.params.id);
    storage.saveState(engine.getExportableState(), true);
    broadcastDashboardDelta(false);
    res.json({ ok: true });
  });

  app.post('/api/alerts/clear', (_req, res) => {
    engine.clearAlerts();
    storage.saveState(engine.getExportableState(), true);
    broadcastDashboardDelta(false);
    res.json({ ok: true });
  });

  app.post('/api/speedtest/run', (req, res) => {
    if (activeSpeedTestAbort) {
      res.json({
        ok: true,
        alreadyRunning: true,
        status: engine.getSpeedTestStatus(),
      });
      return;
    }
    const mode = sanitizeSpeedTestMode(req.body?.mode);
    void executeSpeedTest('manual', mode);
    res.json({
      ok: true,
      started: true,
      status: engine.getSpeedTestStatus(),
    });
  });

  app.post('/api/speedtest/cancel', (_req, res) => {
    if (activeSpeedTestAbort) {
      activeSpeedTestAbort.abort();
      activeSpeedTestAbort = null;
    }
    const status = engine.setSpeedTestStatus({ state: 'idle' });
    configureSpeedTestScheduler();
    broadcastDashboardDelta(false);
    res.json({ ok: true, status });
  });

  app.delete('/api/speedtest/history', (_req, res) => {
    engine.clearSpeedTestHistory();
    persistUserConfig();
    storage.saveState(engine.getExportableState(), true);
    broadcastDashboardDelta(false);
    const delta: DashboardDelta = { speedTestHistory: [] };
    res.json({ ok: true, delta });
  });

  app.get('/api/export/flows.csv', (_req, res) => {
    const csv = exportFlowsToCsv(engine.getSnapshot().flows);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="orbiflow-connections.csv"');
    res.send(csv);
  });

  let viteDevServer: { close: () => Promise<void> } | null = null;

  if (IS_DEV) {
    const { createServer: createViteServer } = await import('vite');
    const hmrDisabled = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      plugins: hmrDisabled
        ? [
            {
              name: 'orbiflow-disable-hmr-client-ws',
              enforce: 'post',
              transform(code, id) {
                if (!id.replace(/\\/g, '/').includes('vite/dist/client/client.mjs')) {
                  return undefined;
                }
                const target = 'const createWebSocketModuleRunnerTransport = (options) => {';
                if (!code.includes(target)) {
                  return undefined;
                }
                return {
                  code: code.replace(
                    target,
                    'const createWebSocketModuleRunnerTransport = () => ({ connect() {}, disconnect() {}, send() {} }); const __disabledCreateWebSocketModuleRunnerTransport = (options) => {'
                  ),
                  map: null,
                };
              },
            },
          ]
        : [],
      server: {
        middlewareMode: true,
        allowedHosts: true,
        hmr: hmrDisabled ? false : { server },
        ws: hmrDisabled ? false : undefined,
      },
      appType: 'spa',
    });
    viteDevServer = vite;
    app.use(vite.middlewares);
  } else {
    app.use(
      express.static(DIST_PATH, {
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.webmanifest')) {
            res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
          }
        },
      })
    );
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({ error: 'API route not found' });
        return;
      }
      if (/\.(?:ico|png|svg|jpe?g|webp|gif|webmanifest|json|m?js|css|map|woff2?|ttf|txt|xml)$/i.test(req.path)) {
        res.status(404).end();
        return;
      }
      res.sendFile(path.join(DIST_PATH, 'index.html'));
    });
  }

  server.listen(SERVER_PORT, SERVER_HOST, () => {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 'n/a';
    const gid = typeof process.getgid === 'function' ? process.getgid() : 'n/a';
    console.log(
      `OrbiFlow listening on http://${SERVER_HOST}:${SERVER_PORT} (mode=${IS_DEV ? 'development' : 'production'}, uid=${uid}, gid=${gid})`
    );
    if (needsSimulatorSeed) {
      void seedSimulatorHistoryAsync();
    }
  });

  let shuttingDown = false;
  const gracefulShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (simTimer) clearInterval(simTimer);
    if (telemetryBroadcastTimer) clearTimeout(telemetryBroadcastTimer);
    if (speedTestScheduleTimer) clearTimeout(speedTestScheduleTimer);
    if (activeSpeedTestAbort) activeSpeedTestAbort.abort();
    clearInterval(wanPingTimer);
    satellitePoller.stopAll();
    serviceDiscovery.stop();
    persistUserConfig();
    storage.saveState(engine.getExportableState(), true);

    for (const client of dashboardWss.clients) {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    }
    for (const client of ingestWss.clients) {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    }
    dashboardWss.close();
    ingestWss.close();
    void viteDevServer?.close().catch(() => {});
    server.closeAllConnections?.();
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 500).unref();
  };

  process.on('SIGTERM', gracefulShutdown);
  process.on('SIGINT', gracefulShutdown);
}

startServer().catch((err) => {
  console.error('Failed to start OrbiFlow server:', err);
  process.exit(1);
});

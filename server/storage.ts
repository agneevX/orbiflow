import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AlertEvent,
  AlertRule,
  DeviceAlias,
  FeatureVisibility,
  FlowSampleSnapshot,
  NotificationConfig,
  PersistenceMode,
  SatelliteConfig,
  ServerConfig,
  SpeedTestResult,
  TablePreferences,
  TimeFormat,
  TrafficPoint,
  VlanConfig,
} from '../src/types/telemetry';

export const DEFAULT_CONFIG_DIR = '/config';
export const DEFAULT_CACHE_DIR = '/config/cache';
export const LEGACY_STATIC_PROBE_TOKEN = 'orbi-rbk50-voxel-secret';

export function generateRandomProbeToken(): string {
  return `of_${crypto.randomBytes(24).toString('hex')}`;
}

export interface PersistedUserConfig {
  probeToken?: string;
  probeAutoUpdate?: boolean;
  simulatorEnabled?: boolean;
  persistenceMode: PersistenceMode;
  cacheDir: string;
  rdnsEnabled: boolean;
  rdnsServer?: string;
  rdnsTtlSec: number;
  rdnsSkipPrivate: boolean;
  lanDnsEnabled?: boolean;
  lanDnsServer?: string;
  lanDnsTtlSec?: number;
  stripLanDomain?: boolean;
  serviceDiscoveryEnabled?: boolean;
  serviceDiscoveryIntervalSec?: number;
  inferDeviceNames?: boolean;
  dhcpLeasesPath?: string;
  ispName?: string;
  ispMaxDownMbps?: number;
  ispMaxUpMbps?: number;
  speedTestScheduleIntervalMin?: number;
  speedTestHistory?: SpeedTestResult[];
  timeFormat?: TimeFormat;
  vlans?: VlanConfig[];
  tablePreferences?: TablePreferences;
  featureVisibility?: FeatureVisibility;
  satellites?: SatelliteConfig[];
  deviceAliases?: Record<string, DeviceAlias>;
  notifications?: NotificationConfig;
  rules?: AlertRule[];
}

export interface PersistedEngineState {
  history: TrafficPoint[];
  rollupHistory: TrafficPoint[];
  flowHistory?: FlowSampleSnapshot[];
  peakRxBps: number;
  peakTxBps: number;
  rules: AlertRule[];
  alerts: AlertEvent[];
  speedTestHistory?: SpeedTestResult[];
  serverConfig: ServerConfig;
}

function ensureWritableDir(dirPath: string): boolean {
  try {
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }
    fs.accessSync(dirPath, fs.constants.W_OK | fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export class PersistenceStore {
  private mode: PersistenceMode;
  private readonly configuredConfigDir: string;
  private readonly activeConfigDir: string;
  private readonly configFile: string;

  private configuredCacheDir: string;
  private activeCacheDir: string;
  private stateFile: string;
  private logFile: string;

  private persistedCount = 0;
  private lastDiskWriteMs = 0;

  constructor(
    mode: PersistenceMode = 'memory',
    configDir = DEFAULT_CONFIG_DIR,
    cacheDir = DEFAULT_CACHE_DIR
  ) {
    this.mode = mode;
    this.configuredConfigDir = configDir.trim() || DEFAULT_CONFIG_DIR;

    const fallbackConfigDir = path.resolve(process.cwd(), 'config');
    this.activeConfigDir = ensureWritableDir(this.configuredConfigDir)
      ? this.configuredConfigDir
      : ensureWritableDir(fallbackConfigDir)
        ? fallbackConfigDir
        : this.configuredConfigDir;

    this.configFile = path.join(this.activeConfigDir, 'config.json');

    this.configuredCacheDir = cacheDir.trim() || DEFAULT_CACHE_DIR;
    this.activeCacheDir = this.resolveWritableCacheDir(this.configuredCacheDir);
    this.stateFile = path.join(this.activeCacheDir, 'traffic-state.json');
    this.logFile = path.join(this.activeCacheDir, 'traffic-snapshots.jsonl');
  }

  private resolveWritableCacheDir(requestedDir: string): string {
    const clean = requestedDir.trim() || DEFAULT_CACHE_DIR;
    const resolved = path.isAbsolute(clean) ? clean : path.resolve(process.cwd(), clean);
    if (ensureWritableDir(resolved)) {
      return resolved;
    }
    const fallback = path.join(this.activeConfigDir, 'cache');
    if (ensureWritableDir(fallback)) {
      return fallback;
    }
    return resolved;
  }

  public getMode(): PersistenceMode {
    return this.mode;
  }

  public setMode(mode: PersistenceMode): void {
    this.mode = mode;
    if (mode === 'disk') {
      this.activeCacheDir = this.resolveWritableCacheDir(this.configuredCacheDir);
      this.stateFile = path.join(this.activeCacheDir, 'traffic-state.json');
      this.logFile = path.join(this.activeCacheDir, 'traffic-snapshots.jsonl');
    }
  }

  public getConfigPath(): string {
    return this.configFile;
  }

  public getConfiguredCacheDir(): string {
    return this.configuredCacheDir;
  }

  public getActiveCacheDir(): string {
    return this.activeCacheDir;
  }

  public setCacheDir(nextDir: string): { configuredCacheDir: string; activeCacheDir: string } {
    const trimmed = nextDir.trim();
    if (!trimmed) {
      return {
        configuredCacheDir: this.configuredCacheDir,
        activeCacheDir: this.activeCacheDir,
      };
    }
    this.configuredCacheDir = trimmed;
    this.activeCacheDir = this.resolveWritableCacheDir(trimmed);
    this.stateFile = path.join(this.activeCacheDir, 'traffic-state.json');
    this.logFile = path.join(this.activeCacheDir, 'traffic-snapshots.jsonl');
    return {
      configuredCacheDir: this.configuredCacheDir,
      activeCacheDir: this.activeCacheDir,
    };
  }

  public loadUserConfig(): Partial<PersistedUserConfig> | null {
    try {
      if (!fs.existsSync(this.configFile)) return null;
      const raw = fs.readFileSync(this.configFile, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedUserConfig>;
      return parsed;
    } catch {
      return null;
    }
  }

  public saveUserConfig(cfg: PersistedUserConfig): void {
    try {
      ensureWritableDir(this.activeConfigDir);
      const tmp = `${this.configFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
      fs.renameSync(tmp, this.configFile);
    } catch {
      // Ignore transient disk write failures
    }
  }

  public loadStateFromDisk(dirOverride?: string): Partial<PersistedEngineState> | null {
    const targetDir = dirOverride || this.activeCacheDir;
    try {
      const primary = path.join(targetDir, 'traffic-state.json');
      const legacy = path.join(targetDir, 'orbiflow-state.json');
      const candidate = fs.existsSync(primary) ? primary : legacy;
      if (!fs.existsSync(candidate)) return null;
      const raw = fs.readFileSync(candidate, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedEngineState>;
      return parsed;
    } catch {
      return null;
    }
  }

  public loadState(): Partial<PersistedEngineState> | null {
    if (this.mode !== 'disk') return null;
    return this.loadStateFromDisk();
  }

  public copyDiskLogFrom(previousDir: string): boolean {
    if (!previousDir || previousDir === this.activeCacheDir) return false;
    try {
      const prevLog = path.join(previousDir, 'traffic-snapshots.jsonl');
      if (!fs.existsSync(prevLog)) return false;
      if (fs.existsSync(this.logFile)) return false;
      ensureWritableDir(this.activeCacheDir);
      fs.copyFileSync(prevLog, this.logFile);
      return true;
    } catch {
      return false;
    }
  }

  public seedSnapshotLogFromHistory(
    history: TrafficPoint[],
    source: 'live' | 'simulator' | 'disconnected' = 'live'
  ): number {
    if (this.mode !== 'disk' || !Array.isArray(history) || history.length === 0) return 0;
    try {
      ensureWritableDir(this.activeCacheDir);
      let lastLoggedTs = 0;
      if (fs.existsSync(this.logFile)) {
        const stat = fs.statSync(this.logFile);
        if (stat.size > 0) {
          const readLen = Math.min(stat.size, 8192);
          const fd = fs.openSync(this.logFile, 'r');
          try {
            const buf = Buffer.alloc(readLen);
            fs.readSync(fd, buf, 0, readLen, stat.size - readLen);
            const lines = buf.toString('utf8').trim().split('\n');
            for (let i = lines.length - 1; i >= 0; i--) {
              try {
                const parsed = JSON.parse(lines[i]) as { timestamp?: number };
                if (typeof parsed.timestamp === 'number' && Number.isFinite(parsed.timestamp)) {
                  lastLoggedTs = parsed.timestamp;
                  break;
                }
              } catch {
                // Skip truncated leading line if chunk started mid-line
              }
            }
          } finally {
            fs.closeSync(fd);
          }
        }
      }

      const toAppend = history.filter(
        (p) => p && Number.isFinite(p.timestamp) && p.timestamp > lastLoggedTs
      );
      if (toAppend.length === 0) return 0;

      const lines =
        toAppend
          .map((p) =>
            JSON.stringify({
              timestamp: p.timestamp,
              rxBps: p.rxBps,
              txBps: p.txBps,
              activeFlows: p.activeFlows ?? 0,
              source,
            })
          )
          .join('\n') + '\n';
      fs.appendFileSync(this.logFile, lines);
      this.persistedCount = Math.max(this.persistedCount, history.length);
      return toAppend.length;
    } catch {
      return 0;
    }
  }

  public appendSnapshotLog(entry: {
    timestamp: number;
    rxBps: number;
    txBps: number;
    activeFlows: number;
    source: string;
  }): void {
    this.persistedCount += 1;
    if (this.mode !== 'disk') return;

    try {
      ensureWritableDir(this.activeCacheDir);
      // Rotate log if above 5 MB
      if (fs.existsSync(this.logFile)) {
        const stat = fs.statSync(this.logFile);
        if (stat.size > 5 * 1024 * 1024) {
          const rotated = path.join(this.activeCacheDir, 'traffic-snapshots.prev.jsonl');
          fs.renameSync(this.logFile, rotated);
        }
      }
      fs.appendFileSync(this.logFile, `${JSON.stringify(entry)}\n`);
    } catch {
      // Ignore transient disk errors
    }
  }

  public saveState(state: PersistedEngineState, force = false): boolean {
    if (this.mode !== 'disk') return false;
    const now = Date.now();
    if (!force && now - this.lastDiskWriteMs < 15_000) return false;
    this.lastDiskWriteMs = now;

    try {
      ensureWritableDir(this.activeCacheDir);
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state));
      fs.renameSync(tmp, this.stateFile);
      this.persistedCount = Math.max(this.persistedCount, state.history.length);
      return true;
    } catch {
      // Ignore transient disk errors
      return false;
    }
  }

  public getStats() {
    let diskLogSizeBytes = 0;
    if (this.mode === 'disk') {
      try {
        if (fs.existsSync(this.logFile)) {
          diskLogSizeBytes += fs.statSync(this.logFile).size;
        }
        if (fs.existsSync(this.stateFile)) {
          diskLogSizeBytes += fs.statSync(this.stateFile).size;
        }
      } catch {
        // Ignore stat error
      }
    }
    return {
      configPath: this.configFile,
      activeCacheDir: this.activeCacheDir,
      persistedSnapshots: this.persistedCount,
      diskLogSizeBytes,
    };
  }
}

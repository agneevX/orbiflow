import { useMemo, useState } from 'react';
import {
  Check,
  KeyRound,
  Lock,
  Plus,
  Radio,
  RotateCcw,
  Server,
  Trash2,
  Wifi,
  AlertCircle,
  Loader2,
  X,
} from 'lucide-react';
import type {
  BandwidthUnit,
  DiscoveredSatellitePort,
  PublicSatelliteConfig,
  SatelliteAuthMethod,
  SatellitePortConfig,
  SatellitePortRole,
  SatelliteTelemetry,
} from '../types/telemetry';
import { formatBandwidth } from '../lib/formatters';
import { formatLinkSpeed } from '../lib/topology';

export interface SatelliteSavePayload {
  id?: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authMethod: SatelliteAuthMethod;
  password?: string;
  privateKey?: string;
  backhaulInterface?: string;
  parentId?: string;
  ports?: SatellitePortConfig[];
  pollIntervalSec: number;
  enabled: boolean;
}

export interface SatelliteTestResponse {
  ok: boolean;
  error?: string;
  summary?: string;
  discoveredPorts?: DiscoveredSatellitePort[];
  telemetry?: SatelliteTelemetry;
}

interface SatelliteManagerProps {
  configs: PublicSatelliteConfig[];
  satellites: SatelliteTelemetry[];
  unit: BandwidthUnit;
  onSaveSatellite: (payload: SatelliteSavePayload) => Promise<{ ok: boolean; error?: string }>;
  onDeleteSatellite: (id: string) => Promise<void>;
  onTestSatellite: (payload: SatelliteSavePayload) => Promise<SatelliteTestResponse>;
  compact?: boolean;
}

const EMPTY_FORM: SatelliteSavePayload = {
  name: '',
  host: '',
  port: 22,
  username: 'root',
  authMethod: 'password',
  password: '',
  privateKey: '',
  backhaulInterface: '',
  parentId: 'router',
  ports: undefined,
  pollIntervalSec: 5,
  enabled: true,
};

function collectDescendantIds(
  rootId: string,
  allNodes: Array<{ id: string; parentId?: string }>
): Set<string> {
  const blocked = new Set<string>([rootId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of allNodes) {
      const pid = node.parentId?.trim() || 'router';
      if (blocked.has(pid) && !blocked.has(node.id)) {
        blocked.add(node.id);
        changed = true;
      }
    }
  }
  return blocked;
}

export function SatelliteManager({
  configs,
  satellites,
  unit,
  onSaveSatellite,
  onDeleteSatellite,
  onTestSatellite,
  compact = false,
}: SatelliteManagerProps) {
  const [formOpen, setFormOpen] = useState(configs.length === 0);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<SatelliteSavePayload>(EMPTY_FORM);
  const [discoveredPorts, setDiscoveredPorts] = useState<DiscoveredSatellitePort[]>([]);
  const [customPorts, setCustomPorts] = useState<SatellitePortConfig[] | null>(null);
  const [newPortId, setNewPortId] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const telemetryById = useMemo(
    () => new Map(satellites.map((s) => [s.id, s])),
    [satellites]
  );

  // Merge configured SSH APs + router-discovered Orbi satellites for upstream AP selection
  const allApCandidates = useMemo(() => {
    const byId = new Map<string, { id: string; name: string; parentId?: string; host?: string }>();
    for (const cfg of configs) {
      byId.set(cfg.id, {
        id: cfg.id,
        name: cfg.name,
        parentId: cfg.parentId || 'router',
        host: cfg.host,
      });
    }
    for (const sat of satellites) {
      if (!byId.has(sat.id)) {
        byId.set(sat.id, {
          id: sat.id,
          name: sat.name,
          parentId: sat.parentId || 'router',
          host: sat.host,
        });
      }
    }
    return Array.from(byId.values()).sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    );
  }, [configs, satellites]);

  const apNameById = useMemo(() => {
    const m = new Map<string, string>([['router', 'Main Router']]);
    for (const ap of allApCandidates) m.set(ap.id, ap.name);
    return m;
  }, [allApCandidates]);

  const upstreamOptions = useMemo(() => {
    const blocked = editingId ? collectDescendantIds(editingId, allApCandidates) : new Set<string>();
    return allApCandidates.filter((ap) => !blocked.has(ap.id));
  }, [allApCandidates, editingId]);

  const simulatedSatellites = satellites.filter(
    (s) => s.source === 'simulator' && !configs.some((c) => c.id === s.id)
  );

  const discoveredById = useMemo(
    () => new Map(discoveredPorts.map((p) => [p.id, p])),
    [discoveredPorts]
  );

  const openAdd = () => {
    setEditingId(null);
    setForm(EMPTY_FORM);
    setDiscoveredPorts([]);
    setCustomPorts(null);
    setNewPortId('');
    setStatusMsg(null);
    setFormOpen(true);
  };

  const openEdit = (cfg: PublicSatelliteConfig) => {
    setEditingId(cfg.id);
    const existingPorts =
      cfg.ports && cfg.ports.length > 0 ? cfg.ports.map((p) => ({ ...p })) : null;
    setForm({
      id: cfg.id,
      name: cfg.name,
      host: cfg.host,
      port: cfg.port,
      username: cfg.username,
      authMethod: cfg.authMethod,
      password: '',
      privateKey: '',
      backhaulInterface: cfg.backhaulInterface || '',
      parentId: cfg.parentId || 'router',
      ports: existingPorts ?? undefined,
      pollIntervalSec: cfg.pollIntervalSec,
      enabled: cfg.enabled,
    });
    setCustomPorts(existingPorts);
    setDiscoveredPorts([]);
    setNewPortId('');
    setStatusMsg(null);
    setFormOpen(true);
  };

  const seedPortsFromDiscovered = (
    detected: DiscoveredSatellitePort[],
    currentCustom: SatellitePortConfig[] | null
  ): SatellitePortConfig[] => {
    const byId = new Map((currentCustom || []).map((p) => [p.id, p]));
    const next: SatellitePortConfig[] = [];
    // Preserve any user-defined entries in their existing order first
    for (const existing of currentCustom || []) {
      next.push({ ...existing, enabled: existing.enabled !== false });
    }
    // Append newly discovered ports (pre-select non-CPU VLAN ports only when starting from scratch)
    const startingFresh = !currentCustom || currentCustom.length === 0;
    let lanIdx = 0;
    for (const dp of detected) {
      if (byId.has(dp.id)) continue;
      const defaultEnabled = startingFresh
        ? !dp.isCpuPort && (dp.inDefaultVlan !== false) && !(dp.source === 'switch' && dp.id === 'port0' && detected.length > 1)
        : false;
      if (defaultEnabled) lanIdx += 1;
      next.push({
        id: dp.id,
        enabled: defaultEnabled,
        label: defaultEnabled
          ? dp.source === 'switch'
            ? `LAN ${lanIdx}`
            : dp.id
          : undefined,
        role: 'lan',
      });
    }
    return next;
  };

  const handleTest = async () => {
    setTesting(true);
    setStatusMsg(null);
    try {
      const res = await onTestSatellite({
        ...form,
        id: editingId || undefined,
        ports: customPorts && customPorts.length > 0 ? customPorts : undefined,
      });
      if (res.ok) {
        if (Array.isArray(res.discoveredPorts) && res.discoveredPorts.length > 0) {
          setDiscoveredPorts(res.discoveredPorts);
          // Populate the port checklist so users can pick exact physical ports (e.g. 3 of 6 swconfig ports)
          if (customPorts && customPorts.length > 0) {
            setCustomPorts(seedPortsFromDiscovered(res.discoveredPorts, customPorts));
          } else {
            setCustomPorts(seedPortsFromDiscovered(res.discoveredPorts, null));
          }
        }
        setStatusMsg({ type: 'ok', text: res.summary || 'SSH connection succeeded.' });
      } else {
        setStatusMsg({ type: 'err', text: res.error || 'SSH test failed.' });
      }
    } finally {
      setTesting(false);
    }
  };

  const handleAddManualPort = () => {
    const cleanId = newPortId.trim();
    if (!cleanId || !/^[a-zA-Z0-9._:-]{1,32}$/.test(cleanId)) return;
    setCustomPorts((prev) => {
      const list = prev ? [...prev] : [];
      if (list.some((p) => p.id === cleanId)) return list;
      const nextNum = list.filter((p) => p.enabled !== false).length + 1;
      list.push({
        id: cleanId,
        label: /^port\d+$/i.test(cleanId) ? `LAN ${nextNum}` : cleanId,
        enabled: true,
        role: 'lan',
      });
      return list;
    });
    setNewPortId('');
  };

  const handleTogglePort = (portId: string) => {
    setCustomPorts((prev) =>
      (prev || []).map((p) => (p.id === portId ? { ...p, enabled: p.enabled === false } : p))
    );
  };

  const handlePortLabelChange = (portId: string, label: string) => {
    setCustomPorts((prev) =>
      (prev || []).map((p) => (p.id === portId ? { ...p, label } : p))
    );
  };

  const handlePortRoleChange = (portId: string, role: SatellitePortRole) => {
    setCustomPorts((prev) =>
      (prev || []).map((p) => (p.id === portId ? { ...p, role } : p))
    );
  };

  const handleRemovePortEntry = (portId: string) => {
    setCustomPorts((prev) => {
      const next = (prev || []).filter((p) => p.id !== portId);
      return next.length > 0 ? next : null;
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setStatusMsg(null);
    try {
      const enabledOnly = customPorts
        ? customPorts
            .filter((p) => p.enabled !== false)
            .map((p) => ({
              id: p.id,
              ...(p.label?.trim() ? { label: p.label.trim().slice(0, 32) } : {}),
              enabled: true,
              role: p.role || 'lan',
            }))
        : undefined;
      const res = await onSaveSatellite({
        ...form,
        id: editingId || undefined,
        parentId: form.parentId || 'router',
        ports: enabledOnly && enabledOnly.length > 0 ? enabledOnly : undefined,
      });
      if (res.ok) {
        setStatusMsg({ type: 'ok', text: `Saved ${form.name.trim()}. Polling started.` });
        setForm(EMPTY_FORM);
        setCustomPorts(null);
        setDiscoveredPorts([]);
        setEditingId(null);
        setFormOpen(false);
      } else {
        setStatusMsg({ type: 'err', text: res.error || 'Unable to save access point.' });
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1 min-w-0 flex-1">
          <p className="text-xs app-text-muted leading-relaxed">
            Polls Orbi satellites and OpenWrt APs directly over SSH with{' '}
            <strong className="font-semibold app-text-secondary">zero files written</strong> to the
            device. Reads backhaul Rx/Tx, per-port negotiation rates (via{' '}
            <span className="font-mono">swconfig</span> / <span className="font-mono">ethtool</span>
            ), and connected clients.
          </p>
        </div>
        {!formOpen && (
          <button
            type="button"
            data-testid="add-satellite-btn"
            onClick={openAdd}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl app-btn-primary text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            Add AP / Satellite
          </button>
        )}
      </div>

      {/* Configured SSH APs / Satellites */}
      {configs.length > 0 && (
        <div className="divide-y app-border border app-border rounded-xl overflow-hidden">
          {configs.map((cfg) => {
            const live = telemetryById.get(cfg.id);
            const connected = Boolean(live?.connected);
            const parentLabel =
              cfg.parentId && cfg.parentId !== 'router'
                ? apNameById.get(cfg.parentId) || cfg.parentId
                : null;
            const customPortCount = cfg.ports?.filter((p) => p.enabled !== false).length || 0;
            return (
              <div
                key={cfg.id}
                data-testid={`satellite-item-${cfg.id}`}
                className="p-3.5 app-input flex flex-wrap items-center justify-between gap-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Radio
                      className={`h-3.5 w-3.5 shrink-0 ${
                        connected ? 'text-emerald-500' : 'text-amber-500'
                      }`}
                      aria-hidden="true"
                    />
                    <span className="text-xs font-semibold truncate">{cfg.name}</span>
                    <span className="font-mono text-[11px] app-text-muted">
                      {cfg.username}@{cfg.host}:{cfg.port}
                    </span>
                  </div>
                  <div className="text-[11px] app-text-muted mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono tabular-nums">
                    <span className={connected ? 'text-emerald-500 font-medium' : 'text-amber-500'}>
                      {connected
                        ? 'SSH Connected'
                        : live?.lastError || (cfg.enabled ? 'Connecting...' : 'Paused')}
                    </span>
                    {parentLabel && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-sans">Uplink: {parentLabel}</span>
                      </>
                    )}
                    {customPortCount > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{customPortCount} mapped port{customPortCount === 1 ? '' : 's'}</span>
                      </>
                    )}
                    {connected && live && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>
                          Backhaul {formatLinkSpeed(live.backhaulSpeedMbps, live.backhaulType, true)}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>
                          ↑ {formatBandwidth(live.txBps, unit)} ↓ {formatBandwidth(live.rxBps, unit)}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{live.clients.length} clients</span>
                      </>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => openEdit(cfg)}
                    className="px-2.5 py-1.5 rounded-lg border app-border app-surface app-row-hover text-[11px] font-medium transition-colors"
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    aria-label={`Remove satellite ${cfg.name}`}
                    onClick={() => void onDeleteSatellite(cfg.id)}
                    className="p-1.5 rounded-lg border app-border app-surface hover:text-rose-500 transition-colors"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Active Dev Simulator Satellites Notice */}
      {simulatedSatellites.length > 0 && (
        <div className="p-3 rounded-xl border app-border app-input text-xs app-text-muted flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <Wifi className="h-3.5 w-3.5 text-sky-500 shrink-0" aria-hidden="true" />
            <span className="truncate">
              Dev simulator providing {simulatedSatellites.length} sample satellites (
              {simulatedSatellites.map((s) => s.name).join(', ')}).
            </span>
          </div>
          <span className="font-mono text-[11px] text-sky-500 shrink-0">Dev Only</span>
        </div>
      )}

      {/* Add / Edit AP / Satellite Form */}
      {formOpen && (
        <form
          onSubmit={handleSubmit}
          data-testid="satellite-form"
          className="p-4 rounded-xl border app-border app-input space-y-3.5"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold flex items-center gap-1.5">
              <Server className="h-3.5 w-3.5 text-sky-500" aria-hidden="true" />
              <span>{editingId ? 'Edit AP / Satellite' : 'Add Orbi Satellite or OpenWrt AP'}</span>
            </h3>
            {configs.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setFormOpen(false);
                  setEditingId(null);
                  setCustomPorts(null);
                  setDiscoveredPorts([]);
                  setStatusMsg(null);
                }}
                className="text-[11px] app-text-muted hover:opacity-100"
              >
                Cancel
              </button>
            )}
          </div>

          <div className={`grid grid-cols-1 ${compact ? 'sm:grid-cols-2' : 'sm:grid-cols-3'} gap-3`}>
            <div>
              <label htmlFor="sat-name" className="block text-[11px] app-text-muted mb-1">
                AP / Satellite Name
              </label>
              <input
                id="sat-name"
                data-testid="sat-name-input"
                type="text"
                required
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                placeholder="Office OpenWrt AP"
                className="w-full app-surface border app-border rounded-lg px-3 py-1.5 text-xs focus:outline-none focus:border-[var(--border-focus)]"
              />
            </div>

            <div>
              <label htmlFor="sat-host" className="block text-[11px] app-text-muted mb-1">
                LAN IP / Hostname
              </label>
              <input
                id="sat-host"
                data-testid="sat-host-input"
                type="text"
                required
                value={form.host}
                onChange={(e) => setForm((f) => ({ ...f, host: e.target.value }))}
                placeholder="192.168.1.2"
                className="w-full app-surface border app-border rounded-lg px-3 py-1.5 text-xs font-mono focus:outline-none focus:border-[var(--border-focus)]"
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label htmlFor="sat-user" className="block text-[11px] app-text-muted mb-1">
                  SSH User
                </label>
                <input
                  id="sat-user"
                  type="text"
                  required
                  value={form.username}
                  onChange={(e) => setForm((f) => ({ ...f, username: e.target.value }))}
                  placeholder="root"
                  className="w-full app-surface border app-border rounded-lg px-2.5 py-1.5 text-xs font-mono focus:outline-none focus:border-[var(--border-focus)]"
                />
              </div>
              <div>
                <label htmlFor="sat-port" className="block text-[11px] app-text-muted mb-1">
                  Port
                </label>
                <input
                  id="sat-port"
                  type="number"
                  min={1}
                  max={65535}
                  value={form.port}
                  onChange={(e) => setForm((f) => ({ ...f, port: Number(e.target.value) || 22 }))}
                  className="w-full app-surface border app-border rounded-lg px-2.5 py-1.5 text-xs font-mono focus:outline-none focus:border-[var(--border-focus)]"
                />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label htmlFor="sat-parent" className="block text-[11px] app-text-muted mb-1">
                Connected To (Upstream AP)
              </label>
              <select
                id="sat-parent"
                data-testid="sat-parent-select"
                value={form.parentId || 'router'}
                onChange={(e) => setForm((f) => ({ ...f, parentId: e.target.value }))}
                className="w-full app-surface border app-border rounded-lg px-2.5 py-1.5 text-xs focus:outline-none focus:border-[var(--border-focus)]"
              >
                <option value="router">Main Router</option>
                {upstreamOptions.map((ap) => (
                  <option key={ap.id} value={ap.id}>
                    {ap.name}
                    {ap.host ? ` (${ap.host})` : ''}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="sat-backhaul" className="block text-[11px] app-text-muted mb-1">
                Backhaul Interface (optional)
              </label>
              <input
                id="sat-backhaul"
                type="text"
                value={form.backhaulInterface}
                onChange={(e) => setForm((f) => ({ ...f, backhaulInterface: e.target.value }))}
                placeholder="Auto-detect (port1 / eth0)"
                className="w-full app-surface border app-border rounded-lg px-3 py-1.5 text-xs font-mono focus:outline-none focus:border-[var(--border-focus)]"
              />
            </div>

            <div>
              <label htmlFor="sat-interval" className="block text-[11px] app-text-muted mb-1">
                SSH Poll Interval (sec)
              </label>
              <input
                id="sat-interval"
                type="number"
                min={3}
                max={60}
                value={form.pollIntervalSec}
                onChange={(e) =>
                  setForm((f) => ({
                    ...f,
                    pollIntervalSec: Math.max(3, Number(e.target.value) || 5),
                  }))
                }
                className="w-full app-surface border app-border rounded-lg px-3 py-1.5 text-xs font-mono focus:outline-none focus:border-[var(--border-focus)]"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <span className="block text-[11px] app-text-muted mb-1">SSH Authentication</span>
              <div className="grid grid-cols-2 app-surface border app-border rounded-lg p-0.5">
                <button
                  type="button"
                  onClick={() => setForm((f) => ({ ...f, authMethod: 'password' }))}
                  className={`inline-flex items-center justify-center gap-1 py-1 text-[11px] font-medium rounded-md transition-colors ${
                    form.authMethod === 'password' ? 'app-btn-primary' : 'app-text-muted'
                  }`}
                >
                  <Lock className="h-3 w-3" aria-hidden="true" />
                  Password
                </button>
                <button
                  type="button"
                  onClick={() => setForm((f) => ({ ...f, authMethod: 'key' }))}
                  className={`inline-flex items-center justify-center gap-1 py-1 text-[11px] font-medium rounded-md transition-colors ${
                    form.authMethod === 'key' ? 'app-btn-primary' : 'app-text-muted'
                  }`}
                >
                  <KeyRound className="h-3 w-3" aria-hidden="true" />
                  SSH Key
                </button>
              </div>
            </div>

            <div className="sm:col-span-2">
              {form.authMethod === 'password' ? (
                <>
                  <label htmlFor="sat-password" className="block text-[11px] app-text-muted mb-1">
                    SSH Password {editingId ? '(leave blank to keep existing)' : ''}
                  </label>
                  <input
                    id="sat-password"
                    type="password"
                    value={form.password}
                    onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))}
                    placeholder={editingId ? '•••••••• (unchanged)' : 'SSH password'}
                    className="w-full app-surface border app-border rounded-lg px-3 py-1.5 text-xs font-mono focus:outline-none focus:border-[var(--border-focus)]"
                  />
                </>
              ) : (
                <>
                  <label htmlFor="sat-key" className="block text-[11px] app-text-muted mb-1">
                    SSH Private Key (PEM / OpenSSH){' '}
                    {editingId ? '(leave blank to keep existing)' : ''}
                  </label>
                  <textarea
                    id="sat-key"
                    rows={3}
                    value={form.privateKey}
                    onChange={(e) => setForm((f) => ({ ...f, privateKey: e.target.value }))}
                    placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                    className="w-full app-surface border app-border rounded-lg px-3 py-1.5 text-[11px] font-mono focus:outline-none focus:border-[var(--border-focus)]"
                  />
                </>
              )}
            </div>
          </div>

          {/* Physical Ports Configuration (for OpenWrt swconfig / custom port counts) */}
          <div className="pt-2 border-t app-border space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-[11px] font-semibold">Physical Ports Mapping</div>
                <p className="text-[11px] app-text-muted">
                  Click <strong className="font-medium app-text-secondary">Test SSH</strong> to
                  discover all <span className="font-mono">swconfig</span> / Ethernet ports, then
                  select only the physical ports on this AP (e.g. 3 of 6).
                </p>
              </div>
              {customPorts && customPorts.length > 0 && (
                <button
                  type="button"
                  onClick={() => setCustomPorts(null)}
                  className="inline-flex items-center gap-1 text-[11px] app-text-muted hover:text-sky-500 transition-colors"
                >
                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                  Auto-detect
                </button>
              )}
            </div>

            {customPorts && customPorts.length > 0 && (
              <div
                data-testid="sat-ports-config-list"
                className="border app-border rounded-lg overflow-hidden divide-y app-border app-surface"
              >
                {customPorts.map((p) => {
                  const meta = discoveredById.get(p.id);
                  const enabled = p.enabled !== false;
                  return (
                    <div
                      key={p.id}
                      className={`px-2.5 py-2 flex flex-wrap items-center gap-2 text-[11px] ${
                        enabled ? '' : 'opacity-60'
                      }`}
                    >
                      <label className="inline-flex items-center gap-2 min-w-[92px] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={enabled}
                          onChange={() => handleTogglePort(p.id)}
                          className="rounded text-sky-500 focus:ring-[var(--border-focus)]"
                        />
                        <span className="font-mono font-semibold">{p.id}</span>
                      </label>

                      {meta && (
                        <div className="flex items-center gap-1.5 font-mono text-[10px] min-w-[100px]">
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              meta.linkUp ? 'bg-emerald-500' : 'bg-slate-400/50'
                            }`}
                          />
                          <span className={meta.linkUp ? 'text-emerald-500' : 'app-text-muted'}>
                            {meta.linkUp
                              ? formatLinkSpeed(meta.speedMbps, 'ethernet', true)
                              : 'Down'}
                          </span>
                          {meta.isCpuPort && (
                            <span className="px-1 rounded bg-amber-500/15 text-amber-500">CPU</span>
                          )}
                          {meta.inDefaultVlan === false && (
                            <span className="px-1 rounded bg-slate-500/15 app-text-muted">
                              Other VLAN
                            </span>
                          )}
                        </div>
                      )}

                      <input
                        type="text"
                        aria-label={`Label for ${p.id}`}
                        value={p.label || ''}
                        onChange={(e) => handlePortLabelChange(p.id, e.target.value)}
                        placeholder="Label (e.g. LAN 1)"
                        maxLength={32}
                        className="flex-1 min-w-[110px] app-input border app-border rounded px-2 py-1 text-[11px] focus:outline-none focus:border-[var(--border-focus)]"
                      />

                      <select
                        aria-label={`Role for ${p.id}`}
                        value={p.role || 'lan'}
                        onChange={(e) =>
                          handlePortRoleChange(p.id, e.target.value as SatellitePortRole)
                        }
                        className="app-input border app-border rounded px-2 py-1 text-[11px] focus:outline-none focus:border-[var(--border-focus)]"
                      >
                        <option value="lan">LAN</option>
                        <option value="backhaul">Backhaul</option>
                        <option value="wan">WAN</option>
                      </select>

                      {!meta && (
                        <button
                          type="button"
                          aria-label={`Remove port ${p.id}`}
                          onClick={() => handleRemovePortEntry(p.id)}
                          className="p-1 app-text-muted hover:text-rose-500 transition-colors"
                        >
                          <X className="h-3 w-3" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            <div className="flex items-center gap-2">
              <input
                type="text"
                data-testid="sat-add-port-input"
                value={newPortId}
                onChange={(e) => setNewPortId(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddManualPort();
                  }
                }}
                placeholder="Add port manually (e.g. port1, port3, port5, lan1)"
                className="flex-1 app-surface border app-border rounded-lg px-2.5 py-1 text-[11px] font-mono focus:outline-none focus:border-[var(--border-focus)]"
              />
              <button
                type="button"
                data-testid="sat-add-port-btn"
                onClick={handleAddManualPort}
                disabled={!newPortId.trim()}
                className="px-2.5 py-1 rounded-lg border app-border app-surface app-row-hover text-[11px] font-medium disabled:opacity-40 transition-colors whitespace-nowrap"
              >
                + Add Port
              </button>
            </div>
          </div>

          {statusMsg && (
            <div
              className={`flex items-center gap-2 text-xs px-3 py-2 rounded-lg border ${
                statusMsg.type === 'ok'
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-500'
                  : 'border-rose-500/30 bg-rose-500/10 text-rose-500'
              }`}
            >
              {statusMsg.type === 'ok' ? (
                <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              )}
              <span>{statusMsg.text}</span>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => setForm((f) => ({ ...f, enabled: e.target.checked }))}
                className="rounded text-sky-500 focus:ring-[var(--border-focus)]"
              />
              <span>Enable live SSH polling</span>
            </label>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={testing || !form.host.trim()}
                onClick={handleTest}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border app-border app-surface app-row-hover text-xs font-medium disabled:opacity-50 transition-colors"
              >
                {testing && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                Test SSH
              </button>
              <button
                type="submit"
                data-testid="save-satellite-btn"
                disabled={saving || !form.name.trim() || !form.host.trim()}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg app-btn-primary text-xs font-semibold disabled:opacity-50 transition-colors"
              >
                {saving ? 'Saving...' : editingId ? 'Update AP' : 'Save AP'}
              </button>
            </div>
          </div>
        </form>
      )}
    </div>
  );
}

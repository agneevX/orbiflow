import type { NavTab } from '../components/Sidebar';
import type { RoutersSection } from '../components/SetupView';
import type { FeatureVisibility, HostSummary } from '../types/telemetry';
import type { ThemeMode } from './themes';

export type PaletteGroup = 'Pages' | 'Devices' | 'Actions';

export type PaletteAction =
  | { kind: 'navigate'; tab: NavTab }
  | { kind: 'routers'; section: RoutersSection }
  | { kind: 'settings'; section: 'general' | 'dns' | 'network' | 'system' }
  | { kind: 'device'; host: HostSummary }
  | { kind: 'theme'; mode: ThemeMode }
  | { kind: 'togglePause' }
  | { kind: 'toggleSidebar' }
  | { kind: 'runSpeedTest' };

export interface PaletteItem {
  id: string;
  group: PaletteGroup;
  title: string;
  subtitle?: string;
  keywords: string;
  shortcut?: string;
  action: PaletteAction;
}

export interface BuildPaletteItemsInput {
  hosts: HostSummary[];
  featureVisibility: FeatureVisibility;
  paused: boolean;
  themeMode: ThemeMode;
  sidebarCollapsed: boolean;
  canRunSpeedTest: boolean;
}

export function buildPaletteItems(input: BuildPaletteItemsInput): PaletteItem[] {
  const { featureVisibility, hosts, paused, themeMode, sidebarCollapsed, canRunSpeedTest } = input;
  const items: PaletteItem[] = [
    {
      id: 'nav-overview',
      group: 'Pages',
      title: 'Home',
      subtitle: 'Throughput, flows & speed test',
      keywords: 'home overview dashboard throughput chart speed test',
      action: { kind: 'navigate', tab: 'overview' },
    },
  ];

  if (featureVisibility.connections) {
    items.push({
      id: 'nav-flows',
      group: 'Pages',
      title: 'Connections',
      subtitle: 'Live tracked sessions',
      keywords: 'connections flows tcp udp icmp conntrack sessions',
      action: { kind: 'navigate', tab: 'flows' },
    });
  }

  if (featureVisibility.devices) {
    items.push({
      id: 'nav-hosts',
      group: 'Pages',
      title: 'Devices',
      subtitle: 'Connected LAN clients & aliases',
      keywords: 'devices hosts clients lan mac ip alias',
      action: { kind: 'navigate', tab: 'hosts' },
    });
  }

  if (featureVisibility.trafficMap) {
    items.push({
      id: 'nav-map',
      group: 'Pages',
      title: 'Network Map',
      subtitle: 'Topology, backhaul & ports',
      keywords: 'network map topology mesh satellites backhaul ports',
      action: { kind: 'navigate', tab: 'map' },
    });
  }

  if (featureVisibility.alerts) {
    items.push({
      id: 'nav-alerts',
      group: 'Pages',
      title: 'Alerts',
      subtitle: 'Rules, history & notifications',
      keywords: 'alerts notifications rules webhook warnings',
      action: { kind: 'navigate', tab: 'alerts' },
    });
  }

  if (featureVisibility.agent) {
    items.push(
      {
        id: 'nav-routers-agent',
        group: 'Pages',
        title: 'Routers & Agent — Main Router',
        subtitle: 'Probe script, auto-update & SSH deploy',
        keywords: 'routers agent probe script ssh deploy ota update',
        action: { kind: 'routers', section: 'agent' },
      },
      {
        id: 'nav-routers-satellites',
        group: 'Pages',
        title: 'Routers & Agent — Satellites & APs',
        subtitle: 'Orbi satellites & OpenWrt access points',
        keywords: 'satellites ap openwrt swconfig ports mesh hierarchy ssh',
        action: { kind: 'routers', section: 'satellites' },
      }
    );
  }

  items.push(
    {
      id: 'nav-settings-general',
      group: 'Pages',
      title: 'Settings — General',
      subtitle: 'Units, clock format & visible sections',
      keywords: 'settings general mbps mbs clock 12h 24h sections',
      action: { kind: 'settings', section: 'general' },
    },
    {
      id: 'nav-settings-dns',
      group: 'Pages',
      title: 'Settings — DNS & Hostnames',
      subtitle: 'Discovery, reverse DNS & naming fallback',
      keywords: 'settings dns rdns mdns upnp netbios hostname ptr',
      action: { kind: 'settings', section: 'dns' },
    },
    {
      id: 'nav-settings-vlans',
      group: 'Pages',
      title: 'Settings — VLANs & Subnets',
      subtitle: 'Secondary subnets & VLAN labels',
      keywords: 'settings vlan subnet cidr docker iot guest',
      action: { kind: 'settings', section: 'network' },
    },
    {
      id: 'nav-settings-storage',
      group: 'Pages',
      title: 'Settings — Storage & Security',
      subtitle: 'Agent token & traffic history cache',
      keywords: 'settings storage security token memory disk cache config',
      action: { kind: 'settings', section: 'system' },
    }
  );

  // Actions
  items.push(
    {
      id: 'action-pause',
      group: 'Actions',
      title: paused ? 'Resume live updates' : 'Pause live updates',
      subtitle: paused ? 'Catch up with background stream' : 'Freeze table rows & charts while inspecting',
      keywords: 'pause resume freeze live stream updates',
      action: { kind: 'togglePause' },
    },
    {
      id: 'action-sidebar',
      group: 'Actions',
      title: sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar',
      subtitle: 'Toggle compact desktop navigation rail',
      keywords: 'sidebar collapse expand navigation rail',
      action: { kind: 'toggleSidebar' },
    },
    {
      id: 'action-theme-auto',
      group: 'Actions',
      title: 'Theme: Auto',
      subtitle: themeMode === 'auto' ? 'Active · follows system appearance' : 'Follow system light/dark mode',
      keywords: 'theme auto system appearance dark light',
      action: { kind: 'theme', mode: 'auto' },
    },
    {
      id: 'action-theme-light',
      group: 'Actions',
      title: 'Theme: Light',
      subtitle: themeMode === 'light' ? 'Active' : 'Switch to crisp light mode',
      keywords: 'theme light appearance day bright',
      action: { kind: 'theme', mode: 'light' },
    },
    {
      id: 'action-theme-dark',
      group: 'Actions',
      title: 'Theme: Dark',
      subtitle: themeMode === 'dark' ? 'Active' : 'Switch to dark slate mode',
      keywords: 'theme dark appearance night',
      action: { kind: 'theme', mode: 'dark' },
    }
  );

  if (canRunSpeedTest) {
    items.push({
      id: 'action-speedtest',
      group: 'Actions',
      title: 'Run Speed Test',
      subtitle: 'Jump to Home and start WAN benchmark',
      keywords: 'speed test benchmark wan download upload ping cloudflare',
      action: { kind: 'runSpeedTest' },
    });
  }

  // Devices (stable sort by hostname then IP)
  const sortedHosts = [...hosts].sort((a, b) => {
    const cmp = a.hostname.localeCompare(b.hostname, undefined, { sensitivity: 'base' });
    return cmp !== 0 ? cmp : a.ip.localeCompare(b.ip);
  });

  for (const host of sortedHosts) {
    items.push({
      id: `device-${host.ip}`,
      group: 'Devices',
      title: host.hostname,
      subtitle: `${host.ip}${host.vendor ? ` · ${host.vendor}` : ''}`,
      keywords: `${host.hostname} ${host.ip} ${host.mac} ${host.vendor} ${host.vlanName || ''} ${host.apName || ''}`,
      action: { kind: 'device', host },
    });
  }

  return items;
}

/**
 * Filters and deterministically ranks command palette entries.
 * Empty queries cap device rows so pages and actions stay immediately visible.
 */
export function filterPaletteItems(items: PaletteItem[], rawQuery: string): PaletteItem[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) {
    const pages = items.filter((i) => i.group === 'Pages');
    const actions = items.filter((i) => i.group === 'Actions');
    const devices = items.filter((i) => i.group === 'Devices').slice(0, 6);
    return [...pages, ...devices, ...actions];
  }

  const tokens = q.split(/\s+/).filter(Boolean);
  const scored: Array<{ item: PaletteItem; score: number; index: number }> = [];

  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const titleLower = item.title.toLowerCase();
    const subtitleLower = (item.subtitle || '').toLowerCase();
    const haystack = `${titleLower} ${subtitleLower} ${item.keywords.toLowerCase()}`;

    if (!tokens.every((tok) => haystack.includes(tok))) continue;

    let score = 0;
    if (titleLower === q) score += 100;
    else if (titleLower.startsWith(q)) score += 60;
    else if (titleLower.includes(q)) score += 40;
    if (subtitleLower.includes(q)) score += 20;
    for (const tok of tokens) {
      if (titleLower.includes(tok)) score += 15;
      else if (subtitleLower.includes(tok)) score += 5;
    }
    if (item.group === 'Pages') score += 10;
    else if (item.group === 'Devices') score += 5;

    scored.push({ item, score, index });
  }

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, 40).map((s) => s.item);
}

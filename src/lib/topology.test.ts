import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTopologyGraph,
  computeIspUtilization,
  formatLinkSpeed,
  formatWanPing,
  formatWifiRatesLabel,
  getWanPingToneClass,
  inferTopologyDeviceIcon,
  parseSatelliteInfoWifi,
  parseSatelliteSshOutput,
  toPublicSatelliteConfig,
} from './topology';
import {
  convertProbeToTelemetry,
  hasSatelliteParentCycle,
  sanitizeSatellitePortsConfig,
  validateSatelliteInput,
} from '../../server/satellitePoller';
import { TrafficMonitorEngine } from './telemetryEngine';
import { DEFAULT_FEATURE_VISIBILITY, DEFAULT_TABLE_PREFERENCES } from './tablePreferences';
import type { DashboardSnapshot, HostSummary, SatelliteConfig } from '../types/telemetry';

test('computeIspUtilization calculates Mbps, unclamped percentages >100%, and health tiers', () => {
  // 50 MB/s = 400 Mbps on 1000 Mbps plan = 40% (moderate)
  const mod = computeIspUtilization(50_000_000, 5_000_000, 1000, 200);
  assert.equal(mod.downMbps, 400);
  assert.equal(mod.upMbps, 40);
  assert.equal(mod.downPct, 40);
  assert.equal(mod.upPct, 20);
  assert.equal(mod.peakPct, 40);
  assert.equal(mod.dominantDirection, 'down');
  assert.equal(mod.health, 'moderate');

  // Over-subscribed upload: 30 MB/s = 240 Mbps on 200 Mbps plan = 120% (exceeds 100%)
  const sat = computeIspUtilization(1_000_000, 30_000_000, 1000, 200);
  assert.equal(sat.upPct, 120);
  assert.equal(sat.peakPct, 120);
  assert.equal(sat.dominantDirection, 'up');
  assert.equal(sat.health, 'saturated');

  // Idle optimal
  const opt = computeIspUtilization(0, 0, 1000, 200);
  assert.equal(opt.peakPct, 0);
  assert.equal(opt.health, 'optimal');
});

test('formatLinkSpeed formats Ethernet negotiation rates and Wi-Fi speeds', () => {
  assert.equal(formatLinkSpeed(10000, 'ethernet', true), '10 GbE');
  assert.equal(formatLinkSpeed(2500, 'ethernet', true), '2.5 GbE');
  assert.equal(formatLinkSpeed(1000, 'ethernet', true), '1 GbE');
  assert.equal(formatLinkSpeed(100, 'ethernet', true), '100 MbE');
  assert.equal(formatLinkSpeed(1200, 'wifi', true), '1.2 Gbps Wi-Fi');
  assert.equal(formatLinkSpeed(866, 'wifi', true), '866 Mbps Wi-Fi');
  assert.equal(formatLinkSpeed(1000, 'ethernet', false), 'Down');
  assert.equal(formatWifiRatesLabel(780, 866), 'RX 780 / TX 866 Mbps');
  assert.equal(formatWifiRatesLabel(0, 866), 'TX 866 Mbps');
  assert.equal(formatWifiRatesLabel(780, 0), 'RX 780 Mbps');
  assert.equal(formatWifiRatesLabel(0, 0, 433), '433 Mbps Wi-Fi');
  assert.equal(formatWifiRatesLabel(0, 0, 0), 'Wi-Fi');
});

test('toPublicSatelliteConfig strips raw SSH password and privateKey', () => {
  const secretCfg: SatelliteConfig = {
    id: 'sat-1',
    name: 'Office Satellite',
    host: '192.168.1.3',
    port: 22,
    username: 'root',
    authMethod: 'password',
    password: 'super-secret-password',
    privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET\n-----END OPENSSH PRIVATE KEY-----',
    backhaulInterface: 'eth0',
    pollIntervalSec: 5,
    enabled: true,
  };

  const pub = toPublicSatelliteConfig(secretCfg);
  assert.equal(pub.hasPassword, true);
  assert.equal(pub.hasPrivateKey, true);
  assert.equal('password' in pub, false);
  assert.equal('privateKey' in pub, false);
  assert.equal(JSON.stringify(pub).includes('super-secret-password'), false);
  assert.equal(JSON.stringify(pub).includes('OPENSSH PRIVATE KEY'), false);
});

test('parseSatelliteSshOutput parses sysfs, swconfig, brctl, wlanconfig, and iw outputs', () => {
  const sample = [
    '===META===',
    'HOST=RBS50-Living',
    'UPTIME=123456.78 987654.32',
    '===IFACES===',
    'eth0|up|2500|full|1000000|500000|0',
    'ath0|up|0|unknown|200000|100000|1',
    'lo|unknown|0|unknown|10|10|0',
    '===SWCONFIG===',
    'Port 0:',
    '  link: port:0 link:up speed:1000baseT full-duplex',
    'Port 1:',
    '  link: port:1 link:up speed:1000baseT full-duplex',
    '  RxGoodByte : 450000',
    '  TxByte     : 120000',
    'Port 2:',
    '  link: port:2 link:down',
    '===BRCTL===',
    '  1   aa:bb:cc:dd:ee:01   no   0.50',
    '  1   aa:bb:cc:dd:ee:99   yes  0.00',
    '===WIFI===',
    'WIFI_IF=ath0',
    'ADDR               AID CHAN TXRATE RXRATE RSSI MINRSSI MAXRSSI IDLE',
    '11:22:33:44:55:66    1   36   866M   780M   42      30      45    0',
    'WIFI_IF=wlan1',
    'Station 77:88:99:aa:bb:cc (on wlan1)',
    '  rx bytes: 8192',
    '  tx bytes: 16384',
    '  signal: -58 dBm',
    '  tx bitrate: 1200.5 MBit/s',
  ].join('\n');

  const parsed = parseSatelliteSshOutput(sample);
  assert.equal(parsed.hostname, 'RBS50-Living');
  assert.equal(parsed.uptimeSec, 123456);
  assert.equal(parsed.interfaces.length, 2);
  assert.equal(parsed.interfaces[0].name, 'eth0');
  assert.equal(parsed.interfaces[0].speedMbps, 2500);
  assert.equal(parsed.interfaces[1].isWireless, true);

  assert.equal(parsed.switchPorts.length, 3);
  assert.equal(parsed.switchPorts[1].portNum, 1);
  assert.equal(parsed.switchPorts[1].linkUp, true);
  assert.equal(parsed.switchPorts[1].speedMbps, 1000);
  assert.equal(parsed.switchPorts[1].rxBytes, 450000);
  assert.equal(parsed.switchPorts[1].txBytes, 120000);
  assert.equal(parsed.switchPorts[2].linkUp, false);

  // Only non-local MACs kept
  assert.equal(parsed.bridgeMacs.length, 1);
  assert.equal(parsed.bridgeMacs[0].mac, 'aa:bb:cc:dd:ee:01');

  assert.equal(parsed.wifiStations.length, 2);
  assert.equal(parsed.wifiStations[0].mac, '11:22:33:44:55:66');
  assert.equal(parsed.wifiStations[0].txRateMbps, 866);
  assert.equal(parsed.wifiStations[1].mac, '77:88:99:aa:bb:cc');
  assert.equal(parsed.wifiStations[1].txRateMbps, 1201);
  assert.equal(parsed.wifiStations[1].rxBytes, 8192);
  assert.equal(parsed.wifiStations[1].signalDbm, -58);
});

function makeHost(overrides: Partial<HostSummary>): HostSummary {
  return {
    ip: '192.168.1.50',
    mac: 'aa:bb:cc:11:22:33',
    hostname: 'Test Device',
    vendor: 'Apple',
    nameSource: 'dhcp',
    isRandomizedMac: false,
    rxBps: 500_000,
    txBps: 100_000,
    rxBytes: 10_000_000,
    txBytes: 2_000_000,
    totalBytes: 12_000_000,
    activeFlows: 3,
    topApps: ['YouTube'],
    topServices: ['YouTube'],
    lastSeen: Date.now(),
    ...overrides,
  };
}

function makeSnapshot(): DashboardSnapshot {
  const hosts: HostSummary[] = [
    makeHost({ ip: '192.168.1.10', mac: 'aa:bb:cc:00:00:10', hostname: 'Apple TV 4K', rxBps: 2_000_000, txBps: 100_000 }),
    makeHost({ ip: '192.168.1.11', mac: 'aa:bb:cc:00:00:11', hostname: 'Idle Camera', rxBps: 0, txBps: 0 }),
    makeHost({ ip: '192.168.1.20', mac: 'aa:bb:cc:00:00:20', hostname: 'Synology NAS', vendor: 'Synology', rxBps: 1_500_000, txBps: 900_000 }),
  ];

  return {
    probe: {
      connected: true,
      mode: 'live',
      probeId: 'orbi-main',
      hostname: 'Orbi-Main',
      kernel: '3.14.77',
      arch: 'armv7l',
      iface: 'eth0',
      uptimeSec: 7200,
      load1m: 0.2,
      memUsedPct: 35,
      conntrackCount: 120,
      conntrackMax: 16384,
      lastHeartbeat: Date.now(),
      simulatorEnabled: false,
      simulatorAvailable: false,
    },
    kpis: {
      rxBps: 3_500_000,
      txBps: 1_000_000,
      combinedBps: 4_500_000,
      totalRxBytes: 100_000_000,
      totalTxBytes: 20_000_000,
      activeFlows: 6,
      activeHosts: 2,
      peakRxBps: 5_000_000,
      peakTxBps: 2_000_000,
    },
    history: [],
    rollupHistory: [],
    flows: [],
    hosts,
    protocols: [],
    remotes: [],
    clientLinks: [],
    topology: {
      wan: {
        ip: '73.162.48.214',
        gateway: '73.162.48.1',
        dns: ['1.1.1.1', '8.8.8.8'],
        iface: 'eth0',
        linkSpeedMbps: 2500,
        duplex: 'full',
        mtu: 1500,
        state: 'up',
        connectionType: 'DHCP',
      },
      routerPorts: [
        {
          id: 'eth0',
          label: 'WAN (eth0)',
          role: 'wan',
          linkUp: true,
          speedMbps: 2500,
          duplex: 'full',
          rxBytes: 1000,
          txBytes: 500,
          rxBps: 3_500_000,
          txBps: 1_000_000,
        },
      ],
      routerWanSpeedMbps: 2500,
      routerClients: [
        {
          mac: 'aa:bb:cc:00:00:20',
          ip: '192.168.1.20',
          connectionType: 'ethernet',
          portOrRadio: 'LAN 3',
          linkSpeedMbps: 1000,
          rxBytes: 100,
          txBytes: 50,
          rxBps: 1_500_000,
          txBps: 900_000,
        },
      ],
      satellites: [
        {
          id: 'sat-living',
          name: 'Living Room Satellite',
          host: '192.168.1.2',
          connected: true,
          source: 'ssh',
          lastSeen: Date.now(),
          uptimeSec: 3600,
          backhaulType: 'ethernet',
          backhaulIface: 'eth0',
          backhaulSpeedMbps: 2500,
          rxBps: 2_000_000,
          txBps: 100_000,
          rxBytes: 5000,
          txBytes: 1000,
          ports: [],
          clients: [
            {
              mac: 'aa:bb:cc:00:00:10',
              connectionType: 'ethernet',
              portOrRadio: 'LAN 1',
              linkSpeedMbps: 1000,
              rxBytes: 100,
              txBytes: 50,
              rxBps: 2_000_000,
              txBps: 100_000,
            },
            {
              mac: 'aa:bb:cc:00:00:11',
              connectionType: 'wifi',
              portOrRadio: 'ath0',
              linkSpeedMbps: 433,
              wifiRxMbps: 390,
              wifiTxMbps: 433,
              rxBytes: 0,
              txBytes: 0,
              rxBps: 0,
              txBps: 0,
            },
          ],
        },
      ],
      satelliteConfigs: [],
    },
    rules: [],
    alerts: [],
    notifications: {
      ntfy: {
        enabled: false,
        serverUrl: 'https://ntfy.sh',
        topic: '',
        token: '',
        priority: 'default',
      },
      telegram: {
        enabled: false,
        botToken: '',
        chatId: '',
      },
    },
    deviceAliases: {},
    speedTestStatus: { state: 'idle', progressPct: 0 },
    speedTestHistory: [],
    serverConfig: {
      probeToken: 'tok',
      persistenceMode: 'memory',
      cacheDir: '/tmp',
      rdnsEnabled: true,
      rdnsTtlSec: 3600,
      rdnsSkipPrivate: true,
      rdnsServer: '',
      timeFormat: '12h',
      lanDnsEnabled: false,
      lanDnsServer: '',
      lanDnsTtlSec: 600,
      stripLanDomain: true,
      inferDeviceNames: true,
      serviceDiscoveryEnabled: true,
      serviceDiscoveryIntervalSec: 60,
      dhcpLeasesPath: '',
      ispName: 'Fiber 1G',
      ispMaxDownMbps: 1000,
      ispMaxUpMbps: 200,
      speedTestScheduleIntervalMin: 0,
      tablePreferences: DEFAULT_TABLE_PREFERENCES,
      featureVisibility: DEFAULT_FEATURE_VISIBILITY,
    },
    serverStats: {
      configPath: '/config/config.json',
      activeCacheDir: '/tmp',
      persistedSnapshots: 0,
      diskLogSizeBytes: 0,
      rdnsCacheSize: 0,
      rdnsHits: 0,
      rdnsMisses: 0,
      lanDnsCacheSize: 0,
      lanDnsHits: 0,
      lanDnsMisses: 0,
      lanDnsResolved: 0,
      randomizedMacCount: 0,
    },
  };
}

test('buildTopologyGraph builds 4-tier hierarchy and handles collapse + idle filtering', () => {
  const snap = makeSnapshot();
  const full = buildTopologyGraph(snap);

  // Internet + Router + Satellite + 2 sat clients + 1 router direct client = 6 nodes
  assert.equal(full.nodes.length, 6);
  assert.equal(full.edges.length, 5);
  assert.equal(full.nodes.find((n) => n.id === 'internet')?.label, 'Fiber 1G');
  assert.equal(full.nodes.find((n) => n.id === 'router')?.linkSpeedLabel, '2.5 GbE');
  assert.equal(full.nodes.find((n) => n.id === 'sat:sat-living')?.linkSpeedLabel, '2.5 GbE');
  assert.equal(full.nodes.find((n) => n.id === 'client:192.168.1.10')?.column, 3);
  assert.equal(full.nodes.find((n) => n.id === 'client:192.168.1.10')?.linkSpeedLabel, 'Ethernet');
  assert.equal(full.nodes.find((n) => n.id === 'client:192.168.1.10')?.linkSpeedMbps, 0);
  assert.equal(full.nodes.find((n) => n.id === 'client:192.168.1.11')?.linkSpeedLabel, 'RX 390 / TX 433 Mbps');
  assert.equal(full.nodes.find((n) => n.id === 'client:192.168.1.20')?.column, 2);
  assert.equal(full.nodes.find((n) => n.id === 'client:192.168.1.20')?.linkSpeedLabel, 'Ethernet');
  assert.equal(full.nodes.find((n) => n.id === 'client:192.168.1.20')?.linkSpeedMbps, 0);

  // Verify top-to-bottom vertical layout (Internet -> Router -> Satellite/Direct -> Satellite Clients)
  const internetNode = full.nodes.find((n) => n.id === 'internet')!;
  const routerNode = full.nodes.find((n) => n.id === 'router')!;
  const satNode = full.nodes.find((n) => n.id === 'sat:sat-living')!;
  const directClient = full.nodes.find((n) => n.id === 'client:192.168.1.20')!;
  const satClient = full.nodes.find((n) => n.id === 'client:192.168.1.10')!;
  assert.ok(internetNode.y < routerNode.y, 'Internet should be above Main Router');
  assert.ok(routerNode.y < satNode.y, 'Main Router should be above Satellite');
  assert.ok(routerNode.y < directClient.y, 'Main Router should be above direct clients');
  assert.ok(satNode.y < satClient.y, 'Satellite should be above its connected clients');

  // Collapse satellite hides its 2 clients
  const collapsedSat = buildTopologyGraph(snap, {
    collapsedIds: new Set(['sat:sat-living']),
  });
  assert.equal(collapsedSat.nodes.length, 4);
  assert.equal(collapsedSat.nodes.some((n) => n.id === 'client:192.168.1.10'), false);

  // Hide idle clients removes Idle Camera
  const activeOnly = buildTopologyGraph(snap, { showIdleClients: false });
  assert.equal(activeOnly.nodes.some((n) => n.id === 'client:192.168.1.11'), false);
  assert.equal(activeOnly.nodes.some((n) => n.id === 'client:192.168.1.10'), true);
});

test('inferTopologyDeviceIcon classifies hardware silhouettes accurately', () => {
  assert.equal(inferTopologyDeviceIcon(makeHost({ hostname: 'Apple TV 4K' })), 'tv');
  assert.equal(inferTopologyDeviceIcon(makeHost({ hostname: 'MacBook Pro M3' })), 'laptop');
  assert.equal(inferTopologyDeviceIcon(makeHost({ hostname: 'Synology DS920+' })), 'nas');
  assert.equal(inferTopologyDeviceIcon(makeHost({ hostname: 'iPhone 15 Pro' })), 'phone');
});

test('validateSatelliteInput enforces strict host, port, username, and interface rules', () => {
  assert.equal(
    validateSatelliteInput({
      name: 'Office Sat',
      host: '192.168.1.3',
      port: 22,
      username: 'root',
      backhaulInterface: 'eth0',
    }).ok,
    true
  );

  // Rejects shell metacharacters & leading hyphens
  assert.equal(
    validateSatelliteInput({ name: 'Bad', host: '192.168.1.3; rm -rf /', port: 22, username: 'root' }).ok,
    false
  );
  assert.equal(
    validateSatelliteInput({ name: 'Bad', host: '-oProxyCommand=id', port: 22, username: 'root' }).ok,
    false
  );
  assert.equal(
    validateSatelliteInput({ name: 'Bad', host: '192.168.1.3', port: 70000, username: 'root' }).ok,
    false
  );
  assert.equal(
    validateSatelliteInput({ name: 'Bad', host: '192.168.1.3', port: 22, username: 'root;id' }).ok,
    false
  );
});

test('convertProbeToTelemetry detects Wi-Fi backhaul via gateway MAC + brif and excludes main-AP MACs', () => {
  const cfg: SatelliteConfig = {
    id: 'sat-wifi',
    name: 'Upstairs Orbi',
    host: '192.168.1.3',
    port: 22,
    username: 'root',
    authMethod: 'password',
    pollIntervalSec: 5,
    enabled: true,
  };

  const sampleWifiBackhaul = [
    '===META===',
    'HOST=RBS50-Upstairs',
    'UPTIME=54000.00 100000.00',
    '===ROUTE===',
    'default via 192.168.1.1 dev br0',
    'IP address       HW type     Flags       HW address            Mask     Device',
    '192.168.1.1      0x1         0x2         c0:ff:ee:00:00:01     *        br0',
    '192.168.1.52     0x1         0x2         b4:fb:e4:12:77:09     *        br0',
    '192.168.1.67     0x1         0x2         7c:d9:5c:31:aa:02     *        br0',
    '===BRIF===',
    'eth0|0x1',
    'ath0|0x2',
    'ath1|0x3',
    'ath2|0x4',
    '===IFACES===',
    'eth0|up|1000|full|900000|400000|0|aa:00:00:00:00:01',
    'ath0|up|0|unknown|10000|5000|1|aa:00:00:00:00:02',
    'ath1|up|0|unknown|300000|100000|1|aa:00:00:00:00:03',
    'ath2|up|0|unknown|5000000|1200000|1|aa:00:00:00:00:04',
    '===SWCONFIG===',
    'Port 0:',
    '  link: port:0 link:up speed:1000baseT full-duplex',
    'Port 1:',
    '  link: port:1 link:down',
    'Port 2:',
    '  link: port:2 link:up speed:1000baseT full-duplex',
    '  RxGoodByte : 900000',
    '  TxByte     : 400000',
    '===SWITCH_FDB===',
    '===BRCTL===',
    '  4   c0:ff:ee:00:00:01   no   0.10',
    '  4   11:11:11:11:11:11   no   0.20',
    '  4   22:22:22:22:22:22   no   0.30',
    '  1   b4:fb:e4:12:77:09   no   0.40',
    '  3   7c:d9:5c:31:aa:02   no   0.50',
    '===WIFI_INFO===',
    'ath0      IEEE 802.11ng  ESSID:"HomeWiFi"',
    '          Mode:Master  Frequency:2.437 GHz  Access Point: AA:00:00:00:00:02',
    'ath1      IEEE 802.11ac  ESSID:"HomeWiFi"',
    '          Mode:Master  Frequency:5.18 GHz  Access Point: AA:00:00:00:00:03',
    'ath2      IEEE 802.11ac  ESSID:"ORBI_BH"',
    '          Mode:Managed  Frequency:5.745 GHz  Access Point: C0:FF:EE:00:00:02',
    '          Bit Rate:866.7 Mb/s',
    '===WIFI===',
    'WIFI_IF=ath1',
    'ADDR               AID CHAN TXRATE RXRATE RSSI MINRSSI MAXRSSI IDLE',
    '7c:d9:5c:31:aa:02    1   36   866M   780M   40      32      44    0',
    'WIFI_IF=ath2',
    'ADDR               AID CHAN TXRATE RXRATE RSSI MINRSSI MAXRSSI IDLE',
    'c0:ff:ee:00:00:02    1  149   866M   866M   45      40      48    0',
  ].join('\n');

  const { telemetry } = convertProbeToTelemetry(cfg, sampleWifiBackhaul, null, 1_700_000_000_000);

  assert.equal(telemetry.backhaulType, 'wifi');
  assert.equal(telemetry.backhaulIface, 'ath2');
  assert.equal(telemetry.backhaulSpeedMbps, 866);
  assert.equal(telemetry.backhaulRxMbps, 866);
  assert.equal(telemetry.backhaulTxMbps, 866);
  assert.equal(telemetry.rxBytes, 5_000_000);
  assert.equal(telemetry.txBytes, 1_200_000);

  // Switch ports only (eth0 trunk not duplicated), all marked LAN (none falsely marked backhaul)
  assert.equal(telemetry.ports.length, 2);
  assert.equal(telemetry.ports.every((p) => p.role === 'lan'), true);

  // Clients must ONLY include the satellite's own Wi-Fi client (7c:d9...) and wired LAN client (b4:fb...)
  // Main-AP devices on bridge port 4 (11:11..., 22:22...), gateway MAC, and backhaul BSSID MUST be excluded!
  const clientMacs = telemetry.clients.map((c) => c.mac).sort();
  assert.deepEqual(clientMacs, ['7c:d9:5c:31:aa:02', 'b4:fb:e4:12:77:09']);
  const wifiClient = telemetry.clients.find((c) => c.mac === '7c:d9:5c:31:aa:02');
  assert.equal(wifiClient?.connectionType, 'wifi');
  assert.equal(wifiClient?.portOrRadio, '5 GHz');
  assert.equal(wifiClient?.wifiBand, '5 GHz');
  assert.equal(wifiClient?.wifiTxMbps, 866);
  assert.equal(wifiClient?.wifiRxMbps, 780);
  const wiredClient = telemetry.clients.find((c) => c.mac === 'b4:fb:e4:12:77:09');
  assert.equal(wiredClient?.connectionType, 'ethernet');
  assert.equal(wiredClient?.linkSpeedMbps, 0);
});

test('convertProbeToTelemetry detects Ethernet backhaul via switch FDB and excludes uplink port MACs', () => {
  const cfg: SatelliteConfig = {
    id: 'sat-eth',
    name: 'Office Orbi',
    host: '192.168.1.4',
    port: 22,
    username: 'root',
    authMethod: 'password',
    pollIntervalSec: 5,
    enabled: true,
  };

  const sampleEthBackhaul = [
    '===META===',
    'HOST=RBS50-Office',
    'UPTIME=12000.00 20000.00',
    '===ROUTE===',
    'default via 192.168.1.1 dev br0',
    '192.168.1.1      0x1         0x2         c0:ff:ee:00:00:01     *        br0',
    '===BRIF===',
    'eth0|0x1',
    'ath1|0x2',
    '===IFACES===',
    'eth0|up|1000|full|2000000|800000|0|bb:00:00:00:00:01',
    'ath1|up|0|unknown|100000|50000|1|bb:00:00:00:00:02',
    '===SWCONFIG===',
    'Port 0:',
    '  link: port:0 link:up speed:1000baseT full-duplex',
    'Port 1:',
    '  link: port:1 link:down',
    'Port 2:',
    '  link: port:2 link:up speed:1000baseT full-duplex',
    '  RxGoodByte : 2500000',
    '  TxByte     : 900000',
    'Port 3:',
    '  link: port:3 link:up speed:1000baseT full-duplex',
    '  RxGoodByte : 300000',
    '  TxByte     : 100000',
    '===SWITCH_FDB===',
    'Port 2: MAC c0:ff:ee:00:00:01',
    'Port 2: MAC 33:33:33:33:33:33',
    'Port 3: MAC 44:44:44:44:44:44',
    '===BRCTL===',
    '  1   c0:ff:ee:00:00:01   no   0.10',
    '  1   33:33:33:33:33:33   no   0.20',
    '  1   44:44:44:44:44:44   no   0.30',
    '===WIFI_INFO===',
    'ath1      IEEE 802.11ac  ESSID:"HomeWiFi"',
    '          Mode:Master  Frequency:5.18 GHz',
    '===WIFI===',
    'WIFI_IF=ath1',
  ].join('\n');

  const { telemetry } = convertProbeToTelemetry(cfg, sampleEthBackhaul, null, 1_700_000_000_000);

  assert.equal(telemetry.backhaulType, 'ethernet');
  assert.equal(telemetry.backhaulIface, 'port2');
  assert.equal(telemetry.backhaulSpeedMbps, 1000);
  assert.equal(telemetry.ports.find((p) => p.id === 'port2')?.role, 'backhaul');
  assert.equal(telemetry.ports.find((p) => p.id === 'port3')?.role, 'lan');

  // Only Port 3 downstream client is included; Port 2 uplink main-AP client (33:33...) is excluded!
  assert.deepEqual(
    telemetry.clients.map((c) => c.mac),
    ['44:44:44:44:44:44']
  );
  assert.equal(telemetry.clients[0].portOrRadio, 'LAN 3');
});

test('buildTopologyGraph labels untraced direct clients as Unknown and traced wired clients as Ethernet', () => {
  const snap = makeSnapshot();
  snap.hosts.push(
    makeHost({
      ip: '192.168.1.99',
      mac: 'de:ad:be:ef:00:99',
      hostname: 'Desktop Mac',
      rxBps: 250_000,
      txBps: 40_000,
    }),
    makeHost({
      ip: '192.168.1.98',
      mac: 'de:ad:be:ef:00:98',
      hostname: 'Wired NAS',
      rxBps: 500_000,
      txBps: 80_000,
      connectionType: 'ethernet',
    })
  );
  const graph = buildTopologyGraph(snap);
  const unknownNode = graph.nodes.find((n) => n.id === 'client:192.168.1.99');
  assert.ok(unknownNode);
  assert.equal(unknownNode.connectionType, 'unknown');
  assert.equal(unknownNode.linkSpeedLabel, 'Unknown');
  assert.equal(unknownNode.sublabel, 'Unknown');
  assert.equal(unknownNode.linkSpeedMbps, 0);

  const wiredNode = graph.nodes.find((n) => n.id === 'client:192.168.1.98');
  assert.ok(wiredNode);
  assert.equal(wiredNode.connectionType, 'ethernet');
  assert.equal(wiredNode.linkSpeedLabel, 'Ethernet');
  assert.equal(wiredNode.sublabel, 'Ethernet');
  assert.equal(wiredNode.linkSpeedMbps, 0);

  // Internet node reflects WAN details from router
  const internetNode = graph.nodes.find((n) => n.id === 'internet');
  assert.ok(internetNode);
  assert.equal(internetNode.ip, '73.162.48.214');
  assert.equal(internetNode.wan?.gateway, '73.162.48.1');
  assert.equal(internetNode.sublabel, '73.162.48.214 · 2.5 GbE');
});

test('parseSatelliteInfoWifi parses JSON and text outputs from /usr/sbin/satelliteinfo wifi', () => {
  const jsonRaw = JSON.stringify([
    {
      mac: 'AA:BB:CC:11:22:33',
      ip: '192.168.1.3',
      model: 'RBS50',
      name: 'Living Room',
      backhaul_type: '5G',
      backhaul_status: 'Good',
      link_rate: '1733 Mbps',
      rssi: '-54',
    },
    {
      mac: 'AA:BB:CC:44:55:66',
      ip: '192.168.1.4',
      model: 'RBS50',
      backhaul_type: 'Wired',
      backhaul_status: 'Good',
      link_rate: 1000,
    },
  ]);

  const parsed = parseSatelliteInfoWifi(jsonRaw);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].mac, 'aa:bb:cc:11:22:33');
  assert.equal(parsed[0].backhaulType, 'wifi');
  assert.equal(parsed[0].backhaulSpeedMbps, 1733);
  assert.equal(parsed[0].signalDbm, -54);
  assert.equal(parsed[0].backhaulStatus, 'Good');
  assert.equal(parsed[1].backhaulType, 'ethernet');
  assert.equal(parsed[1].backhaulSpeedMbps, 1000);
});

test('convertProbeToTelemetry filters tagged CPU switch ports and 0M/0M ghost Wi-Fi stations', () => {
  const cfg: SatelliteConfig = {
    id: 'sat-vlan',
    name: 'Den Satellite',
    host: '192.168.1.5',
    port: 22,
    username: 'root',
    authMethod: 'password',
    pollIntervalSec: 5,
    enabled: true,
  };

  const raw = [
    '===META===',
    'HOST=RBS50-Den',
    'UPTIME=9000.00 10000.00',
    '===SWCONFIG===',
    'VLAN|ports: 0t 1 2 3 4 6t',
    'Port 0:',
    '  link: port:0 link:up speed:1000baseT full-duplex',
    'Port 1:',
    '  link: port:1 link:up speed:1000baseT full-duplex',
    'Port 6:',
    '  link: port:6 link:up speed:1000baseT full-duplex',
    '===WIFI_INFO===',
    'ath1      IEEE 802.11ac  ESSID:"HomeWiFi"',
    '          Mode:Master  Frequency:5.18 GHz',
    '===WIFI===',
    'WIFI_IF=ath1',
    'ADDR               AID CHAN TXRATE RXRATE RSSI MINRSSI MAXRSSI IDLE',
    'aa:aa:aa:aa:aa:01    1   36     0M     0M   30      20      35    0',
    'bb:bb:bb:bb:bb:02    2   36   866M   780M   44      40      48    0',
  ].join('\n');

  const { telemetry } = convertProbeToTelemetry(cfg, raw, null, 1_700_000_000_000);
  // Only physical Port 1 remains (CPU ports 0t and 6t excluded)
  assert.deepEqual(
    telemetry.ports.map((p) => p.id),
    ['port1']
  );
  // Ghost 0M/0M station excluded; real station kept with 5 GHz band
  assert.deepEqual(
    telemetry.clients.map((c) => c.mac),
    ['bb:bb:bb:bb:bb:02']
  );
  assert.equal(telemetry.clients[0].wifiBand, '5 GHz');
});

test('convertProbeToTelemetry filters 7-port QCA8337 satellite switch down to 4 physical LAN ports (1..4)', () => {
  const cfg: SatelliteConfig = {
    id: 'sat-qca7',
    name: 'Garage Satellite',
    host: '192.168.1.6',
    port: 22,
    username: 'root',
    authMethod: 'password',
    pollIntervalSec: 5,
    enabled: true,
  };

  const raw = [
    '===META===',
    'HOST=RBS50-Garage',
    'UPTIME=5000.00 9000.00',
    '===IFACES===',
    'eth0|up|1000|full|100000|50000|0',
    'eth0.1|up|1000|full|100000|50000|0',
    'eth0.10|up|1000|full|20000|10000|0',
    '===SWCONFIG===',
    'Port 0:',
    '  link: port:0 link:up speed:1000baseT full-duplex',
    'Port 1:',
    '  link: port:1 link:up speed:1000baseT full-duplex',
    'Port 2:',
    '  link: port:2 link:down',
    'Port 3:',
    '  link: port:3 link:up speed:1000baseT full-duplex',
    'Port 4:',
    '  link: port:4 link:down',
    'Port 5:',
    '  link: port:5 link:up speed:1000baseT full-duplex',
    'Port 6:',
    '  link: port:6 link:up speed:1000baseT full-duplex',
  ].join('\n');

  const { telemetry } = convertProbeToTelemetry(cfg, raw, null, 1_700_000_000_000);
  assert.equal(telemetry.ports.length, 4);
  assert.deepEqual(
    telemetry.ports.map((p) => p.id),
    ['port1', 'port2', 'port3', 'port4']
  );
  assert.deepEqual(
    telemetry.ports.map((p) => p.label),
    ['LAN 1 (Backhaul)', 'LAN 2', 'LAN 3', 'LAN 4']
  );
});

test('formatWanPing displays <1ms for sub-millisecond latency and getWanPingToneClass tiers colors', () => {
  assert.equal(formatWanPing(undefined), '— ms');
  assert.equal(formatWanPing(0), '<1ms');
  assert.equal(formatWanPing(0.42), '<1ms');
  assert.equal(formatWanPing(0.99), '<1ms');
  assert.equal(formatWanPing(1), '1 ms');
  assert.equal(formatWanPing(14.6), '15 ms');

  assert.equal(getWanPingToneClass(undefined), 'app-text-muted');
  assert.equal(getWanPingToneClass(0.4), 'text-emerald-500');
  assert.equal(getWanPingToneClass(19), 'text-emerald-500');
  assert.equal(getWanPingToneClass(35), 'text-sky-500');
  assert.equal(getWanPingToneClass(75), 'text-amber-500');
  assert.equal(getWanPingToneClass(125), 'text-orange-500');
  assert.equal(getWanPingToneClass(180), 'text-rose-500');
});

test('parseSatelliteInfoWifi normalizes Orbi spaced JSON keys and unit-scales Gbps/Kbps/max rates', () => {
  const raw = JSON.stringify([
    {
      'mac address': 'AA:BB:CC:11:22:33',
      ip: '192.168.1.3',
      'model name': 'RBS50',
      'backhaul conntype': '5G',
      'backhaul status': 'Good',
      'link rate': '1.733 Gbps',
      rssi: '-48',
    },
    {
      mac: 'AA:BB:CC:44:55:66',
      ip: '192.168.1.4',
      backhaul_type: '5G',
      tx_rate: '6 Mbps',
      rx_rate: '1733000 kbps',
    },
    {
      mac: 'AA:BB:CC:77:88:99',
      ip: '192.168.1.5',
      backhaul_type: '5G',
      link_rate: '5G 866Mbps',
    },
  ]);
  const parsed = parseSatelliteInfoWifi(raw);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].backhaulType, 'wifi');
  assert.equal(parsed[0].backhaulSpeedMbps, 1733);
  assert.equal(parsed[0].model, 'RBS50');
  assert.equal(parsed[1].backhaulSpeedMbps, 1733);
  assert.equal(parsed[2].backhaulSpeedMbps, 866);
});

test('convertProbeToTelemetry resolves true Orbi Wi-Fi and Ethernet backhaul negotiation rates', () => {
  const cfg: SatelliteConfig = {
    id: 'sat-orbi-rate',
    name: 'Bedroom Orbi',
    host: '192.168.1.7',
    port: 22,
    username: 'root',
    authMethod: 'password',
    pollIntervalSec: 5,
    enabled: true,
  };

  // Case 1: iwconfig reports idle 6 Mb/s while wlanconfig reports RXRATE 1733.3M
  const wifiIdleIwconfig = [
    '===META===',
    'HOST=RBS50-Bedroom',
    'UPTIME=42000.00 80000.00',
    '===ROUTE===',
    'default via 192.168.1.1 dev br0',
    '192.168.1.1      0x1         0x2         c0:ff:ee:00:00:01     *        br0',
    '===BRIF===',
    'eth0|0x1',
    'ath2|0x2',
    '===IFACES===',
    'eth0|up|1000|full|1000|1000|0|aa:00:00:00:00:01',
    'ath2|up|0|unknown|5000000|1200000|1|aa:00:00:00:00:02',
    '===BRCTL===',
    '  2   c0:ff:ee:00:00:01   no   0.10',
    '===WIFI_INFO===',
    'ath2      IEEE 802.11ac  ESSID:"ORBI_BH"',
    '          Mode:Managed  Frequency:5.745 GHz  Access Point: C0:FF:EE:00:00:02',
    '          Bit Rate:6 Mb/s',
    '===WIFI===',
    'WIFI_IF=ath2',
    'ADDR               AID CHAN TXRATE RXRATE RSSI MINRSSI MAXRSSI IDLE',
    'c0:ff:ee:00:00:02    1  149     6M 1733.3M   45      40      48    0',
  ].join('\n');

  const wifiRes = convertProbeToTelemetry(cfg, wifiIdleIwconfig, null, 1_700_000_000_000);
  assert.equal(wifiRes.telemetry.backhaulType, 'wifi');
  assert.equal(wifiRes.telemetry.backhaulSpeedMbps, 1733);

  // Case 2: Ethernet backhaul without dump_arl prefers actual physical switch port rate (100 MbE) over eth0 CPU RGMII speed (1000)
  const ethNoFdb = [
    '===META===',
    'HOST=RBS50-Office',
    'UPTIME=42000.00 80000.00',
    '===ROUTE===',
    'default via 192.168.1.1 dev br0',
    '192.168.1.1      0x1         0x2         c0:ff:ee:00:00:01     *        br0',
    '===BRIF===',
    'eth0|0x1',
    '===IFACES===',
    'eth0|up|1000|full|2000000|800000|0|bb:00:00:00:00:01',
    '===SWCONFIG===',
    'Port 0:',
    '  link: port:0 link:up speed:1000baseT full-duplex',
    'Port 1:',
    '  link: port:1 link:down',
    'Port 2:',
    '  link: port:2 link:up speed:100baseT txflow rxflow full-duplex',
    '  RxGoodByte : 2500000',
    '  TxByte     : 900000',
    '===BRCTL===',
    '  1   c0:ff:ee:00:00:01   no   0.10',
  ].join('\n');

  const ethRes = convertProbeToTelemetry(cfg, ethNoFdb, null, 1_700_000_000_000);
  assert.equal(ethRes.telemetry.backhaulType, 'ethernet');
  assert.equal(ethRes.telemetry.backhaulIface, 'port2');
  assert.equal(ethRes.telemetry.backhaulSpeedMbps, 100);
  assert.equal(ethRes.telemetry.ports.find((p) => p.id === 'port2')?.duplex, 'full');
});

test('OpenWrt AP 6-port swconfig maps only 3 configured physical ports (including port5) and preserves labels/roles', () => {
  const openwrtOutput = [
    '===META===',
    'HOST=OpenWrt-Office',
    'UPTIME=9000.00 18000.00',
    '===ROUTE===',
    'default via 192.168.1.1 dev br-lan',
    '192.168.1.1      0x1         0x2         c0:ff:ee:00:00:01     *        br-lan',
    '192.168.1.55     0x1         0x2         de:ad:be:ef:00:55     *        br-lan',
    '===BRIF===',
    'eth0|0x1',
    '===IFACES===',
    'eth0|up|1000|full|9000000|4000000|0|aa:bb:cc:00:00:10',
    'wlan0|up|0|unknown|3000000|1500000|1|aa:bb:cc:00:00:11',
    '===SWCONFIG===',
    'Port 0:',
    '  link: port:0 link:up speed:1000baseT full-duplex',
    '  RxGoodByte : 999999',
    '  TxByte     : 888888',
    'Port 1:',
    '  link: port:1 link:up speed:1000baseT full-duplex',
    '  RxGoodByte : 4000000',
    '  TxByte     : 2000000',
    'Port 2:',
    '  link: port:2 link:down',
    '  RxGoodByte : 0',
    '  TxByte     : 0',
    'Port 3:',
    '  link: port:3 link:up speed:100baseT full-duplex',
    '  RxGoodByte : 1200000',
    '  TxByte     : 600000',
    'Port 4:',
    '  link: port:4 link:down',
    '  RxGoodByte : 0',
    '  TxByte     : 0',
    'Port 5:',
    '  link: port:5 link:up speed:2500baseT full-duplex',
    '  RxGoodByte : 8000000',
    '  TxByte     : 5000000',
    'VLAN 1:',
    '  ports: 0t 1 2 3 4 5',
    '===SWITCH_FDB===',
    'Port 5: MAC c0:ff:ee:00:00:01',
    'Port 1: MAC de:ad:be:ef:00:55',
    '===WIFI_INFO===',
    'Interface wlan0',
    '  type AP',
    '===WIFI===',
    'WIFI_IF=wlan0',
    'Station 11:22:33:44:55:66 (on wlan0)',
    '  rx bytes: 150000',
    '  tx bytes: 300000',
    '  signal: -58 dBm',
    '  tx bitrate: 866.7 MBit/s',
    '  rx bitrate: 780.0 MBit/s',
  ].join('\n');

  const cfg: SatelliteConfig = {
    id: 'ap-openwrt',
    name: 'Office OpenWrt AP',
    host: '192.168.1.20',
    port: 22,
    username: 'root',
    authMethod: 'password',
    password: 'secret',
    parentId: 'sat-living',
    ports: [
      { id: 'port5', label: 'Uplink', enabled: true, role: 'backhaul' },
      { id: 'port1', label: 'Workstation', enabled: true, role: 'lan' },
      { id: 'port3', label: 'Printer', enabled: true, role: 'lan' },
    ],
    pollIntervalSec: 5,
    enabled: true,
  };

  assert.equal(validateSatelliteInput(cfg).ok, true);
  const pub = toPublicSatelliteConfig(cfg);
  assert.equal(pub.parentId, 'sat-living');
  assert.equal(pub.ports?.length, 3);
  assert.equal('password' in pub, false);

  const first = convertProbeToTelemetry(cfg, openwrtOutput, null, 1_700_000_000_000);
  // All 6 raw swconfig ports are exposed for UI configuration
  assert.equal(first.discoveredPorts.length, 6);
  assert.equal(first.discoveredPorts.find((p) => p.id === 'port0')?.isCpuPort, true);
  assert.equal(first.discoveredPorts.find((p) => p.id === 'port5')?.speedMbps, 2500);

  // Only the 3 configured ports are emitted in telemetry, preserving order, labels, roles, and port5
  assert.equal(first.telemetry.parentId, 'sat-living');
  assert.equal(first.telemetry.portsConfigured, true);
  assert.deepEqual(
    first.telemetry.ports.map((p) => ({
      id: p.id,
      label: p.label,
      role: p.role,
      speedMbps: p.speedMbps,
    })),
    [
      { id: 'port5', label: 'Uplink', role: 'backhaul', speedMbps: 2500 },
      { id: 'port1', label: 'Workstation', role: 'lan', speedMbps: 1000 },
      { id: 'port3', label: 'Printer', role: 'lan', speedMbps: 100 },
    ]
  );

  // Backhaul is resolved from configured backhaul port5, and wired client on port1 is attributed
  assert.equal(first.telemetry.backhaulType, 'ethernet');
  assert.equal(first.telemetry.backhaulIface, 'port5');
  assert.equal(first.telemetry.backhaulSpeedMbps, 2500);
  assert.equal(
    first.telemetry.clients.find((c) => c.mac === 'de:ad:be:ef:00:55')?.portOrRadio,
    'Workstation'
  );
  assert.equal(
    first.telemetry.clients.some((c) => c.mac === 'c0:ff:ee:00:00:01'),
    false
  );
  assert.equal(
    first.telemetry.clients.find((c) => c.mac === '11:22:33:44:55:66')?.wifiTxMbps,
    867
  );

  // Verify TrafficMonitorEngine preserves configured port5 / custom labels without dropping >= 5 or overwriting to LAN N
  const engine = new TrafficMonitorEngine();
  engine.setSimulatorEnabled(false);
  engine.setSshSatellites([first.telemetry]);
  const snapSat = engine.getSnapshot().topology?.satellites.find((s) => s.id === 'ap-openwrt');
  assert.ok(snapSat);
  assert.equal(snapSat.parentId, 'sat-living');
  assert.deepEqual(
    snapSat.ports.map((p) => ({ id: p.id, label: p.label, role: p.role })),
    [
      { id: 'port5', label: 'Uplink', role: 'backhaul' },
      { id: 'port1', label: 'Workstation', role: 'lan' },
      { id: 'port3', label: 'Printer', role: 'lan' },
    ]
  );
});

test('hasSatelliteParentCycle and validateSatelliteInput reject self-links and circular chains', () => {
  assert.equal(
    validateSatelliteInput({ name: 'Self AP', host: '192.168.1.5', id: 'ap-1', parentId: 'ap-1' }).ok,
    false
  );
  assert.equal(
    validateSatelliteInput({
      name: 'Bad Ports',
      host: '192.168.1.5',
      ports: [{ id: 'port1;rm -rf /', label: 'LAN 1' }],
    }).ok,
    false
  );
  assert.equal(sanitizeSatellitePortsConfig([{ id: 'port1', label: 'A' }, { id: 'port1', label: 'Dup' }]).length, 1);

  const configs = [
    { id: 'sat-a', parentId: 'router' },
    { id: 'sat-b', parentId: 'sat-a' },
    { id: 'sat-c', parentId: 'sat-b' },
  ];
  assert.equal(hasSatelliteParentCycle('sat-a', 'sat-c', configs), true);
  assert.equal(hasSatelliteParentCycle('sat-a', 'sat-b', configs), true);
  assert.equal(hasSatelliteParentCycle('sat-c', 'sat-a', configs), false);
  assert.equal(hasSatelliteParentCycle('sat-d', 'sat-c', configs), false);
});

test('buildTopologyGraph supports chained AP hierarchy and handles cycles safely', () => {
  const client = makeHost({
    ip: '192.168.1.120',
    mac: 'de:ad:be:ef:01:20',
    hostname: 'office-pc',
    vendor: 'Intel',
    rxBps: 500_000,
    txBps: 100_000,
    totalBytes: 1_000_000,
    activeFlows: 2,
    connectionType: 'ethernet',
  });

  const baseSnapshot = makeSnapshot();
  baseSnapshot.hosts = [client];
  baseSnapshot.topology = {
    routerPorts: [],
    routerWanSpeedMbps: 1000,
    routerClients: [],
    satelliteConfigs: [],
    satellites: [
      {
        id: 'sat-a',
        name: 'Living Room Sat',
        host: '192.168.1.2',
        connected: true,
        source: 'ssh',
        lastSeen: Date.now(),
        uptimeSec: 500,
        parentId: 'router',
        backhaulType: 'ethernet',
        backhaulIface: 'port1',
        backhaulSpeedMbps: 2500,
        rxBps: 0,
        txBps: 0,
        rxBytes: 0,
        txBytes: 0,
        ports: [],
        clients: [],
      },
      {
        id: 'ap-b',
        name: 'Office OpenWrt AP',
        host: '192.168.1.20',
        connected: true,
        source: 'ssh',
        lastSeen: Date.now(),
        uptimeSec: 500,
        parentId: 'sat-a',
        backhaulType: 'ethernet',
        backhaulIface: 'port5',
        backhaulSpeedMbps: 1000,
        rxBps: 0,
        txBps: 0,
        rxBytes: 0,
        txBytes: 0,
        ports: [],
        clients: [
          {
            mac: client.mac,
            ip: client.ip,
            connectionType: 'ethernet',
            portOrRadio: 'Workstation',
            linkSpeedMbps: 1000,
            rxBytes: 0,
            txBytes: 0,
            rxBps: 500_000,
            txBps: 100_000,
          },
        ],
      },
    ],
  };

  const graph = buildTopologyGraph(baseSnapshot);
  const satANode = graph.nodes.find((n) => n.id === 'sat:sat-a');
  const apBNode = graph.nodes.find((n) => n.id === 'sat:ap-b');
  const pcNode = graph.nodes.find((n) => n.id === `client:${client.ip}`);
  assert.ok(satANode && apBNode && pcNode);
  assert.equal(satANode.parentId, 'router');
  assert.equal(apBNode.parentId, 'sat:sat-a');
  assert.equal(pcNode.parentId, 'sat:ap-b');
  assert.ok(apBNode.y > satANode.y);
  assert.ok(pcNode.y > apBNode.y);
  assert.ok(graph.edges.some((e) => e.sourceId === 'sat:sat-a' && e.targetId === 'sat:ap-b'));

  // Cycle resilience: force sat-a -> ap-b -> sat-a and ensure buildTopologyGraph terminates cleanly under router
  baseSnapshot.topology.satellites[0].parentId = 'ap-b';
  const cyclicGraph = buildTopologyGraph(baseSnapshot);
  assert.equal(cyclicGraph.nodes.find((n) => n.id === 'sat:sat-a')?.parentId, 'router');
  assert.equal(cyclicGraph.nodes.find((n) => n.id === 'sat:ap-b')?.parentId, 'router');
});

test('parseSatelliteInfoWifi deduplicates repeated entries sharing the same MAC or IP', () => {
  const jsonDupes = JSON.stringify([
    {
      mac: 'AA:BB:CC:11:22:33',
      ip: '192.168.1.3',
      model: 'RBS50',
      backhaul_type: '5G',
      link_rate: '866 Mbps',
    },
    {
      mac: 'aa:bb:cc:11:22:33',
      name: 'Living Room Satellite',
      backhaul_type: '5G',
      backhaul_status: 'Good',
      link_rate: '1733 Mbps',
      rssi: '-49',
    },
    {
      ip: '192.168.1.3',
      backhaul_type: '5G',
      rssi: '-47',
    },
  ]);

  const parsedJson = parseSatelliteInfoWifi(jsonDupes);
  assert.equal(parsedJson.length, 1);
  assert.equal(parsedJson[0].mac, 'aa:bb:cc:11:22:33');
  assert.equal(parsedJson[0].ip, '192.168.1.3');
  assert.equal(parsedJson[0].name, 'Living Room Satellite');
  assert.equal(parsedJson[0].model, 'RBS50');
  assert.equal(parsedJson[0].backhaulSpeedMbps, 1733);
  assert.equal(parsedJson[0].backhaulStatus, 'Good');

  const textDupes = [
    'mac: AA:BB:CC:44:55:66',
    'ip: 192.168.1.4',
    'backhaul_type: 5G',
    'link_rate: 866 Mbps',
    '',
    'mac: aa:bb:cc:44:55:66',
    'model: RBS50',
    'backhaul_type: 5G',
    'backhaul_status: Good',
    'link_rate: 1733 Mbps',
    'rssi: -52',
  ].join('\n');
  const parsedText = parseSatelliteInfoWifi(textDupes);
  assert.equal(parsedText.length, 1);
  assert.equal(parsedText[0].mac, 'aa:bb:cc:44:55:66');
  assert.equal(parsedText[0].ip, '192.168.1.4');
  assert.equal(parsedText[0].model, 'RBS50');
  assert.equal(parsedText[0].backhaulSpeedMbps, 1733);
});

test('TrafficMonitorEngine deduplicates SSH satellites against satelliteinfo by MAC, ARP, and name without merging unrelated APs', () => {
  const probeCfg: SatelliteConfig = {
    id: 'sat-mac-test',
    name: 'Den Satellite',
    host: 'rbs50-den.lan',
    port: 22,
    username: 'root',
    authMethod: 'password',
    pollIntervalSec: 5,
    enabled: true,
  };
  const probeOut = [
    '===META===',
    'HOST=RBS50-Den',
    'UPTIME=12000.00 20000.00',
    '===IFACES===',
    'br0|up|1000|full|500000|200000|0|aa:bb:cc:11:22:33',
    'eth0|up|1000|full|500000|200000|0|aa:bb:cc:11:22:34',
  ].join('\n');
  const probeRes = convertProbeToTelemetry(probeCfg, probeOut, null, 1_750_000_000_000);
  assert.equal(probeRes.telemetry.mac, 'aa:bb:cc:11:22:33');
  assert.ok(probeRes.telemetry.macs?.includes('aa:bb:cc:11:22:34'));

  const engine = new TrafficMonitorEngine();
  engine.setSimulatorEnabled(false);

  const arpMatchedSat = {
    id: 'sat-arp-test',
    name: 'Bedroom Unit',
    host: '192.168.1.80',
    connected: true,
    source: 'ssh' as const,
    lastSeen: 1_750_000_000_000,
    uptimeSec: 1000,
    backhaulType: 'ethernet' as const,
    backhaulIface: 'eth0',
    backhaulSpeedMbps: 1000,
    rxBps: 0,
    txBps: 0,
    rxBytes: 0,
    txBytes: 0,
    ports: [],
    clients: [],
  };
  const nameMatchedSat = {
    id: 'sat-name-test',
    name: 'Kitchen Orbi',
    host: 'kitchen.lan',
    connected: true,
    source: 'ssh' as const,
    lastSeen: 1_750_000_000_000,
    uptimeSec: 1000,
    backhaulType: 'wifi' as const,
    backhaulIface: 'ath2',
    backhaulSpeedMbps: 866,
    rxBps: 0,
    txBps: 0,
    rxBytes: 0,
    txBytes: 0,
    ports: [],
    clients: [],
  };
  const openwrtAp = {
    id: 'ap-openwrt-standalone',
    name: 'Garage OpenWrt',
    host: '192.168.1.20',
    mac: 'de:ad:be:ef:00:20',
    connected: true,
    source: 'ssh' as const,
    lastSeen: 1_750_000_000_000,
    uptimeSec: 1000,
    backhaulType: 'ethernet' as const,
    backhaulIface: 'eth0',
    backhaulSpeedMbps: 1000,
    rxBps: 0,
    txBps: 0,
    rxBytes: 0,
    txBytes: 0,
    ports: [],
    clients: [],
  };

  engine.setSshSatellites([probeRes.telemetry, arpMatchedSat, nameMatchedSat, openwrtAp]);

  const { dashboard } = engine.ingest({
    probeId: 'orbi-main',
    timestamp: 1_750_000_000_000,
    source: 'live',
    iface: { iface: 'eth0', rxBytes: 200_000, txBytes: 50_000 },
    arp: [
      // Maps sat-arp-test's host (192.168.1.80) and satelliteinfo's IP (192.168.1.8) to the same MAC
      { ip: '192.168.1.80', mac: 'aa:bb:cc:44:55:66', device: 'br0' },
      { ip: '192.168.1.8', mac: 'aa:bb:cc:44:55:66', device: 'br0' },
    ],
    satelliteInfo: [
      // Matches sat-mac-test by MAC (no IP provided)
      {
        mac: 'aa:bb:cc:11:22:33',
        model: 'RBS50',
        backhaulType: 'wifi',
        backhaulStatus: 'Good',
        backhaulSpeedMbps: 1733,
      },
      // Matches sat-arp-test via ARP IP <-> MAC
      {
        ip: '192.168.1.8',
        mac: 'aa:bb:cc:44:55:66',
        model: 'RBS50',
        backhaulType: 'wifi',
        backhaulStatus: 'Good',
        backhaulSpeedMbps: 1200,
      },
      // Matches sat-name-test by exact normalized name
      {
        name: 'Kitchen Orbi',
        ip: '192.168.1.9',
        model: 'RBS50',
        backhaulType: 'wifi',
        backhaulStatus: 'Fair',
        backhaulSpeedMbps: 1733,
      },
      // Truly unmatched Orbi satellite (must still surface as router-sat:192.168.1.99)
      {
        ip: '192.168.1.99',
        mac: 'aa:bb:cc:99:99:99',
        name: 'Attic Satellite',
        model: 'RBS50',
        backhaulType: 'wifi',
        backhaulStatus: 'Good',
        backhaulSpeedMbps: 866,
      },
    ],
    flows: [],
  });

  const sats = dashboard.topology?.satellites || [];
  const satIds = sats.map((s) => s.id).sort();
  assert.deepEqual(satIds, [
    'ap-openwrt-standalone',
    'router-sat:192.168.1.99',
    'sat-arp-test',
    'sat-mac-test',
    'sat-name-test',
  ]);

  // Verify backhaul telemetry was merged onto the matched SSH nodes:
  // sat-mac-test (switched ethernet->wifi) & sat-arp-test (ssh speed=0) take satelliteinfo;
  // sat-name-test (already had live SSH wifi rate 866) preserves its live negotiated rate instead of latching to 1733.
  assert.equal(sats.find((s) => s.id === 'sat-mac-test')?.backhaulSpeedMbps, 1733);
  assert.equal(sats.find((s) => s.id === 'sat-arp-test')?.backhaulSpeedMbps, 1200);
  assert.equal(sats.find((s) => s.id === 'sat-name-test')?.backhaulSpeedMbps, 866);
  assert.equal(sats.find((s) => s.id === 'ap-openwrt-standalone')?.backhaulType, 'ethernet');
});

test('Wi-Fi backhaul prefers negotiated RX/TX rates over iwconfig Bit Rate and phyrate max, and omits dBm on Ethernet', () => {
  const cfg: SatelliteConfig = {
    id: 'sat-negotiated',
    name: 'Living Room Orbi',
    host: '192.168.1.5',
    port: 22,
    username: 'root',
    authMethod: 'password',
    pollIntervalSec: 5,
    enabled: true,
  };

  // iwconfig reports radio max capability 1.733 Gb/s and satelliteinfo reports 1733 Mbps,
  // while wlanconfig reports actual negotiated RX 866 / TX 526.5 Mbps.
  const raw = [
    '===META===',
    'HOST=RBS50-Living',
    'UPTIME=12000.00 24000.00',
    '===SATELLITEINFO===',
    JSON.stringify([
      {
        mac: 'aa:00:00:00:00:02',
        ip: '192.168.1.5',
        backhaul_type: '5G',
        link_rate: '1733 Mbps',
        rssi: '-48',
      },
    ]),
    '===ROUTE===',
    'default via 192.168.1.1 dev br0',
    '192.168.1.1      0x1         0x2         c0:ff:ee:00:00:01     *        br0',
    '===BRIF===',
    'ath2|0x1',
    '===IFACES===',
    'ath2|up|0|unknown|5000000|1200000|1|aa:00:00:00:00:02',
    '===BRCTL===',
    '  1   c0:ff:ee:00:00:01   no   0.10',
    '===WIFI_INFO===',
    'ath2      IEEE 802.11ac  ESSID:"ORBI_BH"',
    '          Mode:Managed  Frequency:5.745 GHz  Access Point: C0:FF:EE:00:00:02',
    '          Bit Rate:1.733 Gb/s',
    '===WIFI===',
    'WIFI_IF=ath2',
    'ADDR               AID CHAN TXRATE RXRATE RSSI MINRSSI MAXRSSI IDLE',
    'c0:ff:ee:00:00:02    1  149   526.5M  866.7M   42      40      48    0',
  ].join('\n');

  const res = convertProbeToTelemetry(cfg, raw, null, 1_750_000_000_000);
  assert.equal(res.telemetry.backhaulType, 'wifi');
  assert.equal(res.telemetry.backhaulRxMbps, 867);
  assert.equal(res.telemetry.backhaulTxMbps, 527);
  assert.equal(res.telemetry.backhaulSpeedMbps, 867);

  // parseSatelliteInfoWifi prefers tx_rate/rx_rate over phyrate and drops rssi/signalDbm on wired satellites
  const parsed = parseSatelliteInfoWifi(
    JSON.stringify([
      {
        mac: 'aa:bb:cc:00:00:10',
        backhaul_type: '5G',
        phyrate: '1733 Mbps',
        tx_rate: '526 Mbps',
        rx_rate: '866 Mbps',
        rssi: '-55',
      },
      {
        mac: 'aa:bb:cc:00:00:20',
        backhaul_type: 'Wired',
        link_rate: '1000 Mbps',
        rssi: '-42',
      },
    ])
  );
  assert.equal(parsed[0].backhaulSpeedMbps, 866);
  assert.equal(parsed[0].backhaulRxMbps, 866);
  assert.equal(parsed[0].backhaulTxMbps, 526);
  assert.equal(parsed[0].signalDbm, -55);
  assert.equal(parsed[1].backhaulType, 'ethernet');
  assert.equal(parsed[1].signalDbm, undefined);
});


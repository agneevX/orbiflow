import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPaletteItems, filterPaletteItems } from './commandPalette';
import { DEFAULT_FEATURE_VISIBILITY } from './tablePreferences';
import type { HostSummary } from '../types/telemetry';

function makeHost(overrides: Partial<HostSummary>): HostSummary {
  return {
    ip: '192.168.1.10',
    mac: 'aa:bb:cc:dd:ee:01',
    hostname: 'workstation',
    nameSource: 'dhcp',
    vendor: 'Apple',
    rxBps: 0,
    txBps: 0,
    rxBytes: 0,
    txBytes: 0,
    totalBytes: 0,
    activeFlows: 0,
    topApps: [],
    topServices: [],
    isRandomizedMac: false,
    lastSeen: 1_750_000_000_000,
    ...overrides,
  };
}

test('buildPaletteItems respects feature visibility flags and includes sub-sections', () => {
  const items = buildPaletteItems({
    hosts: [makeHost({ ip: '192.168.1.25', hostname: 'nas-box', vendor: 'Synology' })],
    featureVisibility: {
      ...DEFAULT_FEATURE_VISIBILITY,
      alerts: false,
      agent: false,
    },
    paused: false,
    themeMode: 'auto',
    sidebarCollapsed: false,
    canRunSpeedTest: true,
  });

  assert.equal(items.some((i) => i.id === 'nav-alerts'), false);
  assert.equal(items.some((i) => i.id === 'nav-routers-agent'), false);
  assert.equal(items.some((i) => i.id === 'nav-settings-vlans'), true);
  assert.equal(items.some((i) => i.id === 'action-theme-auto'), true);
  assert.equal(items.some((i) => i.id === 'device-192.168.1.25'), true);
});

test('filterPaletteItems caps default devices and ranks exact/prefix matches first', () => {
  const hosts = Array.from({ length: 12 }, (_, idx) =>
    makeHost({
      ip: `192.168.1.${10 + idx}`,
      hostname: idx === 7 ? 'nas' : `client-${idx}`,
      mac: `aa:bb:cc:00:00:${String(idx).padStart(2, '0')}`,
      vendor: idx === 7 ? 'Synology' : 'Generic',
    })
  );

  const items = buildPaletteItems({
    hosts,
    featureVisibility: DEFAULT_FEATURE_VISIBILITY,
    paused: false,
    themeMode: 'auto',
    sidebarCollapsed: false,
    canRunSpeedTest: true,
  });

  const defaultVisible = filterPaletteItems(items, '');
  assert.equal(defaultVisible.filter((i) => i.group === 'Devices').length, 6);

  const nasMatches = filterPaletteItems(items, 'nas');
  assert.equal(nasMatches[0]?.id, 'device-192.168.1.17');

  const multiToken = filterPaletteItems(items, 'openwrt sat');
  assert.equal(multiToken[0]?.id, 'nav-routers-satellites');

  const themeMatches = filterPaletteItems(items, 'theme light');
  assert.equal(themeMatches[0]?.id, 'action-theme-light');
});

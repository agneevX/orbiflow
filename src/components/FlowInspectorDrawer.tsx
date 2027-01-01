import { useEffect } from 'react';
import { X, Filter } from 'lucide-react';
import type { BandwidthUnit, EnrichedFlow, TimeFormat } from '../types/telemetry';
import type { ThemePalette } from '../lib/themes';
import { formatBandwidth, formatBytes, formatDuration, formatTimestamp } from '../lib/formatters';
import { TechTerm } from './TechTerm';

interface FlowInspectorDrawerProps {
  flow: EnrichedFlow | null;
  unit: BandwidthUnit;
  timeFormat?: TimeFormat;
  theme: ThemePalette;
  onClose: () => void;
  onFilterByHost: (ip: string) => void;
}

export function FlowInspectorDrawer({
  flow,
  unit,
  timeFormat = '12h',
  theme,
  onClose,
  onFilterByHost,
}: FlowInspectorDrawerProps) {
  useEffect(() => {
    if (!flow) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [flow, onClose]);

  if (!flow) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-labelledby="flow-inspector-title"
    >
      <div
        className="drawer-backdrop fixed inset-0 bg-black/40 backdrop-blur-[2px]"
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        className="drawer-panel-right relative z-10 w-full max-w-md app-surface border-l app-border-frame shadow-[var(--shadow-md)] h-full overflow-y-auto p-5 sm:p-6 flex flex-col gap-5"
        style={{ paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom))' }}
      >
        <div className="flex items-start justify-between gap-4 border-b app-border pb-4">
          <div className="min-w-0">
            <p className="text-xs app-text-muted">Connection Details</p>
            <h2
              id="flow-inspector-title"
              className="font-display text-base font-semibold mt-0.5 truncate"
            >
              {flow.app} · {flow.proto}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close connection inspector"
            className="inline-flex items-center justify-center h-9 w-9 rounded-lg app-text-muted app-row-hover shrink-0"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="app-surface-subtle border app-border-frame rounded-[14px] p-3.5">
            <div className="text-xs app-text-muted">Download</div>
            <div
              className="font-display text-lg font-bold tracking-[-0.02em] mt-1 tabular-nums"
              style={{ color: theme.rxColor }}
            >
              {formatBandwidth(flow.rxBps, unit)}
            </div>
            <div className="font-mono text-[11px] app-text-muted mt-1 tabular-nums">
              {formatBytes(flow.rxBytes)} total
            </div>
          </div>

          <div className="app-surface-subtle border app-border-frame rounded-[14px] p-3.5">
            <div className="text-xs app-text-muted">Upload</div>
            <div
              className="font-display text-lg font-bold tracking-[-0.02em] mt-1 tabular-nums"
              style={{ color: theme.txColor }}
            >
              {formatBandwidth(flow.txBps, unit)}
            </div>
            <div className="font-mono text-[11px] app-text-muted mt-1 tabular-nums">
              {formatBytes(flow.txBytes)} total
            </div>
          </div>
        </div>

        <dl className="divide-y app-border text-xs">
          <div className="py-2.5 flex justify-between gap-4">
            <dt className="app-text-muted shrink-0">Local Device</dt>
            <dd className="font-mono text-right tabular-nums break-all">
              {flow.srcHost} ({flow.srcIp}:{flow.sport})
            </dd>
          </div>
          {flow.srcMac && (
            <div className="py-2.5 flex justify-between gap-4">
              <dt className="app-text-muted shrink-0">
                <TechTerm
                  label="Device MAC"
                  tip="Unique hardware address identifying this device's Wi-Fi or Ethernet interface."
                />
              </dt>
              <dd className="font-mono app-text-secondary">{flow.srcMac}</dd>
            </div>
          )}
          <div className="py-2.5 flex justify-between gap-4">
            <dt className="app-text-muted shrink-0">Remote Address</dt>
            <dd className="font-mono text-right tabular-nums">
              {flow.dstIp}:{flow.dport}
            </dd>
          </div>
          <div className="py-2.5 flex justify-between gap-4">
            <dt className="app-text-muted shrink-0">
              {flow.proto === 'ICMP' ? 'Destination' : 'Service / Category'}
            </dt>
            <dd className="text-right app-text-secondary">
              {flow.proto === 'ICMP'
                ? flow.dstService
                : `${flow.dstService} · ${flow.dstCategory}`}
            </dd>
          </div>
          <div className="py-2.5 flex justify-between gap-4">
            <dt className="app-text-muted shrink-0">Reverse DNS</dt>
            <dd className="font-mono text-right app-text-secondary break-all">
              {flow.dstHost && flow.dstHost !== flow.dstIp ? flow.dstHost : 'No PTR record'}
            </dd>
          </div>
          <div className="py-2.5 flex justify-between gap-4">
            <dt className="app-text-muted shrink-0">
              <TechTerm
                label="Connection State"
                tip="Status tracked in the router's nf_conntrack table. ASSURED means traffic has flowed in both directions."
              />
            </dt>
            <dd className="font-mono app-text-secondary">
              {flow.ended ? (
                <span>Ended (was {flow.state})</span>
              ) : (
                <>
                  {flow.state} ·{' '}
                  <TechTerm
                    label={flow.assured ? 'ASSURED' : 'UNASSURED'}
                    tip={
                      flow.assured
                        ? 'Bidirectional traffic has been confirmed by the router.'
                        : 'Only one-way traffic has been seen so far.'
                    }
                  />
                </>
              )}
            </dd>
          </div>
          <div className="py-2.5 flex justify-between gap-4">
            <dt className="app-text-muted shrink-0">
              <TechTerm
                label="Session Timeout (TTL)"
                tip="Time remaining before the router clears this idle session from its connection table."
              />
            </dt>
            <dd className="font-mono app-text-secondary tabular-nums">{formatDuration(flow.ttl)}</dd>
          </div>
          <div className="py-2.5 flex justify-between gap-4">
            <dt className="app-text-muted shrink-0">First / Last Observed</dt>
            <dd className="font-mono app-text-secondary tabular-nums text-right">
              {formatTimestamp(flow.firstSeen, false, false, timeFormat)} /{' '}
              {formatTimestamp(flow.lastSeen, false, false, timeFormat)}
            </dd>
          </div>
        </dl>

        <div className="mt-auto pt-4 border-t app-border flex items-center gap-3">
          <button
            type="button"
            onClick={() => {
              onFilterByHost(flow.srcIp);
              onClose();
            }}
            className="flex-1 inline-flex items-center justify-center gap-2 py-2.5 px-4 rounded-lg app-btn-primary text-xs font-semibold transition-colors"
          >
            <Filter className="h-3.5 w-3.5" aria-hidden="true" />
            Filter All Connections from {flow.srcIp}
          </button>
        </div>
      </div>
    </div>
  );
}

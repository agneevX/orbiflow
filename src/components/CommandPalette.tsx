import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  CornerDownLeft,
  MonitorSmartphone,
  Moon,
  Pause,
  Play,
  Router,
  Search,
  Sliders,
  Sun,
  Monitor,
  Gauge,
  PanelLeft,
  X,
} from 'lucide-react';
import {
  buildPaletteItems,
  filterPaletteItems,
  type PaletteAction,
  type PaletteGroup,
  type PaletteItem,
} from '../lib/commandPalette';
import type { FeatureVisibility, HostSummary } from '../types/telemetry';
import type { ThemeMode } from '../lib/themes';

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  hosts: HostSummary[];
  featureVisibility: FeatureVisibility;
  paused: boolean;
  themeMode: ThemeMode;
  sidebarCollapsed: boolean;
  canRunSpeedTest: boolean;
  onExecute: (action: PaletteAction) => void;
}

const GROUP_ORDER: PaletteGroup[] = ['Pages', 'Devices', 'Actions'];

function getItemIcon(item: PaletteItem) {
  switch (item.action.kind) {
    case 'device':
      return MonitorSmartphone;
    case 'theme':
      return item.action.mode === 'dark' ? Moon : item.action.mode === 'light' ? Sun : Monitor;
    case 'togglePause':
      return item.title.startsWith('Resume') ? Play : Pause;
    case 'toggleSidebar':
      return PanelLeft;
    case 'runSpeedTest':
      return Gauge;
    case 'routers':
      return Router;
    case 'settings':
      return Sliders;
    default:
      return ArrowRight;
  }
}

export function CommandPalette({
  open,
  onClose,
  hosts,
  featureVisibility,
  paused,
  themeMode,
  sidebarCollapsed,
  canRunSpeedTest,
  onExecute,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  const allItems = useMemo(
    () =>
      buildPaletteItems({
        hosts,
        featureVisibility,
        paused,
        themeMode,
        sidebarCollapsed,
        canRunSpeedTest,
      }),
    [hosts, featureVisibility, paused, themeMode, sidebarCollapsed, canRunSpeedTest]
  );

  const filteredItems = useMemo(
    () => filterPaletteItems(allItems, query),
    [allItems, query]
  );

  const grouped = useMemo(() => {
    const map = new Map<PaletteGroup, Array<{ item: PaletteItem; flatIndex: number }>>();
    for (const g of GROUP_ORDER) map.set(g, []);
    filteredItems.forEach((item, flatIndex) => {
      map.get(item.group)?.push({ item, flatIndex });
    });
    return GROUP_ORDER.map((group) => ({ group, entries: map.get(group) || [] })).filter(
      (s) => s.entries.length > 0
    );
  }, [filteredItems]);

  useEffect(() => {
    if (!open) return;
    prevFocusRef.current = document.activeElement as HTMLElement | null;
    setQuery('');
    setActiveIndex(0);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const raf = requestAnimationFrame(() => inputRef.current?.focus());

    return () => {
      cancelAnimationFrame(raf);
      document.body.style.overflow = prevOverflow;
      prevFocusRef.current?.focus?.();
    };
  }, [open]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector(`[data-palette-idx="${activeIndex}"]`);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex, open]);

  if (!open) return null;

  const handleSelect = (item: PaletteItem) => {
    onClose();
    onExecute(item.action);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (filteredItems.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((i) => (i + 1) % filteredItems.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((i) => (i - 1 + filteredItems.length) % filteredItems.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = filteredItems[activeIndex];
      if (target) handleSelect(target);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center px-3 pt-[12vh] sm:pt-[14vh]"
      role="dialog"
      aria-modal="true"
      aria-label="Quick command palette"
      data-testid="command-palette"
    >
      <div
        className="drawer-backdrop fixed inset-0 bg-black/40 backdrop-blur-[4px]"
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        className="palette-panel relative z-10 w-full max-w-[540px] app-surface border app-border-frame rounded-[16px] shadow-[var(--shadow-md)] overflow-hidden flex flex-col max-h-[72vh]"
        onKeyDown={handleKeyDown}
      >
        <div className="flex items-center gap-2.5 px-3.5 h-12 border-b app-border shrink-0">
          <Search className="h-4 w-4 app-text-muted shrink-0" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            data-testid="command-palette-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Jump to page, device, IP, or action..."
            className="flex-1 min-w-0 bg-transparent text-sm focus:outline-none placeholder:text-[var(--text-muted)]"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="Clear search"
              className="p-1 rounded-md app-text-muted app-row-hover"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
          <kbd className="hidden sm:inline-flex items-center px-1.5 py-0.5 text-[10px] font-mono app-text-muted border app-border rounded">
            Esc
          </kbd>
        </div>

        <div ref={listRef} className="overflow-y-auto py-2 px-1.5 flex-1">
          {grouped.length === 0 ? (
            <div className="py-10 px-4 text-center text-xs app-text-muted">
              No matching pages, devices, or actions for &ldquo;{query.trim()}&rdquo;.
            </div>
          ) : (
            grouped.map((section, sIdx) => (
              <div key={section.group} className={sIdx > 0 ? 'mt-2 pt-2 border-t app-border' : ''}>
                <div className="px-2.5 pb-1 text-[11px] font-medium app-text-muted">
                  {section.group}
                </div>
                <div className="space-y-0.5">
                  {section.entries.map(({ item, flatIndex }) => {
                    const Icon = getItemIcon(item);
                    const isActive = flatIndex === activeIndex;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        data-palette-idx={flatIndex}
                        data-testid={`palette-item-${item.id}`}
                        onMouseEnter={() => setActiveIndex(flatIndex)}
                        onClick={() => handleSelect(item)}
                        className={`w-full flex items-center justify-between gap-3 px-2.5 py-2 rounded-lg text-left transition-colors ${
                          isActive ? 'app-nav-active' : 'app-row-hover'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <Icon
                            className={`h-4 w-4 shrink-0 ${
                              isActive ? 'app-accent' : 'app-text-muted'
                            }`}
                            aria-hidden="true"
                          />
                          <div className="min-w-0">
                            <div className="text-[13px] font-medium truncate leading-tight">
                              {item.title}
                            </div>
                            {item.subtitle && (
                              <div className="text-[11px] app-text-muted truncate mt-0.5 leading-tight font-mono">
                                {item.subtitle}
                              </div>
                            )}
                          </div>
                        </div>
                        {isActive && (
                          <CornerDownLeft
                            className="h-3.5 w-3.5 app-text-muted shrink-0"
                            aria-hidden="true"
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>

        <div className="px-3.5 py-2 border-t app-border-frame app-surface-subtle flex items-center justify-between gap-2 text-[11px] app-text-muted shrink-0">
          <span>Use ↑ ↓ to navigate · Enter to select</span>
          <span className="font-mono hidden sm:inline">⌘K / Ctrl+K</span>
        </div>
      </div>
    </div>
  );
}

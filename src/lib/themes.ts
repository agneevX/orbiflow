export type ThemeMode = 'auto' | 'light' | 'dark';

export type ThemeId = 'light' | 'dark';

export interface ThemePalette {
  id: ThemeId;
  label: string;
  isDark: boolean;
  themeColor: string;
  rxColor: string;
  txColor: string;
  rxFillTop: string;
  rxFillBottom: string;
  txFillTop: string;
  txFillBottom: string;
  gridColor: string;
  axisTextColor: string;
  nodeFill: string;
  nodeBorder: string;
  ribbonColors: string[];
}

export const THEMES: Record<ThemeId, ThemePalette> = {
  light: {
    id: 'light',
    label: 'Light',
    isDark: false,
    themeColor: '#f7f8fa',
    rxColor: '#16a34a',
    txColor: '#ea580c',
    rxFillTop: 'rgba(22, 163, 74, 0.16)',
    rxFillBottom: 'rgba(22, 163, 74, 0.01)',
    txFillTop: 'rgba(234, 88, 12, 0.13)',
    txFillBottom: 'rgba(234, 88, 12, 0.01)',
    gridColor: 'rgba(113, 113, 122, 0.15)',
    axisTextColor: '#71717a',
    nodeFill: '#ffffff',
    nodeBorder: '#eaecf0',
    ribbonColors: ['#16a34a', '#2563eb', '#ea580c', '#6366f1', '#d97706', '#0d9488'],
  },
  dark: {
    id: 'dark',
    label: 'Dark',
    isDark: true,
    themeColor: '#141418',
    rxColor: '#22c55e',
    txColor: '#fb923c',
    rxFillTop: 'rgba(34, 197, 94, 0.20)',
    rxFillBottom: 'rgba(34, 197, 94, 0.01)',
    txFillTop: 'rgba(251, 146, 60, 0.16)',
    txFillBottom: 'rgba(251, 146, 60, 0.01)',
    gridColor: 'rgba(161, 161, 170, 0.12)',
    axisTextColor: '#7e7e8a',
    nodeFill: '#151519',
    nodeBorder: '#26262e',
    ribbonColors: ['#22c55e', '#60a5fa', '#fb923c', '#818cf8', '#f59e0b', '#2dd4bf'],
  },
};

export function normalizeThemeMode(raw: string | null | undefined): ThemeMode {
  if (raw === 'dark' || raw === 'light' || raw === 'auto') return raw;
  // Silently migrate any legacy theme palette IDs back to Auto default
  return 'auto';
}

export function resolveEffectiveIsDark(mode: ThemeMode, systemPrefersDark: boolean): boolean {
  if (mode === 'dark') return true;
  if (mode === 'light') return false;
  return systemPrefersDark;
}

export function resolveThemeId(mode: ThemeMode, systemPrefersDark: boolean): ThemeId {
  return resolveEffectiveIsDark(mode, systemPrefersDark) ? 'dark' : 'light';
}

export function getSystemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return true;
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export interface ThemeDocumentLike {
  documentElement: {
    setAttribute(name: string, value: string): void;
    classList: {
      add(token: string): void;
      remove(token: string): void;
    };
  };
  head?: {
    querySelectorAll(selector: string): Iterable<{
      getAttribute(name: string): string | null;
      setAttribute(name: string, value: string): void;
      removeAttribute(name: string): void;
      remove(): void;
    }>;
    querySelector(selector: string): {
      setAttribute(name: string, value: string): void;
    } | null;
    appendChild(node: unknown): unknown;
  } | null;
  createElement(tagName: string): {
    setAttribute(name: string, value: string): void;
    removeAttribute(name: string): void;
    remove(): void;
  };
}

export function syncSafariThemeChrome(theme: ThemePalette, doc: ThemeDocumentLike) {
  const head = doc.head;
  if (!head) return;

  const existingThemeMetas = Array.from(head.querySelectorAll('meta[name="theme-color"]'));
  let activeMeta = existingThemeMetas.find(
    (meta) => meta.getAttribute('data-orbiflow-theme-color') === 'true'
  );

  for (const meta of existingThemeMetas) {
    if (meta !== activeMeta) {
      meta.remove();
    }
  }

  if (!activeMeta) {
    const created = doc.createElement('meta');
    created.setAttribute('name', 'theme-color');
    created.setAttribute('data-orbiflow-theme-color', 'true');
    head.appendChild(created);
    activeMeta = created as typeof existingThemeMetas[number];
  }

  activeMeta.removeAttribute('media');
  activeMeta.setAttribute('content', theme.themeColor);

  const statusBarStyle = theme.isDark ? 'black-translucent' : 'default';
  const existingStatusMeta = head.querySelector(
    'meta[name="apple-mobile-web-app-status-bar-style"]'
  );
  if (existingStatusMeta) {
    existingStatusMeta.setAttribute('content', statusBarStyle);
  } else {
    const createdStatusMeta = doc.createElement('meta');
    createdStatusMeta.setAttribute('name', 'apple-mobile-web-app-status-bar-style');
    createdStatusMeta.setAttribute('content', statusBarStyle);
    head.appendChild(createdStatusMeta);
  }

  const existingMaskIcon = head.querySelector('link[rel="mask-icon"]');
  if (existingMaskIcon) {
    existingMaskIcon.setAttribute('color', theme.rxColor);
  }
}

export function applyThemeToDocument(
  themeId: ThemeId,
  doc: ThemeDocumentLike | undefined = typeof document !== 'undefined' ? document : undefined
) {
  if (!doc) return;
  const theme = THEMES[themeId] || THEMES.dark;
  const root = doc.documentElement;
  root.setAttribute('data-theme', theme.id);
  if (theme.isDark) {
    root.classList.add('dark');
  } else {
    root.classList.remove('dark');
  }
  syncSafariThemeChrome(theme, doc);
}

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_THEME_PAIRS,
  DARK_THEMES,
  LIGHT_THEMES,
  THEMES,
  applyThemeToDocument,
  findAutoThemePair,
  normalizeDarkTheme,
  normalizeLightTheme,
  normalizeThemeMode,
  resolveEffectiveIsDark,
  resolveThemeId,
  type ThemeDocumentLike,
} from './themes';

test('normalizeThemeMode validates auto, dark, and light modes', () => {
  assert.equal(normalizeThemeMode(null), 'auto');
  assert.equal(normalizeThemeMode('unknown'), 'auto');
  assert.equal(normalizeThemeMode('auto'), 'auto');
  assert.equal(normalizeThemeMode('dark'), 'dark');
  assert.equal(normalizeThemeMode('light'), 'light');
});

test('normalizeDarkTheme and normalizeLightTheme enforce dark/light palette separation', () => {
  assert.equal(normalizeDarkTheme('nordic'), 'nord');
  assert.equal(normalizeDarkTheme('dracula-pro'), 'dracula-pro');
  assert.equal(normalizeDarkTheme('daylight'), 'obsidian');
  assert.equal(normalizeLightTheme('daylight'), 'daylight');
  assert.equal(normalizeLightTheme('catppuccin-latte'), 'daylight');
  assert.equal(normalizeLightTheme('tokyo-night'), 'daylight');
});

test('resolveThemeId follows mode (auto/dark/light) and picks the matching palette', () => {
  assert.equal(resolveEffectiveIsDark('auto', true), true);
  assert.equal(resolveEffectiveIsDark('auto', false), false);
  assert.equal(resolveEffectiveIsDark('dark', false), true);
  assert.equal(resolveEffectiveIsDark('light', true), false);

  assert.equal(resolveThemeId('auto', true, 'tokyo-night', 'daylight'), 'tokyo-night');
  assert.equal(resolveThemeId('auto', false, 'tokyo-night', 'daylight'), 'daylight');
  assert.equal(resolveThemeId('dark', false, 'dracula-pro', 'daylight'), 'dracula-pro');
  assert.equal(resolveThemeId('light', true, 'dracula-pro', 'daylight'), 'daylight');
});

test('DARK_THEMES and LIGHT_THEMES keep only Daylight Slate as the sole light theme', () => {
  assert.equal(DARK_THEMES.length + LIGHT_THEMES.length, Object.keys(THEMES).length);
  assert.equal('amber' in THEMES, false);
  assert.equal('catppuccin-latte' in THEMES, false);
  assert.equal('dracula-light' in THEMES, false);
  assert.equal('nord-light' in THEMES, false);
  assert.equal('tokyo-night-day' in THEMES, false);
  assert.equal(normalizeDarkTheme('amber'), 'obsidian');
  assert.ok(THEMES['catppuccin-mocha'].isDark);
  assert.ok(THEMES['dracula-pro'].isDark);
  assert.ok(THEMES['nord'].isDark);
  assert.ok(THEMES['tokyo-night'].isDark);
  assert.deepEqual(
    LIGHT_THEMES.map((t) => t.id),
    ['daylight']
  );
  assert.equal(THEMES.daylight.label, 'Daylight Slate');
  assert.equal(THEMES.daylight.isDark, false);
});

test('AUTO_THEME_PAIRS pairs every dark theme with Daylight Slate', () => {
  assert.equal(AUTO_THEME_PAIRS.length, 5);
  assert.equal(DARK_THEMES.length, 5);
  assert.equal(LIGHT_THEMES.length, 1);
  for (const pair of AUTO_THEME_PAIRS) {
    assert.equal(THEMES[pair.darkThemeId].isDark, true);
    assert.equal(pair.lightThemeId, 'daylight');
    assert.equal(findAutoThemePair(pair.darkThemeId).id, pair.id);
  }
});

test('all six themes expose exact canvas-matching Safari themeColor hex values', () => {
  assert.equal(THEMES.obsidian.themeColor, '#0b0f17');
  assert.equal(THEMES['catppuccin-mocha'].themeColor, '#11111b');
  assert.equal(THEMES['dracula-pro'].themeColor, '#1b1a23');
  assert.equal(THEMES.nord.themeColor, '#242933');
  assert.equal(THEMES['tokyo-night'].themeColor, '#16161e');
  assert.equal(THEMES.daylight.themeColor, '#f4f6f9');
});

test('applyThemeToDocument reconciles Safari theme-color and Apple status-bar metadata across theme switches', () => {
  interface MockMeta {
    attrs: Map<string, string>;
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
    removeAttribute(name: string): void;
    remove(): void;
  }

  const headMetas: MockMeta[] = [];
  const createMockMeta = (initial: Record<string, string> = {}): MockMeta => {
    const attrs = new Map<string, string>(Object.entries(initial));
    const meta: MockMeta = {
      attrs,
      getAttribute: (n) => attrs.get(n) ?? null,
      setAttribute: (n, v) => {
        attrs.set(n, v);
      },
      removeAttribute: (n) => {
        attrs.delete(n);
      },
      remove: () => {
        const idx = headMetas.indexOf(meta);
        if (idx >= 0) headMetas.splice(idx, 1);
      },
    };
    return meta;
  };

  // Seed initial static index.html meta tags (media-scoped dark/light defaults + iOS status bar)
  headMetas.push(
    createMockMeta({ name: 'theme-color', content: '#0b0f17', media: '(prefers-color-scheme: dark)' }),
    createMockMeta({ name: 'theme-color', content: '#f4f6f9', media: '(prefers-color-scheme: light)' }),
    createMockMeta({ name: 'apple-mobile-web-app-status-bar-style', content: 'black-translucent' })
  );

  const rootAttrs = new Map<string, string>();
  const classes = new Set<string>(['dark']);
  const mockDoc: ThemeDocumentLike = {
    documentElement: {
      setAttribute: (n, v) => {
        rootAttrs.set(n, v);
      },
      classList: {
        add: (token) => {
          classes.add(token);
        },
        remove: (token) => {
          classes.delete(token);
        },
      },
    },
    head: {
      querySelectorAll: (selector) => {
        if (selector === 'meta[name="theme-color"]') {
          return headMetas.filter((m) => m.getAttribute('name') === 'theme-color');
        }
        return [];
      },
      querySelector: (selector) => {
        if (selector === 'meta[name="apple-mobile-web-app-status-bar-style"]') {
          return (
            headMetas.find(
              (m) => m.getAttribute('name') === 'apple-mobile-web-app-status-bar-style'
            ) ?? null
          );
        }
        return null;
      },
      appendChild: (node) => {
        headMetas.push(node as MockMeta);
        return node;
      },
    },
    createElement: () => createMockMeta(),
  };

  // Switch to Nord: collapses static media tags into one active unmanaged-media theme-color
  applyThemeToDocument('nord', mockDoc);
  assert.equal(rootAttrs.get('data-theme'), 'nord');
  assert.equal(classes.has('dark'), true);
  let themeMetas = headMetas.filter((m) => m.getAttribute('name') === 'theme-color');
  assert.equal(themeMetas.length, 1);
  assert.equal(themeMetas[0].getAttribute('content'), '#242933');
  assert.equal(themeMetas[0].getAttribute('media'), null);
  let statusMeta = headMetas.find(
    (m) => m.getAttribute('name') === 'apple-mobile-web-app-status-bar-style'
  );
  assert.equal(statusMeta?.getAttribute('content'), 'black-translucent');

  // Switch to Daylight Slate: updates existing active tag and flips iOS status bar to default
  applyThemeToDocument('daylight', mockDoc);
  assert.equal(rootAttrs.get('data-theme'), 'daylight');
  assert.equal(classes.has('dark'), false);
  themeMetas = headMetas.filter((m) => m.getAttribute('name') === 'theme-color');
  assert.equal(themeMetas.length, 1);
  assert.equal(themeMetas[0].getAttribute('content'), '#f4f6f9');
  statusMeta = headMetas.find(
    (m) => m.getAttribute('name') === 'apple-mobile-web-app-status-bar-style'
  );
  assert.equal(statusMeta?.getAttribute('content'), 'default');

  // Switch back to Catppuccin Mocha
  applyThemeToDocument('catppuccin-mocha', mockDoc);
  themeMetas = headMetas.filter((m) => m.getAttribute('name') === 'theme-color');
  assert.equal(themeMetas.length, 1);
  assert.equal(themeMetas[0].getAttribute('content'), '#11111b');
  assert.equal(statusMeta?.getAttribute('content'), 'black-translucent');
});

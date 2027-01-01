import test from 'node:test';
import assert from 'node:assert/strict';
import {
  THEMES,
  applyThemeToDocument,
  normalizeThemeMode,
  resolveEffectiveIsDark,
  resolveThemeId,
  type ThemeDocumentLike,
} from './themes';

test('normalizeThemeMode defaults to auto and migrates legacy theme values', () => {
  assert.equal(normalizeThemeMode(null), 'auto');
  assert.equal(normalizeThemeMode(undefined), 'auto');
  assert.equal(normalizeThemeMode('unknown'), 'auto');
  assert.equal(normalizeThemeMode('obsidian'), 'auto');
  assert.equal(normalizeThemeMode('tokyo-night'), 'auto');
  assert.equal(normalizeThemeMode('auto'), 'auto');
  assert.equal(normalizeThemeMode('dark'), 'dark');
  assert.equal(normalizeThemeMode('light'), 'light');
});

test('THEMES contains strictly default light and dark themes', () => {
  assert.deepEqual(Object.keys(THEMES).sort(), ['dark', 'light']);
  assert.equal(THEMES.light.isDark, false);
  assert.equal(THEMES.dark.isDark, true);
  assert.equal(THEMES.light.themeColor, '#f7f8fa');
  assert.equal(THEMES.dark.themeColor, '#141418');
});

test('resolveThemeId follows mode (auto/dark/light) accurately', () => {
  assert.equal(resolveEffectiveIsDark('auto', true), true);
  assert.equal(resolveEffectiveIsDark('auto', false), false);
  assert.equal(resolveEffectiveIsDark('dark', false), true);
  assert.equal(resolveEffectiveIsDark('light', true), false);

  assert.equal(resolveThemeId('auto', true), 'dark');
  assert.equal(resolveThemeId('auto', false), 'light');
  assert.equal(resolveThemeId('dark', false), 'dark');
  assert.equal(resolveThemeId('light', true), 'light');
});

test('applyThemeToDocument reconciles Safari theme-color and Apple status-bar metadata', () => {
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

  headMetas.push(
    createMockMeta({ name: 'theme-color', content: '#141418', media: '(prefers-color-scheme: dark)' }),
    createMockMeta({ name: 'theme-color', content: '#f7f8fa', media: '(prefers-color-scheme: light)' }),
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

  applyThemeToDocument('light', mockDoc);
  assert.equal(rootAttrs.get('data-theme'), 'light');
  assert.equal(classes.has('dark'), false);
  let themeMetas = headMetas.filter((m) => m.getAttribute('name') === 'theme-color');
  assert.equal(themeMetas.length, 1);
  assert.equal(themeMetas[0].getAttribute('content'), '#f7f8fa');
  assert.equal(themeMetas[0].getAttribute('media'), null);
  let statusMeta = headMetas.find(
    (m) => m.getAttribute('name') === 'apple-mobile-web-app-status-bar-style'
  );
  assert.equal(statusMeta?.getAttribute('content'), 'default');

  applyThemeToDocument('dark', mockDoc);
  assert.equal(rootAttrs.get('data-theme'), 'dark');
  assert.equal(classes.has('dark'), true);
  themeMetas = headMetas.filter((m) => m.getAttribute('name') === 'theme-color');
  assert.equal(themeMetas.length, 1);
  assert.equal(themeMetas[0].getAttribute('content'), '#141418');
  statusMeta = headMetas.find(
    (m) => m.getAttribute('name') === 'apple-mobile-web-app-status-bar-style'
  );
  assert.equal(statusMeta?.getAttribute('content'), 'black-translucent');
});

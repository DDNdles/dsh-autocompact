import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { flattenDictionary, formatPercent, formatTokens } from '../src/client/locale.js';
import { pinUsageDialogToTrigger, syncUsageSavingsDialog } from '../src/client/usage-bridge.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('dsh-autocompact client & manifest', () => {
  it('formats token counts and percentages cleanly', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(842)).toBe('842');
    expect(formatTokens(12460)).toBe('12.5k');
    expect(formatTokens(1_520_000)).toBe('1.52M');
    expect(formatPercent(38.46)).toBe('38.5%');
    expect(formatPercent(-5)).toBe('0%');
  });

  it('ships complete locale dictionaries with matching keys across all 8 languages', async () => {
    const langs = ['zh', 'en', 'ja', 'de', 'es', 'fr', 'pt', 'ru'];
    const enRaw = JSON.parse(await fs.readFile(path.join(ROOT, 'locale/en.json'), 'utf8'));
    const enKeys = Object.keys(flattenDictionary(enRaw)).sort();
    expect(enKeys.length).toBeGreaterThan(20);

    for (const lang of langs) {
      const raw = JSON.parse(await fs.readFile(path.join(ROOT, `locale/${lang}.json`), 'utf8'));
      const keys = Object.keys(flattenDictionary(raw)).sort();
      expect(keys).toEqual(enKeys);
    }
  });

  it('exports valid DSH bundle manifest and built client wrapper', async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.name).toBe('dsh-autocompact');
    expect(pkg.dsh?.bundle?.patch).toBe('./cordis.patch.yml');
    expect(pkg.dsh?.client?.platform).toBe('web');
    expect(pkg.exports['.']).toBe('./dist/host/index.js');
    expect(pkg.exports['./client']).toBe('./dist/client.js');

    const clientBundle = await fs.readFile(path.join(ROOT, 'dist/client.js'), 'utf8');
    expect(clientBundle).toContain('window.__ModuleLoader__.load({id:"dsh-autocompact"');
    expect(clientBundle).not.toContain('sourceMappingURL');
  });

  it('syncs savings into Token Usage dialog idempotently without repeated DOM mutations', () => {
    class MockEl {
      tagName: string;
      className = '';
      textContent = '';
      type = '';
      attrs = new Map<string, string>();
      children: MockEl[] = [];
      parentElement: MockEl | null = null;
      replaceCount = 0;

      constructor(tag: string) {
        this.tagName = tag.toLowerCase();
      }
      setAttribute(k: string, v: string) {
        this.attrs.set(k, v);
      }
      getAttribute(k: string) {
        return this.attrs.get(k) ?? null;
      }
      append(...nodes: MockEl[]) {
        for (const node of nodes) {
          node.parentElement = this;
          this.children.push(node);
        }
      }
      replaceChildren(...nodes: MockEl[]) {
        this.replaceCount += 1;
        this.children = [];
        this.append(...nodes);
      }
      remove() {
        if (!this.parentElement) return;
        this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
        this.parentElement = null;
      }
      addEventListener() {}
      querySelector(selector: string): MockEl | null {
        if (selector === '[data-dac-usage-savings]') {
          return this.children.find((c) => c.attrs.has('data-dac-usage-savings')) ?? null;
        }
        return null;
      }
    }

    const panel = new MockEl('div');
    const usageDl = new MockEl('dl');
    usageDl.setAttribute('data-session-stats-usage', 'true');
    panel.append(usageDl);

    const mockDoc = {
      createElement: (tag: string) => new MockEl(tag),
      querySelector: (selector: string) => {
        if (selector === 'dl[data-session-stats-usage="true"]') return usageDl;
        if (selector.startsWith('[data-dac-usage-savings=')) {
          return panel.children.find((c) => c.attrs.has('data-dac-usage-savings')) ?? null;
        }
        return null;
      },
    } as unknown as Document;

    const t = (key: string) => key;

    const first = syncUsageSavingsDialog({
      sessionId: 'sess-1',
      session: {
        sessionId: 'sess-1',
        netTokensSaved: 12000,
        directTokensReduced: 4000,
        cumulativeInputTokensSaved: 8000,
        savingsRatePct: 35,
        compactionCount: 1,
        pruneCount: 2,
      } as any,
      enabled: true,
      isOpen: true,
      t,
      doc: mockDoc,
    });
    expect(first).toBe(true);

    const injected = panel.children.find((c) => c.attrs.get('data-dac-usage-savings') === 'sess-1');
    expect(injected).toBeDefined();
    expect(injected!.replaceCount).toBe(1);

    // Must NOT render lifetime row or blue detail link button in the frontend dialog
    const allTexts: string[] = [];
    const walk = (node: MockEl) => {
      if (node.textContent) allTexts.push(node.textContent);
      expect(node.tagName).not.toBe('button');
      for (const child of node.children) walk(child);
    };
    walk(injected!);
    expect(allTexts).toContain('usage.saved');
    expect(allTexts).not.toContain('usage.lifetime');
    expect(allTexts).not.toContain('usage.openDetail');

    // Calling again with identical data MUST NOT touch the DOM (prevents MutationObserver infinite loop)
    const second = syncUsageSavingsDialog({
      sessionId: 'sess-1',
      session: {
        sessionId: 'sess-1',
        netTokensSaved: 12000,
        directTokensReduced: 4000,
        cumulativeInputTokensSaved: 8000,
        savingsRatePct: 35,
        compactionCount: 1,
        pruneCount: 2,
      } as any,
      enabled: true,
      isOpen: true,
      t,
      doc: mockDoc,
    });
    expect(second).toBe(false);
    expect(injected!.replaceCount).toBe(1);

    // Closing dialog cleanly removes the injected node and becomes a no-op thereafter
    const closed = syncUsageSavingsDialog({
      sessionId: 'sess-1',
      enabled: true,
      isOpen: false,
      t,
      doc: mockDoc,
    });
    expect(closed).toBe(true);
    expect(panel.children).toHaveLength(1);
    expect(
      syncUsageSavingsDialog({
        sessionId: 'sess-1',
        enabled: true,
        isOpen: false,
        t,
        doc: mockDoc,
      }),
    ).toBe(false);
  });

  it('pins Token Usage dialog to viewport coordinates above its trigger idempotently', () => {
    const attrs = new Map<string, string>();
    const styles = new Map<string, string>();
    const panel = {
      offsetWidth: 320,
      getBoundingClientRect: () => ({ width: 320, height: 220, top: 0, left: 0, right: 320, bottom: 220 }),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      style: {
        getPropertyValue: (k: string) => styles.get(k) ?? '',
        setProperty: (k: string, v: string) => styles.set(k, v),
      },
    } as unknown as HTMLElement;

    const trigger = {
      getBoundingClientRect: () => ({ top: 860, left: 420, width: 160, height: 22, right: 580, bottom: 882 }),
    } as unknown as Element;

    expect(pinUsageDialogToTrigger(panel, trigger, { width: 1280, height: 900 })).toBe(true);
    expect(attrs.get('data-dac-pinned-usage')).toBe('true');
    expect(styles.get('--dac-dialog-bottom')).toBe('48px');
    expect(styles.get('--dac-dialog-left')).toBe('420px');
    expect(styles.get('--dac-dialog-max-h')).toBe('836px');

    // Second call with unchanged geometry does zero writes
    expect(pinUsageDialogToTrigger(panel, trigger, { width: 1280, height: 900 })).toBe(false);

    // Narrow viewport clamps left so dialog never clips off right edge
    expect(pinUsageDialogToTrigger(panel, trigger, { width: 600, height: 900 })).toBe(true);
    expect(styles.get('--dac-dialog-left')).toBe('268px');
  });
});

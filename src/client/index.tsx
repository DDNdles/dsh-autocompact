import React, { useCallback, useEffect, useState } from 'react';
import { Sparkles } from 'lucide-react';
import de from '../../locale/de.json' with { type: 'json' };
import en from '../../locale/en.json' with { type: 'json' };
import es from '../../locale/es.json' with { type: 'json' };
import fr from '../../locale/fr.json' with { type: 'json' };
import ja from '../../locale/ja.json' with { type: 'json' };
import pt from '../../locale/pt.json' with { type: 'json' };
import ru from '../../locale/ru.json' with { type: 'json' };
import zh from '../../locale/zh.json' with { type: 'json' };
import { flattenDictionary } from './locale.js';
import { SavingsPanel } from './panel.js';
import { SavingsPill } from './pill.js';
import { rpc } from './rpc.js';
import { AutocompactSettingsSection } from './settings.js';

export { RemoteCallError, rpc } from './rpc.js';

const NS = 'dsh-autocompact';
const PLUGIN_ID = 'dsh-autocompact';
const TAB_ID = 'dsh-autocompact-panel';
const TAB_KIND = 'dshAutocompactPanel';
const TAB_ADDRESS = 'dsh-autocompact://panel';

export const inject = ['connection', 'locale', 'slots', 'sidebarRight', 'sidebarRightTabs'];

interface StoreState {
  value?: any;
  error: string;
  loading: boolean;
}

class SessionStatsStore {
  state: StoreState = { error: '', loading: false };
  private readonly listeners = new Set<(state: StoreState) => void>();
  private controller: AbortController | undefined;
  private refs = 0;

  constructor(
    readonly ctx: any,
    readonly sessionId: string,
  ) {}

  subscribe(listener: (state: StoreState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  retain(): void {
    this.refs += 1;
    if (!this.controller && this.sessionId) this.start();
  }

  release(): void {
    this.refs = Math.max(0, this.refs - 1);
    if (this.refs === 0) this.stop();
  }

  private publish(state: StoreState): void {
    this.state = state;
    for (const listener of this.listeners) listener(state);
  }

  private start(): void {
    const controller = new AbortController();
    this.controller = controller;
    void this.loop(controller);
  }

  private stop(): void {
    this.controller?.abort();
    this.controller = undefined;
  }

  private async loop(controller: AbortController): Promise<void> {
    let cursor = 0;
    while (!controller.signal.aborted) {
      try {
        const result = await rpc(this.ctx, this.sessionId, 'getSessionStats', {}, controller.signal);
        if (controller.signal.aborted) return;
        cursor = typeof result?.cursor === 'number' ? result.cursor : cursor;
        this.publish({ value: result, error: '', loading: false });
        const next = await rpc(this.ctx, this.sessionId, 'wait', { cursor }, controller.signal);
        if (controller.signal.aborted) return;
        if (typeof next?.cursor === 'number') cursor = next.cursor;
      } catch (cause) {
        if (controller.signal.aborted) return;
        this.publish({
          ...this.state,
          error: cause instanceof Error ? cause.message : String(cause),
          loading: false,
        });
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2500);
          controller.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
      }
    }
  }

  async refresh(): Promise<void> {
    if (!this.sessionId) return;
    try {
      const result = await rpc(this.ctx, this.sessionId, 'getSessionStats', {});
      this.publish({ value: result, error: '', loading: false });
    } catch (cause) {
      this.publish({
        ...this.state,
        error: cause instanceof Error ? cause.message : String(cause),
        loading: false,
      });
    }
  }
}

const stores = new WeakMap<object, Map<string, SessionStatsStore>>();

function getStore(ctx: any, sessionId: string): SessionStatsStore {
  let bySession = stores.get(ctx);
  if (!bySession) {
    bySession = new Map();
    stores.set(ctx, bySession);
  }
  let store = bySession.get(sessionId);
  if (!store) {
    store = new SessionStatsStore(ctx, sessionId);
    bySession.set(sessionId, store);
  }
  return store;
}

function useAutocompactStats(ctx: any, sessionId: string) {
  const [state, setState] = useState<StoreState>({ error: '', loading: Boolean(sessionId) });
  useEffect(() => {
    if (!sessionId) {
      setState({ error: '', loading: false });
      return;
    }
    const store = getStore(ctx, sessionId);
    setState(store.state);
    const unsub = store.subscribe(setState);
    store.retain();
    return () => {
      unsub();
      store.release();
    };
  }, [ctx, sessionId]);
  const store = sessionId ? getStore(ctx, sessionId) : undefined;
  return { ...state, refresh: async () => store?.refresh() };
}

function openSavingsSidebar(ctx: any, sessionId: string) {
  const target = sessionId ? `${TAB_ADDRESS}?session=${encodeURIComponent(sessionId)}` : TAB_ADDRESS;
  if (typeof ctx?.sidebarRight?.openResource === 'function') {
    ctx.sidebarRight.openResource(target, {
      kind: TAB_KIND,
      preferNewPane: false,
    });
  } else if (typeof ctx?.sidebarRight?.openTab === 'function') {
    ctx.sidebarRight.openTab({ id: TAB_ID, kind: TAB_KIND, params: { sessionId } });
  }
}

function DockPillContainer(props: any) {
  const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
  const { value } = useAutocompactStats(props.ctx, sessionId);
  const showPill = value?.settings?.showSavingsPill !== false && value?.settings?.enabled !== false;
  return (
    <SavingsPill
      session={value?.session}
      global={value?.global}
      enabled={showPill}
      t={props.t}
      onOpenPanel={() => openSavingsSidebar(props.ctx, sessionId)}
    />
  );
}

function SidebarTabContainer(props: any) {
  const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
  const { value, loading, error, refresh } = useAutocompactStats(props.ctx, sessionId);

  const onCompactNow = useCallback(
    async (instruction?: string) => {
      await rpc(props.ctx, sessionId, 'compactNow', instruction ? { instruction } : {});
      await refresh();
    },
    [props.ctx, sessionId, refresh],
  );

  const onResetStats = useCallback(async () => {
    await rpc(props.ctx, sessionId, 'resetStats', {});
    await refresh();
  }, [props.ctx, sessionId, refresh]);

  return (
    <SavingsPanel
      sessionId={sessionId}
      session={value?.session}
      global={value?.global}
      algorithm={value?.algorithm}
      loading={loading}
      error={error}
      t={props.t}
      onCompactNow={onCompactNow}
      onResetStats={onResetStats}
      onRefresh={refresh}
    />
  );
}

function SidebarTabTitle(props: any) {
  return (
    <span className="dac-tab-title">
      <Sparkles size={14} style={{ verticalAlign: 'middle', marginRight: 5 }} />
      {props.t('tab.title')}
    </span>
  );
}

const CSS = `
.dac,
.dac-dock,
.dac-panel,
.dac-settings-host {
  --dac-bg: var(--dsw-alias-bg-base, #141416);
  --dac-panel: var(--dsw-alias-markdown-code-block, var(--dsw-alias-bg-layer-1, #19191d));
  --dac-card-bg: var(--dsw-alias-bg-layer-1, #19191d);
  --dac-surface: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-2, #242429));
  --dac-surface-hover: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.08));
  --dac-border: var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.22));
  --dac-text: var(--dsw-alias-label-primary, #f4f4f5);
  --dac-text-subtle: var(--dsw-alias-label-secondary, #a1a1aa);
  --dac-text-subtlest: var(--dsw-alias-label-tertiary, #71717a);
  --dac-success: var(--dsw-alias-state-success-primary, #30a46c);
  --dac-danger: var(--dsw-alias-state-error-primary, #ef4444);
  --dac-accent: var(--dsw-alias-state-business-primary, #4d6bfe);
}
.dac{color:var(--dac-text);font-family:inherit;font-size:13px;line-height:1.45}
:where(.dac button,.dac input,.dac select){font:inherit;color:inherit}
.dac button{cursor:pointer}.dac button:disabled{cursor:default;opacity:.48}
.dac button:focus-visible,.dac input:focus-visible{outline:2px solid var(--dac-accent);outline-offset:2px}
.dac-num{font-variant-numeric:tabular-nums}
.dac-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace}
.dac-dock{display:inline-flex;align-items:center;gap:6px;margin:2px 4px}
.dac-pill{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:9999px;border:.5px solid var(--dac-border);background:var(--dac-card-bg);color:var(--dac-text-subtle);font-size:11.5px;line-height:16px;cursor:pointer;transition:background .15s,border-color .15s,color .15s}
.dac-pill:hover{background:var(--dac-surface-hover);color:var(--dac-text);border-color:var(--dac-accent)}
.dac-pill[data-active=true]{border-color:color-mix(in srgb,var(--dac-success) 45%,var(--dac-border));color:var(--dac-text)}
.dac-pill-icon{color:var(--dac-accent);flex:none}
.dac-pill[data-active=true] .dac-pill-icon{color:var(--dac-success)}
.dac-pill-label{font-weight:500;font-variant-numeric:tabular-nums}
.dac-pill-badge{padding:0 5px;border-radius:9999px;font-size:10.5px;font-weight:600;background:color-mix(in srgb,var(--dac-success) 14%,transparent);color:var(--dac-success);font-variant-numeric:tabular-nums}
.dac-pill-meta{font-size:10.5px;color:var(--dac-text-subtlest)}
.dac-panel{height:100%;overflow:auto;box-sizing:border-box;padding:14px 16px 24px;display:flex;flex-direction:column;gap:14px;background:var(--dac-bg)}
.dac-panel-head{display:flex;align-items:center;justify-content:space-between;gap:10px}
.dac-panel-title{display:flex;align-items:center;gap:8px;min-width:0}
.dac-brand-icon{width:26px;height:26px;display:grid;place-items:center;border-radius:7px;color:var(--dac-accent);background:color-mix(in srgb,var(--dac-accent) 12%,transparent);flex:none}
.dac-panel-title h2{margin:0;font-size:15px;font-weight:620}
.dac-panel-actions{display:flex;gap:6px}
.dac-icon-btn{width:28px;height:28px;display:grid;place-items:center;border:.5px solid var(--dac-border);border-radius:6px;background:transparent;color:var(--dac-text)}
.dac-icon-btn:hover:not(:disabled){background:var(--dac-surface-hover)}
.dac-hero{border:.5px solid color-mix(in srgb,var(--dac-success) 38%,var(--dac-border));border-radius:var(--dsw-radius-lg,10px);padding:14px;background:color-mix(in srgb,var(--dac-success) 7%,var(--dac-card-bg))}
.dac-hero-label{font-size:12px;color:var(--dac-text-subtle);font-weight:500}
.dac-hero-value{display:flex;align-items:baseline;gap:6px;margin-top:4px;font-size:26px;font-weight:700}
.dac-hero-value small{font-size:12px;font-weight:500;color:var(--dac-text-subtle);font-family:inherit}
.dac-hero-rate{font-size:12px;font-weight:600;padding:1px 7px;border-radius:9999px;background:color-mix(in srgb,var(--dac-success) 16%,transparent);color:var(--dac-success)}
.dac-hero-sub{margin-top:6px;font-size:12px;color:var(--dac-text-subtle)}
.dac-metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.dac-metric{border:.5px solid var(--dac-border);border-radius:var(--dsw-radius-md,8px);padding:9px 10px;background:var(--dac-card-bg);display:flex;flex-direction:column;gap:2px}
.dac-metric-label{font-size:11.5px;color:var(--dac-text-subtle)}
.dac-metric-value{font-size:15px;font-weight:620}
.dac-section{display:flex;flex-direction:column;gap:7px}
.dac-section-head{display:flex;align-items:center;justify-content:space-between;font-size:12px;font-weight:600;color:var(--dac-text-subtle)}
.dac-pressure-bar{height:6px;border-radius:9999px;background:var(--dac-surface);overflow:hidden}
.dac-pressure-bar span{display:block;height:100%;border-radius:9999px;background:var(--dac-accent)}
.dac-manual-row{display:flex;gap:6px}
.dac-input{box-sizing:border-box;flex:1;min-width:0;border:.5px solid var(--dac-border);border-radius:var(--dsw-radius-md,8px);background:var(--dac-bg);color:var(--dac-text);padding:6px 10px;font-size:12.5px;outline:none}
.dac-input:focus{border-color:var(--dac-accent)}
.dac-btn{display:inline-flex;align-items:center;justify-content:center;min-height:32px;border:.5px solid var(--dac-border);border-radius:var(--dsw-radius-md,8px);padding:5px 11px;font-size:12.5px;font-weight:500;background:var(--dac-card-bg);color:var(--dac-text)}
.dac-btn-primary{background:var(--dsw-alias-brand-primary,var(--dac-accent));color:var(--dsw-alias-label-primary-foreground,#fff);border-color:transparent}
.dac-memory-pre{margin:0;padding:10px;border:.5px solid var(--dac-border);border-radius:var(--dsw-radius-md,8px);background:var(--dac-panel);white-space:pre-wrap;overflow:auto;max-height:200px;font:11.5px/1.45 ui-monospace,SFMono-Regular,Consolas,monospace}
.dac-event-list{display:flex;flex-direction:column;gap:8px}
.dac-event-row{border:.5px solid var(--dac-border);border-radius:var(--dsw-radius-md,8px);padding:9px 10px;background:var(--dac-card-bg);display:flex;flex-direction:column;gap:5px}
.dac-event-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;font-weight:600}
.dac-event-kind{display:inline-flex;align-items:center;gap:5px}
.dac-event-saved{color:var(--dac-success);font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.dac-event-bar{height:4px;border-radius:9999px;background:color-mix(in srgb,var(--dac-success) 20%,transparent);overflow:hidden}
.dac-event-bar-kept{display:block;height:100%;background:var(--dac-accent)}
.dac-event-meta{display:flex;flex-wrap:wrap;gap:8px;font-size:11px;color:var(--dac-text-subtle)}
.dac-message{padding:9px 11px;border:.5px solid var(--dac-border);border-radius:var(--dsw-radius-md,8px);color:var(--dac-text-subtle);font-size:12.5px}
.dac-message[data-kind=error]{color:var(--dac-danger);border-color:color-mix(in srgb,var(--dac-danger) 40%,var(--dac-border))}
.dac-message[data-kind=success]{color:var(--dac-success);border-color:color-mix(in srgb,var(--dac-success) 40%,var(--dac-border))}
.dac-empty{height:100%;min-height:160px;display:grid;place-items:center;text-align:center;color:var(--dac-text-subtle);padding:24px}
.dac-empty strong{color:var(--dac-text);font-size:14px}
.dac-empty-inline{padding:12px;text-align:center;color:var(--dac-text-subtle);font-size:12px;border:.5px dashed var(--dac-border);border-radius:var(--dsw-radius-md,8px)}
.dac-status{display:inline-flex;align-items:center;gap:5px;white-space:nowrap;font-size:12px;color:var(--dac-text-subtle)}
.dac-status[data-state=completed]{color:var(--dac-success)}
.dac-settings{width:100%;max-width:760px;display:flex;flex-direction:column;gap:14px;color:var(--dac-text)}
.dac-settings-host{height:auto;overflow:visible;background:transparent;padding-bottom:120px}
.dac-settings-head{display:flex;align-items:center;justify-content:space-between;gap:12px}
.dac-settings-head h2{margin:0;font-size:18px;font-weight:600;line-height:26px;color:var(--dac-text)}
.dac-settings-card{border:.5px solid var(--dac-border);border-radius:var(--dsw-radius-xl,12px);background:var(--dac-card-bg);display:flex;flex-direction:column;overflow:visible}
.dac-settings-section-head{padding:14px 16px 10px;border-bottom:.5px solid var(--dac-border)}
.dac-settings-section-head h3{margin:0;font-size:14px;font-weight:600;line-height:20px;color:var(--dac-text)}
.dac-settings-row{display:grid;grid-template-columns:minmax(0,1fr) 260px;align-items:center;gap:20px;padding:14px 16px;border-top:.5px solid var(--dac-border)}
.dac-settings-row:first-child,.dac-settings-section-head + .dac-settings-row{border-top:0}
.dac-settings-row-copy{min-width:0}
.dac-settings-row-label{font-size:14px;font-weight:500;line-height:20px;color:var(--dac-text)}
.dac-settings-row-control{display:flex;align-items:center;justify-content:flex-end;gap:8px;min-width:0;width:100%}
.dac-select-rich{position:relative;width:100%;max-width:260px}
.dac-select-trigger{width:100%;min-height:36px;padding:6px 10px;border:.5px solid var(--dac-border);border-radius:var(--dsw-radius-md,8px);background:var(--dac-bg);color:var(--dac-text);display:flex;align-items:center;justify-content:space-between;gap:8px;text-align:left;transition:border-color .15s,background .15s}
.dac-select-trigger:hover:not(:disabled){background:var(--dac-surface-hover);border-color:var(--dsw-alias-border-l3,var(--dac-border))}
.dac-select-trigger[aria-expanded=true]{border-color:var(--dac-accent)}
.dac-select-trigger-main{display:inline-flex;align-items:center;gap:7px;min-width:0;flex:1}
.dac-select-trigger-icon{flex:none;display:inline-flex;align-items:center;color:var(--dac-text-subtle)}
.dac-select-trigger-label{font-size:13px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dac-select-chevron{flex:none;color:var(--dac-text-subtle);transition:transform .15s}
.dac-select-trigger[aria-expanded=true] .dac-select-chevron{transform:rotate(180deg)}
.dac-select-popover{position:absolute;top:calc(100% + 4px);right:0;width:260px;max-width:min(300px,calc(100vw - 48px));z-index:30;padding:4px;border:.5px solid var(--dac-border);border-radius:var(--dsw-radius-lg,10px);background:var(--dsw-alias-bg-layer-2,var(--dac-card-bg));box-shadow:var(--dsw-elevation-prominent,0 10px 28px rgba(0,0,0,.28));display:flex;flex-direction:column;gap:2px}
.dac-select-popover[hidden]{display:none}
.dac-select-option{width:100%;border:0;border-radius:var(--dsw-radius-md,7px);background:transparent;padding:8px 9px;display:flex;align-items:center;gap:8px;text-align:left;transition:background .12s}
.dac-select-option:hover:not(:disabled){background:var(--dac-surface-hover)}
.dac-select-option.is-active{background:color-mix(in srgb,var(--dac-accent) 10%,transparent)}
.dac-select-option-icon{flex:none;display:inline-flex;color:var(--dac-text-subtle)}
.dac-select-option.is-active .dac-select-option-icon{color:var(--dac-accent)}
.dac-select-option-body{min-width:0;flex:1;display:flex;flex-direction:column}
.dac-select-option-top{display:flex;align-items:center;gap:6px}
.dac-select-option-title{font-size:13px;font-weight:500;line-height:18px;color:var(--dac-text)}
.dac-select-option-check{flex:none;color:var(--dac-accent);display:inline-flex}
.dac-settings-default-tag{display:inline-flex;align-items:center;height:16px;padding:0 5px;border-radius:4px;font-size:10px;font-weight:500;background:var(--dac-surface);color:var(--dac-text-subtle)}
.dac-switch{position:relative;width:38px;height:22px;padding:2px;border:0;border-radius:9999px;background:var(--dsw-alias-fill-tsp-secondary,rgba(128,128,128,.32));display:inline-flex;align-items:center;transition:background .16s ease}
.dac-switch.is-checked{background:var(--dsw-alias-brand-primary,var(--dac-accent))}
.dac-switch-thumb{width:18px;height:18px;border-radius:9999px;background:#ffffff;box-shadow:0 1px 2px rgba(0,0,0,.22);transform:translateX(0);transition:transform .16s ease}
.dac-switch.is-checked .dac-switch-thumb{transform:translateX(16px)}
@media(max-width:640px){.dac-settings-row{grid-template-columns:1fr;gap:10px}.dac-settings-row-control{justify-content:flex-start}.dac-select-rich{max-width:none}.dac-select-popover{left:0;right:auto;width:100%}}
`;

export function apply(ctx: any) {
  ctx.effect(
    () =>
      ctx.locale.register(NS, {
        de: flattenDictionary(de),
        en: flattenDictionary(en),
        es: flattenDictionary(es),
        fr: flattenDictionary(fr),
        ja: flattenDictionary(ja),
        pt: flattenDictionary(pt),
        ru: flattenDictionary(ru),
        zh: flattenDictionary(zh),
      }),
    'dsh-autocompact: locale',
  );
  const t = ctx.locale.bind(NS);

  ctx.effect(() => {
    if (typeof document === 'undefined') return undefined;
    const style = document.createElement('style');
    style.dataset.plugin = PLUGIN_ID;
    style.textContent = CSS;
    document.head.append(style);
    return () => style.remove();
  }, 'dsh-autocompact: styles');

  // Conversation dock pill showing live saved tokens
  ctx.effect(
    () =>
      ctx.slots.inject('conversation.input.dock', () =>
        ctx.slots.register(
          {
            name: 'conversation.input.dock',
            id: 'dsh-autocompact-pill',
            order: 12,
            locale: NS,
            inject: (sessionId?: unknown) => ({
              ctx,
              t,
              ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
            }),
          },
          DockPillContainer,
        ),
      ),
    'dsh-autocompact: input dock pill',
  );

  // Right-sidebar detailed token savings & memory tab
  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        id: TAB_ID,
        kind: TAB_KIND,
        patterns: [`${TAB_ADDRESS}**`],
        priority: 'extension',
        canOpen: (address: string) => typeof address === 'string' && address.startsWith(TAB_ADDRESS),
        title: () => t('tab.title'),
      }),
    'dsh-autocompact: sidebar tab type',
  );

  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.right.pane.tab', () =>
        ctx.slots.register(
          {
            name: 'sidebar.right.pane.tab',
            key: TAB_ID,
            locale: NS,
            inject: (sessionId?: unknown) => ({
              ctx,
              t,
              ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
            }),
          },
          SidebarTabContainer,
        ),
      ),
    'dsh-autocompact: sidebar tab body',
  );

  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.right.pane.tab.title', () =>
        ctx.slots.register(
          {
            name: 'sidebar.right.pane.tab.title',
            key: TAB_ID,
            locale: NS,
            inject: () => ({ t }),
          },
          SidebarTabTitle,
        ),
      ),
    'dsh-autocompact: sidebar tab title',
  );

  // Native DSH Settings section
  ctx.effect(
    () =>
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: PLUGIN_ID,
            order: 28,
            label: () => t('settings.nav'),
            locale: NS,
            inject: () => ({ ctx, t }),
          },
          AutocompactSettingsSection,
        ),
      ),
    'dsh-autocompact: settings section',
  );

  ctx.effect(
    () =>
      ctx.slots.inject('settings.section.icon', () =>
        ctx.slots.register(
          {
            name: 'settings.section.icon',
            id: PLUGIN_ID,
            locale: NS,
          },
          ({ size }: any) => <Sparkles size={size ?? 16} />,
        ),
      ),
    'dsh-autocompact: settings icon',
  );
}

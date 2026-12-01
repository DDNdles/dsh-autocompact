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
.dac-dock{display:inline-flex;align-items:center;gap:6px;margin:2px 4px}
.dac-pill{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,#d4d4d8);background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-secondary,#71717a);font-size:11.5px;line-height:16px;cursor:pointer;transition:background .15s,border-color .15s,color .15s}
.dac-pill:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(58,123,224,.08));color:var(--dsw-alias-label-primary,#18181b);border-color:var(--dsw-alias-state-business-primary,#3A7BE0)}
.dac-pill[data-active=true]{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 45%,var(--dsw-alias-border-l2,#d4d4d8));color:var(--dsw-alias-label-primary,#18181b)}
.dac-pill-icon{color:var(--dsw-alias-state-business-primary,#3A7BE0);flex:none}
.dac-pill[data-active=true] .dac-pill-icon{color:var(--dsw-alias-state-success-primary,#16a34a)}
.dac-pill-label{font-weight:500;font-variant-numeric:tabular-nums}
.dac-pill-badge{padding:0 5px;border-radius:999px;font-size:10.5px;font-weight:600;background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 14%,transparent);color:var(--dsw-alias-state-success-primary,#16a34a);font-variant-numeric:tabular-nums}
.dac-pill-meta{font-size:10.5px;color:var(--dsw-alias-label-tertiary,#a1a1aa)}
.dac-panel{height:100%;overflow:auto;box-sizing:border-box;padding:14px 16px 24px;display:flex;flex-direction:column;gap:14px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);font-size:13px;line-height:1.45}
.dac-panel-head{display:flex;align-items:center;justify-content:space-between;gap:10px}
.dac-panel-title{display:flex;align-items:center;gap:8px;min-width:0}
.dac-panel-title h2{margin:0;font-size:15px;font-weight:620}
.dac-panel-sub{font-size:11px;color:var(--dsw-alias-label-secondary)}
.dac-panel-actions{display:flex;gap:6px}
.dac-icon-btn{width:28px;height:28px;display:grid;place-items:center;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:transparent;color:inherit;cursor:pointer}
.dac-icon-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dac-hero{border:1px solid color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 35%,var(--dsw-alias-border-l2));border-radius:10px;padding:14px;background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 7%,var(--dsw-alias-bg-layer-1))}
.dac-hero-label{font-size:11.5px;color:var(--dsw-alias-label-secondary);font-weight:500}
.dac-hero-value{display:flex;align-items:baseline;gap:6px;margin-top:4px;font-size:26px;font-weight:700;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-variant-numeric:tabular-nums}
.dac-hero-value small{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary);font-family:inherit}
.dac-hero-rate{font-size:12px;font-weight:600;padding:1px 7px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 16%,transparent);color:var(--dsw-alias-state-success-primary,#16a34a)}
.dac-hero-sub{margin-top:6px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.dac-metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.dac-metric{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:9px 10px;background:var(--dsw-alias-bg-layer-1);display:flex;flex-direction:column;gap:2px}
.dac-metric-label{font-size:11px;color:var(--dsw-alias-label-secondary)}
.dac-metric-value{font-size:15px;font-weight:620;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-variant-numeric:tabular-nums}
.dac-section{display:flex;flex-direction:column;gap:7px}
.dac-section-head{display:flex;align-items:center;justify-content:space-between;font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.dac-pressure-bar{height:6px;border-radius:999px;background:var(--dsw-alias-border-l2);overflow:hidden}
.dac-pressure-bar span{display:block;height:100%;border-radius:999px;background:var(--dsw-alias-state-business-primary,#3A7BE0)}
.dac-manual-row{display:flex;gap:6px}
.dac-input,.dac-select{box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);padding:6px 9px;font:inherit;font-size:12.5px}
.dac-input{flex:1;min-width:0}
.dac-btn{border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:6px 11px;font:inherit;font-size:12px;font-weight:500;cursor:pointer;background:var(--dsw-alias-bg-layer-1);color:inherit}
.dac-btn-primary{background:var(--dsw-alias-brand-primary,#3A7BE0);color:#fff;border-color:transparent}
.dac-btn:disabled{opacity:.5;cursor:default}
.dac-memory-pre{margin:0;padding:10px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-markdown-code-block,var(--dsw-alias-bg-layer-1));white-space:pre-wrap;overflow:auto;max-height:200px;font:11.5px/1.45 ui-monospace,SFMono-Regular,Consolas,monospace}
.dac-event-list{display:flex;flex-direction:column;gap:8px}
.dac-event-row{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:9px 10px;background:var(--dsw-alias-bg-layer-1);display:flex;flex-direction:column;gap:5px}
.dac-event-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;font-weight:600}
.dac-event-kind{display:inline-flex;align-items:center;gap:5px}
.dac-event-saved{color:var(--dsw-alias-state-success-primary,#16a34a);font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-variant-numeric:tabular-nums}
.dac-event-bar{height:4px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 22%,transparent);overflow:hidden}
.dac-event-bar-kept{display:block;height:100%;background:var(--dsw-alias-state-business-primary,#3A7BE0)}
.dac-event-meta{display:flex;flex-wrap:wrap;gap:8px;font-size:11px;color:var(--dsw-alias-label-secondary)}
.dac-event-rationale{font-size:11.5px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dac-banner{padding:8px 10px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);font-size:12px}
.dac-banner[data-kind=error]{color:var(--dsw-alias-state-error-primary,#dc2626);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 40%,transparent)}
.dac-empty{height:100%;min-height:160px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;text-align:center;color:var(--dsw-alias-label-secondary)}
.dac-empty-inline{padding:12px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:12px;border:1px dashed var(--dsw-alias-border-l2);border-radius:8px}
.dac-settings{max-width:720px;display:flex;flex-direction:column;gap:14px;color:var(--dsw-alias-label-primary)}
.dac-settings-head h2{margin:0;font-size:18px;font-weight:600}
.dac-settings-head p{margin:4px 0 0;font-size:13px;color:var(--dsw-alias-label-secondary)}
.dac-settings-card{border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1);display:flex;flex-direction:column}
.dac-settings-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:13px 16px;border-top:1px solid var(--dsw-alias-border-l2)}
.dac-settings-row:first-child{border-top:0}
.dac-settings-label{font-size:13.5px;font-weight:500}
.dac-settings-desc{margin-top:2px;font-size:12px;color:var(--dsw-alias-label-secondary)}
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

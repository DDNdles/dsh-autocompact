import React, { useEffect, useState } from 'react';
import de from '../../locale/de.json' with { type: 'json' };
import en from '../../locale/en.json' with { type: 'json' };
import es from '../../locale/es.json' with { type: 'json' };
import fr from '../../locale/fr.json' with { type: 'json' };
import ja from '../../locale/ja.json' with { type: 'json' };
import pt from '../../locale/pt.json' with { type: 'json' };
import ru from '../../locale/ru.json' with { type: 'json' };
import zh from '../../locale/zh.json' with { type: 'json' };
import { flattenDictionary } from './locale.js';
import { rpc } from './rpc.js';
import { UsageDialogBridge } from './usage-bridge.js';

export { RemoteCallError, rpc } from './rpc.js';

const NS = 'dsh-autocompact';
const PLUGIN_ID = 'dsh-autocompact';

export const inject = ['connection', 'locale', 'slots'];

interface StoreState {
  value?: any;
}

class SessionStatsStore {
  state: StoreState = {};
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
        this.publish({ value: result });
        const next = await rpc(this.ctx, this.sessionId, 'wait', { cursor }, controller.signal);
        if (controller.signal.aborted) return;
        if (typeof next?.cursor === 'number') cursor = next.cursor;
      } catch {
        if (controller.signal.aborted) return;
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
  const [state, setState] = useState<StoreState>({});
  useEffect(() => {
    if (!sessionId) {
      setState({});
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
  return state;
}

function ComposerUsageBridgeContainer(props: any) {
  const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
  const { value } = useAutocompactStats(props.ctx, sessionId);
  return <UsageDialogBridge sessionId={sessionId} session={value?.session} enabled t={props.t} />;
}

const CSS = `
.dac-usage-section{margin-top:10px}
.dac-usage-rule{border-top:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));margin-bottom:10px}
.dac-usage-details{color:var(--dsw-alias-label-tertiary,#71717a);display:grid;grid-template-columns:minmax(76px,auto) minmax(0,1fr);gap:6px 16px;margin:0;font-size:12px;line-height:18px}
.dac-usage-details dt,.dac-usage-details dd{min-width:0;margin:0}
.dac-usage-details dd{color:var(--dsw-alias-label-secondary,#52525b);font-variant-numeric:tabular-nums;text-align:right}
.dac-usage-details dd.dac-usage-saved{color:var(--dsw-alias-state-success-primary,#16a34a);font-weight:500}
[data-dac-pinned-usage="true"]{position-anchor:none !important;position-try-fallbacks:none !important;top:auto !important;right:auto !important;bottom:var(--dac-dialog-bottom,44px) !important;left:var(--dac-dialog-left,12px) !important;max-height:var(--dac-dialog-max-h,calc(100dvh - 64px)) !important}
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

  // Headless bridge injecting saved tokens directly into DSH's native Token Usage dialog
  ctx.effect(
    () =>
      ctx.slots.inject('conversation.composer.dock', () =>
        ctx.slots.register(
          {
            name: 'conversation.composer.dock',
            id: 'dsh-autocompact-usage-bridge',
            order: 2,
            locale: NS,
            inject: (sessionId?: unknown) => ({
              ctx,
              t,
              ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
            }),
          },
          ComposerUsageBridgeContainer,
        ),
      ),
    'dsh-autocompact: token usage dialog bridge',
  );
}

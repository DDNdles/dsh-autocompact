import React, { useEffect, useRef } from 'react';
import { formatPercent } from './locale.js';
import type { SessionSavingsSnapshot } from '../host/savings.js';

type Translator = (key: string, params?: Record<string, unknown>) => string;

export interface UsageDialogBridgeProps {
  sessionId: string;
  session?: SessionSavingsSnapshot;
  enabled?: boolean;
  t: Translator;
}

const SECTION_ATTR = 'data-dac-usage-savings';
const SIG_ATTR = 'data-dac-usage-sig';
const PINNED_ATTR = 'data-dac-pinned-usage';

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function formatExactTok(value: number): string {
  return `${Math.max(0, Math.round(value)).toLocaleString()} tok`;
}

function appendRow(
  doc: Document,
  dl: HTMLDListElement,
  label: string,
  value: string,
  accent = false,
): void {
  const dt = doc.createElement('dt');
  dt.textContent = label;
  const dd = doc.createElement('dd');
  dd.textContent = value;
  if (accent) dd.className = 'dac-usage-saved';
  dl.append(dt, dd);
}

export function isOwnedMutationRecord(record: MutationRecord): boolean {
  const target = record.target;
  if (target instanceof Element && target.closest(`[${SECTION_ATTR}]`)) {
    return true;
  }
  if (record.type === 'childList') {
    const nodes = [...Array.from(record.addedNodes), ...Array.from(record.removedNodes)];
    if (
      nodes.length > 0 &&
      nodes.every(
        (node) => node instanceof Element && (node.hasAttribute(SECTION_ATTR) || Boolean(node.closest(`[${SECTION_ATTR}]`))),
      )
    ) {
      return true;
    }
  }
  return false;
}

export interface UsageSavingsSyncInput {
  sessionId: string;
  session?: SessionSavingsSnapshot;
  enabled: boolean;
  isOpen: boolean;
  t: Translator;
  doc?: Document;
}

/**
 * Idempotently synchronizes the auto-compact savings block into DSH's native
 * Token Usage dialog (`dl[data-session-stats-usage="true"]`).
 * Returns `true` only when the DOM was actually mutated.
 */
export function syncUsageSavingsDialog({
  sessionId,
  session,
  enabled,
  isOpen,
  t,
  doc = document,
}: UsageSavingsSyncInput): boolean {
  const removeOwnedSection = (): boolean => {
    if (!sessionId) return false;
    const existing = doc.querySelector(`[${SECTION_ATTR}="${escapeAttrValue(sessionId)}"]`);
    if (!existing) return false;
    existing.remove();
    return true;
  };

  const usageDl = doc.querySelector('dl[data-session-stats-usage="true"]');
  const panel = usageDl?.parentElement;

  if (!enabled || !sessionId || !panel || !isOpen) {
    return removeOwnedSection();
  }

  const netSaved = Math.max(0, Math.round(session?.netTokensSaved ?? 0));
  const directReduced = Math.max(0, Math.round(session?.directTokensReduced ?? 0));
  const compounded = Math.max(0, Math.round(session?.cumulativeInputTokensSaved ?? 0));
  const ratePct = session?.savingsRatePct ?? 0;
  const compactions = session?.compactionCount ?? 0;
  const prunes = session?.pruneCount ?? 0;

  const savedLabel = t('usage.saved');
  const breakdownLabel = t('usage.breakdown');
  const actionsLabel = t('usage.actions');

  const savedText =
    netSaved > 0 && ratePct > 0
      ? `${formatExactTok(netSaved)} (-${formatPercent(ratePct)})`
      : formatExactTok(netSaved);

  const signature = JSON.stringify([
    sessionId,
    savedLabel,
    savedText,
    breakdownLabel,
    directReduced,
    compounded,
    actionsLabel,
    compactions,
    prunes,
  ]);

  let container = panel.querySelector<HTMLDivElement>(`[${SECTION_ATTR}]`);
  if (
    container &&
    container.getAttribute(SECTION_ATTR) === sessionId &&
    container.getAttribute(SIG_ATTR) === signature
  ) {
    return false;
  }

  if (!container) {
    container = doc.createElement('div');
    container.className = 'dac-usage-section';
    panel.append(container);
  }
  container.setAttribute(SECTION_ATTR, sessionId);
  container.setAttribute(SIG_ATTR, signature);

  const rule = doc.createElement('div');
  rule.className = 'dac-usage-rule';
  rule.setAttribute('aria-hidden', 'true');

  const dl = doc.createElement('dl');
  dl.className = 'dac-usage-details';

  appendRow(doc, dl, savedLabel, savedText, netSaved > 0);

  if (directReduced > 0 || compounded > 0) {
    appendRow(
      doc,
      dl,
      breakdownLabel,
      `${directReduced.toLocaleString()} / ${compounded.toLocaleString()} tok`,
    );
  }

  if (compactions > 0 || prunes > 0) {
    appendRow(doc, dl, actionsLabel, `${compactions} / ${prunes}`);
  }

  container.replaceChildren(rule, dl);
  return true;
}

/**
 * Pins the native Token Usage dialog to the viewport coordinates of its sticky
 * trigger pill, avoiding Chromium's CSS Anchor + `position: sticky` scroll drift
 * where the portaled dialog floats upward as the chat transcript scrolls.
 */
export function pinUsageDialogToTrigger(
  panel: HTMLElement,
  trigger: Element,
  viewport?: { width: number; height: number },
): boolean {
  const vw = viewport?.width ?? (typeof window !== 'undefined' ? window.innerWidth : 0);
  const vh = viewport?.height ?? (typeof window !== 'undefined' ? window.innerHeight : 0);
  if (vw <= 0 || vh <= 0) return false;

  const rect = trigger.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;

  const panelRect = panel.getBoundingClientRect();
  const panelW = panelRect.width || panel.offsetWidth || 300;
  const bottomPx = Math.max(12, Math.round(vh - rect.top + 8));
  const maxLeft = Math.max(12, Math.round(vw - panelW - 12));
  const leftPx = Math.max(12, Math.min(Math.round(rect.left), maxLeft));
  const maxHeightPx = Math.max(140, Math.round(rect.top - 24));

  const nextBottom = `${bottomPx}px`;
  const nextLeft = `${leftPx}px`;
  const nextMaxH = `${maxHeightPx}px`;

  let changed = false;
  if (panel.getAttribute(PINNED_ATTR) !== 'true') {
    panel.setAttribute(PINNED_ATTR, 'true');
    changed = true;
  }
  if (panel.style.getPropertyValue('--dac-dialog-bottom') !== nextBottom) {
    panel.style.setProperty('--dac-dialog-bottom', nextBottom);
    changed = true;
  }
  if (panel.style.getPropertyValue('--dac-dialog-left') !== nextLeft) {
    panel.style.setProperty('--dac-dialog-left', nextLeft);
    changed = true;
  }
  if (panel.style.getPropertyValue('--dac-dialog-max-h') !== nextMaxH) {
    panel.style.setProperty('--dac-dialog-max-h', nextMaxH);
    changed = true;
  }
  return changed;
}

/**
 * Headless composer-dock bridge: renders no pill of its own, and injects
 * auto-compaction token savings directly into DSH's native Token Usage dialog
 * (`dl[data-session-stats-usage="true"]`) as a sibling section so React's own
 * children inside `<dl>` are never mutated.
 */
export function UsageDialogBridge({
  sessionId,
  session,
  enabled = true,
  t,
}: UsageDialogBridgeProps) {
  const markerRef = useRef<HTMLSpanElement | null>(null);
  const latestRef = useRef({ sessionId, session, enabled, t });
  const syncTriggerRef = useRef<(() => void) | null>(null);
  latestRef.current = { sessionId, session, enabled, t };

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;

    let disposed = false;
    let syncing = false;
    let rafId: number | null = null;
    let bodyObserving = false;
    let resizeListening = false;
    let observedPanel: HTMLElement | null = null;

    const getDock = (): Element | null => markerRef.current?.closest('[data-composer-dock="true"]') ?? null;

    const getOpenUsageTrigger = (): Element | null => {
      const dock = getDock();
      if (!dock) return null;
      const expandedBtn = dock.querySelector('[data-composer-stat="usage"] button[aria-expanded="true"]');
      return expandedBtn ? expandedBtn.closest('[data-composer-stat="usage"]') ?? expandedBtn : null;
    };

    const bodyObserver = new MutationObserver((records) => {
      if (syncing || disposed) return;
      if (records.every(isOwnedMutationRecord)) return;
      scheduleSync();
    });

    const dockObserver = new MutationObserver(() => {
      if (syncing || disposed) return;
      scheduleSync();
    });

    const resizeObserver =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            if (syncing || disposed) return;
            scheduleSync();
          })
        : null;

    const onWindowResize = () => {
      if (syncing || disposed) return;
      scheduleSync();
    };

    const setActiveTracking = (active: boolean, panel: HTMLElement | null, dock: Element | null) => {
      if (active !== bodyObserving) {
        bodyObserving = active;
        if (active) {
          bodyObserver.observe(document.body, {
            childList: true,
            subtree: true,
          });
        } else {
          bodyObserver.disconnect();
        }
      }

      if (active !== resizeListening && typeof window !== 'undefined') {
        resizeListening = active;
        if (active) {
          window.addEventListener('resize', onWindowResize, { passive: true });
        } else {
          window.removeEventListener('resize', onWindowResize);
        }
      }

      if (resizeObserver) {
        if (!active) {
          if (observedPanel) {
            resizeObserver.disconnect();
            observedPanel = null;
          }
        } else if (panel && panel !== observedPanel) {
          resizeObserver.disconnect();
          observedPanel = panel;
          resizeObserver.observe(panel);
          if (dock) resizeObserver.observe(dock);
        }
      }
    };

    const syncNow = () => {
      if (disposed || syncing) return;
      syncing = true;
      try {
        const current = latestRef.current;
        const dock = getDock();
        const trigger = current.enabled && Boolean(current.sessionId) ? getOpenUsageTrigger() : null;
        const open = Boolean(trigger);
        syncUsageSavingsDialog({
          sessionId: current.sessionId,
          session: current.session,
          enabled: current.enabled,
          isOpen: open,
          t: current.t,
          doc: document,
        });

        const usageDl = open ? document.querySelector('dl[data-session-stats-usage="true"]') : null;
        const panel = usageDl?.parentElement instanceof HTMLElement ? usageDl.parentElement : null;
        setActiveTracking(open, panel, dock);
        if (open && panel && trigger) {
          pinUsageDialogToTrigger(panel, trigger);
        }
      } finally {
        bodyObserver.takeRecords();
        dockObserver.takeRecords();
        syncing = false;
      }
    };

    const scheduleSync = () => {
      if (disposed || rafId !== null) return;
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          syncNow();
        });
      } else {
        syncNow();
      }
    };

    syncTriggerRef.current = syncNow;

    const dock = getDock();
    if (dock) {
      dockObserver.observe(dock, {
        attributes: true,
        attributeFilter: ['aria-expanded'],
        childList: true,
        subtree: true,
      });
    }

    const onDockClick = () => scheduleSync();
    dock?.addEventListener('click', onDockClick, true);

    syncNow();

    return () => {
      disposed = true;
      if (syncTriggerRef.current === syncNow) {
        syncTriggerRef.current = null;
      }
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      dock?.removeEventListener('click', onDockClick, true);
      dockObserver.disconnect();
      setActiveTracking(false, null, null);
      if (sessionId) {
        document.querySelector(`[${SECTION_ATTR}="${escapeAttrValue(sessionId)}"]`)?.remove();
      }
    };
  }, [enabled, sessionId]);

  useEffect(() => {
    syncTriggerRef.current?.();
  }, [
    session?.netTokensSaved,
    session?.directTokensReduced,
    session?.cumulativeInputTokensSaved,
    session?.savingsRatePct,
    session?.compactionCount,
    session?.pruneCount,
    t,
  ]);

  return <span ref={markerRef} style={{ display: 'none' }} data-dac-session={sessionId} />;
}

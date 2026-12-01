import React, { useEffect, useRef } from 'react';
import { formatPercent } from './locale.js';
import type { GlobalSavingsSummary, SessionSavingsSnapshot } from '../host/savings.js';

type Translator = (key: string, params?: Record<string, unknown>) => string;

export interface UsageDialogBridgeProps {
  sessionId: string;
  session?: SessionSavingsSnapshot;
  global?: GlobalSavingsSummary;
  enabled?: boolean;
  t: Translator;
  onOpenPanel: () => void;
}

const SECTION_ATTR = 'data-dac-usage-savings';
const SIG_ATTR = 'data-dac-usage-sig';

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
  global?: GlobalSavingsSummary;
  enabled: boolean;
  isOpen: boolean;
  t: Translator;
  onOpenPanel: () => void;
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
  global,
  enabled,
  isOpen,
  t,
  onOpenPanel,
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
  const lifetimeSaved = Math.max(0, Math.round(global?.totalNetTokensSaved ?? 0));

  const savedLabel = t('usage.saved');
  const breakdownLabel = t('usage.breakdown');
  const actionsLabel = t('usage.actions');
  const lifetimeLabel = t('usage.lifetime');
  const openDetailLabel = t('usage.openDetail');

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
    lifetimeLabel,
    lifetimeSaved,
    openDetailLabel,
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

  if (lifetimeSaved > 0 && lifetimeSaved !== netSaved) {
    appendRow(doc, dl, lifetimeLabel, formatExactTok(lifetimeSaved));
  }

  const footer = doc.createElement('div');
  footer.className = 'dac-usage-footer';
  const detailBtn = doc.createElement('button');
  detailBtn.type = 'button';
  detailBtn.className = 'dac-usage-link';
  detailBtn.textContent = openDetailLabel;
  detailBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    onOpenPanel();
  });
  footer.append(detailBtn);

  container.replaceChildren(rule, dl, footer);
  return true;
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
  global,
  enabled = true,
  t,
  onOpenPanel,
}: UsageDialogBridgeProps) {
  const markerRef = useRef<HTMLSpanElement | null>(null);
  const openPanelRef = useRef(onOpenPanel);
  openPanelRef.current = onOpenPanel;

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;

    let disposed = false;
    let syncing = false;
    let rafId: number | null = null;
    let bodyObserving = false;

    const getDock = (): Element | null => markerRef.current?.closest('[data-composer-dock="true"]') ?? null;

    const isThisSessionDialogOpen = (): boolean => {
      const dock = getDock();
      if (!dock) return false;
      return Boolean(dock.querySelector('[data-composer-stat="usage"] button[aria-expanded="true"]'));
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

    const setBodyObserverActive = (active: boolean) => {
      if (active === bodyObserving) return;
      bodyObserving = active;
      if (active) {
        bodyObserver.observe(document.body, {
          childList: true,
          subtree: true,
        });
      } else {
        bodyObserver.disconnect();
      }
    };

    const syncNow = () => {
      if (disposed || syncing) return;
      syncing = true;
      try {
        const open = enabled && Boolean(sessionId) && isThisSessionDialogOpen();
        setBodyObserverActive(open);
        syncUsageSavingsDialog({
          sessionId,
          session,
          global,
          enabled,
          isOpen: open,
          t,
          onOpenPanel: () => {
            openPanelRef.current();
            const expandedBtn = getDock()?.querySelector<HTMLButtonElement>(
              '[data-composer-stat="usage"] button[aria-expanded="true"]',
            );
            expandedBtn?.click();
          },
          doc: document,
        });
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
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      dock?.removeEventListener('click', onDockClick, true);
      dockObserver.disconnect();
      bodyObserver.disconnect();
      bodyObserving = false;
      if (sessionId) {
        document.querySelector(`[${SECTION_ATTR}="${escapeAttrValue(sessionId)}"]`)?.remove();
      }
    };
  }, [
    enabled,
    sessionId,
    session?.netTokensSaved,
    session?.directTokensReduced,
    session?.cumulativeInputTokensSaved,
    session?.savingsRatePct,
    session?.compactionCount,
    session?.pruneCount,
    global?.totalNetTokensSaved,
    t,
  ]);

  return <span ref={markerRef} style={{ display: 'none' }} data-dac-session={sessionId} />;
}

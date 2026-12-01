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

function formatExactTok(value: number): string {
  return `${Math.max(0, Math.round(value)).toLocaleString()} tok`;
}

function appendRow(dl: HTMLDListElement, label: string, value: string, accent = false): void {
  const dt = document.createElement('dt');
  dt.textContent = label;
  const dd = document.createElement('dd');
  dd.textContent = value;
  if (accent) dd.className = 'dac-usage-saved';
  dl.append(dt, dd);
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

    const removeOwnedSection = () => {
      const existing = document.querySelector(`[${SECTION_ATTR}="${CSS.escape(sessionId)}"]`);
      existing?.remove();
    };

    const isThisSessionDialogOpen = (): boolean => {
      const marker = markerRef.current;
      if (!marker) return false;
      const dock = marker.closest('[data-composer-dock="true"]');
      if (!dock) return false;
      const usageBtn = dock.querySelector('[data-composer-stat="usage"] button[aria-expanded="true"]');
      return Boolean(usageBtn);
    };

    const syncDialog = () => {
      const usageDl = document.querySelector('dl[data-session-stats-usage="true"]');
      const panel = usageDl?.parentElement;

      if (!enabled || !sessionId || !panel || !isThisSessionDialogOpen()) {
        removeOwnedSection();
        return;
      }

      let container = panel.querySelector<HTMLDivElement>(`[${SECTION_ATTR}]`);
      if (!container) {
        container = document.createElement('div');
        container.className = 'dac-usage-section';
        panel.append(container);
      }
      container.setAttribute(SECTION_ATTR, sessionId);

      const rule = document.createElement('div');
      rule.className = 'dac-usage-rule';
      rule.setAttribute('aria-hidden', 'true');

      const dl = document.createElement('dl');
      dl.className = 'dac-usage-details';

      const netSaved = Math.max(0, Math.round(session?.netTokensSaved ?? 0));
      const directReduced = Math.max(0, Math.round(session?.directTokensReduced ?? 0));
      const compounded = Math.max(0, Math.round(session?.cumulativeInputTokensSaved ?? 0));
      const ratePct = session?.savingsRatePct ?? 0;
      const compactions = session?.compactionCount ?? 0;
      const prunes = session?.pruneCount ?? 0;
      const lifetimeSaved = Math.max(0, Math.round(global?.totalNetTokensSaved ?? 0));

      const savedText =
        netSaved > 0 && ratePct > 0
          ? `${formatExactTok(netSaved)} (-${formatPercent(ratePct)})`
          : formatExactTok(netSaved);
      appendRow(dl, t('usage.saved'), savedText, netSaved > 0);

      if (directReduced > 0 || compounded > 0) {
        appendRow(
          dl,
          t('usage.breakdown'),
          `${directReduced.toLocaleString()} / ${compounded.toLocaleString()} tok`,
        );
      }

      if (compactions > 0 || prunes > 0) {
        appendRow(dl, t('usage.actions'), `${compactions} / ${prunes}`);
      }

      if (lifetimeSaved > 0 && lifetimeSaved !== netSaved) {
        appendRow(dl, t('usage.lifetime'), formatExactTok(lifetimeSaved));
      }

      const footer = document.createElement('div');
      footer.className = 'dac-usage-footer';
      const detailBtn = document.createElement('button');
      detailBtn.type = 'button';
      detailBtn.className = 'dac-usage-link';
      detailBtn.textContent = t('usage.openDetail');
      detailBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        openPanelRef.current();
      });
      footer.append(detailBtn);

      container.replaceChildren(rule, dl, footer);
    };

    syncDialog();

    const observer = new MutationObserver(() => {
      syncDialog();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-expanded'],
    });

    return () => {
      observer.disconnect();
      removeOwnedSection();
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

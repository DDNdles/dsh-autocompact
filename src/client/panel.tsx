import React, { useState } from 'react';
import { Layers, RefreshCw, RotateCcw, Scissors, Sparkles } from 'lucide-react';
import { formatPercent, formatTokens } from './locale.js';
import type { CompactionRecord, GlobalSavingsSummary, SessionSavingsSnapshot } from '../host/savings.js';

type Translator = (key: string, params?: Record<string, unknown>) => string;

export interface SavingsPanelProps {
  sessionId: string;
  session?: SessionSavingsSnapshot;
  global?: GlobalSavingsSummary;
  algorithm?: { name: string; version: string };
  loading: boolean;
  error: string;
  t: Translator;
  onCompactNow: (instruction?: string) => Promise<void>;
  onResetStats: () => Promise<void>;
  onRefresh: () => Promise<void>;
}

function triggerLabel(t: Translator, trigger: string): string {
  const key = `trigger.${trigger}`;
  const translated = t(key);
  return translated === key ? trigger : translated;
}

function EventRow({ event, t }: { event: CompactionRecord; t: Translator }) {
  const savedPct =
    event.shadowedTokens > 0
      ? Math.round((event.directTokensReduced / event.shadowedTokens) * 100)
      : 0;
  const timeText = new Date(event.timestampMs).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  return (
    <div className="dac-event-row" data-kind={event.kind}>
      <div className="dac-event-head">
        <span className="dac-event-kind">
          {event.kind === 'prune' ? <Scissors size={12} /> : <Layers size={12} />}
          {triggerLabel(t, event.trigger)}
        </span>
        <span className="dac-event-saved dac-num">
          -{formatTokens(event.directTokensReduced)} ({savedPct}%)
        </span>
      </div>
      <div className="dac-event-bar">
        <span
          className="dac-event-bar-kept"
          style={{
            width: `${Math.max(4, Math.min(100, 100 - savedPct))}%`,
          }}
        />
      </div>
      <div className="dac-event-meta">
        <span className="dac-mono">
          {formatTokens(event.shadowedTokens)} → {formatTokens(event.replacementTokens)}
        </span>
        {event.compoundedInputSaved > 0 && (
          <span>{t('panel.compounded', { tokens: formatTokens(event.compoundedInputSaved) })}</span>
        )}
        {event.auxInputTokens + event.auxOutputTokens > 0 && (
          <span>
            {t('panel.auxCost', {
              tokens: formatTokens(event.auxInputTokens + event.auxOutputTokens),
            })}
          </span>
        )}
        <span>{timeText}</span>
      </div>
    </div>
  );
}

export function SavingsPanel({
  sessionId,
  session,
  global,
  loading,
  error,
  t,
  onCompactNow,
  onResetStats,
  onRefresh,
}: SavingsPanelProps) {
  const [focusNote, setFocusNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const handleCompact = async () => {
    setBusy(true);
    setNotice('');
    try {
      await onCompactNow(focusNote.trim() || undefined);
      setFocusNote('');
      setNotice(t('panel.compactDone'));
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (!sessionId) {
    return (
      <div className="dac dac-panel">
        <div className="dac-empty">
          <strong>{t('panel.noSessionTitle')}</strong>
        </div>
      </div>
    );
  }

  const netSaved = session?.netTokensSaved ?? 0;
  const directReduced = session?.directTokensReduced ?? 0;
  const compounded = session?.cumulativeInputTokensSaved ?? 0;
  const auxSpent = session?.auxTokensSpent ?? 0;
  const ratePct = session?.savingsRatePct ?? 0;
  const lifetimeSaved = global?.totalNetTokensSaved ?? 0;
  const surfaceTokens = session?.currentSurfaceTokens ?? 0;
  const contextWindow = session?.contextWindow ?? 0;
  const pressurePct = contextWindow > 0 ? Math.min(100, Math.round((surfaceTokens / contextWindow) * 100)) : 0;

  return (
    <div className="dac dac-panel">
      <div className="dac-panel-head">
        <div className="dac-panel-title">
          <span className="dac-brand-icon" aria-hidden="true">
            <Sparkles size={14} />
          </span>
          <h2>{t('panel.title')}</h2>
        </div>
        <div className="dac-panel-actions">
          <button
            type="button"
            className="dac-icon-btn"
            onClick={() => void onRefresh()}
            title={t('panel.refresh')}
            aria-label={t('panel.refresh')}
            disabled={loading}
          >
            <RefreshCw size={13} />
          </button>
          <button
            type="button"
            className="dac-icon-btn"
            onClick={() => void onResetStats()}
            title={t('panel.reset')}
            aria-label={t('panel.reset')}
            disabled={busy}
          >
            <RotateCcw size={13} />
          </button>
        </div>
      </div>

      {error && (
        <div className="dac-message" data-kind="error" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div className="dac-message" data-kind="success" role="status">
          {notice}
        </div>
      )}

      <div className="dac-hero">
        <div className="dac-hero-label">{t('panel.netSavedLabel')}</div>
        <div className="dac-hero-value dac-mono dac-num">
          {formatTokens(netSaved)}
          <small>{t('panel.tokensUnit')}</small>
          {ratePct > 0 && <span className="dac-hero-rate">-{formatPercent(ratePct)}</span>}
        </div>
        <div className="dac-hero-sub">
          {t('panel.lifetimeSaved', { tokens: formatTokens(lifetimeSaved) })}
        </div>
      </div>

      <div className="dac-metrics">
        <div className="dac-metric">
          <span className="dac-metric-label">{t('panel.directReduced')}</span>
          <span className="dac-metric-value dac-mono dac-num">{formatTokens(directReduced)}</span>
        </div>
        <div className="dac-metric">
          <span className="dac-metric-label">{t('panel.compoundedSaved')}</span>
          <span className="dac-metric-value dac-mono dac-num">{formatTokens(compounded)}</span>
        </div>
        <div className="dac-metric">
          <span className="dac-metric-label">{t('panel.auxSpent')}</span>
          <span className="dac-metric-value dac-mono dac-num">{formatTokens(auxSpent)}</span>
        </div>
        <div className="dac-metric">
          <span className="dac-metric-label">{t('panel.actionsCount')}</span>
          <span className="dac-metric-value dac-mono dac-num">
            {session?.compactionCount ?? 0} / {session?.pruneCount ?? 0}
          </span>
        </div>
      </div>

      {contextWindow > 0 && (
        <div className="dac-section">
          <div className="dac-section-head">
            <span>{t('panel.contextPressure')}</span>
            <span className="dac-mono dac-num">
              {formatTokens(surfaceTokens)} / {formatTokens(contextWindow)} ({pressurePct}%)
            </span>
          </div>
          <div className="dac-pressure-bar">
            <span style={{ width: `${pressurePct}%` }} />
          </div>
        </div>
      )}

      <div className="dac-section">
        <div className="dac-section-head">
          <span>{t('panel.manualTitle')}</span>
        </div>
        <div className="dac-manual-row">
          <input
            type="text"
            className="dac-input"
            value={focusNote}
            onChange={(e) => setFocusNote(e.target.value)}
            placeholder={t('panel.manualPlaceholder')}
            disabled={busy}
          />
          <button
            type="button"
            className="dac-btn dac-btn-primary"
            onClick={() => void handleCompact()}
            disabled={busy}
          >
            {busy ? t('panel.compacting') : t('panel.compactNow')}
          </button>
        </div>
      </div>

      {session?.memorySummaryPreview && (
        <div className="dac-section">
          <div className="dac-section-head">
            <span>{t('panel.memoryTitle')}</span>
          </div>
          <pre className="dac-memory-pre">{session.memorySummaryPreview}</pre>
        </div>
      )}

      <div className="dac-section">
        <div className="dac-section-head">
          <span>{t('panel.historyTitle')}</span>
          <span className="dac-num">{session?.recentEvents?.length ?? 0}</span>
        </div>
        {!session?.recentEvents || session.recentEvents.length === 0 ? (
          <div className="dac-empty-inline">{t('panel.historyEmpty')}</div>
        ) : (
          <div className="dac-event-list">
            {session.recentEvents.map((ev) => (
              <EventRow key={ev.id} event={ev} t={t} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

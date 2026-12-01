import React from 'react';
import { Sparkles } from 'lucide-react';
import { formatPercent, formatTokens } from './locale.js';

type Translator = (key: string, params?: Record<string, unknown>) => string;

export interface SavingsPillProps {
  session?: {
    netTokensSaved: number;
    directTokensReduced: number;
    cumulativeInputTokensSaved: number;
    auxTokensSpent: number;
    savingsRatePct: number;
    compactionCount: number;
    pruneCount: number;
  };
  global?: {
    totalNetTokensSaved: number;
  };
  enabled?: boolean;
  t: Translator;
  onOpenPanel: () => void;
}

export function SavingsPill({ session, global, enabled = true, t, onOpenPanel }: SavingsPillProps) {
  if (!enabled) return null;
  const saved = session?.netTokensSaved ?? 0;
  const actions = (session?.compactionCount ?? 0) + (session?.pruneCount ?? 0);
  const pct = session?.savingsRatePct ?? 0;
  const hasSavings = saved > 0 || actions > 0;
  const totalGlobal = global?.totalNetTokensSaved ?? 0;

  return (
    <div className="dac-dock">
      <button
        type="button"
        className="dac-pill"
        data-active={hasSavings ? 'true' : 'false'}
        onClick={onOpenPanel}
        title={t('pill.tooltip', {
          session: formatTokens(saved),
          direct: formatTokens(session?.directTokensReduced ?? 0),
          aux: formatTokens(session?.auxTokensSpent ?? 0),
          lifetime: formatTokens(totalGlobal),
        })}
      >
        <Sparkles size={13} className="dac-pill-icon" />
        <span className="dac-pill-label">
          {hasSavings
            ? t('pill.saved', { tokens: formatTokens(saved) })
            : t('pill.ready')}
        </span>
        {hasSavings && pct > 0 && (
          <span className="dac-pill-badge">-{formatPercent(pct)}</span>
        )}
        {actions > 0 && (
          <span className="dac-pill-meta">
            {t('pill.actions', { count: actions })}
          </span>
        )}
      </button>
    </div>
  );
}

import React, { useEffect, useState } from 'react';
import { rpc } from './rpc.js';
import type { AutocompactSettings, AutocompactSettingsPatch } from '../host/settings.js';
import type { CompactionMode } from '../algorithm/contracts.js';

type Translator = (key: string, params?: Record<string, unknown>) => string;

const DEFAULT_CLIENT_SETTINGS: AutocompactSettings = {
  enabled: true,
  mode: 'balanced',
  enableTaskBoundaryDetection: true,
  enableModelTool: true,
  enableToolPruning: true,
  enableMemoryEnhancement: true,
  targetPressureRatio: 0.65,
  minTokensToCompact: 2500,
  showSavingsPill: true,
};

export function AutocompactSettingsSection({ ctx, t }: { ctx: any; t: Translator }) {
  const [settings, setSettings] = useState<AutocompactSettings>(DEFAULT_CLIENT_SETTINGS);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    void rpc(ctx, '', 'getSettings', {}, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted && value) setSettings(value);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      });
    return () => controller.abort();
  }, [ctx]);

  const applyPatch = async (patch: AutocompactSettingsPatch) => {
    setSaving(true);
    setError('');
    try {
      const updated = await rpc(ctx, '', 'updateSettings', { patch });
      if (updated) setSettings(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="dac-settings">
      <div className="dac-settings-head">
        <h2>{t('settings.title')}</h2>
        <p>{t('settings.subtitle')}</p>
      </div>
      {error && <div className="dac-banner" data-kind="error">{error}</div>}
      <div className="dac-settings-card">
        <label className="dac-settings-row">
          <div>
            <div className="dac-settings-label">{t('settings.enabled')}</div>
            <div className="dac-settings-desc">{t('settings.enabledDesc')}</div>
          </div>
          <input
            type="checkbox"
            checked={settings.enabled}
            disabled={saving}
            onChange={(e) => void applyPatch({ enabled: e.target.checked })}
          />
        </label>

        <div className="dac-settings-row">
          <div>
            <div className="dac-settings-label">{t('settings.mode')}</div>
            <div className="dac-settings-desc">{t('settings.modeDesc')}</div>
          </div>
          <select
            className="dac-select"
            value={settings.mode}
            disabled={saving || !settings.enabled}
            onChange={(e) => void applyPatch({ mode: e.target.value as CompactionMode })}
          >
            <option value="conservative">{t('settings.modeConservative')}</option>
            <option value="balanced">{t('settings.modeBalanced')}</option>
            <option value="aggressive">{t('settings.modeAggressive')}</option>
          </select>
        </div>

        <label className="dac-settings-row">
          <div>
            <div className="dac-settings-label">{t('settings.taskBoundary')}</div>
            <div className="dac-settings-desc">{t('settings.taskBoundaryDesc')}</div>
          </div>
          <input
            type="checkbox"
            checked={settings.enableTaskBoundaryDetection}
            disabled={saving || !settings.enabled}
            onChange={(e) => void applyPatch({ enableTaskBoundaryDetection: e.target.checked })}
          />
        </label>

        <label className="dac-settings-row">
          <div>
            <div className="dac-settings-label">{t('settings.modelTool')}</div>
            <div className="dac-settings-desc">{t('settings.modelToolDesc')}</div>
          </div>
          <input
            type="checkbox"
            checked={settings.enableModelTool}
            disabled={saving || !settings.enabled}
            onChange={(e) => void applyPatch({ enableModelTool: e.target.checked })}
          />
        </label>

        <label className="dac-settings-row">
          <div>
            <div className="dac-settings-label">{t('settings.toolPruning')}</div>
            <div className="dac-settings-desc">{t('settings.toolPruningDesc')}</div>
          </div>
          <input
            type="checkbox"
            checked={settings.enableToolPruning}
            disabled={saving || !settings.enabled}
            onChange={(e) => void applyPatch({ enableToolPruning: e.target.checked })}
          />
        </label>

        <label className="dac-settings-row">
          <div>
            <div className="dac-settings-label">{t('settings.memoryEnhancement')}</div>
            <div className="dac-settings-desc">{t('settings.memoryEnhancementDesc')}</div>
          </div>
          <input
            type="checkbox"
            checked={settings.enableMemoryEnhancement}
            disabled={saving || !settings.enabled}
            onChange={(e) => void applyPatch({ enableMemoryEnhancement: e.target.checked })}
          />
        </label>

        <label className="dac-settings-row">
          <div>
            <div className="dac-settings-label">{t('settings.showPill')}</div>
            <div className="dac-settings-desc">{t('settings.showPillDesc')}</div>
          </div>
          <input
            type="checkbox"
            checked={settings.showSavingsPill}
            disabled={saving}
            onChange={(e) => void applyPatch({ showSavingsPill: e.target.checked })}
          />
        </label>
      </div>
    </div>
  );
}

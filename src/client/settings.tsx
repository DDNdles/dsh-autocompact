import React, { useEffect, useState } from 'react';
import { Check } from 'lucide-react';
import { rpc } from './rpc.js';
import type { AutocompactSettings, AutocompactSettingsPatch } from '../host/settings.js';

type Translator = (key: string, params?: Record<string, unknown>) => string;

const DEFAULT_CLIENT_SETTINGS: AutocompactSettings = {
  enabled: true,
  enableRtk: true,
  enableCompactTool: true,
  enableNewTaskReview: true,
  showSavingsPill: true,
};

function ToggleSwitch({
  ariaLabel,
  checked,
  disabled,
  onChange,
}: {
  ariaLabel: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={ariaLabel}
      aria-checked={checked}
      disabled={disabled}
      className={`dac-switch ${checked ? 'is-checked' : ''}`.trim()}
      onClick={() => onChange(!checked)}
    >
      <span className="dac-switch-thumb" />
    </button>
  );
}

function SettingsRow({ label, control }: { label: React.ReactNode; control: React.ReactNode }) {
  return (
    <div className="dac-settings-row">
      <div className="dac-settings-row-copy">
        <div className="dac-settings-row-label">{label}</div>
      </div>
      <div className="dac-settings-row-control">{control}</div>
    </div>
  );
}

export function AutocompactSettingsView({ ctx, t }: { ctx: any; t: Translator }) {
  const [settings, setSettings] = useState<AutocompactSettings>(DEFAULT_CLIENT_SETTINGS);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    void rpc(ctx, '', 'getSettings', {}, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted && value) {
          setSettings({ ...DEFAULT_CLIENT_SETTINGS, ...value });
        }
        if (!controller.signal.aborted) setLoading(false);
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [ctx]);

  const applyPatch = async (patch: AutocompactSettingsPatch) => {
    setSaving(true);
    setError('');
    setSavedNotice(false);
    setSettings((prev) => ({ ...prev, ...patch }));
    try {
      const updated = await rpc(ctx, '', 'updateSettings', { patch });
      if (updated) setSettings({ ...DEFAULT_CLIENT_SETTINGS, ...updated });
      setSavedNotice(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      try {
        const refreshed = await rpc(ctx, '', 'getSettings', {});
        if (refreshed) setSettings({ ...DEFAULT_CLIENT_SETTINGS, ...refreshed });
      } catch {
        // ignore refresh failure
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="dac-settings">
      <div className="dac-settings-head">
        <h2>{t('settings.title')}</h2>
        {savedNotice && (
          <span className="dac-status" data-state="completed" role="status" aria-live="polite">
            <Check size={13} />
            {t('settings.saved')}
          </span>
        )}
      </div>

      {loading && <div className="dac-message">{t('loading')}</div>}
      {error && (
        <div className="dac-message" data-kind="error" role="alert">
          {error}
        </div>
      )}

      <section className="dac-settings-card" aria-label={t('settings.title')}>
        <SettingsRow
          label={t('settings.enabled')}
          control={
            <ToggleSwitch
              ariaLabel={t('settings.enabled')}
              checked={settings.enabled}
              disabled={saving}
              onChange={(checked) => void applyPatch({ enabled: checked })}
            />
          }
        />

        <SettingsRow
          label={t('settings.showPill')}
          control={
            <ToggleSwitch
              ariaLabel={t('settings.showPill')}
              checked={settings.showSavingsPill}
              disabled={saving}
              onChange={(checked) => void applyPatch({ showSavingsPill: checked })}
            />
          }
        />
      </section>

      <section className="dac-settings-card" aria-label={t('settings.featuresTitle')}>
        <div className="dac-settings-section-head">
          <h3>{t('settings.featuresTitle')}</h3>
        </div>

        <SettingsRow
          label={t('settings.rtk')}
          control={
            <ToggleSwitch
              ariaLabel={t('settings.rtk')}
              checked={settings.enableRtk}
              disabled={saving || !settings.enabled}
              onChange={(checked) => void applyPatch({ enableRtk: checked })}
            />
          }
        />

        <SettingsRow
          label={t('settings.compactTool')}
          control={
            <ToggleSwitch
              ariaLabel={t('settings.compactTool')}
              checked={settings.enableCompactTool}
              disabled={saving || !settings.enabled}
              onChange={(checked) => void applyPatch({ enableCompactTool: checked })}
            />
          }
        />

        <SettingsRow
          label={t('settings.newTaskReview')}
          control={
            <ToggleSwitch
              ariaLabel={t('settings.newTaskReview')}
              checked={settings.enableNewTaskReview}
              disabled={saving || !settings.enabled}
              onChange={(checked) => void applyPatch({ enableNewTaskReview: checked })}
            />
          }
        />
      </section>
    </div>
  );
}

/** Mounted in DSH Settings (`settings.section` slot). */
export function AutocompactSettingsSection({ ctx, t }: { ctx: any; t: Translator }) {
  return (
    <div className="dac dac-settings-host">
      <AutocompactSettingsView ctx={ctx} t={t} />
    </div>
  );
}

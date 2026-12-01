import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Gauge, Shield, Zap } from 'lucide-react';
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

const COMPACTION_MODES: readonly CompactionMode[] = ['conservative', 'balanced', 'aggressive'];

interface SelectOption<T extends string> {
  value: T;
  label: string;
  icon: React.ReactNode;
  isDefault?: boolean;
}

function modeIcon(mode: CompactionMode): React.ReactNode {
  if (mode === 'conservative') return <Shield size={15} />;
  if (mode === 'aggressive') return <Zap size={15} />;
  return <Gauge size={15} />;
}

function RichSettingsSelect<T extends string>({
  ariaLabel,
  value,
  options,
  disabled,
  defaultTag,
  onChange,
}: {
  ariaLabel: string;
  value: T;
  options: readonly SelectOption<T>[];
  disabled?: boolean;
  defaultTag?: string;
  onChange: (next: T) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const selected = options.find((opt) => opt.value === value) ?? options[0];

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div className="dac-select-rich" ref={rootRef}>
      <button
        type="button"
        className="dac-select-trigger"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="dac-select-trigger-main">
          <span className="dac-select-trigger-icon" aria-hidden="true">
            {selected?.icon}
          </span>
          <span className="dac-select-trigger-label">{selected?.label}</span>
        </span>
        <ChevronDown size={14} className="dac-select-chevron" aria-hidden="true" />
      </button>
      <div className="dac-select-popover" role="radiogroup" aria-label={ariaLabel} hidden={!open}>
        {options.map((option) => {
          const active = option.value === value;
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={active}
              className={`dac-select-option ${active ? 'is-active' : ''}`.trim()}
              disabled={disabled}
              onClick={() => {
                setOpen(false);
                if (option.value !== value) onChange(option.value);
              }}
            >
              <span className="dac-select-option-icon" aria-hidden="true">
                {option.icon}
              </span>
              <span className="dac-select-option-body">
                <span className="dac-select-option-top">
                  <span className="dac-select-option-title">{option.label}</span>
                  {option.isDefault && defaultTag && (
                    <span className="dac-settings-default-tag">{defaultTag}</span>
                  )}
                </span>
              </span>
              {active && (
                <span className="dac-select-option-check" aria-hidden="true">
                  <Check size={14} />
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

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

function SettingsRow({
  label,
  control,
}: {
  label: React.ReactNode;
  control: React.ReactNode;
}) {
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

  const modeOptions: SelectOption<CompactionMode>[] = COMPACTION_MODES.map((mode) => ({
    value: mode,
    label: t(`settings.mode.${mode}`),
    icon: modeIcon(mode),
    isDefault: mode === 'balanced',
  }));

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
          label={t('settings.mode.title')}
          control={
            <RichSettingsSelect
              ariaLabel={t('settings.mode.title')}
              value={settings.mode}
              options={modeOptions}
              disabled={saving || !settings.enabled}
              defaultTag={t('settings.defaultTag')}
              onChange={(mode) => void applyPatch({ mode })}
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

      <section className="dac-settings-card" aria-label={t('settings.strategyTitle')}>
        <div className="dac-settings-section-head">
          <h3>{t('settings.strategyTitle')}</h3>
        </div>

        <SettingsRow
          label={t('settings.taskBoundary')}
          control={
            <ToggleSwitch
              ariaLabel={t('settings.taskBoundary')}
              checked={settings.enableTaskBoundaryDetection}
              disabled={saving || !settings.enabled}
              onChange={(checked) => void applyPatch({ enableTaskBoundaryDetection: checked })}
            />
          }
        />

        <SettingsRow
          label={t('settings.modelTool')}
          control={
            <ToggleSwitch
              ariaLabel={t('settings.modelTool')}
              checked={settings.enableModelTool}
              disabled={saving || !settings.enabled}
              onChange={(checked) => void applyPatch({ enableModelTool: checked })}
            />
          }
        />

        <SettingsRow
          label={t('settings.toolPruning')}
          control={
            <ToggleSwitch
              ariaLabel={t('settings.toolPruning')}
              checked={settings.enableToolPruning}
              disabled={saving || !settings.enabled}
              onChange={(checked) => void applyPatch({ enableToolPruning: checked })}
            />
          }
        />

        <SettingsRow
          label={t('settings.memoryEnhancement')}
          control={
            <ToggleSwitch
              ariaLabel={t('settings.memoryEnhancement')}
              checked={settings.enableMemoryEnhancement}
              disabled={saving || !settings.enabled}
              onChange={(checked) => void applyPatch({ enableMemoryEnhancement: checked })}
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

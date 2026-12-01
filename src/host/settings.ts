import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_ALGORITHM_CONFIG,
  type AlgorithmConfig,
  type CompactionMode,
} from '../algorithm/contracts.js';

export interface AutocompactSettings extends AlgorithmConfig {
  showSavingsPill: boolean;
}

export type AutocompactSettingsPatch = Partial<AutocompactSettings>;

export const DEFAULT_SETTINGS: Readonly<AutocompactSettings> = Object.freeze({
  ...DEFAULT_ALGORITHM_CONFIG,
  showSavingsPill: true,
});

const VALID_MODES = new Set<CompactionMode>(['conservative', 'balanced', 'aggressive']);

export function normalizeSettings(raw: unknown): AutocompactSettings {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const mode =
    typeof input.mode === 'string' && VALID_MODES.has(input.mode as CompactionMode)
      ? (input.mode as CompactionMode)
      : DEFAULT_SETTINGS.mode;
  const targetPressureRatio =
    typeof input.targetPressureRatio === 'number' &&
    Number.isFinite(input.targetPressureRatio) &&
    input.targetPressureRatio >= 0.25 &&
    input.targetPressureRatio <= 0.95
      ? input.targetPressureRatio
      : DEFAULT_SETTINGS.targetPressureRatio;
  const minTokensToCompact =
    typeof input.minTokensToCompact === 'number' &&
    Number.isFinite(input.minTokensToCompact) &&
    input.minTokensToCompact >= 500 &&
    input.minTokensToCompact <= 100000
      ? Math.round(input.minTokensToCompact)
      : DEFAULT_SETTINGS.minTokensToCompact;

  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : DEFAULT_SETTINGS.enabled,
    mode,
    enableTaskBoundaryDetection:
      typeof input.enableTaskBoundaryDetection === 'boolean'
        ? input.enableTaskBoundaryDetection
        : DEFAULT_SETTINGS.enableTaskBoundaryDetection,
    enableModelTool:
      typeof input.enableModelTool === 'boolean'
        ? input.enableModelTool
        : DEFAULT_SETTINGS.enableModelTool,
    enableToolPruning:
      typeof input.enableToolPruning === 'boolean'
        ? input.enableToolPruning
        : DEFAULT_SETTINGS.enableToolPruning,
    enableMemoryEnhancement:
      typeof input.enableMemoryEnhancement === 'boolean'
        ? input.enableMemoryEnhancement
        : DEFAULT_SETTINGS.enableMemoryEnhancement,
    targetPressureRatio,
    minTokensToCompact,
    showSavingsPill:
      typeof input.showSavingsPill === 'boolean'
        ? input.showSavingsPill
        : DEFAULT_SETTINGS.showSavingsPill,
  };
}

export class SettingsStore {
  private current: AutocompactSettings = { ...DEFAULT_SETTINGS };
  private readonly filePath: string;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'settings.json');
  }

  get(): AutocompactSettings {
    return { ...this.current };
  }

  async load(): Promise<AutocompactSettings> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      this.current = normalizeSettings(JSON.parse(raw));
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
      this.current = { ...DEFAULT_SETTINGS };
    }
    return this.get();
  }

  async update(patch: AutocompactSettingsPatch): Promise<AutocompactSettings> {
    this.current = normalizeSettings({ ...this.current, ...patch });
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(tmp, `${JSON.stringify(this.current, null, 2)}\n`, 'utf8');
    await fs.rename(tmp, this.filePath);
    return this.get();
  }
}

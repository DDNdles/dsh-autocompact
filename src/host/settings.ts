import fs from 'node:fs/promises';
import path from 'node:path';

export interface AutocompactSettings {
  enabled: boolean;
  enableRtk: boolean;
  enableCompactTool: boolean;
  enableNewTaskReview: boolean;
  showSavingsPill: boolean;
}

export type AutocompactSettingsPatch = Partial<AutocompactSettings>;

export const DEFAULT_SETTINGS: Readonly<AutocompactSettings> = Object.freeze({
  enabled: true,
  enableRtk: true,
  enableCompactTool: true,
  enableNewTaskReview: true,
  showSavingsPill: true,
});

function readBool(input: Record<string, unknown>, keys: readonly string[], fallback: boolean): boolean {
  for (const key of keys) {
    if (typeof input[key] === 'boolean') return input[key] as boolean;
  }
  return fallback;
}

export function normalizeSettings(raw: unknown): AutocompactSettings {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    enabled: readBool(input, ['enabled'], DEFAULT_SETTINGS.enabled),
    enableRtk: readBool(input, ['enableRtk', 'enableToolPruning'], DEFAULT_SETTINGS.enableRtk),
    enableCompactTool: readBool(input, ['enableCompactTool', 'enableModelTool'], DEFAULT_SETTINGS.enableCompactTool),
    enableNewTaskReview: readBool(
      input,
      ['enableNewTaskReview', 'enableTaskBoundaryDetection'],
      DEFAULT_SETTINGS.enableNewTaskReview,
    ),
    showSavingsPill: readBool(input, ['showSavingsPill'], DEFAULT_SETTINGS.showSavingsPill),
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

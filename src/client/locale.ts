export function flattenDictionary(
  source: Record<string, unknown>,
  prefix = '',
  out: Record<string, string> = {},
): Record<string, string> {
  for (const [key, value] of Object.entries(source)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      flattenDictionary(value as Record<string, unknown>, full, out);
    } else if (typeof value === 'string') {
      out[full] = value;
    }
  }
  return out;
}

export function formatTokens(count: number): string {
  const value = Number.isFinite(count) ? count : 0;
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

export function formatPercent(pct: number): string {
  const value = Number.isFinite(pct) ? pct : 0;
  return `${Math.max(0, Math.round(value * 10) / 10)}%`;
}

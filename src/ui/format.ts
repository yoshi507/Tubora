export function fmtDuration(sec?: number): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return '';
  const s = Math.round(sec), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}
/**
 * Precise-compact count: 999 -> "999", 8432 -> "8.4K", 8000 -> "8K"
 * (never "8000" or "8.0K" — a source value already rounded to thousands
 * must not gain fake precision), 21000 -> "21K", 5_200_000 -> "5.2M",
 * 1_000_000_000 -> "1B". One decimal below 100 of a unit, none at/above
 * (123456 -> "123K"); trailing ".0" is trimmed. Undefined/invalid -> ''.
 */
export function formatCount(n?: number | null): string {
  if (n === undefined || n === null || !Number.isFinite(n) || n < 0) return '';
  const v = Math.round(n);
  if (v < 1000) return String(v);
  const units = ['K', 'M', 'B', 'T'] as const;
  let unit = 0;
  let scaled = v / 1000;
  while (scaled >= 1000 && unit < units.length - 1) { scaled /= 1000; unit += 1; }
  let text = scaled >= 100 ? String(Math.round(scaled)) : scaled.toFixed(1).replace(/\.0$/, '');
  // Rounding can push 999.95K to "1000K" — promote to the next unit.
  if (Number(text) >= 1000 && unit < units.length - 1) { text = '1'; unit += 1; }
  return `${text}${units[unit]}`;
}

/** Exact grouped count for tooltips/title attrs: 8432 -> "8,432". */
export function formatExact(n?: number | null): string {
  if (n === undefined || n === null || !Number.isFinite(n) || n < 0) return '';
  return new Intl.NumberFormat('en-GB').format(Math.round(n));
}

/**
 * Parse a count that arrived as text. Only purely numeric strings
 * ("8000", "8,432") parse — already-compact text ("8.4K") returns
 * undefined so callers show it verbatim instead of inventing precision.
 */
export function parseCountText(text?: string | null): number | undefined {
  if (!text) return undefined;
  const t = text.trim().replace(/,/g, '');
  if (!/^\d+$/.test(t)) return undefined;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : undefined;
}

export function fmtViews(n?: number): string {
  const c = formatCount(n);
  return c ? `${c} view${n === 1 ? '' : 's'}` : '';
}

/**
 * Subscriber line from whichever shape extraction returned: a numeric
 * count, raw-digit text ("1234567 subscribers" from Invidious/Piped), or
 * pre-formatted text ("1.23M subscribers" from InnerTube, shown as-is).
 */
export function fmtSubscribers(channel: { subscriberCount?: number; subscriberText?: string }): string {
  const fromText = channel.subscriberText?.match(/^([\d,]+)\s+subscribers?$/i);
  const count = channel.subscriberCount ?? (fromText ? parseCountText(fromText[1]) : undefined);
  if (count !== undefined) return `${formatCount(count)} subscriber${count === 1 ? '' : 's'}`;
  return channel.subscriberText ?? '';
}
/** Never renders epoch dates: invalid/zero timestamps become ''. */
export function fmtDate(ts?: number): string {
  if (!ts || ts < 946684800000) return '';
  return new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}
export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 ** 2).toFixed(2)} MB`;
}
export const initials = (name: string) => name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? '').join('') || '?';

/**
 * Pure formatting for extraction route attempts.
 *
 * Kept dependency-free (no youtubei.js / Capacitor imports) so UI code such
 * as `src/stores/services.ts` and ErrorSurface can format attempts for chips
 * and exported logs without pulling the whole extraction core into their
 * bundle chunk. `src/core/extraction/index.ts` re-exports these helpers.
 */

export type RouteKind = 'local' | 'invidious' | 'piped';

export interface RouteAttempt {
  route: RouteKind;
  target: string;
  ok: boolean;
  error?: string;
  blocked?: boolean;
  latencyMs?: number;
  skipped?: boolean;
  /** Route answered, but with an empty result set (treated as a miss). */
  empty?: boolean;
}

function hostOf(target: string): string {
  try {
    return new URL(target).host;
  } catch {
    return target.replace(/^https?:\/\//, '').replace(/\/.*$/, '') || target;
  }
}

function routeLabel(route: string, target: string): string {
  switch (route) {
    case 'local':
      return `Local (${target || 'WEB'})`;
    case 'invidious':
      return `Invidious ${hostOf(target)}`;
    case 'piped':
      return `Piped ${hostOf(target)}`;
    default:
      return target ? `${route} ${hostOf(target)}` : route || 'Unknown route';
  }
}

/** Condense a raw route error into a short, human-readable reason. */
export function summariseRouteError(error: string): string {
  const text = error.replace(/\s+/g, ' ').trim();
  if (!text) return 'failed';
  if (/endpoint disabled/i.test(text)) return 'Endpoint disabled';
  if (/access_denied|api.*disabled|disabled.*api/i.test(text)) {
    return 'API disabled on this instance';
  }
  if (/returned no results|no results|empty/i.test(text)) return 'returned no results';
  if (/circuit open|cooling down/i.test(text)) return 'cooling down';
  if (/abort|timed? ?out/i.test(text)) return 'timed out';
  // "HTTP 400 from host: <body…>" -> keep the status, drop the body dump.
  const http = text.match(/^HTTP (\d{3})\b[^:]*:?\s*(.*)$/);
  if (http) {
    const rest = http[2].replace(/^[{["'\s]+/, '').slice(0, 60).trim();
    return rest ? `HTTP ${http[1]} — ${rest}` : `HTTP ${http[1]}`;
  }
  return text.length > 110 ? `${text.slice(0, 107)}…` : text;
}

/**
 * Format one route attempt (or an unknown value that claims to be one) as a
 * single human-readable line, e.g.:
 *   "Local (WEB) — HTTP 400"
 *   "Invidious yt.chocolatemoo53.com — Endpoint disabled"
 *   "Piped pipedapi.ducks.party (cooling down, skipped)"
 * Never returns "[object Object]".
 */
export function formatRouteAttempt(attempt: unknown): string {
  if (typeof attempt === 'string') return attempt;
  if (!attempt || typeof attempt !== 'object') return 'Unknown route';
  const a = attempt as Partial<RouteAttempt> & Record<string, unknown>;
  const route = typeof a.route === 'string' ? a.route : '';
  const target = typeof a.target === 'string' ? a.target : '';
  if (!route && !target) {
    const msg = typeof a.error === 'string' ? a.error
      : typeof a.message === 'string' ? a.message : '';
    return msg ? summariseRouteError(msg) : 'Unknown route';
  }
  const label = routeLabel(route, target);
  if (a.skipped) {
    const why = typeof a.error === 'string' && a.error
      && !/circuit open/i.test(a.error)
      ? summariseRouteError(a.error) : 'cooling down';
    return `${label} (${why}, skipped)`;
  }
  if (a.ok) {
    return typeof a.latencyMs === 'number'
      ? `${label} — OK (${Math.round(a.latencyMs)} ms)`
      : `${label} — OK`;
  }
  if (a.empty) return `${label} — returned no results`;
  const reason = typeof a.error === 'string' && a.error
    ? summariseRouteError(a.error)
    : 'failed';
  return `${label} — ${reason}${a.blocked ? ' (blocked)' : ''}`;
}

/** Format a list of attempts, de-duplicated, order preserved. */
export function formatRouteAttempts(attempts: unknown): string[] {
  if (!Array.isArray(attempts)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const attempt of attempts) {
    const line = formatRouteAttempt(attempt);
    if (!seen.has(line)) {
      seen.add(line);
      out.push(line);
    }
  }
  return out;
}

/**
 * One-line summary of why a ladder run failed, for error messages. Skipped
 * (cooling-down) attempts are only mentioned when nothing actually ran, so
 * the message never degenerates to a bare "no routes" when attempts exist.
 */
export function summariseRouteAttempts(attempts: RouteAttempt[]): string {
  const failed = attempts.filter((a) => !a.ok && !a.skipped);
  if (failed.length) return formatRouteAttempts(failed).join('; ');
  if (attempts.length) return formatRouteAttempts(attempts).join('; ');
  return 'no routes were available to try';
}

/**
 * Pure planning helpers for the interest-based home / music feeds.
 * No fetching here: pages turn these descriptors into service calls,
 * so section order, caps and onboarding logic stay unit-testable.
 */

/** Category chips offered by the interest picker. */
export const INTEREST_SUGGESTIONS: readonly string[] = [
  'Tech', 'Gaming', 'Music', 'Comedy', 'News', 'Science', 'Cars', 'Cooking',
  'Travel', 'Film & TV', 'Coding', 'AI', 'Linux', 'Football', 'Minecraft', 'Flight Sim',
];

/** Most interests we keep, however they were entered. */
export const MAX_INTERESTS = 12;
/** Most per-interest sections on the home feed (rest still saved). */
export const MAX_HOME_INTEREST_SECTIONS = 6;
/** Most per-interest sections on the music page. */
export const MAX_MUSIC_INTEREST_SECTIONS = 3;

const MAX_INTEREST_LENGTH = 40;

/**
 * Clean an unknown / user-entered interest list: strings only, trimmed,
 * inner whitespace collapsed, leading '#' dropped, length-capped,
 * de-duplicated case-insensitively (first casing wins), capped in count.
 */
export function sanitiseInterests(input: unknown, cap: number = MAX_INTERESTS): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.replace(/\s+/g, ' ').trim().replace(/^#+/, '').trim()
      .slice(0, MAX_INTEREST_LENGTH).trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= cap) break;
  }
  return out;
}

/** Show the onboarding picker only until the user saves or skips it. */
export function needsOnboarding(settings: { interests?: unknown; onboardingDone?: unknown }): boolean {
  return settings.onboardingDone !== true && sanitiseInterests(settings.interests).length === 0;
}

/** Search query for an interest's home section ("AI" alone is too vague). */
export function interestQuery(interest: string): string {
  return /\bvideos?\b/i.test(interest) ? interest : `${interest} videos`;
}

/** Search query for an interest's music section (avoids "Music music"). */
export function interestMusicQuery(interest: string): string {
  return /\bmusic\b/i.test(interest) ? `${interest} mix` : `${interest} music`;
}

export type HomeSectionKind = 'continue' | 'subscriptions' | 'interest' | 'trending';
export interface HomeSection {
  id: string;
  kind: HomeSectionKind;
  title: string;
  /** Set for kind 'interest': the interest this section is about. */
  interest?: string;
  /** Search query for kind 'interest'. */
  query?: string;
}

export interface HomeFeedInput {
  interests?: unknown;
  hasSubscriptions?: boolean;
  hasContinueWatching?: boolean;
  maxInterestSections?: number;
}

/**
 * Ordered home sections: continue watching, subscriptions, one section
 * per interest (capped), then trending. Trending is always present so
 * the page has something to show even with no interests or subs.
 */
export function planHomeSections(input: HomeFeedInput): HomeSection[] {
  const sections: HomeSection[] = [];
  if (input.hasContinueWatching)
    sections.push({ id: 'continue', kind: 'continue', title: 'Continue watching' });
  if (input.hasSubscriptions)
    sections.push({ id: 'subscriptions', kind: 'subscriptions', title: 'Latest from your subscriptions' });
  const cap = input.maxInterestSections ?? MAX_HOME_INTEREST_SECTIONS;
  for (const interest of sanitiseInterests(input.interests).slice(0, Math.max(0, cap))) {
    sections.push({
      id: `interest:${interest.toLowerCase()}`,
      kind: 'interest',
      title: interest,
      interest,
      query: interestQuery(interest),
    });
  }
  sections.push({ id: 'trending', kind: 'trending', title: 'Trending & mixes' });
  return sections;
}

export type MusicSectionKind = 'interest-music' | 'trending';
export interface MusicSection {
  id: string;
  kind: MusicSectionKind;
  title: string;
  interest?: string;
  query?: string;
}

/** Music sections: a few interest rows first, trending as the fallback. */
export function planMusicSections(interests: unknown, maxInterestSections: number = MAX_MUSIC_INTEREST_SECTIONS): MusicSection[] {
  const sections: MusicSection[] = sanitiseInterests(interests)
    .slice(0, Math.max(0, maxInterestSections))
    .map((interest) => ({
      id: `music:${interest.toLowerCase()}`,
      kind: 'interest-music' as const,
      title: /\bmusic\b/i.test(interest) ? 'Music mixes' : `${interest} music`,
      interest,
      query: interestMusicQuery(interest),
    }));
  sections.push({ id: 'trending', kind: 'trending', title: 'Mixes & trending audio' });
  return sections;
}

/**
 * Light cross-section de-dupe: a video keeps its place in the earliest
 * section that contains it and is dropped from later sections (and from
 * repeats within a section). `excludeIds` seeds the seen set, e.g. with
 * continue-watching ids. Returns new arrays; inputs are untouched.
 */
export function dedupeSectionVideos<T extends { id: string }>(
  sectionVideos: readonly (readonly T[])[],
  excludeIds: Iterable<string> = [],
): T[][] {
  const seen = new Set(excludeIds);
  return sectionVideos.map((videos) => videos.filter((v) => {
    if (!v.id || seen.has(v.id)) return false;
    seen.add(v.id);
    return true;
  }));
}

/** Max videos rendered per home section (DOM/image cost cap). */
export const HOME_SECTION_CAPS: Record<HomeSectionKind, number> = {
  continue: 8,
  subscriptions: 12,
  interest: 8,
  trending: 12,
};
export function sectionItemCap(kind: HomeSectionKind): number {
  return HOME_SECTION_CAPS[kind];
}

/** Fetchable sections loaded immediately; the rest wait until near the viewport. */
export const INITIAL_HOME_SECTIONS = 2;

/**
 * Ids of the first `count` fetchable (non-continue) sections, in plan
 * order. These load in parallel on mount; later sections are deferred
 * (IntersectionObserver) so first paint isn't competing with up to
 * nine extraction requests at once.
 */
export function initialFetchSectionIds(
  plan: readonly HomeSection[],
  count: number = INITIAL_HOME_SECTIONS,
): Set<string> {
  return new Set(
    plan.filter((s) => s.kind !== 'continue').slice(0, Math.max(0, count)).map((s) => s.id),
  );
}

/**
 * Right-size a YouTube thumbnail URL for a card. Extraction may hand us
 * maxresdefault (1280px) for a ~330px-wide card; hqdefault (480px) for
 * cards and mqdefault (320px) for 168px rows decode far faster on
 * Android WebView. Non-ytimg URLs (Invidious/Piped/DeArrow) pass through.
 */
export function cardThumbnail(url: string, layout: 'card' | 'row' = 'card'): string {
  if (!url) return url;
  const wanted = layout === 'row' ? 'mqdefault' : 'hqdefault';
  return url.replace(
    /(i\.ytimg\.com\/vi\/[^/]+\/)(?:maxresdefault|sddefault|hq720)(\.jpg)/,
    `$1${wanted}$2`,
  );
}

/** Right-size a Google-hosted channel avatar (`=s176-…` -> `=s152`, 2x the 76px slot). */
export function channelAvatar(url: string, size = 152): string {
  if (!url) return url;
  return url.replace(/=s\d+(?=[-/?#]|$)/, `=s${size}`);
}

/** Section loads must never skeleton forever: the extraction ladder can
 *  walk local clients + slow instances for minutes. Cap a section fetch;
 *  on timeout the section shows error+retry (cached rows stay). */
export const SECTION_LOAD_TIMEOUT_MS = 25_000;
export function withSectionTimeout<T>(
  promise: Promise<T>, ms: number = SECTION_LOAD_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Section load timed out')), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

/**
 * Get-or-create a record entry, returning the value *read back* from the
 * record. This matters when the record is a Vue `reactive()` proxy:
 * `record[key] ??= {...}` evaluates to the raw object just assigned, so
 * mutating that reference bypasses the proxy and never triggers a
 * re-render — a section that flips loading/error/tracks on the raw
 * object stays on its skeleton forever even though its timeout fired.
 * Reading `record[key]` back returns the proxy, whose mutations render.
 */
export function ensureRecordEntry<T>(
  record: Record<string, T>, key: string, create: () => T,
): T {
  if (!record[key]) record[key] = create();
  return record[key];
}

/* ------------------------------------------------------ music sections */

/**
 * Music sections get a much tighter budget than home sections: the
 * extraction ladder is local-first and sequential (local clients, then
 * instances), so one search can legitimately take minutes when local
 * routes hang. 12s is the hard deadline for the whole section; fallback
 * candidates are staggered in while the primary is still pending so a
 * hung primary doesn't eat the entire budget before anything else tries.
 */
export const MUSIC_SECTION_TIMEOUT_MS = 12_000;
export const MUSIC_FALLBACK_STAGGER_MS = 3_000;

export interface MusicCandidate {
  kind: 'search' | 'trending';
  /** Human-readable label for diagnostics, e.g. `search "Tech music"`. */
  label: string;
  query?: string;
  /** True for the section's own query/trending; false for fallbacks. */
  primary: boolean;
}

/**
 * Ordered candidates for a music section: its own query first, then a
 * broader mix query, then trending (or, for the trending section,
 * trending first and music searches behind it). De-duplicated by label.
 */
export function musicSectionCandidates(section: MusicSection): MusicCandidate[] {
  const search = (query: string, primary = false): MusicCandidate => ({
    kind: 'search', label: `search "${query}"`, query, primary,
  });
  const trending = (primary = false): MusicCandidate => ({
    kind: 'trending', label: 'trending', primary,
  });
  const raw = section.kind === 'interest-music'
    ? [
      search(section.query ?? interestMusicQuery(section.interest ?? ''), true),
      search(section.interest ? `${section.interest} music mix` : 'music mix'),
      search('music mix'),
      trending(),
    ]
    : [trending(true), search('trending music'), search('music mix')];
  const seen = new Set<string>();
  return raw.filter((c) => {
    if (seen.has(c.label)) return false;
    seen.add(c.label);
    return true;
  });
}

export interface MusicSectionDeps<T> {
  search: (query: string) => Promise<T[]>;
  trending: () => Promise<T[]>;
  /** Extra diagnostics for a failed candidate (e.g. routes tried). */
  describeError?: (err: unknown) => string[];
}
export interface MusicSectionResult<T> {
  tracks: T[];
  /** Label of the candidate that supplied the tracks. */
  source: string;
  /** True when a fallback (not the section's own query) supplied them. */
  usedFallback: boolean;
  /** Per-candidate outcome lines, for diagnostics. */
  attempts: string[];
}

/** Section failure carrying per-candidate diagnostics for the error card. */
export class MusicSectionError extends Error {
  readonly attempts: string[];
  constructor(message: string, attempts: string[]) {
    super(message);
    this.name = 'MusicSectionError';
    this.attempts = attempts;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Load one music section with staggered parallel candidates and a hard
 * deadline. The primary starts immediately; each fallback starts
 * `staggerMs` after the previous one *only if nothing has succeeded
 * yet*, so the common fast path costs exactly one request while a hung
 * or empty primary still gets help well inside the deadline. The first
 * non-empty result wins; empty results and failures are recorded as
 * attempts and the remaining candidates keep racing. Rejects with a
 * MusicSectionError (diagnostics attached) when every candidate has
 * settled empty/failed, or at the deadline — whichever comes first —
 * so the caller can always swap the skeleton for error+retry.
 * Late-settling candidates are handled, never unhandled rejections.
 */
export function loadMusicSection<T>(
  section: MusicSection,
  deps: MusicSectionDeps<T>,
  opts: { timeoutMs?: number; staggerMs?: number } = {},
): Promise<MusicSectionResult<T>> {
  const timeoutMs = opts.timeoutMs ?? MUSIC_SECTION_TIMEOUT_MS;
  const staggerMs = opts.staggerMs ?? MUSIC_FALLBACK_STAGGER_MS;
  const candidates = musicSectionCandidates(section);
  return new Promise<MusicSectionResult<T>>((resolve, reject) => {
    const attempts: string[] = [];
    let done = false;
    let launched = 0;
    let settled = 0;
    let staggerTimer: ReturnType<typeof setTimeout> | undefined;

    const deadlineTimer = setTimeout(() => {
      const pending = candidates.slice(0, launched).map((c) => c.label);
      finish(() => reject(new MusicSectionError(
        `"${section.title}" timed out after ${Math.round(timeoutMs / 1000)}s.`,
        [...attempts, `still waiting on: ${pending.join(', ') || 'nothing launched'}`])));
    }, timeoutMs);

    function finish(fn: () => void) {
      if (done) return;
      done = true;
      clearTimeout(deadlineTimer);
      if (staggerTimer) clearTimeout(staggerTimer);
      fn();
    }
    function failIfExhausted() {
      if (launched === candidates.length && settled === launched) {
        finish(() => reject(new MusicSectionError(
          `No tracks loaded for "${section.title}".`, attempts)));
      }
    }
    /** Launch the next candidate now and re-arm the stagger for the one after. */
    function launchNext() {
      if (done || launched >= candidates.length) return;
      if (staggerTimer) clearTimeout(staggerTimer);
      const candidate = candidates[launched];
      launched += 1;
      if (launched < candidates.length && staggerMs > 0)
        staggerTimer = setTimeout(launchNext, staggerMs);
      let run: Promise<T[]>;
      try {
        run = candidate.kind === 'search'
          ? deps.search(candidate.query ?? '')
          : deps.trending();
      } catch (err) {
        run = Promise.reject(err);
      }
      Promise.resolve(run).then(
        (tracks) => {
          settled += 1;
          if (done) return;
          if (tracks.length) {
            attempts.push(`${candidate.label}: ${tracks.length} tracks`);
            finish(() => resolve({
              tracks,
              source: candidate.label,
              usedFallback: !candidate.primary,
              attempts,
            }));
          } else {
            attempts.push(`${candidate.label}: returned no tracks`);
            launchNext(); // empty primary: don't wait out the stagger
            failIfExhausted();
          }
        },
        (err: unknown) => {
          settled += 1;
          if (done) return;
          const extra = deps.describeError?.(err) ?? [];
          attempts.push(
            `${candidate.label}: ${errorText(err)}`
            + (extra.length ? ` (${extra.join('; ')})` : ''));
          launchNext(); // failed primary: fall back immediately
          failIfExhausted();
        },
      );
    }

    if (staggerMs <= 0) {
      while (launched < candidates.length && !done) launchNext();
    } else {
      launchNext();
    }
  });
}

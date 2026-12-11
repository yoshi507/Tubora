import { describe, expect, it } from 'vitest';
import {
  INTEREST_SUGGESTIONS,
  MAX_HOME_INTEREST_SECTIONS,
  MAX_INTERESTS,
  dedupeSectionVideos,
  interestMusicQuery,
  interestQuery,
  needsOnboarding,
  planHomeSections,
  planMusicSections, withSectionTimeout,
  sanitiseInterests,
} from '../src/core/homeFeed';
import { defaultSettings } from '../src/core/types';

describe('sanitiseInterests', () => {
  it('trims, collapses whitespace, drops # and empties', () => {
    expect(sanitiseInterests(['  Tech ', 'Flight   Sim', '#Minecraft', '', '   ', '#']))
      .toEqual(['Tech', 'Flight Sim', 'Minecraft']);
  });

  it('de-duplicates case-insensitively, keeping first casing', () => {
    expect(sanitiseInterests(['AI', 'ai', 'Ai', 'Linux', 'linux'])).toEqual(['AI', 'Linux']);
  });

  it('ignores non-strings and non-array input (old / corrupt saves)', () => {
    expect(sanitiseInterests(undefined)).toEqual([]);
    expect(sanitiseInterests('Tech')).toEqual([]);
    expect(sanitiseInterests([42, null, { name: 'Tech' }, 'Cars'])).toEqual(['Cars']);
  });

  it('caps count and length', () => {
    const many = Array.from({ length: 30 }, (_, i) => `Topic ${i}`);
    expect(sanitiseInterests(many)).toHaveLength(MAX_INTERESTS);
    expect(sanitiseInterests(many, 3)).toHaveLength(3);
    expect(sanitiseInterests(['x'.repeat(80)])[0]).toHaveLength(40);
  });

  it('suggestions are themselves clean and unique', () => {
    expect(sanitiseInterests([...INTEREST_SUGGESTIONS], 99)).toEqual([...INTEREST_SUGGESTIONS]);
    expect(INTEREST_SUGGESTIONS.length).toBeGreaterThanOrEqual(14);
  });
});

describe('needsOnboarding', () => {
  it('is true only before save/skip with no interests', () => {
    expect(needsOnboarding({ interests: [], onboardingDone: false })).toBe(true);
    expect(needsOnboarding({})).toBe(true); // old save missing both fields
    expect(needsOnboarding({ interests: [], onboardingDone: true })).toBe(false); // skipped
    expect(needsOnboarding({ interests: ['Tech'], onboardingDone: false })).toBe(false);
    expect(needsOnboarding({ interests: ['Tech'], onboardingDone: true })).toBe(false);
  });

  it('defaults start in onboarding with no interests', () => {
    expect(defaultSettings.interests).toEqual([]);
    expect(defaultSettings.onboardingDone).toBe(false);
    expect(needsOnboarding(defaultSettings)).toBe(true);
  });
});

describe('planHomeSections', () => {
  it('orders continue, subscriptions, interests, trending', () => {
    const plan = planHomeSections({
      interests: ['Tech', 'Minecraft'],
      hasSubscriptions: true,
      hasContinueWatching: true,
    });
    expect(plan.map((s) => s.kind)).toEqual(['continue', 'subscriptions', 'interest', 'interest', 'trending']);
    expect(plan.map((s) => s.title)).toEqual([
      'Continue watching', 'Latest from your subscriptions', 'Tech', 'Minecraft', 'Trending & mixes',
    ]);
    expect(plan[2].query).toBe('Tech videos');
  });

  it('omits empty continue/subscription sections but always keeps trending', () => {
    expect(planHomeSections({ interests: [] }).map((s) => s.kind)).toEqual(['trending']);
    expect(planHomeSections({ interests: ['AI'] }).map((s) => s.kind)).toEqual(['interest', 'trending']);
  });

  it('caps interest sections and sanitises before planning', () => {
    const plan = planHomeSections({ interests: [...INTEREST_SUGGESTIONS, 'tech'] });
    const interestSections = plan.filter((s) => s.kind === 'interest');
    expect(interestSections).toHaveLength(MAX_HOME_INTEREST_SECTIONS);
    expect(new Set(plan.map((s) => s.id)).size).toBe(plan.length);
  });
});

describe('queries', () => {
  it('appends videos / music without doubling up', () => {
    expect(interestQuery('AI')).toBe('AI videos');
    expect(interestQuery('music videos')).toBe('music videos');
    expect(interestMusicQuery('Gaming')).toBe('Gaming music');
    expect(interestMusicQuery('Music')).toBe('Music mix');
  });
});

describe('planMusicSections', () => {
  it('puts a few interest rows before the trending fallback', () => {
    const plan = planMusicSections(['Gaming', 'Music', 'Tech', 'Cars']);
    expect(plan.map((s) => s.title)).toEqual(['Gaming music', 'Music mixes', 'Tech music', 'Mixes & trending audio']);
    expect(plan[0].query).toBe('Gaming music');
    expect(plan.at(-1)?.kind).toBe('trending');
  });

  it('falls back to trending alone with no interests', () => {
    expect(planMusicSections([]).map((s) => s.kind)).toEqual(['trending']);
    expect(planMusicSections(undefined).map((s) => s.kind)).toEqual(['trending']);
  });
});

describe('dedupeSectionVideos', () => {
  const v = (id: string) => ({ id });

  it('keeps a video in its earliest section only', () => {
    const out = dedupeSectionVideos([[v('a'), v('b')], [v('b'), v('c')], [v('c'), v('c'), v('d')]]);
    expect(out.map((s) => s.map((x) => x.id))).toEqual([['a', 'b'], ['c'], ['d']]);
  });

  it('honours excluded ids (continue watching) and empty sections', () => {
    const out = dedupeSectionVideos([[], [v('a'), v('b')]], ['a']);
    expect(out.map((s) => s.map((x) => x.id))).toEqual([[], ['b']]);
  });
});

import {
  cardThumbnail,
  channelAvatar,
  initialFetchSectionIds,
  sectionItemCap,
} from '../src/core/homeFeed';

describe('home performance planning', () => {
  it('loads only the first fetchable sections immediately, deferring the rest', () => {
    const plan = planHomeSections({
      interests: ['Tech', 'Gaming', 'AI', 'Linux'],
      hasSubscriptions: true,
      hasContinueWatching: true,
    });
    // continue is local (no fetch); subscriptions + first interest go first
    expect([...initialFetchSectionIds(plan)]).toEqual(['subscriptions', 'interest:tech']);
    expect([...initialFetchSectionIds(plan, 0)]).toEqual([]);
    expect(initialFetchSectionIds(planHomeSections({ interests: [] }))).toEqual(new Set(['trending']));
  });

  it('caps rendered items per section', () => {
    expect(sectionItemCap('interest')).toBeLessThanOrEqual(8);
    expect(sectionItemCap('trending')).toBeLessThanOrEqual(12);
    expect(sectionItemCap('subscriptions')).toBeLessThanOrEqual(12);
    expect(sectionItemCap('continue')).toBeLessThanOrEqual(8);
  });

  it('right-sizes ytimg thumbnails for cards and rows, passes others through', () => {
    expect(cardThumbnail('https://i.ytimg.com/vi/abc123/maxresdefault.jpg'))
      .toBe('https://i.ytimg.com/vi/abc123/hqdefault.jpg');
    expect(cardThumbnail('https://i.ytimg.com/vi/abc123/sddefault.jpg', 'row'))
      .toBe('https://i.ytimg.com/vi/abc123/mqdefault.jpg');
    expect(cardThumbnail('https://i.ytimg.com/vi/abc123/hqdefault.jpg'))
      .toBe('https://i.ytimg.com/vi/abc123/hqdefault.jpg');
    expect(cardThumbnail('https://example.com/thumb/maxresdefault.jpg'))
      .toBe('https://example.com/thumb/maxresdefault.jpg');
    expect(cardThumbnail('')).toBe('');
  });

  it('right-sizes google channel avatars', () => {
    expect(channelAvatar('https://yt3.googleusercontent.com/abc=s176-c-k-c0x00ffffff-no-rj'))
      .toBe('https://yt3.googleusercontent.com/abc=s152-c-k-c0x00ffffff-no-rj');
    expect(channelAvatar('https://example.com/avatar.png')).toBe('https://example.com/avatar.png');
    expect(channelAvatar('')).toBe('');
  });
});

describe('withSectionTimeout', () => {
  it('rejects a never-resolving section load instead of skeletoning forever', async () => {
    await expect(withSectionTimeout(new Promise(() => {}), 20))
      .rejects.toThrow('timed out');
  });
  it('passes through fast results and errors', async () => {
    await expect(withSectionTimeout(Promise.resolve(42), 1000)).resolves.toBe(42);
    await expect(withSectionTimeout(Promise.reject(new Error('boom')), 1000))
      .rejects.toThrow('boom');
  });
});

import { effect, reactive } from 'vue';
import {
  MUSIC_SECTION_TIMEOUT_MS, MusicSectionError, ensureRecordEntry,
  loadMusicSection, musicSectionCandidates,
} from '../src/core/homeFeed';

describe('ensureRecordEntry (Music skeleton-forever regression)', () => {
  it('returns the reactive proxy so loading/error writes re-render', () => {
    const sections = reactive<Record<string, { loading: boolean; error: unknown }>>({});
    let renders = 0;
    let seenLoading: boolean | undefined;
    effect(() => { renders += 1; seenLoading = sections.tech?.loading; });
    const state = ensureRecordEntry(sections, 'tech', () => ({ loading: false, error: null }));
    state.loading = true;
    expect(seenLoading).toBe(true);
    // The old `sections[id] ??= {...}` pattern mutated the raw object:
    // timeout set error + loading=false but no effect ever re-ran.
    state.error = new Error('timed out');
    state.loading = false;
    expect(seenLoading).toBe(false);
    expect(renders).toBeGreaterThan(2);
    expect(ensureRecordEntry(sections, 'tech', () => ({ loading: true, error: null })))
      .toBe(state);
  });
});

describe('music section candidates', () => {
  it('orders own query, broader mix, generic mix, then trending', () => {
    const [tech] = planMusicSections(['Tech']);
    expect(musicSectionCandidates(tech).map((c) => c.label)).toEqual([
      'search "Tech music"', 'search "Tech music mix"',
      'search "music mix"', 'trending',
    ]);
    expect(musicSectionCandidates(tech)[0].primary).toBe(true);
  });

  it('trending section falls back to music searches', () => {
    const trending = planMusicSections([])[0];
    expect(musicSectionCandidates(trending).map((c) => c.label)).toEqual([
      'trending', 'search "trending music"', 'search "music mix"',
    ]);
  });

  it('music deadline is the tight 10-12s budget, not the 25s home cap', () => {
    expect(MUSIC_SECTION_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000);
    expect(MUSIC_SECTION_TIMEOUT_MS).toBeLessThanOrEqual(12_000);
  });
});

describe('loadMusicSection', () => {
  const [tech] = planMusicSections(['Tech']);
  const track = (id: string) => ({ id });
  const hang = () => new Promise<never>(() => {});

  it('fast primary wins alone; no fallback is launched', async () => {
    const calls: string[] = [];
    const result = await loadMusicSection(tech, {
      search: async (q) => { calls.push(q); return [track('a')]; },
      trending: async () => { calls.push('trending'); return [track('t')]; },
    }, { timeoutMs: 500, staggerMs: 20 });
    expect(result.tracks.map((t) => t.id)).toEqual(['a']);
    expect(result.usedFallback).toBe(false);
    expect(calls).toEqual(['Tech music']);
  });

  it('empty primary falls back immediately, without waiting the stagger', async () => {
    const started = Date.now();
    const result = await loadMusicSection(tech, {
      search: async (q) => (q === 'Tech music mix' ? [track('mix')] : []),
      trending: async () => [track('t')],
    }, { timeoutMs: 2_000, staggerMs: 1_000 });
    expect(result.tracks.map((t) => t.id)).toEqual(['mix']);
    expect(result.usedFallback).toBe(true);
    expect(result.attempts[0]).toContain('returned no tracks');
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('hung primary is rescued by the staggered trending fallback', async () => {
    const result = await loadMusicSection(tech, {
      search: hang,
      trending: async () => [track('trend')],
    }, { timeoutMs: 2_000, staggerMs: 20 });
    expect(result.tracks.map((t) => t.id)).toEqual(['trend']);
    expect(result.source).toBe('trending');
    expect(result.usedFallback).toBe(true);
  });

  it('failed primary falls back and records route diagnostics', async () => {
    const result = await loadMusicSection(tech, {
      search: async (q) => {
        if (q === 'Tech music') throw new Error('all routes failed');
        return [track('mix')];
      },
      trending: async () => [],
      describeError: () => ['Local (WEB) — HTTP 400'],
    }, { timeoutMs: 2_000, staggerMs: 1_000 });
    expect(result.usedFallback).toBe(true);
    expect(result.attempts[0]).toContain('all routes failed');
    expect(result.attempts[0]).toContain('Local (WEB) — HTTP 400');
  });

  it('all candidates failing rejects with diagnostics (retry card, not skeleton)', async () => {
    const err = await loadMusicSection(tech, {
      search: async () => { throw new Error('search down'); },
      trending: async () => [],
    }, { timeoutMs: 2_000, staggerMs: 10 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MusicSectionError);
    const attempts = (err as MusicSectionError).attempts;
    expect(attempts).toHaveLength(4);
    expect(attempts.join('\n')).toContain('search "Tech music": search down');
    expect(attempts.join('\n')).toContain('trending: returned no tracks');
  });

  it('everything hanging still rejects at the deadline', async () => {
    const started = Date.now();
    const err = await loadMusicSection(tech, {
      search: hang,
      trending: hang,
    }, { timeoutMs: 90, staggerMs: 20 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MusicSectionError);
    expect((err as Error).message).toContain('timed out');
    expect((err as MusicSectionError).attempts.join('\n')).toContain('still waiting on');
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('trending section resolves from search when trending is empty', async () => {
    const trending = planMusicSections([])[0];
    const result = await loadMusicSection(trending, {
      search: async () => [track('s')],
      trending: async () => [],
    }, { timeoutMs: 2_000, staggerMs: 1_000 });
    expect(result.tracks.map((t) => t.id)).toEqual(['s']);
    expect(result.usedFallback).toBe(true);
  });
});

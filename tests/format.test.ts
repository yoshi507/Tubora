import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  fmtSubscribers, fmtViews, formatCount, formatExact, parseCountText,
} from '../src/ui/format';

describe('formatCount (precise-compact)', () => {
  it('shows small counts exactly', () => {
    expect(formatCount(0)).toBe('0');
    expect(formatCount(7)).toBe('7');
    expect(formatCount(999)).toBe('999');
  });

  it('uses one trimmed decimal in K/M/B', () => {
    expect(formatCount(1000)).toBe('1K');
    expect(formatCount(8432)).toBe('8.4K');
    expect(formatCount(9999)).toBe('10K');
    expect(formatCount(5_200_000)).toBe('5.2M');
    expect(formatCount(1_000_000_000)).toBe('1B');
    expect(formatCount(2_500_000_000)).toBe('2.5B');
  });

  it('never fakes precision for already-rounded source values', () => {
    // Oliver's v0.1.4 screenshots: comment likes rendered "8000"/"21000".
    expect(formatCount(8000)).toBe('8K');
    expect(formatCount(21000)).toBe('21K');
    expect(formatCount(8000)).not.toBe('8.0K');
  });

  it('drops the decimal at/above 100 of a unit and promotes on rounding', () => {
    expect(formatCount(123_456)).toBe('123K');
    expect(formatCount(999_499)).toBe('999K');
    expect(formatCount(999_500)).toBe('1M');
  });

  it('returns empty for missing/invalid counts', () => {
    expect(formatCount(undefined)).toBe('');
    expect(formatCount(null)).toBe('');
    expect(formatCount(Number.NaN)).toBe('');
    expect(formatCount(-5)).toBe('');
  });
});

describe('formatExact / parseCountText / fmtViews / fmtSubscribers', () => {
  it('groups exact counts for tooltips', () => {
    expect(formatExact(8432)).toBe('8,432');
    expect(formatExact(5_200_000)).toBe('5,200,000');
    expect(formatExact(undefined)).toBe('');
  });

  it('parses only purely numeric count text', () => {
    expect(parseCountText('8000')).toBe(8000);
    expect(parseCountText('8,432')).toBe(8432);
    expect(parseCountText('8.4K')).toBeUndefined();
    expect(parseCountText(undefined)).toBeUndefined();
  });

  it('formats views consistently with other counts', () => {
    expect(fmtViews(1)).toBe('1 view');
    expect(fmtViews(8432)).toBe('8.4K views');
    expect(fmtViews(undefined)).toBe('');
  });

  it('formats subscribers from numeric, raw-text and pre-formatted shapes', () => {
    expect(fmtSubscribers({ subscriberCount: 1_234_567 })).toBe('1.2M subscribers');
    expect(fmtSubscribers({ subscriberText: '1234567 subscribers' })).toBe('1.2M subscribers');
    expect(fmtSubscribers({ subscriberText: '8000 subscribers' })).toBe('8K subscribers');
    expect(fmtSubscribers({ subscriberText: '1.23M subscribers' })).toBe('1.23M subscribers');
    expect(fmtSubscribers({})).toBe('');
  });
});

/*
 * Icon audit: no emoji/symbol-as-icon glyphs may return to the UI.
 * Content text (titles, comments) is data, not source, so scanning the
 * .vue sources is exact. Typographic punctuation (—, ’, ·, …) is allowed.
 */
const BANNED_GLYPHS = '⚡👍👎🔇🔊♥♪◐✦⚙☾⌂▦▤⬇↺◷⇄⌕▶❚⏭⏮✕✓＋☰⛨▣✎↗↑↓›⚠';
function vueSources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return vueSources(path);
    return name.endsWith('.vue') ? [path] : [];
  });
}

describe('emoji-as-icon audit', () => {
  it('src/ui + App.vue contain no emoji/symbol icon glyphs', () => {
    const root = new URL('../src/', import.meta.url).pathname;
    const files = [...vueSources(join(root, 'ui')), join(root, 'App.vue')];
    expect(files.length).toBeGreaterThan(20);
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      for (const glyph of BANNED_GLYPHS) {
        expect(source, `${file} still uses "${glyph}" as an icon`).not.toContain(glyph);
      }
    }
  });

  it('Shorts nav uses the shorts SVG icon, and the rail uses AppIcon', () => {
    const shell = readFileSync(new URL('../src/ui/components/AppShell.vue', import.meta.url), 'utf8');
    expect(shell).toContain("icon: 'shorts'");
    expect(shell).toContain('<AppIcon');
    const shorts = readFileSync(new URL('../src/ui/pages/ShortsPage.vue', import.meta.url), 'utf8');
    expect(shorts).toContain('name="like"');
    expect(shorts).toContain('name="dislike"');
    expect(shorts).toContain("'mute' : 'volume'");
  });
});

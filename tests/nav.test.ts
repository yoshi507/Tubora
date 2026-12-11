import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { defaultGlassMode, resolveGlassMode } from '../src/stores/settings';

/*
 * Nav structure regression guards. AppShell is a .vue SFC with no DOM test
 * harness in this repo, so assert the shipped source contract directly:
 * 5-item phone bar with Shorts on it, no Shorts duplicate in More, and a
 * search icon (no input pill) in the top bar.
 */
const shell = readFileSync(new URL('../src/ui/components/AppShell.vue', import.meta.url), 'utf8');

describe('phone bottom bar', () => {
  it('is Home, Shorts, Subscriptions, Library (+ More button) in that order', () => {
    const phoneNav = shell.slice(shell.indexOf('const phoneNav'), shell.indexOf('const railNav'));
    const names = [...phoneNav.matchAll(/name: '(\w+)'/g)].map((m) => m[1]);
    expect(names).toEqual(['home', 'shorts', 'subscriptions', 'library']);
    expect(shell).toContain('<span class="tab-label">More</span>');
  });

  it('keeps the full Subscriptions word for assistive tech', () => {
    expect(shell).toContain("ariaLabel: 'Subscriptions'");
    expect(shell).toContain(':aria-label="item.ariaLabel"');
  });

  it('does not duplicate Shorts in the More sheet', () => {
    const more = shell.slice(shell.indexOf('const moreItems'), shell.indexOf('const isActive'));
    expect(more).not.toContain('Shorts');
    expect(more).not.toContain('/shorts');
  });

  it('includes Shorts in the desktop rail, second after Home', () => {
    const rail = shell.slice(shell.indexOf('const railNav'), shell.indexOf('const moreItems'));
    const names = [...rail.matchAll(/name: '(\w+)'/g)].map((m) => m[1]);
    expect(names.slice(0, 4)).toEqual(['home', 'shorts', 'subscriptions', 'library']);
  });
});

describe('top bar', () => {
  it('has a search icon button to /search and no search input pill', () => {
    expect(shell).not.toContain('type="search"');
    expect(shell).not.toContain('<form');
    expect(shell).toContain('aria-label="Search"');
    expect(shell).toContain("router.push('/search')");
  });

  it('keeps the Tubora wordmark music toggle and profile avatar', () => {
    expect(shell).toContain('@click="toggleMusic"');
    expect(shell).toContain('class="avatar"');
  });
});

describe('glass performance default', () => {
  it('defaults to reduced on native / coarse / small screens, full on desktop', () => {
    expect(defaultGlassMode({ native: true })).toBe('reduced');
    expect(defaultGlassMode({ coarsePointer: true, viewportWidth: 1280 })).toBe('reduced');
    expect(defaultGlassMode({ viewportWidth: 360 })).toBe('reduced');
    expect(defaultGlassMode({ viewportWidth: 1440 })).toBe('full');
    expect(defaultGlassMode({})).toBe('full');
  });

  it('always respects a saved glass choice', () => {
    expect(resolveGlassMode('full', { native: true })).toBe('full');
    expect(resolveGlassMode('off', { viewportWidth: 1440 })).toBe('off');
    expect(resolveGlassMode(undefined, { native: true })).toBe('reduced');
    expect(resolveGlassMode('bogus', { viewportWidth: 1440 })).toBe('full');
  });
});

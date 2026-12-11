import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  fullscreenNativeBounds, fullscreenOrientationFor,
} from '../src/core/playback';
import { glassMigration } from '../src/stores/settings';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

describe('fullscreenNativeBounds', () => {
  it('is full-viewport, aspect-fit, behind the WebView', () => {
    expect(fullscreenNativeBounds({ width: 915, height: 412 })).toEqual({
      x: 0, y: 0, width: 915, height: 412,
      visible: true, resizeMode: 'fit', behindWebView: true,
    });
  });
  it('hidden/invalid keeps behind+fit mode (no opaque WebView restore)', () => {
    for (const b of [
      fullscreenNativeBounds({ width: 915, height: 412 }, false),
      fullscreenNativeBounds({ width: 0, height: 412 }),
      fullscreenNativeBounds({ width: Number.NaN, height: 412 }),
    ]) {
      expect(b.visible).toBe(false);
      expect(b.resizeMode).toBe('fit');
      expect(b.behindWebView).toBe(true);
    }
  });
});

describe('fullscreenOrientationFor', () => {
  const fmt = (width: number, height: number) => ({
    url: 'u', mimeType: 'video/mp4', hasAudio: true, hasVideo: true,
    width, height,
  });
  it('landscape for normal video, portrait only for vertical', () => {
    expect(fullscreenOrientationFor({ formats: [fmt(1920, 1080)] }))
      .toBe('landscape');
    expect(fullscreenOrientationFor({ formats: [fmt(1080, 1920)] }))
      .toBe('portrait');
    expect(fullscreenOrientationFor({ width: 720, height: 1280, formats: [] }))
      .toBe('portrait');
    expect(fullscreenOrientationFor(null)).toBe('landscape');
    expect(fullscreenOrientationFor({ formats: [] })).toBe('landscape');
  });
  it('uses the largest video format, ignoring audio-only entries', () => {
    expect(fullscreenOrientationFor({
      formats: [
        { ...fmt(1080, 1920), hasVideo: false },
        fmt(640, 360), fmt(1920, 1080),
      ],
    })).toBe('landscape');
  });
});

describe('glassMigration (one-time Full -> Reduced on touch/native)', () => {
  it('migrates stored Full on native or coarse pointer, once', () => {
    expect(glassMigration('full', { native: true }, false)).toBe('reduced');
    expect(glassMigration('full', { coarsePointer: true }, false))
      .toBe('reduced');
    // Flag already stamped: re-picking Full afterwards sticks.
    expect(glassMigration('full', { native: true }, true)).toBeNull();
  });
  it('leaves desktop Full and non-Full modes alone', () => {
    expect(glassMigration('full', { viewportWidth: 1440 }, false)).toBeNull();
    expect(glassMigration('full', {}, false)).toBeNull();
    expect(glassMigration('reduced', { native: true }, false)).toBeNull();
    expect(glassMigration('off', { native: true }, false)).toBeNull();
    expect(glassMigration(undefined, { native: true }, false)).toBeNull();
  });
});

describe('Watch fullscreen / skip contract', () => {
  const watch = read('../src/ui/pages/WatchPage.vue');
  const shell = read('../src/ui/components/AppShell.vue');
  const mini = read('../src/ui/components/MiniPlayer.vue');
  const icons = read('../src/ui/components/AppIcon.vue');
  const playback = read('../src/core/playback/index.ts');

  it('skip buttons + keyboard use controller.seekBy bridge', () => {
    expect(watch).toContain('seekByActivePlayer(deltaSec)');
    expect(watch).toContain('aria-label="Back 10 seconds"');
    expect(watch).toContain('aria-label="Forward 10 seconds"');
    expect(watch).toContain("case 'j': case 'J': seekBy(-10)");
    expect(watch).toContain("case 'l': case 'L': seekBy(10)");
    expect(watch).toContain("case 'ArrowLeft'");
    expect(watch).toContain("case 'ArrowRight'");
    expect(playback).toContain('activePlayerController.seekBy(deltaSec)');
  });

  it('fullscreen button, bar, auto-hide, tap toggle, exits', () => {
    expect(watch).toContain('aria-label="Fullscreen"');
    expect(watch).toContain('class="fs-bar glass glass-strong"');
    expect(watch).toContain('controlsVisible.value = false; }, 3000)');
    expect(watch).toContain('onStageClick');
    expect(watch).toContain('requestFullscreen()');
    expect(watch).toContain('setActivePlayerFullscreen(true, orientation)');
    expect(watch).toContain('onPlaybackFullscreenChange');
    // Exit on unmount + audio-only.
    expect(watch).toContain('if (fullscreen.value) void exitFullscreen();');
    expect(watch).toContain(
      'if (!audioOnly.value && fullscreen.value) await exitFullscreen();');
  });

  it('fullscreen clears html/body/#app/.content and hides chrome', () => {
    expect(watch).toContain(
      ':global(html.tubora-fullscreen) { background: transparent; }');
    expect(watch).toContain('html.tubora-fullscreen #app');
    expect(watch).toContain('html.tubora-fullscreen .content');
    expect(shell).toContain(':global(html.tubora-fullscreen) .topbar');
    expect(shell).toContain(':global(html.tubora-fullscreen) .bottombar');
    expect(mini).toContain(':global(html.tubora-fullscreen) .mini');
  });

  it('controller overrides bounds and calls plugin setFullscreen defensively', () => {
    expect(playback).toContain('bounds = fullscreenNativeBounds(');
    expect(playback).toContain('await plugin.setFullscreen?.({ enabled, orientation })');
    expect(playback).toContain("fsPlugin.addListener('fullscreenChanged'");
    expect(playback).toContain("fsPlugin.addListener('back'");
  });

  it('new icons exist', () => {
    for (const name of [
      'seek-back-10', 'seek-forward-10', 'fullscreen', 'fullscreen-exit',
    ]) {
      expect(icons).toContain(`'${name}'`);
      expect(icons).toContain(name === 'fullscreen' || name === 'fullscreen-exit'
        ? `${name === 'fullscreen' ? 'fullscreen' : "'fullscreen-exit'"}: [`
        : `'${name}': [`);
    }
  });

  it('mini-player hides on Shorts and animates transform, not width', () => {
    expect(mini).toContain("route.name !== 'shorts'");
    expect(mini).toContain('scaleX(${player.progress})');
    expect(mini).not.toContain('transition: width');
  });

  it('instant preview from summary while details load', () => {
    expect(watch).toContain('v-if="loading && preview"');
    expect(watch).toContain('player.current?.id === id');
  });
});

describe('list render caps', () => {
  it('search 30, subscriptions 48, library history 60, all expandable', () => {
    const search = read('../src/ui/pages/SearchPage.vue');
    expect(search).toContain('const SEARCH_RENDER_CAP = 30;');
    expect(search).toContain('v-for="v in visibleVideos"');
    expect(search).toContain('renderLimit += SEARCH_RENDER_CAP');
    const subs = read('../src/ui/pages/SubscriptionsPage.vue');
    expect(subs).toContain('const SUBS_RENDER_CAP = 48;');
    expect(subs).toContain('renderLimit += SUBS_RENDER_CAP');
    const library = read('../src/ui/pages/LibraryPage.vue');
    expect(library).toContain('const HISTORY_RENDER_CAP = 60;');
    expect(library).toContain('v-for="h in visibleHistory"');
    expect(library).toContain('historyLimit += HISTORY_RENDER_CAP');
  });

  it('music track rows get no backdrop blur on mobile', () => {
    const glass = read('../src/ui/styles/glass.css');
    expect(glass).toContain('.glass-card, .more-ic, .track {');
  });
});

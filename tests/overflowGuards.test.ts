import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { nativeBoundsForRect } from '../src/core/playback';

/*
 * Horizontal-overflow regression guards (Watch page clipped at 360-412px:
 * Subscribe / titles cut off at the right edge, UI looking scaled).
 * No DOM/layout harness in this repo, so assert the shipped CSS contract
 * directly, like tests/nav.test.ts. Root causes guarded here:
 *  - grid/flex children default to min-width:auto (min-content), so one
 *    wide child (up-next row, long title/URL, nowrap chip) stretched the
 *    whole Watch layout column past the viewport;
 *  - up-next VideoCard rows had a fixed 168px thumb + nowrap chips whose
 *    combined min-content exceeds a 360px page's ~336px inner width;
 *  - no overflow-x guard anywhere, and no text-size-adjust, so Android
 *    WebView font-boosting made the UI look scaled.
 */
const read = (rel: string) =>
  readFileSync(new URL(rel, import.meta.url), 'utf8');
const base = read('../src/ui/styles/base.css');
const glass = read('../src/ui/styles/glass.css');
const shell = read('../src/ui/components/AppShell.vue');
const watch = read('../src/ui/pages/WatchPage.vue');
const card = read('../src/ui/components/VideoCard.vue');
const indexHtml = read('../index.html');

/** Body of the first rule whose selector list contains `selector`. */
function rule(css: string, selector: string): string {
  const i = css.indexOf(selector);
  expect(i, `selector ${selector}`).toBeGreaterThanOrEqual(0);
  const open = css.indexOf('{', i);
  const close = css.indexOf('}', open);
  return css.slice(open + 1, close);
}

describe('global overflow guards (base.css)', () => {
  it('clips horizontal overflow without a scroll container (sticky-safe)', () => {
    const htmlBody = rule(base, 'html, body');
    expect(htmlBody).toContain('overflow-x: clip');
    // `hidden` would create a scroll container and can break sticky.
    expect(htmlBody).not.toContain('overflow-x: hidden');
    expect(htmlBody).toContain('max-width: 100%');
  });

  it('disables WebView text autosizing so the UI is not scaled up', () => {
    expect(base).toContain('text-size-adjust: 100%');
  });

  it('border-boxes pseudo-elements too', () => {
    expect(base).toContain('*, *::before, *::after { box-sizing: border-box; }');
  });

  it('lets flex row children shrink below min-content', () => {
    expect(rule(base, '.row > *')).toContain('min-width: 0');
    expect(rule(base, '.spacer')).toContain('min-width: 0');
    expect(rule(base, '.list-row > *')).toContain('min-width: 0');
  });

  it('caps nowrap chips, buttons and fields at their container width', () => {
    for (const sel of ['.chip {', '.btn {', '.field {']) {
      const body = rule(base, sel);
      expect(body, sel).toContain('max-width: 100%');
      expect(body, sel).toContain('min-width: 0');
    }
    expect(rule(base, '.segmented {')).toContain('overflow-x: auto');
  });

  it('grid columns can shrink to zero, never to min-content', () => {
    expect(base).toContain('minmax(min(240px, 100%), 1fr)');
    expect(base).toContain('.grid { grid-template-columns: minmax(0, 1fr); }');
    expect(base).not.toContain('grid-template-columns: 1fr;');
  });

  it('phone page gutters shrink and respect safe areas', () => {
    expect(base).toContain('padding-left: max(var(--space-3), var(--safe-left))');
    expect(base).toContain('padding-right: max(var(--space-3), var(--safe-right))');
    expect(rule(base, '.page {')).toContain('min-width: 0');
  });

  it('glass cards cannot exceed their container', () => {
    const body = rule(glass, '.glass-card {');
    expect(body).toContain('min-width: 0');
    expect(body).toContain('max-width: 100%');
  });
});

describe('app shell', () => {
  it('content clips sideways; sticky topbar is outside it', () => {
    const content = rule(shell, '.content {');
    expect(content).toContain('overflow-x: clip');
    expect(content).toContain('min-width: 0');
    expect(content).toContain('max-width: 100%');
    // Topbar stays sticky and is width-capped inside its margins.
    const topbar = rule(shell, '.topbar {');
    expect(topbar).toContain('position: sticky');
    expect(topbar).toContain('max-width: calc(100% - 24px)');
  });

  it('viewport meta is device-width at scale 1 (not the bug)', () => {
    expect(indexHtml).toContain('width=device-width, initial-scale=1.0');
    expect(indexHtml).toContain('viewport-fit=cover');
  });
});

describe('watch page layout', () => {
  it('single-column layout is minmax(0,1fr), not min-content sized', () => {
    expect(rule(watch, '.layout {')).toContain(
      'grid-template-columns: minmax(0, 1fr)');
    expect(rule(watch, '.main, .upnext')).toContain('min-width: 0');
    expect(rule(watch, '.stack {')).toContain(
      'grid-template-columns: minmax(0, 1fr)');
  });

  it('stage and video fit the column (native overlay follows this rect)', () => {
    for (const sel of ['.stage {', 'video {', '.audio-art {']) {
      const body = rule(watch, sel);
      expect(body, sel).toContain('max-width: 100%');
    }
    expect(rule(watch, 'video {')).toContain('width: 100%');
  });

  it('title, channel, description URLs and stream label break anywhere', () => {
    for (const sel of ['.title {', '.meta .chan', '.desc p', '.stream-label']) {
      expect(rule(watch, sel), sel).toContain('overflow-wrap: anywhere');
    }
  });

  it('Subscribe keeps its label and wraps instead of clipping', () => {
    const btn = rule(watch, '.meta .btn');
    expect(btn).toContain('flex: none');
    expect(btn).toContain('white-space: nowrap');
    // The meta row itself is a wrapping row in the template.
    expect(watch).toContain('class="row wrap meta"');
  });

  it('action chips wrap inside the row', () => {
    expect(watch).toContain('class="row wrap actions"');
    expect(rule(watch, '.actions .chip')).toContain('white-space: normal');
  });

  it('native controls and comments button stay inside the column', () => {
    expect(rule(watch, '.native-controls {')).toContain('max-width: 100%');
    expect(rule(watch, ".native-controls input[type='range']"))
      .toContain('min-width: 0');
    expect(rule(watch, '.comments-button {')).toContain('max-width: 100%');
    expect(rule(watch, '.cb-preview, .cb-skeleton')).toContain('min-width: 0');
  });

  it('playlist sheet form cannot push Create off-edge', () => {
    expect(rule(watch, 'form.row {')).toContain('flex-wrap: wrap');
    expect(rule(watch, 'form.row .field')).toContain('min-width: 0');
  });
});

describe('up-next video card rows', () => {
  it('thumb shrinks instead of a fixed 168px + min-content info', () => {
    const thumb = rule(card, '.vc.row .thumb');
    expect(thumb).toContain('flex: 0 1 168px');
    expect(thumb).not.toContain('flex: none');
    expect(rule(card, '.vc.row .info')).toContain('min-width: 0');
    expect(rule(card, '.vc {')).toContain('max-width: 100%');
  });

  it('card title/channel break anywhere and chips wrap', () => {
    expect(rule(card, '.title {')).toContain('overflow-wrap: anywhere');
    expect(rule(card, '.acts {')).toContain('flex-wrap: wrap');
  });
});

describe('native overlay bounds at phone widths', () => {
  it('clamps a too-wide stage rect to a 360px viewport', () => {
    // Even if a layout regression made the placeholder wider than the
    // screen, the overlay must never extend past the right edge.
    const b = nativeBoundsForRect(
      { x: 12, y: 100, width: 500, height: 281 },
      { width: 360, height: 800 });
    expect(b.visible).toBe(true);
    expect(b.x).toBe(12);
    expect(b.x + b.width).toBe(360);
  });

  it('passes a correctly fitted 360px stage through unchanged', () => {
    // 360 - 2*12px page gutters = 336 wide, 16:9 => 189 high.
    expect(nativeBoundsForRect(
      { x: 12, y: 100, width: 336, height: 189 },
      { width: 360, height: 800 }))
      .toEqual({ x: 12, y: 100, width: 336, height: 189, visible: true });
  });
});

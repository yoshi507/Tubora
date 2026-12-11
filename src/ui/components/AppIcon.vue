<script lang="ts">
/**
 * AppIcon — Tubora's inline SVG icon set (no emoji-as-icon, no icon lib).
 *
 * Usage: <AppIcon name="shorts" />  <AppIcon name="like" :filled="active" :size="22" />
 * All glyphs are hand-drawn generic geometric shapes on a 24x24 grid,
 * stroked with currentColor so they inherit text colour / active states.
 * `filled` renders the solid variant (nav + like/dislike active states).
 * Decorative by default (aria-hidden); label the surrounding control.
 */
export type AppIconName =
  | 'home' | 'shorts' | 'subscriptions' | 'library' | 'more' | 'search'
  | 'profile' | 'avatar' | 'channel' | 'like' | 'dislike' | 'mute' | 'volume'
  | 'bookmark' | 'save' | 'clock' | 'watch-later' | 'share' | 'settings'
  | 'customise' | 'sparkles' | 'audio-only' | 'headphones' | 'music'
  | 'playlist' | 'queue' | 'download' | 'shield' | 'captions' | 'sleep'
  | 'moon' | 'lyrics' | 'shuffle' | 'repeat' | 'skip-next' | 'skip-prev'
  | 'play' | 'pause' | 'heart' | 'eye' | 'chevron-right' | 'chevron-left'
  | 'chevron-up' | 'chevron-down' | 'close' | 'check' | 'plus' | 'video'
  | 'history' | 'trending' | 'bell' | 'sync' | 'warning' | 'edit' | 'device'
  | 'comment' | 'pin' | 'seek-back-10' | 'seek-forward-10'
  | 'fullscreen' | 'fullscreen-exit';
</script>
<script setup lang="ts">
import { computed } from 'vue';

const props = withDefaults(defineProps<{
  name: AppIconName;
  /** Width/height in px (or any CSS length). */
  size?: number | string;
  /** Solid variant for active/selected states. */
  filled?: boolean;
}>(), { size: 24, filled: false });

interface Shape {
  d?: string;
  circle?: [number, number, number];
  rect?: [number, number, number, number, number?];
  /** Always solid (dots, play triangles inside outlines). */
  solid?: boolean;
  /** Detail line that must stay unfilled even in the filled variant. */
  noFill?: boolean;
  /** Detail that would vanish inside a solid fill — hidden when filled. */
  hideWhenFilled?: boolean;
  transform?: string;
}
const p = (d: string, extra: Partial<Shape> = {}): Shape => ({ d, ...extra });
const c = (cx: number, cy: number, r: number, extra: Partial<Shape> = {}): Shape => ({ circle: [cx, cy, r], ...extra });
const r = (x: number, y: number, w: number, h: number, rx = 0, extra: Partial<Shape> = {}): Shape => ({ rect: [x, y, w, h, rx], ...extra });

const thumb: Shape[] = [
  r(3, 11, 4, 9, 1),
  p('M7 20v-9l4.6-7.1c.3-.5 1-.7 1.6-.4.9.4 1.3 1.4 1.1 2.4L13.7 10H19a2 2 0 0 1 2 2.4l-1.1 5.9A2 2 0 0 1 17.9 20H7'),
];
const speaker = p('M4 9.5v5h3.5L12 18.5v-13L7.5 9.5H4Z');
const clockShapes: Shape[] = [c(12, 12, 8.5), p('M12 7.5V12l3.2 2', { noFill: true })];
const profileShapes: Shape[] = [c(12, 8, 3.8), p('M4.8 20.2c1.4-3.4 4-5.1 7.2-5.1s5.8 1.7 7.2 5.1')];
const musicShapes: Shape[] = [
  p('M9.5 18.2V6.3L19 4.2v11.1'),
  c(6.8, 18.2, 2.7), c(16.3, 15.3, 2.7),
];
const moonShapes: Shape[] = [p('M20 14.6A8.6 8.6 0 1 1 9.4 4a7 7 0 0 0 10.6 10.6Z')];
const headphonesShapes: Shape[] = [
  p('M4.5 17.5v-4a7.5 7.5 0 0 1 15 0v4'),
  r(3, 13.5, 4.2, 7, 2), r(16.8, 13.5, 4.2, 7, 2),
];

const ICONS: Record<string, Shape[]> = {
  home: [
    p('M3.5 10.8 12 3.2l8.5 7.6'),
    p('M5.5 9.2V20.5h13V9.2'),
    p('M9.8 20.5v-5.8h4.4v5.8', { noFill: true, hideWhenFilled: true }),
  ],
  // Shorts: play triangle in a tall rounded rect (portrait video), not lightning.
  shorts: [
    r(7, 2.8, 10, 18.4, 3.2),
    p('M10.6 9.2 15.4 12l-4.8 2.8Z', { solid: true, hideWhenFilled: true }),
  ],
  subscriptions: [
    p('M7 4h10', { noFill: true }),
    r(3, 7.5, 18, 12.5, 2.2),
    p('M10.4 11 14.8 13.7l-4.4 2.7Z', { solid: true, hideWhenFilled: true }),
  ],
  library: [
    r(3.5, 4, 17, 16, 2.2),
    p('M7.5 9h9M7.5 13h9M7.5 17h5.5', { noFill: true, hideWhenFilled: true }),
  ],
  more: [c(5, 12, 1.7, { solid: true }), c(12, 12, 1.7, { solid: true }), c(19, 12, 1.7, { solid: true })],
  search: [c(11, 11, 6.8), p('M16.2 16.2 20.8 20.8', { noFill: true })],
  profile: profileShapes,
  avatar: profileShapes,
  channel: [
    r(3, 5, 18, 14, 3),
    c(12, 10.8, 2.5, { hideWhenFilled: true }),
    p('M7.8 16.8c1-1.9 2.4-2.8 4.2-2.8s3.2.9 4.2 2.8', { noFill: true, hideWhenFilled: true }),
  ],
  like: thumb,
  dislike: thumb.map((s) => ({ ...s, transform: 'rotate(180 12 12)' })),
  mute: [speaker, p('M15.8 9.8l4.7 4.7M20.5 9.8l-4.7 4.7', { noFill: true })],
  volume: [
    speaker,
    p('M15.3 9.3a4.2 4.2 0 0 1 0 5.4', { noFill: true }),
    p('M17.8 6.8a7.8 7.8 0 0 1 0 10.4', { noFill: true }),
  ],
  bookmark: [p('M6.8 3.5h10.4V20.5L12 16.2l-5.2 4.3Z')],
  clock: clockShapes,
  share: [
    p('M12 15.5V4.2M8.2 7.6 12 3.8l3.8 3.8', { noFill: true }),
    p('M5 13v6.5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V13'),
  ],
  settings: [
    p('M10 5.1 10.2 2.7h3.6l.2 2.4 1.5.6 1.8-1.6 2.6 2.6-1.6 1.8.6 1.5 2.4.2v3.6l-2.4.2-.6 1.5 1.6 1.8-2.6 2.6-1.8-1.6-1.5.6-.2 2.4h-3.6l-.2-2.4-1.5-.6-1.8 1.6-2.6-2.6 1.6-1.8-.6-1.5-2.4-.2v-3.6l2.4-.2.6-1.5-1.6-1.8 2.6-2.6 1.8 1.6 1.5-.6Z'),
    c(12, 12, 3.1, { noFill: true, hideWhenFilled: true }),
  ],
  customise: [
    p('M4 7h9M17.5 7H20M4 12h3.5M12 12h8M4 17h11M19.5 17H20', { noFill: true }),
    c(15.2, 7, 2.1), c(9.7, 12, 2.1), c(17.2, 17, 2.1),
  ],
  sparkles: [
    p('M11 3.5l1.7 4.8 4.8 1.7-4.8 1.7L11 16.5l-1.7-4.8L4.5 10l4.8-1.7Z'),
    p('M18.2 15.2l.9 2.4 2.4.9-2.4.9-.9 2.4-.9-2.4-2.4-.9 2.4-.9Z'),
  ],
  headphones: headphonesShapes,
  music: musicShapes,
  playlist: [
    p('M4 6h13M4 11h13M4 16h7', { noFill: true }),
    p('M14.8 14.6 20 17.6l-5.2 3Z', { solid: true }),
  ],
  queue: [
    p('M8.5 6H20M8.5 12H20M8.5 18H20', { noFill: true }),
    c(4.6, 6, 1.4, { solid: true }), c(4.6, 12, 1.4, { solid: true }), c(4.6, 18, 1.4, { solid: true }),
  ],
  download: [
    p('M12 4v10.5M7.2 10.8 12 15.6l4.8-4.8', { noFill: true }),
    p('M4.5 19.5h15', { noFill: true }),
  ],
  shield: [
    p('M12 3.2 19 5.6V11c0 4.9-2.9 8.3-7 9.8C7.9 19.3 5 15.9 5 11V5.6Z'),
    p('m9 11.6 2.1 2.1 4-4.2', { noFill: true, hideWhenFilled: true }),
  ],
  captions: [
    r(3, 5.5, 18, 13, 2.5),
    p('M6.8 11.8h4M13.4 11.8h3.8M6.8 15.4h6.4', { noFill: true, hideWhenFilled: true }),
  ],
  sleep: moonShapes,
  moon: moonShapes,
  lyrics: [
    r(9.2, 3, 5.6, 10.5, 2.8),
    p('M5.8 11a6.2 6.2 0 0 0 12.4 0M12 17.2V20.8', { noFill: true }),
  ],
  shuffle: [
    p('M4 6.5h3.8l8.4 11H20M20 6.5h-3.8l-2.6 3.4M4 17.5h3.8l2.6-3.4', { noFill: true }),
    p('m17.2 4 2.8 2.5-2.8 2.5M17.2 15l2.8 2.5-2.8 2.5', { noFill: true }),
  ],
  repeat: [
    p('M20.3 8.2A8 8 0 0 0 5.6 5.4L4 7M3.7 15.8a8 8 0 0 0 14.7 2.8L20 17', { noFill: true }),
    p('M4 3.8V7h3.2M20 20.2V17h-3.2', { noFill: true }),
  ],
  'skip-next': [
    p('M5.5 5.8v12.4L15 12Z', { solid: true }),
    r(16.6, 5.8, 2.6, 12.4, 0.8, { solid: true }),
  ],
  'skip-prev': [
    p('M18.5 5.8v12.4L9 12Z', { solid: true }),
    r(4.8, 5.8, 2.6, 12.4, 0.8, { solid: true }),
  ],
  play: [p('M8 5.2v13.6L19 12Z')],
  pause: [r(6.5, 5.2, 3.6, 13.6, 1, { solid: true }), r(13.9, 5.2, 3.6, 13.6, 1, { solid: true })],
  heart: [p('M12 20.3S4.2 15.4 4.2 9.9A4.5 4.5 0 0 1 12 7.2a4.5 4.5 0 0 1 7.8 2.7c0 5.5-7.8 10.4-7.8 10.4Z')],
  eye: [
    p('M2.8 12S6.2 5.8 12 5.8 21.2 12 21.2 12 17.8 18.2 12 18.2 2.8 12 2.8 12Z'),
    c(12, 12, 3, { hideWhenFilled: true }),
  ],
  'chevron-right': [p('m9 5 7 7-7 7', { noFill: true })],
  'chevron-left': [p('m15 5-7 7 7 7', { noFill: true })],
  'chevron-up': [p('m5 15 7-7 7 7', { noFill: true })],
  'chevron-down': [p('m5 9 7 7 7-7', { noFill: true })],
  close: [p('M6 6l12 12M18 6 6 18', { noFill: true })],
  check: [p('m4.8 12.6 4.7 4.7L19.2 7.2', { noFill: true })],
  plus: [p('M12 5v14M5 12h14', { noFill: true })],
  video: [
    r(3, 6, 13, 12, 2.5),
    p('m16 10.6 5-3v8.8l-5-3'),
  ],
  history: [
    p('M4.2 5.2v4.6h4.6', { noFill: true }),
    p('M4.6 9.8a8 8 0 1 1-.6 5.4', { noFill: true }),
    p('M12 8.2V12l3 1.9', { noFill: true }),
  ],
  trending: [
    p('m4 16.5 5-5 3.4 3.2L19 7.8', { noFill: true }),
    p('M14.6 7.6H19V12', { noFill: true }),
  ],
  bell: [
    p('M6.2 16.2v-4.7a5.8 5.8 0 0 1 11.6 0v4.7l1.4 2.8H4.8Z'),
    p('M10.2 21a2 2 0 0 0 3.6 0', { noFill: true }),
  ],
  sync: [
    p('M20 12a8 8 0 0 1-13.4 5.6L4.2 15.2M4 12a8 8 0 0 1 13.4-5.6l2.4 2.4', { noFill: true }),
    p('M19.8 4.6v4.6h-4.6M4.2 19.4v-4.6h4.6', { noFill: true }),
  ],
  warning: [
    p('M12 4.2 21 19.8H3Z'),
    p('M12 10v4.2', { noFill: true, hideWhenFilled: true }),
    c(12, 17, 0.9, { solid: true, hideWhenFilled: true }),
  ],
  edit: [
    p('m4.5 19.5 1-3.8L16.4 4.8a2 2 0 0 1 2.9 2.9L8.4 18.5Z'),
    p('m14.6 6.6 2.9 2.9', { noFill: true, hideWhenFilled: true }),
  ],
  // Speech bubble with two text lines.
  comment: [
    p('M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H12l-4.6 4.2v-4.2H6.5A2.5 2.5 0 0 1 4 13.5Z'),
    p('M7.5 8h9M7.5 11.4h5.5', { noFill: true, hideWhenFilled: true }),
  ],
  pin: [
    p('M9 4h6l-.8 5.2L17 12H7l2.8-2.8Z'),
    p('M12 12v8', { noFill: true }),
  ],
  // Replay/forward-10: near-full circular arrow around a hand-drawn "10".
  'seek-back-10': [
    p('M5.6 6.2A8.6 8.6 0 1 1 3.4 12.4', { noFill: true }),
    p('M3.1 3.6v3.6h3.6', { noFill: true }),
    p('M9.4 9.7v4.6M8.6 10.5l.8-.8', { noFill: true }),
    p('M14.3 9.7c1.2 0 2 .9 2 2.3s-.8 2.3-2 2.3-2-.9-2-2.3.8-2.3 2-2.3Z', { noFill: true }),
  ],
  'seek-forward-10': [
    p('M18.4 6.2A8.6 8.6 0 1 0 20.6 12.4', { noFill: true }),
    p('M20.9 3.6v3.6h-3.6', { noFill: true }),
    p('M9.4 9.7v4.6M8.6 10.5l.8-.8', { noFill: true }),
    p('M14.3 9.7c1.2 0 2 .9 2 2.3s-.8 2.3-2 2.3-2-.9-2-2.3.8-2.3 2-2.3Z', { noFill: true }),
  ],
  fullscreen: [
    p('M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5', { noFill: true }),
  ],
  'fullscreen-exit': [
    p('M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5', { noFill: true }),
  ],
  device: [
    r(7, 3, 10, 18, 2.2),
    p('M10.4 17.8h3.2', { noFill: true, hideWhenFilled: true }),
  ],
};
// Aliases share the canonical glyph.
ICONS.save = ICONS.bookmark;
ICONS['watch-later'] = ICONS.clock;
ICONS['audio-only'] = ICONS.headphones;

const shapes = computed(() => (ICONS[props.name] ?? ICONS.sparkles)
  .filter((s) => !(props.filled && s.hideWhenFilled)));
const dim = computed(() => (typeof props.size === 'number' ? `${props.size}px` : props.size));
const fillOf = (s: Shape) => (s.solid || (props.filled && !s.noFill) ? 'currentColor' : 'none');
</script>
<template>
  <svg
    class="app-icon"
    :width="dim"
    :height="dim"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    <template
      v-for="(s, i) in shapes"
      :key="i"
    >
      <path
        v-if="s.d"
        :d="s.d"
        :fill="fillOf(s)"
        :transform="s.transform"
      />
      <circle
        v-else-if="s.circle"
        :cx="s.circle[0]"
        :cy="s.circle[1]"
        :r="s.circle[2]"
        :fill="fillOf(s)"
        :transform="s.transform"
      />
      <rect
        v-else-if="s.rect"
        :x="s.rect[0]"
        :y="s.rect[1]"
        :width="s.rect[2]"
        :height="s.rect[3]"
        :rx="s.rect[4] ?? 0"
        :fill="fillOf(s)"
        :transform="s.transform"
      />
    </template>
  </svg>
</template>
<style scoped>
.app-icon { display: inline-block; flex: none; vertical-align: middle; }
</style>

/**
 * Playback core for Tubora (original MIT code).
 * Shaka Player handles DASH/HLS where supported; a plain muxed/audio format
 * via `video.src` is the fallback (and the audio-only path). Shaka is loaded
 * dynamically so importing this module never touches `window` (tests, SSR).
 */
import type shaka from 'shaka-player';
import type { StreamFormat, VideoDetails, VideoSummary } from '@/core/types';
import type { SponsorSegment } from '@/core/extraction';
import {
  backgroundAudio, mediaActionToCommand, shouldSyncPosition,
  toNowPlaying, toPlaybackState,
} from './backgroundAudio';
import type {
  BackgroundAudioBridge, MediaActionEvent, PluginListenerHandle,
  PositionSyncMark,
} from './backgroundAudio';

export type { SponsorSegment };
export type { MediaActionEvent, NowPlayingInfo } from './backgroundAudio';

/* ------------------------------------------------------------ pure helpers */

function heightOf(format: StreamFormat): number {
  const m = format.qualityLabel?.match(/(\d{3,4})p/);
  return m ? Number(m[1]) : 0;
}

/**
 * Pick a single playable format.
 * - audioOnly: best audio-only stream, else best muxed (audio still plays).
 * - video: best muxed stream (has sound in one file) up to `maxHeight`,
 *   else the best video-only stream — callers should prefer a DASH/HLS
 *   manifest over a video-only format, which has no audio track.
 */
export function chooseFormat(
  formats: StreamFormat[], audioOnly = false, maxHeight = 1080,
): StreamFormat | undefined {
  const usable = formats.filter((f) => f.url);
  if (!usable.length) return undefined;
  const byBitrate = (a: StreamFormat, b: StreamFormat) =>
    (b.bitrate ?? 0) - (a.bitrate ?? 0);
  if (audioOnly) {
    const audio = usable.filter((f) => f.hasAudio && !f.hasVideo).sort(byBitrate);
    if (audio.length) return audio[0];
    return usable.filter((f) => f.hasAudio).sort(byBitrate)[0] ?? usable[0];
  }
  const muxed = usable.filter((f) => f.hasAudio && f.hasVideo);
  if (muxed.length) {
    const withinCap = muxed.filter((f) => heightOf(f) === 0 || heightOf(f) <= maxHeight);
    const pool = withinCap.length ? withinCap : muxed;
    return [...pool].sort((a, b) =>
      heightOf(b) - heightOf(a) || byBitrate(a, b))[0];
  }
  const videoOnly = usable.filter((f) => f.hasVideo);
  if (videoOnly.length) {
    return [...videoOnly].sort((a, b) =>
      heightOf(b) - heightOf(a) || byBitrate(a, b))[0];
  }
  return usable.sort(byBitrate)[0];
}

/** `m:ss` under an hour, `h:mm:ss` above. NaN/negative clamp to `0:00`. */
export function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** Segment covering `timeSec` whose category is enabled, else null. */
export function segmentAt(
  segments: SponsorSegment[], timeSec: number, categories: readonly string[],
): SponsorSegment | null {
  const enabled = new Set(categories);
  return segments.find((s) => enabled.has(s.category)
    && s.actionType !== 'mute' && s.actionType !== 'poi'
    && timeSec >= s.startSec && timeSec < s.endSec - 0.25) ?? null;
}

/* ------------------------------------------------------------- sleep timer */

export type SleepMode = 'off' | 'minutes' | 'end-of-video';
export interface SleepTimerState { mode: SleepMode; endsAt: number | null }
export type SleepAction = 'none' | 'pause-now';

/** Pure decision: should playback pause right now? */
export function nextSleepAction(
  timer: SleepTimerState, nowMs: number, opts: { ended?: boolean } = {},
): SleepAction {
  if (timer.mode === 'minutes' && timer.endsAt !== null && nowMs >= timer.endsAt) {
    return 'pause-now';
  }
  if (timer.mode === 'end-of-video' && opts.ended) return 'pause-now';
  return 'none';
}

export class SleepTimer {
  state: SleepTimerState = { mode: 'off', endsAt: null };
  constructor(private now: () => number = Date.now) {}
  setMinutes(minutes: number): void {
    this.state = minutes > 0
      ? { mode: 'minutes', endsAt: this.now() + minutes * 60_000 }
      : { mode: 'off', endsAt: null };
  }
  setEndOfVideo(): void { this.state = { mode: 'end-of-video', endsAt: null }; }
  cancel(): void { this.state = { mode: 'off', endsAt: null }; }
  get remainingSec(): number | null {
    return this.state.endsAt === null
      ? null : Math.max(0, Math.round((this.state.endsAt - this.now()) / 1000));
  }
  /** Returns true (and disarms) when the timer fires. */
  check(opts: { ended?: boolean } = {}): boolean {
    if (nextSleepAction(this.state, this.now(), opts) === 'pause-now') {
      this.cancel();
      return true;
    }
    return false;
  }
}

/* ------------------------------------------------------------------- queue */

export type RepeatMode = 'off' | 'all' | 'one';

export class Queue<T extends { id: string } = VideoSummary> {
  private items: T[] = [];
  private order: number[] = []; // indices into items, playback order
  private cursor = -1; // position within order
  repeat: RepeatMode = 'off';
  shuffled = false;

  constructor(private rng: () => number = Math.random) {}

  get length(): number { return this.items.length; }
  get current(): T | null {
    return this.cursor >= 0 ? this.items[this.order[this.cursor]] ?? null : null;
  }
  get index(): number { return this.cursor >= 0 ? this.order[this.cursor] : -1; }
  /** Items in playback order. */
  get list(): T[] { return this.order.map((i) => this.items[i]); }
  get hasNext(): boolean {
    return this.repeat !== 'off' || this.cursor < this.order.length - 1;
  }
  get hasPrev(): boolean { return this.repeat === 'all' || this.cursor > 0; }

  setItems(items: T[], startIndex = 0): T | null {
    this.items = [...items];
    this.order = items.map((_, i) => i);
    this.shuffled = false;
    this.cursor = items.length ? Math.min(Math.max(startIndex, 0), items.length - 1) : -1;
    return this.current;
  }
  add(item: T, opts: { playNext?: boolean } = {}): void {
    this.items.push(item);
    const idx = this.items.length - 1;
    if (opts.playNext && this.cursor >= 0) this.order.splice(this.cursor + 1, 0, idx);
    else this.order.push(idx);
    if (this.cursor === -1) this.cursor = 0;
  }
  addMany(items: T[]): void { for (const i of items) this.add(i); }
  remove(id: string): boolean {
    const at = this.order.findIndex((i) => this.items[i].id === id);
    if (at === -1) return false;
    const [removed] = this.order.splice(at, 1);
    this.items.splice(removed, 1);
    this.order = this.order.map((i) => (i > removed ? i - 1 : i));
    if (at < this.cursor) this.cursor -= 1;
    if (this.cursor >= this.order.length) this.cursor = this.order.length - 1;
    return true;
  }
  clear(): void { this.items = []; this.order = []; this.cursor = -1; this.shuffled = false; }
  jumpTo(id: string): T | null {
    const at = this.order.findIndex((i) => this.items[i].id === id);
    if (at === -1) return null;
    this.cursor = at;
    return this.current;
  }
  peekNext(): T | null {
    if (!this.order.length) return null;
    if (this.repeat === 'one') return this.current;
    const next = this.cursor + 1;
    if (next < this.order.length) return this.items[this.order[next]];
    return this.repeat === 'all' ? this.items[this.order[0]] : null;
  }
  /**
   * Advance. `manual=false` is the auto-advance on `ended`, where repeat-one
   * replays the current item; a manual next always moves on.
   */
  next(manual = true): T | null {
    if (!this.order.length) return null;
    if (!manual && this.repeat === 'one') return this.current;
    if (this.cursor + 1 < this.order.length) {
      this.cursor += 1;
      return this.current;
    }
    if (this.repeat === 'all' || (!manual && this.repeat === 'one')) {
      this.cursor = 0;
      return this.current;
    }
    return null;
  }
  prev(): T | null {
    if (!this.order.length) return null;
    if (this.cursor > 0) { this.cursor -= 1; return this.current; }
    if (this.repeat === 'all') {
      this.cursor = this.order.length - 1;
      return this.current;
    }
    return this.current;
  }
  setShuffle(on: boolean): void {
    if (on === this.shuffled) return;
    this.shuffled = on;
    const currentIdx = this.index;
    if (on) {
      const rest = this.order.filter((i) => i !== currentIdx);
      for (let i = rest.length - 1; i > 0; i -= 1) {
        const j = Math.floor(this.rng() * (i + 1));
        [rest[i], rest[j]] = [rest[j], rest[i]];
      }
      this.order = currentIdx >= 0 ? [currentIdx, ...rest] : rest;
      this.cursor = currentIdx >= 0 ? 0 : this.cursor;
    } else {
      this.order = this.items.map((_, i) => i);
      this.cursor = currentIdx;
    }
  }
  cycleRepeat(): RepeatMode {
    this.repeat = this.repeat === 'off' ? 'all' : this.repeat === 'all' ? 'one' : 'off';
    return this.repeat;
  }
}

/* ----------------------------------------------------------- player control */

export interface LoadOptions {
  audioOnly?: boolean;
  startAtSec?: number;
  autoplay?: boolean;
  sponsorSegments?: SponsorSegment[];
  maxHeight?: number;
}
export interface PlayerCallbacks {
  onPosition?: (positionSec: number, durationSec: number) => void;
  onStateChange?: (playing: boolean) => void;
  onEnded?: () => void;
  onSkip?: (segment: SponsorSegment) => void;
  /** Resolve the next queue summary into playable details. */
  loadNext?: (summary: VideoSummary) => Promise<VideoDetails>;
  onError?: (error: Error) => void;
}
export const DEFAULT_SKIP_CATEGORIES = ['sponsor', 'selfpromo', 'interaction'] as const;

export class PlayerController {
  readonly queue = new Queue<VideoSummary>();
  readonly sleepTimer = new SleepTimer();
  private video: HTMLVideoElement | null = null;
  private shakaPlayer: shaka.Player | null = null;
  private shakaFailed = false;
  private details: VideoDetails | null = null;
  private segments: SponsorSegment[] = [];
  private skipCategories: readonly string[] = DEFAULT_SKIP_CATEGORIES;
  private skipEnabled = true;
  private sleepInterval: ReturnType<typeof setInterval> | null = null;
  private detachFns: (() => void)[] = [];
  // Background audio (native foreground service / web Media Session mirror).
  private bgListener: PluginListenerHandle | null = null;
  private bgSubscribed = false;
  private bgActive = false;
  private notificationPermissionRequested = false;
  private lastPositionSync: PositionSyncMark | null = null;

  constructor(
    private callbacks: PlayerCallbacks = {},
    private bg: BackgroundAudioBridge = backgroundAudio,
  ) {}

  get current(): VideoDetails | null { return this.details; }
  get playing(): boolean { return Boolean(this.video && !this.video.paused); }
  get positionSec(): number { return this.video?.currentTime ?? 0; }
  get durationSec(): number {
    const d = this.video?.duration;
    return d && Number.isFinite(d) ? d : this.details?.durationSec ?? 0;
  }

  setSkipCategories(categories: readonly string[], enabled = true): void {
    this.skipCategories = categories;
    this.skipEnabled = enabled;
  }

  async attach(videoEl: HTMLVideoElement): Promise<void> {
    this.detachListeners();
    this.video = videoEl;
    const on = (type: string, fn: () => void) => {
      videoEl.addEventListener(type, fn);
      this.detachFns.push(() => videoEl.removeEventListener(type, fn));
    };
    on('timeupdate', () => this.handleTimeUpdate());
    on('play', () => this.handlePlayEvent());
    on('pause', () => this.handlePauseEvent());
    // External seeks (sponsor skip sets currentTime directly) land here;
    // seek() itself syncs immediately, this catches the rest.
    on('seeked', () => this.syncBackgroundPosition(true));
    on('ended', () => { void this.handleEnded(); });
    on('error', () => {
      const err = videoEl.error;
      if (err) this.callbacks.onError?.(new Error(`Media error ${err.code}: ${err.message}`));
    });
    this.subscribeBackgroundAudio();
    await this.ensureShaka();
    this.startSleepWatcher();
  }

  /** Subscribe to lock-screen/notification actions, once per controller. */
  private subscribeBackgroundAudio(): void {
    if (this.bgSubscribed) return;
    this.bgSubscribed = true;
    void this.bg.addMediaActionListener((event) => this.handleMediaAction(event))
      .then((handle) => {
        // destroy() may have run while subscribing; don't leak the handle.
        if (!this.bgSubscribed) { void handle.remove(); return; }
        this.bgListener = handle;
      })
      .catch(() => undefined); // bridge never rejects; belt and braces
  }

  private handleMediaAction(event: MediaActionEvent): void {
    const command = mediaActionToCommand(event);
    if (!command) return;
    switch (command.type) {
      case 'play': void this.play().catch(() => undefined); break;
      case 'pause': this.pause(); break;
      case 'next': void this.playNext(); break;
      case 'previous': void this.playPrev(); break;
      case 'seek': this.seek(command.positionSec); break;
      case 'stop':
        this.pause();
        void this.stopBackgroundAudio();
        break;
    }
  }

  private handlePlayEvent(): void {
    this.callbacks.onStateChange?.(true);
    if (this.details) {
      if (this.bgActive) {
        void this.bg.setPlaybackState(
          toPlaybackState(true, this.positionSec, this.durationSec));
      } else {
        // First play, or resume after stop/ended tore the service down:
        // setPlaybackState alone may not recreate the notification.
        this.bgActive = true;
        void this.bg.setNowPlaying(this.nowPlayingInfo(true));
      }
      this.markPositionSync(true);
    }
    this.requestNotificationPermissionOnce();
  }

  private handlePauseEvent(): void {
    this.callbacks.onStateChange?.(false);
    // bgActive guard: a pause event queued before a stop action / ended /
    // destroy must not resurrect the service after stop().
    if (this.details && this.bgActive) {
      void this.bg.setPlaybackState(
        toPlaybackState(false, this.positionSec, this.durationSec));
      this.markPositionSync(false);
    }
  }

  /** Ask once, on the first native play (never on web/desktop). */
  private requestNotificationPermissionOnce(): void {
    if (this.notificationPermissionRequested || !this.bg.isNativeAvailable()) return;
    this.notificationPermissionRequested = true;
    void this.bg.requestNotificationPermission().then(({ granted }) => {
      // The now-playing notification may have been suppressed pre-grant;
      // refresh it so it appears without waiting for the next track.
      if (granted && this.details && this.bgActive) {
        void this.bg.setNowPlaying(this.nowPlayingInfo(this.playing));
      }
    }).catch(() => undefined);
  }

  /** Now-playing payload, preferring the element's real duration. */
  private nowPlayingInfo(playing: boolean, positionSec = this.positionSec) {
    const details = this.details as VideoDetails;
    return toNowPlaying(
      { ...details, durationSec: this.durationSec || details.durationSec },
      playing, positionSec);
  }

  private markPositionSync(playing: boolean): void {
    this.lastPositionSync = {
      positionSec: this.positionSec, atMs: Date.now(), playing,
    };
  }

  /** Push position/play state out, throttled unless `force` (seek). */
  private syncBackgroundPosition(force = false): void {
    if (!this.details || !this.bgActive) return;
    const playing = this.playing;
    if (!force && !shouldSyncPosition(
      this.lastPositionSync, this.positionSec, playing, Date.now(),
      { playbackRate: this.video?.playbackRate },
    )) return;
    // A forced sync to the position we just synced (seek() then `seeked`)
    // is a duplicate native call; skip it.
    if (force && this.lastPositionSync
      && Math.abs(this.positionSec - this.lastPositionSync.positionSec) < 0.5
      && Date.now() - this.lastPositionSync.atMs < 1000) return;
    void this.bg.setPlaybackState(
      toPlaybackState(playing, this.positionSec, this.durationSec));
    this.markPositionSync(playing);
  }

  private async stopBackgroundAudio(): Promise<void> {
    this.bgActive = false;
    this.lastPositionSync = null;
    await this.bg.stop();
  }

  private async ensureShaka(): Promise<shaka.Player | null> {
    if (this.shakaPlayer || this.shakaFailed || !this.video) return this.shakaPlayer;
    try {
      const mod = await import('shaka-player');
      const shakaLib = mod.default;
      shakaLib.polyfill?.installAll?.();
      if (!shakaLib.Player.isBrowserSupported()) { this.shakaFailed = true; return null; }
      this.shakaPlayer = new shakaLib.Player();
      await this.shakaPlayer.attach(this.video);
      this.shakaPlayer.configure({
        streaming: { bufferingGoal: 30, rebufferingGoal: 2 },
        abr: { enabled: true },
      });
      return this.shakaPlayer;
    } catch {
      this.shakaFailed = true; // native src fallback still works
      return null;
    }
  }

  async load(details: VideoDetails, opts: LoadOptions = {}): Promise<void> {
    if (!this.video) throw new Error('PlayerController.load called before attach()');
    this.details = details;
    this.segments = opts.sponsorSegments ?? [];
    const startAt = Math.max(0, opts.startAtSec ?? 0);
    const audioOnly = opts.audioOnly ?? false;
    const player = audioOnly ? null : await this.ensureShaka();
    let loaded = false;

    if (player && (details.dashManifestUrl || details.hlsManifestUrl)) {
      try {
        await player.load(
          (details.dashManifestUrl ?? details.hlsManifestUrl) as string, startAt);
        loaded = true;
      } catch { loaded = false; }
    }
    if (!loaded) {
      const format = chooseFormat(details.formats, audioOnly, opts.maxHeight);
      const nativeHls = details.hlsManifestUrl
        && this.video.canPlayType('application/vnd.apple.mpegurl');
      const src = audioOnly ? format?.url
        : nativeHls ? details.hlsManifestUrl : format?.url ?? details.hlsManifestUrl;
      if (!src) throw new Error('No playable stream for this video');
      if (player) { try { await player.unload(); } catch { /* already unloaded */ } }
      this.video.src = src;
      if (startAt > 0) {
        const seek = () => { if (this.video) this.video.currentTime = startAt; };
        this.video.addEventListener('loadedmetadata', seek, { once: true });
      }
    }
    await this.installCaptions(details, player);
    this.updateMediaSession(details);
    // Start/refresh the background service for the new track. Playing state
    // is corrected by the play event (or stays paused if autoplay is off /
    // blocked, leaving a paused notification the user can resume from).
    this.bgActive = true;
    this.lastPositionSync = {
      positionSec: startAt, atMs: Date.now(), playing: this.playing,
    };
    void this.bg.setNowPlaying(this.nowPlayingInfo(this.playing, startAt));
    if (opts.autoplay !== false) await this.play().catch(() => undefined);
  }

  private async installCaptions(
    details: VideoDetails, player: shaka.Player | null,
  ): Promise<void> {
    if (!this.video) return;
    for (const track of [...this.video.querySelectorAll('track')]) track.remove();
    for (const caption of details.captions) {
      // YouTube timedtext serves WebVTT with fmt=vtt; Invidious/Piped
      // caption URLs are already VTT.
      const url = caption.baseUrl.includes('timedtext')
        ? `${caption.baseUrl}${caption.baseUrl.includes('?') ? '&' : '?'}fmt=vtt`
        : caption.baseUrl;
      if (player) {
        try {
          await player.addTextTrackAsync(url, caption.languageCode, 'subtitle',
            'text/vtt', undefined, caption.name);
          continue;
        } catch { /* fall back to a native track element */ }
      }
      const el = document.createElement('track');
      el.kind = 'subtitles';
      el.label = caption.name;
      el.srclang = caption.languageCode;
      el.src = url;
      this.video.appendChild(el);
    }
  }

  /** Select a caption language, or `null` to turn captions off. */
  selectCaption(languageCode: string | null): void {
    if (this.shakaPlayer) {
      try {
        if (languageCode === null) { this.shakaPlayer.setTextTrackVisibility(false); return; }
        const track = this.shakaPlayer.getTextTracks()
          .find((t) => t.language === languageCode);
        if (track) {
          this.shakaPlayer.selectTextTrack(track);
          this.shakaPlayer.setTextTrackVisibility(true);
          return;
        }
      } catch { /* fall through to native tracks */ }
    }
    if (!this.video) return;
    for (const track of [...this.video.textTracks]) {
      track.mode = languageCode !== null && track.language === languageCode
        ? 'showing' : 'disabled';
    }
  }

  play(): Promise<void> { return this.video?.play() ?? Promise.resolve(); }
  pause(): void { this.video?.pause(); }
  toggle(): Promise<void> {
    if (this.playing) { this.pause(); return Promise.resolve(); }
    return this.play();
  }
  seek(sec: number): void {
    if (!this.video) return;
    const dur = this.durationSec;
    this.video.currentTime = Math.min(Math.max(0, sec), dur > 0 ? dur : sec);
    this.syncBackgroundPosition(true);
  }
  seekBy(deltaSec: number): void { this.seek(this.positionSec + deltaSec); }
  setRate(rate: number): void {
    if (this.video) this.video.playbackRate = Math.min(3, Math.max(0.25, rate));
  }
  setVolume(volume: number): void {
    if (!this.video) return;
    this.video.volume = Math.min(1, Math.max(0, volume));
    this.video.muted = volume === 0;
  }
  setMuted(muted: boolean): void { if (this.video) this.video.muted = muted; }

  setSponsorSegments(segments: SponsorSegment[]): void { this.segments = segments; }

  private handleTimeUpdate(): void {
    if (!this.video) return;
    const t = this.video.currentTime;
    if (this.skipEnabled && this.segments.length) {
      const segment = segmentAt(this.segments, t, this.skipCategories);
      if (segment && segment.endSec < this.durationSec) {
        this.video.currentTime = segment.endSec;
        this.callbacks.onSkip?.(segment);
      }
    }
    this.callbacks.onPosition?.(t, this.durationSec);
    this.updatePositionState();
    this.syncBackgroundPosition();
  }

  private async handleEnded(): Promise<void> {
    if (this.sleepTimer.check({ ended: true })) {
      this.pause();
      // Playback is over: tear the service/notification down rather than
      // leaving a paused notification for a finished track. A later play
      // re-creates it via handlePlayEvent.
      void this.stopBackgroundAudio();
      this.callbacks.onEnded?.();
      return;
    }
    const next = this.queue.next(false);
    if (next && this.callbacks.loadNext && next.id !== this.details?.id) {
      try {
        const details = await this.callbacks.loadNext(next);
        await this.load(details);
        return;
      } catch (err) {
        this.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    } else if (next && next.id === this.details?.id && this.queue.repeat === 'one') {
      this.seek(0);
      await this.play().catch(() => undefined);
      return;
    }
    // Queue exhausted (or next track failed to load): stop the service.
    // Auto-advance/repeat paths above return early and keep it running,
    // with load()/seek() refreshing its state.
    void this.stopBackgroundAudio();
    this.callbacks.onEnded?.();
  }

  /** Manual next/prev through the queue (needs the loadNext callback). */
  async playNext(): Promise<boolean> { return this.playQueueItem(this.queue.next(true)); }
  async playPrev(): Promise<boolean> {
    if (this.positionSec > 3) { this.seek(0); return true; }
    return this.playQueueItem(this.queue.prev());
  }
  private async playQueueItem(item: VideoSummary | null): Promise<boolean> {
    if (!item || !this.callbacks.loadNext) return false;
    const details = await this.callbacks.loadNext(item);
    await this.load(details);
    return true;
  }

  private startSleepWatcher(): void {
    if (this.sleepInterval) return;
    this.sleepInterval = setInterval(() => {
      if (this.sleepTimer.check()) this.pause();
    }, 1000);
  }

  private updateMediaSession(details: VideoDetails): void {
    try {
      const session = (navigator as Navigator & { mediaSession?: MediaSession })
        .mediaSession;
      if (!session || typeof MediaMetadata === 'undefined') return;
      session.metadata = new MediaMetadata({
        title: details.title,
        artist: details.channelName,
        artwork: details.thumbnail
          ? [{ src: details.thumbnail, sizes: '480x360', type: 'image/jpeg' }] : [],
      });
      const set = (action: MediaSessionAction, fn: MediaSessionActionHandler | null) => {
        try { session.setActionHandler(action, fn); } catch { /* unsupported */ }
      };
      set('play', () => { void this.play(); });
      set('pause', () => this.pause());
      set('nexttrack', () => { void this.playNext(); });
      set('previoustrack', () => { void this.playPrev(); });
      set('seekbackward', (d) => this.seekBy(-(d.seekOffset ?? 10)));
      set('seekforward', (d) => this.seekBy(d.seekOffset ?? 10));
      set('seekto', (d) => { if (d.seekTime !== undefined) this.seek(d.seekTime); });
    } catch { /* Media Session is progressive enhancement */ }
  }
  private updatePositionState(): void {
    try {
      const session = (navigator as Navigator & { mediaSession?: MediaSession })
        .mediaSession;
      const duration = this.durationSec;
      if (session?.setPositionState && duration > 0 && this.video) {
        session.setPositionState({
          duration, position: Math.min(this.positionSec, duration),
          playbackRate: this.video.playbackRate,
        });
      }
    } catch { /* ignore */ }
  }

  private detachListeners(): void {
    for (const fn of this.detachFns) fn();
    this.detachFns = [];
  }
  async destroy(): Promise<void> {
    this.detachListeners();
    if (this.sleepInterval) clearInterval(this.sleepInterval);
    this.sleepInterval = null;
    // Unsubscribe first (a superseded controller's remove() is a no-op for
    // the current subscriber), then stop the service/notification.
    this.bgSubscribed = false;
    const listener = this.bgListener;
    this.bgListener = null;
    try { await listener?.remove(); } catch { /* ignore */ }
    await this.stopBackgroundAudio();
    if (this.shakaPlayer) {
      try { await this.shakaPlayer.destroy(); } catch { /* ignore */ }
      this.shakaPlayer = null;
    }
    if (this.video) { this.video.pause(); this.video.removeAttribute('src'); }
    this.video = null;
    this.details = null;
  }
}

import { defineStore } from 'pinia';
import type { VideoSummary } from '@/core/types';

export type RepeatMode = 'off' | 'all' | 'one';
interface PlayerState {
  queue: VideoSummary[];
  index: number;
  playing: boolean;
  positionSec: number;
  durationSec: number;
  musicMode: boolean;
  miniPlayerDismissed: boolean;
  shuffle: boolean;
  repeat: RepeatMode;
  audioOnly: boolean;
  sleepTimerEndsAt: number | null;
  volume: number;
  seekRequest: { sec: number; nonce: number } | null;
  /** Honest playback failure from PlayerController (null when playing). */
  playbackError: string | null;
  /** Copyable per-candidate diagnostics for playbackError, if any. */
  playbackDiagnostics: string | null;
  /** Bumped by retry UI so the audio engine re-resolves the same track. */
  retryNonce: number;
}
let sleepHandle: ReturnType<typeof setTimeout> | null = null;

export const usePlayerStore = defineStore('player', {
  state: (): PlayerState => ({
    queue: [], index: -1, playing: false, positionSec: 0, durationSec: 0,
    musicMode: false, miniPlayerDismissed: false, shuffle: false, repeat: 'off',
    audioOnly: false, sleepTimerEndsAt: null, volume: 1, seekRequest: null,
    playbackError: null, playbackDiagnostics: null, retryNonce: 0,
  }),
  getters: {
    current: (s): VideoSummary | null => s.queue[s.index] ?? null,
    hasNext: (s) => s.index < s.queue.length - 1 || s.repeat === 'all',
    hasPrev: (s) => s.index > 0 || s.positionSec > 4,
    progress: (s) => (s.durationSec > 0 ? Math.min(1, s.positionSec / s.durationSec) : 0),
  },
  actions: {
    play(video: VideoSummary, queue?: VideoSummary[], music = false) {
      this.queue = queue?.length ? [...queue] : [video];
      this.index = Math.max(0, this.queue.findIndex((v) => v.id === video.id));
      if (this.queue[this.index]?.id !== video.id) { this.queue.unshift(video); this.index = 0; }
      this.playing = true; this.positionSec = 0; this.miniPlayerDismissed = false;
      // Duration from metadata immediately, not when/if a stream loads
      // (music player used to sit at 0:00 / --:-- on any stream failure).
      this.durationSec = video.durationSec ?? this.current?.durationSec ?? 0;
      this.playbackError = null; this.playbackDiagnostics = null;
      if (music) this.musicMode = true;
    },
    enqueue(video: VideoSummary) {
      if (!this.queue.some((v) => v.id === video.id)) this.queue.push(video);
      if (this.index < 0) { this.index = 0; this.playing = true; }
    },
    playNext(video: VideoSummary) {
      this.queue = this.queue.filter((v) => v.id !== video.id);
      this.queue.splice(this.index + 1, 0, video);
    },
    removeFromQueue(id: string) {
      const i = this.queue.findIndex((v) => v.id === id);
      if (i < 0) return;
      this.queue.splice(i, 1);
      if (i < this.index) this.index--;
      if (this.index >= this.queue.length) this.index = this.queue.length - 1;
    },
    jumpTo(i: number) {
      if (i >= 0 && i < this.queue.length) {
        this.index = i; this.playing = true; this.positionSec = 0;
        this.durationSec = this.current?.durationSec ?? 0; this.playbackError = null; this.playbackDiagnostics = null;
      }
    },
    next(auto = false): VideoSummary | null {
      if (auto && this.repeat === 'one') { this.positionSec = 0; this.playing = true; return this.current; }
      if (this.shuffle && this.queue.length > 1) {
        let i = this.index;
        while (i === this.index) i = Math.floor(Math.random() * this.queue.length);
        this.index = i;
      } else if (this.index < this.queue.length - 1) this.index++;
      else if (this.repeat === 'all' && this.queue.length) this.index = 0;
      else { this.playing = false; return null; }
      this.positionSec = 0; this.playing = true;
      this.durationSec = this.current?.durationSec ?? 0; this.playbackError = null; this.playbackDiagnostics = null;
      return this.current;
    },
    prev(): VideoSummary | null {
      if (this.positionSec > 4) {
        this.positionSec = 0;
        // Same track: no id change for watchers to reload from, so ask
        // the engine to seek (native controls / web element).
        this.seekRequest = { sec: 0, nonce: Date.now() };
        return this.current;
      }
      if (this.index > 0) this.index--;
      this.positionSec = 0; this.playing = true;
      this.durationSec = this.current?.durationSec ?? 0; this.playbackError = null; this.playbackDiagnostics = null;
      return this.current;
    },
    togglePlay() { if (this.current) this.playing = !this.playing; },
    setMusicMode(on: boolean) { this.musicMode = on; if (on) this.audioOnly = true; },
    toggleMusicMode() { this.setMusicMode(!this.musicMode); },
    cycleRepeat() { this.repeat = this.repeat === 'off' ? 'all' : this.repeat === 'all' ? 'one' : 'off'; },
    setSleepTimer(minutes: number | null) {
      if (sleepHandle) clearTimeout(sleepHandle);
      sleepHandle = null;
      this.sleepTimerEndsAt = minutes ? Date.now() + minutes * 60_000 : null;
      if (minutes) sleepHandle = setTimeout(() => { this.playing = false; this.sleepTimerEndsAt = null; }, minutes * 60_000);
    },
    seek(sec: number) { this.positionSec = sec; this.seekRequest = { sec, nonce: Date.now() }; },
    /** PlayerController reports candidate success/failure + known duration. */
    setPlaybackStatus(
      error: string | null, durationSec?: number,
      diagnostics?: string | null,
    ) {
      this.playbackError = error;
      // Only overwrite diagnostics when the reporter supplied them (or
      // the error cleared); a bare error update must not wipe the
      // copyable detail the controller just recorded.
      if (diagnostics !== undefined) this.playbackDiagnostics = diagnostics;
      else if (!error) this.playbackDiagnostics = null;
      if (error) this.playing = false;
      if (durationSec && durationSec > 0) this.durationSec = durationSec;
    },
    requestRetry() {
      this.retryNonce += 1; this.playbackError = null; this.playbackDiagnostics = null;
      this.positionSec = 0; this.playing = true;
    },
    stop() {
      this.queue = []; this.index = -1; this.playing = false;
      this.positionSec = 0; this.durationSec = 0; this.playbackError = null; this.playbackDiagnostics = null;
    },
  },
});

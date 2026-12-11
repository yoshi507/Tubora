<script setup lang="ts">
/** App-level audio engine for music mode: keeps playing behind the mini-player
 *  across routes. Inactive in video mode (WatchPage owns its <video>).
 *  On Android the native player owns playback (this <audio> is only a
 *  placeholder); store watchers route to the exported native controls,
 *  which also covers watch-mode playback behind the mini-player. */
import { ref, watch } from 'vue';
import { usePlayerStore } from '@/stores/player';
import { useSessionStore } from '@/stores/session';
import {
  activePlayerKind, attachPlayer, isNativePlayback, nativeControlsActive,
  nativeIsPlaying, nativePause, nativePlay, nativeSeek, nativeSetVolume,
  nativeStop, svcVideo,
} from '@/stores/services';

const player = usePlayerStore();
const session = useSessionStore();
const el = ref<HTMLAudioElement | null>(null);
const native = isNativePlayback();
let loadedId = '';
/** attachPlayer succeeded: services owns ended/next (no double-advance). */
let controllerAttached = false;
let loadSeq = 0;

async function loadCurrent(force = false, forceFetch = false) {
  const id = player.current?.id; const music = player.musicMode;
  const audio = el.value;
  if (!audio) return;
  if (!music || !id) {
    if (native) {
      // Stop() cleared the queue: tear the native player down. Leaving
      // music mode pauses only music-owned playback — a watch load that
      // superseded it must not be paused by this watcher.
      if (!id) void nativeStop();
      else if (activePlayerKind() === 'music') void nativePause();
    } else {
      audio.pause();
    }
    loadedId = '';
    controllerAttached = false;
    return;
  }
  if (id === loadedId && !force) return;
  loadedId = id;
  const seq = ++loadSeq;
  try {
    // Retry (forceFetch) remints stream URLs instead of reusing cached
    // ones that may be expired or bound to a route now answering 403.
    const details = await svcVideo(id, { force: forceFetch });
    if (seq !== loadSeq || loadedId !== id) return; // superseded
    const attached = await attachPlayer(audio as unknown as HTMLVideoElement, details, {
      audioOnly: true,
      kind: 'music',
      autoplay: player.playing,
      startAtSec: player.positionSec > 2 ? player.positionSec : 0,
    });
    if (seq !== loadSeq || loadedId !== id) return;
    controllerAttached = attached;
    if (!attached) {
      if (native) {
        // No plain-src fallback on native (would fight the native
        // session/notification); the controller reported the summary.
        throw new Error(player.playbackError ?? 'Native playback failed for this track.');
      }
      const fmt = details.formats.find((f) => f.audioOnly || (f.hasAudio && !f.hasVideo))
        ?? details.formats.find((f) => f.hasAudio);
      if (!fmt) throw new Error('No audio stream was returned for this track.');
      audio.src = fmt.url;
      if (player.positionSec > 2) audio.currentTime = player.positionSec;
      if (player.playing) await audio.play().catch(() => undefined);
    }
    // Native: autoplay/startAt were handed to ExoPlayer; position and
    // playing state come back through services callbacks.
  } catch (e) {
    if (seq !== loadSeq) return;
    player.setPlaybackStatus(e instanceof Error ? e.message : 'Audio failed to load');
    session.toast(e instanceof Error ? e.message : 'Audio failed to load', 'error');
    player.playing = false;
  }
}
watch(() => [player.current?.id, player.musicMode] as const, () => { void loadCurrent(); }, { immediate: true });
watch(() => player.retryNonce, () => { void loadCurrent(true, true); });
/** Exported controls belong to the active surface; don't route a watch
 *  play-toggle into the still-registered music controller (or vice versa)
 *  during the attach handover. */
const controlsMatchMode = () =>
  activePlayerKind() === (player.musicMode ? 'music' : 'watch');
watch(() => player.playing, (p) => {
  if (native) {
    if (nativeControlsActive() && controlsMatchMode()) {
      // Guard against feedback: stateChanged already set the store.
      if (p !== nativeIsPlaying()) void (p ? nativePlay() : nativePause());
    } else if (p && player.musicMode && loadedId) {
      // Shorts/watch claimed the native player meanwhile: reload music.
      void loadCurrent(true);
    } else if (p && !player.musicMode && activePlayerKind() === 'watch'
      && !nativeControlsActive()) {
      // Shorts superseded watch playback; nothing to resume in place
      // (opening the mini-player reloads the watch page).
      player.playing = false;
    }
    return;
  }
  const audio = el.value;
  if (!audio || !player.musicMode || !loadedId) return;
  if (p) audio.play().catch(() => undefined); else audio.pause();
});
watch(() => player.seekRequest, (r) => {
  if (!r) return;
  if (native) {
    if (nativeControlsActive() && controlsMatchMode()) void nativeSeek(r.sec);
    return;
  }
  if (el.value && player.musicMode) el.value.currentTime = r.sec;
});
watch(() => player.volume, (v) => {
  if (native) {
    if (nativeControlsActive() && controlsMatchMode()) void nativeSetVolume(v);
    return;
  }
  if (el.value) el.value.volume = v;
});

function onTime() {
  if (native) return; // position arrives via services callbacks
  const a = el.value; if (!a) return;
  player.positionSec = a.currentTime;
  if (a.duration) player.durationSec = a.duration;
}
function onEnded() {
  // Controller-attached (incl. all native): services advances the queue.
  if (controllerAttached) return;
  const previousId = player.current?.id;
  const next = player.next(true);
  if (next && next.id === previousId && el.value) {
    el.value.currentTime = 0; // repeat-one on the plain-src fallback
    void el.value.play().catch(() => undefined);
  }
}
function onPlayEvent() { if (!native && player.musicMode) player.playing = true; }
function onPauseEvent() {
  if (!native && player.musicMode && loadedId) player.playing = false;
}
</script>
<template>
  <audio
    ref="el"
    preload="auto"
    @timeupdate="onTime"
    @ended="onEnded"
    @play="onPlayEvent"
    @pause="onPauseEvent"
  />
</template>

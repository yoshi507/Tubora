<script setup lang="ts">
/** App-level audio engine for music mode: keeps playing behind the mini-player
 *  across routes. Inactive in video mode (WatchPage owns its <video>). */
import { ref, watch } from 'vue';
import { usePlayerStore } from '@/stores/player';
import { useSessionStore } from '@/stores/session';
import { attachPlayer, svcVideo } from '@/stores/services';

const player = usePlayerStore();
const session = useSessionStore();
const el = ref<HTMLAudioElement | null>(null);
let loadedId = '';

async function loadCurrent(force = false) {
  const id = player.current?.id; const music = player.musicMode;
  const audio = el.value;
  if (!audio) return;
  if (!music || !id) { audio.pause(); loadedId = ''; return; }
  if (id === loadedId && !force) return;
  loadedId = id;
  try {
    const details = await svcVideo(id);
    if (loadedId !== id) return; // superseded
    const attached = await attachPlayer(audio as unknown as HTMLVideoElement, details, { audioOnly: true });
    if (!attached) {
      const fmt = details.formats.find((f) => f.audioOnly || (f.hasAudio && !f.hasVideo))
        ?? details.formats.find((f) => f.hasAudio);
      if (!fmt) throw new Error('No audio stream was returned for this track.');
      audio.src = fmt.url;
    }
    if (player.positionSec > 2) audio.currentTime = player.positionSec;
    if (player.playing) await audio.play().catch(() => undefined);
  } catch (e) {
    player.setPlaybackStatus(e instanceof Error ? e.message : 'Audio failed to load');
    session.toast(e instanceof Error ? e.message : 'Audio failed to load', 'error');
    player.playing = false;
  }
}
watch(() => [player.current?.id, player.musicMode] as const, () => { void loadCurrent(); }, { immediate: true });
watch(() => player.retryNonce, () => { void loadCurrent(true); });
watch(() => player.playing, (p) => {
  const audio = el.value;
  if (!audio || !player.musicMode || !loadedId) return;
  if (p) audio.play().catch(() => undefined); else audio.pause();
});
watch(() => player.seekRequest, (r) => {
  if (r && el.value && player.musicMode) el.value.currentTime = r.sec;
});
watch(() => player.volume, (v) => { if (el.value) el.value.volume = v; });

function onTime() {
  const a = el.value; if (!a) return;
  player.positionSec = a.currentTime;
  if (a.duration) player.durationSec = a.duration;
}
function onEnded() { player.next(true); }
</script>
<template>
  <audio
    ref="el"
    preload="auto"
    @timeupdate="onTime"
    @ended="onEnded"
    @play="player.musicMode && (player.playing = true)"
    @pause="player.musicMode && loadedId && (player.playing = false)"
  />
</template>

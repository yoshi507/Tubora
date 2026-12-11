<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { usePlayerStore } from '@/stores/player';
import { useLibraryStore } from '@/stores/library';
import { useSessionStore } from '@/stores/session';
import { fmtDuration } from '../format';
import EmptyState from '../components/EmptyState.vue';
import SheetModal from '../components/SheetModal.vue';
import AppIcon from '../components/AppIcon.vue';
import CopyDiagnosticsButton from '../components/CopyDiagnosticsButton.vue';
import { concisePlaybackError } from '@/core/playback/diagnostics';

const player = usePlayerStore();
const library = useLibraryStore();
const session = useSessionStore();
const router = useRouter();
const queueOpen = ref(false);
const sleepOpen = ref(false);
const showLyrics = ref(false);
const sleepLeft = computed(() => player.sleepTimerEndsAt
  ? Math.max(0, Math.ceil((player.sleepTimerEndsAt - Date.now()) / 60000)) : null);
// Duration from track metadata immediately; the element refines it once a
// stream loads. (Was --:-- whenever playback failed to start.)
const durationSec = computed(() => player.durationSec || player.current?.durationSec || 0);
function retryPlayback() {
  // requestRetry bumps retryNonce; PersistentAudio re-resolves the same
  // track with force:true so stream URLs are reminted, not reused from
  // cache after they started answering 403. (Toggling musicMode here
  // would race a second, non-force load against the fresh one.)
  player.requestRetry();
}

function onSeek(e: Event) {
  const v = Number((e.target as HTMLInputElement).value);
  player.seek(v);
}
async function download() {
  if (!player.current) return;
  const rec = await library.enqueueDownload(player.current, true);
  session.toast(rec.status === 'error' ? (rec.error ?? 'Download failed') : 'Downloading audio', rec.status === 'error' ? 'error' : 'ok');
}
</script>
<template>
  <div class="page player-page">
    <EmptyState
      v-if="!player.current"
      title="Nothing playing"
      icon="music"
      body="Pick a track from Music home and it will play here — and keep playing in the mini-player while you browse."
    >
      <button
        class="btn btn-primary"
        @click="router.push('/music')"
      >
        Browse music
      </button>
    </EmptyState>
    <template v-else>
      <div class="art-wrap">
        <img
          :src="player.current.thumbnail"
          alt=""
          class="art"
          :class="{ spinning: player.playing }"
        >
      </div>
      <h1 class="title">
        {{ player.current.title }}
      </h1>
      <RouterLink
        v-if="player.current.channelId"
        :to="`/channel/${player.current.channelId}`"
        class="muted chan"
      >
        {{ player.current.channelName }}</RouterLink>
      <p
        v-else
        class="muted"
      >
        {{ player.current.channelName }}
      </p>

      <div class="seek">
        <span class="small muted">{{ fmtDuration(player.positionSec) || '0:00' }}</span>
        <input
          type="range"
          min="0"
          :max="durationSec || 0"
          step="1"
          :value="player.positionSec"
          aria-label="Seek"
          @input="onSeek"
        >
        <span class="small muted">{{ fmtDuration(durationSec) || '–:––' }}</span>
      </div>

      <div
        v-if="player.playbackError"
        class="glass glass-card playback-error"
        role="alert"
      >
        <p>{{ concisePlaybackError(player.playbackError) }}</p>
        <div class="row wrap">
          <button
            class="btn btn-primary"
            @click="retryPlayback"
          >
            Retry track
          </button>
          <CopyDiagnosticsButton
            v-if="player.playbackDiagnostics"
            :text="player.playbackDiagnostics"
          />
        </div>
      </div>

      <div class="controls">
        <button
          class="icon-btn ctl"
          :class="{ on: player.shuffle }"
          aria-label="Shuffle"
          :aria-pressed="player.shuffle"
          @click="player.shuffle = !player.shuffle"
        >
          <AppIcon name="shuffle" :size="24" />
        </button>
        <button
          class="icon-btn ctl"
          aria-label="Previous"
          @click="player.prev()"
        >
          <AppIcon name="skip-prev" :size="26" />
        </button>
        <button
          class="play"
          :aria-label="player.playing ? 'Pause' : 'Play'"
          @click="player.togglePlay()"
        >
          <AppIcon :name="player.playing ? 'pause' : 'play'" :filled="!player.playing" :size="32" />
        </button>
        <button
          class="icon-btn ctl"
          aria-label="Next"
          :disabled="!player.hasNext"
          @click="player.next()"
        >
          <AppIcon name="skip-next" :size="26" />
        </button>
        <button
          class="icon-btn ctl"
          :class="{ on: player.repeat !== 'off' }"
          :aria-label="`Repeat: ${player.repeat}`"
          @click="player.cycleRepeat()"
        >
          <AppIcon name="repeat" :size="24" /><sup v-if="player.repeat === 'one'">1</sup>
        </button>
      </div>

      <div class="row wrap extras">
        <button
          class="chip"
          :aria-pressed="player.audioOnly"
          @click="player.audioOnly = !player.audioOnly"
        >
          <AppIcon name="audio-only" :size="17" /> Audio only {{ player.audioOnly ? 'on' : 'off' }}
        </button>
        <button
          class="chip"
          @click="queueOpen = true"
        >
          <AppIcon name="queue" :size="17" /> Queue ({{ player.queue.length }})
        </button>
        <button
          class="chip"
          @click="sleepOpen = true"
        >
          <AppIcon name="sleep" :size="17" /> Sleep{{ sleepLeft !== null ? ` · ${sleepLeft}m` : '' }}
        </button>
        <button
          class="chip"
          :aria-pressed="showLyrics"
          @click="showLyrics = !showLyrics"
        >
          <AppIcon name="lyrics" :size="17" /> Lyrics
        </button>
        <button
          class="chip"
          @click="download"
        >
          <AppIcon name="download" :size="17" /> Download audio
        </button>
        <label class="vol small muted">Volume
          <input
            type="range"
            min="0"
            max="1"
            step="0.05"
            :value="player.volume"
            aria-label="Volume"
            @input="player.volume = Number(($event.target as HTMLInputElement).value)"
          ></label>
      </div>

      <section
        v-if="showLyrics"
        class="glass glass-card lyrics"
        aria-label="Lyrics"
      >
        <h2>Lyrics</h2>
        <p class="muted">
          No synced lyrics were returned for this track. When a lyrics source is available for a song, lines will appear here in time with playback.
        </p>
      </section>

      <SheetModal
        :open="queueOpen"
        title="Queue"
        @close="queueOpen = false"
      >
        <div
          v-for="(t, i) in player.queue"
          :key="t.id"
          class="list-row"
          :class="{ now: i === player.index }"
        >
          <button
            class="q-main"
            @click="player.jumpTo(i); queueOpen = false"
          >
            <img
              :src="t.thumbnail"
              alt=""
              loading="lazy"
            >
            <span class="q-meta"><span class="q-t">{{ t.title }}</span><span class="muted small">{{ t.channelName }}</span></span>
            <span
              v-if="i === player.index"
              aria-label="Now playing"
            ><AppIcon name="music" :size="18" /></span>
          </button>
          <button
            class="icon-btn"
            :aria-label="`Remove ${t.title} from queue`"
            @click="player.removeFromQueue(t.id)"
          >
            <AppIcon name="close" :size="18" />
          </button>
        </div>
        <p
          v-if="!player.queue.length"
          class="muted"
        >
          Queue is empty.
        </p>
      </SheetModal>

      <SheetModal
        :open="sleepOpen"
        title="Sleep timer"
        @close="sleepOpen = false"
      >
        <div class="sleep-grid">
          <button
            v-for="m in [5, 15, 30, 45, 60]"
            :key="m"
            class="btn btn-ghost"
            @click="player.setSleepTimer(m); sleepOpen = false; session.toast(`Sleep timer: ${m} minutes`, 'ok')"
          >
            {{ m }} min
          </button>
          <button
            class="btn btn-danger"
            @click="player.setSleepTimer(null); sleepOpen = false"
          >
            Off
          </button>
        </div>
      </SheetModal>
    </template>
  </div>
</template>
<style scoped>
.player-page { max-width: 640px; text-align: center; }
.art-wrap { display: grid; place-items: center; margin: var(--space-4) 0 var(--space-5); }
.art { width: min(78vw, 380px); aspect-ratio: 1; object-fit: cover; border-radius: 32px;
  box-shadow: var(--glass-shadow), 0 24px 60px color-mix(in srgb, var(--accent) 35%, transparent); transition: transform .4s var(--ease); }
.art.spinning { transform: scale(1.02); }
.title { font-size: var(--text-xl); margin-bottom: 4px; }
.chan:hover { color: var(--accent); }
.playback-error { margin: var(--space-4) 0; text-align: left; }
.playback-error p { margin-top: 0; overflow-wrap: anywhere; }
.seek { display: flex; align-items: center; gap: var(--space-3); margin: var(--space-5) 0 var(--space-2); }
.seek input { flex: 1; accent-color: var(--accent); height: 32px; }
.controls { display: flex; align-items: center; justify-content: center; gap: var(--space-3); }
.ctl { width: 52px; height: 52px; color: var(--ink-2); }
.ctl.on { color: var(--accent); background: color-mix(in srgb, var(--accent) 16%, transparent); }
.play { width: 76px; height: 76px; border-radius: 50%; background: var(--accent); color: var(--accent-ink);
  display: inline-grid; place-items: center; box-shadow: 0 14px 34px color-mix(in srgb, var(--accent) 50%, transparent), inset 0 1px 0 rgba(255,255,255,.5); }
.play:active { transform: scale(.95); }
.extras { justify-content: center; margin-top: var(--space-5); }
.vol { display: inline-flex; align-items: center; gap: 8px; } .vol input { accent-color: var(--accent); width: 90px; }
.lyrics { margin-top: var(--space-5); text-align: left; } .lyrics h2 { margin-top: 0; font-size: var(--text-l); }
.q-main { display: flex; align-items: center; gap: var(--space-3); flex: 1; min-width: 0; text-align: left; padding: 0; }
.q-main img { width: 56px; height: 42px; object-fit: cover; border-radius: 8px; flex: none; }
.q-meta { display: grid; min-width: 0; flex: 1; }
.q-t { font-weight: 650; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.now { background: color-mix(in srgb, var(--accent) 14%, transparent); border-radius: var(--radius-m); }
.sleep-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: var(--space-3); }
</style>

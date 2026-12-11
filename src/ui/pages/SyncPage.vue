<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import QRCode from 'qrcode';
import { useSettingsStore } from '@/stores/settings';
import { useSessionStore } from '@/stores/session';
import { initSync, syncEngine } from '@/stores/services';
import type { PairedDevice, SyncLogEntry, UndoInfo } from '@/core/sync';
import { fmtDate } from '../format';
import EmptyState from '../components/EmptyState.vue';
import AppIcon from '../components/AppIcon.vue';

const settings = useSettingsStore();
const session = useSessionStore();
const s = computed(() => settings.settings);

const selfName = ref('This device');
const selfId = ref('');
const canHost = ref(false);
const endpoints = ref<string[]>([]);
const pairingWindowUntil = ref(0);
const devices = ref<PairedDevice[]>([]);
const qrDataUrl = ref('');
const pairingCode = ref('');
const pasteCode = ref('');
const pairing = ref(false);
const syncing = ref(false);
const statusText = ref('');
const logEntries = ref<SyncLogEntry[]>([]);
const undoInfo = ref<UndoInfo | null>(null);
const stubNotice = ref<string[]>([]);
const categories = [
  { key: 'subscriptions', label: 'Subscriptions' },
  { key: 'playlists', label: 'Playlists' },
  { key: 'history', label: 'Watch history' },
  { key: 'interests', label: 'Home interests' },
  { key: 'settings', label: 'Settings (theme, instances…)' },
];
const categoryChecked = (key: string): boolean =>
  s.value.syncCategories[key] ?? key === 'interests';
const pairingWindowOpen = computed(() => pairingWindowUntil.value > Date.now());

async function refresh() {
  const engine = await syncEngine();
  if (!engine) return;
  const identity = await engine.identity();
  selfName.value = identity.name;
  selfId.value = identity.deviceId;
  canHost.value = engine.canHost();
  endpoints.value = engine.serverEndpoints();
  pairingWindowUntil.value = engine.pairingWindowExpiresAt();
  devices.value = await engine.devices.list({ includeRevoked: true });
  logEntries.value = [...(await engine.logEntries())].reverse();
  undoInfo.value = await engine.lastUndoInfo();
}

async function refreshPairing() {
  const engine = await syncEngine();
  if (!engine) { session.toast('Sync could not start on this device', 'error'); return; }
  // Opening this page opens the 10-minute pairing window and (on desktop)
  // starts the LAN server, so the code can carry reachable endpoints.
  engine.openPairingWindow();
  if (engine.canHost()) {
    const server = await engine.startLanServer({ openWindow: true }).catch(() => null);
    if (server) endpoints.value = server.endpoints;
    else session.toast('Could not start the sync server — check your firewall', 'error');
  }
  pairingCode.value = await engine.pairingCode(
    endpoints.value.length ? endpoints.value : undefined);
  try { qrDataUrl.value = await QRCode.toDataURL(pairingCode.value, { width: 264, margin: 1 }); }
  catch { qrDataUrl.value = ''; }
  await refresh();
}

async function pairFromPaste() {
  pairing.value = true;
  try {
    const engine = await syncEngine();
    if (!engine) throw new Error('Sync could not start on this device');
    const device = await engine.pairWith(pasteCode.value.trim());
    pasteCode.value = '';
    session.toast(`Paired with ${device.name}`, 'ok');
    await refresh();
    // Pairing is one-way: the other device registers this one on the
    // first exchange, so go straight into a first sync.
    if (device.endpoints?.length) await syncNow();
    else statusText.value = `Paired with ${device.name}. It had no reachable address in its code — open Sync on it, then press Sync now here.`;
  } catch (e) {
    session.toast(e instanceof Error ? e.message : 'Pairing failed', 'error');
  } finally { pairing.value = false; await refresh(); }
}

async function renameSelf() {
  const name = prompt('Name for this device', selfName.value)?.trim();
  if (!name) return;
  const engine = await syncEngine();
  await engine?.renameSelf(name);
  await refreshPairing();
}
async function rename(d: PairedDevice) {
  const name = prompt('Device name', d.name)?.trim();
  if (!name) return;
  const engine = await syncEngine();
  await engine?.devices.rename(d.deviceId, name);
  await refresh();
}
async function revoke(d: PairedDevice) {
  if (!confirm(`Revoke ${d.name}? It will no longer sync with this device until you pair it again.`)) return;
  const engine = await syncEngine();
  await engine?.devices.revoke(d.deviceId);
  session.toast(`Revoked ${d.name}`, 'ok');
  await refresh();
}
async function editEndpoint(d: PairedDevice) {
  const value = prompt(
    `LAN address for ${d.name} (shown on its Sync page, e.g. 192.168.1.20:47821)`,
    d.endpoints?.[0] ?? '')?.trim();
  if (value === undefined) return;
  const engine = await syncEngine();
  await engine?.devices.updateEndpoints(d.deviceId, value ? [value] : []);
  await refresh();
}

async function syncNow() {
  if (syncing.value) return;
  syncing.value = true;
  statusText.value = '';
  try {
    const engine = await syncEngine();
    if (!engine) throw new Error('Sync could not start on this device');
    const result = await engine.syncNow();
    endpoints.value = result.endpoints.length ? result.endpoints : endpoints.value;
    if (result.succeeded.length) {
      const names = result.succeeded.map((r) => r.deviceName).join(', ');
      const changes = result.totalChanges;
      statusText.value = `Synced with ${names}${changes ? ` — ${changes} change${changes === 1 ? '' : 's'} applied here` : ' — already up to date'}.`;
      session.toast(statusText.value, 'ok');
    } else if (result.waiting) {
      statusText.value = 'Waiting for your phone — keep Tubora open here, then press Sync now on the phone (same Wi-Fi). New phones can pair for the next 10 minutes.';
      session.toast('Ready — press Sync now on your phone', 'info');
    } else if (result.failures.length) {
      statusText.value = result.failures.map((f) => f.error).join(' ');
      session.toast('Sync failed — see the message below', 'error');
    } else {
      statusText.value = 'No paired device with an address yet. Pair using the steps above first.';
      session.toast('Pair a device first', 'error');
    }
  } catch (e) {
    statusText.value = e instanceof Error ? e.message : 'Sync failed';
    session.toast(statusText.value, 'error');
  } finally { syncing.value = false; await refresh(); }
}

async function undoLastMerge() {
  if (!confirm('Undo the last sync merge on this device? The undo also syncs to your other devices next time.')) return;
  const engine = await syncEngine();
  try {
    await engine?.undoLastMerge();
    session.toast('Last merge undone', 'ok');
  } catch (e) {
    session.toast(e instanceof Error ? e.message : 'Nothing to undo', 'error');
  }
  await refresh();
}
async function clearLog() {
  const engine = await syncEngine();
  await engine?.log.clear();
  await refresh();
}
function copyCode() {
  navigator.clipboard?.writeText(pairingCode.value).then(
    () => session.toast('Pairing code copied', 'ok'),
    () => session.toast('Copy failed — select the code manually', 'error'));
}
function logText(entry: SyncLogEntry): string {
  if (entry.message) return entry.message;
  const bits: string[] = [entry.direction];
  if (entry.changeCount !== undefined) bits.push(`${entry.changeCount} changes`);
  if (entry.recordCount !== undefined) bits.push(`${entry.recordCount} records`);
  return bits.join(' · ');
}

const onSyncEvent = (): void => { void refresh(); };
onMounted(async () => {
  window.addEventListener('tubora:sync-event', onSyncEvent);
  window.addEventListener('tubora:sync-applied', onSyncEvent);
  await initSync().catch(() => undefined);
  const engine = await syncEngine();
  stubNotice.value = engine ? await engine.migrateStubDevices() : [];
  await refreshPairing();
});
onBeforeUnmount(() => {
  window.removeEventListener('tubora:sync-event', onSyncEvent);
  window.removeEventListener('tubora:sync-applied', onSyncEvent);
});
</script>
<template>
  <div class="page sync">
    <h1>Sync devices</h1>
    <p class="muted intro">
      Keep subscriptions, playlists, history and interests in step between your phone and laptop — directly over your Wi-Fi, encrypted, with no Tubora account and no server.
    </p>

    <section class="glass glass-card group">
      <h2>How to sync phone ↔ laptop</h2>
      <ol class="steps">
        <li>Put both devices on the <strong>same Wi-Fi</strong>.</li>
        <li>On the <strong>laptop first</strong>: open this Sync page and leave Tubora open. Copy its pairing code below.</li>
        <li>On the <strong>phone</strong>: open Sync, paste the laptop’s code, and tap <strong>Pair device</strong>. It syncs straight away — you only pair one way, the laptop adds the phone automatically on that first sync.</li>
        <li>After that, just press <strong>Sync now</strong> on the phone whenever the laptop app is open. Tubora also tries automatically when you reopen the app.</li>
      </ol>
      <p
        v-if="stubNotice.length"
        class="muted small"
      >
        Note: {{ stubNotice.join(', ') }} was paired in an older build without encryption keys, so it can’t sync — pair it again with the steps above.
      </p>
      <p class="muted small">
        Firewall prompts: on <strong>Windows</strong> choose <strong>Allow</strong> and make sure your Wi-Fi network is set to <strong>Private</strong>; on <strong>macOS</strong> allow <strong>Local Network</strong> access (and Allow incoming connections if asked); on <strong>Linux</strong> with a firewall, allow port <strong>47821</strong> (e.g. <code>sudo ufw allow 47821</code>). “Server started” alone doesn’t prove the phone can reach it.
      </p>
      <p
        v-if="!canHost"
        class="muted small"
      >
        This device can’t host sync (only the desktop app can), so its own pairing code below has no reachable address — always paste the <strong>laptop’s</strong> code here, not the other way round.
      </p>
      <p class="muted small">
        This device: <strong>{{ selfName }}</strong> <span class="muted">({{ selfId.slice(0, 8) }})</span>
        <button
          class="chip"
          @click="renameSelf"
        >
          Rename
        </button>
        <template v-if="canHost && endpoints.length">
          · reachable at {{ endpoints.join(', ') }}
        </template>
        <template v-else-if="canHost">
          · sync server starting…
        </template>
        <template v-if="pairingWindowOpen">
          · pairing window open until {{ new Date(pairingWindowUntil).toLocaleTimeString() }}
        </template>
      </p>
    </section>

    <section class="glass glass-card group">
      <div class="row">
        <h2>Sync</h2><span class="spacer" />
        <button
          class="btn btn-primary"
          :disabled="syncing"
          @click="syncNow"
        >
          {{ syncing ? 'Syncing…' : 'Sync now' }}
        </button>
      </div>
      <p
        v-if="statusText"
        class="small"
        role="status"
      >
        {{ statusText }}
      </p>
      <p
        v-else-if="canHost"
        class="muted small"
      >
        This device can host sync. Press Sync now, then press Sync now on your phone — or just leave Tubora open and sync from the phone any time.
      </p>
      <p
        v-else
        class="muted small"
      >
        Press Sync now to exchange with your paired laptop (it needs Tubora open on the same Wi-Fi).
      </p>
      <div
        v-if="undoInfo"
        class="row wrap"
      >
        <span class="muted small">Last merge {{ fmtDate(undoInfo.at) }} · {{ undoInfo.changeCount }} changes</span>
        <button
          class="chip"
          @click="undoLastMerge"
        >
          Undo last merge
        </button>
      </div>
    </section>

    <section class="glass glass-card group">
      <h2>Pair a new device</h2>
      <div class="pair-grid">
        <div class="qr-box">
          <img
            v-if="qrDataUrl"
            :src="qrDataUrl"
            alt="Pairing QR code for this device"
            class="qr"
          >
          <div
            v-else
            class="skeleton qr"
            aria-label="Generating QR code"
          />
          <p class="muted small">
            This device’s pairing code. Send it to your other device (for example to yourself in a chat) and paste it into Sync there. Opening this page keeps pairing open for 10 minutes.
          </p>
          <button
            class="btn btn-ghost"
            @click="refreshPairing"
          >
            New code
          </button>
        </div>
        <div class="stack">
          <label class="stack-field">This device’s pairing code
            <textarea
              class="field code"
              readonly
              :value="pairingCode"
              rows="3"
              @focus="($event.target as HTMLTextAreaElement).select()"
            /></label>
          <button
            class="btn btn-ghost"
            @click="copyCode"
          >
            Copy code
          </button>
          <label class="stack-field">Paste a code from your other device
            <textarea
              v-model="pasteCode"
              class="field code"
              rows="3"
              placeholder="Paste the laptop’s pairing code"
            /></label>
          <button
            class="btn btn-primary"
            :disabled="!pasteCode.trim() || pairing"
            @click="pairFromPaste"
          >
            {{ pairing ? 'Pairing…' : 'Pair device' }}
          </button>
        </div>
      </div>
    </section>

    <section class="glass glass-card group">
      <h2>Paired devices</h2>
      <EmptyState
        v-if="!devices.length"
        title="No paired devices"
        icon="sync"
        body="Pair your laptop using the steps above and your library can travel between the two."
      />
      <div
        v-for="d in devices"
        :key="d.deviceId"
        class="list-row device"
      >
        <span
          class="dev-ic glass"
          aria-hidden="true"
        ><AppIcon name="device" :size="21" /></span>
        <div class="grow">
          <div class="dev-name">
            {{ d.name }}<span
              v-if="d.revoked"
              class="muted small"
            > · revoked</span>
          </div>
          <div class="muted small">
            Paired {{ fmtDate(d.pairedAt) }}<template v-if="d.lastSeenAt">
              · last sync {{ fmtDate(d.lastSeenAt) }}
            </template><template v-if="d.endpoints?.length">
              · {{ d.endpoints.join(', ') }}
            </template>
          </div>
        </div>
        <button
          class="chip"
          @click="editEndpoint(d)"
        >
          Address
        </button>
        <button
          class="chip"
          @click="rename(d)"
        >
          Rename
        </button>
        <button
          v-if="!d.revoked"
          class="chip danger"
          @click="revoke(d)"
        >
          Revoke
        </button>
      </div>
    </section>

    <section class="glass glass-card group">
      <h2>What syncs</h2>
      <label
        v-for="c in categories"
        :key="c.key"
        class="row-item"
      >
        <span class="row-title">{{ c.label }}</span>
        <span class="switch"><input
          type="checkbox"
          :checked="categoryChecked(c.key)"
          @change="settings.update({ syncCategories: { ...s.syncCategories, [c.key]: ($event.target as HTMLInputElement).checked } })"
        ><span class="track" /></span>
      </label>
      <p class="muted small">
        Turn a category off and it stays on this device only — sync never deletes it here. Downloads never sync.
      </p>
    </section>

    <section class="glass glass-card group">
      <h2>Connection helpers</h2>
      <p class="muted small">
        Not needed for same-Wi-Fi sync. These only matter for a future direct-connection mode across different networks; a relay you run yourself keeps traffic under your control.
      </p>
      <label class="stack-field">STUN server
        <input
          class="field"
          :value="s.stunUrl"
          placeholder="stun:stun.example.com:3478"
          @change="settings.update({ stunUrl: ($event.target as HTMLInputElement).value.trim() })"
        ></label>
      <label class="stack-field">TURN relay
        <input
          class="field"
          :value="s.turnUrl"
          placeholder="turn:relay.example.com:3478"
          @change="settings.update({ turnUrl: ($event.target as HTMLInputElement).value.trim() })"
        ></label>
      <div class="row wrap">
        <label class="stack-field grow">TURN username
          <input
            class="field"
            :value="s.turnUsername"
            autocomplete="off"
            @change="settings.update({ turnUsername: ($event.target as HTMLInputElement).value })"
          ></label>
        <label class="stack-field grow">TURN credential
          <input
            class="field"
            type="password"
            :value="s.turnCredential"
            autocomplete="off"
            @change="settings.update({ turnCredential: ($event.target as HTMLInputElement).value })"
          ></label>
      </div>
    </section>

    <section class="glass glass-card group">
      <div class="row">
        <h2>Sync log</h2><span class="spacer" />
        <button
          v-if="logEntries.length"
          class="chip"
          @click="clearLog"
        >
          Clear
        </button>
      </div>
      <p
        v-if="!logEntries.length"
        class="muted small"
      >
        Nothing yet. Pairing and sync activity will be listed here.
      </p>
      <div
        v-for="entry in logEntries.slice(0, 30)"
        :key="entry.id"
        class="log-row small"
      >
        <span class="muted">{{ new Date(entry.at).toLocaleString() }}</span>
        <span :class="{ danger: entry.status === 'error' }">{{ logText(entry) }}</span>
      </div>
    </section>
  </div>
</template>
<style scoped>
.sync { max-width: 880px; } .intro { margin-top: calc(-1 * var(--space-3)); }
.group { margin-bottom: var(--space-4); display: grid; gap: var(--space-3); }
.group h2 { margin: 0; font-size: var(--text-l); }
.steps { margin: 0; padding-left: 1.4em; display: grid; gap: 6px; }
.pair-grid { display: grid; gap: var(--space-5); }
@media (min-width: 720px) { .pair-grid { grid-template-columns: 300px 1fr; } }
.qr-box { display: grid; gap: var(--space-3); justify-items: center; text-align: center; }
.qr { width: 240px; height: 240px; border-radius: var(--radius-m); background: #fff; padding: 8px; }
.stack { display: grid; gap: var(--space-3); align-content: start; }
.stack-field { display: grid; gap: 6px; font-weight: 650; }
.code { font-family: ui-monospace, monospace; font-size: var(--text-s); word-break: break-all; }
.device { padding-inline: 8px; flex-wrap: wrap; } .grow { flex: 1; min-width: 160px; }
.dev-ic { width: 44px; height: 44px; border-radius: 14px; display: grid; place-items: center; }
.dev-name { font-weight: 700; } .danger { color: var(--danger); }
.row-item { display: flex; align-items: center; justify-content: space-between; gap: var(--space-4); }
.row-title { font-weight: 650; }
.log-row { display: flex; gap: var(--space-3); padding: 4px 0; border-bottom: 1px solid var(--glass-border); }
</style>

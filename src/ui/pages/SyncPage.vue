<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import QRCode from 'qrcode';
import { useSettingsStore } from '@/stores/settings';
import { useSessionStore } from '@/stores/session';
import { decodePairing, encodePairing, syncEngine, type PairingPayload } from '@/stores/services';
import { fmtDate } from '../format';
import EmptyState from '../components/EmptyState.vue';
import AppIcon from '../components/AppIcon.vue';

interface PairedDevice { id: string; name: string; pairedAt: number; lastSyncAt?: number; }
const DEVICES_KEY = 'tubora.sync.devices.v1';
const SELF_KEY = 'tubora.sync.self.v1';
const settings = useSettingsStore();
const session = useSessionStore();
const s = computed(() => settings.settings);

const self = ref<{ id: string; name: string }>(loadSelf());
const devices = ref<PairedDevice[]>(loadDevices());
const qrDataUrl = ref('');
const pairingCode = ref('');
const pasteCode = ref('');
const pairing = ref(false);
const log = ref<{ at: number; text: string }[]>([]);
const categories = [
  { key: 'subscriptions', label: 'Subscriptions' }, { key: 'playlists', label: 'Playlists' },
  { key: 'history', label: 'Watch history' }, { key: 'settings', label: 'Settings' },
];
function loadSelf() {
  try { const r = localStorage.getItem(SELF_KEY); if (r) return JSON.parse(r); } catch { /* new */ }
  const v = { id: Math.random().toString(36).slice(2, 12), name: 'This device' };
  try { localStorage.setItem(SELF_KEY, JSON.stringify(v)); } catch { /* ignore */ }
  return v;
}
function loadDevices(): PairedDevice[] {
  try { return JSON.parse(localStorage.getItem(DEVICES_KEY) ?? '[]') as PairedDevice[]; } catch { return []; }
}
function persistDevices() { try { localStorage.setItem(DEVICES_KEY, JSON.stringify(devices.value)); } catch { /* ignore */ } }
function addLog(text: string) { log.value.unshift({ at: Date.now(), text }); session.log('info', `sync: ${text}`); }

async function refreshPairing() {
  const payload: PairingPayload = { deviceId: self.value.id, deviceName: self.value.name,
    code: Math.random().toString(36).slice(2, 8).toUpperCase(), expiresAt: Date.now() + 10 * 60_000 };
  const engine = await syncEngine();
  pairingCode.value = typeof engine?.pairingCode === 'function'
    ? String(await (engine.pairingCode as () => Promise<unknown>)())
    : await encodePairing(payload);
  try { qrDataUrl.value = await QRCode.toDataURL(pairingCode.value, { width: 264, margin: 1 }); }
  catch { qrDataUrl.value = ''; }
}
async function pairFromPaste() {
  pairing.value = true;
  try {
    const payload = await decodePairing(pasteCode.value);
    if (!payload) { session.toast('That pairing code could not be read', 'error'); return; }
    if (payload.deviceId === self.value.id) { session.toast('That is this device’s own code', 'error'); return; }
    if (payload.expiresAt && payload.expiresAt < Date.now()) { session.toast('That pairing code has expired — generate a fresh one', 'error'); return; }
    const engine = await syncEngine();
    if (typeof engine?.pairWith === 'function')
      await (engine.pairWith as (code: string) => unknown).call(engine, pasteCode.value.trim());
    if (!devices.value.some((d) => d.id === payload.deviceId))
      devices.value.unshift({ id: payload.deviceId, name: payload.deviceName, pairedAt: Date.now() });
    persistDevices(); pasteCode.value = '';
    addLog(`Paired with ${payload.deviceName}`);
    session.toast(`Paired with ${payload.deviceName}`, 'ok');
  } catch (e) {
    session.toast(e instanceof Error ? e.message : 'Pairing failed', 'error');
    addLog('Pairing attempt failed');
  } finally { pairing.value = false; }
}
function rename(d: PairedDevice) {
  const name = prompt('Device name', d.name)?.trim();
  if (name) { d.name = name; persistDevices(); }
}
function revoke(d: PairedDevice) {
  if (!confirm(`Revoke ${d.name}? It will no longer sync with this device.`)) return;
  devices.value = devices.value.filter((x) => x.id !== d.id);
  persistDevices(); addLog(`Revoked ${d.name}`);
}
async function syncNow() {
  const engine = await syncEngine();
  const fn = engine?.syncNow ?? engine?.sync;
  if (typeof fn === 'function') {
    try { await (fn as () => unknown).call(engine); addLog('Sync completed'); session.toast('Sync completed', 'ok'); return; }
    catch (e) { addLog('Sync failed'); session.toast(e instanceof Error ? e.message : 'Sync failed', 'error'); return; }
  }
  session.toast('Sync engine is not available in this build yet — pairing is saved for when it lands', 'error');
  addLog('Sync requested but engine unavailable');
}
function copyCode() {
  navigator.clipboard?.writeText(pairingCode.value).then(
    () => session.toast('Pairing code copied', 'ok'),
    () => session.toast('Copy failed — select the code manually', 'error'));
}
onMounted(refreshPairing);
</script>
<template>
  <div class="page sync">
    <h1>Sync devices</h1>
    <p class="muted intro">
      Pair your phone, tablet and computer directly — encrypted, device-to-device, no Tubora account and no server holding your library.
    </p>

    <section class="glass glass-card group">
      <h2>Pair a new device</h2>
      <div class="pair-grid">
        <div class="qr-box">
          <img
            v-if="qrDataUrl"
            :src="qrDataUrl"
            alt="Pairing QR code — scan with Tubora on your other device"
            class="qr"
          >
          <div
            v-else
            class="skeleton qr"
            aria-label="Generating QR code"
          />
          <p class="muted small">
            On your other device, open Sync and scan this — or paste the code below. Codes expire after 10 minutes.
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
              placeholder="tubora-pair:…"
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
      <div class="row">
        <h2>Paired devices</h2><span class="spacer" />
        <button
          class="btn btn-primary"
          :disabled="!devices.length"
          @click="syncNow"
        >
          Sync now
        </button>
      </div>
      <EmptyState
        v-if="!devices.length"
        title="No paired devices"
        icon="sync"
        body="Pair another device above and your subscriptions, playlists and history can travel between them."
      />
      <div
        v-for="d in devices"
        :key="d.id"
        class="list-row device"
      >
        <span
          class="dev-ic glass"
          aria-hidden="true"
        ><AppIcon name="device" :size="21" /></span>
        <div class="grow">
          <div class="dev-name">
            {{ d.name }}
          </div>
          <div class="muted small">
            Paired {{ fmtDate(d.pairedAt) }}<template v-if="d.lastSyncAt">
              · last sync {{ fmtDate(d.lastSyncAt) }}
            </template>
          </div>
        </div>
        <button
          class="chip"
          @click="rename(d)"
        >
          Rename
        </button>
        <button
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
          :checked="s.syncCategories[c.key] ?? false"
          @change="settings.update({ syncCategories: { ...s.syncCategories, [c.key]: ($event.target as HTMLInputElement).checked } })"
        ><span class="track" /></span>
      </label>
    </section>

    <section class="glass glass-card group">
      <h2>Connection helpers</h2>
      <p class="muted small">
        Optional. Only needed if devices on different networks can’t reach each other directly. A relay you run yourself keeps traffic under your control.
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
      <h2>Sync log</h2>
      <p
        v-if="!log.length"
        class="muted small"
      >
        Nothing yet this session. Pairing and sync activity will be listed here.
      </p>
      <div
        v-for="(l, i) in log"
        :key="i"
        class="log-row small"
      >
        <span class="muted">{{ new Date(l.at).toLocaleTimeString() }}</span><span>{{ l.text }}</span>
      </div>
    </section>
  </div>
</template>
<style scoped>
.sync { max-width: 880px; } .intro { margin-top: calc(-1 * var(--space-3)); }
.group { margin-bottom: var(--space-4); display: grid; gap: var(--space-3); }
.group h2 { margin: 0; font-size: var(--text-l); }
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

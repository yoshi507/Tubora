// Original MIT-licensed code for Tubora. SyncEngine: identity + pairing +
// registry + merge + transport, driven by injected store/settings/apply.

import type { AppSettings } from '@/core/types';
import {
  createHello, decryptMessage, deriveSessionKey, encryptMessage,
  loadOrCreateIdentity, renameStoredIdentity, verifyHello,
  type DeviceIdentity, type KeyValueStore, type SignedHello,
} from './crypto';
import {
  BridgePeerDiscovery, PairedDeviceRegistry, SyncLog,
  type DiscoveryResult, type PairedDevice, type SyncLogEntry,
} from './discovery';
import {
  categoryEnabled, createSnapshot, filterByCategories, mergeRecords, restoreSnapshot,
  type ChangeLogEntry, type SyncRecord, type SyncSnapshot,
} from './merge';
import {
  buildPairingPayload, decodePairingPayload, pairingStringFor,
  validatePairingPayload, type PairingPayload,
} from './pairing';
import {
  ExchangeError, PAIRING_WINDOW_MS, exchangeUrl, sanitiseRecords,
  syncBridgeFromGlobal, type ExchangePayload, type ExchangeRequest,
  type ExchangeResponse, type SyncFetch, type SyncServerBridge,
} from './lan';
import { buildIceConfig, SyncPeer } from './transport';

export interface SyncEvent {
  peerDeviceId: string;
  peerName: string;
  /** Changes applied on THIS device. */
  changeCount: number;
  /** Changes applied on the peer (client side only). */
  peerChangeCount?: number;
  direction: 'sent' | 'received';
  initiatedBy: 'manual' | 'auto' | 'peer';
  autoPaired?: boolean;
}

export interface SyncEngineOptions {
  store: KeyValueStore;
  getSettings: () => AppSettings;
  /** Called with the full merged record set after every import/restore so
   *  the app can project records into its own stores. */
  applyRecords: (records: SyncRecord[]) => void | Promise<void>;
  /** Refresh the local record set from app state before any exchange, so
   *  exports/merges see current library data and local deletions. */
  seedLocal?: () => void | Promise<void>;
  /** Injectable HTTP client (CapacitorHttp on phones, fetch elsewhere). */
  fetchFn?: SyncFetch;
  /** Electron sync-server bridge; undefined = look on window, null = none. */
  bridge?: SyncServerBridge | null;
  onSyncEvent?: (event: SyncEvent) => void;
  deviceName?: string;
  now?: () => number;
}

export interface DeviceSyncResult {
  deviceId: string;
  deviceName: string;
  endpoint: string;
  /** Changes applied on this device from the peer's records. */
  changeCount: number;
  /** Changes the peer applied from ours. */
  peerChangeCount: number;
  sentCount: number;
}

export interface SyncNowResult {
  /** Desktop server is up and waiting for a phone to press Sync now. */
  waiting: boolean;
  endpoints: string[];
  succeeded: DeviceSyncResult[];
  failures: { deviceId: string; deviceName: string; error: string }[];
  totalChanges: number;
}

export interface UndoInfo {
  at: number;
  changeCount: number;
  peerDeviceId?: string;
}

export interface ImportResult {
  merged: SyncRecord[];
  changes: ChangeLogEntry[];
  /** Snapshot of the pre-import set, for one-tap undo. */
  undoSnapshot: SyncSnapshot;
}

type WireMessage =
  | { type: 'hello'; hello: SignedHello }
  | { type: 'sync-records'; records: SyncRecord[] }
  | { type: 'sync-ack'; changeCount: number };

const RECORDS_KEY = 'tubora.sync.records.v1';
const UNDO_KEY = 'tubora.sync.undo.v1';

export class SyncEngine {
  readonly devices: PairedDeviceRegistry;
  readonly log: SyncLog;
  private readonly opts: SyncEngineOptions;
  private identityPromise: Promise<DeviceIdentity> | null = null;
  private readonly discovery = new BridgePeerDiscovery();
  private pairingWindowUntil = 0;
  private serverInfo: { port: number; endpoints: string[] } | null = null;
  private serverUnsubscribe: (() => void) | null = null;
  private ownEndpoints: string[] = [];
  private syncInFlight: Promise<SyncNowResult> | null = null;

  constructor(opts: SyncEngineOptions) {
    this.opts = opts;
    this.devices = new PairedDeviceRegistry(opts.store);
    this.log = new SyncLog(opts.store);
  }

  private now(): number { return this.opts.now?.() ?? Date.now(); }

  identity(): Promise<DeviceIdentity> {
    this.identityPromise ??= loadOrCreateIdentity(this.opts.store, this.opts.deviceName);
    return this.identityPromise;
  }

  async renameSelf(name: string): Promise<DeviceIdentity> {
    const identity = await this.identity();
    await renameStoredIdentity(this.opts.store, name);
    identity.name = name.trim();
    return identity;
  }

  /** Names of stub-UI devices pruned from the registry (need re-pairing). */
  migrateStubDevices(): Promise<string[]> {
    return this.devices.migrateStubDevices();
  }

  /** String for the UI to render as a QR code. */
  async pairingCode(endpoints?: string[]): Promise<string> {
    return pairingStringFor(await this.identity(), endpoints);
  }

  /** Pair from a scanned/pasted code. Refuses pairing with ourselves. */
  async pairWith(code: string): Promise<PairedDevice> {
    await this.migrateStubDevices();
    const payload: PairingPayload = await decodePairingPayload(code);
    if (payload.deviceId === (await this.identity()).deviceId) {
      throw new Error('That pairing code belongs to this device');
    }
    const device = await this.devices.add(payload, this.now());
    await this.log.append(
      { direction: 'pair', peerDeviceId: device.deviceId, status: 'ok',
        message: `Paired with ${device.name}` }, this.now());
    return device;
  }

  discover(manualEndpoints?: string[]): Promise<DiscoveryResult> {
    return this.discovery.discover(manualEndpoints);
  }

  // --- Local record set -----------------------------------------------------

  async localRecords(): Promise<SyncRecord[]> {
    try {
      const raw = await this.opts.store.get(RECORDS_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? (parsed as SyncRecord[]) : [];
    } catch {
      return [];
    }
  }

  /** Replace the local set (app seeds this from its library stores). */
  async setLocalRecords(records: SyncRecord[]): Promise<void> {
    await this.opts.store.set(RECORDS_KEY, JSON.stringify(records));
  }

  /** Records eligible to send right now, per category opt-ins. */
  async exportRecords(): Promise<SyncRecord[]> {
    return filterByCategories(
      await this.localRecords(), this.opts.getSettings().syncCategories);
  }

  /**
   * Merge a peer's records in. Only opted-in categories participate:
   * remote records in disabled categories are ignored and local records in
   * disabled categories are preserved untouched (never deleted by a sync
   * they opted out of).
   */
  async importRecords(
    remote: readonly SyncRecord[], peerDeviceId?: string,
  ): Promise<ImportResult> {
    const categories = this.opts.getSettings().syncCategories;
    const local = await this.localRecords();
    const undoSnapshot = createSnapshot(local, this.now());
    const localEnabled = local.filter((r) => categoryEnabled(r.kind, categories));
    const localDisabled = local.filter((r) => !categoryEnabled(r.kind, categories));
    const remoteEnabled = remote.filter((r) => categoryEnabled(r.kind, categories));

    const { merged: mergedEnabled, changes } = mergeRecords(localEnabled, remoteEnabled);
    const merged = [...mergedEnabled, ...localDisabled];
    await this.opts.store.set(UNDO_KEY, JSON.stringify({
      snapshot: undoSnapshot, at: this.now(),
      changeCount: changes.length, peerDeviceId,
    } satisfies UndoInfo & { snapshot: SyncSnapshot }));
    await this.setLocalRecords(merged);
    await this.opts.applyRecords(merged);
    if (peerDeviceId) await this.devices.touch(peerDeviceId, this.now());
    await this.log.append(
      { direction: 'merge', peerDeviceId, recordCount: remoteEnabled.length,
        changeCount: changes.length, status: 'ok' }, this.now());
    return { merged, changes, undoSnapshot };
  }

  async snapshot(): Promise<SyncSnapshot> {
    return createSnapshot(await this.localRecords(), this.now());
  }

  /** Undo: restore a snapshot and re-apply it to the app. */
  async restore(snapshot: SyncSnapshot): Promise<SyncRecord[]> {
    const records = restoreSnapshot(snapshot);
    await this.setLocalRecords(records);
    await this.opts.applyRecords(records);
    return records;
  }

  async lastUndoInfo(): Promise<UndoInfo | null> {
    try {
      const raw = await this.opts.store.get(UNDO_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as UndoInfo & { snapshot?: SyncSnapshot };
      return parsed.snapshot ? {
        at: parsed.at, changeCount: parsed.changeCount,
        peerDeviceId: parsed.peerDeviceId,
      } : null;
    } catch { return null; }
  }

  /**
   * Undo the last merge on this device AND make it stick: restored records
   * are re-stamped now and records the merge added become tombstones, so
   * the next sync propagates the undo instead of re-applying the merge.
   */
  async undoLastMerge(): Promise<SyncRecord[]> {
    const raw = await this.opts.store.get(UNDO_KEY);
    if (!raw) throw new Error('Nothing to undo');
    const parsed = JSON.parse(raw) as { snapshot: SyncSnapshot };
    const snapshot = restoreSnapshot(parsed.snapshot);
    const current = await this.localRecords();
    const now = this.now();
    const identity = await this.identity();
    const keyOf = (r: SyncRecord) => `${r.kind}\u0000${r.id}`;
    const currentByKey = new Map(current.map((r) => [keyOf(r), r]));
    const snapshotKeys = new Set(snapshot.map(keyOf));
    const out: SyncRecord[] = snapshot.map((record) => {
      const cur = currentByKey.get(keyOf(record));
      const same = cur && !!cur.deleted === !!record.deleted
        && JSON.stringify(cur.data ?? null) === JSON.stringify(record.data ?? null);
      return same ? record
        : { ...record, updatedAt: now, deviceId: identity.deviceId };
    });
    for (const record of current) {
      if (!snapshotKeys.has(keyOf(record)) && !record.deleted) {
        out.push({ ...record, deleted: true, updatedAt: now, deviceId: identity.deviceId });
      } else if (!snapshotKeys.has(keyOf(record))) {
        out.push(record);
      }
    }
    await this.setLocalRecords(out);
    await this.opts.store.set(UNDO_KEY, '');
    await this.opts.applyRecords(out);
    await this.log.append(
      { direction: 'merge', status: 'ok', message: 'Undid last merge' }, now);
    return out;
  }

  async logEntries(): Promise<SyncLogEntry[]> { return this.log.list(); }

  // --- Peer session ---------------------------------------------------------

  /**
   * Build an encrypted SyncPeer for a paired device. Throws if the device
   * is unknown/revoked or paired without an ECDH key (no silent plaintext
   * downgrade). Incoming sync-records messages are merged automatically;
   * the caller drives offer/answer exchange via the returned peer.
   */
  async createPeer(
    peerDeviceId: string,
    hooks: { onMerged?: (r: ImportResult) => void; onHello?: (ok: boolean) => void } = {},
  ): Promise<SyncPeer> {
    const device = await this.devices.get(peerDeviceId);
    if (!device) throw new Error('Unknown paired device');
    if (device.revoked) throw new Error(`Device "${device.name}" has been revoked`);
    if (!device.ecdhPublicKeyJwk) {
      throw new Error(`Device "${device.name}" has no encryption key; re-pair it`);
    }
    const identity = await this.identity();
    const sessionKey = await deriveSessionKey(
      identity.ecdhKey.privateKey, device.ecdhPublicKeyJwk);

    let peer: SyncPeer;
    peer = new SyncPeer({
      iceConfig: buildIceConfig(this.opts.getSettings()),
      sessionKey,
      onChannelOpen: () => { void this.sendHelloAndRecords(peer); },
      onMessage: (text) => {
        const isHello = text.includes('"hello"');
        void this.handleWireMessage(text, device, hooks.onMerged)
          .then(async (reply) => {
            if (isHello) hooks.onHello?.(reply !== null);
            if (reply) await peer.send(reply);
          })
          .catch(async (err: unknown) => {
            await this.log.append(
              { direction: 'error', peerDeviceId, status: 'error',
                message: err instanceof Error ? err.message : String(err) }, this.now());
          });
      },
    });
    return peer;
  }

  private async sendHelloAndRecords(peer: SyncPeer): Promise<void> {
    const hello = await createHello(await this.identity(), this.now());
    await peer.send(JSON.stringify({ type: 'hello', hello } satisfies WireMessage));
    const records = await this.exportRecords();
    await peer.send(JSON.stringify({ type: 'sync-records', records } satisfies WireMessage));
    await this.log.append(
      { direction: 'send', recordCount: records.length, status: 'ok' }, this.now());
  }

  /**
   * Transport-agnostic protocol handler (also directly testable). Returns
   * a reply wire string or null. A hello that fails verification returns
   * null and logs an error — records from an unverified peer are still
   * merged only if they arrive over the ECDH-encrypted channel, which
   * itself proves possession of the paired private key.
   */
  async handleWireMessage(
    text: string, device: PairedDevice,
    onMerged?: (r: ImportResult) => void,
  ): Promise<string | null> {
    let msg: WireMessage;
    try {
      msg = JSON.parse(text) as WireMessage;
    } catch {
      throw new Error('Malformed sync message');
    }
    if (msg.type === 'hello') {
      const ok = await verifyHello(msg.hello, device.publicKeyJwk, { now: this.now() });
      if (!ok || msg.hello.deviceId !== device.deviceId) {
        await this.log.append(
          { direction: 'error', peerDeviceId: device.deviceId, status: 'error',
            message: 'Hello verification failed' }, this.now());
        return null;
      }
      await this.devices.touch(device.deviceId, this.now());
      const hello = await createHello(await this.identity(), this.now());
      return JSON.stringify({ type: 'hello', hello } satisfies WireMessage);
    }
    if (msg.type === 'sync-records') {
      if (!Array.isArray(msg.records)) throw new Error('Malformed sync-records message');
      const result = await this.importRecords(msg.records, device.deviceId);
      onMerged?.(result);
      return JSON.stringify(
        { type: 'sync-ack', changeCount: result.changes.length } satisfies WireMessage);
    }
    if (msg.type === 'sync-ack') return null;
    throw new Error('Unknown sync message type');
  }

  // --- LAN HTTP exchange ----------------------------------------------------
  //
  // Desktop hosts (bridge), phone POSTs. One round trip syncs both ways:
  // request carries the phone's encrypted records, response carries the
  // desktop's merged set back. Pairing is one-way: the phone pairs from
  // the laptop's code; the laptop auto-registers the phone on its first
  // verified exchange, but only inside a pairing window the user opened
  // by visiting Sync / pressing Sync now (10 minutes).

  openPairingWindow(ms: number = PAIRING_WINDOW_MS): number {
    this.pairingWindowUntil = this.now() + ms;
    return this.pairingWindowUntil;
  }

  pairingWindowOpen(): boolean { return this.now() < this.pairingWindowUntil; }
  pairingWindowExpiresAt(): number { return this.pairingWindowUntil; }

  private bridge(): SyncServerBridge | undefined {
    return this.opts.bridge === null ? undefined
      : this.opts.bridge ?? syncBridgeFromGlobal();
  }

  /** True when this build can host (Electron desktop with the bridge). */
  canHost(): boolean { return !!this.bridge(); }
  serverEndpoints(): string[] { return [...this.ownEndpoints]; }

  /**
   * Start the desktop sync server and auto-accept exchanges while the app
   * is open. Returns null on phone/web (no bridge): those act as clients.
   */
  async startLanServer(
    opts: { openWindow?: boolean } = {},
  ): Promise<{ port: number; endpoints: string[] } | null> {
    const bridge = this.bridge();
    if (!bridge) return null;
    if (opts.openWindow) this.openPairingWindow();
    if (this.serverInfo) return this.serverInfo;
    await this.migrateStubDevices();
    // Register before starting so no request can arrive unhandled.
    this.serverUnsubscribe ??= bridge.onSyncRequest((req) => {
      void this.handleExchangeRequest(req.body)
        .then(({ status, body }) => bridge.syncRespond(req.id, status, body))
        .catch(() => bridge.syncRespond(
          req.id, 500, JSON.stringify({ error: 'Sync failed on this device' })));
    });
    try {
      this.serverInfo = await bridge.syncServerStart();
    } catch (err) {
      this.serverUnsubscribe?.();
      this.serverUnsubscribe = null;
      throw err;
    }
    this.ownEndpoints = this.serverInfo.endpoints ?? [];
    return this.serverInfo;
  }

  private async ensureSeeded(): Promise<void> {
    await this.opts.seedLocal?.();
  }

  private async ownPairingPayload(): Promise<PairingPayload> {
    return buildPairingPayload(
      await this.identity(),
      this.ownEndpoints.length ? this.ownEndpoints : undefined, this.now());
  }

  /**
   * Responder side (desktop). Never throws: returns HTTP status + JSON
   * body for the bridge to send back.
   */
  async handleExchangeRequest(
    bodyText: string,
  ): Promise<{ status: number; body: string }> {
    try {
      const result = await this.exchange(bodyText);
      return { status: 200, body: JSON.stringify(result) };
    } catch (err) {
      const status = err instanceof ExchangeError ? err.status : 400;
      const message = err instanceof Error ? err.message : 'Sync exchange failed';
      await this.log.append(
        { direction: 'error', status: 'error', message }, this.now())
        .catch(() => undefined);
      return { status, body: JSON.stringify({ error: message }) };
    }
  }

  private async exchange(bodyText: string): Promise<ExchangeResponse> {
    let req: Partial<ExchangeRequest>;
    try {
      req = JSON.parse(bodyText) as Partial<ExchangeRequest>;
    } catch {
      throw new ExchangeError(400, 'Malformed sync request');
    }
    if (req.type !== 'tubora-sync-exchange' || req.version !== 1
        || typeof req.deviceId !== 'string' || !req.hello || !req.pairing
        || !req.payload) {
      throw new ExchangeError(400, 'Malformed sync request');
    }
    const pairing = await validatePairingPayload(req.pairing)
      .catch(() => { throw new ExchangeError(400, 'Invalid pairing payload'); });
    if (pairing.deviceId !== req.deviceId || req.hello.deviceId !== req.deviceId) {
      throw new ExchangeError(400, 'Sync request device id mismatch');
    }
    const identity = await this.identity();
    if (req.deviceId === identity.deviceId) {
      throw new ExchangeError(400, 'Cannot sync with this device itself');
    }
    await this.migrateStubDevices();
    const known = await this.devices.get(req.deviceId);
    if (known?.revoked) {
      throw new ExchangeError(403, 'This device has been revoked on the other device');
    }
    // Already paired: keys must match the registry exactly. Unknown: only
    // inside a user-opened pairing window, verified against its own keys.
    const expected = known ?? pairing;
    if (known && (known.publicKeyJwk.x !== pairing.publicKeyJwk.x
        || known.publicKeyJwk.y !== pairing.publicKeyJwk.y
        || known.ecdhPublicKeyJwk?.x !== pairing.ecdhPublicKeyJwk?.x
        || known.ecdhPublicKeyJwk?.y !== pairing.ecdhPublicKeyJwk?.y)) {
      throw new ExchangeError(403, 'Device keys changed — re-pair this device');
    }
    if (!known && !this.pairingWindowOpen()) {
      throw new ExchangeError(403,
        'Not paired yet. Open Sync on the laptop, then press Sync now on the phone within 10 minutes.');
    }
    if (!expected.ecdhPublicKeyJwk) {
      throw new ExchangeError(400, 'Device has no encryption key; re-pair it');
    }
    if (!await verifyHello(req.hello, expected.publicKeyJwk, { now: this.now() })) {
      throw new ExchangeError(401, 'Sync hello verification failed');
    }
    const sessionKey = await deriveSessionKey(
      identity.ecdhKey.privateKey, expected.ecdhPublicKeyJwk);
    let payload: ExchangePayload;
    try {
      payload = JSON.parse(
        await decryptMessage(sessionKey, req.payload)) as ExchangePayload;
    } catch {
      throw new ExchangeError(401, 'Could not decrypt sync payload');
    }
    const remoteRecords = sanitiseRecords(payload.records);

    // Verified + decryptable: safe to auto-register a first-time phone.
    let autoPaired = false;
    if (!known) {
      await this.devices.add(pairing, this.now());
      autoPaired = true;
      await this.log.append(
        { direction: 'pair', peerDeviceId: pairing.deviceId, status: 'ok',
          message: `Paired with ${pairing.name} (first sync)` }, this.now());
    } else if (pairing.endpoints?.length) {
      await this.devices.updateEndpoints(known.deviceId, pairing.endpoints)
        .catch(() => undefined);
    }

    await this.ensureSeeded();
    const imported = await this.importRecords(remoteRecords, req.deviceId);
    const outgoing = await this.exportRecords();
    const responsePayload = await encryptMessage(sessionKey, JSON.stringify(
      { records: outgoing, sentAt: this.now() } satisfies ExchangePayload));
    await this.log.append(
      { direction: 'receive', peerDeviceId: req.deviceId, status: 'ok',
        recordCount: remoteRecords.length,
        changeCount: imported.changes.length,
        message: `Synced with ${expected.name}` }, this.now());
    this.opts.onSyncEvent?.({
      peerDeviceId: req.deviceId, peerName: expected.name,
      changeCount: imported.changes.length,
      direction: 'received', initiatedBy: 'peer', autoPaired,
    });
    return {
      type: 'tubora-sync-exchange-result', version: 1,
      deviceId: identity.deviceId,
      hello: await createHello(identity, this.now()),
      pairing: await this.ownPairingPayload(),
      payload: responsePayload,
      changeCount: imported.changes.length,
      ...(autoPaired ? { autoPaired: true } : {}),
    };
  }

  /** Client side: one exchange with one paired device at one endpoint. */
  async syncWithDevice(
    device: PairedDevice, endpoint: string,
    opts: { initiatedBy?: 'manual' | 'auto'; alreadySeeded?: boolean } = {},
  ): Promise<DeviceSyncResult> {
    if (device.revoked) throw new Error(`Device "${device.name}" has been revoked`);
    if (!device.ecdhPublicKeyJwk) {
      throw new Error(`Device "${device.name}" has no encryption key; re-pair it`);
    }
    const url = exchangeUrl(endpoint);
    if (!url) throw new Error(`Invalid sync endpoint "${endpoint}"`);
    if (!opts.alreadySeeded) await this.ensureSeeded();
    const identity = await this.identity();
    const sessionKey = await deriveSessionKey(
      identity.ecdhKey.privateKey, device.ecdhPublicKeyJwk);
    const outgoing = await this.exportRecords();
    const request: ExchangeRequest = {
      type: 'tubora-sync-exchange', version: 1,
      deviceId: identity.deviceId,
      hello: await createHello(identity, this.now()),
      pairing: await this.ownPairingPayload(),
      payload: await encryptMessage(sessionKey, JSON.stringify(
        { records: outgoing, sentAt: this.now() } satisfies ExchangePayload)),
    };
    const fetchFn: SyncFetch = this.opts.fetchFn
      ?? ((u, init) => globalThis.fetch.call(globalThis, u, init));
    const controller = typeof AbortController !== 'undefined'
      ? new AbortController() : null;
    const timer = controller
      ? setTimeout(() => controller.abort(), 12_000) : null;
    let responseText: string;
    let status: number;
    try {
      const response = await fetchFn(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
        ...(controller ? { signal: controller.signal } : {}),
      });
      status = response.status;
      responseText = await response.text();
    } catch (err) {
      throw new Error(
        `Could not reach ${device.name} at ${endpoint} — same Wi-Fi, `
        + `Tubora open on it? (${err instanceof Error ? err.message : String(err)})`,
        { cause: err });
    } finally {
      if (timer) clearTimeout(timer);
    }
    let parsed: Partial<ExchangeResponse> & { error?: string };
    try {
      parsed = JSON.parse(responseText) as typeof parsed;
    } catch {
      throw new Error(`${device.name} sent an unreadable sync reply (HTTP ${status})`);
    }
    if (status < 200 || status >= 300 || parsed.error) {
      throw new Error(parsed.error ?? `${device.name} refused sync (HTTP ${status})`);
    }
    if (parsed.type !== 'tubora-sync-exchange-result'
        || parsed.deviceId !== device.deviceId || !parsed.hello || !parsed.payload) {
      throw new Error(`${device.name} sent an unexpected sync reply`);
    }
    if (!await verifyHello(parsed.hello, device.publicKeyJwk, { now: this.now() })) {
      throw new Error(`Sync hello from ${device.name} failed verification`);
    }
    let payload: ExchangePayload;
    try {
      payload = JSON.parse(
        await decryptMessage(sessionKey, parsed.payload)) as ExchangePayload;
    } catch {
      throw new Error(`Could not decrypt sync reply from ${device.name}`);
    }
    const remoteRecords = sanitiseRecords(payload.records);
    const imported = await this.importRecords(remoteRecords, device.deviceId);
    // The peer may have moved to a new LAN address; remember it.
    if (parsed.pairing?.endpoints?.length
        && parsed.pairing.deviceId === device.deviceId) {
      await this.devices.updateEndpoints(device.deviceId, parsed.pairing.endpoints)
        .catch(() => undefined);
    }
    await this.log.append(
      { direction: 'send', peerDeviceId: device.deviceId, status: 'ok',
        recordCount: outgoing.length, changeCount: imported.changes.length,
        message: `Synced with ${device.name}` }, this.now());
    this.opts.onSyncEvent?.({
      peerDeviceId: device.deviceId, peerName: device.name,
      changeCount: imported.changes.length,
      peerChangeCount: parsed.changeCount ?? 0,
      direction: 'sent', initiatedBy: opts.initiatedBy ?? 'manual',
      autoPaired: parsed.autoPaired,
    });
    return {
      deviceId: device.deviceId, deviceName: device.name, endpoint,
      changeCount: imported.changes.length,
      peerChangeCount: parsed.changeCount ?? 0,
      sentCount: outgoing.length,
    };
  }

  /**
   * Sync now: on desktop, start hosting + open the pairing window and
   * report `waiting` (a phone then initiates); also POST to any paired
   * device that has a reachable endpoint (phone -> laptop, or
   * desktop -> desktop). Concurrent calls share one run.
   */
  syncNow(opts: { auto?: boolean } = {}): Promise<SyncNowResult> {
    this.syncInFlight ??= this.runSyncNow(opts)
      .finally(() => { this.syncInFlight = null; });
    return this.syncInFlight;
  }

  private async runSyncNow(opts: { auto?: boolean }): Promise<SyncNowResult> {
    await this.migrateStubDevices();
    let endpoints: string[] = [];
    if (this.canHost()) {
      const server = await this.startLanServer({ openWindow: !opts.auto })
        .catch(() => null);
      endpoints = server?.endpoints ?? this.ownEndpoints;
    }
    const devices = (await this.devices.list())
      .filter((d) => d.endpoints?.length);
    const succeeded: DeviceSyncResult[] = [];
    const failures: SyncNowResult['failures'] = [];
    if (devices.length) await this.ensureSeeded();
    for (const device of devices) {
      let lastError: Error | null = null;
      let done = false;
      for (const endpoint of device.endpoints ?? []) {
        try {
          succeeded.push(await this.syncWithDevice(device, endpoint, {
            initiatedBy: opts.auto ? 'auto' : 'manual', alreadySeeded: true,
          }));
          done = true;
          break;
        } catch (err) {
          lastError = err instanceof Error ? err : new Error(String(err));
        }
      }
      if (!done && lastError) {
        failures.push({
          deviceId: device.deviceId, deviceName: device.name,
          error: lastError.message,
        });
        if (!opts.auto) {
          await this.log.append(
            { direction: 'error', peerDeviceId: device.deviceId,
              status: 'error', message: lastError.message }, this.now());
        }
      }
    }
    return {
      waiting: this.canHost() && succeeded.length === 0,
      endpoints,
      succeeded,
      failures,
      totalChanges: succeeded.reduce((sum, r) => sum + r.changeCount, 0),
    };
  }

}

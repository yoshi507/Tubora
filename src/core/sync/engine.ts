// Original MIT-licensed code for Tubora. SyncEngine: identity + pairing +
// registry + merge + transport, driven by injected store/settings/apply.

import type { AppSettings } from '@/core/types';
import {
  createHello, deriveSessionKey, loadOrCreateIdentity, verifyHello,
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
import { decodePairingPayload, pairingStringFor, type PairingPayload } from './pairing';
import { buildIceConfig, SyncPeer } from './transport';

export interface SyncEngineOptions {
  store: KeyValueStore;
  getSettings: () => AppSettings;
  /** Called with the full merged record set after every import/restore so
   *  the app can project records into its own stores. */
  applyRecords: (records: SyncRecord[]) => void | Promise<void>;
  deviceName?: string;
  now?: () => number;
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

export class SyncEngine {
  readonly devices: PairedDeviceRegistry;
  readonly log: SyncLog;
  private readonly opts: SyncEngineOptions;
  private identityPromise: Promise<DeviceIdentity> | null = null;
  private readonly discovery = new BridgePeerDiscovery();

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

  /** String for the UI to render as a QR code. */
  async pairingCode(endpoints?: string[]): Promise<string> {
    return pairingStringFor(await this.identity(), endpoints);
  }

  /** Pair from a scanned/pasted code. Refuses pairing with ourselves. */
  async pairWith(code: string): Promise<PairedDevice> {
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
}

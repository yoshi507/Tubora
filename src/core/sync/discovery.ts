// Original MIT-licensed code for Tubora. LAN discovery, paired-device
// registry and the persisted sync log.
//
// Honest limit: browsers/WebViews cannot do mDNS/Bonjour themselves. On
// Capacitor/Electron a native bridge may expose
// `window.tuboraBridge.discoverPeers()`; without it discovery returns the
// user's manually entered endpoints plus a reason, never a fake result.

import type { KeyValueStore } from './crypto';
import type { PairingPayload } from './pairing';

export interface DiscoveredPeer {
  endpoint: string;
  name?: string;
  deviceId?: string;
  source: 'mdns-bridge' | 'manual';
}

export interface DiscoveryResult {
  peers: DiscoveredPeer[];
  /** Why the list may be incomplete (e.g. no native mDNS bridge). */
  reason?: string;
}

export interface TuboraDiscoveryBridge {
  discoverPeers?: () => Promise<Array<{ endpoint: string; name?: string; deviceId?: string }>>;
}

export interface PeerDiscovery {
  discover(manualEndpoints?: string[]): Promise<DiscoveryResult>;
}

function bridgeFromGlobal(): TuboraDiscoveryBridge | undefined {
  const g = globalThis as { tuboraBridge?: TuboraDiscoveryBridge; window?: { tuboraBridge?: TuboraDiscoveryBridge } };
  return g.tuboraBridge ?? g.window?.tuboraBridge;
}

/** Accept "host", "host:port" or a URL; return null when unusable. */
export function normaliseEndpoint(raw: string): string | null {
  const text = raw.trim();
  if (!text || /\s/.test(text)) return null;
  try {
    const url = new URL(text.includes('://') ? text : `http://${text}`);
    if (!url.hostname) return null;
    return url.port ? `${url.hostname}:${url.port}` : url.hostname;
  } catch {
    return null;
  }
}

export class BridgePeerDiscovery implements PeerDiscovery {
  constructor(private readonly bridge: TuboraDiscoveryBridge | undefined = bridgeFromGlobal()) {}

  async discover(manualEndpoints: string[] = []): Promise<DiscoveryResult> {
    const peers: DiscoveredPeer[] = [];
    const seen = new Set<string>();
    for (const raw of manualEndpoints) {
      const endpoint = normaliseEndpoint(raw);
      if (endpoint && !seen.has(endpoint)) {
        seen.add(endpoint);
        peers.push({ endpoint, source: 'manual' });
      }
    }
    if (!this.bridge?.discoverPeers) {
      return {
        peers,
        reason: 'Automatic LAN discovery needs the native app bridge (mDNS is not '
          + 'available in a browser/WebView). Enter an endpoint manually or use a pairing code.',
      };
    }
    try {
      for (const found of await this.bridge.discoverPeers()) {
        const endpoint = normaliseEndpoint(found.endpoint);
        if (endpoint && !seen.has(endpoint)) {
          seen.add(endpoint);
          peers.push({ endpoint, name: found.name, deviceId: found.deviceId, source: 'mdns-bridge' });
        }
      }
      return { peers };
    } catch (err) {
      return { peers, reason: `LAN discovery failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
}

// --- Paired devices registry ------------------------------------------------

export interface PairedDevice {
  deviceId: string;
  name: string;
  publicKeyJwk: JsonWebKey;
  ecdhPublicKeyJwk?: JsonWebKey;
  endpoints?: string[];
  pairedAt: number;
  lastSeenAt?: number;
  revoked?: boolean;
}

const DEVICES_KEY = 'tubora.sync.devices.v1';
const STUB_NOTICE_KEY = 'tubora.sync.stub-migrated.v1';

/** A registry entry is only usable with a self-certifying id + public key.
 *  The pre-engine stub UI wrote `{id,name,pairedAt}` rows into this same
 *  key; those carry no keys and can never sync. */
export function isValidPairedDevice(d: unknown): d is PairedDevice {
  const r = d as Partial<PairedDevice> | null;
  return !!r && typeof r.deviceId === 'string' && typeof r.name === 'string'
    && !!r.publicKeyJwk && typeof r.publicKeyJwk === 'object';
}

export class PairedDeviceRegistry {
  constructor(private readonly store: KeyValueStore) {}

  private async loadAll(): Promise<PairedDevice[]> {
    try {
      const raw = await this.store.get(DEVICES_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? (parsed as PairedDevice[]) : [];
    } catch {
      return [];
    }
  }

  private async saveAll(devices: PairedDevice[]): Promise<void> {
    await this.store.set(DEVICES_KEY, JSON.stringify(devices));
  }

  /** Pair (or re-pair) from a decoded QR payload. Re-pairing a revoked
   *  device deliberately un-revokes it: the user scanned its code again. */
  async add(payload: PairingPayload, now: number = Date.now()): Promise<PairedDevice> {
    const devices = await this.loadAll();
    const existing = devices.find((d) => d.deviceId === payload.deviceId);
    const device: PairedDevice = {
      deviceId: payload.deviceId,
      name: payload.name,
      publicKeyJwk: payload.publicKeyJwk,
      ecdhPublicKeyJwk: payload.ecdhPublicKeyJwk,
      endpoints: payload.endpoints,
      pairedAt: existing?.pairedAt ?? now,
      lastSeenAt: now,
      revoked: false,
    };
    await this.saveAll([...devices.filter((d) => d.deviceId !== device.deviceId), device]);
    return device;
  }

  async list(opts: { includeRevoked?: boolean } = {}): Promise<PairedDevice[]> {
    const devices = (await this.loadAll()).filter(isValidPairedDevice);
    return devices
      .filter((d) => opts.includeRevoked || !d.revoked)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async get(deviceId: string): Promise<PairedDevice | null> {
    return (await this.loadAll()).filter(isValidPairedDevice)
      .find((d) => d.deviceId === deviceId) ?? null;
  }

  async rename(deviceId: string, name: string): Promise<PairedDevice> {
    return this.mutate(deviceId, (d) => ({ ...d, name: name.trim() || d.name }));
  }

  /** Revocation keeps a tombstone so the device is recognisably blocked
   *  (and its name/keys remain for the UI) until explicitly re-paired. */
  async revoke(deviceId: string): Promise<PairedDevice> {
    return this.mutate(deviceId, (d) => ({ ...d, revoked: true }));
  }

  /** Replace a device's reachable LAN endpoints (IP changes, manual fix). */
  async updateEndpoints(deviceId: string, endpoints: string[]): Promise<PairedDevice> {
    const cleaned = [...new Set(endpoints.map(normaliseEndpoint).filter(
      (e): e is string => e !== null))];
    return this.mutate(deviceId, (d) => ({ ...d, endpoints: cleaned }));
  }

  /**
   * Drop stub-UI rows (no keys) from the registry. Returns their names and
   * remembers them so the UI can explain why those devices need re-pairing.
   * Idempotent: later calls return the remembered names.
   */
  async migrateStubDevices(): Promise<string[]> {
    const all = await this.loadAll() as unknown[];
    const valid = all.filter(isValidPairedDevice);
    const stubNames = all.filter((d) => !isValidPairedDevice(d))
      .map((d) => {
        const r = d as { name?: unknown };
        return typeof r?.name === 'string' ? r.name : 'Unknown device';
      });
    if (stubNames.length) {
      await this.saveAll(valid);
      await this.store.set(STUB_NOTICE_KEY, JSON.stringify(stubNames));
      return stubNames;
    }
    try {
      const raw = await this.store.get(STUB_NOTICE_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
    } catch { return []; }
  }

  async touch(deviceId: string, now: number = Date.now()): Promise<void> {
    const devices = await this.loadAll();
    if (!devices.some((d) => d.deviceId === deviceId)) return;
    await this.saveAll(devices.map((d) => (d.deviceId === deviceId ? { ...d, lastSeenAt: now } : d)));
  }

  private async mutate(
    deviceId: string, fn: (d: PairedDevice) => PairedDevice,
  ): Promise<PairedDevice> {
    const devices = await this.loadAll();
    const target = devices.find((d) => d.deviceId === deviceId);
    if (!target) throw new Error('Unknown paired device');
    const updated = fn(target);
    await this.saveAll(devices.map((d) => (d.deviceId === deviceId ? updated : d)));
    return updated;
  }
}

// --- Sync log ---------------------------------------------------------------

export interface SyncLogEntry {
  id: string;
  at: number;
  direction: 'send' | 'receive' | 'merge' | 'pair' | 'error';
  peerDeviceId?: string;
  recordCount?: number;
  changeCount?: number;
  status: 'ok' | 'error';
  message?: string;
}

const LOG_KEY = 'tubora.sync.log.v1';
const LOG_CAP = 200;

export class SyncLog {
  constructor(private readonly store: KeyValueStore) {}

  async list(): Promise<SyncLogEntry[]> {
    try {
      const raw = await this.store.get(LOG_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? (parsed as SyncLogEntry[]) : [];
    } catch {
      return [];
    }
  }

  async append(entry: Omit<SyncLogEntry, 'id' | 'at'>, now: number = Date.now()): Promise<SyncLogEntry> {
    const full: SyncLogEntry = {
      ...entry, at: now,
      id: `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    };
    const entries = [...(await this.list()), full].slice(-LOG_CAP);
    await this.store.set(LOG_KEY, JSON.stringify(entries));
    return full;
  }

  async clear(): Promise<void> {
    await this.store.set(LOG_KEY, '[]');
  }
}

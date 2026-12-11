// Original MIT-licensed code for Tubora. Serverless LAN HTTP exchange:
// the desktop (Electron) hosts a tiny HTTP server through the bridge; the
// phone POSTs one encrypted exchange request and gets the merged set back
// in the same round trip. No Tubora server, no account.
//
// Wire format (POST /tubora-sync/exchange, JSON):
//   request:  { type, version, deviceId, hello (signed), pairing, payload }
//   response: { type, version, deviceId, hello (signed), pairing, payload,
//               changeCount, autoPaired? }
// `payload` is AES-GCM ciphertext (ECDH session key) of
// JSON `{ records, sentAt }`. `pairing` carries the sender's public keys
// so a desktop in its pairing window can register a phone it has never
// seen; for an already-paired device the keys must match the registry
// exactly (no key substitution).

import type { EncryptedMessage, SignedHello } from './crypto';
import { normaliseEndpoint } from './discovery';
import type { SyncRecord } from './merge';
import type { PairingPayload } from './pairing';

export const EXCHANGE_PATH = '/tubora-sync/exchange';
export const PAIRING_WINDOW_MS = 10 * 60_000;

/** Electron bridge contract (implemented in electron/*, consumed here). */
export interface SyncServerBridge {
  syncServerStart(): Promise<{ port: number; endpoints: string[] }>;
  onSyncRequest(cb: (req: { id: string; body: string }) => void): () => void;
  syncRespond(id: string, status: number, body: string): Promise<void>;
}

export function syncBridgeFromGlobal(): SyncServerBridge | undefined {
  const g = globalThis as {
    tuboraBridge?: Partial<SyncServerBridge>;
    window?: { tuboraBridge?: Partial<SyncServerBridge> };
  };
  const bridge = g.tuboraBridge ?? g.window?.tuboraBridge;
  return bridge
    && typeof bridge.syncServerStart === 'function'
    && typeof bridge.onSyncRequest === 'function'
    && typeof bridge.syncRespond === 'function'
    ? bridge as SyncServerBridge
    : undefined;
}

/** Minimal fetch surface the client needs (global fetch or CapacitorHttp). */
export type SyncFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export interface ExchangeRequest {
  type: 'tubora-sync-exchange';
  version: 1;
  deviceId: string;
  hello: SignedHello;
  pairing: PairingPayload;
  payload: EncryptedMessage;
}

export interface ExchangeResponse {
  type: 'tubora-sync-exchange-result';
  version: 1;
  deviceId: string;
  hello: SignedHello;
  pairing: PairingPayload;
  payload: EncryptedMessage;
  /** Changes the responder applied from the requester's records. */
  changeCount: number;
  autoPaired?: boolean;
}

export interface ExchangePayload {
  records: SyncRecord[];
  sentAt: number;
}

/** "192.168.1.20:47821" -> "http://192.168.1.20:47821/tubora-sync/exchange" */
export function exchangeUrl(endpoint: string): string | null {
  const normalised = normaliseEndpoint(endpoint);
  return normalised ? `http://${normalised}${EXCHANGE_PATH}` : null;
}

const MAX_RECORDS = 20_000;

/** Keep only well-formed records from a decrypted peer payload. */
export function sanitiseRecords(value: unknown): SyncRecord[] {
  if (!Array.isArray(value)) throw new Error('Sync payload has no records list');
  const out: SyncRecord[] = [];
  for (const raw of value.slice(0, MAX_RECORDS)) {
    const r = raw as Partial<SyncRecord> | null;
    if (!r || typeof r.id !== 'string' || !r.id
        || typeof r.kind !== 'string' || !r.kind
        || typeof r.updatedAt !== 'number' || !Number.isFinite(r.updatedAt)
        || typeof r.deviceId !== 'string') continue;
    out.push({
      id: r.id, kind: r.kind, data: r.data ?? null,
      updatedAt: r.updatedAt, deviceId: r.deviceId,
      ...(r.deleted ? { deleted: true } : {}),
    });
  }
  return out;
}

export class ExchangeError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'ExchangeError';
    this.status = status;
  }
}

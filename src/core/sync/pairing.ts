// Original MIT-licensed code for Tubora. QR pairing payload encode/decode.
// The UI renders the returned string as a QR image (e.g. with `qrcode`);
// scanning/manual paste hands the string back to decodePairingPayload.

import {
  base64UrlToBytes, bytesToBase64Url, deviceIdFromPublicKey, randomNonce,
  type DeviceIdentity,
} from './crypto';

export interface PairingPayload {
  version: 1;
  deviceId: string;
  /** ECDSA public key JWK (identity / hello verification). */
  publicKeyJwk: JsonWebKey;
  /** ECDH public key JWK (session-key derivation). */
  ecdhPublicKeyJwk?: JsonWebKey;
  name: string;
  /** Optional reachable endpoints, e.g. ["192.168.1.20:47821"]. */
  endpoints?: string[];
  /** One-time-ish nonce so a photographed QR ages out / is distinguishable. */
  nonce: string;
  issuedAt: number;
}

export function buildPairingPayload(
  identity: DeviceIdentity, endpoints?: string[], now: number = Date.now(),
): PairingPayload {
  return {
    version: 1,
    deviceId: identity.deviceId,
    publicKeyJwk: identity.publicKeyJwk,
    ecdhPublicKeyJwk: identity.ecdhPublicKeyJwk,
    name: identity.name,
    ...(endpoints && endpoints.length ? { endpoints } : {}),
    nonce: randomNonce(),
    issuedAt: now,
  };
}

/** Encode as a compact base64url string suitable for a QR code. */
export function encodePairingPayload(payload: PairingPayload): string {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
}

export function pairingStringFor(
  identity: DeviceIdentity, endpoints?: string[],
): string {
  return encodePairingPayload(buildPairingPayload(identity, endpoints));
}

function isJwk(v: unknown): v is JsonWebKey {
  if (typeof v !== 'object' || v === null) return false;
  const j = v as Record<string, unknown>;
  return j.kty === 'EC' && typeof j.x === 'string' && typeof j.y === 'string';
}

/**
 * Decode + validate. Throws Error with a user-presentable message on any
 * problem, including a deviceId that does not match the public key (a
 * tampered payload must never pair).
 */
export async function decodePairingPayload(text: string): Promise<PairingPayload> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(base64UrlToBytes(text.trim())));
  } catch {
    throw new Error('Not a valid Tubora pairing code');
  }
  return validatePairingPayload(parsed);
}

/** Validate a pairing payload object (e.g. carried inside a LAN exchange). */
export async function validatePairingPayload(parsed: unknown): Promise<PairingPayload> {
  const p = parsed as Partial<PairingPayload>;
  if (p.version !== 1 || typeof p.deviceId !== 'string' || typeof p.name !== 'string'
      || typeof p.nonce !== 'string' || !isJwk(p.publicKeyJwk)) {
    throw new Error('Pairing code is missing required fields');
  }
  if (p.ecdhPublicKeyJwk !== undefined && !isJwk(p.ecdhPublicKeyJwk)) {
    throw new Error('Pairing code has an invalid encryption key');
  }
  if (p.endpoints !== undefined
      && (!Array.isArray(p.endpoints) || p.endpoints.some((e) => typeof e !== 'string'))) {
    throw new Error('Pairing code has invalid endpoints');
  }
  if (await deviceIdFromPublicKey(p.publicKeyJwk) !== p.deviceId) {
    throw new Error('Pairing code device id does not match its public key');
  }
  return p as PairingPayload;
}

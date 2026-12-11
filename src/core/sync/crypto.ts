// Original MIT-licensed code for Tubora. Device identity + channel crypto.
//
// Identity model: each device owns TWO P-256 keypairs — an ECDSA pair for
// signing (hello messages, pairing authenticity) and an ECDH pair for
// deriving the AES-GCM session key — because WebCrypto keys are
// algorithm-bound and one key cannot do both. The device id is a hash of
// the ECDSA public key, so it is self-certifying: anyone holding the
// public key can check the id belongs to it.

/** Minimal persistence contract injected by the host app. */
export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlToBytes(text: string): Uint8Array<ArrayBuffer> {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomNonce(byteLength = 16): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

/** Canonical bytes of a JWK public key (only the curve point matters). */
function canonicalPublicKey(jwk: JsonWebKey): string {
  return JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
}

export async function deviceIdFromPublicKey(jwk: JsonWebKey): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(canonicalPublicKey(jwk)));
  return bytesToBase64Url(new Uint8Array(digest).slice(0, 16));
}

export interface DeviceIdentity {
  deviceId: string;
  name: string;
  /** ECDSA P-256 public key (signing). */
  publicKeyJwk: JsonWebKey;
  /** ECDH P-256 public key (session-key derivation). */
  ecdhPublicKeyJwk: JsonWebKey;
  signingKey: CryptoKeyPair;
  ecdhKey: CryptoKeyPair;
}

interface StoredIdentity {
  name: string;
  signingPublic: JsonWebKey;
  signingPrivate: JsonWebKey;
  ecdhPublic: JsonWebKey;
  ecdhPrivate: JsonWebKey;
}

const IDENTITY_KEY = 'tubora.sync.identity.v1';

async function importPair(
  pub: JsonWebKey, priv: JsonWebKey, algorithm: 'ECDSA' | 'ECDH',
): Promise<CryptoKeyPair> {
  const usages: KeyUsage[] = algorithm === 'ECDSA' ? ['verify'] : [];
  const privUsages: KeyUsage[] = algorithm === 'ECDSA' ? ['sign'] : ['deriveKey', 'deriveBits'];
  const params = { name: algorithm, namedCurve: 'P-256' };
  return {
    publicKey: await crypto.subtle.importKey('jwk', pub, params, true, usages),
    privateKey: await crypto.subtle.importKey('jwk', priv, params, true, privUsages),
  };
}

async function materialise(stored: StoredIdentity): Promise<DeviceIdentity> {
  return {
    deviceId: await deviceIdFromPublicKey(stored.signingPublic),
    name: stored.name,
    publicKeyJwk: stored.signingPublic,
    ecdhPublicKeyJwk: stored.ecdhPublic,
    signingKey: await importPair(stored.signingPublic, stored.signingPrivate, 'ECDSA'),
    ecdhKey: await importPair(stored.ecdhPublic, stored.ecdhPrivate, 'ECDH'),
  };
}

/**
 * Load the persisted identity, creating (and persisting) one on first use.
 * NOTE: private keys are stored as JWK in the injected store. The host app
 * should back that store with platform secure storage where available;
 * this module cannot enforce it.
 */
export async function loadOrCreateIdentity(
  store: KeyValueStore, name = 'This device',
): Promise<DeviceIdentity> {
  const existing = await store.get(IDENTITY_KEY);
  if (existing) {
    try {
      const parsed = JSON.parse(existing) as StoredIdentity;
      if (parsed.signingPublic && parsed.ecdhPublic) return materialise(parsed);
    } catch { /* corrupted entry: fall through and regenerate */ }
  }
  const signing = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const ecdh = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey', 'deriveBits']);
  const stored: StoredIdentity = {
    name,
    signingPublic: await crypto.subtle.exportKey('jwk', signing.publicKey),
    signingPrivate: await crypto.subtle.exportKey('jwk', signing.privateKey),
    ecdhPublic: await crypto.subtle.exportKey('jwk', ecdh.publicKey),
    ecdhPrivate: await crypto.subtle.exportKey('jwk', ecdh.privateKey),
  };
  await store.set(IDENTITY_KEY, JSON.stringify(stored));
  return materialise(stored);
}

// --- Signed hello -----------------------------------------------------------

export interface SignedHello {
  type: 'tubora-hello';
  version: 1;
  deviceId: string;
  name: string;
  timestamp: number;
  nonce: string;
  /** base64url ECDSA-SHA256 signature over the canonical fields above. */
  signature: string;
}

function helloBytes(h: Omit<SignedHello, 'signature'>): Uint8Array<ArrayBuffer> {
  return enc.encode(JSON.stringify(
    [h.type, h.version, h.deviceId, h.name, h.timestamp, h.nonce]));
}

export async function createHello(
  identity: DeviceIdentity, now: number = Date.now(),
): Promise<SignedHello> {
  const unsigned: Omit<SignedHello, 'signature'> = {
    type: 'tubora-hello', version: 1, deviceId: identity.deviceId,
    name: identity.name, timestamp: now, nonce: randomNonce(),
  };
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, identity.signingKey.privateKey, helloBytes(unsigned));
  return { ...unsigned, signature: bytesToBase64Url(new Uint8Array(sig)) };
}

/**
 * Verify a hello against a peer's known ECDSA public key. Also checks the
 * claimed deviceId really is the hash of that key, and (when maxAgeMs > 0)
 * that the timestamp is fresh enough to blunt replay.
 */
export async function verifyHello(
  hello: SignedHello, peerPublicKeyJwk: JsonWebKey,
  opts: { maxAgeMs?: number; now?: number } = {},
): Promise<boolean> {
  try {
    if (hello.type !== 'tubora-hello' || hello.version !== 1) return false;
    if (hello.deviceId !== await deviceIdFromPublicKey(peerPublicKeyJwk)) return false;
    const maxAge = opts.maxAgeMs ?? 5 * 60_000;
    if (maxAge > 0 && Math.abs((opts.now ?? Date.now()) - hello.timestamp) > maxAge) return false;
    const key = await crypto.subtle.importKey(
      'jwk', peerPublicKeyJwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
    const { signature, ...unsigned } = hello;
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' }, key, base64UrlToBytes(signature), helloBytes(unsigned));
  } catch {
    return false;
  }
}

// --- ECDH -> AES-GCM session encryption ------------------------------------

/** Derive the shared AES-256-GCM session key from my ECDH private key and
 *  the peer's ECDH public key. Both sides derive the identical key. */
export async function deriveSessionKey(
  myEcdhPrivate: CryptoKey, peerEcdhPublicJwk: JsonWebKey,
): Promise<CryptoKey> {
  const peerPublic = await crypto.subtle.importKey(
    'jwk', peerEcdhPublicJwk, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
  return crypto.subtle.deriveKey(
    { name: 'ECDH', public: peerPublic }, myEcdhPrivate,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export interface EncryptedMessage {
  /** base64url 96-bit IV, fresh per message. */
  iv: string;
  /** base64url ciphertext (includes the GCM auth tag). */
  ciphertext: string;
}

export async function encryptMessage(
  key: CryptoKey, plaintext: string,
): Promise<EncryptedMessage> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plaintext));
  return { iv: bytesToBase64Url(iv), ciphertext: bytesToBase64Url(new Uint8Array(ct)) };
}

export async function decryptMessage(
  key: CryptoKey, message: EncryptedMessage,
): Promise<string> {
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64UrlToBytes(message.iv) }, key,
    base64UrlToBytes(message.ciphertext));
  return dec.decode(pt);
}

/** Wire form for a data channel: a single JSON string. */
export async function encryptToWire(key: CryptoKey, plaintext: string): Promise<string> {
  return JSON.stringify(await encryptMessage(key, plaintext));
}

export async function decryptFromWire(key: CryptoKey, wire: string): Promise<string> {
  const parsed = JSON.parse(wire) as Partial<EncryptedMessage>;
  if (typeof parsed.iv !== 'string' || typeof parsed.ciphertext !== 'string') {
    throw new Error('Malformed encrypted message');
  }
  return decryptMessage(key, { iv: parsed.iv, ciphertext: parsed.ciphertext });
}

/** Rename this device (persisted identity name used in pairing codes/hellos). */
export async function renameStoredIdentity(
  store: KeyValueStore, name: string,
): Promise<void> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('Device name cannot be empty');
  const existing = await store.get(IDENTITY_KEY);
  if (!existing) throw new Error('No device identity yet');
  const parsed = JSON.parse(existing) as StoredIdentity;
  parsed.name = trimmed;
  await store.set(IDENTITY_KEY, JSON.stringify(parsed));
}

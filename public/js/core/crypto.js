/**
 * Local cryptographic identity + signatures (Web Crypto only).
 * ECDSA P-256 keypair generated on the device, private key never leaves it.
 * Identity is kept in localStorage as a JWK so a reload keeps the same peer id.
 */
import { bytesToB64url, bytesToHex, b64urlToBytes, canonicalJson, utf8 } from './util.js';

const STORAGE_KEY = 'c2046.identity.v1';
const subtle = () => {
  const c = globalThis.crypto;
  if (!c?.subtle) throw new Error('Web Crypto indisponible (contexte sécurisé requis)');
  return c.subtle;
};

const publicCache = new Map();

export async function sha256(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : utf8(String(bytes));
  const digest = await subtle().digest('SHA-256', data);
  return new Uint8Array(digest);
}

export async function sha256Hex(bytes) {
  return bytesToHex(await sha256(bytes));
}

export async function derivePeerId(publicJwk) {
  const material = `${publicJwk.x}.${publicJwk.y}`;
  const digest = await sha256(material);
  return bytesToB64url(digest.slice(0, 12));
}

export async function createIdentity(label = 'Anonyme') {
  const pair = await subtle().generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const privateJwk = await subtle().exportKey('jwk', pair.privateKey);
  const publicJwk = await subtle().exportKey('jwk', pair.publicKey);
  const id = await derivePeerId(publicJwk);
  return {
    id,
    label: String(label).slice(0, 32),
    privateJwk,
    publicJwk,
    createdAt: Date.now(),
    fingerprint: bytesToHex(await sha256(`${publicJwk.x}.${publicJwk.y}`)).slice(0, 32).toUpperCase()
  };
}

export async function loadIdentity(label) {
  const existing = readStored();
  if (existing?.privateJwk?.x && existing?.publicJwk?.x) {
    const id = await derivePeerId(existing.publicJwk);
    const fingerprint = bytesToHex(await sha256(`${existing.publicJwk.x}.${existing.publicJwk.y}`))
      .slice(0, 32)
      .toUpperCase();
    return { ...existing, id, fingerprint };
  }
  const identity = await createIdentity(label);
  writeStored(identity);
  return identity;
}

export function readStored() {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.privateJwk || !parsed?.publicJwk) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeStored(identity) {
  try {
    globalThis.localStorage?.setItem(
      STORAGE_KEY,
      JSON.stringify({
        id: identity.id,
        label: identity.label,
        privateJwk: identity.privateJwk,
        publicJwk: identity.publicJwk,
        createdAt: identity.createdAt
      })
    );
  } catch {
    /* private mode: identity stays in memory for the session */
  }
}

export function updateIdentityLabel(identity, label) {
  const next = { ...identity, label: String(label).slice(0, 32) };
  writeStored(next);
  return next;
}

async function signingKey(identity) {
  if (!identity.__signKey) {
    Object.defineProperty(identity, '__signKey', {
      value: subtle().importKey('jwk', identity.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']),
      enumerable: false
    });
  }
  return identity.__signKey;
}

async function verifyKey(publicJwk) {
  const cacheKey = `${publicJwk.x}.${publicJwk.y}`;
  if (!publicCache.has(cacheKey)) {
    publicCache.set(
      cacheKey,
      subtle().importKey('jwk', { kty: 'EC', crv: 'P-256', x: publicJwk.x, y: publicJwk.y, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    );
  }
  return publicCache.get(cacheKey);
}

/** Sign any JSON-serialisable value with canonical serialisation. */
export async function signValue(identity, value) {
  const key = await signingKey(identity);
  const data = utf8(canonicalJson(value));
  const sig = await subtle().sign({ name: 'ECDSA', hash: 'SHA-256' }, key, data);
  return bytesToB64url(new Uint8Array(sig));
}

export async function verifyValue(publicJwk, value, signature) {
  if (!publicJwk?.x || !publicJwk?.y || typeof signature !== 'string') return false;
  try {
    const key = await verifyKey(publicJwk);
    const data = utf8(canonicalJson(value));
    return await subtle().verify({ name: 'ECDSA', hash: 'SHA-256' }, key, b64urlToBytes(signature), data);
  } catch {
    return false;
  }
}

export const __cryptoInternals = { publicCache };

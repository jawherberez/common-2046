/**
 * Serverless handshake payloads.
 * An invite carries the full SDP (with ICE candidates) so two browsers can connect
 * with zero backend involvement: QR code, copy/paste, or link.
 *
 *   C4z.<base64url(deflate-raw(json))>   compressed
 *   C4r.<base64url(json)>                uncompressed fallback
 * QR fragments (for large SDP or low-capacity QR):
 *   C4P|<index>|<total>|<chunk of the encoded string>
 */
import { b64urlToBytes, bytesToB64url, utf8, fromUtf8 } from '../core/util.js';

const PREFIX_DEFLATE = 'C4z.';
const PREFIX_RAW = 'C4r.';
const FRAGMENT_RE = /^C4P\|(\d{1,2})\|(\d{1,2})\|([\s\S]*)$/;

function hasCompression() {
  return typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined';
}

async function pipe(bytes, stream) {
  const blob = new Blob([bytes]);
  const transformed = blob.stream().pipeThrough(stream);
  return new Uint8Array(await new Response(transformed).arrayBuffer());
}

export async function encodeInvite(payload) {
  const json = JSON.stringify(payload);
  if (hasCompression()) {
    try {
      const compressed = await pipe(utf8(json), new CompressionStream('deflate-raw'));
      return PREFIX_DEFLATE + bytesToB64url(compressed);
    } catch {
      /* fall through to raw */
    }
  }
  return PREFIX_RAW + bytesToB64url(utf8(json));
}

export async function decodeInvite(encoded) {
  const value = String(encoded || '').trim();
  if (value.startsWith(PREFIX_DEFLATE)) {
    if (!hasCompression()) throw new Error('Décompression indisponible dans ce navigateur');
    const bytes = b64urlToBytes(value.slice(PREFIX_DEFLATE.length));
    const raw = await pipe(bytes, new DecompressionStream('deflate-raw'));
    return JSON.parse(fromUtf8(raw));
  }
  if (value.startsWith(PREFIX_RAW)) {
    return JSON.parse(fromUtf8(b64urlToBytes(value.slice(PREFIX_RAW.length))));
  }
  throw new Error('Format d’invitation inconnu');
}

/** Split an encoded invite into QR-sized chunks (default 900 chars keeps QR readable). */
export function fragmentInvite(encoded, chunkSize = 900) {
  const total = Math.max(1, Math.ceil(encoded.length / chunkSize));
  if (total > 32) throw new Error('Invitation trop volumineuse pour un QR fragmenté');
  const fragments = [];
  for (let i = 0; i < total; i += 1) {
    fragments.push(`C4P|${i + 1}|${total}|${encoded.slice(i * chunkSize, (i + 1) * chunkSize)}`);
  }
  return fragments;
}

export function parseFragment(text) {
  const match = FRAGMENT_RE.exec(String(text || '').trim());
  if (!match) return null;
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isInteger(index) || !Number.isInteger(total) || index < 1 || total < 1 || index > total) return null;
  return { index, total, data: match[3] };
}

/** Reassemble fragments collected in any order. Returns null while incomplete. */
export function joinFragments(fragmentMap) {
  if (!fragmentMap?.size) return null;
  const totals = new Set([...fragmentMap.values()].map((f) => f.total));
  if (totals.size !== 1) return null;
  const total = [...totals][0];
  if (fragmentMap.size < total) {
    return { complete: false, received: fragmentMap.size, total };
  }
  const parts = [];
  for (let i = 1; i <= total; i += 1) {
    const fragment = fragmentMap.get(i);
    if (!fragment) return { complete: false, received: fragmentMap.size, total };
    parts.push(fragment.data);
  }
  return { complete: true, encoded: parts.join(''), total };
}

export function buildInviteLink(encoded, room, base = globalThis.location?.href || 'http://localhost/') {
  const url = new URL(base);
  url.hash = `p2p=${encoded}${room ? `&room=${room}` : ''}`;
  return url.toString();
}

export function readInviteFromHash(hash = globalThis.location?.hash || '') {
  const params = new URLSearchParams(String(hash).replace(/^#/, ''));
  const p2p = params.get('p2p');
  if (!p2p) return null;
  return { encoded: p2p, room: params.get('room') || '' };
}

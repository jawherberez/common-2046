/**
 * Binary framing for chunk payloads over the DataChannel.
 *   [0x43 magic][0x01 type][u32 header length][header JSON utf8][body bytes]
 * Text control messages travel as plain JSON strings; binary is reserved for file bytes
 * so payloads are not base64-inflated.
 */
import { fromUtf8, utf8 } from '../core/util.js';

export const MAGIC = 0x43; // 'C'
export const FRAME_CHUNK = 1;
export const FRAME_REPLICA = 2;
const MAX_HEADER = 8192;

export function encodeFrame(type, header, body) {
  const headerBytes = utf8(JSON.stringify(header));
  if (headerBytes.length > MAX_HEADER) throw new Error('frame header too large');
  const bodyBytes = body ? (body instanceof Uint8Array ? body : new Uint8Array(body)) : new Uint8Array(0);
  const out = new Uint8Array(6 + headerBytes.length + bodyBytes.length);
  out[0] = MAGIC;
  out[1] = type;
  const view = new DataView(out.buffer);
  view.setUint32(2, headerBytes.length, false);
  out.set(headerBytes, 6);
  out.set(bodyBytes, 6 + headerBytes.length);
  return out.buffer;
}

export function decodeFrame(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 7 || bytes[0] !== MAGIC) return null;
  const type = bytes[1];
  const headerLen = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(2, false);
  if (headerLen === 0 || headerLen > MAX_HEADER || 6 + headerLen > bytes.length) return null;
  let header;
  try {
    header = JSON.parse(fromUtf8(bytes.subarray(6, 6 + headerLen)));
  } catch {
    return null;
  }
  return { type, header, body: bytes.subarray(6 + headerLen) };
}

export function frameSize(type, header, bodyLength = 0) {
  return 6 + utf8(JSON.stringify(header)).length + bodyLength;
}

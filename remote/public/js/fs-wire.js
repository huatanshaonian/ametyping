// Binary frame wire codec for file read/upload chunks over WebSocket (ESM, browser-side).
// Must stay byte-for-byte identical to remote/agent/fs-wire.js (CJS).
// Header layout:
//   [0]       0x41 ('A') magic
//   [1]       0x01 version
//   [2]       kind (1 = KIND_CHUNK, 2 = KIND_UP)
//   [3]       ridLen (1..64)
//   [4..4+L]  rid (ASCII)
//   [4+L..12+L] BigUint64BE (chunk seq for KIND_CHUNK, byte offset for KIND_UP)
//   [12+L..]  raw payload bytes (Uint8Array)

export const KIND_CHUNK = 1;
export const KIND_UP = 2;
export const LAN_CHUNK = 2 * 1024 * 1024;
export const LAN_WINDOW = 16;
export const WAN_CHUNK = 512 * 1024;
export const WAN_WINDOW = 8;

const MAGIC = 0x41;
const VERSION = 0x01;

function toU8(bufOrU8) {
  if (bufOrU8 instanceof Uint8Array) return bufOrU8;
  if (bufOrU8 instanceof ArrayBuffer) return new Uint8Array(bufOrU8);
  if (ArrayBuffer.isView(bufOrU8)) return new Uint8Array(bufOrU8.buffer, bufOrU8.byteOffset, bufOrU8.byteLength);
  return null;
}

export function encodeFsFrame(kind, rid, value, payloadU8) {
  if (kind !== KIND_CHUNK && kind !== KIND_UP) throw new RangeError(`Invalid frame kind: ${kind}`);
  const ridStr = String(rid);
  if (ridStr.length < 1 || ridStr.length > 64) throw new RangeError(`Invalid rid length: ${ridStr.length}`);
  const payload = payloadU8 == null ? new Uint8Array(0) : toU8(payloadU8);
  if (!payload) throw new TypeError('payloadU8 must be an ArrayBuffer or ArrayBufferView');

  const ridLen = ridStr.length;
  const out = new Uint8Array(12 + ridLen + payload.byteLength);
  out[0] = MAGIC;
  out[1] = VERSION;
  out[2] = kind;
  out[3] = ridLen;
  for (let i = 0; i < ridLen; i++) {
    const code = ridStr.charCodeAt(i);
    if (code > 0x7f) throw new RangeError('rid must be ASCII');
    out[4 + i] = code;
  }
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  dv.setBigUint64(4 + ridLen, typeof value === 'bigint' ? value : BigInt(value), false);
  if (payload.byteLength) out.set(payload, 12 + ridLen);
  return out;
}

export function decodeFsFrame(bufOrU8) {
  const u8 = toU8(bufOrU8);
  if (!u8 || u8.byteLength < 13) return null;
  if (u8[0] !== MAGIC || u8[1] !== VERSION) return null;
  const kind = u8[2];
  if (kind !== KIND_CHUNK && kind !== KIND_UP) return null;
  const ridLen = u8[3];
  if (ridLen < 1 || ridLen > 64 || u8.byteLength < 12 + ridLen) return null;

  let rid = '';
  for (let i = 0; i < ridLen; i++) rid += String.fromCharCode(u8[4 + i]);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const value = Number(dv.getBigUint64(4 + ridLen, false));
  const data = u8.subarray(12 + ridLen);
  return { kind, rid, value, data };
}

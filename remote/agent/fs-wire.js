// Binary wire framing for file transfers over WebSocket + LAN IP / subnet helpers.
// Frame layout (big-endian):
//   [0]            0x41 ('A')  magic
//   [1]            0x01        version
//   [2]            kind        1 = KIND_CHUNK (read), 2 = KIND_UP (upload)
//   [3]            ridLen      1..64 ASCII bytes
//   [4..4+L]       rid         request id (ASCII)
//   [4+L..12+L]    value       BigUint64BE (chunk seq i for KIND_CHUNK; byte offset for KIND_UP)
//   [12+L..]       data        raw payload bytes (zero-copy subarray on decode)
'use strict';

const os = require('os');
const fs = require('fs');

const MAGIC = 0x41;
const VERSION = 0x01;
const KIND_CHUNK = 1;
const KIND_UP = 2;

const LAN_CHUNK = 2 * 1024 * 1024;
const LAN_WINDOW = 16;
const WAN_CHUNK = 512 * 1024;
const WAN_WINDOW = 8;

const VIRTUAL_IFACE_RE = /tailscale|docker|vethernet|wsl|virbr|vbox|vmware|loopback|tun|tap/i;

function encodeFsFrame(kind, rid, value, dataBuf) {
  if (kind !== KIND_CHUNK && kind !== KIND_UP) throw new RangeError('Invalid fs frame kind: ' + kind);
  if (typeof rid !== 'string') throw new TypeError('rid must be a string');
  const ridBuf = Buffer.from(rid, 'ascii');
  if (ridBuf.length < 1 || ridBuf.length > 64) throw new RangeError('rid length must be 1..64');

  let payload;
  if (!dataBuf) {
    payload = Buffer.alloc(0);
  } else if (Buffer.isBuffer(dataBuf)) {
    payload = dataBuf;
  } else if (ArrayBuffer.isView(dataBuf)) {
    payload = Buffer.from(dataBuf.buffer, dataBuf.byteOffset, dataBuf.byteLength);
  } else if (dataBuf instanceof ArrayBuffer) {
    payload = Buffer.from(dataBuf);
  } else {
    throw new TypeError('dataBuf must be Buffer, TypedArray, or ArrayBuffer');
  }

  const hdrLen = 12 + ridBuf.length;
  const out = Buffer.allocUnsafe(hdrLen + payload.length);
  out[0] = MAGIC;
  out[1] = VERSION;
  out[2] = kind;
  out[3] = ridBuf.length;
  ridBuf.copy(out, 4);
  const v = typeof value === 'bigint' ? value : BigInt(Math.max(0, Math.trunc(Number(value) || 0)));
  out.writeBigUInt64BE(v, 4 + ridBuf.length);
  if (payload.length > 0) payload.copy(out, hdrLen);
  return out;
}

function decodeFsFrame(raw) {
  let buf;
  if (Buffer.isBuffer(raw)) {
    buf = raw;
  } else if (ArrayBuffer.isView(raw)) {
    buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  } else if (raw instanceof ArrayBuffer) {
    buf = Buffer.from(raw);
  } else {
    return null;
  }

  if (buf.length < 13) return null;
  if (buf[0] !== MAGIC || buf[1] !== VERSION) return null;
  const kind = buf[2];
  if (kind !== KIND_CHUNK && kind !== KIND_UP) return null;
  const ridLen = buf[3];
  if (ridLen < 1 || ridLen > 64 || buf.length < 12 + ridLen) return null;

  const rid = buf.toString('ascii', 4, 4 + ridLen);
  const value = Number(buf.readBigUInt64BE(4 + ridLen));
  const data = buf.subarray(12 + ridLen);
  return { kind, rid, value, data };
}

function stripIpv4Mapped(ip) {
  if (typeof ip !== 'string') return '';
  return ip.trim().replace(/^::ffff:/i, '');
}

function parseIpv4(ip) {
  const s = stripIpv4Mapped(ip);
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const a = +m[1], b = +m[2], c = +m[3], d = +m[4];
  if (a > 255 || b > 255 || c > 255 || d > 255) return null;
  return [a, b, c, d];
}

function isPrivateLanIp(ip) {
  const oct = parseIpv4(ip);
  if (!oct) return false;
  const [a, b] = oct;
  if (a === 127) return false;                    // loopback
  if (a === 169 && b === 254) return false;       // link-local
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT / Tailscale
  if (a === 192 && b === 168) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

function readLinuxNicSpeedMbps(name) {
  if (process.platform !== 'linux' || !name) return 0;
  for (const cand of [name, name.replace(/^ovs_/, '')]) {
    try {
      const s = parseInt(fs.readFileSync(`/sys/class/net/${cand}/speed`, 'utf8').trim(), 10);
      if (Number.isFinite(s) && s > 0 && s < 65535) return s;
    } catch {}
  }
  return 0;
}

function listLocalLanIps() {
  let ifaces;
  try { ifaces = os.networkInterfaces(); } catch { return []; }
  const entries = new Map(); // ip -> max speedMbps
  for (const [name, list] of Object.entries(ifaces || {})) {
    if (!Array.isArray(list) || VIRTUAL_IFACE_RE.test(name)) continue;
    const speed = readLinuxNicSpeedMbps(name);
    for (const info of list) {
      if (!info || info.internal) continue;
      if (info.family !== 'IPv4' && info.family !== 4) continue;
      if (isPrivateLanIp(info.address)) {
        const ip = stripIpv4Mapped(info.address);
        const prev = entries.get(ip) || 0;
        if (speed >= prev) entries.set(ip, speed);
      }
    }
  }
  const rank = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : 2);
  return [...entries.keys()].sort((a, b) => (entries.get(b) - entries.get(a)) || (rank(a) - rank(b)) || a.localeCompare(b));
}

function sameSubnet24(ipsA, ipsB) {
  if (!Array.isArray(ipsA) || !Array.isArray(ipsB)) return null;
  const cleanA = [];
  for (const raw of ipsA) {
    const ip = stripIpv4Mapped(raw);
    if (isPrivateLanIp(ip)) cleanA.push({ ip, oct: parseIpv4(ip) });
  }
  const cleanB = [];
  for (const raw of ipsB) {
    const ip = stripIpv4Mapped(raw);
    if (isPrivateLanIp(ip)) cleanB.push({ ip, oct: parseIpv4(ip) });
  }
  for (const a of cleanA) {
    for (const b of cleanB) {
      if (a.oct[0] === b.oct[0] && a.oct[1] === b.oct[1] && a.oct[2] === b.oct[2]) {
        return { ipA: a.ip, ipB: b.ip };
      }
    }
  }
  return null;
}

module.exports = {
  KIND_CHUNK,
  KIND_UP,
  LAN_CHUNK,
  LAN_WINDOW,
  WAN_CHUNK,
  WAN_WINDOW,
  encodeFsFrame,
  decodeFsFrame,
  isPrivateLanIp,
  listLocalLanIps,
  sameSubnet24,
};

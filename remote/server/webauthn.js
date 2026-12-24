// Pure-Node WebAuthn (Passkey) cryptographic primitives: minimal RFC 8949 CBOR decoder,
// COSE public key -> JWK conversion (ES256 / RS256 / EdDSA), authenticatorData parsing,
// and registration / assertion verification. Zero external dependencies (Node crypto only).
'use strict';
const crypto = require('crypto');

const b64uEncode = (buf) => Buffer.from(buf).toString('base64url');
const b64uDecode = (str) => {
  if (typeof str !== 'string' || !str || !/^[A-Za-z0-9_-]+$/.test(str)) {
    throw new Error('invalid base64url');
  }
  return Buffer.from(str, 'base64url');
};
const sha256 = (data) => crypto.createHash('sha256').update(data).digest();
const safeEq = (a, b) => {
  const ba = Buffer.isBuffer(a) ? a : Buffer.from(String(a));
  const bb = Buffer.isBuffer(b) ? b : Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
};

// ---------- Minimal RFC 8949 CBOR decoder (bounded, safe against malformed input) ----------
function decodeCborAt(buf, offset = 0, depth = 0) {
  if (depth > 16) throw new Error('cbor too deep');
  if (offset >= buf.length) throw new Error('cbor truncated');
  const first = buf[offset++];
  const major = first >> 5;
  const ai = first & 0x1f;

  function readArg() {
    if (ai < 24) return ai;
    if (ai === 24) {
      if (offset + 1 > buf.length) throw new Error('cbor truncated');
      return buf[offset++];
    }
    if (ai === 25) {
      if (offset + 2 > buf.length) throw new Error('cbor truncated');
      const v = buf.readUInt16BE(offset); offset += 2; return v;
    }
    if (ai === 26) {
      if (offset + 4 > buf.length) throw new Error('cbor truncated');
      const v = buf.readUInt32BE(offset); offset += 4; return v;
    }
    if (ai === 27) {
      if (offset + 8 > buf.length) throw new Error('cbor truncated');
      const v = Number(buf.readBigUInt64BE(offset)); offset += 8; return v;
    }
    throw new Error(`cbor unsupported additional info ${ai}`);
  }

  if (major === 0) return { value: readArg(), offset };
  if (major === 1) return { value: -1 - readArg(), offset };
  if (major === 2) {
    const len = readArg();
    if (len < 0 || offset + len > buf.length) throw new Error('cbor bytes out of range');
    return { value: Buffer.from(buf.subarray(offset, offset + len)), offset: offset + len };
  }
  if (major === 3) {
    const len = readArg();
    if (len < 0 || offset + len > buf.length) throw new Error('cbor text out of range');
    return { value: buf.subarray(offset, offset + len).toString('utf8'), offset: offset + len };
  }
  if (major === 4) {
    const len = readArg();
    if (len > 4096) throw new Error('cbor array too large');
    const arr = [];
    for (let i = 0; i < len; i++) {
      const item = decodeCborAt(buf, offset, depth + 1);
      arr.push(item.value);
      offset = item.offset;
    }
    return { value: arr, offset };
  }
  if (major === 5) {
    const len = readArg();
    if (len > 4096) throw new Error('cbor map too large');
    const map = new Map();
    for (let i = 0; i < len; i++) {
      const k = decodeCborAt(buf, offset, depth + 1);
      offset = k.offset;
      const v = decodeCborAt(buf, offset, depth + 1);
      offset = v.offset;
      map.set(k.value, v.value);
    }
    return { value: map, offset };
  }
  if (major === 6) {
    readArg(); // tag number
    return decodeCborAt(buf, offset, depth + 1);
  }
  if (major === 7) {
    if (ai === 20) return { value: false, offset };
    if (ai === 21) return { value: true, offset };
    if (ai === 22) return { value: null, offset };
    if (ai === 23) return { value: undefined, offset };
    if (ai === 25) { if (offset + 2 > buf.length) throw new Error('cbor truncated'); return { value: 0, offset: offset + 2 }; }
    if (ai === 26) { if (offset + 4 > buf.length) throw new Error('cbor truncated'); const v = buf.readFloatBE(offset); return { value: v, offset: offset + 4 }; }
    if (ai === 27) { if (offset + 8 > buf.length) throw new Error('cbor truncated'); const v = buf.readDoubleBE(offset); return { value: v, offset: offset + 8 }; }
    throw new Error(`cbor unsupported simple ${ai}`);
  }
  throw new Error(`cbor unsupported major ${major}`);
}

function decodeCbor(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return decodeCborAt(b, 0, 0).value;
}

// ---------- COSE public key -> JWK (ES256 -7, RS256 -257, EdDSA -8) ----------
function coseToJwk(coseMap) {
  if (!(coseMap instanceof Map)) throw new Error('invalid COSE key');
  const kty = coseMap.get(1);
  const alg = coseMap.get(3);
  if (kty === 2 && alg === -7) {
    const crv = coseMap.get(-1);
    const x = coseMap.get(-2);
    const y = coseMap.get(-3);
    if (crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) {
      throw new Error('unsupported EC2 key parameters');
    }
    const jwk = { kty: 'EC', crv: 'P-256', x: b64uEncode(x), y: b64uEncode(y) };
    crypto.createPublicKey({ key: jwk, format: 'jwk' }); // validate immediately
    return { alg: -7, jwk };
  }
  if (kty === 3 && alg === -257) {
    const n = coseMap.get(-1);
    const e = coseMap.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 128 || e.length < 1) {
      throw new Error('unsupported RSA key parameters');
    }
    const jwk = { kty: 'RSA', n: b64uEncode(n), e: b64uEncode(e) };
    crypto.createPublicKey({ key: jwk, format: 'jwk' });
    return { alg: -257, jwk };
  }
  if (kty === 1 && alg === -8) {
    const crv = coseMap.get(-1);
    const x = coseMap.get(-2);
    if (crv !== 6 || !Buffer.isBuffer(x) || x.length !== 32) {
      throw new Error('unsupported OKP key parameters');
    }
    const jwk = { kty: 'OKP', crv: 'Ed25519', x: b64uEncode(x) };
    crypto.createPublicKey({ key: jwk, format: 'jwk' });
    return { alg: -8, jwk };
  }
  throw new Error(`unsupported COSE key kty=${kty} alg=${alg}`);
}

// ---------- Authenticator Data ----------
function parseAuthData(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 37) throw new Error('authenticatorData too short');
  const rpIdHash = buf.subarray(0, 32);
  const flags = buf[32];
  const signCount = buf.readUInt32BE(33);
  const out = {
    rpIdHash,
    flags: {
      raw: flags,
      up: !!(flags & 0x01),
      uv: !!(flags & 0x04),
      be: !!(flags & 0x08),
      bs: !!(flags & 0x10),
      at: !!(flags & 0x40),
      ed: !!(flags & 0x80),
    },
    signCount,
  };
  if (out.flags.at) {
    if (buf.length < 55) throw new Error('attested credential data too short');
    const aaguid = buf.subarray(37, 53).toString('hex');
    const credIdLen = buf.readUInt16BE(53);
    if (credIdLen < 1 || 55 + credIdLen > buf.length) throw new Error('credentialId length out of range');
    const credentialId = b64uEncode(buf.subarray(55, 55 + credIdLen));
    const cose = decodeCborAt(buf, 55 + credIdLen, 0);
    const { alg, jwk } = coseToJwk(cose.value);
    out.aaguid = aaguid;
    out.credentialId = credentialId;
    out.alg = alg;
    out.jwk = jwk;
  }
  return out;
}

function parseClientData(b64uStr) {
  const raw = b64uDecode(b64uStr);
  let json;
  try { json = JSON.parse(raw.toString('utf8')); } catch { throw new Error('invalid clientDataJSON'); }
  if (!json || typeof json !== 'object') throw new Error('invalid clientDataJSON');
  return { raw, json };
}

function resolveRp(cfgOrigin, req) {
  if (cfgOrigin) {
    const u = new URL(cfgOrigin);
    return { rpId: u.hostname, origin: u.origin };
  }
  const originHdr = String(req && req.headers && req.headers.origin || '');
  if (originHdr) {
    const u = new URL(originHdr);
    return { rpId: u.hostname, origin: u.origin };
  }
  const host = String(req && req.headers && req.headers.host || 'localhost');
  const proto = req && req.headers && req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
  const u = new URL(`${proto}://${host}`);
  return { rpId: u.hostname, origin: u.origin };
}

function verifyRegistration({ response, expectedChallenge, expectedOrigin, expectedRpId, requireUv = true }) {
  if (!response || typeof response !== 'object') throw new Error('missing response');
  const { json } = parseClientData(response.clientDataJSON);
  if (json.type !== 'webauthn.create') throw new Error('wrong clientData type');
  if (!safeEq(String(json.challenge || ''), expectedChallenge)) throw new Error('challenge mismatch');
  if (json.origin !== expectedOrigin) throw new Error('origin mismatch');
  if (json.crossOrigin === true) throw new Error('cross-origin not allowed');

  const attBuf = b64uDecode(response.attestationObject);
  const att = decodeCbor(attBuf);
  if (!(att instanceof Map)) throw new Error('invalid attestationObject');
  const authDataBuf = att.get('authData');
  if (!Buffer.isBuffer(authDataBuf)) throw new Error('missing authData');

  const ad = parseAuthData(authDataBuf);
  if (!safeEq(ad.rpIdHash, sha256(expectedRpId))) throw new Error('rpIdHash mismatch');
  if (!ad.flags.up) throw new Error('user presence required');
  if (requireUv && !ad.flags.uv) throw new Error('user verification required');
  if (!ad.flags.at || !ad.credentialId || !ad.jwk) throw new Error('missing attested credential');

  const ALLOWED_TRANSPORTS = new Set(['internal', 'hybrid', 'usb', 'nfc', 'ble']);
  const transports = Array.isArray(response.transports)
    ? [...new Set(response.transports.filter((t) => ALLOWED_TRANSPORTS.has(t)))]
    : [];

  return {
    id: ad.credentialId,
    alg: ad.alg,
    jwk: ad.jwk,
    signCount: ad.signCount,
    backedUp: ad.flags.bs,
    backupEligible: ad.flags.be,
    aaguid: ad.aaguid,
    transports,
  };
}

function verifyAssertion({ response, credential, expectedChallenge, expectedOrigin, expectedRpId, requireUv = true }) {
  if (!response || typeof response !== 'object' || !credential || !credential.jwk) {
    throw new Error('missing assertion data');
  }
  const { raw: clientDataRaw, json } = parseClientData(response.clientDataJSON);
  if (json.type !== 'webauthn.get') throw new Error('wrong clientData type');
  if (!safeEq(String(json.challenge || ''), expectedChallenge)) throw new Error('challenge mismatch');
  if (json.origin !== expectedOrigin) throw new Error('origin mismatch');
  if (json.crossOrigin === true) throw new Error('cross-origin not allowed');

  const authDataBuf = b64uDecode(response.authenticatorData);
  const sigBuf = b64uDecode(response.signature);
  const ad = parseAuthData(authDataBuf);
  if (!safeEq(ad.rpIdHash, sha256(expectedRpId))) throw new Error('rpIdHash mismatch');
  if (!ad.flags.up) throw new Error('user presence required');
  if (requireUv && !ad.flags.uv) throw new Error('user verification required');

  const signed = Buffer.concat([authDataBuf, sha256(clientDataRaw)]);
  const pubKey = crypto.createPublicKey({ key: credential.jwk, format: 'jwk' });
  const digest = credential.alg === -8 ? null : 'sha256';
  const ok = crypto.verify(digest, signed, pubKey, sigBuf);
  if (!ok) throw new Error('invalid signature');

  const prev = Number(credential.signCount) || 0;
  if ((prev > 0 || ad.signCount > 0) && ad.signCount <= prev) {
    throw new Error('signCount did not advance');
  }

  return { signCount: ad.signCount, backedUp: ad.flags.bs };
}

module.exports = {
  b64uEncode,
  b64uDecode,
  decodeCbor,
  decodeCborAt,
  coseToJwk,
  parseAuthData,
  resolveRp,
  verifyRegistration,
  verifyAssertion,
};

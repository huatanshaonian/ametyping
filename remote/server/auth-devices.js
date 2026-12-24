// Persistent store for Passkeys (WebAuthn credentials) and Trusted Browser tokens (30-day TOTP bypass).
// Stored in <dataDir>/auth-devices.json (atomic write, 0600 permissions). Trusted tokens are stored
// only as SHA-256 hashes; raw tokens live exclusively in HttpOnly cookies on the browser.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_TRUST_DAYS = 30;
const CHALLENGE_TTL_MS = 3 * 60 * 1000;
const MAX_CHALLENGES = 64;
const MAX_PASSKEYS = 32;
const MAX_TRUSTED = 32;
const TOUCH_FLUSH_MS = 10 * 60 * 1000;

const sha256Hex = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function cleanName(name, fallback) {
  const s = String(name || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 60);
  return s || fallback;
}

function deviceLabelFromUa(ua) {
  const s = String(ua || '');
  let os = '未知设备';
  if (/iPhone/i.test(s)) os = 'iPhone';
  else if (/iPad/i.test(s)) os = 'iPad';
  else if (/Android/i.test(s)) os = 'Android';
  else if (/Windows NT/i.test(s)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(s)) os = 'macOS';
  else if (/Linux/i.test(s)) os = 'Linux';

  let br = '';
  if (/Edg\//i.test(s)) br = 'Edge';
  else if (/OPR\/|Opera/i.test(s)) br = 'Opera';
  else if (/Firefox\//i.test(s)) br = 'Firefox';
  else if (/Chrome\/|CriOS\//i.test(s)) br = 'Chrome';
  else if (/Safari\//i.test(s)) br = 'Safari';
  return br ? `${os} · ${br}` : os;
}

const ALLOWED_THEMES = new Set(['windose', 'win98', 'gothic']);
const ALLOWED_SHADES = {
  windose: new Set(['', 'night', 'plum']),
  win98: new Set(['', 'desert', 'green']),
  gothic: new Set(['', 'berry', 'rose', 'velvet']),
};

function normalizeUiTheme(input) {
  const theme = input && ALLOWED_THEMES.has(input.theme) ? input.theme : 'windose';
  const rawShade = input && typeof input.shade === 'string' ? input.shade : '';
  const shade = ALLOWED_SHADES[theme].has(rawShade) ? rawShade : '';
  return { theme, shade };
}

function createAuthDevices({ dataDir, trustDays } = {}) {
  const days = Math.max(1, Math.min(90, Math.trunc(Number(trustDays) || DEFAULT_TRUST_DAYS)));
  const trustMs = days * 24 * 3600 * 1000;
  const file = path.join(dataDir, 'auth-devices.json');

  let state = load();
  const challenges = new Map(); // challenge -> { purpose, rpId, origin, createdAt }
  let lastTouchSave = 0;

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      return {
        userHandle: typeof raw.userHandle === 'string' && raw.userHandle ? raw.userHandle : crypto.randomBytes(32).toString('base64url'),
        passkeys: Array.isArray(raw.passkeys) ? raw.passkeys : [],
        trustedDevices: Array.isArray(raw.trustedDevices) ? raw.trustedDevices : [],
        uiTheme: normalizeUiTheme(raw.uiTheme),
      };
    } catch {
      return {
        userHandle: crypto.randomBytes(32).toString('base64url'),
        passkeys: [],
        trustedDevices: [],
        uiTheme: { theme: 'windose', shade: '' },
      };
    }
  }

  function save() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  function pruneExpired(now = Date.now()) {
    const before = state.trustedDevices.length;
    state.trustedDevices = state.trustedDevices.filter((d) => d && typeof d.hash === 'string' && d.expiresAt > now);
    if (state.trustedDevices.length !== before) {
      try { save(); } catch {}
    }
  }

  // ---------- WebAuthn challenges ----------
  function createChallenge(purpose, rpId, origin, now = Date.now()) {
    for (const [k, v] of challenges) {
      if (now - v.createdAt > CHALLENGE_TTL_MS) challenges.delete(k);
    }
    while (challenges.size >= MAX_CHALLENGES) {
      const oldest = challenges.keys().next().value;
      if (oldest === undefined) break;
      challenges.delete(oldest);
    }
    const challenge = crypto.randomBytes(32).toString('base64url');
    challenges.set(challenge, { purpose, rpId, origin, createdAt: now });
    return challenge;
  }

  function consumeChallenge(challenge, expectedPurpose, now = Date.now()) {
    if (typeof challenge !== 'string' || !challenge) return null;
    const entry = challenges.get(challenge);
    if (!entry) return null;
    challenges.delete(challenge); // single-use: consumed even if purpose mismatches
    if (now - entry.createdAt > CHALLENGE_TTL_MS) return null;
    if (entry.purpose !== expectedPurpose) return null;
    return entry;
  }

  // ---------- Passkeys ----------
  function hasPasskeys() { return state.passkeys.length > 0; }
  function getUserHandle() { return state.userHandle; }
  function getPasskey(id) {
    return state.passkeys.find((p) => p.id === id) || null;
  }
  function listPasskeys() {
    return state.passkeys.map((p) => ({
      id: p.id,
      name: p.name,
      alg: p.alg,
      transports: p.transports || [],
      backedUp: !!p.backedUp,
      createdAt: p.createdAt,
      lastUsedAt: p.lastUsedAt || 0,
      lastIp: p.lastIp || '',
    }));
  }
  function allowCredentials() {
    return state.passkeys.map((p) => ({
      type: 'public-key',
      id: p.id,
      ...(Array.isArray(p.transports) && p.transports.length ? { transports: p.transports } : {}),
    }));
  }
  function addPasskey(cred, { name, ip, ua, now = Date.now() } = {}) {
    if (state.passkeys.some((p) => p.id === cred.id)) {
      throw new Error('这把通行密钥已经注册过了');
    }
    if (state.passkeys.length >= MAX_PASSKEYS) {
      throw new Error(`通行密钥数量已达上限（${MAX_PASSKEYS} 个），请先删除不用的`);
    }
    const item = {
      id: cred.id,
      name: cleanName(name, deviceLabelFromUa(ua)),
      alg: cred.alg,
      jwk: cred.jwk,
      signCount: Number(cred.signCount) || 0,
      transports: Array.isArray(cred.transports) ? cred.transports : [],
      backedUp: !!cred.backedUp,
      aaguid: cred.aaguid || '',
      createdAt: now,
      lastUsedAt: 0,
      lastIp: String(ip || ''),
      ua: String(ua || '').slice(0, 200),
    };
    state.passkeys.push(item);
    save();
    return {
      id: item.id, name: item.name, alg: item.alg, transports: item.transports,
      backedUp: item.backedUp, createdAt: item.createdAt, lastUsedAt: 0, lastIp: item.lastIp,
    };
  }
  function renamePasskey(id, name) {
    const p = getPasskey(id);
    if (!p) return null;
    p.name = cleanName(name, p.name);
    save();
    return { id: p.id, name: p.name };
  }
  function removePasskey(id) {
    const i = state.passkeys.findIndex((p) => p.id === id);
    if (i < 0) return false;
    state.passkeys.splice(i, 1);
    save();
    return true;
  }
  function touchPasskey(id, signCount, ip, backedUp, now = Date.now()) {
    const p = getPasskey(id);
    if (!p) return;
    p.signCount = Number(signCount) || p.signCount || 0;
    if (typeof backedUp === 'boolean') p.backedUp = backedUp;
    p.lastUsedAt = now;
    if (ip) p.lastIp = String(ip);
    save();
  }

  // ---------- Trusted Devices (30-day cookie) ----------
  function issueTrustedDevice({ ip, ua, name, now = Date.now() } = {}) {
    pruneExpired(now);
    const rawToken = crypto.randomBytes(32).toString('base64url');
    const id = 'td_' + crypto.randomBytes(8).toString('hex');
    const rec = {
      id,
      hash: sha256Hex(rawToken),
      name: cleanName(name, deviceLabelFromUa(ua)),
      createdAt: now,
      expiresAt: now + trustMs,
      lastUsedAt: now,
      lastIp: String(ip || ''),
      ua: String(ua || '').slice(0, 200),
    };
    state.trustedDevices.push(rec);
    // keep newest MAX_TRUSTED entries if exceeded
    if (state.trustedDevices.length > MAX_TRUSTED) {
      state.trustedDevices.sort((a, b) => (b.lastUsedAt || b.createdAt) - (a.lastUsedAt || a.createdAt));
      state.trustedDevices.length = MAX_TRUSTED;
    }
    save();
    return {
      token: rawToken,
      maxAge: Math.floor(trustMs / 1000),
      item: {
        id: rec.id, name: rec.name, createdAt: rec.createdAt, expiresAt: rec.expiresAt,
        lastUsedAt: rec.lastUsedAt, lastIp: rec.lastIp, current: true,
      },
    };
  }

  function matchTrustedDevice(rawToken, now = Date.now()) {
    if (typeof rawToken !== 'string' || rawToken.length < 20 || rawToken.length > 256) return null;
    const target = Buffer.from(sha256Hex(rawToken));
    let matched = null;
    for (const d of state.trustedDevices) {
      if (!d || typeof d.hash !== 'string' || d.hash.length !== target.length) continue;
      if (crypto.timingSafeEqual(Buffer.from(d.hash), target)) {
        if (d.expiresAt > now) matched = d;
        break;
      }
    }
    return matched;
  }

  function touchTrustedDevice(id, ip, now = Date.now(), forceSave = false) {
    const d = state.trustedDevices.find((x) => x.id === id);
    if (!d) return;
    d.lastUsedAt = now;
    if (ip) d.lastIp = String(ip);
    if (forceSave || now - lastTouchSave >= TOUCH_FLUSH_MS) {
      lastTouchSave = now;
      try { save(); } catch {}
    }
  }

  function listTrustedDevices(currentRawToken, now = Date.now()) {
    pruneExpired(now);
    const cur = currentRawToken ? matchTrustedDevice(currentRawToken, now) : null;
    return state.trustedDevices.map((d) => ({
      id: d.id,
      name: d.name,
      createdAt: d.createdAt,
      expiresAt: d.expiresAt,
      lastUsedAt: d.lastUsedAt || d.createdAt,
      lastIp: d.lastIp || '',
      current: !!(cur && cur.id === d.id),
    }));
  }

  function revokeTrustedDevice(id) {
    const i = state.trustedDevices.findIndex((d) => d.id === id);
    if (i < 0) return false;
    state.trustedDevices.splice(i, 1);
    save();
    return true;
  }

  function revokeAllTrustedDevices() {
    const n = state.trustedDevices.length;
    if (n === 0) return 0;
    state.trustedDevices = [];
    save();
    return n;
  }

  function getUiTheme() {
    return normalizeUiTheme(state.uiTheme);
  }

  function setUiTheme(input) {
    const next = normalizeUiTheme(input);
    const cur = normalizeUiTheme(state.uiTheme);
    if (cur.theme !== next.theme || cur.shade !== next.shade) {
      state.uiTheme = next;
      save();
    }
    return next;
  }

  return {
    trustDays: days,
    deviceLabelFromUa,
    getUiTheme,
    setUiTheme,
    createChallenge,
    consumeChallenge,
    hasPasskeys,
    getUserHandle,
    getPasskey,
    listPasskeys,
    allowCredentials,
    addPasskey,
    renamePasskey,
    removePasskey,
    touchPasskey,
    issueTrustedDevice,
    matchTrustedDevice,
    touchTrustedDevice,
    listTrustedDevices,
    revokeTrustedDevice,
    revokeAllTrustedDevices,
  };
}

module.exports = { createAuthDevices, deviceLabelFromUa };

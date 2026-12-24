'use strict';
// Unit + end-to-end integration tests for Passkey (WebAuthn ES256/RS256/EdDSA) and Trusted Browser (30-day cookie).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const auth = require('../server/auth');
const webauthn = require('../server/webauthn');
const { createAuthDevices } = require('../server/auth-devices');

// ---------- Test-only minimal CBOR encoder to synthesize real WebAuthn attestationObjects ----------
function cborHead(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b; }
  const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(n, 1); return b;
}
function encodeCbor(val) {
  if (typeof val === 'number') {
    return val >= 0 ? cborHead(0, val) : cborHead(1, -1 - val);
  }
  if (Buffer.isBuffer(val)) return Buffer.concat([cborHead(2, val.length), val]);
  if (typeof val === 'string') { const b = Buffer.from(val, 'utf8'); return Buffer.concat([cborHead(3, b.length), b]); }
  if (Array.isArray(val)) return Buffer.concat([cborHead(4, val.length), ...val.map(encodeCbor)]);
  if (val instanceof Map) {
    const parts = [cborHead(5, val.size)];
    for (const [k, v] of val.entries()) { parts.push(encodeCbor(k), encodeCbor(v)); }
    return Buffer.concat(parts);
  }
  if (val && typeof val === 'object') {
    const entries = Object.entries(val);
    const parts = [cborHead(5, entries.length)];
    for (const [k, v] of entries) { parts.push(encodeCbor(k), encodeCbor(v)); }
    return Buffer.concat(parts);
  }
  throw new Error('unsupported test cbor value');
}

function makeKeyAndCose(kind) {
  if (kind === 'ES256') {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = publicKey.export({ format: 'jwk' });
    const cose = new Map([
      [1, 2], [3, -7], [-1, 1],
      [-2, Buffer.from(jwk.x, 'base64url')],
      [-3, Buffer.from(jwk.y, 'base64url')],
    ]);
    return { privateKey, publicKey, cose, digest: 'sha256' };
  }
  if (kind === 'RS256') {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = publicKey.export({ format: 'jwk' });
    const cose = new Map([
      [1, 3], [3, -257],
      [-1, Buffer.from(jwk.n, 'base64url')],
      [-2, Buffer.from(jwk.e, 'base64url')],
    ]);
    return { privateKey, publicKey, cose, digest: 'sha256' };
  }
  if (kind === 'EdDSA') {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const jwk = publicKey.export({ format: 'jwk' });
    const cose = new Map([
      [1, 1], [3, -8], [-1, 6],
      [-2, Buffer.from(jwk.x, 'base64url')],
    ]);
    return { privateKey, publicKey, cose, digest: null };
  }
  throw new Error('unknown key kind');
}

function buildRegistrationPayload({ kind = 'ES256', rpId, origin, challenge, flags = 0x45, signCount = 0, credIdBuf }) {
  const key = makeKeyAndCose(kind);
  const cid = credIdBuf || crypto.randomBytes(16);
  const rpIdHash = crypto.createHash('sha256').update(rpId).digest();
  const cnt = Buffer.alloc(4); cnt.writeUInt32BE(signCount, 0);
  const aaguid = Buffer.alloc(16, 0x11);
  const cidLen = Buffer.alloc(2); cidLen.writeUInt16BE(cid.length, 0);
  const coseBytes = encodeCbor(key.cose);
  const authData = Buffer.concat([rpIdHash, Buffer.from([flags]), cnt, aaguid, cidLen, cid, coseBytes]);
  const attestationObject = encodeCbor({ fmt: 'none', attStmt: {}, authData });
  const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin, crossOrigin: false }));
  return {
    key,
    credId: webauthn.b64uEncode(cid),
    response: {
      clientDataJSON: webauthn.b64uEncode(clientDataJSON),
      attestationObject: webauthn.b64uEncode(attestationObject),
      transports: ['internal'],
    },
  };
}

function buildAssertionPayload({ key, rpId, origin, challenge, flags = 0x05, signCount = 1, crossOrigin = false }) {
  const rpIdHash = crypto.createHash('sha256').update(rpId).digest();
  const cnt = Buffer.alloc(4); cnt.writeUInt32BE(signCount, 0);
  const authenticatorData = Buffer.concat([rpIdHash, Buffer.from([flags]), cnt]);
  const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin }));
  const clientHash = crypto.createHash('sha256').update(clientDataJSON).digest();
  const sig = crypto.sign(key.digest, Buffer.concat([authenticatorData, clientHash]), key.privateKey);
  return {
    clientDataJSON: webauthn.b64uEncode(clientDataJSON),
    authenticatorData: webauthn.b64uEncode(authenticatorData),
    signature: webauthn.b64uEncode(sig),
  };
}

describe('webauthn crypto primitives', () => {
  for (const kind of ['ES256', 'RS256', 'EdDSA']) {
    it(`verifies registration and assertion for ${kind}`, () => {
      const rpId = 'win98.huatan.org';
      const origin = 'https://win98.huatan.org';
      const chReg = crypto.randomBytes(32).toString('base64url');
      const reg = buildRegistrationPayload({ kind, rpId, origin, challenge: chReg });
      const cred = webauthn.verifyRegistration({
        response: reg.response,
        expectedChallenge: chReg,
        expectedOrigin: origin,
        expectedRpId: rpId,
      });
      assert.equal(cred.id, reg.credId);
      assert.deepEqual(cred.transports, ['internal']);

      const chAuth = crypto.randomBytes(32).toString('base64url');
      const assertion = buildAssertionPayload({ key: reg.key, rpId, origin, challenge: chAuth, signCount: 0 });
      const res = webauthn.verifyAssertion({
        response: assertion,
        credential: cred,
        expectedChallenge: chAuth,
        expectedOrigin: origin,
        expectedRpId: rpId,
      });
      assert.equal(res.signCount, 0);
    });
  }

  it('rejects bad challenge, bad origin, missing UV, tampered signature, and signCount rollback', () => {
    const rpId = 'win98.huatan.org';
    const origin = 'https://win98.huatan.org';
    const chReg = crypto.randomBytes(32).toString('base64url');
    const reg = buildRegistrationPayload({ kind: 'ES256', rpId, origin, challenge: chReg, signCount: 5 });
    const cred = webauthn.verifyRegistration({
      response: reg.response, expectedChallenge: chReg, expectedOrigin: origin, expectedRpId: rpId,
    });

    const chAuth = crypto.randomBytes(32).toString('base64url');
    // wrong challenge
    assert.throws(() => webauthn.verifyAssertion({
      response: buildAssertionPayload({ key: reg.key, rpId, origin, challenge: 'wrong', signCount: 6 }),
      credential: cred, expectedChallenge: chAuth, expectedOrigin: origin, expectedRpId: rpId,
    }), /challenge mismatch/);

    // wrong origin
    assert.throws(() => webauthn.verifyAssertion({
      response: buildAssertionPayload({ key: reg.key, rpId, origin: 'https://evil.example', challenge: chAuth, signCount: 6 }),
      credential: cred, expectedChallenge: chAuth, expectedOrigin: origin, expectedRpId: rpId,
    }), /origin mismatch/);

    // missing UV (flags = 0x01 UP only, no UV bit 0x04)
    assert.throws(() => webauthn.verifyAssertion({
      response: buildAssertionPayload({ key: reg.key, rpId, origin, challenge: chAuth, flags: 0x01, signCount: 6 }),
      credential: cred, expectedChallenge: chAuth, expectedOrigin: origin, expectedRpId: rpId,
    }), /user verification required/);

    // crossOrigin
    assert.throws(() => webauthn.verifyAssertion({
      response: buildAssertionPayload({ key: reg.key, rpId, origin, challenge: chAuth, crossOrigin: true, signCount: 6 }),
      credential: cred, expectedChallenge: chAuth, expectedOrigin: origin, expectedRpId: rpId,
    }), /cross-origin/);

    // signCount rollback (5 -> 5)
    assert.throws(() => webauthn.verifyAssertion({
      response: buildAssertionPayload({ key: reg.key, rpId, origin, challenge: chAuth, signCount: 5 }),
      credential: cred, expectedChallenge: chAuth, expectedOrigin: origin, expectedRpId: rpId,
    }), /signCount/);

    // wrong key signature
    const otherKey = makeKeyAndCose('ES256');
    assert.throws(() => webauthn.verifyAssertion({
      response: buildAssertionPayload({ key: otherKey, rpId, origin, challenge: chAuth, signCount: 6 }),
      credential: cred, expectedChallenge: chAuth, expectedOrigin: origin, expectedRpId: rpId,
    }), /invalid signature/);
  });
});

describe('auth-devices store', () => {
  it('stores trusted device hashes only, enforces expiry, and consumes challenges once', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-auth-dev-'));
    try {
      const store = createAuthDevices({ dataDir: dir, trustDays: 30 });
      const ch = store.createChallenge('login', 'win98.huatan.org', 'https://win98.huatan.org');
      assert.equal(store.consumeChallenge(ch, 'stepup'), null);
      // already consumed on mismatched attempt
      assert.equal(store.consumeChallenge(ch, 'login'), null);

      const ch2 = store.createChallenge('login', 'win98.huatan.org', 'https://win98.huatan.org');
      assert.ok(store.consumeChallenge(ch2, 'login'));
      assert.equal(store.consumeChallenge(ch2, 'login'), null);

      const issued = store.issueTrustedDevice({ ip: '192.168.114.233', ua: 'Mozilla/5.0 (Windows NT 10.0) Edg/131.0' });
      assert.equal(issued.item.name, 'Windows · Edge');
      assert.ok(store.matchTrustedDevice(issued.token));

      // raw token must never appear on disk
      const onDisk = fs.readFileSync(path.join(dir, 'auth-devices.json'), 'utf8');
      assert.equal(onDisk.includes(issued.token), false);

      // expired check
      const after31d = Date.now() + 31 * 24 * 3600 * 1000;
      assert.equal(store.matchTrustedDevice(issued.token, after31d), null);

      // reload from disk preserves trusted device
      const store2 = createAuthDevices({ dataDir: dir, trustDays: 30 });
      assert.ok(store2.matchTrustedDevice(issued.token));
      assert.equal(store2.revokeTrustedDevice(issued.item.id), true);
      assert.equal(store2.matchTrustedDevice(issued.token), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------- End-to-end HTTP integration against a real spawned server.js ----------
function httpReq(port, method, reqPath, { body, cookies = {}, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const cookieHeader = Object.entries(cookies).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');
    const payload = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        Host: `127.0.0.1:${port}`,
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch {}
        const setCookies = {};
        for (const sc of res.headers['set-cookie'] || []) {
          const m = /^([^=]+)=([^;]*)/.exec(sc);
          if (m) setCookies[m[1]] = m[2];
        }
        resolve({ status: res.statusCode, json, text, setCookies, rawSetCookie: res.headers['set-cookie'] || [] });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function startTestServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-auth-e2e-'));
  const totpSecret = auth.newTotpSecret();
  const port = 20000 + Math.floor(Math.random() * 25000);
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    user: 'tester',
    password: auth.hashPassword('Sup3r-Secret-Pass!'),
    totpSecret,
    web: { host: '127.0.0.1', port },
    origin: `http://127.0.0.1:${port}`,
    secureCookies: false,
    control: true,
    dataDir: path.join(dir, 'data'),
    agents: [],
  }));

  const proc = spawn(process.execPath, [path.resolve(__dirname, '../server/server.js')], {
    env: { ...process.env, AME_REMOTE_CONFIG: cfgPath, AME_FRESH_MS: '250' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server start timeout: ' + out)), 10000);
    proc.stdout.on('data', (b) => {
      out += b.toString('utf8');
      if (out.includes('监听')) { clearTimeout(timer); resolve(); }
    });
    proc.stderr.on('data', (b) => { out += b.toString('utf8'); });
    proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited ${code}: ${out}`)); });
  });

  const stop = () => new Promise((resolve) => {
    proc.once('exit', () => { fs.rmSync(dir, { recursive: true, force: true }); resolve(); });
    proc.kill();
  });
  return { port, totpSecret, stop, origin: `http://127.0.0.1:${port}`, rpId: '127.0.0.1' };
}

describe('server e2e: trusted browser + passkey login and step-up', () => {
  it('supports trusted browser login/step-up exemption and instant revocation', async () => {
    const srv = await startTestServer();
    try {
      const opt0 = await httpReq(srv.port, 'GET', '/api/login/options');
      assert.equal(opt0.status, 200);
      assert.equal(opt0.json.trusted, false);
      assert.equal(opt0.json.passkey, false);

      // 1. Login with password + TOTP + trustDevice=true
      const step0 = Math.floor(Date.now() / 30000);
      const code0 = auth.totpAt(srv.totpSecret, step0);
      const login1 = await httpReq(srv.port, 'POST', '/api/login', {
        body: { user: 'tester', password: 'Sup3r-Secret-Pass!', code: code0, trustDevice: true },
      });
      assert.equal(login1.status, 200);
      assert.ok(login1.setCookies.sid);
      assert.ok(login1.setCookies.trust);
      const trustCookie = login1.setCookies.trust;

      // 2. Options now advertise trusted=true to this browser only
      const opt1 = await httpReq(srv.port, 'GET', '/api/login/options', { cookies: { trust: trustCookie } });
      assert.equal(opt1.json.trusted, true);
      const optOther = await httpReq(srv.port, 'GET', '/api/login/options');
      assert.equal(optOther.json.trusted, false);

      // 3. Logout clears sid, then re-login with password ONLY (no TOTP!)
      await httpReq(srv.port, 'POST', '/api/logout', { cookies: { sid: login1.setCookies.sid, trust: trustCookie } });
      const badPass = await httpReq(srv.port, 'POST', '/api/login', {
        body: { user: 'tester', password: 'wrong' },
        cookies: { trust: trustCookie },
      });
      assert.equal(badPass.status, 401);

      const login2 = await httpReq(srv.port, 'POST', '/api/login', {
        body: { user: 'tester', password: 'Sup3r-Secret-Pass!' },
        cookies: { trust: trustCookie },
      });
      assert.equal(login2.status, 200);
      const sid2 = login2.setCookies.sid;
      assert.ok(sid2);

      // 4. Wait past AME_FRESH_MS (250ms): step-up is bypassed WITH trust cookie, required WITHOUT trust cookie
      await new Promise((r) => setTimeout(r, 320));
      const noTrustAct = await httpReq(srv.port, 'POST', '/api/agents/add', {
        body: { name: 'pc-notrust' },
        cookies: { sid: sid2 },
      });
      assert.equal(noTrustAct.json.need, 'totp');

      const withTrustAct = await httpReq(srv.port, 'POST', '/api/agents/add', {
        body: { name: 'pc-trusted' },
        cookies: { sid: sid2, trust: trustCookie },
      });
      assert.equal(withTrustAct.json.ok, true);

      // 5. Revoke trusted browser: instant revocation of both step-up and password-only login
      const rev = await httpReq(srv.port, 'POST', '/api/auth/trust/revoke', {
        body: {},
        cookies: { sid: sid2, trust: trustCookie },
      });
      assert.equal(rev.json.ok, true);
      assert.equal(rev.setCookies.trust, '');

      const afterRevokeAct = await httpReq(srv.port, 'POST', '/api/agents/add', {
        body: { name: 'pc-after-revoke' },
        cookies: { sid: sid2, trust: trustCookie },
      });
      assert.equal(afterRevokeAct.json.need, 'totp');

      const afterRevokeLogin = await httpReq(srv.port, 'POST', '/api/login', {
        body: { user: 'tester', password: 'Sup3r-Secret-Pass!' },
        cookies: { trust: trustCookie },
      });
      assert.equal(afterRevokeLogin.status, 401);
    } finally {
      await srv.stop();
    }
  });

  it('supports Passkey registration, passwordless login, replay rejection, step-up, rename, and removal', async () => {
    const srv = await startTestServer();
    try {
      // Login with TOTP first
      const code = auth.totpAt(srv.totpSecret, Math.floor(Date.now() / 30000));
      const login = await httpReq(srv.port, 'POST', '/api/login', {
        body: { user: 'tester', password: 'Sup3r-Secret-Pass!', code },
      });
      assert.equal(login.status, 200);
      const sid = login.setCookies.sid;

      // 1. Register an ES256 Passkey (immediately while fresh)
      const regOpt = await httpReq(srv.port, 'POST', '/api/auth/passkey/register/options', {
        body: {},
        cookies: { sid },
      });
      assert.equal(regOpt.json.ok, true);
      const regPayload = buildRegistrationPayload({
        kind: 'ES256',
        rpId: srv.rpId,
        origin: srv.origin,
        challenge: regOpt.json.options.challenge,
        signCount: 1,
      });
      const regVer = await httpReq(srv.port, 'POST', '/api/auth/passkey/register/verify', {
        body: { challenge: regOpt.json.options.challenge, name: '台式机 Edge', response: regPayload.response },
        cookies: { sid },
      });
      assert.equal(regVer.json.ok, true);
      assert.equal(regVer.json.item.name, '台式机 Edge');

      // Login options now report passkey=true
      const optAfter = await httpReq(srv.port, 'GET', '/api/login/options');
      assert.equal(optAfter.json.passkey, true);

      // 2. Logout and login purely with Passkey
      await httpReq(srv.port, 'POST', '/api/logout', { cookies: { sid } });
      const pkOpt = await httpReq(srv.port, 'POST', '/api/login/passkey/options', { body: {} });
      assert.equal(pkOpt.status, 200);
      const assertion1 = buildAssertionPayload({
        key: regPayload.key,
        rpId: srv.rpId,
        origin: srv.origin,
        challenge: pkOpt.json.options.challenge,
        signCount: 2,
      });
      const pkLogin = await httpReq(srv.port, 'POST', '/api/login/passkey/verify', {
        body: { challenge: pkOpt.json.options.challenge, id: regPayload.credId, response: assertion1 },
      });
      assert.equal(pkLogin.status, 200);
      const pkSid = pkLogin.setCookies.sid;
      assert.ok(pkSid);

      // Replay of the exact same challenge must fail
      const replay = await httpReq(srv.port, 'POST', '/api/login/passkey/verify', {
        body: { challenge: pkOpt.json.options.challenge, id: regPayload.credId, response: assertion1 },
      });
      assert.equal(replay.status, 401);

      // 3. Wait past AME_FRESH_MS -> sensitive action demands step-up -> Passkey step-up unlocks it
      await new Promise((r) => setTimeout(r, 320));
      const blocked = await httpReq(srv.port, 'POST', '/api/agents/add', {
        body: { name: 'pc-stepup' },
        cookies: { sid: pkSid },
      });
      assert.equal(blocked.json.need, 'totp');

      const suOpt = await httpReq(srv.port, 'POST', '/api/stepup/passkey/options', {
        body: {},
        cookies: { sid: pkSid },
      });
      assert.equal(suOpt.status, 200);
      const assertion2 = buildAssertionPayload({
        key: regPayload.key,
        rpId: srv.rpId,
        origin: srv.origin,
        challenge: suOpt.json.options.challenge,
        signCount: 3,
      });
      const suVer = await httpReq(srv.port, 'POST', '/api/stepup/passkey/verify', {
        body: { challenge: suOpt.json.options.challenge, id: regPayload.credId, response: assertion2 },
        cookies: { sid: pkSid },
      });
      assert.equal(suVer.status, 200);
      assert.equal(suVer.json.ok, true);

      // Now fresh -> rename & remove passkey succeed
      const ren = await httpReq(srv.port, 'POST', '/api/auth/passkey/rename', {
        body: { id: regPayload.credId, name: '主力机 Windows Hello' },
        cookies: { sid: pkSid },
      });
      assert.equal(ren.json.ok, true);
      assert.equal(ren.json.item.name, '主力机 Windows Hello');

      const rem = await httpReq(srv.port, 'POST', '/api/auth/passkey/remove', {
        body: { id: regPayload.credId },
        cookies: { sid: pkSid },
      });
      assert.equal(rem.json.ok, true);

      const optEnd = await httpReq(srv.port, 'GET', '/api/login/options');
      assert.equal(optEnd.json.passkey, false);

      // Sync active UI theme to server and verify /api/login/options mirrors it
      const setTheme = await httpReq(srv.port, 'POST', '/api/auth/ui-theme', {
        body: { theme: 'gothic', shade: 'velvet' },
        cookies: { sid: pkSid },
      });
      assert.equal(setTheme.status, 200);
      assert.equal(setTheme.json.theme, 'gothic');
      assert.equal(setTheme.json.shade, 'velvet');
      const optTheme = await httpReq(srv.port, 'GET', '/api/login/options');
      assert.equal(optTheme.json.theme, 'gothic');
      assert.equal(optTheme.json.shade, 'velvet');
    } finally {
      await srv.stop();
    }
  });
});

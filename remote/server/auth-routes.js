// HTTP route handlers for Passkey (WebAuthn) login/step-up/management and Trusted Browser tokens.
// Split out of server.js to keep authentication endpoints self-contained and easy to test.
'use strict';
const webauthn = require('./webauthn');

function createAuthRoutes({
  cfg,
  auth,
  authDevices,
  sidCookieName,
  trustCookieName,
  cookies,
  setCookie,
  onTrustIssued = () => {},
  audit,
}) {
  const uaOf = (req) => String(req.headers['user-agent'] || '').slice(0, 200);
  const currentTrust = (req) => authDevices.matchTrustedDevice(cookies(req)[trustCookieName]);
  const issueTrustCookie = (res, ip, req, name) => {
    const issued = authDevices.issueTrustedDevice({ ip, ua: uaOf(req), name });
    setCookie(res, trustCookieName, issued.token, issued.maxAge);
    const sid = cookies(req)[sidCookieName];
    if (sid) onTrustIssued(sid, issued.token);
    return issued;
  };
  const clearTrustCookie = (res) => setCookie(res, trustCookieName, '', 0);

  // Public routes (called BEFORE session check; POSTs have already passed sameOrigin)
  async function handlePublic(req, res, p, ip, json, readBody) {
    if (req.method === 'GET' && p === '/api/login/options') {
      const trusted = !!currentTrust(req);
      const ui = authDevices.getUiTheme();
      return json(res, 200, {
        ok: true,
        trusted,
        passkey: authDevices.hasPasskeys(),
        trustDays: authDevices.trustDays,
        theme: ui.theme,
        shade: ui.shade,
      }), true;
    }

    if (req.method === 'POST' && p === '/api/login/passkey/options') {
      const wait = auth.lockedFor(ip);
      if (wait > 0) return json(res, 429, { error: 'locked', retryMs: wait }), true;
      if (!authDevices.hasPasskeys()) return json(res, 404, { error: 'no-passkey' }), true;
      const { rpId, origin } = webauthn.resolveRp(cfg.origin, req);
      const challenge = authDevices.createChallenge('login', rpId, origin);
      return json(res, 200, {
        ok: true,
        options: {
          challenge,
          rpId,
          timeout: 60000,
          userVerification: 'required',
          allowCredentials: authDevices.allowCredentials(),
        },
      }), true;
    }

    if (req.method === 'POST' && p === '/api/login/passkey/verify') {
      const wait = auth.lockedFor(ip);
      if (wait > 0) return json(res, 429, { error: 'locked', retryMs: wait }), true;
      let d = {}; try { d = JSON.parse(await readBody(req, 16384)); } catch {}
      const ch = authDevices.consumeChallenge(d.challenge, 'login');
      const cred = ch && typeof d.id === 'string' ? authDevices.getPasskey(d.id) : null;
      try {
        if (!ch || !cred) throw new Error('invalid challenge or credential');
        const resAuth = webauthn.verifyAssertion({
          response: d.response,
          credential: cred,
          expectedChallenge: d.challenge,
          expectedOrigin: ch.origin,
          expectedRpId: ch.rpId,
          requireUv: true,
        });
        authDevices.touchPasskey(cred.id, resAuth.signCount, ip, resAuth.backedUp);
        auth.clearFails(ip);
        const sid = auth.newSession(ip, uaOf(req));
        setCookie(res, sidCookieName, sid, 24 * 3600);
        const existingTrust = currentTrust(req);
        if (existingTrust) authDevices.touchTrustedDevice(existingTrust.id, ip, Date.now(), true);
        audit('login-ok', ip, `(passkey:${cred.name})`);
        return json(res, 200, { ok: true }), true;
      } catch {
        auth.recordFail(ip);
        audit('login-fail', ip, '(passkey)');
        return json(res, 401, { error: 'failed' }), true;
      }
    }

    return false;
  }

  // Authenticated routes (called AFTER session check)
  async function handleAuthed(req, res, p, ip, sess, isFresh, json, readBody) {
    if (req.method === 'POST' && p === '/api/auth/ui-theme') {
      let d = {}; try { d = JSON.parse(await readBody(req, 1024)); } catch {}
      const ui = authDevices.setUiTheme(d);
      return json(res, 200, { ok: true, ...ui }), true;
    }

    if (req.method === 'GET' && p === '/api/auth/status') {
      const rawTrust = cookies(req)[trustCookieName] || '';
      const cur = authDevices.matchTrustedDevice(rawTrust);
      const { rpId } = webauthn.resolveRp(cfg.origin, req);
      return json(res, 200, {
        ok: true,
        rpId,
        trustDays: authDevices.trustDays,
        currentTrusted: !!cur,
        currentTrustId: cur ? cur.id : null,
        hasPasskeys: authDevices.hasPasskeys(),
        fresh: isFresh(),
        passkeys: authDevices.listPasskeys(),
        trustedDevices: authDevices.listTrustedDevices(rawTrust),
        suggestedName: authDevices.deviceLabelFromUa(uaOf(req)),
      }), true;
    }

    // Step-up with Passkey
    if (req.method === 'POST' && p === '/api/stepup/passkey/options') {
      const wait = auth.lockedFor(ip);
      if (wait > 0) return json(res, 429, { error: 'locked', retryMs: wait }), true;
      if (!authDevices.hasPasskeys()) return json(res, 404, { ok: false, error: 'no-passkey' }), true;
      const { rpId, origin } = webauthn.resolveRp(cfg.origin, req);
      const challenge = authDevices.createChallenge('stepup', rpId, origin);
      return json(res, 200, {
        ok: true,
        options: {
          challenge,
          rpId,
          timeout: 60000,
          userVerification: 'required',
          allowCredentials: authDevices.allowCredentials(),
        },
      }), true;
    }

    if (req.method === 'POST' && p === '/api/stepup/passkey/verify') {
      const wait = auth.lockedFor(ip);
      if (wait > 0) return json(res, 429, { error: 'locked', retryMs: wait }), true;
      let d = {}; try { d = JSON.parse(await readBody(req, 16384)); } catch {}
      const ch = authDevices.consumeChallenge(d.challenge, 'stepup');
      const cred = ch && typeof d.id === 'string' ? authDevices.getPasskey(d.id) : null;
      try {
        if (!ch || !cred) throw new Error('invalid challenge or credential');
        const resAuth = webauthn.verifyAssertion({
          response: d.response,
          credential: cred,
          expectedChallenge: d.challenge,
          expectedOrigin: ch.origin,
          expectedRpId: ch.rpId,
          requireUv: true,
        });
        authDevices.touchPasskey(cred.id, resAuth.signCount, ip, resAuth.backedUp);
        auth.clearFails(ip);
        auth.markFresh(sess);
        audit('stepup-ok', ip, `(passkey:${cred.name})`);
        return json(res, 200, { ok: true }), true;
      } catch {
        auth.recordFail(ip);
        audit('stepup-fail', ip, '(passkey)');
        return json(res, 401, { error: 'failed' }), true;
      }
    }

    // Passkey registration & management
    if (req.method === 'POST' && p === '/api/auth/passkey/register/options') {
      if (!isFresh()) return json(res, 200, { ok: false, need: 'totp', msg: '注册通行密钥前请先验证身份' }), true;
      const { rpId, origin } = webauthn.resolveRp(cfg.origin, req);
      const challenge = authDevices.createChallenge('register', rpId, origin);
      return json(res, 200, {
        ok: true,
        options: {
          challenge,
          rp: { id: rpId, name: 'Windose' },
          user: {
            id: authDevices.getUserHandle(),
            name: String(cfg.user || 'admin'),
            displayName: String(cfg.user || 'admin'),
          },
          pubKeyCredParams: [
            { type: 'public-key', alg: -7 },
            { type: 'public-key', alg: -257 },
            { type: 'public-key', alg: -8 },
          ],
          authenticatorSelection: {
            residentKey: 'preferred',
            userVerification: 'required',
          },
          excludeCredentials: authDevices.allowCredentials(),
          attestation: 'none',
          timeout: 60000,
        },
      }), true;
    }

    if (req.method === 'POST' && p === '/api/auth/passkey/register/verify') {
      if (!isFresh()) return json(res, 200, { ok: false, need: 'totp', msg: '注册通行密钥前请先验证身份' }), true;
      let d = {}; try { d = JSON.parse(await readBody(req, 32768)); } catch {}
      const ch = authDevices.consumeChallenge(d.challenge, 'register');
      if (!ch) return json(res, 200, { ok: false, msg: '注册已超时，请重试' }), true;
      try {
        const verified = webauthn.verifyRegistration({
          response: d.response,
          expectedChallenge: d.challenge,
          expectedOrigin: ch.origin,
          expectedRpId: ch.rpId,
          requireUv: true,
        });
        const item = authDevices.addPasskey(verified, { name: d.name, ip, ua: uaOf(req) });
        audit('passkey-add', ip, item.name);
        return json(res, 200, { ok: true, item }), true;
      } catch (e) {
        return json(res, 200, { ok: false, msg: `注册失败：${String(e && e.message || '校验未通过').slice(0, 120)}` }), true;
      }
    }

    if (req.method === 'POST' && p === '/api/auth/passkey/rename') {
      if (!isFresh()) return json(res, 200, { ok: false, need: 'totp', msg: '修改通行密钥前请先验证身份' }), true;
      let d = {}; try { d = JSON.parse(await readBody(req)); } catch {}
      const item = authDevices.renamePasskey(String(d.id || ''), d.name);
      if (!item) return json(res, 200, { ok: false, msg: '找不到这把通行密钥' }), true;
      audit('passkey-rename', ip, item.name);
      return json(res, 200, { ok: true, item }), true;
    }

    if (req.method === 'POST' && p === '/api/auth/passkey/remove') {
      if (!isFresh()) return json(res, 200, { ok: false, need: 'totp', msg: '删除通行密钥前请先验证身份' }), true;
      let d = {}; try { d = JSON.parse(await readBody(req)); } catch {}
      const ok = authDevices.removePasskey(String(d.id || ''));
      if (!ok) return json(res, 200, { ok: false, msg: '找不到这把通行密钥' }), true;
      audit('passkey-remove', ip, String(d.id || '').slice(0, 24));
      return json(res, 200, { ok: true }), true;
    }

    // Trusted browser management
    if (req.method === 'POST' && p === '/api/auth/trust/current') {
      if (!isFresh()) return json(res, 200, { ok: false, need: 'totp', msg: '信任当前浏览器前请先验证身份' }), true;
      let d = {}; try { d = JSON.parse(await readBody(req)); } catch {}
      const prev = currentTrust(req);
      if (prev) authDevices.revokeTrustedDevice(prev.id);
      const issued = issueTrustCookie(res, ip, req, d.name);
      audit('trust-add', ip, issued.item.name);
      return json(res, 200, { ok: true, item: issued.item }), true;
    }

    if (req.method === 'POST' && p === '/api/auth/trust/revoke') {
      let d = {}; try { d = JSON.parse(await readBody(req)); } catch {}
      const cur = currentTrust(req);
      const targetId = String(d.id || (cur ? cur.id : ''));
      const revokingSelf = !!(cur && cur.id === targetId);
      if (!revokingSelf && !isFresh()) {
        return json(res, 200, { ok: false, need: 'totp', msg: '撤销其他设备信任前请先验证身份' }), true;
      }
      const ok = targetId ? authDevices.revokeTrustedDevice(targetId) : false;
      if (revokingSelf) clearTrustCookie(res);
      if (ok) audit('trust-revoke', ip, targetId);
      return json(res, 200, { ok }), true;
    }

    if (req.method === 'POST' && p === '/api/auth/trust/revoke-all') {
      if (!isFresh()) return json(res, 200, { ok: false, need: 'totp', msg: '撤销全部设备前请先验证身份' }), true;
      const count = authDevices.revokeAllTrustedDevices();
      clearTrustCookie(res);
      audit('trust-revoke-all', ip, String(count));
      return json(res, 200, { ok: true, count }), true;
    }

    return false;
  }

  return {
    currentTrust,
    issueTrustCookie,
    clearTrustCookie,
    handlePublic,
    handleAuthed,
  };
}

module.exports = { createAuthRoutes };

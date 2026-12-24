// Shared browser WebAuthn (Passkey) helpers for authenticated Windose pages (step-up & Control Panel).
'use strict';

export function supported() {
  return typeof window !== 'undefined' && typeof window.PublicKeyCredential === 'function' && !!window.isSecureContext;
}

export function b64uToBytes(str) {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToB64u(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function prepareCreationOptions(opts) {
  return {
    ...opts,
    challenge: b64uToBytes(opts.challenge),
    user: { ...opts.user, id: b64uToBytes(opts.user.id) },
    excludeCredentials: (opts.excludeCredentials || []).map((c) => ({ ...c, id: b64uToBytes(c.id) })),
  };
}

export function serializeCreationCredential(cred) {
  const transports = cred.response && typeof cred.response.getTransports === 'function'
    ? cred.response.getTransports()
    : [];
  return {
    id: bytesToB64u(cred.rawId),
    response: {
      clientDataJSON: bytesToB64u(cred.response.clientDataJSON),
      attestationObject: bytesToB64u(cred.response.attestationObject),
      transports,
    },
  };
}

export function prepareRequestOptions(opts) {
  return {
    ...opts,
    challenge: b64uToBytes(opts.challenge),
    allowCredentials: (opts.allowCredentials || []).map((c) => ({ ...c, id: b64uToBytes(c.id) })),
  };
}

export function serializeAssertionCredential(cred) {
  return {
    id: bytesToB64u(cred.rawId),
    response: {
      clientDataJSON: bytesToB64u(cred.response.clientDataJSON),
      authenticatorData: bytesToB64u(cred.response.authenticatorData),
      signature: bytesToB64u(cred.response.signature),
    },
  };
}

export function friendlyError(err) {
  const name = err && err.name;
  if (name === 'NotAllowedError' || name === 'AbortError') return '已取消验证或超时。';
  if (name === 'InvalidStateError') return '这台设备的通行密钥已经注册过了。';
  if (name === 'SecurityError') return '需要在正确的 HTTPS 域名下使用通行密钥。';
  if (name === 'NotSupportedError') return '当前浏览器或设备不支持此类通行密钥。';
  return `验证失败：${String((err && err.message) || err || '未知错误').slice(0, 100)}`;
}

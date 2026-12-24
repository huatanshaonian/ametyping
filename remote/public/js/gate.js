// Step-up: re-verify via Passkey (Windows Hello / FaceID) or TOTP before acting on a machine (valid 1 hour on server).
import { $ } from './util.js';
import * as webauthn from './webauthn-client.js';

const gate = $('#gate'), form = $('form', gate), input = $('input[inputmode=numeric]', gate), msg = $('.gm', gate), okBtn = $('button[type=submit]', gate);
const pkWrap = $('.gpk', gate), pkBtn = $('[data-act=passkey]', gate);
const trustBox = $('[data-act=trust]', gate), daysEl = $('[data-act=days]', gate);
let waiting = null;

async function refreshGateOptions() {
  if (pkWrap) pkWrap.hidden = true;
  try {
    const r = await fetch('/api/auth/status');
    if (!r.ok) return;
    const d = await r.json();
    if (daysEl && d.trustDays) daysEl.textContent = String(d.trustDays);
    if (pkWrap && d.hasPasskeys && webauthn.supported()) pkWrap.hidden = false;
  } catch {}
}

// resolves true once verified, false when cancelled
export function askCode() {
  if (waiting) return waiting.p;
  let resolve; const p = new Promise((r) => { resolve = r; });
  waiting = { p, resolve };
  msg.textContent = ''; input.value = '';
  if (trustBox) trustBox.checked = false;
  gate.hidden = false;
  refreshGateOptions();
  input.focus();
  return p;
}
function close(ok) { gate.hidden = true; const w = waiting; waiting = null; if (w) w.resolve(ok); }

if (pkBtn) {
  pkBtn.addEventListener('click', async () => {
    pkBtn.disabled = true; okBtn.disabled = true; msg.textContent = '请在系统弹窗中完成验证…';
    try {
      const r1 = await fetch('/api/stepup/passkey/options', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (r1.status === 401) { location.href = '/login'; return; }
      const d1 = await r1.json().catch(() => ({}));
      if (r1.status === 429) { msg.textContent = `尝试次数过多，请 ${Math.ceil((d1.retryMs || 0) / 60000)} 分钟后再试`; return; }
      if (!r1.ok || !d1.ok || !d1.options) { msg.textContent = '无法发起通行密钥验证'; return; }
      const publicKey = webauthn.prepareRequestOptions(d1.options);
      const cred = await navigator.credentials.get({ publicKey });
      if (!cred) { msg.textContent = '已取消验证'; return; }
      const payload = webauthn.serializeAssertionCredential(cred);
      const r2 = await fetch('/api/stepup/passkey/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challenge: d1.options.challenge, ...payload }),
      });
      if (r2.status === 401) {
        const d2 = await r2.json().catch(() => ({}));
        if (d2.error === 'unauthorized') { location.href = '/login'; return; }
        msg.textContent = '通行密钥验证失败'; return;
      }
      if (r2.status === 429) {
        const d2 = await r2.json().catch(() => ({}));
        msg.textContent = `尝试次数过多，请 ${Math.ceil((d2.retryMs || 0) / 60000)} 分钟后再试`; return;
      }
      if (r2.status === 200) return close(true);
      msg.textContent = '通行密钥验证失败';
    } catch (e) {
      msg.textContent = webauthn.friendlyError(e);
    } finally {
      pkBtn.disabled = false; okBtn.disabled = false;
    }
  });
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  okBtn.disabled = true; if (pkBtn) pkBtn.disabled = true; msg.textContent = '';
  let status = 0, d = {};
  try {
    const body = { code: input.value.replace(/\s/g, '') };
    if (trustBox && trustBox.checked) body.trustDevice = true;
    const r = await fetch('/api/stepup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    status = r.status; try { d = await r.json(); } catch {}
  } catch {}
  okBtn.disabled = false; if (pkBtn) pkBtn.disabled = false;
  if (status === 200) return close(true);
  if (status === 401 && d.error === 'unauthorized') { location.href = '/login'; return; }
  msg.textContent = status === 429 ? `尝试次数过多，请 ${Math.ceil((d.retryMs || 0) / 60000)} 分钟后再试` : '验证码不对';
  input.value = ''; input.focus();
});
$('[data-act=cancel]', gate).addEventListener('click', () => close(false));
gate.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(false); });

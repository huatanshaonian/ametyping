'use strict';
// Login supports:
//   1. Username + password + TOTP (+ optional "trust this browser")
//   2. Username + password alone when this browser already holds a valid trusted-browser cookie
//   3. Passkey (Windows Hello / TouchID / FaceID) when registered on the server
// Appearance follows Windose's actual system theme & shade (this browser's localStorage first,
// falling back to the server's last synced Windose theme for brand-new browsers/devices).
const $ = (id) => document.getElementById(id);
const msg = $('msg'), st = $('st'), promptEl = $('prompt');
const codeRow = $('codeRow'), codeInput = $('code'), trustRow = $('trustRow'), trustInput = $('trust');
const pkBox = $('pkBox'), pkBtn = $('pkBtn');

let isTrusted = false;
let hasLocalTheme = false;

const VALID_SHADES = {
  windose: /^(night|plum)$/,
  win98: /^(desert|green)$/,
  gothic: /^(berry|rose|velvet)$/,
};

function applyTheme(theme, shade, nl) {
  const root = document.documentElement;
  const t = theme === 'gothic' || theme === 'win98' ? theme : 'windose';
  if (t === 'windose') delete root.dataset.theme;
  else root.dataset.theme = t;
  if (shade && VALID_SHADES[t].test(shade)) root.dataset.shade = shade;
  else delete root.dataset.shade;
  if (nl > 0 && nl <= 1) {
    root.dataset.nl = '1';
    root.style.setProperty('--nl', String(+nl));
  } else {
    delete root.dataset.nl;
    root.style.removeProperty('--nl');
  }
}

(function initLocalTheme() {
  try {
    const raw = localStorage.getItem('ame.theme');
    if (raw != null) {
      hasLocalTheme = true;
      const t = JSON.parse(raw);
      const a = JSON.parse(localStorage.getItem('ame.shade.applied') || 'null');
      applyTheme(t, a && typeof a.shade === 'string' ? a.shade : '', a && a.nl ? +a.nl : 0);
    }
  } catch {}
})();

function b64uToBytes(str) {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToB64u(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function initMode() {
  try {
    const r = await fetch('/api/login/options');
    if (!r.ok) return;
    const d = await r.json();
    if (!hasLocalTheme && d.theme) {
      applyTheme(d.theme, d.shade || '', 0);
    }
    if (d.trusted) {
      isTrusted = true;
      codeRow.hidden = true;
      codeInput.required = false;
      trustRow.hidden = true;
      promptEl.textContent = '此浏览器已受信任，输入用户名和密码即可登录。';
    }
    if (d.passkey && typeof window.PublicKeyCredential === 'function' && window.isSecureContext) {
      pkBox.hidden = false;
    }
  } catch {}
}

function finishLogin() {
  st.textContent = '完成';
  try { sessionStorage.setItem('ame.fresh', '1'); } catch {}          // the desktop plays its start-up sound once
  location.href = '/';
}

$('f').addEventListener('submit', async (e) => {
  e.preventDefault();
  const code = isTrusted ? '' : codeInput.value.replace(/\s/g, '');
  $('ok').disabled = true; pkBtn.disabled = true; msg.textContent = ''; st.textContent = '正在验证…';
  let status = 0, d = {};
  try {
    const body = { user: $('user').value, password: $('password').value };
    if (!isTrusted) {
      body.code = code;
      if (trustInput.checked) body.trustDevice = true;
    }
    const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body) });
    status = r.status; try { d = await r.json(); } catch {}
  } catch {}
  $('ok').disabled = false; pkBtn.disabled = false;
  if (status === 200 && d.ok) return finishLogin();
  st.textContent = '就绪';
  if (status === 429) msg.textContent = `尝试次数过多，请 ${Math.ceil((d.retryMs || 0) / 60000)} 分钟后再试。`;
  else if (!status) msg.textContent = '无法连接，请稍后再试。';
  else msg.textContent = '登录失败。';
  if (!isTrusted) { codeInput.value = ''; codeInput.focus(); }
  else $('password').focus();
});

pkBtn.addEventListener('click', async () => {
  $('ok').disabled = true; pkBtn.disabled = true; msg.textContent = ''; st.textContent = '等待通行密钥验证…';
  try {
    const r1 = await fetch('/api/login/passkey/options', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const d1 = await r1.json().catch(() => ({}));
    if (r1.status === 429) {
      msg.textContent = `尝试次数过多，请 ${Math.ceil((d1.retryMs || 0) / 60000)} 分钟后再试。`;
      return;
    }
    if (!r1.ok || !d1.ok || !d1.options) {
      msg.textContent = '无法发起通行密钥验证。';
      return;
    }
    const opts = d1.options;
    const publicKey = {
      ...opts,
      challenge: b64uToBytes(opts.challenge),
      allowCredentials: (opts.allowCredentials || []).map((c) => ({ ...c, id: b64uToBytes(c.id) })),
    };
    const cred = await navigator.credentials.get({ publicKey });
    if (!cred) { msg.textContent = '已取消验证。'; return; }
    st.textContent = '正在核验…';
    const r2 = await fetch('/api/login/passkey/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challenge: opts.challenge,
        id: bytesToB64u(cred.rawId),
        response: {
          clientDataJSON: bytesToB64u(cred.response.clientDataJSON),
          authenticatorData: bytesToB64u(cred.response.authenticatorData),
          signature: bytesToB64u(cred.response.signature),
        },
      }),
    });
    const d2 = await r2.json().catch(() => ({}));
    if (r2.status === 200 && d2.ok) return finishLogin();
    if (r2.status === 429) msg.textContent = `尝试次数过多，请 ${Math.ceil((d2.retryMs || 0) / 60000)} 分钟后再试。`;
    else msg.textContent = '通行密钥验证失败。';
  } catch (err) {
    if (err && (err.name === 'NotAllowedError' || err.name === 'AbortError')) msg.textContent = '已取消验证。';
    else msg.textContent = '通行密钥不可用，请改用密码和验证码登录。';
  } finally {
    $('ok').disabled = false; pkBtn.disabled = false; st.textContent = '就绪';
  }
});

$('f').addEventListener('reset', () => { msg.textContent = ''; st.textContent = '就绪'; setTimeout(() => $('user').focus()); });
initMode();
$('user').focus();

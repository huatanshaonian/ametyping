// 控制面板 → 安全与登录：通行密钥（Windows Hello / 面容）与受信任浏览器（30 天免验证码）管理。
import { h } from '../util.js';
import * as net from '../net.js';
import * as webauthn from '../webauthn-client.js';

const fmtTime = (t) => {
  if (!t) return '未使用';
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
const fmtDate = (t) => {
  if (!t) return '';
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export function panel() {
  const pkNote = h('p', { class: 'nt-note' });
  const pkName = h('input', { class: 'field', type: 'text', maxLength: 60, placeholder: '设备名称（如：台式机 Edge / iPhone）' });
  const pkAddBtn = h('button', { class: 'btn go', type: 'button', text: '＋ 注册本机通行密钥' });
  const pkHint = h('p', { class: 'nt-st' });
  const pkList = h('div', { class: 'nt-devs' });

  const trStatus = h('p', { class: 'nt-st' });
  const trNote = h('p', { class: 'nt-note' });
  const trOnBtn = h('button', { class: 'btn go', type: 'button', text: '信任当前浏览器' });
  const trOffBtn = h('button', { class: 'btn', type: 'button', text: '撤销当前浏览器信任', hidden: true });
  const trAllBtn = h('button', { class: 'btn', type: 'button', text: '撤销全部', hidden: true });
  const trList = h('div', { class: 'nt-devs' });

  const root = h('div', { class: 'nt sec-panel' },
    h('h3', { text: '通行密钥（Windows Hello / 手机面容）' }),
    pkHint,
    h('div', { class: 'nt-btns sec-add-row' }, pkName, pkAddBtn),
    pkNote,
    pkList,
    h('h3', { text: '受信任浏览器（免验证码）' }),
    trStatus,
    h('div', { class: 'nt-btns' }, trOnBtn, trOffBtn, trAllBtn),
    trNote,
    trList,
    h('p', { class: 'nt-foot', text: '通行密钥的私钥保存在系统安全芯片（Windows Hello / 手机面容指纹）中，登录与 1 小时操作复验都可一键通过；受信任浏览器在有效期内只需账号密码即可登录，且操作复验免弹窗。原有用户名、密码和 6 位验证码始终保留作为兜底。' }));

  const sayPk = (msg, bad) => { pkNote.textContent = msg || ''; pkNote.classList.toggle('bad', !!bad); };
  const sayTr = (msg, bad) => { trNote.textContent = msg || ''; trNote.classList.toggle('bad', !!bad); };

  let data = null;

  async function load() {
    data = await net.getJson('/api/auth/status');
    if (!data || !data.ok) { sayPk('加载安全状态失败', true); return; }
    if (!pkName.value && data.suggestedName) pkName.value = data.suggestedName;

    const canPk = webauthn.supported();
    pkAddBtn.disabled = !canPk;
    pkHint.textContent = canPk
      ? `域名 ${data.rpId} 已就绪，可绑定 Windows Hello（PIN/指纹/人脸）或手机面容。`
      : (window.isSecureContext ? '当前浏览器不支持通行密钥（WebAuthn）。' : '需要通过 HTTPS 打开 Windose 才能注册通行密钥。');

    const pks = data.passkeys || [];
    pkList.replaceChildren(...(pks.length ? pks.map((p) => h('div', { class: 'nt-dev' },
      h('span', { class: 'nt-dn', text: p.name + (p.backedUp ? ' · 已同步' : '') }),
      h('small', { text: `${fmtDate(p.createdAt)} 注册 · 最近使用：${fmtTime(p.lastUsedAt)}${p.lastIp ? ` (${p.lastIp})` : ''}` }),
      h('button', { class: 'btn', type: 'button', text: '重命名', onclick: async () => {
        const next = prompt('修改通行密钥名称：', p.name);
        if (next == null || !next.trim() || next.trim() === p.name) return;
        const r = await net.post('/api/auth/passkey/rename', { id: p.id, name: next.trim() });
        sayPk(r.ok ? '已改名' : (r.msg || '改名失败'), !r.ok);
        if (r.ok) load();
      } }),
      h('button', { class: 'btn', type: 'button', text: '删除', onclick: async () => {
        if (!confirm(`确定删除通行密钥「${p.name}」？删除后该设备不能再用它登录。`)) return;
        const r = await net.post('/api/auth/passkey/remove', { id: p.id });
        sayPk(r.ok ? '已删除通行密钥' : (r.msg || '删除失败'), !r.ok);
        if (r.ok) load();
      } })))
      : [h('p', { class: 'nt-empty', text: '还没有注册通行密钥。' })]));

    const days = data.trustDays || 30;
    const devs = data.trustedDevices || [];
    const curDev = devs.find((d) => d.current);
    trOnBtn.textContent = `信任当前浏览器（${days} 天免验证码）`;
    trStatus.textContent = curDev
      ? `当前浏览器已受信任（${curDev.name}），到期日：${fmtDate(curDev.expiresAt)}。`
      : `当前浏览器未信任：下次登录及 1 小时操作复验需要验证码或通行密钥。`;
    trOnBtn.hidden = !!curDev;
    trOffBtn.hidden = !curDev;
    trAllBtn.hidden = devs.length < 2;

    trList.replaceChildren(...(devs.length ? devs.map((d) => h('div', { class: 'nt-dev' },
      h('span', { class: 'nt-dn', text: d.name + (d.current ? '（当前浏览器）' : '') }),
      h('small', { text: `${fmtDate(d.createdAt)} 信任 · ${fmtDate(d.expiresAt)} 到期 · 最近使用：${fmtTime(d.lastUsedAt)}${d.lastIp ? ` (${d.lastIp})` : ''}` }),
      h('button', { class: 'btn', type: 'button', text: '撤销', onclick: async () => {
        const r = await net.post('/api/auth/trust/revoke', { id: d.id });
        sayTr(r.ok ? (d.current ? '已撤销当前浏览器信任' : `已撤销「${d.name}」`) : (r.msg || '撤销失败'), !r.ok);
        if (r.ok) load();
      } })))
      : [h('p', { class: 'nt-empty', text: '当前没有受信任的浏览器。' })]));
  }

  pkAddBtn.addEventListener('click', async () => {
    if (!webauthn.supported()) return;
    pkAddBtn.disabled = true; sayPk('请在系统弹窗中完成指纹、人脸或 PIN 验证…');
    try {
      const optRes = await net.post('/api/auth/passkey/register/options', {});
      if (!optRes.ok) { sayPk(optRes.msg || '无法开始注册', true); return; }
      const publicKey = webauthn.prepareCreationOptions(optRes.options);
      const cred = await navigator.credentials.create({ publicKey });
      if (!cred) { sayPk('未获取到通行密钥', true); return; }
      const payload = webauthn.serializeCreationCredential(cred);
      const verRes = await net.post('/api/auth/passkey/register/verify', {
        challenge: optRes.options.challenge,
        name: pkName.value.trim(),
        response: payload.response,
      });
      if (!verRes.ok) { sayPk(verRes.msg || '注册失败', true); return; }
      sayPk(`已注册通行密钥：${verRes.item.name}`);
      await load();
    } catch (e) {
      sayPk(webauthn.friendlyError(e), true);
    } finally {
      pkAddBtn.disabled = !webauthn.supported();
    }
  });

  trOnBtn.addEventListener('click', async () => {
    trOnBtn.disabled = true; sayTr('');
    const r = await net.post('/api/auth/trust/current', { name: data && data.suggestedName || '' });
    trOnBtn.disabled = false;
    sayTr(r.ok ? `已信任当前浏览器（${(data && data.trustDays) || 30} 天内免验证码）` : (r.msg || '设置失败'), !r.ok);
    if (r.ok) load();
  });

  trOffBtn.addEventListener('click', async () => {
    trOffBtn.disabled = true; sayTr('');
    const r = await net.post('/api/auth/trust/revoke', {});
    trOffBtn.disabled = false;
    sayTr(r.ok ? '已撤销当前浏览器信任' : (r.msg || '撤销失败'), !r.ok);
    if (r.ok) load();
  });

  trAllBtn.addEventListener('click', async () => {
    if (!confirm('确定撤销全部受信任浏览器？撤销后所有设备下次都需要重新验证。')) return;
    trAllBtn.disabled = true; sayTr('');
    const r = await net.post('/api/auth/trust/revoke-all', {});
    trAllBtn.disabled = false;
    sayTr(r.ok ? `已撤销全部 ${r.count || 0} 个受信任浏览器` : (r.msg || '撤销失败'), !r.ok);
    if (r.ok) load();
  });

  load();
  return { root, destroy() {} };
}

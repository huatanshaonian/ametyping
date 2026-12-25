// Mail triage formatting helpers + sound/redirect bridge into the unified 通知中心 (js/notices.js).
// Mail triage alerts live inside the single tray 通知中心 with rich cards and must be dismissed individually.
import * as net from '../net.js';
import * as sound from '../sound.js';

const KIND = { action: ['要办', 'k-action'], notice: ['通知', 'k-notice'], reading: ['推荐', 'k-reading'] };
const pad = (n) => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

// 「10 月 15 日（还有 3 天）」
export function due(date) {
  if (!date) return '';
  const days = Math.round((new Date(date + 'T12:00:00') - new Date(today() + 'T12:00:00')) / 86400e3);
  const [, m, d] = date.split('-');
  return `${+m} 月 ${+d} 日（${days < 0 ? `已过 ${-days} 天` : days === 0 ? '就是今天' : days === 1 ? '明天' : `还有 ${days} 天`}）`;
}
export const kindOf = (k) => KIND[k] || null;

net.on('mail-alert', () => { sound.play('mail'); sound.buzz(); });

// Open the unified 通知中心 filtered to mail alerts (#mail-alerts, 邮件 toolbar 提醒 button, pet bubbles).
export function show() {
  dispatchEvent(new CustomEvent('ame-notices-open', { detail: { filter: 'mail' } }));
}

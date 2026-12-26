// 文献: the literature window (server/literature). Tabs:
//   今日    the day's picks (new papers to 收下 / 跳过, reviews of the user's own papers as recall questions)
//   候选    every good paper found that no day has had room for yet, to look through and take
//   文献库  the Zotero library by collection, a paper's card, annotations, and the way into 深读; the PDFs on their
//           way through the library access (图书馆通道)
//   卡片库  every card made so far, each with its first figure, to look through
//   知识库  the model's suggested changes waiting for 接受, topic pages, search over cards and topics
//   证据表  schema fields pulled from the papers (quote, page, ✓/⚠, 人审), contradictions and boundaries, paradigm matrix
//   画像    research summary, the questions being worked on, what to follow
//   产出    what reading turned into lately
// The bar shows Zotero's state and asks for write access when it is missing (granted once in Zotero's own window).
import { h, icon } from '../util.js';
import * as wm from '../wm.js';
import { get, post, onLit } from './lit-api.js';
import * as feedTab from './lit-feed.js';
import * as poolTab from './lit-pool.js';
import * as gapsTab from './lit-gaps.js';
import * as libTab from './lit-library.js';
import * as cardsTab from './lit-cards.js';
import * as streamTab from './lit-stream.js';
import * as kbTab from './lit-kb.js';
import * as evTab from './lit-evidence.js';
import * as profTab from './lit-profile.js';
import * as reviewTab from './lit-review.js';
import { openReader } from './lit-reader.js';
import { open as openControl } from './control.js';

const ICON = () => icon(document.querySelector('img[src*="catalog"]') ? 'catalog' : 'help_book_big', true);
let app = null;

function normOpenArg(arg) {
  if (!arg) return {};
  if (typeof arg === 'string') return { tab: arg };
  if (typeof arg === 'object') return arg;
  return {};
}

export function open(arg) {
  const opts = normOpenArg(arg);
  const targetTab = opts.tab || (opts.citekey || opts.doi || opts.q ? 'library' : null);
  if (app) {
    wm.open({ id: 'literature' });
    if (targetTab) app.show(targetTab);
    app.applyOpts(opts);
    return;
  }
  app = mount(targetTab || 'feed');
  wm.open({ id: 'literature', title: '文献', icon: ICON(), content: app.root, width: 980, height: 640, onClose: () => { app.destroy(); app = null; } });
  app.applyOpts(opts);
}

export function openCitekey(citekey, page) {
  open({ tab: 'library', citekey, page });
}

function mount(first) {
  const TABS = [['feed', '今日', feedTab], ['stream', '速览流', streamTab], ['pool', '候选', poolTab], ['library', '文献库', libTab], ['gaps', '待补全文', gapsTab], ['cards', '卡片库', cardsTab], ['kb', '知识库', kbTab], ['evidence', '证据表', evTab], ['profile', '画像', profTab], ['review', '回顾', reviewTab], ['stats', '产出', profTab]];
  const status = h('span', { class: 'lit-st' });
  const authBtn = h('button', { class: 'btn go', type: 'button', text: '授权写入 Zotero', hidden: true, title: '收下文献、写回卡片需要 Zotero 的写入授权：点了之后到 Zotero 的网页桌面里点「始终允许」' });
  const authNote = h('span', { class: 'lit-auth', hidden: true });
  const setBtn = h('button', { class: 'lit-tab', type: 'button', text: '设置', title: '控制面板 › 文献：文献来源的 key、联系邮箱、每日推送', onclick: () => openControl('literature') });
  const tabBtns = TABS.map(([id, label]) => h('button', { class: 'lit-tab', type: 'button', text: label, dataset: { tab: id }, onclick: () => show(id) }));
  const body = h('div', { class: 'lit-body' });
  const root = h('div', { class: 'lit' }, h('div', { class: 'lit-bar' }, ...tabBtns, h('span', { class: 'lit-sp' }), status, authNote, authBtn, setBtn), body);
  const mounted = new Map();
  let cur = null;
  const ctx = {
    openReader, show,
    // a card by its citation key ([[citekey]] links): the library, that paper (or reader at page)
    openCitekey: (k, page) => {
      show('library');
      const lib = mounted.get('library');
      if (lib && lib.select) lib.select({ citekey: k, page });
    },
    openItem: (key) => { show('library'); mounted.get('library').select({ key }); },
    refreshStatus,
  };

  function applyOpts(opts = {}) {
    if (opts.citekey) {
      ctx.openCitekey(opts.citekey, opts.page);
    } else if (opts.doi) {
      show('library');
      const lib = mounted.get('library');
      if (lib && lib.prefillDoi) lib.prefillDoi(opts.doi);
    } else if (opts.q) {
      show('library');
      const lib = mounted.get('library');
      if (lib && lib.search) lib.search(opts.q);
    }
  }

  function show(id) {
    if (!TABS.some((t) => t[0] === id)) id = 'feed';
    cur = id;
    for (const b of tabBtns) b.classList.toggle('on', b.dataset.tab === id);
    if (!mounted.has(id)) {
      const [, , mod] = TABS.find((t) => t[0] === id);
      const el = h('div', { class: 'lit-pane' });
      mounted.set(id, { el, ...(id === 'stats' ? mod.mountStats(el, ctx) : mod.mount(el, ctx)) });
    }
    for (const [k, v] of mounted) v.el.hidden = k !== id;
    if (!body.contains(mounted.get(id).el)) body.append(mounted.get(id).el);
    const m = mounted.get(id); if (m.refresh) m.refresh();
  }

  async function refreshStatus() {
    const s = await get('/api/lit');
    if (!s) { status.textContent = '文献模块没有开启（config.json 里加 "literature"）'; status.classList.add('bad'); return; }
    const z = s.zotero;
    const gapTab = tabBtns.find(b => b.dataset.tab === 'gaps');
    gapTab.classList.toggle('lg-alert', !!s.gaps?.alert);
    gapTab.textContent = s.gaps?.alert ? '待补全文 ⚠' : '待补全文';
    gapTab.title = s.gaps?.alert ? s.gaps.alert + ' 个附件超过 30 分钟未见 WebDAV 副本' : '查看缺失原因和补齐进度';
    status.classList.toggle('bad', !!z.error);
    status.textContent = z.error ? `Zotero：${z.error}` : `Zotero ${z.items} 篇 · ${z.annotations} 条批注${s.proposals ? ` · ${s.proposals} 条待确认的修改` : ''}`;
    // the authorization: waiting for the click in Zotero's window, or why it did not work
    authNote.hidden = !z.authorizing && !z.authError;
    authNote.classList.toggle('bad', !z.authorizing && !!z.authError);
    authNote.textContent = z.authorizing ? '等你在 Zotero 的网页桌面（zotero.huatan.org）里点「始终允许」…' : z.authError ? '授权没成：' + z.authError : '';
    authBtn.hidden = !!z.canWrite || !!z.authorizing;
    if (z.authorizing) { clearTimeout(authT); authT = setTimeout(refreshStatus, 3000); }
    for (const b of tabBtns) if (b.dataset.tab === 'kb') b.textContent = s.proposals ? `知识库（${s.proposals}）` : '知识库';
    // 图书馆通道 waits for the user (a check to answer, a sign-in, the library's extension signed out)
    const pq = s.pdfq || {}, pqN = (pq.blocks || 0) + (pq.browser ? 1 : 0);
    for (const b of tabBtns) if (b.dataset.tab === 'library') b.textContent = pqN ? `文献库（${pqN}）` : '文献库';
    for (const b of tabBtns) if (b.dataset.tab === 'review') b.textContent = s.reviews ? `回顾（${s.reviews}）` : '回顾';
  }
  let authT = null;
  authBtn.addEventListener('click', async () => {
    await post('/api/lit/zotero/authorize', {});
    setTimeout(refreshStatus, 1200);
  });

  const off = onLit((what) => {
    if (/^(zotero|library|proposals|kb|review|pdfq|gaps)$/.test(what)) refreshStatus();
    for (const v of mounted.values()) if (v.onLit) v.onLit(what);
  });
  const ro = new ResizeObserver(() => root.classList.toggle('narrow', root.clientWidth < 700));
  ro.observe(root);
  refreshStatus();
  show(first);
  return { root, show, applyOpts, destroy() { off(); ro.disconnect(); clearTimeout(authT); for (const v of mounted.values()) if (v.destroy) v.destroy(); } };
}

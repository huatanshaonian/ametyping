// 糖糖看板 as a desktop window: every computer's sessions (newest first, the current computer on top), the chosen
// session's conversation, its permission cards, navigation keys for the terminal's menus, and the reply box.
// Where the machine allows it, replies / keys / decisions are carried out by the pet (or headless service) there.
import { $, h, esc, hhmm, prefs, ctxLeft, CTX_LOW, aiMark, icon, dashboardLabel } from '../util.js';
import * as theme from '../theme.js';
import * as net from '../net.js';
import * as mesh from '../mesh.js';
import * as projects from './projects.js';
import * as ctxmenu from '../ctxmenu.js';
import { inline, follow } from './dash-paths.js';
import * as wm from '../wm.js';
import { createList } from './dash-list.js';
import { createNotes } from './dash-notes.js';
import { createAgents } from './dash-agents.js';
import { createBtw } from './dash-btw.js';
import { createSlash } from './dash-slash.js';
import { createTerm, opensMenu } from './dash-term.js';
import { createPicker, createCmdOut } from './dash-proto.js';
import * as backnav from '../backnav.js';
import { askCard, questionsOf } from './dash-ask.js';

const WORKING_STATES = new Set(['message', 'thinking', 'reading', 'error']);

// the reply box's hint, by how the session can be reached
const PLACEHOLDER = {
  'codex-api': 'Codex 后台：回复或输入 / 指令，执行中发送会追加到当前轮次',
  terminal: '回复（空框时按键直达终端）',
  resume: '已关闭：发送会在后台续上',
  busy: '后台续聊中…',
  none: '不在终端里，只能看',
  unknown: '还不知道在哪个终端',
  codex: 'Codex 会话：只能看和审批',
  opencode: '直接回复（OpenCode 走它自己的会话 API）',
  off: '没开远程控制，只能看',
};
const provOf = (id) => (String(id || '').startsWith('codex:') ? 'codex' : String(id || '').startsWith('opencode:') ? 'opencode' : String(id || '').startsWith('agy:') ? 'agy' : String(id || '').startsWith('kiro:') ? 'kiro' : 'claude');
const KEYS = [['up', '↑'], ['down', '↓'], ['left', '←'], ['right', '→'], ['enter', '回车'], ['esc', 'Esc'], ['tab', 'Tab'], ['btab', '⇧Tab']];
// Claude Code's own Ctrl combinations (buttons only): [key, label, what it does]
const COMBOS = [['ctrlb', '转后台', 'Ctrl+B：把正在跑的命令放到后台，Claude 接着往下做'],
  ['ctrlxs', '立刻发', 'Ctrl+X Ctrl+S：排队的消息和输入框里的草稿马上交给 Claude，不等这一步跑完'],
  ['ctrls', '暂存', 'Ctrl+S：把终端输入框里写了一半的话先暂存起来，输入框清空']];
// keyboard keys that go to the terminal while the reply box is empty (its menus: /model, /resume, prompts;
// Shift+Tab cycles Claude Code's permission mode)
const KEYMAP = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', Enter: 'enter', Escape: 'esc', Tab: 'tab' };
const keyOf = (e) => (e.key === 'Tab' && e.shiftKey ? 'btab' : KEYMAP[e.key]);
// Claude Code's permission mode, as its transcript records it with every message (the store keeps the latest)
const MODE = { default: '手动', auto: '自动', manual: '手动', acceptEdits: '接受编辑', plan: '计划', bypassPermissions: '跳过权限', dontAsk: '不询问' };
const ENTER_GRACE = 600;           // a card must have been on screen this long before Enter allows it
const coarse = matchMedia('(pointer: coarse)').matches;      // phones: Enter is a newline, the button sends

let app = null;                                              // the open instance
let dashWin = null;

theme.onIconPackChange(() => {
  if (dashWin) dashWin.setTitle(dashboardLabel());
});

export function open(current) {
  if (app) { app.setCurrent(current); wm.open({ id: 'dashboard' }); return; }
  app = mount(current);
  dashWin = wm.open({ id: 'dashboard', title: dashboardLabel(), icon: icon('dashboard', true), content: app.root, width: 900, height: 560,
    onClose: () => { app.destroy(); app = null; dashWin = null; } });
}
export function setCurrent(current) { if (app) app.setCurrent(current); }
// open the window on one session (from the daily report or a decision context link)
// locate?: { quote?: string, ts?: number, turnIndex?: number }
export function openSession(machine, id, locate = null) {
  open(machine);
  app.select(machine + '|' + id, locate);
}

function mount(current) {
  // ---- markup ----
  const list = h('div', { class: 'list' }, h('div', { class: 'empty', text: '还没有会话。' }));
  const hname = h('b', { text: '选择一个会话' }), hmeta = h('span', { class: 'meta' });
  const back = h('button', { class: 'btn back', type: 'button', text: '‹ 返回' });
  const rcmd = h('code', { class: 'rcmd' });
  // 「在电脑上继续」: a terminal on that machine, in the conversation's folder, `claude --resume` -- then it is live
  // here again and can be replied to (shown for a conversation that is over, on a machine that is online)
  const reopen = h('button', { class: 'btn go', type: 'button', text: '在电脑上继续', title: '在那台电脑上打开一个终端窗口（Linux：一个 tmux 会话），进到这个对话原来的文件夹并接着它', hidden: true });
  const copyResumeButton = h('button', { class: 'btn', type: 'button', text: '复制', onclick: copyResume });
  // 「在电脑上继续」用哪个 API：默认跟随这个会话的记录，也可以这次换一个（只影响这一次续聊）
  const resumeApi = h('select', { class: 'field rapi', title: '这次续聊用哪个 API 别名；默认跟随会话记录' });
  const apiWrap = h('span', { class: 'rapi-wrap' }, h('span', { text: 'API：' }), resumeApi);
  const apiCache = new Map();                    // machine -> { default, aliases }
  let apiChoice = { key: '', value: null };
  let reopening = false;
  function ensureApis(machine) {
    if (!machine || apiCache.has(machine)) return;
    apiCache.set(machine, { aliases: [], loading: true });
    fetch('/api/claude-apis?machine=' + encodeURIComponent(machine)).then((r) => r.json()).then((v) => {
      apiCache.set(machine, v && Array.isArray(v.aliases) ? v : { aliases: [] });
      const s = find(sel); if (s && s.machine === machine) renderResumeApi(s);
    }).catch(() => {
      apiCache.set(machine, { aliases: [], ready: false });
      const s = find(sel); if (s && s.machine === machine) renderResumeApi(s);
    });
  }
  // the command shown/copied follows the selector too (follow-record keeps the server's command)
  function commandFor(s, pick) {
    if (!s || !s.resume || provOf(s.id) !== 'claude') return s ? s.resume : '';
    if (pick === '__choose__') return s.resume;
    if (pick === '') return s.resume;
    const cmd = (pick && pick !== '__none__' ? 'claude-' + pick : 'claude') + ' --resume ' + s.id;
    const at = s.resume.lastIndexOf('claude', s.resume.indexOf('--resume'));
    return at >= 0 ? s.resume.slice(0, at) + cmd : cmd;
  }
  function renderResumeApi(s) {
    if (!s) { resumeApi.replaceChildren(); return; }
    if (provOf(s.id) !== 'claude') { resumeApi.replaceChildren(); delete resumeApi.dataset.sig; reopen.disabled = reopening; copyResumeButton.disabled = false; return; }
    const key = s.machine + '|' + s.id;
    const current = apiCache.get(s.machine) || {};
    const list = current.aliases || [];
    const storedAvailable = !s.api || list.some((a) => a && a.id === s.api);
    const opts = [];
    opts.push(h('option', { value: '__choose__', text: current.loading ? '正在读取启动入口…' : '请选择启动入口', disabled: true }));
    if (s.api && storedAvailable) opts.push(h('option', { value: '', text: `跟随记录（claude-${s.api}）` }));
    opts.push(h('option', { value: '__none__', text: '本机设置（不加别名）' }));
    for (const a of list) if (a && /^[A-Za-z0-9._-]{1,40}$/.test(a.id)) opts.push(h('option', { value: a.id, text: 'claude-' + a.id, title: a.label || a.id }));
    const sig = key + '|' + (s.api || '') + '|' + list.map((a) => a.id).join(',') + '|' + storedAvailable + '|' + current.loading;
    if (resumeApi.dataset.sig === sig && opts.some((o) => o.value === resumeApi.value)) return;   // keep an open choice
    resumeApi.dataset.sig = sig;
    resumeApi.replaceChildren(...opts);
    let want = apiChoice.key === key ? apiChoice.value : null;      // only a choice the user actually made
    // no recorded entry (an ordinary `claude` conversation): plain `claude --resume`, as before entries existed;
    // only a recorded entry that this machine no longer has asks for an explicit choice
    const fallback = !s.api ? '__none__' : storedAvailable ? '' : '__choose__';
    if (want == null) want = fallback;
    if (!opts.some((o) => o.value === want)) want = fallback;
    resumeApi.value = want;
    reopen.disabled = reopening || want === '__choose__';
    copyResumeButton.disabled = want === '__choose__';
  }
  resumeApi.addEventListener('change', () => {
    const s = find(sel); if (!s) return;
    apiChoice = { key: s.machine + '|' + s.id, value: resumeApi.value };
    reopen.disabled = reopening || resumeApi.value === '__choose__';
    copyResumeButton.disabled = resumeApi.value === '__choose__';
    rcmd.textContent = commandFor(s, resumeApi.value);
  });
  reopen.addEventListener('click', async () => {
    const s = find(sel); if (!s) return;
    const claude = provOf(s.id) === 'claude';
    if (reopening || (claude && resumeApi.value === '__choose__')) return;
    reopening = true;
    reopen.disabled = true; showNote('正在那台电脑上打开…', false, 20000);
    const pick = claude ? resumeApi.value : '';
    const r = await net.act({ t: 'resume', machine: s.machine, id: s.id, api: pick === '' ? undefined : pick });
    reopening = false;
    reopen.disabled = claude && resumeApi.value === '__choose__';
    showNote(r.msg || (r.ok ? '已打开' : '没能打开'), !r.ok, r.ok ? 9000 : 6000);
  });
  const resume = h('div', { class: 'resume', hidden: true }, h('span', { text: '继续：' }), rcmd, copyResumeButton, apiWrap, reopen);
  // 对话摘要 (dash-notes.js): the conversation's daily notes, above it while the 摘要 button is on
  const notes = createNotes();
  const agents = createAgents();                    // the session's subagents (dash-agents.js)
  let showNotes = prefs.get('dash.notes', false);
  const notesBtn = h('button', { class: 'btn snbtn', type: 'button', text: '摘要', title: '这个对话每天的摘要（来自工作日报）', hidden: true });
  notesBtn.addEventListener('click', () => { showNotes = !showNotes; prefs.set('dash.notes', showNotes); renderNotes(); });
  const renderNotes = () => { notesBtn.hidden = !sel; notesBtn.classList.toggle('on', showNotes); notes.show(showNotes, sel); };
  const convEl = h('div', { class: 'conv' }, h('div', { class: 'pick', text: '从左边选一个会话查看完整对话。' }));
  const permsEl = h('div', { class: 'perms' });
  const note = h('div', { class: 'note' });
  // 终端画面 (dash-term.js): the terminal's screen as a card -- Claude Code's own menus are only there
  const scrBtn = h('button', { class: 'btn kc', type: 'button', text: '画面', title: '显示 / 收起终端现在的画面（/model、/resume 这类菜单只画在终端里），排成卡片' });
  const term = createTerm({ press: (k) => pressKey(k), read: () => { const s = find(sel); return s ? net.act({ t: 'screen', machine: s.machine, id: s.id, hl: true }) : { ok: false, msg: '先选一个会话' }; },
    onToggle: (on) => { scrBtn.classList.toggle('on', on); viewBtn.classList.toggle('on', on); renderControls(); } });
  scrBtn.addEventListener('click', () => term.show(!term.open));
  const keys = h('div', { class: 'keys', hidden: true },
    ...KEYS.map(([k, l]) => h('button', { class: 'btn', type: 'button', dataset: { key: k }, text: l })),
    h('span', { class: 'ksep' }),
    ...COMBOS.map(([k, l, tip]) => h('button', { class: 'btn kc', type: 'button', dataset: { key: k }, text: l, title: tip })),
    h('span', { class: 'ksep' }), scrBtn,
    h('span', { class: 'kh', text: '操作终端里的菜单（如 /model、/resume）；「画面」看终端现在显示什么' }));
  const say = h('textarea', { class: 'say', rows: 1, placeholder: '先选一个会话', disabled: true });
  const sendBtn = h('button', { class: 'btn go', type: 'submit', text: '发送', disabled: true });
  const stopBtn = h('button', { class: 'btn no stopbtn', type: 'button', text: '停止', title: '中断当前正在执行的轮次', hidden: true });
  const modelBtn = h('button', { class: 'btn pbtn', type: 'button', text: '模型', title: '协议直连切换模型 / 推理强度', hidden: true });
  const bgBtn = h('button', { class: 'btn pbtn', type: 'button', text: '转后台', title: '将当前阻塞工具转入后台继续运行', hidden: true });
  const viewBtn = h('button', { class: 'btn pbtn', type: 'button', text: '视图', title: '显示 / 收起 OpenCode 实时会话文本视图', hidden: true });
  // the key buttons are for touch screens; with a keyboard the keys themselves are enough (⌨ shows the buttons anyway)
  const kbdBtn = h('button', { class: 'btn kbd', type: 'button', text: '⌨', title: '显示 / 隐藏按键（操作终端里的菜单）', hidden: true });
  let showKeys = prefs.get('dash.keys', coarse);
  kbdBtn.addEventListener('click', () => { showKeys = !showKeys; prefs.set('dash.keys', showKeys); renderControls(); });
  // the session's permission mode; a click cycles it like Shift+Tab in the terminal (or opens protocol picker)
  const modeBtn = h('button', { class: 'btn mode', type: 'button', hidden: true, text: '模式？' });
  // "/" in the reply box: suggestions of the session's machine's commands (dash-slash.js)
  const slash = createSlash({
    say,
    machine: () => (sel ? sel.split('|')[0] : null),
    provider: () => (sel ? provOf(sel.split('|')[1]) : 'claude'),
    via: () => { const s = find(sel); return s ? s.via || 'terminal' : 'terminal'; },
    onFill: () => say.dispatchEvent(new Event('input')),
  });
  const protoPicker = createPicker({ onPick: (cmd) => runQuickSend(cmd) });
  const cmdOut = createCmdOut({ onNote: (m, bad) => showNote(m, bad) });
  const compose = h('form', { class: 'compose', autocomplete: 'off' }, kbdBtn, modeBtn, modelBtn, viewBtn, bgBtn, say, stopBtn, sendBtn, slash.el);
  // /btw answers pop up over the conversation (dash-btw.js); a click on one in the conversation opens it again
  // (转成后台任务 there: "f" in the terminal's /btw overlay, which the pet presses only while it is open)
  const btw = createBtw({ md: (t) => md(t), fork: async () => {
    const s = find(sel); if (!s) return;
    const r = await net.act({ t: 'key', machine: s.machine, id: s.id, key: 'btwfork' });
    showNote(r.msg || (r.ok ? '已转成后台任务' : '没转成'), !r.ok);
  } });
  const btwText = new WeakMap();                     // answer element -> { text, t }
  convEl.addEventListener('click', (e) => { if (e.target.closest('a.fp')) return; const b = e.target.closest('.m.btw'); const a = b && btwText.get(b); if (a) btw.show(b.dataset.q || '', a.text, a.t); });
  const meshBar = h('div', { class: 'dash-mesh-bar', hidden: true });
  function renderMeshBar() {
    const mn = sel ? mesh.nodeOfKey(sel) : null;
    if (!mn) { meshBar.hidden = true; meshBar.replaceChildren(); return; }
    const { project, node } = mn;
    const roleLbl = node.role === 'master' ? 'Master' : node.role === 'discuss' ? 'Discuss' : node.role === 'verifier' ? 'Verifier' : node.role === 'peer' ? 'Peer' : 'Worker';
    const modelTxt = [node.tool, node.model].filter(Boolean).join(':');
    meshBar.hidden = false;
    meshBar.replaceChildren(...[
      h('span', { class: `mrole ${node.role || 'worker'}`, text: roleLbl }),
      h('b', { class: 'dmb-proj', text: project.name }),
      modelTxt ? h('span', { class: 'mrole mdl', text: modelTxt }) : null,
      node.goal ? h('span', { class: 'dmb-goal', title: node.goal, text: '目标: ' + node.goal }) : null,
      h('span', { class: 'dmb-acts' },
        node.reviewStatus === 'waiting_review' ? h('button', {
          class: 'btn',
          type: 'button',
          text: '静默结单',
          onclick: async () => {
            const r = await mesh.reviewNode(project.id, node.id, 'approve');
            showNote((r && r.msg) || '已批准结单', !(r && r.ok));
          },
        }) : null,
        h('button', {
          class: 'btn go',
          type: 'button',
          text: '打开项目拓扑/黑板',
          onclick: () => projects.open(project.id),
        })
      ),
    ].filter(Boolean));
  }
  const right = h('div', { class: 'right' }, h('div', { class: 'head' }, h('span', { style: 'min-width:0;display:flex;align-items:center' }, back, hname), h('span', { class: 'hr' }, hmeta, notesBtn)),
    meshBar, resume, agents.el, notes.el, convEl, btw.el, cmdOut.el, protoPicker.el, permsEl, note, term.el, keys, compose);
  const side = h('div', { class: 'side' }, list);              // (view tabs go on top of list)
  const body = h('div', { class: 'dash-body' }, side, right);
  const main = h('div', { class: 'dash-main' }, body);
  const root = h('div', { class: 'dash' }, main);
  // file paths in what was said (dash-paths.js): a click opens the file on that session's computer; the menu also
  // shows it in its folder, or copies the path
  const pathCtx = (folder) => {
    const s = find(sel); if (!s) return null;
    const m = net.state.sessions.find((x) => x.machine === s.machine);
    return { machine: s.machine, session: s.id, cwd: s.cwd || '', files: !!(m && m.files), note: (msg, bad) => showNote(msg, bad), folder };
  };
  right.addEventListener('click', (e) => {
    const a = e.target.closest('a.fp'); if (!a) return;
    e.preventDefault();
    const c = pathCtx(false); if (c) follow(a, c);
  });
  ctxmenu.attach(right, (e) => {
    const a = e.target.closest && e.target.closest('a.fp'); if (!a) return null;
    return [{ label: '打开', onClick: () => { const c = pathCtx(false); if (c) follow(a, c); } },
      { label: '在文件夹中显示', onClick: () => { const c = pathCtx(true); if (c) follow(a, c); } },
      '-',
      { label: '复制路径', onClick: () => navigator.clipboard.writeText(a.dataset.p).then(() => showNote('已复制'), () => showNote('复制失败', true)) }];
  });

  let sel = null;                                   // "machine|id"
  let pendingLocate = null;                         // { key, quote, ts, turnIndex }
  const permCards = new Map();
  let sending = false, noteTimer = null;

  // what was typed but not sent stays with its conversation (kept in this browser: a reload keeps it too)
  const drafts = new Map(Object.entries(prefs.get('dash.drafts', {})));
  let draftT = null;
  function keepDraft() {
    if (!sel) return;
    drafts.delete(sel);                             // (re-inserted last: the newest 30 are kept)
    if (say.value.trim()) drafts.set(sel, say.value);
    clearTimeout(draftT);
    draftT = setTimeout(() => prefs.set('dash.drafts', Object.fromEntries([...drafts].slice(-30))), 400);
  }
  // conversations looked at lately: shown at once when you come back, then replaced by what the server sends
  const CONV_CACHE = 12;
  const convCache = new Map();                      // "machine|id" -> msgs, oldest first

  const allSessions = () => net.state.sessions.flatMap((m) => m.sessions.map((s) => ({ ...s, machine: m.machine, online: m.online })));
  const find = (key) => { if (!key) return null; const [machine, id] = key.split('|'); return allSessions().find((x) => x.machine === machine && x.id === id) || null; };
  // ---- list (js/apps/dash-list.js: full-height provider rail, topbar, 按项目/按机器 tabs, groups & menus) ----
  const sessionList = createList({ el: list, current, selected: () => sel, onSelect: select, onNote: (m, bad) => showNote(m, bad) });
  root.prepend(sessionList.rail);
  main.prepend(sessionList.topbar);
  side.prepend(sessionList.vtabs);
  const renderList = () => sessionList.render();
  // a phone's back gesture (js/backnav.js): a conversation open in the narrow layout is one level; back shows the list
  const navLevel = () => backnav.level('dash', root.isConnected && root.classList.contains('narrow') && root.classList.contains('viewing') ? 1 : 0);
  const offBacknav = backnav.step(() => {
    if (!root.isConnected || !root.offsetParent || !root.classList.contains('narrow') || !root.classList.contains('viewing')) return false;
    root.classList.remove('viewing'); navLevel(); return true;
  }, 10);
  back.addEventListener('click', () => { root.classList.remove('viewing'); navLevel(); });

  function select(key, locate = null) {
    if (key !== sel) keepDraft();                   // the one we leave keeps its unsent text
    slash.close();
    protoPicker.close();
    cmdOut.close();
    sel = key;
    pendingLocate = locate && typeof locate === 'object'
      ? {
        key,
        quote: typeof locate.quote === 'string' ? locate.quote.trim() : '',
        ts: Number(locate.ts) || 0,
        turnIndex: Number.isInteger(locate.turnIndex) ? locate.turnIndex : null,
      }
      : null;
    renderList();
    root.classList.add('viewing'); navLevel();
    const s = find(key), [machine, id] = key.split('|');
    const cached = convCache.get(key);
    if (cached) renderConv(cached); else convEl.replaceChildren(h('div', { class: 'pick', text: '加载对话…' }));
    permsEl.replaceChildren(); permCards.clear(); showNote('');
    header(s);
    renderMeshBar();
    renderNotes();
    say.value = drafts.get(key) || '';
    renderControls();
    fitSay();
    net.send({ t: 'watch', machine, id });
  }
  function header(s) {
    const [machine] = (sel || '|').split('|');
    hname.textContent = s ? s.label : '选择一个会话';
    if (s) {
      const p = provOf(s.id), ai = (p === 'opencode' || p === 'agy' || p === 'kiro') ? aiMark(s) : null;
      const mark = (p === 'opencode' || p === 'agy' || p === 'kiro')
        ? h('span', { class: 'provs', title: (p === 'agy' ? 'Antigravity' : p === 'kiro' ? 'Kiro' : 'OpenCode') + (ai ? ' · ' + ai.name : '') },
          h('span', { class: 'prov ' + (p === 'agy' ? 'agy' : p === 'kiro' ? 'kiro' : 'opn') }), ai ? h('span', { class: 'prov ai ai-' + ai.slug, title: ai.name }) : null)
        : h('span', { class: 'prov ' + (p === 'codex' ? 'cdx' : 'cla'), title: p === 'codex' ? 'Codex 的会话' : 'Claude Code 的会话' });
      hname.prepend(mark);
    }
    hmeta.textContent = s ? `${machine}${s.project ? ' · ' + s.project : ''}${s.online ? '' : ' · 离线'}` : '';
    if (s && s.online && s.state !== 'history') {
      const p = provOf(s.id);
      const viaTxt = (s.via === 'codex-api' || (p === 'opencode' && s.via === 'terminal')) ? '协议直连'
        : s.via === 'terminal' ? '终端可控'
        : s.via === 'resume' ? '后台续聊'
        : s.via === 'off' ? '只读' : '';
      if (viaTxt) hmeta.append(' · ', h('span', { class: 'vchip' + (viaTxt === '协议直连' ? ' proto' : ''), text: viaTxt }));
    }
    // context left (from the last reply's token count); warned about when it runs low
    const left = s ? ctxLeft(s) : null;
    if (left != null) {
      hmeta.append(' · ', h('span', { class: 'cx' + (left <= 10 ? ' bad' : left <= CTX_LOW ? ' low' : ''), text: `上下文剩 ${left}%`,
        title: `已用约 ${Math.round(s.ctx.used / 1000)}k / ${Math.round(s.ctx.win / 1000)}k tokens（${provOf(s.id) === 'codex' ? 'Codex' : '到自动压缩前'}）` }));
    }
    resume.hidden = !(s && s.resume);
    reopen.hidden = !(s && s.online && !['terminal', 'codex-api'].includes(s.via));
    apiWrap.hidden = !(s && s.resume && provOf(s.id) === 'claude');
    if (s) { ensureApis(s.machine); renderResumeApi(s); } else resumeApi.replaceChildren();
    if (s && s.resume) { const cmd = commandFor(s, resumeApi.value); if (rcmd.textContent !== cmd) rcmd.textContent = cmd; }
    agents.render(s);
  }
  async function copyResume() {
    try { await navigator.clipboard.writeText(rcmd.textContent); showNote('已复制继续命令'); }
    catch { const r = document.createRange(); r.selectNodeContents(rcmd); const sl = getSelection(); sl.removeAllRanges(); sl.addRange(r); showNote('已选中，按 Ctrl+C 复制'); }
  }
  function showNote(msg, bad, ms = 6000) {
    clearTimeout(noteTimer);
    note.textContent = msg || ''; note.classList.toggle('show', !!msg); note.classList.toggle('bad', !!bad);
    if (msg) noteTimer = setTimeout(() => note.classList.remove('show'), ms);
  }

  // ---- reply box + keys ----
  let termOk = false;                              // the session has an active terminal / menu screen we can send keys into
  function renderControls() {
    const s = find(sel);
    const via = s ? (s.online ? s.via || 'off' : 'off') : null;
    const p = s ? provOf(s.id) : 'claude';
    const isOc = p === 'opencode';
    const isCdxApi = !!(s && s.online && via === 'codex-api');
    const ocLive = !!(s && s.online && via === 'terminal' && isOc);
    const realTerm = !!(s && s.online && via === 'terminal' && !isOc);
    const caps = (s && s.caps) || {};
    const canReply = s && s.online && (caps.reply ?? ['terminal', 'codex-api', 'resume'].includes(via));
    const canInterrupt = !!(s && s.online && (caps.interrupt ?? (realTerm || isCdxApi || ocLive)));
    const working = !!(s && WORKING_STATES.has(s.state));

    say.disabled = !s || sending || !canReply;
    say.placeholder = !s ? '先选一个会话' : s.state === 'history' ? '历史会话：用上面的命令继续' : s.online ? PLACEHOLDER[isOc && via !== 'off' ? 'opencode' : via] || PLACEHOLDER.off : '机器离线';
    const asking = !!(s && s.online && (s.perms || []).length);
    if (asking) { say.disabled = true; say.placeholder = '先处理确认卡片'; }
    // a card open: the (disabled) reply box folds to one line so the card has the room; afterwards it grows back
    if (root.classList.contains('asking') !== asking) { root.classList.toggle('asking', asking); if (!asking) fitSay(); }
    sendBtn.disabled = say.disabled || !say.value.trim();

    stopBtn.hidden = !(canInterrupt && working);
    stopBtn.disabled = sending;
    modelBtn.hidden = !(isCdxApi || ocLive);
    modelBtn.disabled = sending || asking;
    viewBtn.hidden = !ocLive;
    viewBtn.disabled = sending;
    bgBtn.hidden = !(ocLive && working);
    bgBtn.disabled = sending;

    // codex-api does not route keyboard navigation unless a native menu window is open
    const cdxMenuOpen = isCdxApi && term.open;
    termOk = realTerm || cdxMenuOpen;
    keys.hidden = !(termOk && showKeys);
    for (const b of keys.querySelectorAll('button[data-key]')) {
      const k = b.dataset.key;
      if (COMBOS.some(([ck]) => ck === k)) b.hidden = p !== 'claude';
      else b.hidden = false;
    }
    for (const sep of keys.querySelectorAll('.ksep')) sep.hidden = false;
    const kh = $('.kh', keys);
    if (kh) kh.textContent = cdxMenuOpen ? 'Codex 菜单导航：操作完可按 Esc 或关闭画面' : '操作终端里的菜单（如 /model、/resume）；「画面」看终端现在显示什么';
    term.target(realTerm || isCdxApi || ocLive ? sel : null);
    kbdBtn.hidden = !termOk;
    renderMode(s);
    renderPerms(s);
  }

  // ---- permission mode / agent ----
  // What the transcript last recorded (s.mode, updated with every message); right after a Shift+Tab from here, the
  // mode the terminal switched to -- until the next record replaces it.
  const pressed = new Map();                        // "machine|id" -> { mode, base: s.mode when it was pressed }
  function renderMode(s) {
    const p = pressed.get(sel);
    if (p && s && s.mode !== p.base) pressed.delete(sel);
    const m = pressed.has(sel) ? p.mode : s && s.mode;
    const oc = !!(s && provOf(s.id) === 'opencode');
    const via = s && s.online ? s.via || 'off' : 'off';
    const protoCdx = !!(s && s.online && via === 'codex-api');
    const ocLive = !!(oc && s.online && via === 'terminal');
    const canSwitch = termOk || protoCdx || ocLive;
    modeBtn.hidden = !(s && (m || canSwitch));
    modeBtn.disabled = !canSwitch || sending;
    modeBtn.textContent = ocLive ? (m ? MODE[m] || m : 'Agent') : protoCdx ? (m ? MODE[m] || m : '权限') : (m ? MODE[m] || m : '模式？');
    modeBtn.dataset.mode = m || '';
    modeBtn.title = (m ? `权限模式：${MODE[m] || m}（发消息时记录）` : '权限模式：发一条消息后才知道') + (termOk ? '；点击或 Shift+Tab 轮转' : '');
    if (s && s.id.startsWith('codex:')) modeBtn.title = protoCdx ? '点击查看或切换 Codex 权限档位（协议直连）' : '点击打开 Codex 的 /permissions 权限菜单；Shift+Tab 切换计划模式';
    if (s && s.id.startsWith('agy:')) modeBtn.title = '点击或 Shift+Tab 切换 Antigravity 权限模式（Manual / Auto / Accept Edits / Plan）';
    if (ocLive) modeBtn.title = '点击查看或切换 OpenCode Agent（协议直连）';
  }
  async function runQuickSend(text) {
    const s = find(sel), key = sel;
    if (!s || !text || sending) return;
    sending = true; renderControls(); showNote('执行中…', false, 30000);
    const r = await net.act({ t: 'send', machine: s.machine, id: s.id, text });
    sending = false;
    if (r.ok) {
      showNote(r.msg || '已完成');
      if (r.picker && sel === key) protoPicker.show(r.picker, provOf(s.id));
      else if (r.output && sel === key) cmdOut.show(text, r.output);
      else if (s.via === 'codex-api' && typeof r.screen === 'string' && sel === key) {
        if (!showKeys) showKeys = true;
        term.show(true); term.set(r.screen);
      }
      if (r.mode) {
        pressed.set(key, { mode: r.mode, base: s.mode });
      }
    } else showNote(r.msg || '执行失败', true);
    renderControls();
  }
  modeBtn.addEventListener('click', async () => {
    const s = find(sel);
    if (!s) return;
    if (provOf(s.id) === 'opencode') return runQuickSend('/agent');
    if (s.id.startsWith('codex:')) {
      if (s.via === 'codex-api') return runQuickSend('/permissions');
      const at = sel;
      const r = await net.act({ t: 'send', machine: s.machine, id: s.id, text: '/permissions' });
      if (!r.ok) return showNote(r.msg || '打开权限菜单失败', true);
      if (sel === at) { term.show(true); term.load(900); }
      return;
    }
    return pressKey('btab', modeBtn);
  });
  modelBtn.addEventListener('click', () => runQuickSend('/model'));
  viewBtn.addEventListener('click', () => term.show(!term.open));
  bgBtn.addEventListener('click', () => pressKey('ctrlb', bgBtn));
  stopBtn.addEventListener('click', async () => {
    const s = find(sel);
    if (!s || sending) return;
    if (s.via === 'codex-api') return runQuickSend('/interrupt');
    await pressKey('esc', stopBtn);
  });
  const fitSay = () => { say.style.height = 'auto'; say.style.height = Math.min(140, say.scrollHeight + 2) + 'px'; };
  say.addEventListener('input', () => { fitSay(); sendBtn.disabled = say.disabled || !say.value.trim(); keepDraft(); });
  say.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    // an empty box: the key goes to the terminal (Shift+Enter stays a newline)
    if (termOk && !say.value && keyOf(e) && !(e.key === 'Enter' && e.shiftKey) && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault(); pressKey(keyOf(e)); return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !coarse) { e.preventDefault(); compose.requestSubmit(); }
  });
  async function pressKey(key, b) {
    const s = find(sel); if (!s) return false;
    const at = sel;
    if (b) b.disabled = true;
    // (终端画面 open: the screen after the key comes back with the answer)
    const r = await net.act({ t: 'key', machine: s.machine, id: s.id, key, screen: term.open || undefined, hl: term.open || undefined });
    if (b) b.disabled = false;
    if (!r.ok) { showNote(r.msg || '按键失败', true); return false; }
    if (typeof r.screen === 'string' && at === sel && term.open) term.set(r.screen);
    if (key === 'btab' && r.mode) {
      pressed.set(at, { mode: r.mode, base: s.mode });
      if (at === sel) { renderMode(find(sel)); showNote('权限模式：' + (MODE[r.mode] || r.mode)); }
    }
    return true;
  }
  compose.addEventListener('submit', async (e) => {
    e.preventDefault();
    const s = find(sel), text = say.value, key = sel;
    if (!s || say.disabled || !text.trim()) return;
    sending = true; renderControls(); showNote('发送中…', false, 30000);
    const r = await net.act({ t: 'send', machine: s.machine, id: s.id, text });
    sending = false;
    if (r.ok) {
      // sent: out of the box and out of that conversation's draft (also when you switched away meanwhile)
      if (sel === key && say.value === text) { say.value = ''; fitSay(); keepDraft(); }
      else if (drafts.get(key) === text) { drafts.delete(key); prefs.set('dash.drafts', Object.fromEntries(drafts)); }
      showNote(r.msg || '已发送');
      if (r.picker && sel === key) {
        protoPicker.show(r.picker, provOf(s.id));
      } else if (r.output && sel === key) {
        cmdOut.show(text.trim(), r.output);
      } else {
        // a command that opens a menu in the terminal (/model, /resume...): the screen is shown so it can be answered
        const menuRequested = s.via === 'codex-api' ? typeof r.screen === 'string' : opensMenu(text, provOf(s.id));
        if (menuRequested && sel === key && (termOk || s.via === 'codex-api')) {
          if (!showKeys) showKeys = true;
          if (typeof r.screen === 'string' && s.via === 'codex-api') { term.show(true); term.set(r.screen); }
          else if (term.open) term.load(900);
          else { term.show(true); term.load(900); }
        }
      }
      if (r.mode) pressed.set(key, { mode: r.mode, base: s.mode });
    } else showNote(r.msg || '发送失败', true);
    renderControls();
  });
  keys.addEventListener('click', (e) => { const b = e.target.closest('button[data-key]'); if (b) pressKey(b.dataset.key, b); });

  // ---- permission cards (stable across updates) ----
  function renderPerms(s) {
    const perms = s && s.online ? s.perms || [] : [];
    const ids = new Set(perms.map((p) => p.id));
    for (const [id, el] of permCards) if (!ids.has(id)) { el.remove(); permCards.delete(id); }
    for (const p of perms) {
      if (permCards.has(p.id)) continue;
      // Claude's own questions (dash-ask.js): answered here, not allowed
      const qs = p.ask ? questionsOf(p) : null;
      if (qs) { const card = askCard(p, qs); card.dataset.shown = Date.now(); permCards.set(p.id, card); permsEl.append(card); continue; }
      let i = {}; try { i = JSON.parse(p.input); } catch {}
      const choices = [['allow', '允许', 'btn go'], ['deny', '拒绝', 'btn no']];
      if (p.always) choices.splice(1, 0, ['always', '总是允许', 'btn']);   // Claude Code's "Yes, and don't ask again for ..."
      if (p.provider === 'codex') choices.push(['defer', '在 Codex 中处理', 'btn', '交回 Codex 终端手动决定']);
      if (p.provider === 'agy') choices.push(['defer', '在 Antigravity 中处理', 'btn', 'Hook 将返回放行，交由 Antigravity 自身规则/界面处理']);
      // the buttons right under the title: still in view when the card area is squeezed (it scrolls from the top)
      const card = h('div', { class: 'perm', dataset: { id: p.id } },
        h('div', { class: 'pt', text: `需要你确认 · ${p.tool}${p.subagent ? ' · ' + p.subagent : ''}` }),
        h('div', { class: 'pa' }, ...choices.map(([c, l, cls, tip]) => h('button', { class: cls, type: 'button', dataset: { choice: c }, text: l, ...(tip ? { title: tip } : {}) })),
          h('span', { class: 'ps', text: '回车 = 允许 · 也可在那台机器上回答' })),
        // what 总是允许 adds, and where (this session / the project's settings)
        p.always ? h('div', { class: 'pal', text: '总是允许 = 允许，并且以后不再问：' + p.always }) : null,
        h('pre', { text: [p.cwd && `工作目录：${p.cwd}`, p.provider === 'opencode' && i.message && `说明：${i.message}`,
          p.provider === 'opencode' && Array.isArray(i.resources) && i.resources.length && `对象：${i.resources.join(' · ')}`,
          (i.description || i.toolSummary), (i.command || i.CommandLine) && `${p.tool === 'apply_patch' ? '修改补丁' : '命令'}：${i.command || i.CommandLine}`,
          (i.file_path || i.notebook_path || i.Path || i.TargetFile) && `文件：${i.file_path || i.notebook_path || i.Path || i.TargetFile}`, p.input].filter(Boolean).join('\n') }));
      card.dataset.shown = Date.now();
      permCards.set(p.id, card); permsEl.append(card);
    }
  }
  permsEl.addEventListener('click', async (e) => {
    const b = e.target.closest('button'); if (!b || b.disabled || !b.dataset.choice) return;   // (not a question's option)
    const card = b.closest('.perm'), s = find(sel); if (!s) return;
    const answers = b.dataset.choice === 'answer' ? card.answers() : undefined;
    if (b.dataset.choice === 'answer' && !answers) return;
    const was = [...card.querySelectorAll('button, input')].filter((x) => !x.disabled);
    for (const x of was) x.disabled = true;
    const st = $('.ps', card); st.textContent = '提交中…';
    const r = await net.act({ t: 'decide', machine: s.machine, id: s.id, perm: card.dataset.id, choice: b.dataset.choice, answers });
    st.textContent = r.ok ? '已提交' : (r.msg || '提交失败');
    if (!r.ok) for (const x of was) x.disabled = false;
  });
  // Enter allows the oldest open card -- when this window is the active one and no other control has the focus
  // (the reply box is disabled while a card is open, so the key arrives at the page). Not a held-down Enter, and not
  // a card that only just appeared (an Enter meant for something else).
  function onEnter(e) {
    if (e.key !== 'Enter' || e.repeat || e.isComposing || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
    const win = root.closest('.win');
    if (!win || win.classList.contains('inactive') || win.classList.contains('minimized')) return;
    const t = document.activeElement;
    if (t && t !== document.body && (!root.contains(t) || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(t.tagName))) return;
    const card = [...permsEl.querySelectorAll('.perm')].find((c) => c.querySelector('button[data-choice="allow"]:not(:disabled)'));
    if (!card || Date.now() - card.dataset.shown < ENTER_GRACE) return;
    e.preventDefault();
    card.querySelector('button[data-choice="allow"]').click();
  }
  // 终端画面 open: the keyboard works its menu without a box having to be clicked first (dash-term.js key). A card
  // waiting for 允许 keeps Enter (above).
  function onTermKey(e) {
    if (e.defaultPrevented || !term.open || !termOk) return;
    const win = root.closest('.win');
    if (!win || win.classList.contains('inactive') || win.classList.contains('minimized')) return;
    const t = document.activeElement;
    if (t && t !== document.body && (!root.contains(t) || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (t && t.tagName === 'BUTTON' && !term.el.contains(t)) return;               // (a button of the dashboard's own: its key)
    if (term.key(e)) e.preventDefault();
  }
  document.addEventListener('keydown', onEnter);
  document.addEventListener('keydown', onTermKey);

  // ---- conversation ----
  function md(text) {
    const out = [];
    String(text).split(/```[^\n]*\n?/).forEach((part, i) => {
      if (i % 2) out.push(`<pre>${esc(part.replace(/\n$/, ''))}</pre>`);
      else for (const para of part.split(/\n{2,}/)) if (para.trim()) out.push(`<p>${inline(para.trim())}</p>`);
    });
    return out.join('');
  }
  function msgEl(m) {
    const d = h('div', { class: 'm ' + m.role });
    if (m.t) d.dataset.t = m.t;                     // (a path in it is looked for from where the session was then)
    const tm = `<span class="tm">${m.t ? hhmm(m.t) : ''}</span>`;
    if (m.role === 'assistant') d.innerHTML = md(m.text || '');
    else if (m.role === 'btw') { d.innerHTML = '<div class="btwh">顺带一问的回答 · 点开单独看</div>' + md(m.text || ''); d.title = '点开单独看'; }
    else if (m.role === 'tool') d.innerHTML = `<b>⚙</b> ${(m.items || []).slice(-5).map(esc).join(' · ')}${tm}`;
    else if (m.role === 'user') { d.textContent = m.text || ''; d.insertAdjacentHTML('beforeend', tm); }
    else if (m.role === 'cmd') cmdEl(d, m);
    else d.textContent = m.text || '';
    return d;
  }
  // what a slash command printed in the terminal (/context, /model ...): as it was laid out there; a long one folded
  // (the ones you unfolded stay so while the conversation is redrawn)
  const CMD_FOLD = 12, cmdOpen = new Set();
  function cmdEl(d, m) {
    const text = m.text || '', lines = text.split('\n'), key = m.t + ':' + text.length;
    const long = lines.length > CMD_FOLD + 2;
    const pre = h('pre', { text: long && !cmdOpen.has(key) ? lines.slice(0, CMD_FOLD).join('\n') : text });
    d.append(h('div', { class: 'ch', text: '命令输出' + (m.t ? ' · ' + hhmm(m.t) : '') }), pre);
    if (!long) return;
    const b = h('button', { class: 'cmore', type: 'button', text: cmdOpen.has(key) ? '收起' : `展开全部（共 ${lines.length} 行）` });
    b.addEventListener('click', () => {
      const open = !cmdOpen.has(key);
      if (open) cmdOpen.add(key); else cmdOpen.delete(key);
      pre.textContent = open ? text : lines.slice(0, CMD_FOLD).join('\n');
      b.textContent = open ? '收起' : `展开全部（共 ${lines.length} 行）`;
    });
    d.append(b);
  }
  function locateInConv(msgs) {
    if (!pendingLocate || pendingLocate.key !== sel || !msgs.length) return false;
    const { quote, ts, turnIndex } = pendingLocate;
    let idx = -1;
    if (quote) {
      const needles = [quote.toLowerCase()];
      if (quote.length > 36) needles.push(quote.slice(0, 36).toLowerCase());
      if (quote.length > 18) needles.push(quote.slice(0, 18).toLowerCase());
      for (const needle of needles) {
        for (let i = msgs.length - 1; i >= 0; i--) {
          const txt = String(msgs[i].text || (Array.isArray(msgs[i].items) ? msgs[i].items.join(' ') : '')).toLowerCase();
          if (txt && txt.includes(needle)) { idx = i; break; }
        }
        if (idx >= 0) break;
      }
    }
    if (idx < 0 && Number.isInteger(turnIndex) && turnIndex >= 0 && turnIndex < msgs.length) {
      idx = turnIndex;
    }
    if (idx < 0 && ts > 0) {
      // Find the message closest in time to ts (preferring <= ts + 15s)
      let bestDist = Infinity;
      for (let i = 0; i < msgs.length; i++) {
        const mt = Number(msgs[i].t) || 0;
        if (!mt) continue;
        const dist = Math.abs(mt - ts) + (mt > ts + 15000 ? 60000 : 0);
        if (dist < bestDist) { bestDist = dist; idx = i; }
      }
    }
    if (idx < 0) {
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].role === 'assistant' || msgs[i].role === 'user') { idx = i; break; }
      }
    }
    if (idx < 0) idx = msgs.length - 1;
    const el = convEl.children[idx];
    if (!el) return false;
    pendingLocate = null;
    requestAnimationFrame(() => {
      try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch {}
      el.classList.remove('flash-locate');
      void el.offsetWidth;
      el.classList.add('flash-locate');
      setTimeout(() => el.classList.remove('flash-locate'), 2800);
    });
    return true;
  }
  function renderConv(msgs) {
    const atBottom = convEl.scrollHeight - convEl.scrollTop - convEl.clientHeight < 60;
    if (!msgs.length) { convEl.replaceChildren(h('div', { class: 'pick', text: '这个会话还没有内容。' })); return; }
    convEl.replaceChildren(...msgs.map(msgEl));
    // a /btw answer remembers its question (shown with it when clicked)
    let q = '';
    msgs.forEach((m, i) => { if (m.role === 'user' && /^\/btw(\s|$)/.test(m.text || '')) q = m.text; if (m.role === 'btw') { convEl.children[i].dataset.q = q; btwText.set(convEl.children[i], { text: m.text, t: m.t }); } });
    const located = locateInConv(msgs);
    if (!located && (atBottom || convEl.dataset.for !== sel)) convEl.scrollTop = convEl.scrollHeight;
    convEl.dataset.for = sel;
  }

  // ---- wiring ----
  const offs = [
    net.on('sessions', () => { renderList(); if (sel) header(find(sel)); renderControls(); }),
    net.on('conv', (d) => {
      const key = d.machine + '|' + d.id;
      convCache.delete(key); convCache.set(key, d.msgs || []);
      if (convCache.size > CONV_CACHE) convCache.delete(convCache.keys().next().value);
      // (a /btw answer popping up takes room under the conversation: keep its end in view)
      if (sel === key) { renderConv(d.msgs || []); if (btw.update(key, d.msgs || [])) convEl.scrollTop = convEl.scrollHeight; }
    }),
    net.on('open', () => { if (sel) { const [machine, id] = sel.split('|'); net.send({ t: 'watch', machine, id }); } }),
  ];
  const tickT = setInterval(renderList, 15000);               // "N分前" labels
  const ro = new ResizeObserver(() => { root.classList.toggle('narrow', root.clientWidth < 620); navLevel(); });
  ro.observe(root);
  renderList();

  return {
    root,
    setCurrent(c) { sessionList.setCurrent(c); },
    select,
    destroy() { sessionList.destroy(); agents.destroy(); clearTimeout(draftT); offBacknav(); for (const off of offs) off(); clearInterval(tickT); document.removeEventListener('keydown', onEnter); document.removeEventListener('keydown', onTermKey); ro.disconnect(); net.send({ t: 'unwatch' }); backnav.level('dash', 0); },
  };
}

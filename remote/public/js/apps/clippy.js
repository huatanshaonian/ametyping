// Desktop-resident Classic Office 97 Clippy AI Assistant for Windose:
// Omni-knowledge retrieval (5 scopes, zero-project ready), instant /slash commands,
// paper/report/mail/session deep-link cards, confirm-gated action previews, and quiet foot capsule cues.
// Multi-turn conversations are persisted server-side (/api/research/assistant/conversations); this tab
// remembers only the active conversation id in localStorage.
import { h, zoom } from '../util.js';
import { post, getJson } from '../net.js';
import { open as openExplorer } from './explorer.js';
import {
  matchSlashSuggestions,
  renderActionCards,
  createSlashRunner,
  createMiniPillMonitor,
} from './clippy-slash.js';

const SPRITES = {
  rest: '/icons/clippy-rest.webp',
  show: '/icons/clippy-show.webp',
  hide: '/icons/clippy-hide.webp',
  wave: '/icons/clippy-wave.webp',
  greeting: '/icons/clippy-greeting.webp',
  tap: '/icons/clippy-tap.webp',
  eyebrow: '/icons/clippy-eyebrow.webp',
  scratch: '/icons/clippy-scratch.webp',
  attention: '/icons/clippy-attention.webp',
  searching: '/icons/clippy-searching.webp',
  thinking: '/icons/clippy-thinking.webp',
  processing: '/icons/clippy-processing.webp',
  writing: '/icons/clippy-writing.webp',
  explain: '/icons/clippy-explain.webp',
  congratulate: '/icons/clippy-congratulate.webp',
  alert: '/icons/clippy-alert.webp',
};

const IDLE_POOL = ['tap', 'eyebrow', 'scratch', 'wave'];

const SCOPE_PLACEHOLDERS = {
  omni: '问全域知识、代办指令，或输入 /gpu /quota /todo /open…',
  project: '问当前项目：有没有做过 xxx？结果如何？在哪个目录？',
  all: '跨全部项目检索实验结论、代码目录或历史会话…',
  lit: '查 Zotero 文献结论、指标或定位 PDF 页码…',
  reports: '查近期日报周报、遗留事项或邮件通知…',
};

const SCOPE_LOADING_LABELS = {
  omni: '正在全域联合检索项目、文献库、日报邮件与长期记忆…',
  project: null,
  all: '正在检索「跨全部项目」的结构化总结、记忆与对话原文…',
  lit: '正在检索「文献库」的卡片、深读记录与 PDF 页码依据…',
  reports: '正在检索「日报与邮件」的近期进展、遗留事项与通知…',
};

const SCOPE_LABELS = { omni: '全域', project: '项目', all: '跨项目', lit: '文献库', reports: '日报邮件' };
const CONV_KEY = 'ame.clippy.conversation';
const SCALE_KEY = 'ame.clippy.scale';
const SCALE_MIN = 0.55;
const SCALE_MAX = 2.6;
const TRAIL_COLLAPSED = 4;

function relTime(ms) {
  const d = Date.now() - (Number(ms) || 0);
  if (d < 60e3) return '刚刚';
  if (d < 3600e3) return Math.floor(d / 60e3) + ' 分钟前';
  if (d < 86400e3) return Math.floor(d / 3600e3) + ' 小时前';
  if (d < 7 * 86400e3) return Math.floor(d / 86400e3) + ' 天前';
  const t = new Date(Number(ms) || 0);
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
}

let singleton = null;

export function initDesktopClippy() {
  if (!singleton) singleton = createClippyWidget();
  singleton.mountDesktop();
  return singleton;
}

export function attachClippy(opts = {}) {
  if (!singleton) singleton = createClippyWidget();
  singleton.mountDesktop();
  singleton.bindContext(opts);
  return singleton;
}

function normalizePapers(res) {
  const raw = Array.isArray(res && res.papers) && res.papers.length
    ? res.papers
    : (Array.isArray(res && res.litEvidence) ? res.litEvidence : []);
  return raw
    .filter((p) => p && typeof p === 'object')
    .map((p) => ({
      zoteroKey: p.zoteroKey || p.key || p.itemKey || '',
      citekey: p.citekey || p.citationKey || p.zoteroKey || p.key || '',
      title: p.title || p.name || '文献条目',
      year: p.year || p.date || '',
      page: p.page ? (Math.max(1, parseInt(p.page, 10) || 1)) : 0,
      note: p.note || p.quote || p.snippet || p.summary || '',
    }));
}

function createClippyWidget() {
  let ctx = {
    project: null,
    projectName: '',
    projects: [],
    dirCount: 0,
    changedCount: 0,
    onJumpToDir: null,
    onShowEvidence: null,
    onUpdateOverview: null,
  };
  let balloonOpen = false; // Speech balloon is closed by default; a click without dragging toggles it
  let busy = false;
  let scope = 'omni';
  let userPickedScope = false;
  let viewMode = 'welcome'; // 'welcome' | 'answer' | 'slash' | 'loading' | 'history'
  // Active conversation: { id, title, project, scope, turns: [{ q, item, fresh }] }; null = new chat.
  // fresh=false marks turns restored from the server: their action cards are not re-offered.
  let conversation = null;
  let convSeq = 0; // bumps on every switch so late loads cannot clobber a newer choice
  let restoreTried = false;
  let trailExpanded = false;
  let lastAnswer = null; // { q, res, idx } — the turn currently shown in answer view
  let animTimer = null;
  let idleTimer = null;
  let suppressClickUntil = 0;

  const spriteImg = h('img', {
    class: 'clippy-sprite',
    src: SPRITES.rest,
    alt: '',
    draggable: 'false',
  });

  const miniPill = h('div', { class: 'clippy-mini-pill' });
  const scaleBadge = h('div', { class: 'clippy-scale-badge', hidden: true });
  const resizeGrip = h('div', {
    class: 'clippy-resize',
    title: '拖拽自由缩放大小（双击还原 100%，也可直接滚轮缩放）',
  });

  let charScale = 1;
  let scaleBadgeTimer = null;
  try {
    const saved = parseFloat(localStorage.getItem(SCALE_KEY));
    if (Number.isFinite(saved)) charScale = Math.max(SCALE_MIN, Math.min(SCALE_MAX, saved));
  } catch {}

  function applyCharScale(next, showBadge = false, persist = true) {
    charScale = Math.round(Math.max(SCALE_MIN, Math.min(SCALE_MAX, next)) * 100) / 100;
    characterBox.style.setProperty('--clippy-scale', String(charScale));
    if (persist) {
      try { localStorage.setItem(SCALE_KEY, String(charScale)); } catch {}
    }
    if (showBadge) {
      scaleBadge.textContent = `${Math.round(charScale * 100)}%`;
      scaleBadge.hidden = false;
      clearTimeout(scaleBadgeTimer);
      scaleBadgeTimer = setTimeout(() => { scaleBadge.hidden = true; }, 1100);
    }
  }

  async function toggleBalloon() {
    balloonOpen = !balloonOpen;
    syncVisibility();
    if (balloonOpen) {
      playOnce('wave', 2200);
      await ensureProjectsLoaded();
      if (!restoreTried) await restoreConversationOnce();
      else if (!lastAnswer && !busy && viewMode !== 'slash' && viewMode !== 'history') renderWelcome();
      setTimeout(() => qInput.focus(), 60);
    }
  }

  // Pure character sprite + quiet foot capsule: click (without dragging) toggles speech balloon; press-and-drag moves & pins on release
  const characterBox = h('div', {
    class: 'clippy-char',
    title: '单击打开/关闭对话气泡（按住拖动位置，滚轮或右下角可自由缩放）',
    onclick: (e) => {
      if (Date.now() < suppressClickUntil) return;
      if (e.target.closest('.clippy-mini-pill, .clippy-resize')) return;
      e.preventDefault();
      e.stopPropagation();
      toggleBalloon();
    },
  }, spriteImg, resizeGrip, scaleBadge, miniPill);

  applyCharScale(charScale, false, false);

  // Wheel over character freely scales up/down (55% - 260%)
  characterBox.addEventListener('wheel', (e) => {
    if (e.target.closest('.clippy-mini-pill')) return;
    e.preventDefault();
    e.stopPropagation();
    const step = e.deltaY < 0 ? 0.1 : -0.1;
    applyCharScale(charScale + step, true, true);
  }, { passive: false });

  // Corner grip drag to smoothly resize; double-click resets to 100%
  resizeGrip.addEventListener('dblclick', (e) => {
    e.preventDefault();
    e.stopPropagation();
    applyCharScale(1, true, true);
  });
  resizeGrip.addEventListener('pointerdown', (e) => {
    if (e.button != null && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const pid = e.pointerId;
    const startX = e.clientX, startY = e.clientY;
    const startScale = charScale;
    let finished = false;
    try { resizeGrip.setPointerCapture(pid); } catch {}
    const onMove = (ev) => {
      if (ev.pointerId !== pid || finished) return;
      const z = zoom();
      // Dragging outward (down-right or up-left away from anchor) scales smoothly
      const delta = ((ev.clientX - startX) + (ev.clientY - startY)) / (110 * z);
      applyCharScale(startScale + delta, true, false);
    };
    const finish = (ev) => {
      if (finished) return;
      if (ev && ev.pointerId != null && ev.pointerId !== pid) return;
      finished = true;
      resizeGrip.removeEventListener('pointermove', onMove);
      resizeGrip.removeEventListener('pointerup', finish);
      resizeGrip.removeEventListener('pointercancel', finish);
      resizeGrip.removeEventListener('lostpointercapture', finish);
      try { if (resizeGrip.hasPointerCapture(pid)) resizeGrip.releasePointerCapture(pid); } catch {}
      suppressClickUntil = Date.now() + 250;
      applyCharScale(charScale, true, true);
    };
    resizeGrip.addEventListener('pointermove', onMove);
    resizeGrip.addEventListener('pointerup', finish);
    resizeGrip.addEventListener('pointercancel', finish);
    resizeGrip.addEventListener('lostpointercapture', finish);
  });

  const projSelect = h('select', { class: 'field clippy-proj-sel', title: '选择项目', style: 'display:none' });
  projSelect.addEventListener('change', () => {
    const picked = ctx.projects.find((p) => p.id === projSelect.value);
    if (picked) {
      ctx.project = picked.id;
      ctx.projectName = picked.name;
      ctx.dirCount = (picked.directories || []).length;
      resumeLatestForProject(picked.id);
    }
  });

  const scopeSelect = h('select', { class: 'field clippy-scope', title: '检索范围' },
    h('option', { value: 'omni', text: '全域自动' }),
    h('option', { value: 'project', text: '当前项目' }),
    h('option', { value: 'all', text: '跨全部项目' }),
    h('option', { value: 'lit', text: '文献库' }),
    h('option', { value: 'reports', text: '日报与邮件' })
  );
  scopeSelect.value = scope;

  const modelBtn = h('button', {
    class: 'clippy-head-btn',
    type: 'button',
    title: '打开 AI 与额度中心 → 模型设置',
    text: '⚙',
    onclick: () => {
      location.hash = '#ai?tab=models&sec=clippy';
    },
  });
  const closeBtn = h('button', {
    class: 'clippy-head-btn',
    type: 'button',
    title: '收起气泡（单击回形针再次打开）',
    text: '×',
    onclick: () => {
      balloonOpen = false;
      syncVisibility();
    },
  });

  const newChatBtn = h('button', {
    class: 'clippy-head-btn',
    type: 'button',
    title: '新聊天（/new）：当前会话自动保存，可在历史会话里找回',
    text: '＋',
    onclick: () => { if (!busy) startNewChat(); },
  });
  const historyBtn = h('button', {
    class: 'clippy-head-btn',
    type: 'button',
    title: '历史会话（/history）',
    text: '☰',
    onclick: () => { if (!busy) renderHistory(); },
  });

  // Compact top bar inside balloon without any title/name text
  const topBar = h('div', { class: 'clippy-top-bar' }, scopeSelect, projSelect, h('span', { style: 'margin-left:auto' }), newChatBtn, historyBtn, modelBtn, closeBtn);
  const bodyArea = h('div', { class: 'clippy-body' });
  const slashMenuEl = h('div', { class: 'clippy-slash-menu', hidden: true });
  const slashListEl = h('div', { class: 'clippy-slash-list' });
  const slashHeadEl = h('div', {
    class: 'clippy-slash-head',
    text: '↑↓ 选择 · Tab 补全 · Enter 执行 · Esc 关闭',
  });
  slashMenuEl.append(slashHeadEl, slashListEl);

  const qInput = h('input', {
    class: 'field clippy-input',
    type: 'text',
    placeholder: SCOPE_PLACEHOLDERS[scope],
  });
  const askBtn = h('button', {
    class: 'btn go clippy-send',
    type: 'button',
    text: '提问',
    onclick: () => submitQuestion(qInput.value),
  });

  let slashItems = [];
  let slashIdx = 0;
  let slashQueryKey = '';

  function hideSlashHint() {
    slashMenuEl.hidden = true;
    slashItems = [];
    slashIdx = 0;
    slashQueryKey = '';
    slashListEl.replaceChildren();
  }

  function renderSlashRows() {
    slashListEl.replaceChildren(
      ...slashItems.map((item, i) => {
        const row = h('div', {
          class: 'clippy-sl-row' + (i === slashIdx ? ' is-active' : ''),
          dataset: { idx: String(i) },
        },
          h('b', { class: 'clippy-sl-cmd' },
            item.label,
            item.argHint ? h('em', { class: 'clippy-sl-arg', text: ' ' + item.argHint }) : null
          ),
          h('span', { class: 'clippy-sl-desc', text: item.desc || '' }),
          item.tag ? h('i', { class: 'clippy-sl-tag', text: item.tag }) : null
        );
        row.addEventListener('pointerenter', () => {
          if (slashIdx === i) return;
          slashIdx = i;
          for (const [k, el] of [...slashListEl.children].entries()) {
            el.classList.toggle('is-active', k === slashIdx);
          }
        });
        row.addEventListener('pointerdown', (e) => {
          e.preventDefault();
          acceptSlashItem(i, 'enter');
        });
        return row;
      })
    );
    const activeRow = slashListEl.children[slashIdx];
    if (activeRow && typeof activeRow.scrollIntoView === 'function') {
      activeRow.scrollIntoView({ block: 'nearest' });
    }
  }

  function syncSlashHint() {
    const val = qInput.value;
    if (qInput.disabled || !val.replace(/^\s+/, '').startsWith('/')) {
      hideSlashHint();
      return;
    }
    const matches = matchSlashSuggestions(val, ctx);
    if (!matches.length) {
      hideSlashHint();
      return;
    }
    const nextKey = val.trimStart().toLowerCase();
    if (nextKey !== slashQueryKey) {
      slashIdx = 0;
      slashQueryKey = nextKey;
    } else if (slashIdx >= matches.length) {
      slashIdx = 0;
    }
    slashItems = matches;
    slashMenuEl.hidden = false;
    renderSlashRows();
  }

  function acceptSlashItem(index, triggerKey = 'enter') {
    const item = slashItems[index];
    if (!item) return false;

    if (item.kind === 'open-target' && item.target) {
      if (triggerKey === 'tab') {
        qInput.value = item.fillText;
        qInput.setSelectionRange(qInput.value.length, qInput.value.length);
        hideSlashHint();
        qInput.focus();
        return true;
      }
      qInput.value = '';
      hideSlashHint();
      balloonOpen = true;
      syncVisibility();
      viewMode = 'slash';
      if (!busy) playOnce('processing', 1500);
      slashRunner.openDirectTarget(item.target);
      return true;
    }

    if (item.kind === 'scope-target' && item.scopeValue) {
      if (triggerKey === 'tab') {
        qInput.value = item.fillText;
        qInput.setSelectionRange(qInput.value.length, qInput.value.length);
        hideSlashHint();
        qInput.focus();
        return true;
      }
      qInput.value = '';
      hideSlashHint();
      runSlash(`/scope ${item.scopeValue}`);
      return true;
    }

    // Stage 1 command item
    const curTrim = qInput.value.trimStart();
    const hasSpace = curTrim.includes(' ');
    if (triggerKey === 'tab' || (item.takesArg && !hasSpace)) {
      qInput.value = item.cmd + (item.takesArg ? ' ' : '');
      qInput.setSelectionRange(qInput.value.length, qInput.value.length);
      qInput.focus();
      if (item.takesArg) syncSlashHint();
      else hideSlashHint();
      return true;
    }

    const cmdToRun = (hasSpace && curTrim.toLowerCase().startsWith(item.cmd)) ? curTrim.trim() : item.cmd;
    qInput.value = '';
    hideSlashHint();
    runSlash(cmdToRun);
    return true;
  }

  qInput.addEventListener('input', syncSlashHint);
  qInput.addEventListener('click', syncSlashHint);
  qInput.addEventListener('blur', () => {
    setTimeout(() => {
      if (document.activeElement !== qInput) hideSlashHint();
    }, 150);
  });
  qInput.addEventListener('keydown', (e) => {
    if (!slashMenuEl.hidden && !e.isComposing && slashItems.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        slashIdx = (slashIdx + (e.key === 'ArrowDown' ? 1 : slashItems.length - 1)) % slashItems.length;
        renderSlashRows();
        return;
      }
      if (e.key === 'Tab' && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        acceptSlashItem(slashIdx, 'tab');
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        const typed = qInput.value.trim();
        const active = slashItems[slashIdx];
        // If user typed "/open something" and hasn't navigated away from raw text, allow Enter on highlighted stage-2 match!
        if (active) {
          acceptSlashItem(slashIdx, 'enter');
        } else {
          submitQuestion(typed);
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        hideSlashHint();
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submitQuestion(qInput.value);
    }
  });

  function syncScopeUI() {
    scopeSelect.value = scope;
    projSelect.style.display = (scope === 'project' && ctx.projects.length > 0) ? '' : 'none';
    qInput.placeholder = SCOPE_PLACEHOLDERS[scope] || SCOPE_PLACEHOLDERS.omni;
  }

  scopeSelect.addEventListener('change', async () => {
    scope = scopeSelect.value;
    userPickedScope = true;
    if (scope === 'project' && !ctx.projects.length) {
      await ensureProjectsLoaded();
    }
    syncScopeUI();
    if (!busy && viewMode === 'welcome') renderWelcome();
  });

  const inputBar = h('div', { class: 'clippy-input-bar' }, slashMenuEl, qInput, askBtn);
  const balloon = h('div', { class: 'clippy-balloon is-collapsed' }, topBar, bodyArea, inputBar);
  const root = h('div', { class: 'clippy-root' }, balloon, characterBox);

  let pillMonitor = null;

  const slashRunner = createSlashRunner({
    bodyArea,
    getCtx: () => ctx,
    onBack: () => {
      if (lastAnswer) renderAnswer(lastAnswer.res, lastAnswer.q);
      else renderWelcome();
    },
    onAsk: (sampleQ) => submitQuestion(sampleQ),
    onChangeScope: async (nextScope) => {
      scope = nextScope;
      userPickedScope = true;
      if (scope === 'project' && !ctx.projects.length) {
        await ensureProjectsLoaded();
      }
      syncScopeUI();
    },
    onClearHistory: () => {
      startNewChat();
      playOnce('wave', 1800);
    },
    onOpenHistory: () => renderHistory(),
    onQueueSnapshot: (qRes) => {
      if (pillMonitor) pillMonitor.ingestQueueSnapshot(qRes);
    },
  });

  // ── Conversation persistence ────────────────────────────────────────────
  function rememberConversation(id) {
    try {
      if (id) localStorage.setItem(CONV_KEY, id);
      else localStorage.removeItem(CONV_KEY);
    } catch {}
  }

  function showLatestOrWelcome() {
    if (busy || !balloonOpen || viewMode === 'slash') return;
    if (lastAnswer) renderAnswer(lastAnswer.res, lastAnswer.q, lastAnswer.idx);
    else renderWelcome();
  }

  function adoptConversation(conv, { fresh = false } = {}) {
    conversation = {
      id: conv.id,
      title: conv.title || '',
      project: conv.project || '',
      scope: conv.scope || 'omni',
      turns: (Array.isArray(conv.turns) ? conv.turns : []).map((t) => ({ q: t.q || '', item: t.item || {}, fresh })),
    };
    const n = conversation.turns.length;
    lastAnswer = n ? { q: conversation.turns[n - 1].q, res: conversation.turns[n - 1].item, idx: n - 1 } : null;
    trailExpanded = false;
    rememberConversation(conversation.id);
  }

  function startNewChat({ render = true } = {}) {
    convSeq++;
    conversation = null;
    lastAnswer = null;
    trailExpanded = false;
    rememberConversation('');
    if (render && !busy) renderWelcome();
  }

  async function fetchConversation(id) {
    const r = await getJson('/api/research/assistant/conversation?id=' + encodeURIComponent(id), null);
    return r && r.ok && r.item ? r.item : null;
  }

  // Bring scope / project selectors in line with a conversation the user explicitly opened.
  function applyConversationContext(conv) {
    if (conv.scope && SCOPE_LABELS[conv.scope]) {
      scope = conv.scope;
      userPickedScope = true;
    }
    const proj = conv.project ? ctx.projects.find((p) => p.id === conv.project) : null;
    if (proj) {
      ctx.project = proj.id;
      ctx.projectName = proj.name;
      ctx.dirCount = (proj.directories || []).length;
    }
    syncProjectSelect();
  }

  async function openConversation(id) {
    const seq = ++convSeq;
    const conv = await fetchConversation(id);
    if (seq !== convSeq) return;
    if (!conv) {
      playOnce('alert', 2000);
      renderHistory('该会话不存在或已被删除');
      return;
    }
    adoptConversation(conv);
    applyConversationContext(conv);
    playOnce('explain', 1800);
    showLatestOrWelcome();
  }

  // Switching project picks up that project's most recent conversation, or starts a new one.
  async function resumeLatestForProject(projectId) {
    if (conversation && conversation.project === (projectId || '')) return;
    const seq = ++convSeq;
    if (!projectId) {
      startNewChat({ render: false });
      showLatestOrWelcome();
      return;
    }
    const r = await getJson('/api/research/assistant/conversations?limit=1&project=' + encodeURIComponent(projectId), null);
    if (seq !== convSeq) return;
    const latest = r && r.ok && r.items && r.items[0];
    const conv = latest ? await fetchConversation(latest.id) : null;
    if (seq !== convSeq) return;
    if (conv) adoptConversation(conv);
    else { conversation = null; lastAnswer = null; rememberConversation(''); }
    showLatestOrWelcome();
  }

  // First open after a page load: continue the conversation this browser was last in.
  async function restoreConversationOnce() {
    restoreTried = true;
    let id = '';
    try { id = localStorage.getItem(CONV_KEY) || ''; } catch {}
    const seq = ++convSeq;
    const conv = id ? await fetchConversation(id) : null;
    if (seq !== convSeq) { showLatestOrWelcome(); return; }
    if (!conv) {
      rememberConversation('');
      if (ctx.project) await resumeLatestForProject(ctx.project);
      else showLatestOrWelcome();
      return;
    }
    // A page bound to another project wins over the remembered conversation.
    if (ctx.project && conv.project && conv.project !== ctx.project) {
      await resumeLatestForProject(ctx.project);
      return;
    }
    adoptConversation(conv);
    if (conv.scope && SCOPE_LABELS[conv.scope] && !userPickedScope) {
      scope = conv.scope;
      syncScopeUI();
    }
    showLatestOrWelcome();
  }

  async function deleteConversation(id) {
    const r = await post('/api/research/assistant/conversation/delete', { id });
    if (!r.ok) return renderHistory(r.msg || '删除失败');
    if (conversation && conversation.id === id) startNewChat({ render: false });
    renderHistory();
  }

  async function renderHistory(notice = '') {
    viewMode = 'history';
    balloonOpen = true;
    syncVisibility();
    hideSlashHint();
    const head = h('div', { class: 'clippy-q-echo' },
      h('span', { text: '历史会话' }),
      h('span', { class: 'clippy-q-actions' },
        h('button', { class: 'clippy-back-btn', type: 'button', text: '＋ 新聊天', onclick: () => startNewChat() }),
        h('button', { class: 'clippy-back-btn', type: 'button', text: '返回', onclick: () => { viewMode = 'welcome'; showLatestOrWelcome(); } })
      )
    );
    bodyArea.replaceChildren(head, h('p', { class: 'clippy-muted-note', text: '正在读取…' }));
    const r = await getJson('/api/research/assistant/conversations?limit=40', null);
    if (viewMode !== 'history') return;
    const items = r && r.ok && Array.isArray(r.items) ? r.items : [];
    const projName = (id) => (ctx.projects.find((p) => p.id === id) || {}).name || id;
    const rows = items.map((s) => {
      const where = s.project ? '项目 · ' + projName(s.project) : (SCOPE_LABELS[s.scope] || '全域');
      const isCur = conversation && conversation.id === s.id;
      return h('div', { class: 'clippy-hist-row' + (isCur ? ' is-current' : '') },
        h('button', {
          class: 'clippy-hist-open',
          type: 'button',
          title: s.lastQ ? '最近一问：' + s.lastQ : '',
          onclick: () => openConversation(s.id),
        },
          h('span', { class: 'clippy-hist-title', text: (isCur ? '● ' : '') + (s.title || '（无标题）') }),
          h('span', { class: 'clippy-hist-meta', text: `${where} · ${s.turns} 轮 · ${relTime(s.updated)}` }),
          s.lastHeadline ? h('span', { class: 'clippy-hist-last', text: s.lastHeadline }) : null
        ),
        h('button', {
          class: 'clippy-hist-del',
          type: 'button',
          title: '删除这个会话',
          text: '🗑',
          onclick: () => { if (confirm(`删除会话「${s.title || '无标题'}」？删除后无法恢复。`)) deleteConversation(s.id); },
        })
      );
    });
    bodyArea.replaceChildren(...[
      head,
      notice ? h('div', { class: 'clippy-err', text: notice }) : null,
      rows.length
        ? h('div', { class: 'clippy-hist-list' }, ...rows)
        : h('p', { class: 'clippy-muted-note', text: r ? '还没有保存的会话。提问后会自动保存在这里，刷新页面或换电脑也能接着聊。' : '历史会话读取失败，请稍后重试。' }),
    ].filter(Boolean));
  }

  async function runSlash(rawCmd) {
    const cmd = String(rawCmd || '/help').trim();
    balloonOpen = true;
    syncVisibility();
    hideSlashHint();
    viewMode = 'slash';
    if (!busy) playOnce('processing', 1500);
    await slashRunner.run(cmd);
  }

  pillMonitor = createMiniPillMonitor({
    miniPill,
    root,
    getCtx: () => ctx,
    onRunSlash: (cmd) => runSlash(cmd),
    onOpenWelcome: async () => {
      balloonOpen = true;
      syncVisibility();
      playOnce('wave', 2000);
      await ensureProjectsLoaded();
      renderWelcome();
    },
  });

  // Draggable via characterBox or topBar: press-and-drag moves & pins immediately on release;
  // releasing without dragging on characterBox toggles the balloon.
  function makeDraggable(handle, onTap = null) {
    handle.addEventListener('dragstart', (e) => e.preventDefault());
    handle.addEventListener('pointerdown', (e) => {
      if (e.button != null && e.button !== 0) return;
      if (e.target.closest('button, input, select, a, .clippy-mini-pill, .clippy-resize')) return;
      e.preventDefault();
      const pid = e.pointerId;
      let moved = false;
      let finished = false;
      const startX = e.clientX, startY = e.clientY;
      const cs = getComputedStyle(root);
      const origRight = parseFloat(cs.right) || 0;
      const origBottom = parseFloat(cs.bottom) || 0;
      try { handle.setPointerCapture(pid); } catch {}

      const onMove = (ev) => {
        if (ev.pointerId !== pid || finished) return;
        const dx = ev.clientX - startX, dy = ev.clientY - startY;
        if (!moved && Math.hypot(dx, dy) > 4) moved = true;
        if (!moved) return;
        const z = zoom();
        const maxR = Math.max(8, window.innerWidth / z - 130);
        const maxB = Math.max(34, window.innerHeight / z - 110);
        const nextRight = Math.max(8, Math.min(maxR, origRight - dx / z));
        const nextBottom = Math.max(34, Math.min(maxB, origBottom - dy / z));
        root.style.right = Math.round(nextRight) + 'px';
        root.style.bottom = Math.round(nextBottom) + 'px';
      };

      const finish = (ev, cancelled = false) => {
        if (finished) return;
        if (ev && ev.pointerId != null && ev.pointerId !== pid) return;
        finished = true;
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onCancel);
        handle.removeEventListener('lostpointercapture', onCancel);
        window.removeEventListener('blur', onBlur);
        try { if (handle.hasPointerCapture(pid)) handle.releasePointerCapture(pid); } catch {}
        suppressClickUntil = Date.now() + 300;
        if (!cancelled && !moved && typeof onTap === 'function') onTap();
      };
      const onUp = (ev) => finish(ev, false);
      const onCancel = (ev) => finish(ev, true);
      const onBlur = () => finish(null, true);

      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onCancel);
      handle.addEventListener('lostpointercapture', onCancel);
      window.addEventListener('blur', onBlur);
    });
  }
  makeDraggable(topBar);
  makeDraggable(characterBox, toggleBalloon);

  function setSprite(name) {
    const url = SPRITES[name] || SPRITES.rest;
    spriteImg.src = name === 'rest' ? url : `${url}?t=${Date.now() % 100000}`;
  }

  function playOnce(name, durationMs = 2400) {
    clearTimeout(animTimer);
    setSprite(name);
    animTimer = setTimeout(() => {
      if (!busy) setSprite('rest');
    }, durationMs);
  }

  function startIdleLoop() {
    if (idleTimer) return;
    idleTimer = setInterval(() => {
      if (busy || !document.body.contains(root)) return;
      const pick = IDLE_POOL[Math.floor(Math.random() * IDLE_POOL.length)];
      playOnce(pick, 2500);
    }, 20000);
  }

  function clampIntoViewport() {
    if (!document.body.contains(root) || !root.style.right) return;
    const z = zoom();
    const vw = window.innerWidth / z;
    const vh = window.innerHeight / z;
    const minRight = 8;
    const maxR = Math.max(8, vw - (balloonOpen ? Math.min(418, vw - 8) : 130));
    const curR = parseFloat(root.style.right);
    if (Number.isFinite(curR)) {
      root.style.right = Math.round(Math.max(minRight, Math.min(maxR, curR))) + 'px';
    }
    const curB = parseFloat(root.style.bottom);
    if (Number.isFinite(curB)) {
      const openNeedH = balloonOpen ? Math.min(vh - 42, (balloon.offsetHeight || 320) + 96) : 110;
      const maxB = Math.max(34, vh - openNeedH);
      root.style.bottom = Math.round(Math.max(34, Math.min(maxB, curB))) + 'px';
    }
  }
  window.addEventListener('resize', clampIntoViewport);

  function syncVisibility() {
    balloon.classList.toggle('is-collapsed', !balloonOpen);
    if (balloonOpen) requestAnimationFrame(clampIntoViewport);
  }

  function syncProjectSelect() {
    if (!ctx.projects.length) {
      projSelect.replaceChildren();
      syncScopeUI();
      return;
    }
    projSelect.replaceChildren(
      ...ctx.projects.map((p) => h('option', {
        value: p.id,
        text: `${p.name} (${(p.directories || []).length})`,
      }))
    );
    if (ctx.project) projSelect.value = ctx.project;
    syncScopeUI();
  }

  async function ensureProjectsLoaded() {
    if (ctx.projects.length && ctx.project) {
      syncProjectSelect();
      return;
    }
    try {
      const r = await (await fetch('/api/research/review/projects')).json();
      if (r && r.ok && Array.isArray(r.items) && r.items.length) {
        ctx.projects = r.items;
        if (!ctx.project) {
          const def = r.items.find((x) => /cem_po/i.test(x.name)) || r.items[0];
          ctx.project = def.id;
          ctx.projectName = def.name;
          ctx.dirCount = (def.directories || []).length;
        }
        syncProjectSelect();
      }
    } catch {}
  }

  async function jumpToDir(machine, dirPath) {
    if (typeof ctx.onJumpToDir === 'function') {
      ctx.onJumpToDir(machine, dirPath);
      return;
    }
    try {
      const pm = await import('./projects.js');
      pm.open(ctx.project);
      setTimeout(() => {
        if (typeof ctx.onJumpToDir === 'function') ctx.onJumpToDir(machine, dirPath);
      }, 600);
    } catch {}
  }

  async function showEvidence(ev) {
    if (typeof ctx.onShowEvidence === 'function') {
      ctx.onShowEvidence(ev);
      return;
    }
    try {
      const pId = ev.project || ctx.project;
      const r = await (await fetch('/api/research/evidence?project=' + encodeURIComponent(pId) + '&id=' + encodeURIComponent(ev.event_id))).json();
      if (!r || !r.ok) return;
      const e = r.item;
      const dlg = h('dialog', { class: 'pr-evidence' },
        h('b', { text: e.machine + ' · ' + e.cwd }),
        h('p', { text: '会话 ' + e.session + ' · 记录 ' + e.line }),
        h('blockquote', { text: ev.quote }),
        h('pre', { text: e.text }),
        h('div', { class: 'pr-toolbar', style: 'margin-top:8px;justify-content:flex-end' },
          e.machine && e.session ? h('button', {
            class: 'btn go',
            type: 'button',
            text: '💬 在糖糖看板打开该会话',
            onclick: () => {
              dlg.close();
              import('./dashboard.js').then((m) => m.openSession(e.machine, e.session)).catch(() => {});
            },
          }) : null,
          h('button', { class: 'btn', type: 'button', text: '关闭', onclick: () => dlg.close() })
        )
      );
      dlg.addEventListener('close', () => dlg.remove());
      document.body.append(dlg);
      dlg.showModal();
    } catch {}
  }

  function welcomeConfigForScope() {
    if (scope === 'project') {
      return {
        greet: `已连接「${ctx.projectName || '当前项目'}」的结构化目录总结、课题主线、项目记忆与对话原文。你想查什么功能、结果或目录位置？`,
        starters: [
          '有没有做过 FDTD 对称面或共形网格加速？结果如何、在哪个目录？',
          '当前项目各求解器或网格方案有哪些已明确的适用边界与限制？',
          '查一下全量 npz 落盘和表面电流存储是在哪台电脑哪个分支做的？',
          '目前各工作树还有哪些未决问题和下一步计划？',
        ],
      };
    }
    if (scope === 'all') {
      return {
        greet: '已开启跨全部项目检索：联合扫描所有项目的目录总结、代码分支、实验指标与历史对话记录。',
        starters: [
          '跨全部项目查一下 CuPy 向量化电磁求解器分布在哪些机器和目录？',
          '对比各项目里离散 PO、Gauss-Ribbon 与解析积分方案的精度和耗时',
          '目前哪些协同工作树还有待合并改动或未决问题？',
        ],
      };
    }
    if (scope === 'lit') {
      return {
        greet: '已连接群晖 Zotero 文献库与深读卡片：支持方法定量对比、假设核查与 PDF 原文页码定位。',
        starters: [
          '文献库里关于物理光学阴影边界或双三次曲面高频积分有哪些误差指标与页码？',
          '对比文献库中快速多极子与矩量法加速方案的适用电尺寸边界',
          '查找隐身气动/电磁耦合优化相关论文，定位关键目标函数所在页码',
        ],
      };
    }
    if (scope === 'reports') {
      return {
        greet: '已连接工作日报、周报与群晖邮件箱：可回溯近期每日进展、遗留待办与外部邮件通知。',
        starters: [
          '汇总最近一周工作日报里的核心进展与尚未闭环的遗留事项',
          '查一下最近有没有超算账号、审稿结果或服务器通知相关的邮件？',
          '前几天在 dell97 和本机分别推进了哪些实验与代码重构？',
        ],
      };
    }
    // omni
    return {
      greet: '全域助手已就绪：联合检索项目、文献、日报邮件与长期记忆，也可生成待办/记忆/算力预览卡。输入 / 呼出指令菜单（/gpu · /quota · /todo · /open · /scope）。',
      starters: [
        '总结最近三天日报进展，并把未完成的遗留项生成重要计划预览卡',
        '结合文献库与项目实验，高频渐近积分在非多项式曲面上有哪些已知限制与页码依据？',
        '查一下哪台算力机有 GPU 求解环境，帮我准备提交一次扫频验证作业',
        '检索关于全量 npz 保存规范的长期记忆、邮件与所在代码目录',
      ],
    };
  }

  function renderWelcome() {
    viewMode = 'welcome';
    syncScopeUI();
    const { greet, starters } = welcomeConfigForScope();
    const n = conversation ? conversation.turns.length : 0;
    bodyArea.replaceChildren(...[
      n ? h('div', { class: 'clippy-conv-strip' },
        h('span', { class: 'clippy-conv-strip-text', text: `当前会话「${conversation.title || '无标题'}」· ${n} 轮 · 继续提问会接上上下文` }),
        h('span', { class: 'clippy-q-actions' },
          h('button', {
            class: 'clippy-back-btn',
            type: 'button',
            text: '看回答',
            onclick: () => {
              const last = conversation.turns[n - 1];
              lastAnswer = { q: last.q, res: last.item, idx: n - 1 };
              renderAnswer(last.item, last.q, n - 1);
            },
          }),
          h('button', { class: 'clippy-back-btn', type: 'button', text: '＋ 新聊天', onclick: () => startNewChat() })
        )
      ) : null,
      ctx.changedCount > 0 && typeof ctx.onUpdateOverview === 'function' ? h('button', {
        class: 'clippy-update-alert',
        type: 'button',
        text: `检测到 ${ctx.changedCount} 个目录有新对话，点此一键同步项目总览`,
        onclick: () => ctx.onUpdateOverview(),
      }) : null,
      h('p', { class: 'clippy-greet', text: greet }),
      h('div', { class: 'clippy-starters' },
        ...starters.map((q) => h('button', {
          class: 'clippy-chip',
          type: 'button',
          text: '▸ ' + q,
          onclick: () => submitQuestion(q),
        }))
      ),
    ].filter(Boolean));
  }

  function renderPapersSection(res) {
    const papers = normalizePapers(res);
    if (!papers.length) return null;
    return h('div', { class: 'clippy-sec' },
      h('b', { text: '文献依据与页码定位：' }),
      ...papers.map((p) => {
        const pageNum = p.page || 1;
        const targetKey = p.citekey || p.zoteroKey;
        return h('div', { class: 'clippy-paper-card' },
          h('div', { class: 'clippy-paper-top' },
            targetKey ? h('code', { class: 'clippy-citekey', text: `[${targetKey}]` }) : null,
            h('span', { class: 'clippy-paper-title', text: p.title }),
            p.year ? h('span', { class: 'clippy-muted-note', text: `(${p.year})` }) : null,
            h('span', { class: 'clippy-page-badge', text: `p.${pageNum}` })
          ),
          p.note ? h('div', { class: 'clippy-paper-note', text: p.note }) : null,
          h('div', { class: 'clippy-loc-btns' },
            p.zoteroKey ? h('button', {
              class: 'btn go',
              type: 'button',
              text: `📖 PDF 深读 (第 ${pageNum} 页)`,
              onclick: () => import('./lit-reader.js').then((m) => m.openReader(p.zoteroKey, pageNum)).catch(() => {}),
            }) : null,
            targetKey ? h('button', {
              class: 'btn',
              type: 'button',
              text: '在文献库查看',
              onclick: () => import('../router.js').then((r) => r.navigate(
                '#lit?citekey=' + encodeURIComponent(targetKey)
              )).catch(() => {}),
            }) : null
          )
        );
      })
    );
  }

  function renderRefsSection(res) {
    const refs = Array.isArray(res && res.refs) ? res.refs.filter((x) => x && typeof x === 'object') : [];
    if (!refs.length) return null;
    return h('div', { class: 'clippy-sec' },
      h('b', { text: '关联日报 · 邮件 · 会话：' }),
      ...refs.map((ref) => {
        const kind = String(ref.kind || ref.type || 'report').toLowerCase();
        const tag = kind === 'mail' ? '[邮件]' : kind === 'session' ? '[历史会话]' : '[日报/周报]';
        const btnLabel = kind === 'mail' ? '打开邮件 →' : kind === 'session' ? '打开会话 →' : '打开日报 →';
        const snippet = ref.note || ref.snippet || '';
        return h('div', { class: 'clippy-ref-card' },
          h('div', { class: 'clippy-ref-top' },
            h('span', { class: 'clippy-badge', text: tag }),
            h('b', { text: ref.title || ref.id || '' }),
            ref.date ? h('span', { class: 'clippy-muted-note', text: String(ref.date) }) : null
          ),
          snippet ? h('div', { class: 'clippy-ref-note', text: snippet }) : null,
          h('div', { class: 'clippy-loc-btns' },
            h('button', {
              class: 'btn',
              type: 'button',
              text: btnLabel,
              onclick: () => {
                if (kind === 'mail') {
                  import('../router.js').then((r) => r.navigate('#mail=' + encodeURIComponent(ref.id || ''))).catch(() => {});
                } else if (kind === 'session') {
                  import('./dashboard.js').then((m) => {
                    const [mc, sid] = String(ref.id || '').split('|');
                    m.openSession(ref.machine || mc, ref.session || sid);
                  }).catch(() => {});
                } else {
                  import('../router.js').then((r) => r.navigate('#report=' + encodeURIComponent(ref.id || ref.date || ''))).catch(() => {});
                }
              },
            })
          )
        );
      })
    );
  }

  // Earlier turns of the active conversation, newest last; click to view that turn.
  function renderTrail(idx) {
    const turns = conversation ? conversation.turns : [];
    if (turns.length < 2) return null;
    const start = trailExpanded ? 0 : Math.max(0, turns.length - TRAIL_COLLAPSED);
    return h('div', { class: 'clippy-trail' },
      h('div', { class: 'clippy-trail-head' },
        h('span', { text: `本会话共 ${turns.length} 轮` }),
        start > 0 ? h('button', {
          class: 'clippy-trail-more',
          type: 'button',
          text: `展开更早的 ${start} 轮`,
          onclick: () => { trailExpanded = true; renderAnswer(lastAnswer.res, lastAnswer.q, lastAnswer.idx); },
        }) : null
      ),
      ...turns.slice(start).map((t, k) => {
        const i = start + k;
        return h('button', {
          class: 'clippy-trail-row' + (i === idx ? ' is-active' : ''),
          type: 'button',
          title: t.q,
          onclick: () => {
            lastAnswer = { q: t.q, res: t.item, idx: i };
            renderAnswer(t.item, t.q, i);
          },
        },
          h('span', { class: 'clippy-trail-n', text: String(i + 1) }),
          h('span', { class: 'clippy-trail-q', text: t.q }),
          t.item && t.item.headline ? h('span', { class: 'clippy-trail-a', text: '→ ' + t.item.headline }) : null
        );
      })
    );
  }

  function renderAnswer(res, askedQ, idx = lastAnswer ? lastAnswer.idx : -1) {
    viewMode = 'answer';
    const locs = Array.isArray(res.locations) ? res.locations : [];
    const metrics = Array.isArray(res.key_results) ? res.key_results : [];
    const evs = Array.isArray(res.evidence) ? res.evidence : [];
    const followUps = Array.isArray(res.follow_ups) ? res.follow_ups : [];
    const turn = conversation && idx >= 0 ? conversation.turns[idx] : null;
    // Restored turns came from storage: re-offering their confirm cards could double-run an old action.
    const stale = !!(turn && !turn.fresh);
    const actions = Array.isArray(res.actions) && !stale ? res.actions : [];
    const hiddenActions = stale && Array.isArray(res.actions) ? res.actions.length : 0;
    const total = conversation ? conversation.turns.length : 0;

    bodyArea.replaceChildren(...[
      renderTrail(idx),
      h('div', { class: 'clippy-q-echo' },
        h('span', { text: (total > 1 && idx >= 0 ? `第 ${idx + 1} 轮 · ` : '') + '问：' + askedQ }),
        h('button', {
          class: 'clippy-back-btn',
          type: 'button',
          text: '返回',
          onclick: () => {
            lastAnswer = null;
            renderWelcome();
          },
        })
      ),
      res.headline ? h('div', { class: 'clippy-headline', text: res.headline }) : null,
      res.answer ? h('p', { class: 'clippy-ans-text', text: res.answer }) : null,
      metrics.length ? h('div', { class: 'clippy-sec' },
        h('b', { text: '关键结果与指标：' }),
        h('ul', { class: 'clippy-list' }, ...metrics.map((m) => h('li', { text: m })))
      ) : null,
      locs.length ? h('div', { class: 'clippy-sec' },
        h('b', { text: '所在电脑与目录位置：' }),
        ...locs.map((loc) => h('div', { class: 'clippy-loc-card' },
          h('div', { class: 'clippy-loc-top' },
            h('code', { text: `${loc.machine} : ${loc.path}` }),
            loc.branch ? h('span', { class: 'clippy-branch', text: `[${loc.branch}]` }) : null
          ),
          loc.role ? h('div', { class: 'clippy-loc-role', text: loc.role }) : null,
          loc.files && loc.files.length ? h('div', { class: 'clippy-loc-files', text: '涉及文件/产物：' + loc.files.join('、') }) : null,
          h('div', { class: 'clippy-loc-btns' },
            h('button', {
              class: 'btn',
              type: 'button',
              text: '定位到拓扑图节点',
              onclick: () => jumpToDir(loc.machine, loc.path),
            }),
            h('button', {
              class: 'btn',
              type: 'button',
              text: '打开目录',
              onclick: () => openExplorer(loc.machine, loc.path),
            })
          )
        ))
      ) : null,
      renderPapersSection(res),
      renderRefsSection(res),
      renderActionCards(actions, { getCtx: () => ctx }),
      hiddenActions ? h('p', { class: 'clippy-muted-note', text: `这一轮有 ${hiddenActions} 张历史动作预览卡，恢复会话时已隐藏，避免重复执行；如需执行请重新提问。` }) : null,
      evs.length ? h('div', { class: 'clippy-sec' },
        h('b', { text: '原文对话依据：' }),
        h('div', { class: 'clippy-ev-list' },
          ...evs.map((ev) => h('div', { class: 'clippy-ev-item' },
            h('span', { class: 'clippy-ev-quote', text: `“${String(ev.quote || '').slice(0, 110)}…”` }),
            ev.event_id ? h('button', {
              class: 'btn',
              type: 'button',
              text: '查看原文',
              onclick: () => showEvidence(ev),
            }) : null
          ))
        )
      ) : null,
      followUps.length ? h('div', { class: 'clippy-sec' },
        h('b', { text: '继续追问：' }),
        h('div', { class: 'clippy-starters' },
          ...followUps.map((fq) => h('button', {
            class: 'clippy-chip',
            type: 'button',
            text: '▸ ' + fq,
            onclick: () => submitQuestion(fq),
          }))
        )
      ) : null,
    ].filter(Boolean));
  }

  async function submitQuestion(rawQ) {
    const q = String(rawQ || '').trim();
    if (!q) return;
    if (q.startsWith('/')) {
      qInput.value = '';
      hideSlashHint();
      await runSlash(q);
      return;
    }
    if (busy) return;

    busy = true;
    askBtn.disabled = true;
    qInput.value = '';
    hideSlashHint();
    balloonOpen = true;
    syncVisibility();
    viewMode = 'loading';
    clearTimeout(animTimer);
    setSprite('searching');
    const thinkSwitch = setTimeout(() => { if (busy) setSprite('thinking'); }, 3200);

    await ensureProjectsLoaded();
    const effectiveScope = (scope === 'project' && !ctx.project) ? 'omni' : scope;
    const loadingTitle = SCOPE_LOADING_LABELS[effectiveScope]
      || `正在检索「${ctx.projectName || '当前项目'}」的结构化总结、记忆与对话原文…`;

    bodyArea.replaceChildren(
      h('div', { class: 'clippy-loading' },
        h('b', { text: loadingTitle }),
        h('p', { class: 'clippy-muted-note', text: '问题：' + q })
      )
    );
    try {
      const r = await post('/api/research/assistant', {
        project: ctx.project || '',
        question: q,
        scope: effectiveScope,
        conversationId: conversation ? conversation.id : '',
      });
      clearTimeout(thinkSwitch);
      busy = false;
      askBtn.disabled = false;
      if (!r.ok || !r.item) {
        playOnce('alert', 3000);
        bodyArea.replaceChildren(
          h('div', { class: 'clippy-err', text: r.msg || '查询失败，请稍后重试' }),
          h('button', {
            class: 'btn',
            type: 'button',
            text: '返回',
            onclick: () => (lastAnswer ? renderAnswer(lastAnswer.res, lastAnswer.q) : renderWelcome()),
          })
        );
        return;
      }
      const item = r.item;
      const meta = r.conversation || null;
      // The server answers into the same conversation, or into a fresh one if ours was deleted elsewhere.
      if (meta && (!conversation || conversation.id !== meta.id)) {
        conversation = { id: meta.id, title: meta.title || q.slice(0, 40), project: meta.project || '', scope: meta.scope || effectiveScope, turns: [] };
        trailExpanded = false;
      }
      if (conversation) {
        conversation.turns.push({ q, item, fresh: true });
        if (meta) Object.assign(conversation, { title: meta.title || conversation.title, project: meta.project || '', scope: meta.scope || conversation.scope });
        rememberConversation(conversation.id);
      }
      convSeq++;
      const idx = conversation ? conversation.turns.length - 1 : -1;
      lastAnswer = { q, res: item, idx };
      renderAnswer(item, q, idx);
      playOnce(item.mood || 'explain', 3500);
    } catch {
      clearTimeout(thinkSwitch);
      busy = false;
      askBtn.disabled = false;
      playOnce('alert', 3000);
      bodyArea.replaceChildren(
        h('div', { class: 'clippy-err', text: '网络请求失败' }),
        h('button', { class: 'btn', type: 'button', text: '返回', onclick: () => renderWelcome() })
      );
    }
  }

  function mountDesktop() {
    if (!document.body.contains(root)) {
      document.body.append(root);
      syncVisibility();
      syncScopeUI();
      startIdleLoop();
      pillMonitor.start();
    }
  }

  function bindContext(next = {}) {
    const prevProject = ctx.project;
    ctx = { ...ctx, ...next };
    if (next && next.project && !userPickedScope) {
      scope = 'project';
    }
    syncProjectSelect();
    pillMonitor.refresh();
    if (prevProject !== ctx.project && ctx.project) {
      // Before the first open, restoreConversationOnce() handles the bound project itself.
      if (restoreTried) resumeLatestForProject(ctx.project);
    } else if (balloonOpen && !busy && viewMode === 'welcome') {
      renderWelcome();
    }
  }

  return {
    root,
    mountDesktop,
    bindContext,
    ask: submitQuestion,
    runSlash,
    setCue: (cue) => pillMonitor.setCue(cue),
    playOnce,
  };
}

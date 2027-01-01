// Board & Shared Tasks tab for AmeMesh Projects (used by projects.js).
import { h, ago } from '../util.js';
import * as mesh from '../mesh.js';
import { askText } from '../dialog.js';
import { TASK_STATUSES, BOARD_KINDS, BOARD_KIND_LABELS, renderPostBody, formatAuditMessage } from './proj-const.js';
import { openTaskEditDialog } from './proj-roadmap.js';
import * as dashboard from './dashboard.js';
import { openFile as openViewerFile } from './viewer.js';
import { openPath as openExplorerPath } from './explorer.js';

export function openNewTaskDialog(proj, { say }) {
  return openTaskEditDialog(proj, null, { say });
}

// 两级联邦：服务端在父课题总黑板发的乒乓熔断系统帖与子局结项简报（文案见 swarm.js postBoard / topology.js setProjectStatus）
const BREAKER_RE = /兄弟子局协同已达轮次上限/;
const MISSION_DONE_RE = /子局「([^」]+)」已结项/;

export function createBoardTab(proj, { say, boardDrafts, onSelectProject }) {
  let curProj = proj;
  let entries = [];
  let activeChannel = 'main';
  let filterKind = 'all';
  let filterQuery = '';
  let loadedSeq = -1;
  let loading = false;
  let loadToken = 0;
  let destroyed = false;
  let pendingSeq = null;
  let historyOpen = false;
  let lastDecisionsSig = '';
  const decisionDrafts = new Map(); // decId -> { optionId, reply }

  const decisionBarEl = h('div', { class: 'pm-dec-strip', hidden: true });
  const taskStripEl = h('div', { class: 'pm-task-strip' });
  const channelBarEl = h('div', { class: 'pm-channel-bar' });
  const kindSel = h('select', { class: 'field pm-board-kind' },
    ...BOARD_KINDS.map(([val, lbl]) => h('option', { value: val, text: lbl }))
  );
  const searchIn = h('input', {
    class: 'field pm-board-search',
    type: 'search',
    placeholder: '按关键词、作者或 #楼层筛选…',
  });
  const refreshBtn = h('button', { class: 'btn', type: 'button', text: '刷新' });
  let filterLane = 'all'; // a post's lane is derived server-side from its author / addressed node (mesh/swarm/lanes.js)
  const laneSel = h('select', { class: 'field pm-board-kind', hidden: true });
  const laneName = (id) => ((curProj.tracks || []).find((t) => t.id === id) || {}).name || id;
  function renderLaneFilter(p) {
    const lanes = (p.tracks || []).filter((t) => t && t.visual);
    if (filterLane !== 'all' && !lanes.some((t) => t.id === filterLane)) filterLane = 'all';
    laneSel.hidden = !lanes.length;
    laneSel.replaceChildren(h('option', { value: 'all', text: '全部分支' }),
      ...lanes.map((t) => h('option', { value: t.id, text: `↳ ${t.name || t.id}`, selected: t.id === filterLane })));
  }
  const filterBarEl = h('div', { class: 'pm-board-filter' },
    h('span', { class: 'pm-sec-title', text: '共享黑板流' }),
    kindSel,
    laneSel,
    searchIn,
    refreshBtn
  );
  const feedEl = h('div', { class: 'pm-board-feed' });
  const mentionBarEl = h('div', { class: 'pm-mention-bar' });
  const draftTa = h('textarea', {
    class: 'field pm-composer-ta',
    rows: 3,
    placeholder: '以人类管理员身份向黑板发帖（可用 @节点别名 唤醒，#楼层 引用上下文，Ctrl+Enter 发送）…',
  });
  draftTa.value = boardDrafts.get(proj.id) || '';
  const sendBtn = h('button', { class: 'btn go', type: 'button', text: '发送到黑板' });
  const composerEl = h('div', { class: 'pm-composer' },
    mentionBarEl,
    h('div', { class: 'pm-composer-row' }, draftTa, sendBtn)
  );
  const breakerBarEl = h('div', { class: 'pm-breaker-bar', hidden: true });
  const rootEl = h('div', { class: 'pm-board-wrap' }, decisionBarEl, breakerBarEl, taskStripEl, channelBarEl, filterBarEl, feedEl, composerEl);

  const childMissions = (p) => (p && !p.parentId ? mesh.list().filter((x) => x && x.parentId === p.id) : []);
  const openMission = (id) => { if (id && typeof onSelectProject === 'function') onSelectProject(id); };

  // 父课题某频道的兄弟子局乒乓熔断处于暂停时，在黑板顶部常驻提示
  function renderBreakerBar(p) {
    const state = (p && p.siblingRoundState) || {};
    const max = Number(p && p.maxSiblingRounds) || 6;
    const paused = Object.entries(state).filter(([, s]) => s && s.paused);
    breakerBarEl.hidden = !paused.length;
    if (!paused.length) { breakerBarEl.replaceChildren(); return; }
    breakerBarEl.replaceChildren(
      h('span', { class: 'pm-breaker-ico', text: '⛔' }),
      h('b', { text: '兄弟子局乒乓熔断' }),
      h('span', {
        class: 'pm-breaker-txt',
        text: `${paused.map(([ch, s]) => `#${ch} 已交替 ${s.count || max}/${max} 次`).join('，')}；子局之间暂停互相唤醒（发帖仍留痕）。总 Master 或你在此发帖拍板后自动解除。`,
      })
    );
  }

  function flashEl(el) {
    if (!el) return;
    const run = () => {
      try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch {}
      el.classList.remove('flash');
      void el.offsetWidth;
      el.classList.add('flash');
      setTimeout(() => el.classList.remove('flash'), 1800);
    };
    if (el.isConnected) run();
    else requestAnimationFrame(run);
  }

  function findById(id) {
    return rootEl.querySelector(`[id="${CSS.escape(id)}"]`) || document.getElementById(id);
  }

  function jumpToTask(taskId) {
    const el = findById(`task-card-${taskId}`);
    if (!el) {
      say(`未在当前任务板中找到 [${taskId}]`);
      return;
    }
    flashEl(el);
  }

  function jumpToDecision(decId) {
    if (!decId) return;
    const dec = (curProj.decisions || []).find((d) => d && d.id === decId);
    if (dec && dec.status !== 'open' && !historyOpen) {
      historyOpen = true;
      lastDecisionsSig = '';
      renderDecisions(curProj);
    }
    const el = findById(`decision-${decId}`);
    if (!el) {
      say(`未找到决策卡片 ${decId}`);
      return;
    }
    flashEl(el);
  }

  function resolveFilePath(ref, proj) {
    const raw = String(ref.path || '').trim();
    if (!raw) return { machine: '', path: '', name: '' };
    const isAbs = raw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(raw);
    const nodes = proj.nodes || [];
    const workspaces = proj.workspaces || [];
    const machine = ref.machine
      || (nodes.find((n) => n && n.machine) && nodes.find((n) => n && n.machine).machine)
      || (workspaces[0] && workspaces[0].machine)
      || '';
    let fullPath = raw;
    if (!isAbs) {
      const ws = workspaces.find((w) => w && (!machine || w.machine === machine) && w.path)
        || nodes.find((n) => n && (!machine || n.machine === machine) && n.cwd);
      const base = (ws && (ws.path || ws.cwd)) || '';
      if (base) {
        const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/';
        const cleanBase = base.replace(/[\\/]+$/, '');
        const cleanRel = raw.replace(/^\.?[\\/]+/, '');
        fullPath = cleanBase + sep + cleanRel;
      }
    }
    const name = fullPath.split(/[\\/]/).filter(Boolean).pop() || raw;
    return { machine, path: fullPath, name };
  }

  function openContextRef(ref, dec) {
    if (!ref || !ref.type) return;
    if (ref.type === 'session') {
      if (!ref.machine || !ref.sessionId) {
        say('该上下文缺少会话机器或 sessionId');
        return;
      }
      dashboard.openSession(ref.machine, ref.sessionId, {
        quote: ref.quote || '',
        ts: ref.ts || (dec && dec.createdAt) || 0,
        ...(Number.isInteger(ref.turnIndex) ? { turnIndex: ref.turnIndex } : {}),
      });
      say(`已在糖糖看板打开并定位会话 ${ref.label || ref.sessionId}`);
      return;
    }
    if (ref.type === 'board') {
      const ch = String(ref.channel || 'main').toLowerCase();
      if (ch && ch !== activeChannel) {
        pendingSeq = ref.seq;
        activeChannel = ch;
        entries = [];
        renderChannels(curProj);
        loadBoard();
      } else {
        jumpToSeq(ref.seq);
      }
      return;
    }
    if (ref.type === 'file') {
      const { machine, path, name } = resolveFilePath(ref, curProj);
      if (!machine || !path) {
        say('无法解析文件路径或所在电脑');
        return;
      }
      const at = ref.line > 0 ? { line: ref.line, to: ref.endLine > ref.line ? ref.endLine : ref.line } : undefined;
      openViewerFile(machine, path, { name, size: 0 }, openExplorerPath, at);
      say(`已打开 ${name}${ref.line ? ` 第 ${ref.line} 行` : ''}（${machine}）`);
      return;
    }
    if (ref.type === 'task') {
      jumpToTask(ref.taskId);
    }
  }

  function buildCtxRefsForDecision(dec) {
    const out = Array.isArray(dec.contextRefs) ? [...dec.contextRefs] : [];
    const hasBoardSeq = dec.boardSeq > 0 && out.some((r) => r && r.type === 'board' && Number(r.seq) === Number(dec.boardSeq));
    if (dec.boardSeq > 0 && !hasBoardSeq) {
      out.unshift({ type: 'board', seq: dec.boardSeq, channel: dec.channel || 'main', label: `黑板 #${dec.boardSeq}` });
    }
    return out;
  }

  function renderCtxStrip(dec) {
    const refs = buildCtxRefsForDecision(dec);
    const boundTasks = new Set(Array.isArray(dec.taskIds) ? dec.taskIds : []);
    if (!refs.length) return null;
    const iconFor = (r) => {
      if (r.type === 'session') return '💬';
      if (r.type === 'board') return '📌';
      if (r.type === 'file') return '📄';
      return (dec.status === 'open' && boundTasks.has(r.taskId)) ? '⏳ 挂起' : '☑';
    };
    const tipFor = (r) => {
      if (r.type === 'session') return `在糖糖看板打开 ${r.machine} 的会话并定位到相关上下文${r.quote ? `（「${r.quote.slice(0, 40)}」）` : ''}`;
      if (r.type === 'board') return `跳转到 #${r.channel || 'main'} 黑板第 #${r.seq} 楼`;
      if (r.type === 'file') return `在远程查看器打开 ${r.path}${r.line ? ` 第 ${r.line} 行` : ''}（${r.machine || '默认机器'}）`;
      if (r.type === 'task') return `定位到共享任务卡片 [${r.taskId}]`;
      return '';
    };
    return h('div', { class: 'pm-dec-ctx' },
      h('span', { class: 'pm-dec-ctx-lbl', text: '上下文定位:' }),
      ...refs.map((r) => h('button', {
        class: `pm-ctx-chip type-${r.type}`,
        type: 'button',
        title: tipFor(r),
        text: `${iconFor(r)} ${r.label || r.path || r.taskId || ''}`,
        onclick: () => openContextRef(r, dec),
      }))
    );
  }

  function renderDecisions(p, force = false) {
    const all = Array.isArray(p.decisions) ? p.decisions.filter(Boolean) : [];
    const sig = all.map((d) => `${d.id}:${d.status}:${d.updatedAt || 0}:${(d.resolution && d.resolution.boardSeq) || 0}`).join('|') + `|h=${historyOpen}`;
    if (!force && sig === lastDecisionsSig) return;
    lastDecisionsSig = sig;

    if (!all.length) {
      decisionBarEl.hidden = true;
      decisionBarEl.replaceChildren();
      return;
    }
    decisionBarEl.hidden = false;
    const openList = all.filter((d) => d.status === 'open');
    const closedList = all.filter((d) => d.status !== 'open');

    const head = h('div', { class: 'pm-dec-head' },
      h('div', { class: 'pm-dec-head-left' },
        h('span', { class: 'pm-sec-title', text: `🧭 待我决策 (${openList.length})` }),
        openList.length
          ? h('span', { class: 'pm-dec-sub', text: '仅挂起关联任务，其余无依赖支路继续推进；批复后自动解锁并唤醒 Master' })
          : h('span', { class: 'pm-dec-sub', text: '当前无待拍板事项' })
      ),
      closedList.length ? h('button', {
        class: 'btn pm-dec-hist-btn',
        type: 'button',
        text: `${historyOpen ? '▾ 收起' : '▸ 查看'}历史决策 (${closedList.length})`,
        onclick: () => { historyOpen = !historyOpen; renderDecisions(curProj, true); },
      }) : null
    );

    const openCards = openList.map((dec) => {
      const draft = decisionDrafts.get(dec.id) || {
        optionId: (dec.options || []).find((o) => o.recommended)?.id || '',
        reply: '',
      };
      decisionDrafts.set(dec.id, draft);

      const opts = Array.isArray(dec.options) ? dec.options : [];
      const optBtns = [];
      const updateOptSel = () => {
        for (const [oid, btn] of optBtns) {
          btn.classList.toggle('selected', draft.optionId === oid);
        }
      };

      const optWrap = opts.length ? h('div', { class: 'pm-dec-opts' },
        ...opts.map((o) => {
          const b = h('button', {
            class: 'pm-dec-opt' + (draft.optionId === o.id ? ' selected' : ''),
            type: 'button',
            onclick: () => {
              draft.optionId = draft.optionId === o.id ? '' : o.id;
              updateOptSel();
            },
          },
            h('span', { class: 'pm-dec-opt-top' },
              h('span', { class: 'pm-dec-opt-dot' }),
              h('b', { text: o.label }),
              o.recommended ? h('span', { class: 'pm-dec-rec', text: '推荐' }) : null
            ),
            o.detail ? h('span', { class: 'pm-dec-opt-detail', text: o.detail }) : null
          );
          optBtns.push([o.id, b]);
          return b;
        })
      ) : null;

      const replyIn = h('textarea', {
        class: 'field pm-dec-reply',
        rows: 1,
        placeholder: opts.length ? '可选：补充批复说明或直接覆盖上述选项（Ctrl+Enter 提交）…' : '输入你的决策回复（Ctrl+Enter 提交）…',
      });
      replyIn.value = draft.reply || '';
      replyIn.addEventListener('input', () => { draft.reply = replyIn.value; });

      const submitBtn = h('button', { class: 'btn go', type: 'button', text: '✓ 提交决策并唤醒继续' });
      const dismissBtn = h('button', { class: 'btn', type: 'button', text: '暂搁置' });

      const doSubmit = async () => {
        const reply = replyIn.value.trim();
        const optionId = draft.optionId || '';
        if (!optionId && !reply) {
          say('请先选择一个方案或输入批复说明');
          replyIn.focus();
          return;
        }
        submitBtn.disabled = true;
        dismissBtn.disabled = true;
        say(`正在提交决策「${dec.title}」并解锁关联任务…`);
        const r = await mesh.decision({
          action: 'resolve',
          projectId: curProj.id,
          decisionId: dec.id,
          optionId,
          reply,
        });
        if (destroyed) return;
        submitBtn.disabled = false;
        dismissBtn.disabled = false;
        if (!r || !r.ok) {
          say((r && r.msg) || '提交决策失败');
          return;
        }
        decisionDrafts.delete(dec.id);
        const unlocked = Array.isArray(r.unlockedTasks) ? r.unlockedTasks.map((t) => t.id) : [];
        say(`✓ 已拍板「${dec.title}」${unlocked.length ? `，已解锁任务 ${unlocked.join(', ')}` : ''}，已唤醒 Master 继续推进`);
        loadBoard();
      };

      submitBtn.addEventListener('click', doSubmit);
      replyIn.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); doSubmit(); }
      });
      dismissBtn.addEventListener('click', async () => {
        dismissBtn.disabled = true;
        submitBtn.disabled = true;
        const r = await mesh.decision({ action: 'dismiss', projectId: curProj.id, decisionId: dec.id });
        if (destroyed) return;
        if (!r || !r.ok) {
          dismissBtn.disabled = false;
          submitBtn.disabled = false;
          say((r && r.msg) || '操作失败');
          return;
        }
        decisionDrafts.delete(dec.id);
        say(`已搁置决策「${dec.title}」`);
      });

      return h('article', { id: `decision-${dec.id}`, class: 'pm-dec-card is-open' },
        h('div', { class: 'pm-dec-top' },
          h('span', { class: 'pm-dec-badge open', text: '待拍板' }),
          h('b', { class: 'pm-dec-title', text: dec.title || '(未命名决策)' }),
          h('code', { class: 'pm-dec-id', text: dec.id }),
          h('span', { class: 'pm-dec-meta', text: `${dec.createdByAlias || 'Master'} · ${dec.createdAt ? ago(dec.createdAt) : ''}` })
        ),
        dec.question && dec.question !== dec.title ? renderPostBody(dec.question, jumpToSeq) : null,
        renderCtxStrip(dec),
        optWrap,
        h('div', { class: 'pm-dec-act-row' }, replyIn, h('div', { class: 'pm-dec-act-btns' }, submitBtn, dismissBtn))
      );
    });

    const historyNodes = historyOpen && closedList.length
      ? [h('div', { class: 'pm-dec-history' },
        ...closedList.map((dec) => {
          const res = dec.resolution || {};
          const isRes = dec.status === 'resolved';
          return h('article', { id: `decision-${dec.id}`, class: `pm-dec-card is-${dec.status}` },
            h('div', { class: 'pm-dec-top' },
              h('span', { class: `pm-dec-badge ${dec.status}`, text: isRes ? '已拍板' : '已搁置' }),
              h('b', { class: 'pm-dec-title', text: dec.title || '(未命名决策)' }),
              h('code', { class: 'pm-dec-id', text: dec.id }),
              res.boardSeq ? h('button', {
                class: 'pm-ref-pill',
                type: 'button',
                text: `批复 #${res.boardSeq}`,
                onclick: () => jumpToSeq(res.boardSeq),
              }) : null,
              h('span', { class: 'pm-dec-meta', text: `${res.by || '管理员'} · ${res.at ? ago(res.at) : ''}` })
            ),
            res.optionLabel || res.reply ? h('div', { class: 'pm-dec-res-line' },
              res.optionLabel ? h('span', { class: 'pm-dec-res-opt', text: `选定：${res.optionLabel}` }) : null,
              res.reply ? h('span', { class: 'pm-dec-res-txt', text: res.reply }) : null
            ) : null,
            renderCtxStrip(dec)
          );
        })
      )]
      : [];

    decisionBarEl.replaceChildren(...[
      head,
      openCards.length ? h('div', { class: 'pm-dec-list' }, ...openCards) : null,
      ...historyNodes,
    ].filter(Boolean));
  }

  function getChannels(p) {
    const raw = Array.isArray(p && p.channels) && p.channels.length
      ? p.channels
      : [{ name: 'main', archived: false }];
    const list = raw
      .map((c) => (typeof c === 'string' ? { name: c, archived: false } : c))
      .filter((c) => c && c.name && !c.archived);
    return list.length ? list : [{ name: 'main', archived: false }];
  }

  function renderChannels(p) {
    const channels = getChannels(p);
    if (!channels.some((c) => c.name === activeChannel)) {
      activeChannel = channels[0].name;
    }
    channelBarEl.replaceChildren(
      h('span', { class: 'pm-sec-title', text: '频道:' }),
      ...channels.map((ch) => h('button', {
        class: 'pm-ch-btn' + (ch.name === activeChannel ? ' active' : ''),
        type: 'button',
        text: `#${ch.name}`,
        onclick: () => {
          if (activeChannel === ch.name) return;
          activeChannel = ch.name;
          entries = [];
          renderChannels(curProj);
          loadBoard();
        },
      })),
      h('button', {
        class: 'btn pm-ch-add',
        type: 'button',
        text: '＋ 新建频道',
        onclick: async () => {
          const rawName = await askText({
            title: '新建黑板频道',
            label: '频道名称（如 gpu-solver / verifier，不含 # 号）：',
            max: 32,
          });
          if (!rawName || destroyed) return;
          const channel = rawName.trim().replace(/^#+/, '');
          if (!channel) return;
          say(`正在创建频道 #${channel}…`);
          const r = await mesh.channel({ action: 'create', projectId: curProj.id, channel });
          if (destroyed) return;
          if (!r || !r.ok) {
            say((r && r.msg) || '创建频道失败');
            return;
          }
          activeChannel = channel;
          entries = [];
          renderChannels(curProj);
          await loadBoard();
          say(`已创建并切换到频道 #${channel}`);
        },
      })
    );
  }

  function renderTasks(p) {
    const tasks = p.tasks || [];
    if (p.mode === 'cowork' && !tasks.length) {
      taskStripEl.hidden = true;
      taskStripEl.replaceChildren();
      return;
    }
    taskStripEl.hidden = false;
    const nodes = p.nodes || [];
    const counts = { pending: 0, in_progress: 0, review: 0, done: 0, blocked: 0 };
    for (const t of tasks) {
      if (Object.prototype.hasOwnProperty.call(counts, t.status)) counts[t.status]++;
    }
    const head = h('div', { class: 'pm-task-strip-head' },
      h('div', { class: 'pm-task-counts' },
        h('span', { class: 'pm-sec-title', text: `共享任务板 (${tasks.length})` }),
        ...TASK_STATUSES.map(([st, lbl]) =>
          h('span', { class: `pm-task-stat st-${st}`, text: `${lbl} ${counts[st]}` })
        )
      ),
      h('button', {
        class: 'btn go',
        type: 'button',
        text: '＋ 新建任务…',
        onclick: () => openNewTaskDialog(curProj, { say }),
      })
    );

    if (!tasks.length) {
      taskStripEl.replaceChildren(
        head,
        h('div', { class: 'pm-task-empty', text: '暂无共享任务。点击右上角「＋ 新建任务…」或由 Master 调度创建。' })
      );
      return;
    }

    const cards = tasks.map((t) => {
      const owner = nodes.find((n) => n.id === t.ownerNodeId);
      const ownerName = owner ? (owner.alias || owner.label || owner.id) : (t.ownerNodeId || '未指派');
      const statusSel = h('select', {
        class: `field pm-task-status st-${t.status || 'pending'}`,
        onchange: async (e) => {
          const nextStatus = e.target.value;
          statusSel.disabled = true;
          const r = await mesh.task({ action: 'update', projectId: curProj.id, taskId: t.id, status: nextStatus });
          statusSel.disabled = false;
          say(r.ok ? `已更新任务 [${t.id}] 状态` : (r.msg || '更新任务状态失败'));
        },
      },
        ...TASK_STATUSES.map(([st, lbl]) => h('option', { value: st, text: lbl, selected: (t.status || 'pending') === st }))
      );

      const deps = Array.isArray(t.blockedBy) ? t.blockedBy.filter(Boolean) : [];
      const bounds = Array.isArray(t.boundaries) ? t.boundaries.filter(Boolean)
        : (typeof t.boundaries === 'string' && t.boundaries.trim() ? [t.boundaries.trim()] : []);

      const isHumanWait = t.status === 'blocked' && (t.blockReason === 'human_decision' || Boolean(t.waitingDecisionId));
      return h('div', { id: `task-card-${t.id}`, class: `pm-task-card st-${t.status || 'pending'}${isHumanWait ? ' is-human-wait' : ''}` },
        h('div', { class: 'pm-task-top' },
          h('code', { class: 'pm-task-id', text: `[${t.id}]` }),
          h('b', { class: 'pm-task-title', text: t.title || '(无标题)' }),
          isHumanWait ? h('button', {
            class: 'pm-human-wait-pill',
            type: 'button',
            title: '该任务正在等待人工拍板，其他无依赖任务可继续推进；点击跳转对应决策卡片',
            text: '⏳ 等拍板',
            onclick: () => { if (t.waitingDecisionId) jumpToDecision(t.waitingDecisionId); },
          }) : null,
          h('span', { class: 'pm-task-owner', text: `@${ownerName}` }),
          statusSel
        ),
        (deps.length || bounds.length) ? h('div', { class: 'pm-task-pills' },
          ...deps.map((depId) => {
            const depTask = tasks.find((x) => x.id === depId);
            const depDone = depTask && depTask.status === 'done';
            return h('span', {
              class: `pm-dep-pill${depDone ? ' done' : ''}`,
              text: `前置: ${depId}${depDone ? ' (已完成)' : ''}`,
            });
          }),
          ...bounds.map((b) => h('code', { class: 'pm-bound-pill', text: b }))
        ) : null
      );
    });

    taskStripEl.replaceChildren(head, h('div', { class: 'pm-task-cards' }, ...cards));
  }

  function jumpToSeq(seqNum) {
    const targetId = `board-seq-${seqNum}`;
    let card = findById(targetId);
    if (!card && (filterKind !== 'all' || filterQuery)) {
      filterKind = 'all';
      filterQuery = '';
      kindSel.value = 'all';
      searchIn.value = '';
      renderFeed();
      card = findById(targetId);
    }
    if (!card) {
      say(`未在当前黑板记录中找到 #${seqNum}`);
      return;
    }
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    card.classList.remove('flash');
    void card.offsetWidth;
    card.classList.add('flash');
    setTimeout(() => card.classList.remove('flash'), 1600);
  }

  function renderFeed() {
    if (loading && !entries.length) {
      feedEl.replaceChildren(h('div', { class: 'pm-empty', text: '正在加载共享黑板…' }));
      return;
    }
    const q = filterQuery.trim().toLowerCase();
    const filtered = entries.filter((e) => {
      if (filterKind !== 'all' && (e.kind || 'post') !== filterKind) return false;
      if (filterLane !== 'all' && e.lane !== filterLane) return false;
      if (!q) return true;
      const hay = `#${e.seq} ${e.agent || ''} ${e.text || ''} ${(e.artifacts || []).join(' ')}`.toLowerCase();
      return hay.includes(q);
    });

    if (!filtered.length) {
      feedEl.replaceChildren(h('div', {
        class: 'pm-empty',
        text: entries.length ? '当前筛选条件下没有匹配的黑板条目。' : '共享黑板暂无记录，可在下方输入内容发送第一条消息。',
      }));
      return;
    }

    const kids = childMissions(curProj);
    const cards = filtered.map((e) => {
      const kind = e.kind || 'post';
      const kindText = BOARD_KIND_LABELS[kind] || kind;
      const artifacts = Array.isArray(e.artifacts) ? e.artifacts.filter(Boolean) : [];
      const showAuditWarn = !!(e.audit && e.audit.checked && e.audit.isGit && !e.audit.ok);
      const cross = e.crossProject && typeof e.crossProject === 'object' ? e.crossProject : null;
      const isBreaker = kind === 'system' && BREAKER_RE.test(String(e.text || ''));
      const doneMatch = !cross && kind === 'report' ? MISSION_DONE_RE.exec(String(e.text || '')) : null;
      const doneMission = doneMatch ? kids.find((m) => m.name === doneMatch[1]) : null;
      const crossName = cross ? (cross.fromProjectName || (mesh.get(cross.fromProjectId) || {}).name || cross.fromProjectId) : '';
      // 代理帖的 agent 形如「子局名 / Sub-Master 别名」，来源已由徽章标明，作者只留别名
      // 熔断帖与结项简报由服务端内部发出（无会话，落盘作者为「管理员」），显示为系统以免误认成人工发帖
      const author = cross ? (cross.fromAlias || String(e.agent || '').split(' / ').pop() || 'Sub-Master')
        : ((isBreaker || doneMatch) ? '系统' : (e.agent || '系统'));
      const later = Array.isArray(e.supersededBy) ? e.supersededBy : [];
      const cls = ['pm-post-card', `kind-${kind}`, cross ? 'is-cross' : '', isBreaker ? 'is-breaker' : '', doneMatch ? 'is-mission-done' : '', later.length ? 'is-superseded' : ''].filter(Boolean).join(' ');

      return h('article', { id: `board-seq-${e.seq}`, class: cls },
        h('div', { class: 'pm-post-head' },
          h('span', { class: 'pm-post-seq', text: `#${e.seq}` }),
          isBreaker
            ? h('span', { class: 'pm-kind-badge kind-breaker', text: '⛔ 乒乓熔断' })
            : h('span', { class: `pm-kind-badge kind-${kind}`, text: doneMatch ? '结项简报' : kindText }),
          cross ? h('button', {
            class: 'pm-src-pill',
            type: 'button',
            title: `来自子协作局「${crossName}」的 Sub-Master，点击进入该子局`,
            text: `子局 · ${crossName}`,
            onclick: () => openMission(cross.fromProjectId),
          }) : null,
          doneMission ? h('button', {
            class: 'pm-src-pill done',
            type: 'button',
            title: `进入已结项的子协作局「${doneMission.name}」`,
            text: `子局 · ${doneMission.name}`,
            onclick: () => openMission(doneMission.id),
          }) : null,
          h('b', { class: 'pm-post-author', text: author }),
          e.channel && e.channel !== 'main' ? h('span', { class: 'pm-post-chan', text: `[${e.channel}]` }) : null,
          e.lane ? h('span', { class: 'pm-post-lane', title: '这帖归到的项目画布 (Canvas) 分支', text: `↳ ${laneName(e.lane)}` }) : null,
          ...later.slice(-3).map((n) => h('button', {
            class: 'pm-ref-pill is-superseded',
            type: 'button',
            title: `#${n} 对这帖做了修正或覆盖（可能只是部分），点击跳转`,
            text: `↻ 后有修正 #${n}`,
            onclick: () => jumpToSeq(n),
          })),
          e.decisionId ? h('button', {
            class: 'pm-ref-pill',
            type: 'button',
            text: `↳ 决策 ${e.decisionId}`,
            title: '定位到上方决策卡片',
            onclick: () => jumpToDecision(e.decisionId),
          }) : null,
          e.done ? h('span', { class: 'pm-done-badge', text: '[done]' }) : null,
          h('span', { class: 'pm-post-time', text: e.ts ? ago(e.ts) : '' })
        ),
        renderPostBody(e.text, jumpToSeq),
        showAuditWarn ? h('div', { class: 'pm-audit-warn', text: formatAuditMessage(e.audit) }) : null,
        artifacts.length ? h('div', { class: 'pm-post-artifacts' },
          h('span', { class: 'pm-art-lbl', text: '产物:' }),
          ...artifacts.map((a) => h('code', {
            class: 'pm-art-pill',
            text: typeof a === 'string' ? a : (a.path || a.name || JSON.stringify(a)),
          }))
        ) : null
      );
    });

    feedEl.replaceChildren(...cards);
  }

  function insertMention(alias) {
    const token = `@${alias} `;
    const start = draftTa.selectionStart ?? draftTa.value.length;
    const end = draftTa.selectionEnd ?? draftTa.value.length;
    const before = draftTa.value.slice(0, start);
    const after = draftTa.value.slice(end);
    const sep = before && !/[\s\n]$/.test(before) ? ' ' : '';
    draftTa.value = before + sep + token + after;
    const pos = (before + sep + token).length;
    draftTa.focus();
    try { draftTa.setSelectionRange(pos, pos); } catch {}
    boardDrafts.set(curProj.id, draftTa.value);
  }

  function renderMentions(p) {
    const nodes = p.nodes || [];
    // 父课题总黑板上可直接点名各进行中子局的 Sub-Master（@别名 或保底的 @子局ID）
    const missions = (p && p.independentMissions) ? [] : childMissions(p).filter((m) => m.status !== 'completed'
      && (m.nodes || []).some((n) => n.role === 'master' && !n.archived));
    if (!nodes.length && !missions.length) {
      mentionBarEl.replaceChildren(h('span', { class: 'pm-hint', text: '快速 @ 点名：当前项目暂无节点' }));
      return;
    }
    mentionBarEl.replaceChildren(
      h('span', { class: 'pm-mention-lbl', text: '点名:' }),
      ...missions.map((m) => h('button', {
        class: 'btn pm-mention-btn is-mission',
        type: 'button',
        title: `子协作局「${m.name}」的 Sub-Master（@${m.mentionAlias || m.id}）`,
        text: `@${m.mentionAlias || m.id}`,
        onclick: () => insertMention(m.mentionAlias || m.id),
      })),
      ...nodes.map((n) => {
        const alias = n.alias || n.label || n.id;
        return h('button', {
          class: 'btn pm-mention-btn',
          type: 'button',
          title: `${n.machine || ''} · ${n.role || 'worker'}`,
          text: `@${alias}`,
          onclick: () => insertMention(alias),
        });
      })
    );
  }

  async function loadBoard() {
    if (destroyed) return;
    const token = ++loadToken;
    const reqChan = activeChannel;
    loading = true;
    refreshBtn.disabled = true;
    if (!entries.length) renderFeed();
    const r = await mesh.getBoard(curProj.id, { limit: 200, channel: reqChan });
    if (destroyed || token !== loadToken) return;
    loading = false;
    refreshBtn.disabled = false;
    if (r && r.ok) {
      entries = Array.isArray(r.entries) ? r.entries : [];
      loadedSeq = typeof r.latestSeq === 'number' ? r.latestSeq : (curProj.boardSeq || 0);
    }
    renderFeed();
    if (pendingSeq != null) {
      const target = pendingSeq;
      pendingSeq = null;
      setTimeout(() => jumpToSeq(target), 20);
    }
  }

  async function submitPost() {
    const text = draftTa.value.trim();
    if (!text) { draftTa.focus(); return; }
    sendBtn.disabled = true;
    say('正在发送消息到共享黑板…');
    const r = await mesh.postBoard({ projectId: curProj.id, channel: activeChannel, agent: '管理员', text });
    if (destroyed) return;
    sendBtn.disabled = false;
    if (!r || !r.ok) {
      say((r && r.msg) || '发送到黑板失败');
      return;
    }
    draftTa.value = '';
    boardDrafts.delete(curProj.id);
    say('已发送到共享黑板');
    await loadBoard();
  }

  kindSel.addEventListener('change', () => { filterKind = kindSel.value; renderFeed(); });
  laneSel.addEventListener('change', () => { filterLane = laneSel.value; renderFeed(); });
  searchIn.addEventListener('input', () => { filterQuery = searchIn.value; renderFeed(); });
  refreshBtn.addEventListener('click', loadBoard);
  draftTa.addEventListener('input', () => { boardDrafts.set(curProj.id, draftTa.value); });
  draftTa.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      submitPost();
    }
  });
  sendBtn.addEventListener('click', submitPost);

  renderDecisions(curProj, true);
  renderBreakerBar(curProj);
  renderTasks(curProj);
  renderChannels(curProj);
  renderLaneFilter(curProj);
  renderMentions(curProj);
  loadBoard();

  return {
    projectId: proj.id,
    root: rootEl,
    jumpToSeq(seqNum) {
      if (loading && !entries.length) { pendingSeq = seqNum; return; }
      jumpToSeq(seqNum);
    },
    jumpToDecision(decId) {
      jumpToDecision(decId);
    },
    switchChannel(chName) {
      const target = String(chName || '').trim().toLowerCase();
      if (!target || target === activeChannel) return;
      const channels = getChannels(curProj);
      if (channels.some((c) => String(c.name || '').toLowerCase() === target)) {
        activeChannel = target;
        entries = [];
        renderChannels(curProj);
        loadBoard();
      }
    },
    update(nextProj) {
      curProj = nextProj;
      renderDecisions(nextProj);
      renderBreakerBar(nextProj);
      renderTasks(nextProj);
      renderChannels(nextProj);
      renderLaneFilter(nextProj);
      renderMentions(nextProj);
      const nextSeq = typeof nextProj.boardSeq === 'number' ? nextProj.boardSeq : 0;
      if (loadedSeq !== -1 && nextSeq !== loadedSeq) loadBoard();
    },
    destroy() { destroyed = true; },
  };
}

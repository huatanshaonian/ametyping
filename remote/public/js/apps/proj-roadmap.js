// Project Canvas (项目画布 / Canvas) tab for AmeMesh Projects.
// Horizontal main spine + forked branch cell grid (with 2-column herringbone packing for >=3 forks),
// 5-state lane badges (构想 / 待办 / 推进中 / 停滞 / 已收口), inline detail drawer, compose/edit + @master alert,
// and dedicated viewport fullscreen toggle. Also supports classic phase/task-only projects seamlessly.
import { h } from '../util.js';
import * as mesh from '../mesh.js';
import { TASK_STATUSES } from './proj-const.js';
import {
  laneSource,
  laneNodes,
  laneTasks,
  laneState,
  laneStateBadgeText,
  parseLaneTitle,
  cleanLaneDesc,
  miniIcon,
  buildTrackTree,
} from './proj-lanes.js';
import {
  openLaneComposeDialog,
  openTrackDialog,
  openTaskEditDialog,
  notifyMasterAboutLane,
} from './proj-roadmap-dialogs.js';

export { openLaneComposeDialog, openTrackDialog, openTaskEditDialog };

const STATUS_LABEL = Object.fromEntries(TASK_STATUSES);
const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v != null) el.setAttribute(k, String(v));
  }
  return el;
}

function computeDepths(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const memo = new Map();
  const visiting = new Set();
  const depthOf = (id) => {
    if (memo.has(id)) return memo.get(id);
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const t = byId.get(id);
    let d = 0;
    if (t && Array.isArray(t.blockedBy)) {
      for (const depId of t.blockedBy) {
        if (byId.has(depId)) d = Math.max(d, depthOf(depId) + 1);
      }
    }
    visiting.delete(id);
    memo.set(id, d);
    return d;
  };
  for (const t of tasks) depthOf(t.id);
  return memo;
}

function buildPhases(tasks) {
  const named = [];
  const seen = new Set();
  for (const t of tasks) {
    const ph = String(t.phase || '').trim();
    if (ph && !seen.has(ph)) {
      seen.add(ph);
      named.push(ph);
    }
  }
  const depths = computeDepths(tasks);
  if (named.length > 0) {
    const hasUnnamed = tasks.some((t) => !String(t.phase || '').trim());
    const cols = named.map((name) => ({ key: name, label: name }));
    if (hasUnnamed) cols.push({ key: '__unassigned__', label: '待排阶段' });
    const phaseOf = (t) => String(t.phase || '').trim() || '__unassigned__';
    return { cols, phaseOf };
  }
  let maxD = 0;
  for (const d of depths.values()) if (d > maxD) maxD = d;
  const colCount = Math.max(1, maxD + 1);
  const cols = [];
  for (let i = 0; i < colCount; i++) cols.push({ key: `stage-${i}`, label: `阶段 ${i + 1}` });
  const phaseOf = (t) => `stage-${depths.get(t.id) || 0}`;
  return { cols, phaseOf };
}

function missionOfTask(t) {
  if (!t || !t.missionId) return null;
  const m = mesh.get(t.missionId);
  const tasks = (m && m.tasks) || [];
  return {
    id: t.missionId,
    name: m ? m.name : t.missionId,
    exists: Boolean(m),
    completed: Boolean(m && m.status === 'completed'),
    done: tasks.filter((x) => x && x.status === 'done').length,
    total: tasks.length,
  };
}

export function createRoadmapView(proj, { say, onOpenChannel, onSelectProject }) {
  let curProj = proj;
  let stateFilter = 'all'; // all | active | todo | idea | stalled | done (visual mode)
  let taskFilter = 'all';  // all | open | milestone (classic task mode)
  let selectedLaneId = null;
  let hoverLaneId = null;
  let hoverTaskId = null;
  let isFullscreen = false;
  let destroyed = false;
  let rafId = 0;

  const topBar = h('div', { class: 'pm-rm-bar' });
  const stageWrap = h('div', { class: 'pm-rm-stage-wrap' });
  const boardEl = h('div', { class: 'pm-rm-board' });
  const svgLayer = svgEl('svg', { class: 'pm-rm-svg', 'aria-hidden': 'true' });
  const canvasBox = h('div', { class: 'pm-rm-canvas' }, svgLayer, boardEl);
  stageWrap.append(canvasBox);
  const detailEl = h('section', { class: 'pm-rm-detail', hidden: true });
  const workspaceEl = h('div', { class: 'pm-rm-workspace' }, stageWrap, detailEl);
  const root = h('div', { class: 'pm-rm-root' }, topBar, workspaceEl);

  let laneCardMap = new Map();  // trackId -> HTMLElement
  let taskCardMap = new Map();  // taskId -> HTMLElement
  let forkEdges = [];           // { parentId, childId, pathEl, dotEl }
  let taskEdges = [];           // { from, to, cross, done, pathEl }
  let currentTree = { spine: [], childrenMap: new Map(), byId: new Map() };
  let currentMode = 'spine';    // 'spine' | 'phase'
  let spineHeaderEls = [];      // ordered HTMLElements along the main horizontal spine

  let fsPlaceholder = null;
  function setFullscreen(next) {
    const want = Boolean(next);
    if (want === isFullscreen) return;
    isFullscreen = want;
    if (isFullscreen) {
      if (root.parentNode && root.parentNode !== document.body) {
        fsPlaceholder = document.createComment('pm-rm-fs');
        root.parentNode.insertBefore(fsPlaceholder, root);
        document.body.appendChild(root);
      }
      root.classList.add('is-fullscreen');
    } else {
      root.classList.remove('is-fullscreen');
      if (fsPlaceholder && fsPlaceholder.parentNode) {
        fsPlaceholder.parentNode.insertBefore(root, fsPlaceholder);
        fsPlaceholder.remove();
      }
      fsPlaceholder = null;
    }
    renderBoard();
  }

  function onKeyDown(e) {
    if (e.key === 'Escape' && isFullscreen && !document.querySelector('.dlg')) {
      e.stopPropagation();
      setFullscreen(false);
    }
  }
  window.addEventListener('keydown', onKeyDown);

  function collectDescendants(id, childrenMap, out = new Set()) {
    for (const k of childrenMap.get(id) || []) {
      if (!out.has(k.id)) {
        out.add(k.id);
        collectDescendants(k.id, childrenMap, out);
      }
    }
    return out;
  }

  function applyHighlight() {
    if (hoverTaskId) {
      const relTasks = new Set([hoverTaskId]);
      for (const rec of taskEdges) {
        if (rec.from === hoverTaskId || rec.to === hoverTaskId) {
          relTasks.add(rec.from);
          relTasks.add(rec.to);
        }
      }
      for (const [id, el] of taskCardMap.entries()) {
        el.classList.toggle('is-hi', relTasks.has(id));
        el.classList.toggle('is-dim', !relTasks.has(id));
      }
      for (const rec of taskEdges) {
        const hit = rec.from === hoverTaskId || rec.to === hoverTaskId;
        rec.pathEl.classList.toggle('is-hi', hit);
        rec.pathEl.classList.toggle('is-dim', !hit);
      }
      return;
    }

    for (const el of taskCardMap.values()) el.classList.remove('is-hi', 'is-dim');
    for (const rec of taskEdges) rec.pathEl.classList.remove('is-hi', 'is-dim');

    const focusId = hoverLaneId || selectedLaneId;
    if (!focusId) {
      for (const el of laneCardMap.values()) el.classList.remove('is-dim');
      for (const fe of forkEdges) {
        fe.pathEl.classList.remove('is-hi', 'is-dim');
        fe.dotEl.classList.remove('is-hi', 'is-dim');
      }
      return;
    }
    const { childrenMap, byId } = currentTree;
    const activeSet = new Set([focusId]);
    // Ancestors up to main spine
    let cur = byId.get(focusId);
    for (let i = 0; cur && i < 6; i++) {
      const pid = cur.parentTrackId;
      if (pid && byId.has(pid)) {
        activeSet.add(pid);
        cur = byId.get(pid);
      } else break;
    }
    // Descendants down the tree
    collectDescendants(focusId, childrenMap, activeSet);

    for (const [id, el] of laneCardMap.entries()) {
      el.classList.toggle('is-dim', !activeSet.has(id));
    }
    for (const fe of forkEdges) {
      const hit = activeSet.has(fe.parentId) && activeSet.has(fe.childId);
      fe.pathEl.classList.toggle('is-hi', hit);
      fe.pathEl.classList.toggle('is-dim', !hit);
      fe.dotEl.classList.toggle('is-hi', hit);
      fe.dotEl.classList.toggle('is-dim', !hit);
    }
  }

  function updateSelectionClasses() {
    for (const [id, el] of laneCardMap.entries()) el.classList.toggle('is-sel', id === selectedLaneId);
    applyHighlight();
  }

  function renderDetail() {
    if (!selectedLaneId || !currentTree.byId.has(selectedLaneId)) {
      detailEl.hidden = true;
      return;
    }
    const p = curProj;
    const tr = currentTree.byId.get(selectedLaneId);
    const st = laneState(p, tr);
    const parent = tr.parentTrackId && currentTree.byId.has(tr.parentTrackId) ? currentTree.byId.get(tr.parentTrackId) : null;
    const kids = currentTree.childrenMap.get(tr.id) || [];
    const nodes = laneNodes(p, tr);
    const tasks = laneTasks(p, tr, { absorbMainOwned: true });
    const docs = Array.isArray(tr.docs) ? tr.docs : [];
    const origin = tr.origin || {};
    const arts = [];
    const seenArt = new Set();
    for (const n of nodes) {
      for (const a of n.artifacts || []) {
        if (a && !seenArt.has(a)) { seenArt.add(a); arts.push({ path: a, from: n.alias || n.id }); }
      }
    }
    for (const t of tasks) {
      for (const a of t.artifacts || []) {
        if (a && !seenArt.has(a)) { seenArt.add(a); arts.push({ path: a, from: `任务 ${t.id}` }); }
      }
    }

    const canTogglePlan = tr.visual && (st === 'idea' || st === 'todo');
    const togglePlanBtn = canTogglePlan
      ? h('button', {
        class: 'btn pm-rm-mini-btn',
        type: 'button',
        text: st === 'idea' ? '→ 转为待办' : '→ 退回构想',
        title: st === 'idea' ? '已定计划，转为「待办」状态' : '暂缓排期，退回「构想」状态',
        onclick: async () => {
          const nextPlanned = st === 'idea';
          const r = await mesh.track({ action: 'upsert', projectId: p.id, trackId: tr.id, name: tr.name, planned: nextPlanned });
          say(r && r.ok ? `已将「${tr.name}」设为${nextPlanned ? '待办' : '构想'}` : ((r && r.msg) || '更新失败'));
        },
      })
      : null;

    const toggleDoneBtn = tr.visual
      ? h('button', {
        class: 'btn pm-rm-mini-btn',
        type: 'button',
        text: st === 'done' && tr.manualDone ? '↺ 重开' : (st !== 'done' ? '✓ 标记收口' : null),
        title: tr.manualDone ? '撤销手动收口，恢复按节点/待办自动状态' : '手动判定该分支已完成收口',
        onclick: async () => {
          const nextDone = !(st === 'done' && tr.manualDone);
          const r = await mesh.track({ action: 'upsert', projectId: p.id, trackId: tr.id, name: tr.name, done: nextDone });
          say(r && r.ok ? (nextDone ? `已将「${tr.name}」标记为已收口` : `已重新打开「${tr.name}」`) : ((r && r.msg) || '更新失败'));
        },
      })
      : null;
    const showDoneBtn = Boolean(toggleDoneBtn && toggleDoneBtn.textContent);

    detailEl.hidden = false;
    detailEl.replaceChildren(...[
      h('div', { class: 'pm-rm-det-main' },
        h('div', { class: 'pm-rm-det-hd' },
          h('span', { class: `pm-rm-st st-${st}`, text: laneStateBadgeText(st) }),
          h('span', { class: 'pm-rm-det-title', text: tr.name || tr.id }),
          tr.createdByUser ? h('span', { class: 'pm-rm-det-seq', title: '由用户在界面创建：Agent 不可修改内容或删除，仅可改状态或挂节点推进', text: '用户创建' }) : null,
          h('span', {
            class: 'pm-rm-det-origin',
            text: parent
              ? `↳ 分叉自：${parseLaneTitle(parent.name, false).title}`
              : (tr.visual ? '● 主线推进块' : `● 独立频道分支 #${tr.channel || tr.id}`),
          }),
          origin.seq ? h('span', { class: 'pm-rm-det-seq', text: `黑板 #${origin.seq}` }) : null,
          h('div', { class: 'pm-rm-det-acts' },
            togglePlanBtn,
            showDoneBtn ? toggleDoneBtn : null,
            tr.visual ? h('button', {
              class: 'btn pm-rm-mini-btn',
              type: 'button',
              title: '在主黑板 @master 提醒主控阅读这条画布分支',
              text: '@master 读',
              onclick: () => notifyMasterAboutLane(p, tr, { say, mode: 'ping' }),
            }) : null,
            tr.visual ? h('button', {
              class: 'btn pm-rm-mini-btn',
              type: 'button',
              text: '＋子分叉',
              onclick: () => openLaneComposeDialog(p, null, { say, defaultParent: tr.id, defaultPlanned: false }),
            }) : null,
            h('button', {
              class: 'btn pm-rm-mini-btn',
              type: 'button',
              text: '＋任务',
              onclick: () => openTaskEditDialog(p, null, { say, defaultTrack: tr.id }),
            }),
            !tr.visual && tr.channel ? h('button', {
              class: 'btn pm-rm-mini-btn',
              type: 'button',
              text: `#${tr.channel}`,
              onclick: () => { if (typeof onOpenChannel === 'function') onOpenChannel(tr.channel); },
            }) : null,
            h('button', {
              class: 'btn pm-rm-mini-btn',
              type: 'button',
              text: '编辑',
              onclick: () => openTrackDialog(p, tr, { say }),
            }),
            h('button', {
              class: 'btn pm-rm-mini-btn',
              type: 'button',
              text: '×',
              title: '关闭详情',
              onclick: () => { selectedLaneId = null; renderDetail(); updateSelectionClasses(); scheduleDrawEdges(); },
            })
          )
        ),
        tr.summary ? h('div', { class: 'pm-rm-det-sum', text: tr.summary }) : null,
        h('p', { class: 'pm-rm-det-desc', text: tr.desc || (tr.summary ? '' : '（暂无详细说明，点「编辑」可补充想法或计划）') }),
        kids.length ? h('div', { class: 'pm-rm-det-sec' },
          h('span', { class: 'pm-rm-det-lbl', text: `从此格分出的子分支 (${kids.length})：` }),
          h('div', { class: 'pm-rm-det-chips' }, ...kids.map((k) => {
            const kst = laneState(p, k);
            return h('button', {
              class: `btn pm-rm-mini-btn pm-rm-kid-jump st-${kst}`,
              type: 'button',
              text: `${kst === 'todo' ? '☐' : (kst === 'idea' ? '◌' : '↳')} ${parseLaneTitle(k.name, true).title}`,
              onclick: () => { selectedLaneId = k.id; renderDetail(); updateSelectionClasses(); },
            });
          }))
        ) : null
      ),
      h('div', { class: 'pm-rm-det-side' },
        nodes.length ? h('div', { class: 'pm-rm-det-sec' },
          h('span', { class: 'pm-rm-det-lbl', text: `关联执行节点 (${nodes.length})：` }),
          h('div', { class: 'pm-rm-det-chips' }, ...nodes.map((n) => {
            const src = laneSource(p, n);
            const via = src && src.id !== n.id ? ` ⇠${src.alias || src.id}` : '';
            const off = n.archived || n.reviewStatus === 'done';
            return h('span', {
              class: `pm-rm-det-chip node${off ? ' off' : ''}`,
              title: `${n.machine || ''} · ${n.role || 'worker'}${off ? ' · 已结单' : ''}${n.goal ? '\n' + n.goal : ''}`,
              text: `@${n.alias || n.id}${via} (${n.machine || '?'})`,
            });
          }))
        ) : null,
        tasks.length ? h('div', { class: 'pm-rm-det-sec' },
          h('span', { class: 'pm-rm-det-lbl', text: `关联任务 (${tasks.length})：` }),
          h('div', { class: 'pm-rm-det-chips' }, ...tasks.map((t) =>
            h('button', {
              class: `pm-rm-det-chip task st-${t.status || 'pending'}`,
              type: 'button',
              title: `${t.title}\n点击编辑任务`,
              text: `[${t.id}] ${t.title}`,
              onclick: () => openTaskEditDialog(p, t, { say }),
            })
          ))
        ) : null,
        docs.length ? h('div', { class: 'pm-rm-det-sec' },
          h('span', { class: 'pm-rm-det-lbl', text: `挂载文档 (${docs.length})：` }),
          h('div', { class: 'pm-rm-det-chips' }, ...docs.map((d) =>
            h('code', {
              class: 'pm-rm-det-chip doc',
              title: `${d.machine ? d.machine + ':' : ''}${d.path}${d.note ? '\n' + d.note : ''}`,
              text: String(d.path || '').split(/[\\/]/).pop() || d.path,
            })
          ))
        ) : null,
        arts.length ? h('div', { class: 'pm-rm-det-sec' },
          h('span', { class: 'pm-rm-det-lbl', text: `代表产物 (${arts.length} 项)：` }),
          h('div', { class: 'pm-rm-det-chips' }, ...arts.slice(0, 5).map((a) =>
            h('code', {
              class: 'pm-rm-det-chip',
              title: `${a.path}\n来自 @${a.from}`,
              text: String(a.path).split(/[\\/]/).pop(),
            })
          ))
        ) : null
      )
    ].filter(Boolean));
  }

  function buildTaskCard(t, { crossTaskIds, compact = false } = {}) {
    const p = curProj;
    const nodes = p.nodes || [];
    const owner = nodes.find((n) => n.id === t.ownerNodeId);
    const ownerName = owner ? (owner.alias || owner.label || owner.id) : (t.ownerNodeId || '待认领');
    const st = t.status || 'pending';
    const isCross = crossTaskIds && crossTaskIds.has(t.id);
    const deps = Array.isArray(t.blockedBy) ? t.blockedBy.filter(Boolean) : [];
    const mission = missionOfTask(t);
    const awaitingAccept = st === 'review' && Boolean(mission);

    const card = h('div', {
      class: `pm-rm-card st-${st}${compact ? ' is-compact' : ''}${t.milestone ? ' is-ms' : ''}${isCross ? ' is-cross' : ''}${mission ? ' has-mission' : ''}${awaitingAccept ? ' is-accept' : ''}`,
      'data-task-id': t.id,
      tabindex: '0',
      title: `${t.title || ''}${t.desc ? '\n' + t.desc : ''}`,
      onclick: (e) => { e.stopPropagation(); openTaskEditDialog(curProj, t, { say }); },
      onmouseenter: () => { hoverTaskId = t.id; applyHighlight(); },
      onmouseleave: () => { hoverTaskId = null; applyHighlight(); },
    },
      h('div', { class: 'pm-rm-card-top' },
        h('code', { class: 'pm-rm-card-id', text: t.id }),
        t.milestone ? h('span', { class: 'pm-rm-ms-badge', text: '◆里程碑' }) : null,
        h('span', { class: `pm-rm-st-badge st-${st}`, text: awaitingAccept ? '待验收' : (STATUS_LABEL[st] || st) })
      ),
      h('div', { class: 'pm-rm-card-title', text: t.title || '(无标题)' }),
      mission ? h('button', {
        class: `pm-rm-mission${mission.completed ? ' done' : ''}`,
        type: 'button',
        title: mission.exists ? `进入子协作局「${mission.name}」（子局任务 ${mission.done}/${mission.total}）` : `子协作局 ${mission.id} 不在当前列表`,
        onclick: (e) => {
          e.stopPropagation();
          if (typeof onSelectProject === 'function') onSelectProject(mission.id);
        },
      },
        h('span', { class: 'pm-rm-mission-name', text: `↳ 子协作局：${mission.name}` }),
        mission.exists ? h('span', { class: 'pm-rm-mission-cnt', text: `(${mission.done}/${mission.total})` }) : null
      ) : null,
      awaitingAccept ? h('div', { class: 'pm-rm-accept', text: '⚑ 子局已结项 · 待总 Master 验收' }) : null,
      mission && st === 'in_progress' && t.rejectNote
        ? h('div', { class: 'pm-rm-reject', title: t.rejectNote, text: `↺ 已打回：${t.rejectNote}` })
        : null,
      h('div', { class: 'pm-rm-card-foot' },
        h('span', { class: 'pm-rm-card-owner', text: `@${ownerName}` }),
        deps.length ? h('span', { class: 'pm-rm-card-dep', text: `前置 ${deps.length}` }) : null,
        isCross ? h('span', { class: 'pm-rm-cross-badge', text: '⇄跨轨' }) : null
      )
    );
    taskCardMap.set(t.id, card);
    return card;
  }

  function buildLaneCard(tr, { isSpine, index = 0, forkCount = 0, crossTaskIds, inlineTasks = [] }) {
    const p = curProj;
    const st = laneState(p, tr);
    const nodes = laneNodes(p, tr);
    const tasks = laneTasks(p, tr, { absorbMainOwned: isSpine });
    const docs = Array.isArray(tr.docs) ? tr.docs : [];
    const origin = tr.origin || {};
    const artsCount = nodes.reduce((s, n) => s + ((n.artifacts || []).length), 0);
    const { title, badge } = parseLaneTitle(tr.name, !isSpine);
    const cardSnippet = String(tr.summary || '').trim() || cleanLaneDesc(tr.desc);
    const topBadge = badge || (origin.seq ? `#${origin.seq}` : (!tr.visual && tr.channel ? `#${tr.channel}` : ''));

    const card = h('div', {
      class: `pm-rm-tile ${isSpine ? 'is-spine' : 'is-fork'} st-${st}${selectedLaneId === tr.id ? ' is-sel' : ''}`,
      'data-lane-id': tr.id,
      'data-state': st,
      title: `${tr.name || tr.id}${tr.summary ? '\n' + tr.summary : ''}${tr.desc ? '\n' + tr.desc : ''}`,
      onclick: () => {
        selectedLaneId = selectedLaneId === tr.id ? null : tr.id;
        renderDetail();
        updateSelectionClasses();
        scheduleDrawEdges();
      },
      onmouseenter: () => { hoverLaneId = tr.id; applyHighlight(); },
      onmouseleave: () => { hoverLaneId = null; applyHighlight(); },
    },
      h('div', { class: 'pm-rm-t-top' },
        isSpine ? h('span', { class: 'pm-rm-step-no', text: `#${index + 1}` }) : null,
        topBadge ? h('span', { class: 'pm-rm-t-badge', text: topBadge, title: topBadge }) : null,
        h('span', { class: `pm-rm-st st-${st}`, text: laneStateBadgeText(st) })
      ),
      h('div', { class: 'pm-rm-t-title', text: title }),
      cardSnippet ? h('div', { class: 'pm-rm-t-desc', text: cardSnippet }) : null,
      inlineTasks.length ? h('div', { class: 'pm-rm-t-tasks' },
        ...inlineTasks.map((t) => buildTaskCard(t, { crossTaskIds, compact: true }))
      ) : null,
      h('div', { class: 'pm-rm-t-foot' },
        nodes.length ? h('span', { class: 'pm-rm-meta', text: `@${nodes.length}`, title: nodes.map((n) => '@' + (n.alias || n.id)).join('、') }) : null,
        docs.length ? h('span', { class: 'pm-rm-meta doc', title: docs.map((d) => d.path).join('\n') }, miniIcon('doc'), String(docs.length)) : null,
        artsCount ? h('span', { class: 'pm-rm-meta', title: `产物 ${artsCount} 项` }, miniIcon('art'), String(artsCount)) : null,
        tasks.length ? h('span', { class: 'pm-rm-meta task', text: `✓${tasks.filter((t) => t.status === 'done').length}/${tasks.length}`, title: tasks.map((t) => `${t.id}: ${t.title}`).join('\n') }) : null,
        isSpine && forkCount > 0 ? h('span', { class: 'pm-rm-meta fork-cnt', title: `从此格分出 ${forkCount} 条分支` }, miniIcon('fork'), String(forkCount)) : null
      )
    );
    laneCardMap.set(tr.id, card);
    return card;
  }

  // Render a fork node plus any deeper descendants (depth >= 3) nested neatly beneath it.
  function renderForkBranch(tr, { visibleSet, crossTaskIds }) {
    const p = curProj;
    const ownTasks = (p.tasks || []).filter((t) => t && (t.track || 'main') === tr.id);
    const card = buildLaneCard(tr, { isSpine: false, crossTaskIds, inlineTasks: ownTasks });
    const subKids = (currentTree.childrenMap.get(tr.id) || []).filter((k) => visibleSet.has(k.id));
    if (!subKids.length) return card;
    return h('div', { class: 'pm-rm-sub-group' },
      card,
      h('div', { class: 'pm-rm-sub-kids' },
        ...subKids.map((sk) => renderForkBranch(sk, { visibleSet, crossTaskIds }))
      )
    );
  }

  function drawEdges() {
    if (destroyed) return;
    const baseRect = canvasBox.getBoundingClientRect();
    const w = Math.max(canvasBox.offsetWidth, canvasBox.scrollWidth, 1);
    const hPx = Math.max(canvasBox.offsetHeight, canvasBox.scrollHeight, 1);
    const scaleX = (baseRect.width > 0 && canvasBox.offsetWidth > 0) ? (baseRect.width / canvasBox.offsetWidth) : 1;
    const scaleY = (baseRect.height > 0 && canvasBox.offsetHeight > 0) ? (baseRect.height / canvasBox.offsetHeight) : 1;

    svgLayer.setAttribute('width', String(w));
    svgLayer.setAttribute('height', String(hPx));
    svgLayer.setAttribute('viewBox', `0 0 ${w} ${hPx}`);
    while (svgLayer.firstChild) svgLayer.removeChild(svgLayer.firstChild);

    const defs = svgEl('defs');
    const makeMarker = (id, cls) => {
      const m = svgEl('marker', {
        id, viewBox: '0 0 8 8', refX: '7', refY: '4', markerWidth: '6', markerHeight: '6', orient: 'auto',
      });
      m.appendChild(svgEl('path', { d: 'M0,1 L7,4 L0,7 Z', class: cls }));
      return m;
    };
    defs.appendChild(makeMarker('pm-rm-arr-spine', 'pm-rm-arrow spine'));
    defs.appendChild(makeMarker('pm-rm-arr-same', 'pm-rm-arrow same'));
    defs.appendChild(makeMarker('pm-rm-arr-cross', 'pm-rm-arrow cross'));
    defs.appendChild(makeMarker('pm-rm-arr-ok', 'pm-rm-arrow ok'));
    svgLayer.appendChild(defs);

    const rel = (el) => {
      const r = el.getBoundingClientRect();
      return {
        left: (r.left - baseRect.left) / scaleX,
        right: (r.right - baseRect.left) / scaleX,
        top: (r.top - baseRect.top) / scaleY,
        bottom: (r.bottom - baseRect.top) / scaleY,
        cx: (r.left - baseRect.left + r.width / 2) / scaleX,
        cy: (r.top - baseRect.top + r.height / 2) / scaleY,
      };
    };

    forkEdges = [];
    taskEdges = [];

    // 1. Horizontal main spine connectors
    const liveSpineEls = spineHeaderEls.filter((el) => el && el.isConnected);
    for (let i = 0; i < liveSpineEls.length - 1; i++) {
      const a = rel(liveSpineEls[i]);
      const b = rel(liveSpineEls[i + 1]);
      const y = Math.round(Math.min(a.cy, b.cy));
      if (b.left > a.right + 4) {
        svgLayer.appendChild(svgEl('path', {
          d: `M ${a.right} ${y} H ${b.left - 2}`,
          class: 'pm-rm-line-spine',
          'marker-end': 'url(#pm-rm-arr-spine)',
        }));
        svgLayer.appendChild(svgEl('circle', { cx: a.right, cy: y, r: 2.8, class: 'pm-rm-node-dot' }));
      }
    }

    // 2. Branch tree connectors (spine -> forks, and depth >= 2 -> depth >= 3)
    if (currentMode === 'spine') {
      const drawForkLink = (parentId, child, dStr, dotX, dotY) => {
        const st = laneState(curProj, child);
        const stCls = st === 'idea' ? ' is-idea' : (st === 'todo' ? ' is-todo' : (st === 'stalled' ? ' is-stalled' : ''));
        const pathEl = svgEl('path', { d: dStr, class: `pm-rm-line-fork${stCls}` });
        const dotEl = svgEl('circle', { cx: dotX, cy: dotY, r: 2.8, class: `pm-rm-fork-dot${stCls}` });
        svgLayer.appendChild(pathEl);
        svgLayer.appendChild(dotEl);
        forkEdges.push({ parentId, childId: child.id, pathEl, dotEl });
      };

      for (const s of currentTree.spine) {
        const pEl = laneCardMap.get(s.id);
        if (!pEl) continue;
        const kids = (currentTree.childrenMap.get(s.id) || []).filter((k) => laneCardMap.has(k.id));
        if (!kids.length) continue;
        const pr = rel(pEl);
        const isDouble = kids.length >= 3;

        if (isDouble) {
          const spineX = Math.round(pr.cx);
          svgLayer.appendChild(svgEl('circle', { cx: spineX, cy: pr.bottom, r: 3.4, class: 'pm-rm-node-dot' }));
          kids.forEach((k, idx) => {
            const kr = rel(laneCardMap.get(k.id));
            const isLeft = idx % 2 === 0;
            const tx = isLeft ? kr.right : kr.left;
            const ty = Math.round(kr.cy);
            drawForkLink(s.id, k, `M ${spineX} ${pr.bottom} V ${ty} H ${tx}`, tx, ty);
          });
        } else {
          const trunkX = Math.round(pr.left + 6);
          svgLayer.appendChild(svgEl('circle', { cx: trunkX, cy: pr.bottom, r: 3.4, class: 'pm-rm-node-dot' }));
          for (const k of kids) {
            const kr = rel(laneCardMap.get(k.id));
            const ty = Math.round(kr.cy);
            drawForkLink(s.id, k, `M ${trunkX} ${pr.bottom} V ${ty} H ${kr.left}`, kr.left, ty);
          }
        }
      }

      // Deeper levels (depth >= 2 -> depth >= 3)
      for (const [pid, kids] of currentTree.childrenMap.entries()) {
        if (currentTree.spine.some((s) => s.id === pid)) continue;
        const pEl = laneCardMap.get(pid);
        if (!pEl) continue;
        const liveKids = kids.filter((k) => laneCardMap.has(k.id));
        if (!liveKids.length) continue;
        const pr = rel(pEl);
        const trunkX = Math.round(pr.left + 7);
        svgLayer.appendChild(svgEl('circle', { cx: trunkX, cy: pr.bottom, r: 3, class: 'pm-rm-node-dot' }));
        for (const k of liveKids) {
          const kr = rel(laneCardMap.get(k.id));
          const ty = Math.round(kr.cy);
          drawForkLink(pid, k, `M ${trunkX} ${pr.bottom} V ${ty} H ${kr.left}`, kr.left, ty);
        }
      }
    }

    // 3. Task blockedBy dependency arrows (same-track & cross-track)
    const tasks = curProj.tasks || [];
    const taskById = new Map(tasks.map((t) => [t.id, t]));
    const depEdges = [];
    for (const t of tasks) {
      if (!taskCardMap.has(t.id)) continue;
      for (const depId of t.blockedBy || []) {
        if (!taskCardMap.has(depId)) continue;
        const src = taskById.get(depId);
        if (!src) continue;
        depEdges.push({
          from: depId,
          to: t.id,
          cross: (src.track || 'main') !== (t.track || 'main'),
          done: src.status === 'done',
        });
      }
    }
    depEdges.forEach((edge, idx) => {
      const fromEl = taskCardMap.get(edge.from);
      const toEl = taskCardMap.get(edge.to);
      if (!fromEl || !toEl) return;
      const r1 = rel(fromEl);
      const r2 = rel(toEl);
      const offset = ((idx % 3) - 1) * 4;
      let dStr;
      if (r2.left >= r1.right + 12) {
        const gutterX = Math.max(r1.right + 7, Math.round(r2.left - 12 + offset));
        dStr = `M ${r1.right} ${r1.cy} H ${gutterX} V ${r2.cy} H ${r2.left - 2}`;
      } else {
        const goDown = r2.cy >= r1.cy;
        const startY = goDown ? r1.bottom : r1.top;
        const startX = Math.round(r1.cx + offset);
        const stubY = goDown ? startY + 8 : startY - 8;
        const entryX = Math.max(6, Math.round(r2.left - 10 + offset));
        dStr = `M ${startX} ${startY} V ${stubY} H ${entryX} V ${r2.cy} H ${r2.left - 2}`;
      }
      const kindCls = edge.done ? 'ok' : (edge.cross ? 'cross' : 'same');
      const markerId = edge.done ? 'pm-rm-arr-ok' : (edge.cross ? 'pm-rm-arr-cross' : 'pm-rm-arr-same');
      const pathEl = svgEl('path', {
        d: dStr,
        class: `pm-rm-edge ${kindCls}${edge.cross ? ' is-cross' : ''}`,
        'marker-end': `url(#${markerId})`,
      });
      svgLayer.appendChild(pathEl);
      taskEdges.push({ ...edge, pathEl });
    });

    applyHighlight();
  }

  function scheduleDrawEdges() {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      drawEdges();
    });
  }

  function renderBoard() {
    const p = curProj;
    const allTasks = p.tasks || [];
    const tracks = Array.isArray(p.tracks) && p.tracks.length
      ? p.tracks
      : [{ id: 'main', name: '主线', leadNodeId: '', channel: 'main' }];
    const hasVisualLanes = tracks.some((t) => t && t.visual);

    const byTaskId = new Map(allTasks.map((t) => [t.id, t]));
    const crossTaskIds = new Set();
    for (const t of allTasks) {
      for (const depId of t.blockedBy || []) {
        const src = byTaskId.get(depId);
        if (src && (src.track || 'main') !== (t.track || 'main')) {
          crossTaskIds.add(src.id);
          crossTaskIds.add(t.id);
        }
      }
    }

    laneCardMap = new Map();
    taskCardMap = new Map();
    spineHeaderEls = [];

    const fsBtn = h('button', {
      class: 'btn' + (isFullscreen ? ' go' : ''),
      type: 'button',
      title: isFullscreen ? '退出全屏（Esc）' : '全屏查看项目画布 (Canvas)',
      text: isFullscreen ? '✕ 退出全屏' : '⛶ 全屏',
      onclick: () => setFullscreen(!isFullscreen),
    });
    const addLaneBtn = h('button', {
      class: 'btn go',
      type: 'button',
      title: '往项目画布 (Canvas) 挂一条新构想或待办，可同时在黑板 @master 提醒主控阅读',
      text: '＋ 挂灵感/待办',
      onclick: () => openLaneComposeDialog(curProj, null, { say, defaultParent: selectedLaneId || 'main' }),
    });
    const addTaskBtn = h('button', {
      class: 'btn',
      type: 'button',
      text: '＋ 任务',
      onclick: () => openTaskEditDialog(curProj, null, { say, defaultTrack: selectedLaneId || 'main' }),
    });
    const addSubBtn = h('button', {
      class: 'btn',
      type: 'button',
      title: '新建带独立黑板频道的项目分支',
      text: '＋ 频道分支',
      onclick: () => openTrackDialog(curProj, null, { say }),
    });

    if (!allTasks.length && tracks.length <= 1) {
      currentMode = 'spine';
      currentTree = { spine: [], childrenMap: new Map(), byId: new Map() };
      topBar.replaceChildren(...[
        isFullscreen ? h('b', { class: 'pm-rm-fs-title', text: p.name }) : null,
        h('div', { class: 'pm-rm-bar-acts' }, addLaneBtn, addTaskBtn, addSubBtn, fsBtn),
      ].filter(Boolean));
      boardEl.replaceChildren(
        h('div', { class: 'pm-rm-empty' },
          h('b', { text: '尚未建立推进任务或画布分支' }),
          h('p', { text: '点「＋ 挂灵感/待办」记录方向并提醒 Master 阅读，或点「＋ 任务」由 Master 排布主线与分叉格。' })
        )
      );
      detailEl.hidden = true;
      scheduleDrawEdges();
      return;
    }

    if (hasVisualLanes) {
      currentMode = 'spine';
      currentTree = buildTrackTree(tracks);
      const { spine, childrenMap, byId } = currentTree;
      const allBranchTracks = [...byId.values()];
      const counts = { all: allBranchTracks.length, active: 0, todo: 0, idea: 0, stalled: 0, done: 0 };
      for (const t of allBranchTracks) counts[laneState(p, t)]++;

      const filterDefs = [
        ['all', `全部 ${counts.all}（主线 ${spine.length} · 分叉 ${Math.max(0, counts.all - spine.length)}）`, null],
        ['active', `推进中 ${counts.active}`, 'active'],
        ['todo', `待办 ${counts.todo}`, 'todo'],
        ['idea', `构想 ${counts.idea}`, 'idea'],
        ['stalled', `停滞 ${counts.stalled}`, 'stalled'],
        ['done', `已收口 ${counts.done}`, 'done'],
      ];

      topBar.replaceChildren(...[
        isFullscreen ? h('b', { class: 'pm-rm-fs-title', text: p.name }) : null,
        h('div', { class: 'pm-rm-filter-pills' },
          ...filterDefs
            .filter(([k]) => k === 'all' || counts[k] > 0 || k === 'todo' || k === 'idea')
            .map(([k, txt, dot]) => h('button', {
              class: 'pm-rm-pill-btn' + (stateFilter === k ? ' on' : ''),
              type: 'button',
              onclick: () => { stateFilter = k; renderBoard(); },
            }, dot ? h('span', { class: `pm-rm-dot ${dot}` }) : null, txt))
        ),
        h('div', { class: 'pm-rm-legend' },
          h('span', { class: 'pm-rm-leg-item' }, h('span', { class: 'pm-rm-leg-line spine' }), '主线'),
          h('span', { class: 'pm-rm-leg-item' }, h('span', { class: 'pm-rm-leg-line fork' }), '推进/收口'),
          h('span', { class: 'pm-rm-leg-item' }, h('span', { class: 'pm-rm-leg-line todo' }), '待办'),
          h('span', { class: 'pm-rm-leg-item' }, h('span', { class: 'pm-rm-leg-line idea' }), '构想')
        ),
        h('div', { class: 'pm-rm-bar-acts' }, addLaneBtn, addTaskBtn, addSubBtn, fsBtn),
      ].filter(Boolean));

      // Compute visible branch set (any matching branch keeps its descendants / ancestors)
      const visibleSet = new Set();
      for (const t of allBranchTracks) {
        if (stateFilter === 'all' || laneState(p, t) === stateFilter) visibleSet.add(t.id);
      }

      // Main tasks not absorbed by any spine branch's ownerNodeId stay as standalone spine task tiles
      const absorbedTaskIds = new Set();
      for (const s of spine) {
        for (const t of laneTasks(p, s, { absorbMainOwned: true })) {
          if ((t.track || 'main') === 'main') absorbedTaskIds.add(t.id);
        }
      }
      const standaloneMainTasks = allTasks.filter((t) => (t.track || 'main') === 'main' && !absorbedTaskIds.has(t.id));

      const cols = [];
      // 1) Standalone main tasks (if any, e.g. M1 -> M2 before branch work)
      standaloneMainTasks.forEach((t, idx) => {
        const card = buildTaskCard(t, { crossTaskIds });
        card.classList.add('is-spine-task');
        spineHeaderEls.push(card);
        cols.push(h('div', { class: 'pm-rm-h-col col-leaf' },
          h('div', { class: 'pm-rm-spine-wrap' }, card),
          h('div', { class: 'pm-rm-leaf-end', title: `主线任务 #${idx + 1}` }, h('span', { class: 'pm-rm-leaf-dot' }))
        ));
      });

      // 2) Spine lanes (depth 1 under main) + their forked branch grids
      spine.forEach((s, idx) => {
        const allKids = childrenMap.get(s.id) || [];
        const visibleKids = allKids.filter((k) => {
          if (visibleSet.has(k.id)) return true;
          const desc = collectDescendants(k.id, childrenMap);
          return [...desc].some((id) => visibleSet.has(id));
        });
        const isDouble = visibleKids.length >= 3;
        const colCls = isDouble ? 'col-double' : (visibleKids.length > 0 ? 'col-single' : 'col-leaf');
        const directTasks = allTasks.filter((t) => (t.track || 'main') === s.id);
        const spineCard = buildLaneCard(s, {
          isSpine: true,
          index: idx,
          forkCount: allKids.length,
          crossTaskIds,
          inlineTasks: directTasks,
        });
        if (stateFilter !== 'all' && !visibleSet.has(s.id) && !visibleKids.length) {
          spineCard.classList.add('is-filtered-muted');
        }
        spineHeaderEls.push(spineCard);
        const forkNodes = visibleKids.map((k) => renderForkBranch(k, { visibleSet, crossTaskIds }));
        cols.push(h('div', { class: `pm-rm-h-col ${colCls}` },
          h('div', { class: `pm-rm-spine-wrap${isDouble ? ' is-double-hdr' : ''}` }, spineCard),
          forkNodes.length
            ? h('div', { class: `pm-rm-h-forks ${isDouble ? 'double' : 'single'}` }, ...forkNodes)
            : h('div', { class: 'pm-rm-leaf-end', title: '无衍生分叉' }, h('span', { class: 'pm-rm-leaf-dot' }))
        ));
      });

      boardEl.replaceChildren(h('div', { class: 'pm-rm-h-board' }, ...cols));
      renderDetail();
      scheduleDrawEdges();
      return;
    }

    // Classic task + phase mode (no visual branch lanes): unified horizontal spine columns by phase
    currentMode = 'phase';
    currentTree = { spine: [], childrenMap: new Map(), byId: new Map() };
    detailEl.hidden = true;

    const counts = { pending: 0, in_progress: 0, review: 0, done: 0, blocked: 0 };
    for (const t of allTasks) if (Object.prototype.hasOwnProperty.call(counts, t.status)) counts[t.status]++;
    const total = allTasks.length;
    const pct = total ? Math.round((counts.done / total) * 100) : 0;

    const taskFilterSel = h('select', {
      class: 'field pm-rm-filter',
      onchange: (e) => { taskFilter = e.target.value; renderBoard(); },
    },
      h('option', { value: 'all', selected: taskFilter === 'all', text: '全部任务' }),
      h('option', { value: 'open', selected: taskFilter === 'open', text: '仅未完成' }),
      h('option', { value: 'milestone', selected: taskFilter === 'milestone', text: '仅里程碑' })
    );

    const subTracks = tracks.filter((t) => t && t.id !== 'main');
    topBar.replaceChildren(...[
      isFullscreen ? h('b', { class: 'pm-rm-fs-title', text: p.name }) : null,
      h('div', { class: 'pm-rm-prog-cell' },
        h('span', { class: 'pm-rm-prog-lbl', text: '推进' }),
        h('div', { class: 'pm-rm-meter' }, h('div', { class: 'pm-rm-meter-fill', style: `width:${pct}%` })),
        h('span', { class: 'pm-rm-prog-num', text: `${counts.done}/${total} (${pct}%)` })
      ),
      taskFilterSel,
      subTracks.length ? h('div', { class: 'pm-rm-subtrack-pills' },
        ...subTracks.map((tr) => h('button', {
          class: 'pm-rm-sub-pill',
          type: 'button',
          title: `点击编辑频道分支「${tr.name}」${tr.channel ? ' · #' + tr.channel : ''}`,
          text: `↳ ${tr.name}`,
          onclick: () => openTrackDialog(curProj, tr, { say }),
        }))
      ) : null,
      h('div', { class: 'pm-rm-legend' },
        h('span', { class: 'pm-rm-leg-item' }, h('span', { class: 'pm-rm-leg-line same' }), '同轨'),
        h('span', { class: 'pm-rm-leg-item' }, h('span', { class: 'pm-rm-leg-line cross' }), '跨分支'),
        h('span', { class: 'pm-rm-leg-item' }, h('span', { class: 'pm-rm-leg-line ok' }), '已打通')
      ),
      h('div', { class: 'pm-rm-bar-acts' }, addLaneBtn, addTaskBtn, addSubBtn, fsBtn),
    ].filter(Boolean));

    const visibleTasks = allTasks.filter((t) => {
      if (taskFilter === 'open') return t.status !== 'done';
      if (taskFilter === 'milestone') return Boolean(t.milestone);
      return true;
    });

    const { cols, phaseOf } = buildPhases(visibleTasks.length ? visibleTasks : allTasks);
    const phaseCols = cols.map((col, idx) => {
      const colAll = visibleTasks.filter((t) => phaseOf(t) === col.key);
      const colDone = colAll.filter((t) => t.status === 'done').length;
      const mainTasks = colAll.filter((t) => (t.track || 'main') === 'main');

      const headerBox = h('div', { class: 'pm-rm-phase-spine' },
        h('div', { class: 'pm-rm-phase-hd' },
          h('span', { class: 'pm-rm-step-no', text: `#${idx + 1}` }),
          h('b', { class: 'pm-rm-phase-title', text: col.label }),
          h('span', { class: 'pm-rm-col-cnt', text: `${colDone}/${colAll.length}` })
        ),
        mainTasks.length
          ? h('div', { class: 'pm-rm-phase-cards' }, ...mainTasks.map((t) => buildTaskCard(t, { crossTaskIds })))
          : h('div', { class: 'pm-rm-phase-empty', text: '主线无任务' })
      );
      spineHeaderEls.push(headerBox);

      const subBlocks = [];
      for (const tr of subTracks) {
        const trTasks = colAll.filter((t) => (t.track || 'main') === tr.id);
        if (!trTasks.length) continue;
        subBlocks.push(h('div', { class: 'pm-rm-sub-block' },
          h('div', { class: 'pm-rm-sub-block-hd' },
            h('span', { class: 'pm-rm-sub-block-name', text: `↳ ${tr.name || tr.id}` }),
            tr.channel ? h('button', {
              class: 'pm-rm-lane-ch',
              type: 'button',
              text: `#${tr.channel}`,
              onclick: () => { if (typeof onOpenChannel === 'function') onOpenChannel(tr.channel); },
            }) : null
          ),
          ...trTasks.map((t) => buildTaskCard(t, { crossTaskIds }))
        ));
      }

      return h('div', { class: 'pm-rm-h-col col-phase' },
        headerBox,
        subBlocks.length
          ? h('div', { class: 'pm-rm-phase-subs' }, ...subBlocks)
          : h('div', { class: 'pm-rm-leaf-end' }, h('span', { class: 'pm-rm-leaf-dot' }))
      );
    });

    boardEl.replaceChildren(h('div', { class: 'pm-rm-h-board is-phase-mode' }, ...phaseCols));
    scheduleDrawEdges();
  }

  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => scheduleDrawEdges()) : null;
  if (ro) ro.observe(canvasBox);

  renderBoard();

  return {
    projectId: proj.id,
    root,
    update(nextProj) {
      curProj = nextProj;
      renderBoard();
    },
    destroy() {
      destroyed = true;
      if (isFullscreen) setFullscreen(false);
      window.removeEventListener('keydown', onKeyDown);
      if (rafId) cancelAnimationFrame(rafId);
      if (ro) ro.disconnect();
    },
  };
}

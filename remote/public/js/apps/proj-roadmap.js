// Swimlane Roadmap (推进泳道图) tab for AmeMesh Projects.
// Displays main track + sub-project tracks as horizontal swimlanes across phase columns,
// with orthogonal Win98-style SVG dependency arrows (highlighting cross-track sync points).
import { h } from '../util.js';
import * as mesh from '../mesh.js';
import { confirmBox } from '../dialog.js';
import { TASK_STATUSES } from './proj-const.js';
import { LANE_FILTERS, LANE_STATE_LABEL, orderTracks, laneVisible, laneState, laneChips, laneStripCell } from './proj-lanes.js';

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
    const phaseOf = (t) => {
      const ph = String(t.phase || '').trim();
      return ph || '__unassigned__';
    };
    return { cols, phaseOf };
  }
  let maxD = 0;
  for (const d of depths.values()) if (d > maxD) maxD = d;
  const colCount = Math.max(1, maxD + 1);
  const cols = [];
  for (let i = 0; i < colCount; i++) {
    cols.push({ key: `stage-${i}`, label: `阶段 ${i + 1}` });
  }
  const phaseOf = (t) => `stage-${depths.get(t.id) || 0}`;
  return { cols, phaseOf };
}

export function openTrackDialog(proj, existingTrack, { say }) {
  const isEdit = Boolean(existingTrack);
  const isMain = isEdit && existingTrack.id === 'main';
  const isLane = isEdit && Boolean(existingTrack.visual); // visual branch lane: no lead, no channel
  const nodes = proj.nodes || [];
  const nameIn = h('input', {
    class: 'field',
    type: 'text',
    value: isEdit ? (existingTrack.name || '') : '',
    placeholder: '例如：GPU 求解器子项目 / 网格前处理',
  });
  const idIn = h('input', {
    class: 'field',
    type: 'text',
    value: isEdit ? (existingTrack.id || '') : '',
    disabled: isEdit,
    placeholder: '英文标识，如 sub-solver（留空自动生成）',
  });
  const chIn = h('input', {
    class: 'field',
    type: 'text',
    value: isEdit ? (existingTrack.channel || '') : '',
    disabled: isMain || isLane,
    placeholder: '绑定黑板频道名（留空与泳道 ID 同名）',
  });
  const leadSel = h('select', { class: 'field', disabled: isLane },
    h('option', { value: '', text: '（暂不指定负责人）' }),
    ...nodes.map((n) => h('option', {
      value: n.id,
      selected: isEdit && existingTrack.leadNodeId === n.id,
      text: `${n.alias || n.label || n.id} (${n.machine} · ${n.role || 'worker'})`,
    }))
  );
  const descIn = h('input', {
    class: 'field',
    type: 'text',
    value: isEdit ? (existingTrack.desc || '') : '',
    placeholder: '可选，说明该子项目目标与主线汇合方式',
  });

  const done = () => wrap.remove();
  const delBtn = (isEdit && !isMain)
    ? h('button', {
      class: 'btn no',
      type: 'button',
      text: '删除泳道',
      onclick: async () => {
        if (!(await confirmBox(`确定删除子泳道「${existingTrack.name}」吗？其下任务将保留并归入主线。`, { danger: true }))) return;
        done();
        const r = await mesh.track({ action: 'remove', projectId: proj.id, trackId: existingTrack.id });
        say(r.ok ? `已删除子泳道「${existingTrack.name}」` : (r.msg || '删除泳道失败'));
      },
    })
    : null;

  const form = h('form', { class: 'dlgbox xnote-dlg', autocomplete: 'off' },
    h('div', { class: 'dlgt' },
      h('span', { text: isEdit ? `编辑泳道：${existingTrack.name}` : '新建子项目泳道' }),
      h('button', { class: 'dlgx', type: 'button', text: '×', onclick: done })
    ),
    h('div', { class: 'dlgb' },
      h('label', { class: 'xnote-lbl', text: '泳道名称：' }),
      nameIn,
      h('label', { class: 'xnote-lbl', text: '泳道 ID：' }),
      idIn,
      h('label', { class: 'xnote-lbl', text: '负责人（小队长）：' }),
      leadSel,
      h('label', { class: 'xnote-lbl', text: '专属黑板频道：' }),
      chIn,
      h('label', { class: 'xnote-lbl', text: '说明：' }),
      descIn,
      isLane ? h('div', { class: 'pm-rm-dlg-hint', text: '提示：这是纯可视化的泳道分支，不建频道、不设负责人，仍归本项目 Master 管。' }) : null,
      !isMain && !isLane ? h('div', { class: 'pm-rm-dlg-hint', text: '提示：子泳道会自动创建同名黑板频道并仅订阅小队长，日常讨论不会打扰主 Master；当子泳道任务解锁主线任务、达成里程碑或受阻时，系统自动唤醒主 Master。' }) : null,
      h('div', { class: 'dlga' },
        delBtn,
        h('button', { class: 'btn', type: 'button', text: '取消', onclick: done }),
        h('button', { class: 'btn go', type: 'submit', text: isEdit ? '保存泳道' : '创建泳道' })
      )
    )
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = nameIn.value.trim();
    if (!name) { nameIn.focus(); return; }
    const trackId = isEdit ? existingTrack.id : idIn.value.trim();
    const channel = isMain ? 'main' : chIn.value.trim().replace(/^#+/, '');
    done();
    say(isEdit ? '正在保存泳道…' : '正在创建子项目泳道…');
    const r = await mesh.track({
      action: 'upsert',
      projectId: proj.id,
      ...(trackId ? { trackId } : {}),
      name,
      leadNodeId: leadSel.value || '',
      ...(channel ? { channel } : {}),
      desc: descIn.value.trim(),
    });
    say(r.ok ? (isEdit ? '已保存泳道设置' : `已创建子泳道「${name}」`) : (r.msg || '操作失败'));
  });
  form.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(); } });
  const wrap = h('div', { class: 'dlg' }, form);
  wrap.addEventListener('pointerdown', (e) => { if (e.target === wrap) done(); });
  document.body.append(wrap);
  nameIn.focus();
}

export function openTaskEditDialog(proj, existingTask, { say, defaultTrack = 'main', defaultPhase = '' }) {
  const isEdit = Boolean(existingTask);
  const nodes = proj.nodes || [];
  const tracks = Array.isArray(proj.tracks) && proj.tracks.length
    ? proj.tracks
    : [{ id: 'main', name: '主线' }];
  const existingTasks = proj.tasks || [];
  const existingPhases = [...new Set(existingTasks.map((t) => String(t.phase || '').trim()).filter(Boolean))];

  const titleIn = h('input', {
    class: 'field',
    type: 'text',
    value: isEdit ? (existingTask.title || '') : '',
    placeholder: '例如：完成网格接口定义与参考解校验',
  });
  const trackSel = h('select', { class: 'field' },
    ...tracks.map((tr) => h('option', {
      value: tr.id,
      selected: (isEdit ? (existingTask.track || 'main') : defaultTrack) === tr.id,
      text: `${tr.name} (${tr.id})`,
    }))
  );
  const phaseListId = `pm-rm-phases-${proj.id}`;
  const phaseDatalist = h('datalist', { id: phaseListId },
    ...existingPhases.map((ph) => h('option', { value: ph }))
  );
  const phaseIn = h('input', {
    class: 'field',
    type: 'text',
    list: phaseListId,
    value: isEdit ? (existingTask.phase || '') : (defaultPhase === '__unassigned__' ? '' : defaultPhase),
    placeholder: '例如：Phase 1 · 接口定稿（留空按依赖自动排布）',
  });
  const statusSel = h('select', { class: 'field' },
    ...TASK_STATUSES.map(([st, lbl]) => h('option', {
      value: st,
      selected: (isEdit ? (existingTask.status || 'pending') : 'pending') === st,
      text: lbl,
    }))
  );
  const ownerSel = h('select', { class: 'field' },
    h('option', { value: '', text: '（暂不指派，待认领）' }),
    ...nodes.map((n) => h('option', {
      value: n.id,
      selected: isEdit && existingTask.ownerNodeId === n.id,
      text: `${n.alias || n.label || n.id} (${n.machine} · ${n.role || 'worker'})`,
    }))
  );
  const milestoneChk = h('input', {
    type: 'checkbox',
    checked: isEdit ? Boolean(existingTask.milestone) : false,
  });
  const blockedIn = h('input', {
    class: 'field',
    type: 'text',
    value: isEdit && Array.isArray(existingTask.blockedBy) ? existingTask.blockedBy.join(', ') : '',
    placeholder: existingTasks.length
      ? `可选，逗号分隔前置任务 ID（可跨泳道），如 ${existingTasks.filter((x) => !isEdit || x.id !== existingTask.id).slice(0, 3).map((x) => x.id).join(', ')}`
      : '可选，逗号分隔前置任务 ID（可跨泳道）',
  });
  const descIn = h('textarea', {
    class: 'field xnote-ta',
    rows: 2,
    placeholder: '可选，任务详细说明或验收口径',
  });
  descIn.value = isEdit ? (existingTask.desc || '') : '';
  const boundIn = h('textarea', {
    class: 'field xnote-ta',
    rows: 2,
    placeholder: '可选，逗号或换行分隔允许修改的文件/目录边界',
  });
  boundIn.value = isEdit && Array.isArray(existingTask.boundaries) ? existingTask.boundaries.join('\n') : '';

  const done = () => wrap.remove();
  const delBtn = isEdit
    ? h('button', {
      class: 'btn no',
      type: 'button',
      text: '删除任务',
      onclick: async () => {
        if (!(await confirmBox(`确定删除任务 [${existingTask.id}]「${existingTask.title}」吗？`, { danger: true }))) return;
        done();
        const r = await mesh.task({ action: 'remove', projectId: proj.id, taskId: existingTask.id });
        say(r.ok ? `已删除任务 [${existingTask.id}]` : (r.msg || '删除任务失败'));
      },
    })
    : null;

  const form = h('form', { class: 'dlgbox xnote-dlg', autocomplete: 'off' },
    h('div', { class: 'dlgt' },
      h('span', { text: isEdit ? `编辑任务 [${existingTask.id}]` : '新建推进任务' }),
      h('button', { class: 'dlgx', type: 'button', text: '×', onclick: done })
    ),
    h('div', { class: 'dlgb' },
      h('label', { class: 'xnote-lbl', text: '任务标题：' }),
      titleIn,
      h('div', { class: 'pm-rm-dlg-grid' },
        h('div', {}, h('label', { class: 'xnote-lbl', text: '所属泳道：' }), trackSel),
        h('div', {}, h('label', { class: 'xnote-lbl', text: '所属阶段 (Phase)：' }), phaseIn, phaseDatalist)
      ),
      h('div', { class: 'pm-rm-dlg-grid' },
        h('div', {}, h('label', { class: 'xnote-lbl', text: '任务状态：' }), statusSel),
        h('div', {}, h('label', { class: 'xnote-lbl', text: '负责节点：' }), ownerSel)
      ),
      h('label', { class: 'pm-chk pm-rm-ms-chk' },
        milestoneChk,
        '标记为关键里程碑（子泳道达成时自动向主线汇报）'
      ),
      h('label', { class: 'xnote-lbl', text: '前置依赖 (blockedBy，支持跨泳道任务 ID)：' }),
      blockedIn,
      h('label', { class: 'xnote-lbl', text: '任务说明：' }),
      descIn,
      h('label', { class: 'xnote-lbl', text: '文件边界 (boundaries)：' }),
      boundIn,
      h('div', { class: 'dlga' },
        delBtn,
        h('button', { class: 'btn', type: 'button', text: '取消', onclick: done }),
        h('button', { class: 'btn go', type: 'submit', text: isEdit ? '保存更改' : '创建任务' })
      )
    )
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = titleIn.value.trim();
    if (!title) { titleIn.focus(); return; }
    const blockedBy = blockedIn.value.split(/[,，\s]+/).map((s) => s.trim()).filter((s) => s && (!isEdit || s !== existingTask.id));
    const boundaries = boundIn.value.split(/[\n,，]+/).map((s) => s.trim()).filter(Boolean);
    done();
    say(isEdit ? '正在保存任务…' : '正在创建任务…');
    const r = await mesh.task({
      action: isEdit ? 'update' : 'add',
      projectId: proj.id,
      ...(isEdit ? { taskId: existingTask.id } : {}),
      title,
      desc: descIn.value.trim(),
      track: trackSel.value || 'main',
      phase: phaseIn.value.trim(),
      milestone: milestoneChk.checked,
      status: statusSel.value,
      ownerNodeId: ownerSel.value || '',
      blockedBy,
      boundaries,
    });
    say(r.ok ? (isEdit ? `已更新任务 [${existingTask.id}]` : '已创建推进任务') : (r.msg || '操作失败'));
  });
  form.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(); } });
  const wrap = h('div', { class: 'dlg' }, form);
  wrap.addEventListener('pointerdown', (e) => { if (e.target === wrap) done(); });
  document.body.append(wrap);
  titleIn.focus();
}

// 绑定 missionId 的父任务：取子协作局名称与任务进度（子局不在列表里时只显示 ID）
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
  let filterMode = 'all'; // all | open | milestone
  let hoverTaskId = null;
  let destroyed = false;
  let rafId = 0;

  const summaryBar = h('div', { class: 'pm-rm-summary' });
  const filterSel = h('select', {
    class: 'field pm-rm-filter',
    onchange: (e) => { filterMode = e.target.value; renderBoard(); },
  },
    h('option', { value: 'all', text: '显示全部任务' }),
    h('option', { value: 'open', text: '仅未完成任务' }),
    h('option', { value: 'milestone', text: '仅关键里程碑' })
  );
  let laneFilter = 'all'; // all | idea | active (visual branch lanes only; main / sub-project tracks always shown)
  const laneSel = h('select', {
    class: 'field pm-rm-filter',
    onchange: (e) => { laneFilter = e.target.value; renderBoard(); },
  }, ...LANE_FILTERS.map(([v, t]) => h('option', { value: v, text: t })));
  const toolbar = h('div', { class: 'pm-rm-toolbar' },
    h('button', {
      class: 'btn go',
      type: 'button',
      text: '＋ 新建泳道 (子项目)',
      onclick: () => openTrackDialog(curProj, null, { say }),
    }),
    h('button', {
      class: 'btn',
      type: 'button',
      text: '＋ 新建任务',
      onclick: () => openTaskEditDialog(curProj, null, { say }),
    }),
    filterSel,
    laneSel,
    h('div', { class: 'pm-rm-legend' },
      h('span', { class: 'pm-rm-leg-item' }, h('span', { class: 'pm-rm-leg-line same' }), '同轨依赖'),
      h('span', { class: 'pm-rm-leg-item' }, h('span', { class: 'pm-rm-leg-line cross' }), '跨泳道关联'),
      h('span', { class: 'pm-rm-leg-item' }, h('span', { class: 'pm-rm-leg-line ok' }), '已打通')
    )
  );

  const stageWrap = h('div', { class: 'pm-rm-stage-wrap' });
  const gridEl = h('div', { class: 'pm-rm-grid' });
  const svgLayer = svgEl('svg', { class: 'pm-rm-svg', 'aria-hidden': 'true' });
  const canvasBox = h('div', { class: 'pm-rm-canvas' }, svgLayer, gridEl);
  stageWrap.append(canvasBox);

  const root = h('div', { class: 'pm-rm-root' }, summaryBar, toolbar, stageWrap);

  let cardEls = new Map(); // taskId -> HTMLElement
  let edgeRecords = []; // { from, to, cross, done, pathEl }

  function applyHoverHighlight() {
    if (!hoverTaskId) {
      for (const el of cardEls.values()) el.classList.remove('is-hi', 'is-dim');
      for (const rec of edgeRecords) rec.pathEl.classList.remove('is-hi', 'is-dim');
      return;
    }
    const related = new Set([hoverTaskId]);
    for (const rec of edgeRecords) {
      if (rec.from === hoverTaskId || rec.to === hoverTaskId) {
        related.add(rec.from);
        related.add(rec.to);
      }
    }
    for (const [id, el] of cardEls.entries()) {
      el.classList.toggle('is-hi', related.has(id));
      el.classList.toggle('is-dim', !related.has(id));
    }
    for (const rec of edgeRecords) {
      const hit = rec.from === hoverTaskId || rec.to === hoverTaskId;
      rec.pathEl.classList.toggle('is-hi', hit);
      rec.pathEl.classList.toggle('is-dim', !hit);
    }
  }

  function drawEdges() {
    if (destroyed) return;
    const baseRect = canvasBox.getBoundingClientRect();
    const w = Math.max(canvasBox.offsetWidth, canvasBox.scrollWidth, 1);
    const hPx = Math.max(canvasBox.offsetHeight, canvasBox.scrollHeight, 1);
    // Compensate for global UI zoom / CSS transform scale (e.g. Windose 115% scale)
    const scaleX = (baseRect.width > 0 && canvasBox.offsetWidth > 0) ? (baseRect.width / canvasBox.offsetWidth) : 1;
    const scaleY = (baseRect.height > 0 && canvasBox.offsetHeight > 0) ? (baseRect.height / canvasBox.offsetHeight) : 1;
    svgLayer.setAttribute('width', String(w));
    svgLayer.setAttribute('height', String(hPx));
    svgLayer.setAttribute('viewBox', `0 0 ${w} ${hPx}`);
    while (svgLayer.firstChild) svgLayer.removeChild(svgLayer.firstChild);

    const defs = svgEl('defs');
    const makeMarker = (id, cls) => {
      const m = svgEl('marker', {
        id,
        viewBox: '0 0 8 8',
        refX: '7',
        refY: '4',
        markerWidth: '6',
        markerHeight: '6',
        orient: 'auto',
      });
      m.appendChild(svgEl('path', { d: 'M0,1 L7,4 L0,7 Z', class: cls }));
      return m;
    };
    defs.appendChild(makeMarker('pm-rm-arr-same', 'pm-rm-arrow same'));
    defs.appendChild(makeMarker('pm-rm-arr-cross', 'pm-rm-arrow cross'));
    defs.appendChild(makeMarker('pm-rm-arr-ok', 'pm-rm-arrow ok'));
    svgLayer.appendChild(defs);

    const tasks = curProj.tasks || [];
    const byId = new Map(tasks.map((t) => [t.id, t]));
    edgeRecords = [];

    // Group edges sharing same source/target to offset orthogonal rails slightly
    const edges = [];
    for (const t of tasks) {
      if (!cardEls.has(t.id)) continue;
      for (const depId of t.blockedBy || []) {
        if (!cardEls.has(depId)) continue;
        const src = byId.get(depId);
        if (!src) continue;
        edges.push({
          from: depId,
          to: t.id,
          cross: (src.track || 'main') !== (t.track || 'main'),
          done: src.status === 'done',
        });
      }
    }

    edges.forEach((edge, idx) => {
      const fromEl = cardEls.get(edge.from);
      const toEl = cardEls.get(edge.to);
      if (!fromEl || !toEl) return;
      const r1 = fromEl.getBoundingClientRect();
      const r2 = toEl.getBoundingClientRect();
      const x1 = (r1.right - baseRect.left) / scaleX;
      const y1 = (r1.top + r1.height / 2 - baseRect.top) / scaleY;
      const x2 = (r2.left - baseRect.left) / scaleX;
      const y2 = (r2.top + r2.height / 2 - baseRect.top) / scaleY;

      let dStr;
      const laneOffset = ((idx % 3) - 1) * 4;
      if (x2 >= x1 + 12) {
        // Route vertical segment strictly inside the column gutter right before target card
        // so cross-column & cross-lane edges never cut across intermediate cards
        const gutterX = Math.max(x1 + 8, Math.round(x2 - 14 + laneOffset));
        dStr = `M ${x1} ${y1} H ${gutterX} V ${y2} H ${x2 - 2}`;
      } else {
        // Same column or backward dependency: exit bottom/top, travel in left gutter of target
        const goDown = y2 >= y1;
        const startY = (goDown ? (r1.bottom - baseRect.top) : (r1.top - baseRect.top)) / scaleY;
        const startX = Math.round((r1.left + r1.width / 2 - baseRect.left) / scaleX + laneOffset);
        const stubY = goDown ? startY + 8 : startY - 8;
        const entryX = Math.max(8, Math.round(x2 - 12 + laneOffset));
        dStr = `M ${startX} ${startY} V ${stubY} H ${entryX} V ${y2} H ${x2 - 2}`;
      }

      const kindCls = edge.done ? 'ok' : (edge.cross ? 'cross' : 'same');
      const markerId = edge.done ? 'pm-rm-arr-ok' : (edge.cross ? 'pm-rm-arr-cross' : 'pm-rm-arr-same');
      const pathEl = svgEl('path', {
        d: dStr,
        class: `pm-rm-edge ${kindCls}${edge.cross ? ' is-cross' : ''}`,
        'marker-end': `url(#${markerId})`,
      });
      svgLayer.appendChild(pathEl);
      edgeRecords.push({ ...edge, pathEl });
    });

    applyHoverHighlight();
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
    const nodes = p.nodes || [];
    const tracks = Array.isArray(p.tracks) && p.tracks.length
      ? p.tracks
      : [{ id: 'main', name: '主线', leadNodeId: '', channel: 'main' }];

    // Summary stats
    const total = allTasks.length;
    const counts = { pending: 0, in_progress: 0, review: 0, done: 0, blocked: 0 };
    const byId = new Map(allTasks.map((t) => [t.id, t]));
    const crossTaskIds = new Set();
    let crossEdgesCount = 0;
    for (const t of allTasks) {
      if (Object.prototype.hasOwnProperty.call(counts, t.status)) counts[t.status]++;
      for (const depId of t.blockedBy || []) {
        const src = byId.get(depId);
        if (src && (src.track || 'main') !== (t.track || 'main')) {
          crossEdgesCount++;
          crossTaskIds.add(src.id);
          crossTaskIds.add(t.id);
        }
      }
    }
    const pct = total ? Math.round((counts.done / total) * 100) : 0;

    summaryBar.replaceChildren(
      h('div', { class: 'pm-rm-prog-cell' },
        h('span', { class: 'pm-rm-prog-lbl', text: '整体推进' }),
        h('div', { class: 'pm-rm-meter' },
          h('div', { class: 'pm-rm-meter-fill', style: `width:${pct}%` })
        ),
        h('span', { class: 'pm-rm-prog-num', text: `${counts.done}/${total} (${pct}%)` })
      ),
      h('div', { class: 'pm-rm-stats' },
        ...TASK_STATUSES.map(([st, lbl]) =>
          h('span', { class: `pm-rm-stat st-${st}`, text: `${lbl} ${counts[st]}` })
        ),
        h('span', { class: 'pm-rm-stat is-cross', text: `泳道 ${tracks.length} · 跨轨关联 ${crossEdgesCount}` }),
        (() => {
          const linked = allTasks.filter((t) => t.missionId);
          if (!linked.length) return null;
          const accept = linked.filter((t) => t.status === 'review').length;
          return h('span', {
            class: `pm-rm-stat is-mission${accept ? ' has-accept' : ''}`,
            text: `子局任务 ${linked.length}${accept ? ` · 待验收 ${accept}` : ''}`,
          });
        })()
      )
    );

    const visibleTasks = allTasks.filter((t) => {
      if (filterMode === 'open') return t.status !== 'done';
      if (filterMode === 'milestone') return Boolean(t.milestone);
      return true;
    });

    if (!allTasks.length && tracks.length <= 1) {
      cardEls.clear();
      gridEl.replaceChildren(
        h('div', { class: 'pm-rm-empty' },
          h('b', { text: '尚未建立推进任务或子项目泳道' }),
          h('p', { text: '点击上方「＋ 新建泳道 (子项目)」拆分独立推进线，或点击「＋ 新建任务」/ 由 Master 调用 mesh_task 建立阶段任务与前置依赖，系统将自动绘制泳道推进图。' })
        )
      );
      scheduleDrawEdges();
      return;
    }

    const { cols, phaseOf } = buildPhases(visibleTasks.length ? visibleTasks : allTasks);
    gridEl.style.gridTemplateColumns = `150px repeat(${cols.length}, minmax(182px, 1fr))`;

    const children = [];
    // Corner header
    children.push(h('div', { class: 'pm-rm-corner', text: '泳道 / 推进阶段' }));
    // Column headers
    for (const col of cols) {
      const colTasks = allTasks.filter((t) => phaseOf(t) === col.key);
      const colDone = colTasks.filter((t) => t.status === 'done').length;
      children.push(h('div', { class: 'pm-rm-col-hd' },
        h('span', { class: 'pm-rm-col-title', text: col.label }),
        h('span', { class: 'pm-rm-col-cnt', text: `${colDone}/${colTasks.length}` })
      ));
    }

    cardEls = new Map();
    for (const { track: tr, depth } of orderTracks(tracks)) {
      if (!laneVisible(p, tr, laneFilter)) continue;
      const isMain = tr.id === 'main';
      const isLane = Boolean(tr.visual);
      const laneTasks = allTasks.filter((t) => (t.track || 'main') === tr.id);
      const laneDone = laneTasks.filter((t) => t.status === 'done').length;
      const lanePct = laneTasks.length ? Math.round((laneDone / laneTasks.length) * 100) : 0;
      const leadNode = tr.leadNodeId
        ? nodes.find((n) => n.id === tr.leadNodeId || n.alias === tr.leadNodeId)
        : (isMain ? nodes.find((n) => n.role === 'master') : null);
      const leadName = leadNode ? (leadNode.alias || leadNode.label || leadNode.id) : (tr.leadNodeId || '');

      const lnState = isLane ? laneState(p, tr) : '';
      children.push(h('div', {
        class: `pm-rm-lane-hd${isMain ? ' is-main' : (isLane ? ` is-lane st-${lnState}` : ' is-sub')}`,
        ...(depth ? { style: `padding-left: calc(var(--sp-4) + ${depth * 12}px)` } : {}),
      },
        h('div', { class: 'pm-rm-lane-top' },
          h('span', { class: `pm-rm-lane-tag${isMain ? ' main' : (isLane ? ' lane' : ' sub')}`, text: isMain ? '主线' : (isLane ? '↳ 分支' : '子泳道') }),
          h('b', { class: 'pm-rm-lane-name', text: tr.name || tr.id, title: tr.desc || tr.name || tr.id })
        ),
        isLane ? h('div', { class: 'pm-rm-lane-meta' },
          h('span', { class: `pm-ln-state st-${lnState}`, text: LANE_STATE_LABEL[lnState] || lnState })
        ) : h('div', { class: 'pm-rm-lane-meta' },
          leadName ? h('span', { class: 'pm-rm-lane-lead', text: `@${leadName}` }) : h('span', { class: 'pm-rm-lane-lead muted', text: '未定负责人' }),
          tr.channel ? h('button', {
            class: 'pm-rm-lane-ch',
            type: 'button',
            title: `跳转到黑板 #${tr.channel} 频道`,
            text: `#${tr.channel}`,
            onclick: () => { if (typeof onOpenChannel === 'function') onOpenChannel(tr.channel); },
          }) : null
        ),
        isLane && laneTasks.length ? laneChips(p, tr, { compact: true }) : null,
        isLane && !laneTasks.length ? null : h('div', { class: 'pm-rm-lane-prog' },
          h('div', { class: 'pm-rm-meter sm' },
            h('div', { class: 'pm-rm-meter-fill', style: `width:${lanePct}%` })
          ),
          h('span', { class: 'pm-rm-lane-cnt', text: `${laneDone}/${laneTasks.length}` })
        ),
        h('div', { class: 'pm-rm-lane-acts' },
          h('button', {
            class: 'btn pm-rm-mini-btn',
            type: 'button',
            text: '＋任务',
            onclick: () => openTaskEditDialog(curProj, null, { say, defaultTrack: tr.id }),
          }),
          h('button', {
            class: 'btn pm-rm-mini-btn',
            type: 'button',
            text: '编辑',
            onclick: () => openTrackDialog(curProj, tr, { say }),
          })
        )
      ));

      if (isLane && !laneTasks.length) { // a lane without tasks: one row-wide strip with its docs / nodes / artifacts
        children.push(laneStripCell(p, tr));
        continue;
      }
      for (const col of cols) {
        const cellTasks = visibleTasks.filter((t) => (t.track || 'main') === tr.id && phaseOf(t) === col.key);
        const cell = h('div', { class: `pm-rm-cell${isMain ? ' is-main' : ' is-sub'}` },
          ...cellTasks.map((t) => {
            const owner = nodes.find((n) => n.id === t.ownerNodeId);
            const ownerName = owner ? (owner.alias || owner.label || owner.id) : (t.ownerNodeId || '待认领');
            const st = t.status || 'pending';
            const isCross = crossTaskIds.has(t.id);
            const deps = Array.isArray(t.blockedBy) ? t.blockedBy.filter(Boolean) : [];
            const mission = missionOfTask(t);
            const awaitingAccept = st === 'review' && Boolean(mission);
            const card = h('div', {
              class: `pm-rm-card st-${st}${t.milestone ? ' is-ms' : ''}${isCross ? ' is-cross' : ''}${mission ? ' has-mission' : ''}${awaitingAccept ? ' is-accept' : ''}`,
              'data-task-id': t.id,
              tabindex: '0',
              title: `${t.title || ''}${t.desc ? '\n' + t.desc : ''}`,
              onclick: () => openTaskEditDialog(curProj, t, { say }),
              onmouseenter: () => { hoverTaskId = t.id; applyHoverHighlight(); },
              onmouseleave: () => { hoverTaskId = null; applyHoverHighlight(); },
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
            cardEls.set(t.id, card);
            return card;
          })
        );
        children.push(cell);
      }
    }

    gridEl.replaceChildren(...children);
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
      if (rafId) cancelAnimationFrame(rafId);
      if (ro) ro.disconnect();
    },
  };
}

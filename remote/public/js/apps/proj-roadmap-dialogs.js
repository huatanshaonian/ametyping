// Modal dialogs for Project Canvas (项目画布 / Canvas):
//   - openLaneComposeDialog: add/edit visual branch lane (构想 vs 待办, parent track, docs, optional @master board alert)
//   - openTrackDialog: edit/create sub-project track (delegates visual lanes to openLaneComposeDialog)
//   - openTaskEditDialog: create/edit roadmap task
//   - notifyMasterAboutLane: post concise @master notice on main board so Master reads the lane update
import { h } from '../util.js';
import * as mesh from '../mesh.js';
import { confirmBox } from '../dialog.js';
import { TASK_STATUSES } from './proj-const.js';
import { isLanePlanned, laneState, LANE_STATE_LABEL, orderTracks, parseLaneTitle } from './proj-lanes.js';

function parentNameOf(proj, parentId) {
  if (!parentId || parentId === 'main') return '主线';
  const hit = (proj.tracks || []).find((t) => t && t.id === parentId);
  return hit ? parseLaneTitle(hit.name, false).title : parentId;
}

export async function notifyMasterAboutLane(proj, lane, { say, mode = 'ping', extraNote = '' } = {}) {
  const st = laneState(proj, lane);
  const stLabel = LANE_STATE_LABEL[st] || (isLanePlanned(lane) ? '待办' : '构想');
  const pName = parentNameOf(proj, lane.parentTrackId);
  const head = mode === 'create'
    ? `用户在项目画布新增${stLabel}`
    : (mode === 'edit' ? `用户更新了项目画布${stLabel}` : `用户请你阅读项目画布${stLabel}`);
  const sum = String(lane.summary || '').trim();
  const desc = String(lane.desc || '').trim();
  const docs = Array.isArray(lane.docs) ? lane.docs.map((d) => d.path).filter(Boolean) : [];
  const lines = [
    `@master [${head}] 挂在「${pName}」下：「${lane.name}」`,
    sum ? `总结：${sum}` : null,
    desc ? `说明：${desc}` : null,
    docs.length ? `文档：${docs.slice(0, 4).join('、')}` : null,
    extraNote ? `补充：${extraNote}` : null,
    '请阅读并在黑板回复或按需排期。',
  ].filter(Boolean);
  const r = await mesh.postBoard({
    projectId: proj.id,
    channel: 'main',
    agent: '用户',
    kind: 'note',
    text: lines.join('\n'),
  });
  if (typeof say === 'function') {
    say(r && r.ok ? `已提醒 @master 阅读「${lane.name}」` : ((r && r.msg) || '提醒 @master 失败'));
  }
  return r;
}

export function openLaneComposeDialog(proj, existingLane, { say, defaultParent = 'main', defaultPlanned = false } = {}) {
  const isEdit = Boolean(existingLane);
  const tracks = (proj.tracks || []).filter((t) => t && t.id !== 'main');
  const ordered = orderTracks(tracks);

  // Exclude self and descendants from parent candidates to avoid cycles
  const blockedIds = new Set();
  if (isEdit) {
    blockedIds.add(existingLane.id);
    let grew = true;
    while (grew) {
      grew = false;
      for (const t of tracks) {
        if (t.visual && blockedIds.has(t.parentTrackId) && !blockedIds.has(t.id)) {
          blockedIds.add(t.id);
          grew = true;
        }
      }
    }
  }

  let planned = isEdit ? isLanePlanned(existingLane) : Boolean(defaultPlanned);
  const btnIdea = h('button', {
    class: 'btn pm-rm-stage-btn' + (!planned ? ' on' : ''),
    type: 'button',
    text: '◌ 构想（有灵感，暂未排计划）',
    onclick: () => { planned = false; syncStageBtns(); },
  });
  const btnTodo = h('button', {
    class: 'btn pm-rm-stage-btn' + (planned ? ' on' : ''),
    type: 'button',
    text: '☐ 待办（已有计划，待推进）',
    onclick: () => { planned = true; syncStageBtns(); },
  });
  const syncStageBtns = () => {
    btnIdea.classList.toggle('on', !planned);
    btnTodo.classList.toggle('on', planned);
  };

  const nameIn = h('input', {
    class: 'field',
    type: 'text',
    value: isEdit ? (existingLane.name || '') : '',
    placeholder: '例如：FDTD 共形几何缓存 / 邻频 LU 预条件试验（不用写「待办：」前缀）',
  });

  const initParent = isEdit ? (existingLane.parentTrackId || 'main') : (defaultParent || 'main');
  const parentSel = h('select', { class: 'field' },
    h('option', { value: 'main', selected: initParent === 'main', text: '● 主线（作为一级主干推进块）' }),
    ...ordered
      .filter(({ track: t }) => !blockedIds.has(t.id))
      .map(({ track: t, depth }) => h('option', {
        value: t.id,
        selected: initParent === t.id,
        text: `${'　'.repeat(depth)}↳ ${parseLaneTitle(t.name, depth > 0).title}`,
      }))
  );

  const sumIn = h('input', {
    class: 'field',
    type: 'text',
    maxlength: '160',
    value: isEdit ? (existingLane.summary || '') : '',
    placeholder: '可选，一句精炼结论或要点（画布卡片上优先展示，留空则取下方展开说明前两行）',
  });

  const descIn = h('textarea', {
    class: 'field xnote-ta',
    rows: 4,
    placeholder: '展开写清楚想法、实测数据、计划步骤或编号清单（上限 4000 字，点开卡片可完整展开阅读）…',
  });
  descIn.value = isEdit ? (existingLane.desc || '') : '';

  const docsIn = h('textarea', {
    class: 'field xnote-ta',
    rows: 2,
    placeholder: '可选，每行一条相关文档路径，如 docs/ideas/rom_vvd.md',
  });
  docsIn.value = isEdit && Array.isArray(existingLane.docs)
    ? existingLane.docs.map((d) => d && d.path).filter(Boolean).join('\n')
    : '';

  const notifyChk = h('input', {
    type: 'checkbox',
    checked: !isEdit,
  });

  const done = () => wrap.remove();
  const delBtn = isEdit
    ? h('button', {
      class: 'btn no',
      type: 'button',
      text: '删除分支',
      onclick: async () => {
        if (!(await confirmBox(`确定删除画布分支「${existingLane.name}」吗？其下任务将归入主线。`, { danger: true }))) return;
        done();
        const r = await mesh.track({ action: 'remove', projectId: proj.id, trackId: existingLane.id });
        say(r && r.ok ? `已删除分支「${existingLane.name}」` : ((r && r.msg) || '删除失败'));
      },
    })
    : null;

  const form = h('form', { class: 'dlgbox xnote-dlg pm-rm-lane-dlg', autocomplete: 'off' },
    h('div', { class: 'dlgt' },
      h('span', { text: isEdit ? `编辑画布分支：${existingLane.name}` : '挂一条新灵感 / 待办到项目画布' }),
      h('button', { class: 'dlgx', type: 'button', text: '×', onclick: done })
    ),
    h('div', { class: 'dlgb' },
      h('label', { class: 'xnote-lbl', text: '阶段归类（构想 vs 待办）：' }),
      h('div', { class: 'pm-rm-stage-row' }, btnIdea, btnTodo),
      h('label', { class: 'xnote-lbl', text: '分支名称：' }),
      nameIn,
      h('label', { class: 'xnote-lbl', text: '从哪条主线 / 分支长出来：' }),
      parentSel,
      h('label', { class: 'xnote-lbl', text: '一句话总结（可选，卡片摘要）：' }),
      sumIn,
      h('label', { class: 'xnote-lbl', text: '展开说明 / 详细计划（上限 4000 字）：' }),
      descIn,
      h('label', { class: 'xnote-lbl', text: '关联文档路径（可选，每行一条）：' }),
      docsIn,
      h('label', { class: 'pm-chk pm-rm-notify-chk' },
        notifyChk,
        '保存后在主黑板 @master 提醒主控阅读这条记录'
      ),
      h('div', { class: 'dlga' },
        delBtn,
        h('button', { class: 'btn', type: 'button', text: '取消', onclick: done }),
        h('button', { class: 'btn go', type: 'submit', text: isEdit ? '保存更改' : '挂上画布' })
      )
    )
  );

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = nameIn.value.trim();
    if (!name) { nameIn.focus(); return; }
    const parentVal = parentSel.value || 'main';
    const summary = sumIn.value.trim();
    const desc = descIn.value.trim();
    const prevDocs = isEdit && Array.isArray(existingLane.docs) ? existingLane.docs : [];
    const docs = docsIn.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).map((p) => {
      const prev = prevDocs.find((d) => d && d.path === p);
      return prev ? { ...prev, path: p } : { path: p };
    });
    const shouldNotify = notifyChk.checked;
    done();

    if (isEdit) {
      say('正在保存画布分支…');
      const r = await mesh.track({
        action: 'upsert',
        projectId: proj.id,
        trackId: existingLane.id,
        name,
        parentTrackId: parentVal,
        planned,
        summary,
        desc,
        docs,
      });
      if (!r || !r.ok) { say((r && r.msg) || '保存失败'); return; }
      const saved = r.track || { ...existingLane, name, parentTrackId: parentVal, planned, summary, desc, docs };
      if (shouldNotify) await notifyMasterAboutLane(proj, saved, { say, mode: 'edit' });
      else say(`已保存「${name}」${r.warning ? '（提示：' + r.warning + '）' : ''}`);
      return;
    }

    say('正在挂上画布分支…');
    const payload = {
      action: 'lane_add',
      projectId: proj.id,
      name,
      parent: parentVal,
      planned,
      ...(summary ? { summary } : {}),
      desc,
      docs,
    };
    let r = await mesh.task(payload);
    if (r && r.ok && r.needsConfirm) {
      const simNames = (r.similar || []).map((x) => `「${x.name}」`).join('、');
      const go = await confirmBox(`已有相近分支 ${simNames}，确定作为新分支「${name}」单独挂出吗？`);
      if (!go) { say('已取消新建'); return; }
      r = await mesh.task({ ...payload, confirmNew: true });
    }
    if (!r || !r.ok) { say((r && r.msg) || '挂上画布失败'); return; }
    const createdTrack = (r.project && (r.project.tracks || []).find((t) => t.id === (r.lane && r.lane.id)))
      || { id: r.lane && r.lane.id, name, parentTrackId: parentVal, planned, summary, desc, docs, visual: true };
    if (shouldNotify) await notifyMasterAboutLane(proj, createdTrack, { say, mode: 'create' });
    else say(`已挂上${planned ? '待办' : '构想'}「${name}」${r.warning ? '（提示：' + r.warning + '）' : ''}`);
  });

  form.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(); } });
  const wrap = h('div', { class: 'dlg' }, form);
  wrap.addEventListener('pointerdown', (e) => { if (e.target === wrap) done(); });
  document.body.append(wrap);
  nameIn.focus();
}

export function openTrackDialog(proj, existingTrack, { say }) {
  if (existingTrack && existingTrack.visual) {
    openLaneComposeDialog(proj, existingTrack, { say });
    return;
  }
  const isEdit = Boolean(existingTrack);
  const isMain = isEdit && existingTrack.id === 'main';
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
    disabled: isMain,
    placeholder: '绑定黑板频道名（留空与分支 ID 同名）',
  });
  const leadSel = h('select', { class: 'field' },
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
      text: '删除分支',
      onclick: async () => {
        if (!(await confirmBox(`确定删除频道分支「${existingTrack.name}」吗？其下任务将保留并归入主线。`, { danger: true }))) return;
        done();
        const r = await mesh.track({ action: 'remove', projectId: proj.id, trackId: existingTrack.id });
        say(r.ok ? `已删除频道分支「${existingTrack.name}」` : (r.msg || '删除分支失败'));
      },
    })
    : null;

  const form = h('form', { class: 'dlgbox xnote-dlg', autocomplete: 'off' },
    h('div', { class: 'dlgt' },
      h('span', { text: isEdit ? `编辑频道分支：${existingTrack.name}` : '新建独立频道分支' }),
      h('button', { class: 'dlgx', type: 'button', text: '×', onclick: done })
    ),
    h('div', { class: 'dlgb' },
      h('label', { class: 'xnote-lbl', text: '分支名称：' }),
      nameIn,
      h('label', { class: 'xnote-lbl', text: '分支 ID：' }),
      idIn,
      h('label', { class: 'xnote-lbl', text: '负责人（小队长）：' }),
      leadSel,
      h('label', { class: 'xnote-lbl', text: '专属黑板频道：' }),
      chIn,
      h('label', { class: 'xnote-lbl', text: '说明：' }),
      descIn,
      !isMain ? h('div', { class: 'pm-rm-dlg-hint', text: '提示：独立频道分支会自动创建同名黑板频道并仅订阅小队长；若只想在项目画布记录灵感或方向分支，请点顶部「＋ 挂灵感/待办」。' }) : null,
      h('div', { class: 'dlga' },
        delBtn,
        h('button', { class: 'btn', type: 'button', text: '取消', onclick: done }),
        h('button', { class: 'btn go', type: 'submit', text: isEdit ? '保存分支' : '创建分支' })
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
    say(isEdit ? '正在保存分支…' : '正在创建频道分支…');
    const r = await mesh.track({
      action: 'upsert',
      projectId: proj.id,
      ...(trackId ? { trackId } : {}),
      name,
      leadNodeId: leadSel.value || '',
      ...(channel ? { channel } : {}),
      desc: descIn.value.trim(),
    });
    say(r.ok ? (isEdit ? '已保存分支设置' : `已创建频道分支「${name}」`) : (r.msg || '操作失败'));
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
      ? `可选，逗号分隔前置任务 ID（可跨分支），如 ${existingTasks.filter((x) => !isEdit || x.id !== existingTask.id).slice(0, 3).map((x) => x.id).join(', ')}`
      : '可选，逗号分隔前置任务 ID（可跨分支）',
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
        h('div', {}, h('label', { class: 'xnote-lbl', text: '所属画布分支：' }), trackSel),
        h('div', {}, h('label', { class: 'xnote-lbl', text: '所属阶段 (Phase)：' }), phaseIn, phaseDatalist)
      ),
      h('div', { class: 'pm-rm-dlg-grid' },
        h('div', {}, h('label', { class: 'xnote-lbl', text: '任务状态：' }), statusSel),
        h('div', {}, h('label', { class: 'xnote-lbl', text: '负责节点：' }), ownerSel)
      ),
      h('label', { class: 'pm-chk pm-rm-ms-chk' },
        milestoneChk,
        '标记为关键里程碑（子分支达成时自动向主线汇报）'
      ),
      h('label', { class: 'xnote-lbl', text: '前置依赖 (blockedBy，支持跨分支任务 ID)：' }),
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

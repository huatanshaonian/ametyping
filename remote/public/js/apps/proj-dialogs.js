// Modal dialogs for AmeMesh Projects (watchdog, triggers, spawn, bind, link, send, workspaces, transfers).
import { h } from '../util.js';
import * as net from '../net.js';
import * as mesh from '../mesh.js';
import * as catalog from '../fs-catalog.js';

export async function openWatchdogConfigDialog({ say }) {
  say('正在读取看门狗配置…');
  const res = await mesh.getConfig();
  const cfg = (res && res.ok && res.config) ? res.config : {};
  const val = (k, def) => (cfg[k] != null ? cfg[k] : def);

  const f = {
    idleNudgeMin: h('input', { class: 'field', type: 'number', min: '1', step: '1', value: String(val('idleNudgeMin', 3)) }),
    idleAlertMin: h('input', { class: 'field', type: 'number', min: '1', step: '1', value: String(val('idleAlertMin', 10)) }),
    askingAlertMin: h('input', { class: 'field', type: 'number', min: '1', step: '1', value: String(val('askingAlertMin', 10)) }),
    silentAlertMin: h('input', { class: 'field', type: 'number', min: '1', step: '1', value: String(val('silentAlertMin', 60)) }),
    loopWindowMin: h('input', { class: 'field', type: 'number', min: '1', step: '1', value: String(val('loopWindowMin', 10)) }),
    loopCount: h('input', { class: 'field', type: 'number', min: '2', step: '1', value: String(val('loopCount', 5)) }),
    loopNudge: h('input', { type: 'checkbox', checked: val('loopNudge', true) !== false }),
    autoRestart: h('input', { type: 'checkbox', checked: val('autoRestart', true) !== false }),
    restartWindowMin: h('input', { class: 'field', type: 'number', min: '1', step: '1', value: String(val('restartWindowMin', 30)) }),
    offlineAlertMin: h('input', { class: 'field', type: 'number', min: '1', step: '1', value: String(val('offlineAlertMin', 2)) }),
    mentionTimeoutMin: h('input', { class: 'field', type: 'number', min: '1', step: '1', value: String(val('mentionTimeoutMin', 10)) }),
    swarmStallMin: h('input', { class: 'field', type: 'number', min: '1', step: '1', value: String(val('swarmStallMin', 5)) }),
    folderPollSec: h('input', { class: 'field', type: 'number', min: '5', step: '5', value: String(val('folderPollSec', 30)) }),
    triggerMaxPerHour: h('input', { class: 'field', type: 'number', min: '1', step: '1', value: String(val('triggerMaxPerHour', 6)) }),
  };

  const done = () => wrap.remove();
  const form = h('form', { class: 'dlgbox xnote-dlg pm-wd-dlg', autocomplete: 'off' },
    h('div', { class: 'dlgt' }, h('span', { text: '看门狗与触发器参数配置 (W1~W8)' }), h('button', { class: 'dlgx', type: 'button', text: '×', onclick: done })),
    h('div', { class: 'dlgb' },
      h('div', { class: 'pm-wd-sec', text: '基础看门狗阈值 (W1~W6)' }),
      h('div', { class: 'pm-wd-grid' },
        h('label', { text: 'W1 空闲提醒汇报超时(分钟)：' }), f.idleNudgeMin,
        h('label', { text: 'W1 空闲升级告警追加(分钟)：' }), f.idleAlertMin,
        h('label', { text: 'W2 权限确认卡死超时(分钟)：' }), f.askingAlertMin,
        h('label', { text: 'W3 连续工作无汇报超时(分钟)：' }), f.silentAlertMin,
        h('label', { text: 'W4 错误循环检测窗口(分钟)：' }), f.loopWindowMin,
        h('label', { text: 'W4 同错重复触发次数阈值：' }), f.loopCount,
        h('label', { class: 'pm-wd-chk' }, f.loopNudge, 'W4 检测到错误死循环时自动发消息提醒停止盲试'),
        h('label', { class: 'pm-wd-chk' }, f.autoRestart, 'W5 会话意外退出时自动唤醒恢复 (窗口期内最多1次)'),
        h('label', { text: 'W5 重启次数统计窗口(分钟)：' }), f.restartWindowMin,
        h('label', { text: 'W6 机器掉线告警超时(分钟)：' }), f.offlineAlertMin
      ),
      h('div', { class: 'pm-wd-sec', text: 'Swarm 协同看门狗阈值 (W7~W8)' }),
      h('div', { class: 'pm-wd-grid' },
        h('label', { text: 'W7 点名未回帖超时(分钟)：' }), f.mentionTimeoutMin,
        h('label', { text: 'W8 全组停滞超时(分钟)：' }), f.swarmStallMin
      ),
      h('div', { class: 'pm-wd-sec', text: '目录文件触发器参数' }),
      h('div', { class: 'pm-wd-grid' },
        h('label', { text: '目录轮询周期(秒)：' }), f.folderPollSec,
        h('label', { text: '每小时最多触发次数：' }), f.triggerMaxPerHour
      ),
      h('div', { class: 'dlga' },
        h('button', { class: 'btn', type: 'button', text: '取消', onclick: done }),
        h('button', { class: 'btn go', type: 'submit', text: '保存配置' })
      )
    )
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const num = (el, d) => {
      const n = Number(el.value);
      return Number.isFinite(n) && n > 0 ? n : d;
    };
    const patch = {
      idleNudgeMin: num(f.idleNudgeMin, 3),
      idleAlertMin: num(f.idleAlertMin, 10),
      askingAlertMin: num(f.askingAlertMin, 10),
      silentAlertMin: num(f.silentAlertMin, 60),
      loopWindowMin: num(f.loopWindowMin, 10),
      loopCount: num(f.loopCount, 5),
      loopNudge: f.loopNudge.checked,
      autoRestart: f.autoRestart.checked,
      restartWindowMin: num(f.restartWindowMin, 30),
      offlineAlertMin: num(f.offlineAlertMin, 2),
      mentionTimeoutMin: num(f.mentionTimeoutMin, 10),
      swarmStallMin: num(f.swarmStallMin, 5),
      folderPollSec: num(f.folderPollSec, 30),
      triggerMaxPerHour: num(f.triggerMaxPerHour, 6),
    };
    done();
    say('正在保存看门狗参数…');
    const r = await mesh.saveConfig(patch);
    say(r && r.ok ? '已保存看门狗参数 (W1~W8)' : ((r && r.msg) || '保存配置失败'));
  });
  form.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(); } });
  const wrap = h('div', { class: 'dlg' }, form);
  wrap.addEventListener('pointerdown', (e) => { if (e.target === wrap) done(); });
  document.body.append(wrap);
  f.mentionTimeoutMin.focus();
}

export function openAddTriggerDialog(proj, { say }) {
  const machines = net.state.sessions.map((m) => m.machine);
  const machSel = h('select', { class: 'field' }, ...machines.map((m) => h('option', { value: m, text: m })));
  const pathIn = h('input', { class: 'field', type: 'text', placeholder: '需在项目授权工作区内，如 /data/cem_results' });
  const wsQuick = (proj.workspaces || []).length ? h('select', {
    class: 'field',
    onchange: (e) => {
      if (!e.target.value) return;
      const [m, p] = e.target.value.split('|');
      machSel.value = m;
      pathIn.value = p;
    },
  },
    h('option', { value: '', text: '— 从项目已授权文件夹快选 —' }),
    ...(proj.workspaces || []).map((w) => h('option', { value: `${w.machine}|${w.path}`, text: `${w.machine} : ${w.path}` }))
  ) : null;
  const globIn = h('input', { class: 'field', type: 'text', value: '*.ffe', placeholder: '如 *.ffe, *.out, *.csv 或 *' });
  const labelIn = h('input', { class: 'field', type: 'text', placeholder: '如：FEKO 远场结果生成触发' });
  const nodeSel = h('select', { class: 'field' },
    h('option', { value: '', text: '（默认通知 Master 主控节点）' }),
    ...(proj.nodes || []).map((n) => h('option', { value: n.id, text: `${n.alias || n.id} (${n.machine})` }))
  );

  const done = () => wrap.remove();
  const form = h('form', { class: 'dlgbox xnote-dlg', autocomplete: 'off' },
    h('div', { class: 'dlgt' }, h('span', { text: '添加跨机目录文件触发器' }), h('button', { class: 'dlgx', type: 'button', text: '×', onclick: done })),
    h('div', { class: 'dlgb' },
      wsQuick ? h('label', { class: 'xnote-lbl', text: '从项目授权工作区选择：' }) : null,
      wsQuick,
      h('label', { class: 'xnote-lbl', text: '监听电脑与目录路径：' }),
      h('div', { style: 'display:flex;gap:6px' }, machSel, pathIn),
      h('label', { class: 'xnote-lbl', text: '文件名匹配通配符与触发器名称：' }),
      h('div', { style: 'display:flex;gap:6px' }, globIn, labelIn),
      h('label', { class: 'xnote-lbl', text: '文件就绪后唤醒的目标节点：' }),
      nodeSel,
      h('div', { class: 'dlga' },
        h('button', { class: 'btn', type: 'button', text: '取消', onclick: done }),
        h('button', { class: 'btn go', type: 'submit', text: '保存并开启监听' })
      )
    )
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!machSel.value || !pathIn.value.trim()) return;
    done();
    const r = await mesh.trigger({
      projectId: proj.id,
      type: 'folder',
      machine: machSel.value,
      path: pathIn.value.trim(),
      glob: globIn.value.trim() || '*',
      label: labelIn.value.trim(),
      targetNodeId: nodeSel.value || '',
    });
    say(r.ok ? '已添加目录文件触发器' : (r.msg || '添加失败'));
  });
  const wrap = h('div', { class: 'dlg' }, form);
  document.body.append(wrap);
}

export function openSpawnDialog(proj, { say }) {
  const machines = net.state.sessions.map((m) => m.machine);
  const machSel = h('select', { class: 'field' },
    ...machines.map((m) => h('option', { value: m, text: m }))
  );
  const cwdIn = h('input', { class: 'field', type: 'text', placeholder: '例如：/data/cem_solver 或 D:\\feko_data' });
  // Quick-fill from project workspaces
  const wsQuick = (proj.workspaces || []).length ? h('select', {
    class: 'field',
    onchange: (e) => {
      if (!e.target.value) return;
      const [m, p] = e.target.value.split('|');
      machSel.value = m;
      cwdIn.value = p;
    },
  },
    h('option', { value: '', text: '— 快速选择本项目已授权文件夹 —' }),
    ...(proj.workspaces || []).map((w) => h('option', { value: `${w.machine}|${w.path}`, text: `${w.machine} : ${w.path} (${w.tagLabel || w.mode})` }))
  ) : null;

  const isCowork = proj && proj.mode === 'cowork';
  const DEFAULT_STOP_BY_ROLE = {
    worker: '产出结果图表与误差数据后立即停下汇报，等待主控会话 Review',
    discuss: '与用户自由讨论推敲；用户拍板要求同步时发黑板 @master，敲 /exit 或关窗即自动归档',
    verifier: '只读核查代码/测试/产物，通过则静默批准，不达标则打回返工',
    peer: '平级搭档协作，结论用 mesh_send 或黑板同步，无需交卷；关窗或 /exit 自动归档',
  };
  const roleSel = h('select', { class: 'field', style: 'flex:1.25', title: '节点职责角色：Cowork 搭档默认独立 worktree 防冲突、免交卷催促、关窗自动归档' },
    h('option', { value: 'worker', text: 'Worker 执行节点 (领契约交卷)', selected: !isCowork }),
    h('option', { value: 'discuss', text: 'Discuss 人机讨论 (关窗自动归档)' }),
    h('option', { value: 'verifier', text: 'Verifier 只读验收 (独立复核)' }),
    h('option', { value: 'peer', text: 'Cowork 平级搭档 (默认 worktree)', selected: isCowork })
  );
  const poolSel = h('select', { class: 'field', style: 'flex:1.15', title: '模型能力池：由服务端路由按实时额度健康度自动选模型并故障回落' },
    h('option', { value: 'fast-coder', text: 'fast-coder (日常开发/跑批)' }),
    h('option', { value: 'flagship', text: 'flagship (复杂攻坚/验收)' }),
    h('option', { value: 'heavy-reasoner', text: 'heavy-reasoner (强推理/架构)' })
  );
  mesh.getPools().then((res) => {
    const names = Object.keys((res && res.pools) || {}).filter((p) => p !== 'image-gen');
    if (!names.length) return;
    const cur = poolSel.value || 'fast-coder';
    const labels = {
      'fast-coder': 'fast-coder (日常开发/跑批)',
      flagship: 'flagship (复杂攻坚/验收)',
      'heavy-reasoner': 'heavy-reasoner (强推理/架构)',
    };
    poolSel.replaceChildren(...names.map((p) => h('option', { value: p, text: labels[p] || p, selected: p === cur })));
  }).catch(() => {});

  const toolSel = h('select', { class: 'field', style: 'flex:1', title: '默认由模型池自动挑额度健康的 Agent；仅在确需指定客户端时限定' },
    h('option', { value: '', text: '自动选 Agent (推荐)' }),
    h('option', { value: 'claude', text: '限定 Claude Code' }),
    h('option', { value: 'agy', text: '限定 Antigravity (agy)' }),
    h('option', { value: 'codex', text: '限定 Codex' }),
    h('option', { value: 'opencode', text: '限定 OpenCode' }),
    h('option', { value: 'kiro', text: '限定 Kiro CLI（已归档）' })
  );
  const wsModeSel = h('select', { class: 'field', style: 'flex:1' },
    isCowork ? h('option', { value: '', text: 'auto-worktree (默认防冲突)', selected: true }) : null,
    h('option', { value: 'inherit', text: 'inherit (共用目录)', selected: !isCowork }),
    h('option', { value: 'worktree', text: 'worktree (强制独立分支工作树)' })
  );
  const branchIn = h('input', {
    class: 'field',
    type: 'text',
    placeholder: '独立工作树分支名（可选，留空自动生成）',
    hidden: !isCowork,
  });
  wsModeSel.addEventListener('change', () => {
    branchIn.hidden = wsModeSel.value === 'inherit';
    if (branchIn.hidden) branchIn.value = '';
  });
  const aliasIn = h('input', { class: 'field', style: 'flex:0 0 145px', type: 'text', placeholder: isCowork ? '别名: cowork-a' : '别名: worker-feko' });
  const goalIn = h('input', { class: 'field', style: 'flex:1', type: 'text', placeholder: isCowork ? '协作目标，如：并行排查并修复前端状态同步' : '阶段目标，如：完成乘波体双站 RCS 误差对比' });
  const initStop = isCowork ? DEFAULT_STOP_BY_ROLE.peer : DEFAULT_STOP_BY_ROLE.worker;
  const stopIn = h('input', { class: 'field', type: 'text', value: initStop });
  let lastAutoStop = initStop;
  roleSel.addEventListener('change', () => {
    const r = roleSel.value;
    const nextPool = (r === 'discuss' || r === 'verifier') ? 'flagship' : 'fast-coder';
    if ([...poolSel.options].some((o) => o.value === nextPool)) poolSel.value = nextPool;
    aliasIn.placeholder = r === 'discuss' ? '别名: discuss-plan' : r === 'verifier' ? '别名: verifier-qa' : '别名: worker-feko';
    goalIn.placeholder = r === 'discuss' ? '讨论主题，如：推敲下一阶段网格加密与误差判据' : '阶段目标，如：完成乘波体双站 RCS 误差对比';
    if (!stopIn.value.trim() || stopIn.value === lastAutoStop) {
      lastAutoStop = DEFAULT_STOP_BY_ROLE[r] || DEFAULT_STOP_BY_ROLE.worker;
      stopIn.value = lastAutoStop;
    }
  });
  const promptIn = h('textarea', { class: 'field xnote-ta', rows: 3, placeholder: '首轮详细执行指令或讨论背景…' });

  const done = () => wrap.remove();
  const form = h('form', { class: 'dlgbox xnote-dlg', style: 'width:min(496px,92vw)', autocomplete: 'off' },
    h('div', { class: 'dlgt' }, h('span', { text: isCowork ? '拉起轻量协同搭档 (Cowork)' : '在远程电脑派生新协同节点 (Spawn Worker)' }), h('button', { class: 'dlgx', type: 'button', text: '×', onclick: done })),
    h('div', { class: 'dlgb' },
      wsQuick ? h('label', { class: 'xnote-lbl', text: '从项目工作区快选：' }) : null,
      wsQuick,
      h('label', { class: 'xnote-lbl', text: '目标电脑与工作目录：' }),
      h('div', { style: 'display:flex;gap:6px' }, machSel, cwdIn),
      h('label', { class: 'xnote-lbl', text: '节点角色与 Agent 选型：' }),
      h('div', { style: 'display:flex;gap:6px' }, roleSel, toolSel),
      h('label', { class: 'xnote-lbl', text: '模型能力池与工作区模式：' }),
      h('div', { style: 'display:flex;gap:6px' }, poolSel, wsModeSel),
      branchIn,
      h('label', { class: 'xnote-lbl', text: '节点别名与明确目标 (Goal)：' }),
      h('div', { style: 'display:flex;gap:6px' }, aliasIn, goalIn),
      h('label', { class: 'xnote-lbl', text: '停机检视边界 (Stop & Review Gate)：' }),
      stopIn,
      h('label', { class: 'xnote-lbl', text: '首轮具体指令：' }),
      promptIn,
      h('div', { class: 'dlga' },
        h('button', {
          class: 'btn',
          type: 'button',
          style: 'margin-right:auto',
          title: '打开 AI 与额度中心配置全局模型池与角色模板',
          text: '⚙ 模型池与角色',
          onclick: () => { done(); location.hash = '#ai?tab=models'; },
        }),
        h('button', { class: 'btn', type: 'button', text: '取消', onclick: done }),
        h('button', { class: 'btn go', type: 'submit', text: '启动并加入拓扑' })
      )
    )
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!machSel.value || !cwdIn.value.trim()) return;
    const anchor = (proj.nodes || []).find((n) => n.role === 'master')
      || (isCowork ? (proj.nodes || []).find((n) => !n.archived) : null);
    say('正在远程启动协同会话…');
    done();
    const r = await mesh.spawnWorker({
      projectId: proj.id,
      fromNodeId: anchor ? anchor.id : undefined,
      machine: machSel.value,
      cwd: cwdIn.value.trim(),
      role: roleSel.value || 'worker',
      pool: poolSel.value || 'fast-coder',
      ...(toolSel.value ? { tool: toolSel.value } : {}),
      ...(wsModeSel.value ? { workspaceMode: wsModeSel.value } : {}),
      branch: wsModeSel.value !== 'inherit' ? branchIn.value.trim() : '',
      alias: aliasIn.value.trim(),
      goal: goalIn.value.trim(),
      stopCondition: stopIn.value.trim(),
      prompt: promptIn.value.trim() || goalIn.value.trim() || '请按项目契约准备执行任务。',
    });
    say(r.msg || (r.ok ? '已启动' : '启动失败'));
  });
  const wrap = h('div', { class: 'dlg' }, form);
  document.body.append(wrap);
}

export function openBindSessionDialog(proj, { say }) {
  const machines = (net.state.sessions || []).slice().sort((a, b) => {
    if (!!b.online !== !!a.online) return b.online ? 1 : -1;
    return String(a.machine || '').localeCompare(String(b.machine || ''));
  });
  const sessionsByMachine = new Map();
  for (const m of machines) {
    const list = (m.sessions || []).map((s) => ({
      machine: m.machine,
      id: s.id,
      label: s.label || s.id,
      cwd: s.cwd || '',
      state: s.state || 'idle',
      last: Number(s.last || s.t0 || 0),
    }));
    list.sort((a, b) => {
      const score = (st) => (['working', 'thinking', 'reading', 'message', 'waiting'].includes(st) ? 2 : st === 'idle' ? 1 : 0);
      const ds = score(b.state) - score(a.state);
      if (ds !== 0) return ds;
      return b.last - a.last;
    });
    sessionsByMachine.set(m.machine, list);
  }

  const machSel = h('select', { class: 'field' },
    ...machines.map((m) => {
      const cnt = (sessionsByMachine.get(m.machine) || []).length;
      return h('option', {
        value: m.machine,
        text: `${m.machine} (${m.online ? '在线' : '离线'} · ${cnt} 个对话)`,
      });
    })
  );
  const sessSel = h('select', { class: 'field' });
  const renderSessionOptions = () => {
    const mName = machSel.value;
    const list = sessionsByMachine.get(mName) || [];
    if (!list.length) {
      sessSel.replaceChildren(h('option', { value: '', text: '（该电脑当前没有可挂载的对话）' }));
      return;
    }
    sessSel.replaceChildren(...list.map((s) => {
      const dirShort = s.cwd ? ` · ${s.cwd.split(/[\\/]/).filter(Boolean).slice(-1)[0] || s.cwd}` : '';
      return h('option', {
        value: `${s.machine}|${s.id}`,
        text: `${s.label} (${s.state}${dirShort})`,
      });
    }));
  };
  machSel.addEventListener('change', renderSessionOptions);
  renderSessionOptions();

  const allSessions = [...sessionsByMachine.values()].flat();
  const roleSel = h('select', { class: 'field' },
    h('option', { value: 'master', text: 'Master 主控会话（负责统筹与检视）' }),
    h('option', { value: 'discuss', text: 'Discuss 人机讨论会话（免催交卷，关窗或 /exit 自动归档）' }),
    h('option', { value: 'worker', text: 'Worker 执行会话（负责子任务计算与汇报）' }),
    h('option', { value: 'verifier', text: 'Verifier 验收会话（只读核查与打回返工）' }),
    h('option', { value: 'peer', text: 'Cowork 平级会话（对等联调协作）' })
  );
  const aliasIn = h('input', { class: 'field', type: 'text', placeholder: '节点别名（可留空使用原会话标题）' });
  const goalIn = h('input', { class: 'field', type: 'text', placeholder: '该节点的职责目标（Goal）' });
  const stopIn = h('input', { class: 'field', type: 'text', placeholder: '停机检视条件（Stop Gate）' });

  const done = () => wrap.remove();
  const form = h('form', { class: 'dlgbox xnote-dlg', autocomplete: 'off' },
    h('div', { class: 'dlgt' }, h('span', { text: '挂载现有会话到项目拓扑' }), h('button', { class: 'dlgx', type: 'button', text: '×', onclick: done })),
    h('div', { class: 'dlgb' },
      h('label', { class: 'xnote-lbl', text: '1. 选择电脑：' }),
      machSel,
      h('label', { class: 'xnote-lbl', text: '2. 选择该电脑上的对话：' }),
      sessSel,
      h('label', { class: 'xnote-lbl', text: '在拓扑中的角色：' }),
      roleSel,
      h('label', { class: 'xnote-lbl', text: '节点别名：' }),
      aliasIn,
      h('label', { class: 'xnote-lbl', text: '负责目标 (Goal)：' }),
      goalIn,
      h('label', { class: 'xnote-lbl', text: '停机检视条件 (Stop Gate)：' }),
      stopIn,
      h('div', { class: 'dlga' },
        h('button', { class: 'btn', type: 'button', text: '取消', onclick: done }),
        h('button', { class: 'btn go', type: 'submit', text: '加入拓扑并同步看板分组' })
      )
    )
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!sessSel.value) return;
    const [machine, sessionId] = sessSel.value.split('|');
    const picked = allSessions.find((x) => x.machine === machine && x.id === sessionId);
    const isCowork = proj && proj.mode === 'cowork';
    const anchor = (proj.nodes || []).find((n) => n.role === 'master')
      || (isCowork ? (proj.nodes || []).find((n) => !n.archived) : null);
    const chosenRole = isCowork && roleSel.value === 'master' ? 'peer' : roleSel.value;
    done();
    const r = await mesh.upsertNode(proj.id, {
      machine,
      sessionId,
      alias: aliasIn.value.trim() || (picked ? picked.label : sessionId),
      role: chosenRole,
      cwd: picked ? picked.cwd : '',
      goal: goalIn.value.trim(),
      stopCondition: stopIn.value.trim(),
      fromNodeId: chosenRole !== 'master' && anchor ? anchor.id : undefined,
      edgeType: (isCowork || chosenRole === 'peer') ? 'cowork' : 'master-worker',
    });
    say(r.ok ? '已挂载节点并自动归入糖糖看板分组' : (r.msg || '挂载失败'));
  });
  const wrap = h('div', { class: 'dlg' }, form);
  document.body.append(wrap);
}

export function openLinkDialog(proj, { say }) {
  const nodes = proj.nodes || [];
  const fromSel = h('select', { class: 'field' }, ...nodes.map((n) => h('option', { value: n.id, text: `${n.alias || n.id} (${n.machine})` })));
  const toSel = h('select', { class: 'field' }, ...nodes.map((n, i) => h('option', { value: n.id, text: `${n.alias || n.id} (${n.machine})`, selected: i === 1 })));
  const typeSel = h('select', { class: 'field' },
    h('option', { value: 'master-worker', text: 'Master → Worker 主从控制与自动汇报边' }),
    h('option', { value: 'cowork', text: 'Cowork ⟷ Cowork 平级对等协作边' })
  );
  const done = () => wrap.remove();
  const form = h('form', { class: 'dlgbox xnote-dlg', autocomplete: 'off' },
    h('div', { class: 'dlgt' }, h('span', { text: '建立会话拓扑连线' }), h('button', { class: 'dlgx', type: 'button', text: '×', onclick: done })),
    h('div', { class: 'dlgb' },
      h('label', { class: 'xnote-lbl', text: '起点节点：' }), fromSel,
      h('label', { class: 'xnote-lbl', text: '终点节点：' }), toSel,
      h('label', { class: 'xnote-lbl', text: '协同关系模式：' }), typeSel,
      h('div', { class: 'dlga' },
        h('button', { class: 'btn', type: 'button', text: '取消', onclick: done }),
        h('button', { class: 'btn go', type: 'submit', text: '建立连线' })
      )
    )
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    done();
    const r = await mesh.addEdge(proj.id, fromSel.value, toSel.value, typeSel.value);
    say(r.ok ? '已建立拓扑连线' : (r.msg || '连线失败'));
  });
  const wrap = h('div', { class: 'dlg' }, form);
  document.body.append(wrap);
}

export function openSendDialog(proj, targetNode, defaultText = '', { say }) {
  const goalIn = h('input', { class: 'field', type: 'text', value: targetNode.goal || '' });
  const stopIn = h('input', { class: 'field', type: 'text', value: targetNode.stopCondition || '' });
  const textIn = h('textarea', { class: 'field xnote-ta', rows: 4, placeholder: '输入要发给该节点的指令或平级协作消息（对方空闲将直接打入终端，正忙则进收件箱）…' });
  textIn.value = defaultText;
  const done = () => wrap.remove();
  const form = h('form', { class: 'dlgbox xnote-dlg', autocomplete: 'off' },
    h('div', { class: 'dlgt' }, h('span', { text: `向节点「${targetNode.alias || targetNode.id}」下发指令 / 修改契约` }), h('button', { class: 'dlgx', type: 'button', text: '×', onclick: done })),
    h('div', { class: 'dlgb' },
      h('label', { class: 'xnote-lbl', text: '阶段目标 (Goal)：' }), goalIn,
      h('label', { class: 'xnote-lbl', text: '停机检视条件 (Stop Gate)：' }), stopIn,
      h('label', { class: 'xnote-lbl', text: '发送消息内容（若只改目标契约不发消息可留空）：' }), textIn,
      h('div', { class: 'dlga' },
        h('button', { class: 'btn', type: 'button', text: '取消', onclick: done }),
        h('button', { class: 'btn go', type: 'submit', text: '确定执行' })
      )
    )
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const msg = textIn.value.trim();
    done();
    if (!msg) {
      await mesh.upsertNode(proj.id, { id: targetNode.id, goal: goalIn.value.trim(), stopCondition: stopIn.value.trim() });
      say('已更新节点目标与停机条件');
      return;
    }
    say('正在投递协同指令…');
    const r = await mesh.sendMessage({
      projectId: proj.id,
      toNodeId: targetNode.id,
      text: msg,
      goal: goalIn.value.trim(),
      stopCondition: stopIn.value.trim(),
    });
    say(r.msg || (r.ok ? '已投递' : '投递失败'));
  });
  const wrap = h('div', { class: 'dlg' }, form);
  document.body.append(wrap);
  textIn.focus();
}

const BRIEF_VIA = { llm: '模型摘要', rule: '规则摘录', none: '无（vault 中没有前任会话记录）' };

export async function openHandoffDialog(proj, node, { say }) {
  const isMaster = node.role === 'master';
  const name = node.alias || node.id;
  const res = await mesh.getPools();
  const names = Object.keys((res && res.pools) || {}).filter((p) => p !== 'image-gen');
  const pools = names.length ? names : ['fast-coder', 'flagship', 'heavy-reasoner'];
  const defPool = node.pool && pools.includes(node.pool) ? node.pool : (isMaster ? 'flagship' : 'fast-coder');
  const poolSel = h('select', { class: 'field' }, ...pools.map((p) => h('option', { value: p, text: p, selected: p === defPool })));
  const noteIn = h('textarea', { class: 'field xnote-ta', rows: 3, placeholder: '给继任者的补充说明（可选），如：从 #12 的断点继续，别再试方案 A' });
  const briefChk = h('input', { type: 'checkbox', checked: true });
  const closeChk = isMaster ? null : h('input', { type: 'checkbox', checked: true });
  const done = () => wrap.remove();
  const form = h('form', { class: 'dlgbox xnote-dlg', autocomplete: 'off' },
    h('div', { class: 'dlgt' }, h('span', { text: `${isMaster ? '交接主控' : '交接节点'}「${name}」给新会话` }), h('button', { class: 'dlgx', type: 'button', text: '×', onclick: done })),
    h('div', { class: 'dlgb' },
      h('div', { class: 'pm-rm-dlg-hint', text: isMaster
        ? '在同一目录启动新的 Master 会话接管本项目：继承未完成任务、在岗节点与派活连线，原主控归档。继任模型从所选模型池按余量挑选，不会再选原主控当前的模型。原主控会话不会被关闭，确认新主控接手后请手动关闭。'
        : '启动新会话继承该节点的契约、未完成任务与工作树，原节点归档。继任模型从所选模型池按余量挑选，不会再选原节点当前的模型。' }),
      h('label', { class: 'xnote-lbl', text: '继任模型池：' }), poolSel,
      h('label', { class: 'xnote-lbl', text: '交接补充说明：' }), noteIn,
      h('label', { class: 'pm-chk', title: '先让前任所在电脑立即重扫并上传会话记录，再从 NAS vault 读取原文尾部，用纯 API 模型提炼已完成/进行中/阻塞/下一步；模型不可用时退回规则摘录' },
        briefChk, '生成前任会话摘要（通常十几秒；新会话需等入库，最长约 4 分钟）'),
      closeChk ? h('label', { class: 'pm-chk' }, closeChk, '交接后关闭前任终端') : null,
      h('div', { class: 'dlga' },
        h('button', { class: 'btn', type: 'button', text: '取消', onclick: done }),
        h('button', { class: 'btn go', type: 'submit', text: isMaster ? '交接主控' : '开始交接' })
      )
    )
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    done();
    say(briefChk.checked ? '正在让前任电脑上传会话记录、生成摘要并启动继任会话…' : '正在启动继任会话…');
    const r = await mesh.handoffNode(proj.id, node.id, {
      pool: poolSel.value,
      note: noteIn.value.trim(),
      summarize: briefChk.checked,
      closeTerminal: closeChk ? closeChk.checked : false,
    });
    if (r && r.activeSession) {
      say(`「${name}」仍在运行（${r.liveState || 'working'}），未交接；可取消勾选「交接后关闭前任终端」后重试`);
      return;
    }
    const via = r && r.ok && r.brief ? `｜前任会话：${BRIEF_VIA[r.brief.via] || r.brief.via}` : '';
    say(((r && r.msg) || (r && r.ok ? '已交接' : '交接失败')) + via);
  });
  const wrap = h('div', { class: 'dlg' }, form);
  document.body.append(wrap);
  noteIn.focus();
}

export function openAddWorkspaceDialog(proj, allCat, { say }) {
  if (!allCat.length) {
    openManualWorkspaceDialog(proj, { say });
    return;
  }
  const sel = h('select', { class: 'field' },
    ...allCat.map((c) => h('option', { value: `${c.machine}|${c.path}|${c.tag || ''}`, text: `[${c.machine}] ${c.path} (${c.tagLabel || '无标签'}) ${c.userNote ? '— ' + c.userNote : ''}` }))
  );
  const modeSel = h('select', { class: 'field' },
    h('option', { value: 'rw', text: '读写授权 (RW - 允许改代码/输出数据)' }),
    h('option', { value: 'ro', text: '只读参考 (RO - 仅允许读取参考)' })
  );
  const done = () => wrap.remove();
  const form = h('form', { class: 'dlgbox xnote-dlg', autocomplete: 'off' },
    h('div', { class: 'dlgt' }, h('span', { text: '添加已备注文件夹到项目工作区' }), h('button', { class: 'dlgx', type: 'button', text: '×', onclick: done })),
    h('div', { class: 'dlgb' },
      h('label', { class: 'xnote-lbl', text: '选择文件夹：' }), sel,
      h('label', { class: 'xnote-lbl', text: '访问权限边界：' }), modeSel,
      h('div', { class: 'dlga' },
        h('button', { class: 'btn', type: 'button', text: '取消', onclick: done }),
        h('button', { class: 'btn go', type: 'submit', text: '添加授权' })
      )
    )
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const [machine, path, tag] = sel.value.split('|');
    done();
    const cur = proj.workspaces || [];
    if (cur.some((w) => w.machine === machine && w.path === path)) return say('该文件夹已在项目工作区中');
    await mesh.saveProject({ id: proj.id, name: proj.name, workspaces: [...cur, { machine, path, mode: modeSel.value, tag }] });
    say('已添加项目授权文件夹');
  });
  const wrap = h('div', { class: 'dlg' }, form);
  document.body.append(wrap);
}

export function openManualWorkspaceDialog(proj, { say }) {
  const machines = net.state.sessions.map((m) => m.machine);
  const machSel = h('select', { class: 'field' }, ...machines.map((m) => h('option', { value: m, text: m })));
  const pathIn = h('input', { class: 'field', type: 'text', placeholder: '文件夹绝对路径，如 D:\\CEM_PO 或 /data/feko_runs' });
  const tagSel = h('select', { class: 'field' },
    h('option', { value: 'solver', text: 'CEM求解器 (solver)' }),
    h('option', { value: 'results', text: '求解结果 (results)' }),
    h('option', { value: 'code', text: '核心代码 (code)' }),
    h('option', { value: 'data', text: '数据集 (data)' }),
    h('option', { value: 'docs', text: '文档资料 (docs)' })
  );
  const noteIn = h('input', { class: 'field', type: 'text', placeholder: '我的备注（如：存放高频条带积分结果数据）' });
  const modeSel = h('select', { class: 'field' },
    h('option', { value: 'rw', text: '读写授权 (RW)' }),
    h('option', { value: 'ro', text: '只读参考 (RO)' })
  );
  const done = () => wrap.remove();
  const form = h('form', { class: 'dlgbox xnote-dlg', autocomplete: 'off' },
    h('div', { class: 'dlgt' }, h('span', { text: '手动登记并授权跨机文件夹' }), h('button', { class: 'dlgx', type: 'button', text: '×', onclick: done })),
    h('div', { class: 'dlgb' },
      h('label', { class: 'xnote-lbl', text: '目标电脑与文件夹路径：' }),
      h('div', { style: 'display:flex;gap:6px' }, machSel, pathIn),
      h('label', { class: 'xnote-lbl', text: '角色标签与权限：' }),
      h('div', { style: 'display:flex;gap:6px' }, tagSel, modeSel),
      h('label', { class: 'xnote-lbl', text: '我的备注：' }),
      noteIn,
      h('div', { class: 'dlga' },
        h('button', { class: 'btn', type: 'button', text: '取消', onclick: done }),
        h('button', { class: 'btn go', type: 'submit', text: '保存并同步结构树' })
      )
    )
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!machSel.value || !pathIn.value.trim()) return;
    const machine = machSel.value, p = pathIn.value.trim();
    done();
    await catalog.setNote({ machine, path: p, tag: tagSel.value, userNote: noteIn.value.trim(), aiNote: '' });
    const cur = proj.workspaces || [];
    if (!cur.some((w) => w.machine === machine && w.path === p)) {
      await mesh.saveProject({ id: proj.id, name: proj.name, workspaces: [...cur, { machine, path: p, mode: modeSel.value, tag: tagSel.value }] });
    }
    say('已保存文件夹备注并授权给当前项目');
  });
  const wrap = h('div', { class: 'dlg' }, form);
  document.body.append(wrap);
}

export function openNewTransferDialog(proj, { say }) {
  const machines = net.state.sessions.map((m) => m.machine);
  const fromM = h('select', { class: 'field' }, ...machines.map((m) => h('option', { value: m, text: m })));
  const fromP = h('input', { class: 'field', type: 'text', placeholder: '源文件路径（如 /data/feko/sphere.h5）' });
  const toM = h('select', { class: 'field' }, ...machines.map((m, i) => h('option', { value: m, text: m, selected: i === 1 })));
  const toP = h('input', { class: 'field', type: 'text', placeholder: '目标存放路径（如 G:\\feko_data\\sphere.h5）' });
  const noteIn = h('input', { class: 'field', type: 'text', placeholder: '备注说明（如：18GB 近场数据，请用移动硬盘拷到电脑A）' });
  const done = () => wrap.remove();
  const form = h('form', { class: 'dlgbox xnote-dlg', autocomplete: 'off' },
    h('div', { class: 'dlgt' }, h('span', { text: '登记大文件移动硬盘人工摆渡请求' }), h('button', { class: 'dlgx', type: 'button', text: '×', onclick: done })),
    h('div', { class: 'dlgb' },
      h('label', { class: 'xnote-lbl', text: '源电脑与文件路径：' }),
      h('div', { style: 'display:flex;gap:6px' }, fromM, fromP),
      h('label', { class: 'xnote-lbl', text: '目标电脑与存放路径：' }),
      h('div', { style: 'display:flex;gap:6px' }, toM, toP),
      h('label', { class: 'xnote-lbl', text: '说明备注：' }),
      noteIn,
      h('div', { class: 'dlga' },
        h('button', { class: 'btn', type: 'button', text: '取消', onclick: done }),
        h('button', { class: 'btn go', type: 'submit', text: '挂起摆渡卡片' })
      )
    )
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!fromP.value.trim() || !toP.value.trim()) return;
    done();
    const r = await mesh.requestTransfer({
      projectId: proj.id,
      fromMachine: fromM.value,
      fromPath: fromP.value.trim(),
      toMachine: toM.value,
      toPath: toP.value.trim(),
      mode: 'manual_disk',
      note: noteIn.value.trim(),
    });
    say(r.ok ? '已创建大文件人工摆渡卡片' : (r.msg || '创建失败'));
  });
  const wrap = h('div', { class: 'dlg' }, form);
  document.body.append(wrap);
}

// 项目管理 (AmeMesh Project & Topology Manager):
// Dedicated Win98 window application for cross-machine, cross-agent collaboration:
//   1) 协同拓扑与契约 (Topology & Contracts): visual Master-Worker & Cowork graph, per-node Goal & Stop Gate editor,
//      spawning remote workers in allowed folders, linking existing sessions, and review/wake controls.
//   2) 跨机工作区与结构树 (Workspaces & VFS Tree): assign read-write / read-only folders across computers,
//      inspect "我的备注" & "AI 备注", and browse the NAS cached directory tree + disk free space without pulling files.
//   3) 跨机目录与权限 (Cross-Machine Workspaces & VFS): manage RW/RO workspace fences, dual-track notes,
//      cached 3-level folder trees, and live 2.5GbE streaming transfers.
import { h, icon } from '../util.js';
import * as wm from '../wm.js';
import * as net from '../net.js';
import * as mesh from '../mesh.js';
import * as catalog from '../fs-catalog.js';
import { confirmBox, askText } from '../dialog.js';
import * as dashboard from './dashboard.js';
import { researchTab } from './project-research.js';
import { createRoadmapView } from './proj-roadmap.js';
import { createBoardTab } from './proj-board.js';
import { createTopologyView } from './proj-topo.js';
import { renderNodeCard, renderVfsTab, renderEventsTab, toggleProjectPause, PAUSE_HELP } from './proj-panels.js';
import {
  openWatchdogConfigDialog,
  openAddTriggerDialog,
  openSpawnDialog,
  openBindSessionDialog,
  openLinkDialog,
  openSendDialog,
  openAddWorkspaceDialog,
  openManualWorkspaceDialog,
} from './proj-dialogs.js';

let inst = null;

export function open(projectId = null, opts = {}) {
  let pid = projectId;
  let options = opts || {};
  if (pid && typeof pid === 'object') {
    options = pid;
    pid = options.projectId || options.id || null;
  }
  if (options.tab === 'roles') {
    location.hash = '#ai?tab=models';
    return;
  }
  if (inst) {
    inst.navigate(pid, options);
    wm.open({ id: 'projects' });
    return;
  }
  inst = mount(pid, options);
  wm.open({
    id: 'projects',
    title: '项目管理 — 跨机协同与拓扑中心',
    icon: icon('projects', true),
    width: 920,
    height: 580,
    content: inst.root,
    onClose: () => { inst.destroy(); inst = null; },
  });
}

function mount(initialProjectId, initialOpts = {}) {
  let selId = initialProjectId;
  let activeTab = normalizeTab(initialOpts.tab || (initialOpts.node ? 'topo' : (initialOpts.seq || initialOpts.decision) ? 'board' : 'research'));
  let pendingNode = initialOpts.node || null;
  let pendingSeq = initialOpts.seq || null;
  let pendingDecision = initialOpts.decision || null;
  let pendingChannel = initialOpts.channel || null;
  let researchView = null;
  let roadmapView = null;
  let boardView = null;
  let topoView = null;
  let expandedTreeKey = null;
  const boardDrafts = new Map();
  let memCounts = new Map();
  let queueJobs = [];
  let destroyed = false;

  function normalizeTab(t) {
    if (t === 'xfer') return 'vfs';
    if (t === 'canvas') return 'roadmap';
    return ['research', 'roadmap', 'board', 'topo', 'vfs', 'events'].includes(t) ? t : 'research';
  }

  async function refreshAuxStats() {
    try {
      const [kRes, qRes] = await Promise.all([
        fetch('/api/knowledge', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/mesh/queue', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      if (destroyed) return;
      if (kRes && Array.isArray(kRes.memories)) {
        const next = new Map();
        const projLinks = new Map();
        for (const p of kRes.projects || []) {
          if (p && p.mesh) projLinks.set(p.id, p.mesh);
        }
        for (const m of kRes.memories) {
          if (!m || !m.enabled || m.scope !== 'project' || !m.owner) continue;
          const k1 = m.owner;
          next.set(k1, (next.get(k1) || 0) + 1);
          const linked = projLinks.get(k1);
          if (linked && linked !== k1) next.set(linked, (next.get(linked) || 0) + 1);
        }
        memCounts = next;
      }
      if (qRes) {
        queueJobs = Array.isArray(qRes.jobs) ? qRes.jobs : (Array.isArray(qRes.items) ? qRes.items : []);
      }
      renderMainHeadOnly();
    } catch {}
  }

  const sideList = h('div', { class: 'pm-side-list' });
  const mainHead = h('div', { class: 'pm-main-head' });
  const tabBar = h('div', { class: 'pm-tabs' });
  const mainBody = h('div', { class: 'pm-main-body' });
  const statusLine = h('div', { class: 'pm-status', text: '就绪' });

  const newProjBtn = h('button', { class: 'btn go', type: 'button', text: '＋ 项目', title: '新建重型协同项目（Team 主控编排）', onclick: createNewProject });
  const newCoworkBtn = h('button', { class: 'btn', type: 'button', text: '＋ 协同', title: '新建轻量协同项目（Cowork：默认 worktree 隔离、免交卷催促、关窗自动归档）', onclick: createNewCowork });
  const side = h('aside', { class: 'pm-side' },
    h('div', { class: 'pm-side-bar' }, h('b', { text: '项目目录' }), h('span', { style: 'display:flex;gap:4px' }, newCoworkBtn, newProjBtn)),
    sideList
  );
  const main = h('section', { class: 'pm-main' }, mainHead, tabBar, mainBody, statusLine);
  const root = h('div', { class: 'pm-app' }, side, main);

  function say(msg) { statusLine.textContent = msg; }

  const dialogDeps = { say };
  const nodeCard = (proj, n) => renderNodeCard(proj, n, {
    say,
    openSendDialog: (p, target, def) => openSendDialog(p, target, def, dialogDeps),
  });

  async function createNewProject() {
    const name = await askText({ title: '新建协同项目', label: '项目名称（将自动在糖糖看板创建同名会话分组）：', max: 50 });
    if (!name) return;
    const r = await mesh.saveProject({ name, mode: 'team' });
    if (!r.ok) return say(r.msg || '创建失败');
    selId = r.project.id;
    render();
    say(`已创建项目「${name}」并同步看板分组`);
  }

  async function createNewCowork() {
    const name = await askText({ title: '新建轻量协同 (Cowork)', label: '协同名称（轻量模式：默认 git worktree 防冲突、免交卷催促、关窗自动归档）：', max: 50 });
    if (!name) return;
    const r = await mesh.saveProject({ name, mode: 'cowork' });
    if (!r.ok) return say(r.msg || '创建失败');
    selId = r.project.id;
    activeTab = 'board';
    render();
    say(`已创建轻量协同「${name}」并同步看板分组`);
  }

  function currentProject() {
    const list = mesh.list();
    if (!list.length) return null;
    let p = selId ? list.find((x) => x.id === selId) : null;
    if (!p) { p = list[0]; selId = p.id; }
    return p;
  }

  let completedFoldOpen = false;
  const missionDoneFolds = new Set();
  const collapsedRoots = new Set();

  function selectProject(p) {
    if (!p) return;
    const prevId = selId;
    selId = p.id;
    if (prevId !== p.id) {
      if (p.mode === 'cowork') {
        if (['research', 'roadmap'].includes(activeTab) && !(p.tasks || []).length) activeTab = 'board';
      } else if (p.parentId) {
        if (activeTab === 'research') activeTab = 'roadmap';
      } else {
        const hasOwnWork = (p.nodes || []).length > 0 || (p.tasks || []).length > 0;
        if (!hasOwnWork && ['roadmap', 'board', 'topo'].includes(activeTab)) {
          activeTab = 'research';
        }
      }
    }
    render();
  }

  // Jump into another project (e.g. a child mission) from topology / roadmap / board, keeping the current tab.
  function openProjectById(pid) {
    const target = pid && mesh.get(pid);
    if (!target) { say('找不到该子协作局（可能已被删除）'); return; }
    selectProject(target);
    say(`已切换到「${target.name}」`);
  }

  // Federation / independent-mode settings on a top-level project.
  function renderFederationConfig(proj, hasChildren = false) {
    const isIndep = proj.independentMissions === true;
    const indepChk = h('label', {
      class: 'pm-chk',
      title: '开启后：主项目 Master 仅作讨论者（不作统筹），所有子协作局会话在各自项目内部闭环运行，看门狗也仅向各子局 Sub-Master 汇报；关闭后恢复两级联邦统一统筹并自动补齐父任务关联',
    },
      h('input', {
        type: 'checkbox',
        checked: isIndep,
        onchange: async (e) => {
          const next = e.target.checked;
          const r = await mesh.saveProject({ id: proj.id, name: proj.name, independentMissions: next });
          say(r && r.ok
            ? (next ? '已开启独立模式：主控仅讨论，子局内部运行且看门狗仅报 Sub-Master' : '已切换为联邦统筹模式：已自动关联各子局任务并通知 Sub-Master')
            : ((r && r.msg) || '保存失败'));
        },
      }),
      '独立模式（子局自治）'
    );
    if (isIndep) {
      return h('div', {
        class: 'pm-fed-cfg is-indep',
        title: '独立模式：主项目处于讨论阶段，所有子协作局内部闭环运行，看门狗仅向各 Sub-Master 汇报',
      },
        h('span', { class: 'pm-fed-cfg-lbl', text: '独立模式' }),
        indepChk,
        h('span', { class: 'pm-fed-cfg-hint', text: '主控仅讨论 · 看门狗仅报 Sub-Master' })
      );
    }
    if (!hasChildren) {
      return h('div', {
        class: 'pm-fed-cfg',
        title: '可在展开子协作局前预先开启独立模式（主项目主控仅作讨论，子局内部自治）',
      },
        h('span', { class: 'pm-fed-cfg-lbl', text: '联邦' }),
        indepChk
      );
    }
    const rounds = Number.isInteger(proj.maxSiblingRounds) && proj.maxSiblingRounds > 0 ? proj.maxSiblingRounds : 6;
    const roundsIn = h('input', {
      class: 'field pm-fed-rounds',
      type: 'number',
      min: '1',
      max: '40',
      step: '1',
      value: String(rounds),
      title: '兄弟子局 Sub-Master 在父课题总黑板交替发言、互相唤醒的次数上限；默认 6 次约 3 个来回，达到后暂停互相唤醒并 @master',
      onchange: async (e) => {
        const v = Math.round(Number(e.target.value));
        if (!Number.isFinite(v) || v < 1 || v > 40) { e.target.value = String(rounds); say('交替发言上限需在 1～40 之间'); return; }
        const r = await mesh.saveProject({ id: proj.id, name: proj.name, maxSiblingRounds: v });
        say(r && r.ok ? `已将兄弟子局乒乓熔断上限设为 ${v} 次` : ((r && r.msg) || '保存失败'));
      },
    });
    return h('div', { class: 'pm-fed-cfg', title: '两级联邦：子协作局结项验收、兄弟子局乒乓熔断与独立模式设置' },
      h('span', { class: 'pm-fed-cfg-lbl', text: '联邦' }),
      indepChk,
      h('label', { class: 'pm-chk', title: '关闭（默认）时，子局结项后绑定的父任务进入「待审」，等总 Master 验收后才解锁下游；开启后结项直接置为完成并解锁下游' },
        h('input', {
          type: 'checkbox',
          checked: proj.autoAcceptMission === true,
          onchange: async (e) => {
            const r = await mesh.saveProject({ id: proj.id, name: proj.name, autoAcceptMission: e.target.checked });
            say(r && r.ok ? (e.target.checked ? '已开启：子局结项自动验收' : '已关闭：子局结项需总 Master 验收') : ((r && r.msg) || '保存失败'));
          },
        }),
        '子局结项自动验收'
      ),
      h('label', { class: 'pm-chk' }, '交替发言上限', roundsIn, h('span', { class: 'pm-fed-cfg-hint', text: `次（约 ${Math.floor(rounds / 2)} 个来回）` }))
    );
  }

  async function createMissionFor(parentProj) {
    const name = await askText({
      title: `在「${parentProj.name}」下新建子协作局`,
      label: '协作局名称（自动继承父课题跨机目录围栏，记忆与复盘自动归口到父课题）：',
      max: 50,
    });
    if (!name) return;
    const r = await mesh.saveProject({ name, parentId: parentProj.id });
    if (!r.ok) return say(r.msg || '创建子协作局失败');
    selId = r.project.id;
    render();
    say(`已在「${parentProj.name}」下创建子协作局「${name}」（已继承目录围栏）`);
  }

  function renderSide() {
    const list = mesh.list();
    if (!list.length) {
      sideList.replaceChildren(h('div', { class: 'pm-empty', text: '还没有协同项目。点上方「＋ 新建项目」开始。' }));
      return;
    }

    const byId = new Map(list.map((p) => [p.id, p]));
    const roots = [];
    const missionsByParent = new Map();
    for (const p of list) {
      if (p.parentId && byId.has(p.parentId)) {
        if (!missionsByParent.has(p.parentId)) missionsByParent.set(p.parentId, []);
        missionsByParent.get(p.parentId).push(p);
      } else {
        roots.push(p);
      }
    }

    const activeRoots = roots.filter((p) => p.status !== 'completed');
    const completedRoots = roots.filter((p) => p.status === 'completed');
    if (completedRoots.some((p) => p.id === selId || (missionsByParent.get(p.id) || []).some((c) => c.id === selId))) {
      completedFoldOpen = true;
    }

    const renderItem = (p, isMission = false) => {
      const reviewCount = (p.nodes || []).filter((n) => n.reviewStatus === 'waiting_review').length;
      const decisionCount = Number(p.openDecisionCount) || (p.decisions || []).filter((d) => d && d.status === 'open').length;
      const streamingCount = (p.transfers || []).filter((t) => t.status === 'transferring').length;
      const isCompleted = p.status === 'completed';
      const subCount = !isMission ? (missionsByParent.get(p.id) || []).length : 0;
      const isRootCollapsed = !isMission && collapsedRoots.has(p.id);
      return h('div', {
        class: 'pm-item' + (p.id === selId ? ' sel' : '') + (isCompleted ? ' is-completed' : '') + (isMission ? ' is-mission' : ''),
        onclick: () => selectProject(p),
      },
        h('div', { class: 'pm-item-title' },
          isMission ? h('span', { class: 'pm-mission-glyph', text: '↳' }) : h('img', { src: icon('projects', true), alt: '' }),
          h('span', { class: 'pm-item-name', text: p.name }),
          h('button', {
            class: 'pm-item-ren',
            type: 'button',
            title: `重命名「${p.name}」`,
            text: '✎',
            onclick: async (e) => {
              e.stopPropagation();
              const n = await askText({ title: isMission ? '重命名子协作局' : '重命名项目', value: p.name, max: 50 });
              if (n && n !== p.name) {
                const r = await mesh.saveProject({ id: p.id, name: n });
                say(r && r.ok ? `已重命名为「${n}」` : ((r && r.msg) || '重命名失败'));
              }
            },
          }),
          subCount > 0 ? h('button', {
            class: 'pm-root-toggle',
            type: 'button',
            title: isRootCollapsed ? `展开 ${subCount} 个协作局` : `收起 ${subCount} 个协作局`,
            text: isRootCollapsed ? '▸' : '▾',
            onclick: (e) => {
              e.stopPropagation();
              if (collapsedRoots.has(p.id)) collapsedRoots.delete(p.id);
              else collapsedRoots.add(p.id);
              renderSide();
            },
          }) : null
        ),
        h('div', { class: 'pm-item-meta' },
          h('span', {
            text: isMission
              ? `${(p.nodes || []).length} 个会话${p.inheritedWorkspaces ? ' · 继承围栏' : ` · ${(p.workspaces || []).length} 个工作区`}`
              : `${(p.nodes || []).length} 个会话 · ${(p.workspaces || []).length} 个工作区${subCount ? ` · ${subCount} 协作局` : ''}`,
          }),
          isCompleted ? h('span', { class: 'pm-badge done', text: '已结项' }) : null,
          p.mode === 'cowork' ? h('span', { class: 'pm-badge cowork', text: '轻量协同', title: 'Cowork 轻量协同：默认 worktree 防冲突、免交卷催促、保留最后回复自动转交与点名防丢、关窗自动归档' }) : null,
          !isCompleted && !isMission && p.independentMissions ? h('span', {
            class: 'pm-badge indep',
            text: '独立模式',
            title: '主项目主控仅作讨论；子协作局会话内部独立运行，看门狗仅向各 Sub-Master 汇报',
          }) : null,
          !isCompleted && p.paused ? h('span', { class: 'pm-badge paused', text: '已暂停' }) : null,
          !isCompleted && !p.paused && p.watchdogPaused ? h('span', { class: 'pm-badge paused', text: '静默等待', title: 'Master 暂停了看门狗等待外部事件，事件到达时自动恢复' }) : null,
          !isCompleted && decisionCount ? h('span', { class: 'pm-badge dec', text: `待决策 ${decisionCount}` }) : null,
          !isCompleted && reviewCount ? h('span', { class: 'pm-badge warn', text: `待检视 ${reviewCount}` }) : null,
          !isCompleted && streamingCount ? h('span', { class: 'pm-badge warn', text: `传输中 ${streamingCount}` }) : null
        )
      );
    };

    const renderRootGroup = (root) => {
      const subs = missionsByParent.get(root.id) || [];
      const activeSubs = subs.filter((c) => c.status !== 'completed');
      const doneSubs = subs.filter((c) => c.status === 'completed');
      if (doneSubs.some((c) => c.id === selId)) missionDoneFolds.add(root.id);
      const nodes = [renderItem(root, false)];
      if (subs.length && !collapsedRoots.has(root.id)) {
        const subNodes = [...activeSubs.map((c) => renderItem(c, true))];
        if (doneSubs.length) {
          const isOpen = missionDoneFolds.has(root.id);
          subNodes.push(
            h('button', {
              class: 'pm-side-fold is-sub',
              type: 'button',
              text: `${isOpen ? '▾' : '▸'} 已结项协作局 (${doneSubs.length})`,
              onclick: () => {
                if (isOpen) missionDoneFolds.delete(root.id);
                else missionDoneFolds.add(root.id);
                renderSide();
              },
            })
          );
          if (isOpen) subNodes.push(...doneSubs.map((c) => renderItem(c, true)));
        }
        nodes.push(h('div', { class: 'pm-mission-list' }, ...subNodes));
      }
      return nodes;
    };

    const children = [];
    // Cross-project pending human decisions inbox banner at top of sidebar
    const globalOpenDecisions = [];
    for (const p of list) {
      if (p.status === 'completed') continue;
      for (const dec of p.decisions || []) {
        if (dec && dec.status === 'open') {
          globalOpenDecisions.push({ proj: p, dec });
        }
      }
    }
    if (globalOpenDecisions.length) {
      children.push(
        h('div', { class: 'pm-side-decisions' },
          h('div', { class: 'pm-side-dec-head' },
            h('span', { text: `🧭 待我决策 (${globalOpenDecisions.length})` })
          ),
          ...globalOpenDecisions.slice(0, 6).map(({ proj: dp, dec }) => h('button', {
            class: 'pm-side-dec-item',
            type: 'button',
            title: `${dp.name} · ${dec.title}`,
            onclick: () => {
              selId = dp.id;
              activeTab = 'board';
              pendingDecision = dec.id;
              render();
            },
          },
            h('span', { class: 'pm-side-dec-proj', text: dp.name }),
            h('span', { class: 'pm-side-dec-title', text: dec.title || dec.question || dec.id })
          ))
        )
      );
    }
    if (activeRoots.length) {
      for (const r of activeRoots) children.push(...renderRootGroup(r));
    } else {
      children.push(h('div', { class: 'pm-empty', text: '当前没有进行中的项目。' }));
    }
    if (completedRoots.length) {
      children.push(
        h('button', {
          class: 'pm-side-fold',
          type: 'button',
          text: `${completedFoldOpen ? '▾' : '▸'} 已结项项目 (${completedRoots.length})`,
          onclick: () => { completedFoldOpen = !completedFoldOpen; renderSide(); },
        })
      );
      if (completedFoldOpen) {
        for (const r of completedRoots) children.push(...renderRootGroup(r));
      }
    }
    sideList.replaceChildren(...children);
  }

  function renderTabs(proj) {
    const reviewCount = (proj.nodes || []).filter((n) => n.reviewStatus === 'waiting_review').length;
    const openDecCount = Number(proj.openDecisionCount) || (proj.decisions || []).filter((d) => d && d.status === 'open').length;
    const tasks = proj.tasks || [];
    const taskCount = tasks.length;
    const doneCount = tasks.filter((t) => t.status === 'done').length;
    const roadmapSuffix = taskCount ? ` (${doneCount}/${taskCount})` : '';
    const boardSuffix = openDecCount
      ? ` (待决策 ${openDecCount})`
      : (proj.boardSeq ? ` (#${proj.boardSeq})` : (taskCount ? ` (${taskCount})` : ''));
    const isCowork = proj.mode === 'cowork';
    const vfsSuffix = ` (${(proj.workspaces || []).length})`;
    const tabs = isCowork && !taskCount
      ? [
          ['board', '黑板', icon('notepad_file', true), boardSuffix],
          ['topo', '协同拓扑', icon('projects', true), reviewCount ? ` (${reviewCount})` : ''],
          ['vfs', '跨机目录与权限', icon('tree', true), vfsSuffix],
          ['events', '触发器与看门狗', icon('clock', true), (proj.triggers || []).length ? ` (${(proj.triggers || []).length})` : ''],
        ]
      : [
          ['research', '研究与计算', icon('magnifying_glass', true), ''],
          ['roadmap', '项目画布', icon('tree', true), roadmapSuffix, '项目画布 (Canvas)：主线与分支推进视图'],
          ['board', '黑板与任务', icon('notepad_file', true), boardSuffix],
          ['topo', '协同拓扑与契约', icon('projects', true), reviewCount ? ` (${reviewCount})` : ''],
          ['vfs', '跨机目录与权限', icon('tree', true), vfsSuffix],
          ['events', '触发器与看门狗', icon('clock', true), (proj.triggers || []).length ? ` (${(proj.triggers || []).length})` : ''],
        ];
    if (!tabs.some(([k]) => k === activeTab)) activeTab = tabs[0][0];
    tabBar.replaceChildren(...tabs.map(([k, label, ic, suffix, tip]) =>
      h('button', {
        class: 'pm-tab' + (activeTab === k ? ' active' : ''),
        type: 'button',
        ...(tip ? { title: tip } : {}),
        onclick: () => { activeTab = k; renderMain(); },
      }, h('img', { src: ic, alt: '' }), label + suffix)
    ));
  }

  function renderMainHeadOnly() {
    const proj = currentProject();
    if (!proj) return;
    const allList = mesh.list();
    const hasChildren = allList.some((x) => x.parentId === proj.id);
    const rootCandidates = allList.filter((x) => !x.parentId && x.id !== proj.id);
    const memOwner = proj.memoryOwnerId || proj.id;
    const memOwnerName = proj.memoryOwnerName || proj.name;
    const memN = memCounts.get(memOwner) || memCounts.get(memOwnerName) || 0;
    const myJobs = queueJobs.filter((j) => j && j.projectId === proj.id);
    const runN = myJobs.filter((j) => /run|exec|active/i.test(String(j.status || j.state || ''))).length;
    const pendN = myJobs.filter((j) => /queue|pend|wait/i.test(String(j.status || j.state || ''))).length;
    const compLabel = (runN || pendN) ? `⚡ 算力作业: 运行 ${runN} / 排队 ${pendN}` : '⚡ 算力作业';
    const isCowork = proj.mode === 'cowork';
    mainHead.replaceChildren(
      h('div', { class: 'pm-title-row' },
        h('img', { src: icon('projects', true), alt: '' }),
        h('b', { text: proj.name }),
        isCowork ? h('span', { class: 'pm-badge cowork', text: '轻量协同', title: 'Cowork 轻量模式：发起会话照常工作，拉起搭档默认独立 worktree 分支防冲突，保留最后回复自动转交与点名防丢，关窗自动归档' }) : null,
        proj.parentId && proj.parentName ? h('button', {
          class: 'pm-parent-pill' + (proj.parentIndependentMode ? ' is-indep' : ''),
          type: 'button',
          title: proj.parentIndependentMode
            ? `本子协作局归属于大课题「${proj.parentName}」（当前为独立模式：共享目录围栏与记忆库，但所有会话在本子局内部运行，看门狗仅向本局 Sub-Master 汇报），点击切回父课题`
            : `本子协作局归属于大课题「${proj.parentName}」（共享其目录围栏与记忆库），点击切回父课题`,
          text: proj.parentIndependentMode ? `↳ 归属：${proj.parentName}（独立模式）` : `↳ 归属：${proj.parentName}`,
          onclick: () => {
            const par = mesh.get(proj.parentId);
            if (par) selectProject(par);
            else { selId = proj.parentId; render(); }
          },
        }) : null,
        !proj.parentId && !isCowork ? h('button', {
          class: 'btn go',
          type: 'button',
          title: `在「${proj.name}」下新建独立子协作局（自动继承本课题跨机目录围栏，记忆与复盘自动归口到本课题）`,
          text: '＋ 新建协作局',
          onclick: () => createMissionFor(proj),
        }) : null,
        h('button', {
          class: 'btn',
          type: 'button',
          title: proj.parentId
            ? `查看所属大课题「${memOwnerName}」的共享记忆（子协作局复盘自动归口于此）`
            : '查看并管理本项目专属记忆（记忆与存档）',
          text: memN ? `🧠 项目记忆 (${memN})` : '🧠 项目记忆',
          onclick: () => {
            try { location.hash = '#knowledge?tab=memory&scope=project&owner=' + encodeURIComponent(memOwner); } catch {}
            import('./knowledge.js').then((m) => m.open({ tab: 'memory', scope: 'project', owner: memOwner })).catch(() => {});
          },
        }),
        h('button', {
          class: 'btn' + (runN || pendN ? ' go' : ''),
          type: 'button',
          title: '前往设备与算力中心查看本项目算力作业或提交新算例',
          text: compLabel,
          onclick: () => { location.hash = '#infra?tab=compute&project=' + encodeURIComponent(proj.id); },
        }),
        h('button', {
          class: 'btn',
          type: 'button',
          title: '前往 AI 与额度中心管理全局模型池与角色模板',
          text: '⚙ 模型池与角色',
          onclick: () => { location.hash = '#ai?tab=models'; },
        }),
        (() => {
          const master = (proj.nodes || []).find((n) => !n.archived && n.role === 'master' && n.sessionId);
          if (!master) return null;
          const isOffline = master.liveState === 'history' || master.liveState === 'ended';
          return h('button', {
            class: 'btn' + (isOffline ? ' go' : ''),
            type: 'button',
            title: isOffline
              ? `在 ${master.machine} 上按需恢复${isCowork ? '发起会话' : ' Master '}原交互终端（不会自动拉起其他历史节点）`
              : `${isCowork ? '发起会话' : 'Master '}当前在线（${master.liveState}），点击前往糖糖看板查看对话`,
            text: isOffline ? (isCowork ? '▶ 拉起发起会话' : '▶ 拉起主控终端') : (isCowork ? '💬 发起会话在线' : '💬 主控在线'),
            onclick: async () => {
              if (!isOffline) {
                dashboard.openSession(master.machine, master.sessionId);
                return;
              }
              say(`正在 ${master.machine} 上拉起 Master 原交互终端…`);
              const r = await mesh.resumeNode(proj.id, master.id);
              say((r && r.msg) || (r && r.ok ? '已拉起主控终端' : '拉起主控终端失败'));
            },
          });
        })(),
        proj.status === 'completed'
          ? h('span', { class: 'pm-badge done', text: '✓ 已结项' })
          : h('button', {
            class: 'btn' + (proj.paused ? ' go' : ''),
            type: 'button',
            title: proj.paused ? '恢复项目，收件箱中暂存的消息自动投出' : PAUSE_HELP,
            text: proj.paused ? '▶ 恢复项目' : '⏸ 暂停项目',
            onclick: () => toggleProjectPause(proj, say),
          }),
        proj.status === 'completed'
          ? h('button', {
            class: 'btn go',
            type: 'button',
            title: '重新打开已结项项目，恢复正常看门狗巡检与主列表展示',
            text: '↺ 重新打开',
            onclick: async () => {
              const r = await mesh.setProjectStatus(proj.id, 'active');
              say((r && r.msg) || '已重新打开项目');
            },
          })
          : h('button', {
            class: 'btn',
            type: 'button',
            title: '结项归档：彻底停止看门狗、清除告警、折叠进已结项分组并自动生成复盘与组织画像',
            text: '✓ 结项',
            onclick: async () => {
              const summary = await askText({
                title: `结项归档 · ${proj.name}`,
                label: '可选：填写一句结项摘要（留空也可直接结项，系统会自动生成组织画像并触发项目记忆复盘）：',
                value: proj.completedSummary || '',
                max: 300,
              });
              if (summary === null) return;
              const r = await mesh.setProjectStatus(proj.id, 'completed', { summary });
              say((r && r.msg) || '项目已结项归档');
            },
          }),
        h('label', { class: 'pm-chk', style: 'margin-left:auto' },
          h('input', {
            type: 'checkbox',
            checked: proj.autoResumeMaster !== false,
            onchange: (e) => mesh.saveProject({ id: proj.id, name: proj.name, autoResumeMaster: e.target.checked }),
          }),
          '自动唤醒主会话'
        ),
        !isCowork ? h('label', {
          class: 'pm-chk',
          title: '开启后通过 PreToolUse Hook 物理硬拦截 Master 亲自干活：放行读写 .md 文档、任意 git 操作、只读查看、ame-mesh 调度与 hpc 只读查询；硬拦修改非 .md 文件、跑测试/脚本命令、调用 hpc_submit/cancel/prioritize（子项目默认开启，1 秒内实时生效）',
        },
          h('input', {
            type: 'checkbox',
            checked: proj.strictMaster === true,
            onchange: async (e) => {
              const next = e.target.checked;
              const r = await mesh.saveProject({ id: proj.id, name: proj.name, strictMaster: next });
              say(r && r.ok
                ? (next ? '已开启「主控禁动手」：Master 仅可统筹、写 .md 文档与执行 git/只读命令' : '已关闭「主控禁动手」：Master 恢复完整工具权限')
                : ((r && r.msg) || '保存失败'));
            },
          }),
          '主控禁动手'
        ) : null,
        !proj.parentId && !isCowork ? renderFederationConfig(proj, hasChildren) : null,
        !hasChildren && rootCandidates.length ? h('select', {
          class: 'field pm-parent-select',
          title: '可将当前项目挂靠到某个大课题下作为子协作局，或设为独立顶层课题',
          onchange: async (e) => {
            const nextParent = e.target.value || '';
            const r = await mesh.saveProject({ id: proj.id, name: proj.name, parentId: nextParent });
            if (r && r.ok) {
              const pn = nextParent ? (rootCandidates.find((x) => x.id === nextParent)?.name || '') : '';
              say(pn ? `已将「${proj.name}」挂靠到「${pn}」下` : `已将「${proj.name}」设为独立顶层课题`);
            }
          },
        },
          h('option', { value: '', selected: !proj.parentId, text: '顶层课题（独立）' }),
          ...rootCandidates.map((rc) => h('option', { value: rc.id, selected: proj.parentId === rc.id, text: `归属：${rc.name}` }))
        ) : null,
        h('button', { class: 'btn', type: 'button', text: '重命名', onclick: async () => {
          const n = await askText({ title: '重命名项目', value: proj.name, max: 50 });
          if (n && n !== proj.name) await mesh.saveProject({ id: proj.id, name: n });
        } }),
        h('button', { class: 'btn no', type: 'button', text: '删除项目', onclick: async () => {
          if (await confirmBox(`确定删除协同项目「${proj.name}」吗？（看板会话记录仍会保留）`, { danger: true })) {
            await mesh.deleteProject(proj.id);
            selId = null;
            render();
          }
        } })
      )
    );
  }

  function renderMain() {
    const proj = currentProject();
    if (researchView && (!proj || activeTab !== 'research' || researchView.projectId !== proj.id)) { researchView.destroy(); researchView = null; }
    if (roadmapView && (!proj || activeTab !== 'roadmap' || roadmapView.projectId !== proj.id)) { roadmapView.destroy(); roadmapView = null; }
    if (boardView && (!proj || activeTab !== 'board' || boardView.projectId !== proj.id)) { boardView.destroy(); boardView = null; }
    if (topoView && (!proj || activeTab !== 'topo' || topoView.projectId !== proj.id)) { topoView.destroy(); topoView = null; }
    if (!proj) {
      mainHead.replaceChildren(h('b', { text: '尚未选择项目' }));
      tabBar.replaceChildren();
      mainBody.replaceChildren(h('div', { class: 'pm-empty', text: '请先在左侧点击「＋ 新建项目」，或者在任意会话中使用 ame-mesh 工具自动创建。' }));
      return;
    }
    renderMainHeadOnly();
    renderTabs(proj);
    if (activeTab === 'research') {
      if (!researchView) { researchView = researchTab(proj); mainBody.replaceChildren(researchView.root); }
    } else if (activeTab === 'roadmap') {
      if (!roadmapView) {
        roadmapView = createRoadmapView(proj, {
          say,
          onSelectProject: openProjectById,
          onOpenChannel: (ch) => {
            pendingChannel = ch;
            activeTab = 'board';
            renderMain();
          },
        });
        mainBody.replaceChildren(roadmapView.root);
      } else {
        roadmapView.update(proj);
      }
    } else if (activeTab === 'board') {
      if (!boardView) {
        boardView = createBoardTab(proj, { say, boardDrafts, onSelectProject: openProjectById });
        mainBody.replaceChildren(boardView.root);
      } else {
        boardView.update(proj);
      }
      if (pendingChannel) {
        const ch = pendingChannel;
        pendingChannel = null;
        if (typeof boardView.switchChannel === 'function') boardView.switchChannel(ch);
      }
      if (pendingSeq != null) {
        const s = pendingSeq;
        pendingSeq = null;
        boardView.jumpToSeq(s);
      }
      if (pendingDecision) {
        const decId = pendingDecision;
        pendingDecision = null;
        if (typeof boardView.jumpToDecision === 'function') boardView.jumpToDecision(decId);
      }
    } else if (activeTab === 'topo') {
      if (!topoView) {
        topoView = createTopologyView(proj, {
          nodeCard,
          openSpawnDialog: (p) => openSpawnDialog(p, dialogDeps),
          openBindSessionDialog: (p) => openBindSessionDialog(p, dialogDeps),
          openLinkDialog: (p) => openLinkDialog(p, dialogDeps),
          onSelectProject: openProjectById,
        });
        mainBody.replaceChildren(topoView.root);
      } else {
        topoView.update(proj);
      }
      if (pendingNode) {
        const nd = pendingNode;
        pendingNode = null;
        topoView.focusNode(nd);
      }
    } else if (activeTab === 'vfs') {
      renderVfsTab(mainBody, proj, {
        say,
        expandedTreeKey,
        onToggleTreeKey: (k) => { expandedTreeKey = k; renderMain(); },
        openAddWorkspaceDialog: (p, allCat) => openAddWorkspaceDialog(p, allCat, dialogDeps),
        openManualWorkspaceDialog: (p) => openManualWorkspaceDialog(p, dialogDeps),
      });
    } else {
      renderEventsTab(mainBody, proj, {
        openAddTriggerDialog: (p) => openAddTriggerDialog(p, dialogDeps),
        openWatchdogConfigDialog: () => openWatchdogConfigDialog(dialogDeps),
        say,
      });
    }
  }

  function render() {
    renderSide();
    renderMain();
  }

  const offMesh = mesh.subscribe(render);
  const offCat = catalog.subscribe(render);
  const offSess = net.on('sessions', render);
  refreshAuxStats();
  const auxTimer = setInterval(() => { if (!destroyed && root.isConnected) refreshAuxStats(); }, 30000);

  return {
    root,
    select(id) { selId = id; render(); },
    navigate(id, opts = {}) {
      if (id) selId = id;
      if (opts.tab) activeTab = normalizeTab(opts.tab);
      else if (opts.node) activeTab = 'topo';
      else if (opts.seq || opts.decision) activeTab = 'board';
      if (opts.node) pendingNode = opts.node;
      if (opts.seq) pendingSeq = opts.seq;
      if (opts.decision) pendingDecision = opts.decision;
      render();
      refreshAuxStats();
    },
    destroy() {
      destroyed = true;
      clearInterval(auxTimer);
      if (researchView) researchView.destroy();
      if (roadmapView) roadmapView.destroy();
      if (boardView) boardView.destroy();
      if (topoView) topoView.destroy();
      offMesh();
      offCat();
      offSess();
    },
  };
}

// Node cards, Workspaces/VFS tree, File Transfers, and Triggers/Events tabs for AmeMesh Projects (used by projects.js).
import { h, icon, ago } from '../util.js';
import * as mesh from '../mesh.js';
import * as catalog from '../fs-catalog.js';
import { size } from '../filetypes.js';
import { confirmBox } from '../dialog.js';
import { openNoteDialog, open as openExplorer } from './explorer.js';
import * as dashboard from './dashboard.js';
import { ROLE_NAMES, REVIEW_NAMES, TOPO_EDGE_TYPE_NAMES } from './proj-const.js';
import { openHandoffDialog } from './proj-dialogs.js';

// 「暂停项目」是真暂停（服务端 pausedBy）：自动唤醒、投递、派活、交接全部停下，消息进收件箱，恢复后自动投出。
// Master 自己调用的 watchdog_pause 只是「静默等待」：只停看门狗，外部事件到达时自动恢复。
export const PAUSE_HELP = '暂停后：看门狗停止巡检，额度耗尽也不自动交接；黑板 @、节点间消息、目录触发与算力回调只存入收件箱，不唤醒会话；Agent 不能派活或交接。正在进行的这一轮不会被打断。你在界面上的操作（下发指令、黑板发帖、立即投递、手动交接）照常生效。恢复项目后，暂存的消息自动投出。';

export async function toggleProjectPause(proj, say = () => {}) {
  if (proj.paused) {
    const r = await mesh.setProjectStatus(proj.id, 'active');
    say((r && r.msg) || '项目已恢复');
    return r;
  }
  if (!(await confirmBox(PAUSE_HELP, { title: `暂停项目「${proj.name}」`, ok: '暂停项目', cancel: '取消' }))) return null;
  const r = await mesh.setProjectStatus(proj.id, 'paused');
  say((r && r.msg) || '项目已暂停');
  return r;
}

// 「14:05（还有 12 分钟）」：定时唤醒的到点时间
function timerWhen(dueAt) {
  const d = new Date(dueAt), left = Math.max(0, Math.round((dueAt - Date.now()) / 60e3));
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `${hm}（${left >= 60 ? `还有 ${Math.floor(left / 60)} 小时 ${left % 60} 分钟` : left ? `还有 ${left} 分钟` : '即将'}）`;
}

// 节点详情卡片里的静态连线：每条出/入边一个小 × 用于断开
function nodeEdgeRow(proj, n, { say }) {
  const nodes = proj.nodes || [];
  const mine = (proj.edges || []).filter((e) => e.from === n.id || e.to === n.id);
  if (!mine.length) return null;
  return h('div', { class: 'pm-node-edges' },
    h('span', { class: 'pm-node-edges-hd', text: '连线：' }),
    ...mine.map((e) => {
      const out = e.from === n.id;
      const other = nodes.find((x) => x.id === (out ? e.to : e.from));
      const type = e.type || 'master-worker';
      return h('span', { class: `pm-node-edge t-${type}`, title: `${out ? '出边' : '入边'} · ${TOPO_EDGE_TYPE_NAMES[type] || type}` },
        h('span', { text: `${out ? '→' : '←'} ${other ? (other.alias || other.label || other.id) : (out ? e.to : e.from)}` }),
        h('small', { text: TOPO_EDGE_TYPE_NAMES[type] || type }),
        h('button', { class: 'pm-edge-del', type: 'button', title: '断开连线', text: '×', onclick: async (ev) => {
          ev.stopPropagation();
          const r = await mesh.removeEdge(proj.id, e.from, e.to);
          if (r && r.ok === false) say(r.msg || '断开连线失败');
        } })
      );
    })
  );
}

export function renderNodeCard(proj, n, { say, openSendDialog }) {
  const isDiscuss = n.role === 'discuss';
  const [rCls, rText] = isDiscuss && n.reviewStatus === 'running'
    ? ['run', '对话中 (关窗自动归档)']
    : (REVIEW_NAMES[n.reviewStatus] || ['run', n.reviewStatus || '就绪']);
  const inboxCount = Array.isArray(n.inbox) ? n.inbox.length : 0;
  const hasWorktree = n.workspaceMode === 'worktree' || !!n.worktreeBranch;
  const wtBranch = n.worktreeBranch || '隔离分支';
  return h('div', { class: `pm-node role-${n.role}` },
    h('div', { class: 'pm-node-top' },
      h('span', { class: `pm-role-tag ${n.role}`, text: ROLE_NAMES[n.role] || n.role }),
      h('b', { class: 'pm-node-name', text: n.alias || n.label || n.id }),
      h('span', { class: 'pm-node-mach', text: `${n.machine} · ${n.tool || 'claude'}${n.model ? ':' + n.model : ''}` }),
      n.pinModel && n.role !== 'master' ? h('span', { class: 'pm-badge paused', title: '已固定当前模型：额度耗尽不自动换模型交接，保留原窗口等待额度恢复后自动续跑', text: '🔒 固定模型' }) : null,
      hasWorktree ? h('span', { class: 'pm-wt-badge', title: n.worktreePath || '', text: `worktree: ${wtBranch}` }) : null,
      n.archived ? h('span', { class: 'pm-rev-badge done', text: '已归档 (保留痕迹)' }) : h('span', { class: `pm-rev-badge ${rCls}`, text: rText }),
      n.archived && n.terminalCloseFailed ? h('span', {
        class: 'pm-badge warn',
        title: '归档时终端窗口未能自动关闭，请检查并手动关闭窗口',
        text: '终端未关',
      }) : null,
      n.asking ? h('button', {
        type: 'button',
        class: 'pm-badge err',
        style: 'cursor:pointer;border:1px solid currentColor;',
        title: '点击前往糖糖看板查看并确认该会话的权限弹窗',
        onclick: (e) => {
          e.stopPropagation();
          if (n.machine && n.sessionId) dashboard.openSession(n.machine, n.sessionId);
        },
        text: '等你确认权限 (点此前往)',
      }) : null
    ),
    n.cwd ? h('div', { class: 'pm-node-cwd', text: `📁 目录：${n.cwd}` }) : null,
    n.watchdogAlert ? h('div', { class: 'pm-node-wd' },
      h('span', { class: 'pm-wd-badge', text: `⚠️ 看门狗告警：${n.watchdogAlert.label}${n.watchdogAlert.detail ? ' (' + n.watchdogAlert.detail + ')' : ''}` }),
      h('button', { class: 'btn xact', type: 'button', text: '忽略告警', onclick: async () => {
        await mesh.dismissWatchdog(proj.id, n.id);
      } })
    ) : null,
    h('div', { class: 'pm-contract' },
      h('div', {}, h('b', { text: isDiscuss ? '讨论主题：' : '目标 (Goal)：' }), h('span', { text: n.goal || (isDiscuss ? '（与用户自由讨论推敲）' : '（未设定明确目标）') })),
      h('div', {}, h('b', { text: isDiscuss ? '协作与退出约定：' : '停机检视边界 (Stop Gate)：' }), h('span', { text: n.stopCondition || (isDiscuss ? '（用户授意时发黑板 @master，敲 /exit 或关窗即自动归档）' : '（完成本轮或遇阻塞即停）') }))
    ),
    n.lastReport ? h('div', { class: 'pm-node-rep', text: `📋 最新汇报：${n.lastReport}` }) : null,
    n.lastAct ? h('div', { class: 'pm-node-act', text: `实时状态 [${n.liveState}]：${n.lastAct}` }) : null,
    inboxCount ? h('div', { class: 'pm-node-inbox' },
      h('span', { text: `📥 收件箱有 ${inboxCount} 条待投递消息` }),
      h('button', { class: 'btn xact', type: 'button', text: '立即唤醒投递', onclick: async () => {
        say('正在唤醒并投递收件箱消息…');
        const r = await mesh.flushInbox(proj.id, n.id);
        say(r.msg || (r.ok ? '已投递' : '投递失败'));
      } })
    ) : null,
    ...(proj.timers || []).filter((t) => t && t.nodeId === n.id).map((t) => h('div', { class: 'pm-node-inbox' },
      h('span', { title: `定时器 ${t.id}${t.source === 'hook' ? '（由纯 sleep 等待自动转换）' : ''}`, text: `⏰ ${timerWhen(t.dueAt)} 定时唤醒：${String(t.text || '').slice(0, 80)}${proj.paused ? '（项目已暂停，到点存入收件箱）' : ''}` }),
      h('button', { class: 'btn xact', type: 'button', text: '取消定时', onclick: async () => {
        const r = await mesh.cancelTimer(proj.id, t.id);
        say((r && r.msg) || (r && r.ok ? '已取消定时唤醒' : '取消失败'));
      } }))),
    nodeEdgeRow(proj, n, { say }),
    h('div', { class: 'pm-node-btns' },
      n.archived ? h('button', {
        class: 'btn go',
        type: 'button',
        title: n.sessionId
          ? '解除归档，并在目标电脑重新弹出该节点的原对话终端窗口（保留完整上下文与原模型）'
          : '解除该节点的归档状态，恢复为活跃节点',
        text: n.sessionId ? '↺ 恢复并拉起窗口' : '↺ 解除归档',
        onclick: async () => {
          say(n.sessionId ? '正在解除归档并恢复原对话窗口…' : '正在解除归档…');
          const r = await mesh.unarchiveNode(proj.id, n.id, { openTerminal: Boolean(n.sessionId) });
          say((r && r.msg) || (r && r.ok ? '已恢复节点' : '恢复失败'));
        },
      }) : null,
      h('button', { class: n.archived ? 'btn' : 'btn go', type: 'button', text: '下发指令 / 改契约', onclick: () => openSendDialog(proj, n) }),
      n.reviewStatus === 'waiting_review' ? h('button', { class: 'btn', type: 'button', text: '静默批准结单', onclick: async () => {
        const r = await mesh.reviewNode(proj.id, n.id, 'approve');
        say(r.msg || (r.ok ? '已批准结单' : '操作失败'));
      } }) : null,
      n.reviewStatus === 'waiting_review' ? h('button', { class: 'btn', type: 'button', text: '✓ 批准检视继续', onclick: () => openSendDialog(proj, n, '检视通过，请继续下一阶段任务。') }) : null,
      !n.archived ? h('button', {
        class: 'btn',
        type: 'button',
        title: n.role === 'master'
          ? '主控额度用完时，在同一目录启动新的 Master 会话接管本项目（原主控会话保留不关）'
          : '额度用完或需要换模型时，启动新会话继承契约、任务和工作树，并附前任会话摘要',
        text: n.role === 'master' ? '交接主控…' : '交接…',
        onclick: () => openHandoffDialog(proj, n, { say }),
      }) : null,
      !n.archived && n.role !== 'master' ? h('button', { class: 'btn', type: 'button', title: '停止唤醒与看门狗巡检，但永久保留在拓扑图和黑板历史痕迹中', text: '归档退役', onclick: async () => {
        const closeTerm = await confirmBox(
          `是否同时向「${n.alias || n.id}」发送 /exit 优雅退出该会话？`,
          {
            title: '归档退役节点',
            ok: '归档并退出会话',
            cancel: '仅归档（保留窗口）',
          }
        );
        const r = await mesh.reviewNode(proj.id, n.id, 'archive', '', closeTerm);
        if (r && r.ok && closeTerm && r.terminalClosed === false) {
          say('已归档，但终端窗口未能自动关闭，请手动关闭');
        } else {
          say((r && r.msg) || (r && r.ok ? '节点已归档退役' : '归档失败'));
        }
      } }) : null,
      n.sessionId ? h('button', { class: 'btn', type: 'button', text: '在糖糖看板打开对话', onclick: () => dashboard.openSession(n.machine, n.sessionId) }) : null,
      h('label', { class: 'pm-chk', title: '当该会话已关闭时，收到消息是否自动在后台或终端唤醒续聊' },
        h('input', {
          type: 'checkbox',
          checked: n.autoResumeClosed !== false,
          onchange: (e) => mesh.upsertNode(proj.id, { id: n.id, autoResumeClosed: e.target.checked }),
        }),
        '关闭时自动唤醒'
      ),
      n.role !== 'master' ? h('label', { class: 'pm-chk', title: '固定当前模型：额度耗尽或限流时不自动换模型交接、不关终端，等待额度恢复后自动唤醒续跑' },
        h('input', {
          type: 'checkbox',
          checked: n.pinModel === true,
          onchange: (e) => mesh.upsertNode(proj.id, { id: n.id, pinModel: e.target.checked }),
        }),
        '固定模型 (不自动换人)'
      ) : null,
      h('button', { class: 'btn no', type: 'button', text: '移除', onclick: async () => {
        if (n.workspaceMode === 'worktree' && n.worktreePath) {
          say('正在检查节点工作树分支状态…');
          const wt = await mesh.checkWorktree(proj.id, n.id);
          const dirty = !!(wt && wt.dirty);
          const unmergedCommits = Number(wt && wt.unmergedCommits) || 0;
          if (wt && wt.ok === false) {
            const ok = await confirmBox(`无法检查节点「${n.alias || n.id}」工作树状态（${wt.msg || '目标节点可能离线'}）。确定仍要从项目拓扑中移除节点吗？`, { danger: true });
            if (!ok) return;
            await mesh.removeNode(proj.id, n.id);
            return;
          }
          if (dirty || unmergedCommits > 0) {
            const ok = await confirmBox(
              `该节点工作树分支「${n.worktreeBranch || (wt && wt.branch) || '隔离分支'}」存在未提交改动或 ${unmergedCommits} 个未合并提交。建议先合并分支再删除；确定要移除节点并保留/清理工作树吗？`,
              { title: '未合并工作树警告', ok: '继续移除', danger: true }
            );
            if (!ok) return;
            const clean = await confirmBox(
              `是否同时强制清理工作树目录与分支「${n.worktreePath}」？（选「保留工作树」可稍后手动合并）`,
              { title: '清理工作树', ok: '强制清理', cancel: '保留工作树', danger: true }
            );
            if (clean) {
              const wr = await mesh.removeWorktree(proj.id, n.id, true);
              if (!wr || !wr.ok) say((wr && wr.msg) || '清理工作树失败，将继续移除拓扑节点');
            }
            await mesh.removeNode(proj.id, n.id);
            say(clean ? '已清理工作树并移除节点' : '已移除节点（工作树目录已保留）');
            return;
          }
          const ok = await confirmBox(`从项目拓扑中移除节点「${n.alias || n.id}」？（不会删除原对话记录）`, { danger: true });
          if (!ok) return;
          const clean = await confirmBox(
            `工作树分支「${n.worktreeBranch || '隔离分支'}」无未提交改动或未合并提交，是否同时清理工作树目录？`,
            { title: '清理工作树', ok: '清理工作树', cancel: '保留目录' }
          );
          if (clean) {
            const wr = await mesh.removeWorktree(proj.id, n.id, false);
            if (!wr || !wr.ok) say((wr && wr.msg) || '清理工作树失败，将继续移除拓扑节点');
          }
          await mesh.removeNode(proj.id, n.id);
          say(clean ? '已清理工作树并移除节点' : '已移除节点');
          return;
        }
        if (await confirmBox(`从项目拓扑中移除节点「${n.alias || n.id}」？（不会删除原对话记录）`, { danger: true })) {
          await mesh.removeNode(proj.id, n.id);
        }
      } })
    )
  );
}

function renderSnapshotTree(machine, rootPath, snap) {
  if (!snap || !Array.isArray(snap.tree)) {
    return h('div', { class: 'pm-tree-box', text: '群晖尚无该目录的结构树快照，请点击「刷新树」（需目标电脑在线）。' });
  }
  function buildNodes(items) {
    return h('ul', { class: 'pm-tree-ul' }, ...items.map((it) =>
      h('li', { class: 'pm-tree-li' },
        h('span', { class: it.dir ? 'pm-tree-dir' : 'pm-tree-file', text: (it.dir ? '📁 ' : '📄 ') + it.name }),
        !it.dir ? h('small', { text: ` (${size(it.size)})` }) : null,
        it.skipped ? h('small', { class: 'pm-tree-skip', text: ' [已折叠依赖/构建目录]' }) : null,
        it.children && it.children.length ? buildNodes(it.children) : null
      )
    ));
  }
  return h('div', { class: 'pm-tree-box' },
    h('div', { class: 'pm-tree-meta', text: `快照时间：${ago(snap.scannedAt)} · 共记录 ${snap.count} 个条目${snap.truncated ? '（已截断）' : ''}` }),
    snap.tree.length ? buildNodes(snap.tree) : h('div', { text: '（空文件夹）' })
  );
}

export function renderVfsTab(mainBody, proj, { say, expandedTreeKey, onToggleTreeKey, openAddWorkspaceDialog, openManualWorkspaceDialog }) {
  const allCat = catalog.list();
  const wsList = proj.workspaces || [];
  const activeStreams = (proj.transfers || []).filter((t) => t.status === 'transferring');

  const addBar = h('div', { class: 'pm-act-bar' },
    h('button', { class: 'btn go', type: 'button', text: '＋ 从已备注目录添加授权工作区…', onclick: () => openAddWorkspaceDialog(proj, allCat) }),
    h('button', { class: 'btn', type: 'button', text: '＋ 手动输入跨机路径授权…', onclick: () => openManualWorkspaceDialog(proj) }),
    h('span', { class: 'pm-hint', text: '说明：此处管理本项目跨机目录围栏权限（RW/RO）与缓存目录结构树；目录工作总结也可在「研究与计算」卡片直接展开。' })
  );

  const inheritBanner = proj.inheritedWorkspaces ? h('div', { class: 'pm-inherit-banner' },
    h('b', { text: `↳ 已自动继承父课题「${proj.parentName || proj.parentId}」的跨机目录围栏` }),
    h('span', { text: '（未单独配置时默认继承父课题；点击上方按钮为本子局配置独立目录后，将改用本子局自己的独立围栏，可收窄也可扩展到新目录。）' })
  ) : null;

  const rows = wsList.map((w) => {
    const key = `${w.machine}|${w.path}`;
    const isExp = expandedTreeKey === key;
    const snap = w.snapshot;
    const gitBranch = (snap && snap.gitBranch) || w.branch || '';
    return h('div', { class: 'pm-ws-card' },
      h('div', { class: 'pm-ws-head' },
        h('img', { src: icon('folder_tag', true), alt: '' }),
        h('b', { text: `${w.machine} : ${w.path}` }),
        w.inherited ? h('span', { class: 'pm-badge paused', text: '继承' }) : null,
        w.tag ? h('span', { class: 'xtag', text: w.tagLabel || w.tag }) : null,
        w.inherited
          ? h('span', { class: 'pm-badge paused', text: w.mode === 'ro' ? '只读 (继承)' : '读写 (继承)' })
          : h('select', {
            class: 'field pm-ws-mode',
            onchange: async (e) => {
              const next = wsList.map((x) => (x.machine === w.machine && x.path === w.path ? { ...x, mode: e.target.value } : x));
              await mesh.saveProject({ id: proj.id, name: proj.name, workspaces: next });
            },
          },
            h('option', { value: 'rw', text: '读写授权 (RW)', selected: w.mode !== 'ro' }),
            h('option', { value: 'ro', text: '只读参考 (RO)', selected: w.mode === 'ro' })
          ),
        snap && snap.freeBytes != null ? h('span', { class: 'pm-ws-free', text: `可用空间: ${size(snap.freeBytes)}` }) : null,
        gitBranch ? h('span', { class: 'pm-ws-git', text: `Git: ${gitBranch}` }) : null,
        h('div', { class: 'pm-ws-actions' },
          h('button', { class: 'btn', type: 'button', text: isExp ? '▾ 收起结构树' : '▸ 展开结构树', onclick: () => onToggleTreeKey(isExp ? null : key) }),
          h('button', { class: 'btn', type: 'button', text: '刷新树', onclick: async () => {
            say(`正在向 ${w.machine} 扫描同步 ${w.path} 的目录结构…`);
            const r = await catalog.syncTree(w.machine, w.path);
            await mesh.load();
            say(r.ok ? '目录结构树已更新' : (r.msg || '同步失败'));
          } }),
          h('button', { class: 'btn', type: 'button', text: '编辑备注', onclick: async () => {
            await openNoteDialog(w.machine, w.path);
            await mesh.load();
          } }),
          h('button', { class: 'btn', type: 'button', text: '在我的电脑打开', onclick: () => openExplorer(w.machine, w.path) }),
          !w.inherited ? h('button', { class: 'btn no', type: 'button', text: '移除', onclick: async () => {
            const next = wsList.filter((x) => !(x.machine === w.machine && x.path === w.path));
            await mesh.saveProject({ id: proj.id, name: proj.name, workspaces: next });
          } }) : null
        )
      ),
      h('div', { class: 'pm-ws-notes' },
        h('div', {}, h('b', { text: '我的备注：' }), h('span', { text: w.userNote || '（未填，点右侧「编辑备注」添加）' })),
        h('div', {}, h('b', { text: 'AI 备注：' }), h('span', { text: w.aiNote || '（AI 尚未在此目录留下备注）' }))
      ),
      isExp ? renderSnapshotTree(w.machine, w.path, snap) : null
    );
  });

  // Fold other annotated folders in NAS catalog not yet bound to this project so they don't clutter the view
  const unbound = allCat.filter((c) => !wsList.some((w) => w.machine === c.machine && w.path.replace(/\\/g, '/').toLowerCase() === c.path.replace(/\\/g, '/').toLowerCase()));
  const unboundBox = unbound.length ? h('details', { class: 'pm-unbound-sec' },
    h('summary', { class: 'pm-sec-title', style: 'cursor:pointer', text: `查看群晖上登记的其他非本项目文件夹（共 ${unbound.length} 个，可按需加入本项目）` }),
    ...unbound.map((c) => h('div', { class: 'pm-unbound-row' },
      h('span', { class: 'xtag', text: c.tagLabel || c.tag || '目录' }),
      h('b', { text: `${c.machine} : ${c.path}` }),
      h('span', { class: 'pm-unbound-note', text: c.userNote || c.aiNote || '' }),
      h('button', { class: 'btn', type: 'button', text: '＋ 加入项目 (读写)', onclick: async () => {
        const next = [...wsList, { machine: c.machine, path: c.path, mode: 'rw', tag: c.tag }];
        await mesh.saveProject({ id: proj.id, name: proj.name, workspaces: next });
      } })
    ))
  ) : null;

  const streamSection = activeStreams.length ? h('section', { style: 'margin-top:12px' },
    h('div', { class: 'pm-sec-title', text: `正在进行跨机直传（${activeStreams.length}）：` }),
    h('div', { class: 'pm-ws-list' }, ...activeStreams.map((t) => buildTransferCard(proj, t)))
  ) : null;

  mainBody.replaceChildren(
    ...[
      addBar,
      inheritBanner,
      rows.length ? h('div', { class: 'pm-ws-list' }, ...rows) : h('div', { class: 'pm-empty', text: '尚未给该项目分配专属文件夹。' }),
      unboundBox,
      streamSection,
    ].filter(Boolean)
  );
}

function buildTransferCard(proj, t) {
  const isTransferring = t.status === 'transferring';
  const badgeClass = isTransferring ? 'run' : 'done';
  const badgeText = isTransferring ? '2.5GbE 自动流式直传中…' : '已传输完成';
  return h('div', { class: `pm-xfer-card ${t.status === 'completed' ? 'done' : 'pending'}` },
    h('div', { class: 'pm-xfer-head' },
      h('img', { src: icon('handoff', true), alt: '' }),
      h('b', { text: '⚡ 跨机文件自动传输' }),
      t.size ? h('span', { class: 'pm-xfer-size', text: size(t.size) }) : null,
      h('span', { class: `pm-rev-badge ${badgeClass}`, text: badgeText }),
      h('span', { class: 'pm-xfer-time', text: ago(t.createdAt) })
    ),
    h('div', { class: 'pm-xfer-paths' },
      h('div', {}, h('b', { text: '源位置：' }), h('code', { text: `${t.fromMachine} : ${t.fromPath}` })),
      h('div', {}, h('b', { text: '目标位置：' }), h('code', { text: `${t.toMachine} : ${t.toPath}` }))
    ),
    t.note ? h('div', { class: 'pm-xfer-note', text: `说明：${t.note}` }) : null,
    t.error ? h('div', { class: 'pm-xfer-note', text: `传输提示：${t.error}` }) : null
  );
}

export function renderTransfersTab(mainBody, proj) {
  const xfers = (proj.transfers || []).filter((t) => t.mode !== 'manual_disk');
  const cards = xfers.map((t) => buildTransferCard(proj, t));
  mainBody.replaceChildren(
    cards.length ? h('div', { class: 'pm-ws-list' }, ...cards) : h('div', { class: 'pm-empty', text: '暂无跨机文件自动传输记录。' })
  );
}

export function renderEventsTab(mainBody, proj, { openAddTriggerDialog, openWatchdogConfigDialog, say = () => {} }) {
  const trigs = proj.triggers || [];
  const evts = [...(proj.events || [])].reverse().slice(0, 30);
  const isCompleted = proj.status === 'completed';
  const held = !isCompleted && proj.paused === true;
  const wdPaused = !isCompleted && !held && !!proj.watchdogPaused;
  const rp = proj.retroProfile || null;

  const bar = h('div', { class: 'pm-act-bar' },
    h('span', {
      class: `pm-rev-badge ${isCompleted ? 'done' : (held || wdPaused ? 'paused' : 'run')}`,
      text: isCompleted ? '项目：已结项' : (held ? '项目：已暂停' : (wdPaused ? '看门狗：静默等待' : '看门狗：巡检中')),
    }),
    isCompleted
      ? h('button', {
        class: 'btn go',
        type: 'button',
        text: '↺ 重新打开项目',
        onclick: async () => {
          const r = await mesh.setProjectStatus(proj.id, 'active');
          say((r && r.msg) || '已重新打开项目');
        },
      })
      : h('button', {
        class: 'btn' + (held ? ' go' : ''),
        type: 'button',
        title: held ? '恢复项目，收件箱中暂存的消息自动投出' : PAUSE_HELP,
        text: held ? '▶ 恢复项目' : '⏸ 暂停项目',
        onclick: () => toggleProjectPause(proj, say),
      }),
    wdPaused ? h('button', {
      class: 'btn',
      type: 'button',
      title: '看门狗暂停期间所有外部事件与定时唤醒均已记录暂存，点击恢复巡检并立即合并投递暂存事件',
      text: '▶ 结束静默等待',
      onclick: async () => {
        const r = await mesh.setWatchdogPaused(proj.id, false);
        say((r && r.msg) || '已恢复看门狗');
      },
    }) : null,
    h('button', { class: 'btn go', type: 'button', text: '＋ 添加目录文件触发器…', onclick: () => openAddTriggerDialog(proj) }),
    h('button', { class: 'btn', type: 'button', text: '看门狗参数配置 (W1~W8)…', onclick: openWatchdogConfigDialog }),
    h('span', { class: 'pm-hint', text: '说明：看门狗自动巡检各节点状态（W1~W6 基础巡检 + W7 点名未回帖 + W8 全组停滞）；看门狗暂停或项目暂停期间，所有外部事件（后台计算回调、目录触发、定时唤醒）均完整记录暂存、不会自动解除暂停，待恢复时一次性合并投递。' })
  );

  const completedBanner = isCompleted ? h('div', { class: 'pm-wd-done-banner' },
    h('div', { class: 'pm-wd-done-head' },
      h('b', { text: '✓ 本项目已结项归档' }),
      proj.completedAt ? h('span', { text: `（${ago(proj.completedAt)}结项，看门狗已彻底停止）` }) : null
    ),
    proj.completedSummary ? h('div', { class: 'pm-wd-done-sum', text: `结项摘要：${proj.completedSummary}` }) : null,
    rp ? h('div', { class: 'pm-retro-chips' },
      h('span', { class: 'pm-badge done', text: `模式：${rp.topologyPattern || '—'}` }),
      h('span', { class: 'pm-badge', text: `节点：${rp.nodeCount || 0}` }),
      h('span', { class: 'pm-badge', text: `任务：${rp.doneTaskCount || 0}/${rp.taskCount || 0}` }),
      h('span', { class: 'pm-badge', text: `打回返工：${rp.rejectCount || 0} 轮` }),
      h('span', { class: 'pm-badge', text: `外部触发：${rp.triggerEventCount || 0} 次` }),
      rp.durationMin ? h('span', { class: 'pm-badge', text: `历时：${rp.durationMin} 分钟` }) : null
    ) : null
  ) : null;

  const heldCount = (held || wdPaused)
    ? (proj.nodes || []).reduce((s, n) => s + ((n.inbox || []).filter((m) => m && m.held).length), 0) + ((proj.heldEvents || []).length)
    : 0;
  const pausedBanner = held ? h('div', { class: 'pm-wd-paused-banner' },
    h('b', { text: '⏸ 本项目已暂停' }),
    h('span', { text: `${proj.pausedAt ? `（${ago(proj.pausedAt)}暂停）` : ''}${proj.pauseReason ? ` 原因：${proj.pauseReason}。` : ' '}${heldCount ? `收件箱已暂存 ${heldCount} 条消息/事件。` : ''}${PAUSE_HELP}` })
  ) : wdPaused ? h('div', { class: 'pm-wd-paused-banner' },
    h('b', { text: '⏸ 看门狗静默等待中' }),
    h('span', {
      text: `${proj.watchdogPausedAt ? `（${ago(proj.watchdogPausedAt)}暂停）` : ''}${proj.watchdogPauseReason ? ` 原因：${proj.watchdogPauseReason}。` : ' '}${heldCount ? `期间已记录暂存 ${heldCount} 条外部事件。` : ''}暂停期间看门狗停止巡检催促且不会因后台作业结束自动恢复；所有到达的外部事件均完整记录暂存，结束静默等待后一次性合并投递。`,
    })
  ) : null;

  const trigCards = trigs.map((t) => {
    const targetNode = (proj.nodes || []).find((n) => n.id === t.targetNodeId);
    const isEnabled = t.enabled !== false;
    return h('div', { class: 'pm-ws-card' },
      h('div', { class: 'pm-ws-head' },
        h('span', { class: `pm-rev-badge ${isEnabled ? 'run' : 'wait'}`, text: isEnabled ? '监听中' : '已暂停' }),
        h('b', { text: `${t.label || '目录触发器'} (${t.machine} : ${t.path})` }),
        h('code', { text: `匹配: ${t.glob || '*'}` }),
        h('span', { text: `→ 唤醒: ${targetNode ? (targetNode.alias || targetNode.id) : 'Master 主控节点'}` }),
        t.lastTriggeredAt ? h('span', { class: 'pm-ws-free', text: `最近触发: ${ago(t.lastTriggeredAt)}` }) : null,
        h('div', { class: 'pm-ws-actions' },
          h('button', { class: 'btn', type: 'button', text: isEnabled ? '暂停' : '启用', onclick: async () => {
            await mesh.trigger({ projectId: proj.id, id: t.id, enabled: !isEnabled });
          } }),
          h('button', { class: 'btn no', type: 'button', text: '删除', onclick: async () => {
            await mesh.trigger({ op: 'remove', projectId: proj.id, triggerId: t.id });
          } })
        )
      )
    );
  });

  const evtRows = evts.map((ev) => {
    const srcName = ev.source === 'watchdog' ? '🛡️ 看门狗' : ev.source === 'run' ? '⚙️ 计算结束' : '📁 目录触发';
    return h('div', { class: 'pm-unbound-row' },
      h('span', { class: 'xtag', text: srcName }),
      h('b', { text: ev.kind || ev.source }),
      ev.machine ? h('code', { text: ev.machine }) : null,
      h('span', { class: 'pm-unbound-note', text: ev.summary || '' }),
      h('span', { style: 'margin-left:auto;color:#555;font-size:11px', text: ago(ev.ts) })
    );
  });

  mainBody.replaceChildren(...[
    bar,
    completedBanner,
    pausedBanner,
    h('div', { class: 'pm-sec-title', text: `目录文件触发器（${trigs.length}）：` }),
    trigCards.length ? h('div', { class: 'pm-ws-list' }, ...trigCards) : h('div', { class: 'pm-empty', text: '尚未配置目录触发器。点击上方「＋ 添加目录文件触发器」监听仿真输出目录。' }),
    h('div', { class: 'pm-sec-title', style: 'margin-top:10px', text: `最近看门狗与触发器事件流水（${evts.length}）：` }),
    evtRows.length ? h('div', { class: 'pm-unbound-sec' }, ...evtRows) : h('div', { class: 'pm-empty', text: '暂无看门狗告警或外部触发事件记录。' }),
  ].filter(Boolean));
}

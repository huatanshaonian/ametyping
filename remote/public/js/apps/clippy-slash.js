// Instant zero-LLM slash commands (/gpu, /quota, /todo, /open, /help),
// confirm-gated action preview cards (add_todo, save_memory, launch_session, submit_compute),
// and the quiet non-intrusive .clippy-mini-pill monitor for Classic Clippy.
import { h, formatResetAt } from '../util.js';
import * as net from '../net.js';
import * as todos from '../todos.js';
import * as mesh from '../mesh.js';
import * as router from '../router.js';
import { open as openExplorer } from './explorer.js';

export const SLASH_COMMANDS = [
  { cmd: '/gpu', short: '/gpu 算力', argHint: '', desc: '实时查看各算力机 GPU 显存、忙闲与运行/排队作业', aliases: ['/gpus', '/compute'] },
  { cmd: '/quota', short: '/quota 额度', argHint: '', desc: '查看今日调用花费与各 AI 账号剩余额度/重置倒计时', aliases: ['/magpie', '/ai'] },
  { cmd: '/todo', short: '/todo 待办', argHint: '[新计划]', desc: '查看、勾选重要计划，或附文字快速新增一条计划', aliases: ['/todos', '/plan'] },
  { cmd: '/open', short: '/open 打开', argHint: '<名称>', desc: '模糊匹配并直达任意桌面窗口、协同项目或目录', takesArg: true, aliases: ['/go'] },
  { cmd: '/scope', short: '/scope 范围', argHint: '<范围>', desc: '切换检索范围（omni / project / all / lit / reports）', takesArg: true, aliases: [] },
  { cmd: '/new', short: '/new 新聊天', argHint: '', desc: '开始新聊天（当前会话已自动保存，可在 /history 找回）', aliases: ['/clear', '/reset'] },
  { cmd: '/history', short: '/history 历史', argHint: '', desc: '查看、恢复或删除已保存的历史会话', aliases: ['/hist', '/chats'] },
  { cmd: '/help', short: '/help 指令', argHint: '', desc: '查看全部秒回斜杠指令与全域助手能力说明', aliases: ['/?'] },
];

export const SCOPE_TARGETS = [
  { value: 'omni', title: '全域自动', desc: '联合检索项目、文献、日报邮件与长期记忆' },
  { value: 'project', title: '当前项目', desc: '聚焦当前选中项目的目录总结与对话证据' },
  { value: 'all', title: '跨全部项目', desc: '跨所有已登记项目扫描代码分支与实验指标' },
  { value: 'lit', title: '文献库', desc: '检索 Zotero 文献卡片、深读批注与 PDF 页码' },
  { value: 'reports', title: '日报与邮件', desc: '回溯研发日报、周报遗留事项与归档收件箱' },
];

const PROVIDERS = { kiro: 'Kiro', devin: 'Devin', antigravity: 'AGY', deepseek: 'DeepSeek', gcp: 'GCP' };

const DESKTOP_TARGETS = [
  { id: 'win:dashboard', kind: '窗口', label: '糖糖看板', sub: '实时会话监控、审批与回复', hash: '#dashboard', kw: 'dashboard 糖糖 看板 会话 终端 claude codex opencode agy' },
  { id: 'win:projects', kind: '窗口', label: '项目管理', labelAlt: '跨机协同与拓扑中心', sub: '协同拓扑、契约与跨机目录结构树', hash: '#projects', kw: 'projects proj 项目 项目管理 协同 worktree mesh' },
  { id: 'win:compute', kind: '窗口', label: '设备与算力', sub: 'Mini-Slurm 算力队列、GPU 监控、Colab 与超算', hash: '#infra?tab=compute', kw: 'compute gpu 算力 设备与算力 显卡 队列 slurm colab sugon 超算' },
  { id: 'win:topo', kind: '窗口', label: '网络拓扑', sub: '全网机器连通性与延迟拓扑监控', hash: '#infra?tab=topo', kw: 'infra topo 网络 网络拓扑 设备 在线 ssh tailscale' },
  { id: 'win:fleet', kind: '窗口', label: '设备更新', sub: 'Agent 与编程工具 Harness 批量升级同步', hash: '#infra?tab=fleet', kw: 'fleet 设备更新 升级 更新 harness skill hook' },
  { id: 'win:quota', kind: '窗口', label: 'AI与额度', sub: 'Magpie 实时额度、套餐窗口与费用统计', hash: '#ai?tab=quota', kw: 'ai quota magpie 额度 用量 kiro devin agy deepseek' },
  { id: 'win:models', kind: '窗口', label: '模型路由', sub: '全局模型池顺位、熔断复位与助手模型配置', hash: '#ai?tab=models', kw: 'models 模型 模型路由 路由 模型池 clippy' },
  { id: 'win:skills', kind: '窗口', label: 'Skill管理', sub: '统一 Skill、角色定义、MCP 与客户端下发', hash: '#ai?tab=skills', kw: 'skills skill 技能 角色 mcp 客户端' },
  { id: 'win:lit', kind: '窗口', label: '文献库', sub: 'Zotero 文献推送、速读/深读卡片与 PDF 阅读', hash: '#lit', kw: 'lit literature 文献 文献库 论文 zotero pdf 深读' },
  { id: 'win:knowledge', kind: '窗口', label: '知识与记忆', sub: '全局/机器/项目三层长期记忆与原生会话存档', hash: '#knowledge', kw: 'knowledge 知识 记忆 记忆与存档 知识库 memory vault 存档' },
  { id: 'win:reports', kind: '窗口', label: '工作报告/日报', sub: '每日研发自动总结、周报与历史脉络', hash: '#reports', kw: 'reports report 工作报告 工作日报 日报 周报 总结' },
  { id: 'win:calendar', kind: '窗口', label: '日程与日记', sub: '日历视图、到期计划与 Google 日程同步', hash: '#calendar', kw: 'calendar 日历 日程 日记 google' },
  { id: 'win:mail', kind: '窗口', label: '邮件', sub: '群晖收件箱、AI 分拣摘要与附件预览', hash: '#mail', kw: 'mail email 邮件 收件箱 邮箱 通知' },
  { id: 'win:todo', kind: '窗口', label: '重要计划/待办', sub: '重要计划分类、子步骤清单与截止提醒', hash: '#todo', kw: 'todo plan 重要计划 待办 计划 任务 清单' },
  { id: 'win:control', kind: '窗口', label: '控制面板', sub: '主题外观、声音、通知、账户与系统设置', hash: '#control', kw: 'control 控制面板 设置 外观 主题 配色 声音 通知' },
];

export function todayYmd() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function fmtDur(ms) {
  if (!ms || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function gpuPct(g) {
  if (!g) return 0;
  if (g.memTotalMiB > 0) return Math.min(100, Math.max(0, Math.round((Number(g.memUsedMiB || 0) / Number(g.memTotalMiB)) * 100)));
  return Math.min(100, Math.max(0, Math.round(Number(g.utilPct || 0))));
}

function shortGpuName(raw) {
  const s = String(raw || '').replace(/NVIDIA\s+GeForce\s+/i, '').replace(/NVIDIA\s+/i, '').trim();
  return s || 'GPU';
}

export function matchSlashSuggestions(raw, ctx = {}) {
  const s = String(raw || '').replace(/^\s+/, '');
  if (!s.startsWith('/')) return [];
  const spaceIdx = s.indexOf(' ');

  // Stage 2: command + space -> parameter candidates for /open and /scope
  if (spaceIdx >= 0) {
    const head = s.slice(0, spaceIdx).toLowerCase();
    const arg = s.slice(spaceIdx + 1).trim();
    const argLower = arg.toLowerCase();

    if (head === '/open' || head === '/go') {
      const targets = collectOpenTargets(ctx);
      const ranked = argLower
        ? targets
            .map((t) => ({ t, score: scoreMatch(t, argLower) }))
            .filter((x) => x.score > 0)
            .sort((a, b) => b.score - a.score)
            .map((x) => x.t)
        : targets;
      return ranked.slice(0, 8).map((t) => ({
        kind: 'open-target',
        cmd: `/open ${t.labelAlt || t.label}`,
        label: t.label,
        argHint: '',
        desc: t.sub || '',
        tag: t.kind || '窗口',
        fillText: `/open ${t.labelAlt || t.label}`,
        target: t,
      }));
    }

    if (head === '/scope') {
      const matchedScopes = SCOPE_TARGETS.filter((sc) => (
        !argLower ||
        sc.value.startsWith(argLower) ||
        sc.title.toLowerCase().includes(argLower) ||
        sc.desc.toLowerCase().includes(argLower)
      ));
      return matchedScopes.map((sc) => ({
        kind: 'scope-target',
        cmd: `/scope ${sc.value}`,
        label: `${sc.value} · ${sc.title}`,
        argHint: '',
        desc: sc.desc,
        tag: '范围',
        fillText: `/scope ${sc.value}`,
        scopeValue: sc.value,
      }));
    }

    return [];
  }

  // Stage 1: command name completion (/ or /g or /op ...)
  const token = s.toLowerCase();
  if (token === '/') {
    return SLASH_COMMANDS.map((c) => ({
      kind: 'cmd',
      cmd: c.cmd,
      label: c.cmd,
      argHint: c.argHint || '',
      desc: c.desc,
      tag: c.takesArg ? '带参数' : '秒回',
      takesArg: Boolean(c.takesArg),
      fillText: c.cmd + (c.takesArg ? ' ' : ''),
    }));
  }

  const qBody = token.slice(1);
  const starts = SLASH_COMMANDS.filter((c) => (
    c.cmd.startsWith(token) || (c.aliases || []).some((a) => a.startsWith(token))
  ));
  const inside = SLASH_COMMANDS.filter((c) => (
    !starts.includes(c) && (
      c.cmd.slice(1).includes(qBody) ||
      c.short.toLowerCase().includes(qBody) ||
      c.desc.toLowerCase().includes(qBody)
    )
  ));
  return [...starts, ...inside].map((c) => ({
    kind: 'cmd',
    cmd: c.cmd,
    label: c.cmd,
    argHint: c.argHint || '',
    desc: c.desc,
    tag: c.takesArg ? '带参数' : '秒回',
    takesArg: Boolean(c.takesArg),
    fillText: c.cmd + (c.takesArg ? ' ' : ''),
  }));
}

// Confirm-gated preview cards for res.actions — NEVER auto-executes any write operation!
export function renderActionCards(actions, { getCtx = () => ({}) } = {}) {
  const list = Array.isArray(actions) ? actions.filter((a) => a && typeof a === 'object') : [];
  if (!list.length) return null;

  const cards = list.map((act) => buildSingleActionCard(act, getCtx));
  return h('div', { class: 'clippy-sec' },
    h('b', { text: '快捷代办预览（请核对后点击确认执行）：' }),
    ...cards
  );
}

function buildSingleActionCard(act, getCtx) {
  const kind = String(act.kind || act.type || 'add_todo').trim().toLowerCase();
  let badgeText = '[待办计划]';
  let confirmLabel = '✓ 确认加入重要计划';
  let jumpLabel = '查看待办 →';
  let jumpFn = () => router.navigate('#todo');
  const detailNodes = [];

  if (kind === 'save_memory') {
    const sc = act.scope || 'global';
    const tierLabel = act.tier === 'wiki' ? 'L2 百科' : act.tier === 'brief' ? 'L1 简报' : 'L0 铁律';
    badgeText = sc === 'machine' ? `[机器记忆 · ${tierLabel}]` : sc === 'project' ? `[项目记忆 · ${tierLabel}]` : `[全局记忆 · ${tierLabel}]`;
    confirmLabel = '✓ 确认存入长期记忆';
    jumpLabel = '打开知识库 →';
    jumpFn = () => router.navigate('#knowledge');
    detailNodes.push(
      h('div', { class: 'clippy-act-title', text: act.title || 'Clippy 记忆摘录' }),
      act.owner ? h('div', { class: 'clippy-act-meta', text: `归属对象：${act.owner}` }) : null,
      (act.text || act.summary) ? h('div', { class: 'clippy-act-preview', text: act.text || act.summary }) : null
    );
  } else if (kind === 'set_pool_priority') {
    const op = act.op || 'promote';
    const poolsTxt = act.pools ? act.pools : '全部能力池';
    badgeText = op === 'upsert-reset-card' || op === 'redeem-reset-card' ? '[重置卡路由]' : '[模型池路由]';
    confirmLabel = op === 'upsert-reset-card'
      ? '✓ 确认登记重置卡并开启临期提权'
      : op === 'redeem-reset-card'
        ? '✓ 确认已兑卡并清除冷却'
        : op === 'set-boost'
          ? '✓ 确认开启限时提权'
          : op === 'clear-boost'
            ? '✓ 确认取消限时提权'
            : '✓ 确认调整模型池首位';
    jumpLabel = '打开模型路由 →';
    jumpFn = () => router.navigate('#ai?tab=pools');
    const meta = [
      `目标：${act.tool || 'codex'}`,
      `范围：${poolsTxt}`,
      act.until ? `到期：${act.until}` : '',
      op === 'upsert-reset-card' ? `张数：${Math.max(1, Number(act.count) || 1)} 张（提前 ${Number(act.leadDays) || 3} 天强制优先）` : '',
    ].filter(Boolean);
    detailNodes.push(
      h('div', { class: 'clippy-act-title', text: act.title || `调整 ${act.tool || 'codex'} 优先级` }),
      h('div', { class: 'clippy-act-meta', text: meta.join(' · ') }),
      act.summary ? h('div', { class: 'clippy-act-preview', text: act.summary }) : null
    );
  } else if (kind === 'memory_manage') {
    const op = act.op || 'tier';
    const tierLabel = act.tier === 'wiki' ? 'L2 百科' : act.tier === 'brief' ? 'L1 简报' : 'L0 铁律';
    badgeText = op === 'flag' ? '[记忆证伪]' : op === 'unflag' ? '[记忆解除标记]' : '[记忆层级]';
    confirmLabel = op === 'flag' ? '✓ 确认标黄疑似过时' : op === 'unflag' ? '✓ 确认解除疑似标记' : `✓ 确认切换为 ${tierLabel}`;
    jumpLabel = '打开知识库 →';
    jumpFn = () => router.navigate('#knowledge');
    detailNodes.push(
      h('div', { class: 'clippy-act-title', text: act.title || `更新记忆 ${act.targetId}` }),
      h('div', { class: 'clippy-act-meta' }, '条目 ID：', h('code', { text: act.targetId || '—' })),
      (act.text || act.summary) ? h('div', { class: 'clippy-act-preview', text: act.text || act.summary }) : null
    );
  } else if (kind === 'sync_fleet') {
    const op = act.op || 'sync-hooks';
    badgeText = '[设备同步]';
    confirmLabel = op === 'update' ? `✓ 确认更新 ${act.machine}` : op === 'sync-skills' ? '✓ 确认下发 Skill' : '✓ 确认同步 Hook & MCP';
    jumpLabel = '打开设备更新 →';
    jumpFn = () => router.navigate('#infra?tab=fleet');
    detailNodes.push(
      h('div', { class: 'clippy-act-title', text: act.title || '同步在线设备配置' }),
      h('div', { class: 'clippy-act-meta', text: `目标电脑：${act.machine || '所有在线电脑 (*)'} · 动作：${op}` }),
      act.summary ? h('div', { class: 'clippy-act-preview', text: act.summary }) : null
    );
  } else if (kind === 'manage_compute') {
    const op = act.op || 'prioritize';
    badgeText = '[算力调度]';
    confirmLabel = op === 'cancel' ? '✓ 确认取消算力作业' : '✓ 确认置顶插队';
    jumpLabel = '打开算力监控 →';
    jumpFn = () => router.navigate('#infra?tab=compute');
    detailNodes.push(
      h('div', { class: 'clippy-act-title', text: act.title || `${op === 'cancel' ? '取消' : '置顶'}作业 ${act.targetId}` }),
      h('div', { class: 'clippy-act-meta' }, '作业 ID：', h('code', { text: act.targetId || '—' })),
      act.summary ? h('div', { class: 'clippy-act-preview', text: act.summary }) : null
    );
  } else if (kind === 'clear_mesh_alerts') {
    const op = act.op || 'dismiss';
    badgeText = '[协同治理]';
    confirmLabel = op === 'archive' ? '✓ 确认归档退役节点' : '✓ 确认清除看门狗告警';
    jumpLabel = '打开项目管理 →';
    jumpFn = () => router.navigate('#projects');
    detailNodes.push(
      h('div', { class: 'clippy-act-title', text: act.title || '清理协同节点状态' }),
      h('div', { class: 'clippy-act-meta', text: `项目：${act.project || '—'} · 节点：${act.targetId || '—'}` }),
      act.summary ? h('div', { class: 'clippy-act-preview', text: act.summary }) : null
    );
  } else if (kind === 'download_papers') {
    const doiList = String(act.dois || act.text || '').split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
    badgeText = '[文献下载]';
    confirmLabel = `✓ 确认提交 ${doiList.length || 1} 篇 DOI 下载`;
    jumpLabel = '打开文献库 →';
    jumpFn = () => router.navigate('#literature');
    detailNodes.push(
      h('div', { class: 'clippy-act-title', text: act.title || '下载论文至 Zotero 队列' }),
      h('div', { class: 'clippy-act-meta' }, 'DOI：', h('code', { text: doiList.join(', ') || '—' })),
      act.summary ? h('div', { class: 'clippy-act-preview', text: act.summary }) : null
    );
  } else if (kind === 'launch_session') {
    badgeText = '[远程会话]';
    confirmLabel = '✓ 确认启动远程会话';
    jumpLabel = '打开糖糖看板 →';
    jumpFn = () => router.navigate('#dashboard');
    detailNodes.push(
      h('div', { class: 'clippy-act-title', text: `${act.machine || '未指定机器'} · ${act.tool || 'claude'}` }),
      h('div', { class: 'clippy-act-meta' }, '目录：', h('code', { text: act.cwd || '—' })),
      (act.text || act.prompt) ? h('div', { class: 'clippy-act-preview', text: `首轮指令：${act.text || act.prompt}` }) : null
    );
  } else if (kind === 'submit_compute') {
    const resTxt = act.resource === 'cpu' ? 'CPU' : `GPU x${Math.max(1, Number(act.gpus) || 1)}`;
    badgeText = '[算力队列]';
    confirmLabel = '✓ 确认提交算力队列';
    jumpLabel = '打开算力监控 →';
    jumpFn = () => router.navigate('#infra?tab=compute');
    detailNodes.push(
      h('div', { class: 'clippy-act-title', text: `${act.title || 'Clippy 算力作业'}（${act.machine || '未指定机器'} · ${resTxt}）` }),
      act.cwd ? h('div', { class: 'clippy-act-meta' }, '工作目录：', h('code', { text: act.cwd })) : null,
      act.command ? h('code', { class: 'clippy-act-cmd', text: act.command }) : null
    );
  } else {
    // add_todo
    badgeText = '[待办计划]';
    confirmLabel = '✓ 确认加入重要计划';
    jumpLabel = '查看待办 →';
    jumpFn = () => router.navigate('#todo');
    const metaParts = [
      act.project ? `所属项目：${act.project}` : '',
      act.due ? `截止日期：${act.due}` : '',
    ].filter(Boolean);
    detailNodes.push(
      h('div', { class: 'clippy-act-title', text: act.text || act.title || '未命名计划' }),
      metaParts.length ? h('div', { class: 'clippy-act-meta', text: metaParts.join(' · ') }) : null
    );
  }

  const errEl = h('div', { class: 'clippy-err', hidden: true });
  const btnsRow = h('div', { class: 'clippy-loc-btns' });
  let running = false;
  let executed = false;

  const confirmBtn = h('button', {
    class: 'btn go clippy-act-confirm',
    type: 'button',
    text: confirmLabel,
    onclick: async () => {
      if (running || executed) return;
      running = true;
      confirmBtn.disabled = true;
      confirmBtn.textContent = '执行中…';
      errEl.hidden = true;
      try {
        let r;
        const curCtx = getCtx() || {};
        if (kind === 'save_memory') {
          let memScope = ['global', 'machine', 'project'].includes(act.scope) ? act.scope : 'global';
          let memOwner = '';
          if (memScope === 'machine') {
            memOwner = String(act.owner || act.machine || '').trim().slice(0, 80);
            if (!memOwner) memScope = 'global';
          } else if (memScope === 'project') {
            const rawOwner = String(act.owner || act.project || curCtx.project || '').trim();
            const meshProjs = mesh.list() || [];
            const mp = meshProjs.find((p) => p && (p.id === rawOwner || String(p.name || '').toLowerCase() === rawOwner.toLowerCase()));
            if (mp && mp.id) {
              memOwner = mp.id;
              await net.post('/api/knowledge/project', { id: mp.id, name: mp.name, mesh: mp.id, paths: [] }).catch(() => {});
            } else if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(rawOwner) && rawOwner !== 'global') {
              memOwner = rawOwner;
            } else {
              memScope = 'global';
            }
          }
          const payload = {
            scope: memScope,
            owner: memOwner,
            tier: ['rule', 'brief', 'wiki'].includes(act.tier) ? act.tier : 'rule',
            name: (act.title || 'Clippy 记忆摘录').slice(0, 180),
            body: act.text || act.summary || '',
            enabled: 1,
            source: 'clippy',
          };
          r = await net.post('/api/knowledge/save', payload);
        } else if (kind === 'set_pool_priority') {
          const op = act.op || 'promote';
          const poolArr = String(act.pools || '').split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
          if (op === 'upsert-reset-card') {
            r = await net.post('/api/mesh/pools', {
              op: 'upsert-reset-card',
              harness: act.tool || 'codex',
              count: Math.max(1, Number(act.count) || 1),
              expiresAt: act.until,
              leadDays: Number(act.leadDays) || 3,
              pools: poolArr,
              note: act.summary || act.title || '',
            });
          } else if (op === 'redeem-reset-card') {
            r = await net.post('/api/mesh/pools', {
              op: 'redeem-reset-card',
              id: act.targetId || '',
              harness: act.tool || 'codex',
            });
          } else if (op === 'set-boost') {
            r = await net.post('/api/mesh/pools', {
              op: 'set-boost',
              harness: act.tool || 'codex',
              pools: poolArr,
              until: act.until,
              reason: act.summary || act.title || '',
            });
          } else if (op === 'clear-boost') {
            r = await net.post('/api/mesh/pools', {
              op: 'clear-boost',
              id: act.targetId || '',
              harness: act.tool || '',
            });
          } else {
            r = await net.post('/api/mesh/pools', {
              op: 'promote',
              harness: act.tool || 'codex',
              pools: poolArr.length ? poolArr : ['fast-coder', 'flagship', 'heavy-reasoner'],
            });
          }
        } else if (kind === 'memory_manage') {
          const op = act.op || 'tier';
          if (op === 'flag') {
            r = await net.post('/api/knowledge/flag', { id: act.targetId, reason: act.text || act.summary || 'Clippy 标记疑似过时' });
          } else if (op === 'unflag') {
            r = await net.post('/api/knowledge/unflag', { id: act.targetId });
          } else {
            r = await net.post('/api/knowledge/tier', { id: act.targetId, tier: ['rule', 'brief', 'wiki'].includes(act.tier) ? act.tier : 'wiki' });
          }
        } else if (kind === 'sync_fleet') {
          const op = act.op || 'sync-hooks';
          const targetMachine = act.machine || '*';
          if (op === 'update') {
            r = await net.post('/api/fleet/update', { machine: targetMachine, force: false });
          } else if (op === 'sync-skills') {
            r = await net.post('/api/fleet/sync-skills', { machine: targetMachine });
          } else {
            r = await net.post('/api/fleet/sync-hooks', { machine: targetMachine });
          }
        } else if (kind === 'manage_compute') {
          const op = act.op || 'prioritize';
          r = await net.post('/api/mesh/queue', {
            op: op === 'cancel' ? 'cancel' : 'prioritize',
            jobId: act.targetId,
            ...(op !== 'cancel' ? { priority: 'urgent' } : {}),
          });
        } else if (kind === 'clear_mesh_alerts') {
          const op = act.op || 'dismiss';
          if (op === 'archive') {
            r = await net.post('/api/mesh/review', { projectId: act.project, nodeId: act.targetId, action: 'archive', closeTerminal: false });
          } else {
            r = await net.post('/api/mesh/watchdog-dismiss', { projectId: act.project, nodeId: act.targetId });
          }
        } else if (kind === 'download_papers') {
          const doiList = String(act.dois || act.text || '').split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
          r = await net.post('/api/lit/downloads', { dois: doiList, text: doiList.join('\n') });
        } else if (kind === 'launch_session') {
          r = await net.act({
            t: 'launch',
            machine: act.machine,
            cwd: act.cwd,
            tool: act.tool || 'claude',
            text: act.text || '',
            prompt: act.text || act.prompt || '',
          });
        } else if (kind === 'submit_compute') {
          const rawProj = String(act.project || curCtx.project || '').trim();
          const meshProjs = mesh.list() || [];
          const mp = meshProjs.find((p) => p && (p.id === rawProj || String(p.name || '').toLowerCase() === rawProj.toLowerCase()));
          const payload = {
            op: 'submit',
            providerType: 'local-agent',
            provider: 'local-agent',
            machine: act.machine,
            cwd: act.cwd || '',
            label: act.title || 'Clippy 算力作业',
            command: act.command,
            resource: act.resource === 'cpu' ? 'cpu' : 'gpu',
            gpus: act.resource === 'cpu' ? 0 : Math.max(1, Number(act.gpus) || 1),
            projectId: mp ? mp.id : (/^proj_/.test(rawProj) ? rawProj : ''),
          };
          r = await net.post('/api/mesh/queue', payload);
        } else {
          r = await todos.add(act.text || act.title || '', {
            project: act.project || '',
            due: act.due || '',
          });
        }

        if (r && r.ok !== false) {
          executed = true;
          running = false;
          confirmBtn.disabled = true;
          confirmBtn.classList.remove('go');
          confirmBtn.textContent = '✓ 已执行';
          btnsRow.append(h('button', {
            class: 'btn',
            type: 'button',
            text: jumpLabel,
            onclick: jumpFn,
          }));
        } else {
          running = false;
          confirmBtn.disabled = false;
          confirmBtn.textContent = confirmLabel;
          errEl.textContent = (r && r.msg) || '执行失败，请重试';
          errEl.hidden = false;
        }
      } catch (e) {
        running = false;
        confirmBtn.disabled = false;
        confirmBtn.textContent = confirmLabel;
        errEl.textContent = (e && e.message) || '请求异常，请重试';
        errEl.hidden = false;
      }
    },
  });

  btnsRow.append(confirmBtn);

  return h('div', { class: 'clippy-action-card', dataset: { kind } },
    h('div', { class: 'clippy-act-head' },
      h('span', { class: 'clippy-badge', text: badgeText }),
      h('span', { class: 'clippy-muted-note', text: '需手动确认' })
    ),
    ...detailNodes.filter(Boolean),
    errEl,
    btnsRow
  );
}

function scoreMatch(target, qLower) {
  if (!qLower) return 1;
  const label = String(target.label || '').toLowerCase();
  const alt = String(target.labelAlt || '').toLowerCase();
  const sub = String(target.sub || '').toLowerCase();
  const kw = String(target.kw || '').toLowerCase();
  const tokens = kw.split(/\s+/).filter(Boolean);

  if (label === qLower || alt === qLower) return 100;
  if (tokens.includes(qLower)) return 92;
  if (label.startsWith(qLower) || alt.startsWith(qLower)) return 86;
  if (label.includes(qLower) || alt.includes(qLower)) return 76;
  if (tokens.some((t) => t.startsWith(qLower) || qLower.includes(t))) return 68;
  if (kw.includes(qLower) || sub.includes(qLower)) return 54;

  // Subsequence fuzzy match on label + kw
  const hay = `${label} ${kw}`;
  let qi = 0;
  for (let i = 0; i < hay.length && qi < qLower.length; i++) {
    if (hay[i] === qLower[qi]) qi++;
  }
  return qi === qLower.length ? 24 : 0;
}

function collectOpenTargets(ctx) {
  const out = DESKTOP_TARGETS.map((t) => ({
    ...t,
    open: () => router.navigate(t.hash),
  }));

  const seenProj = new Set();
  const allProjs = [
    ...(Array.isArray(ctx && ctx.projects) ? ctx.projects : []),
    ...mesh.list(),
  ];
  for (const p of allProjs) {
    if (!p || !p.id || seenProj.has(p.id)) continue;
    seenProj.add(p.id);
    out.push({
      id: `proj:${p.id}`,
      kind: '项目',
      label: `项目：${p.name || p.id}`,
      labelAlt: String(p.name || p.id),
      sub: `ID: ${p.id}`,
      kw: `${p.id} ${p.name || ''} 项目 协同`,
      open: () => router.navigate('#proj=' + encodeURIComponent(p.id)),
    });
  }

  const seenDir = new Set();
  for (const p of allProjs) {
    const dirs = [
      ...(Array.isArray(p && p.directories) ? p.directories : []),
      ...(Array.isArray(p && p.workspaces) ? p.workspaces : []),
    ];
    for (const d of dirs) {
      const mach = d && d.machine;
      const dirPath = d && (d.path || d.cwd);
      if (!mach || !dirPath) continue;
      const key = `${mach}|${dirPath}`;
      if (seenDir.has(key)) continue;
      seenDir.add(key);
      const base = String(dirPath).replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() || dirPath;
      out.push({
        id: `dir:${key}`,
        kind: '目录',
        label: `${mach}:${base}`,
        labelAlt: base,
        sub: dirPath,
        kw: `${mach} ${dirPath} ${base} ${(p && p.name) || ''} 目录 文件夹`,
        open: () => openExplorer(mach, dirPath),
      });
    }
  }
  return out;
}

export function createSlashRunner({ bodyArea, getCtx, onBack, onAsk, onChangeScope, onClearHistory, onOpenHistory, onQueueSnapshot }) {
  function headerBar(cmdText, rerunFn) {
    return h('div', { class: 'clippy-q-echo' },
      h('span', { text: `命令：${cmdText}` }),
      h('div', { class: 'clippy-q-actions' },
        rerunFn ? h('button', {
          class: 'clippy-back-btn',
          type: 'button',
          text: '↻ 刷新',
          onclick: () => rerunFn(),
        }) : null,
        h('button', {
          class: 'clippy-back-btn',
          type: 'button',
          text: '返回',
          onclick: () => onBack(),
        })
      )
    );
  }

  async function renderGpu() {
    bodyArea.replaceChildren(
      headerBar('/gpu', renderGpu),
      h('div', { class: 'clippy-muted-note', text: '正在读取算力队列与 GPU 探针…' })
    );
    const qRes = await net.getJson('/api/mesh/queue');
    if (qRes && typeof onQueueSnapshot === 'function') onQueueSnapshot(qRes);
    if (!qRes || qRes.ok === false) {
      bodyArea.replaceChildren(
        headerBar('/gpu', renderGpu),
        h('div', { class: 'clippy-err', text: (qRes && qRes.msg) || '算力队列暂不可读' }),
        h('button', { class: 'btn go', type: 'button', text: '打开设备与算力面板 →', onclick: () => router.navigate('#infra?tab=compute') })
      );
      return;
    }

    const machines = Array.isArray(qRes.machines) ? qRes.machines : [];
    const jobs = Array.isArray(qRes.jobs) ? qRes.jobs : [];
    const activeJobs = jobs.filter((j) => j.status === 'running' || j.status === 'queued');
    const activeByMach = new Set(activeJobs.map((j) => j.machine).filter(Boolean));

    const gpuMachines = machines.filter((m) => {
      const comp = m.compute || {};
      return comp.hasGpu
        || (Array.isArray(comp.gpus) && comp.gpus.length > 0)
        || (comp.runningCount || 0) > 0
        || (comp.queuedCount || 0) > 0
        || activeByMach.has(m.machine);
    });
    const shownMachines = gpuMachines.length ? gpuMachines : machines.slice(0, 6);

    let totalGpus = 0;
    let freeGpus = 0;
    for (const m of shownMachines) {
      const gpus = (m.compute && Array.isArray(m.compute.gpus)) ? m.compute.gpus : [];
      totalGpus += gpus.length;
      if (m.online !== false) {
        freeGpus += gpus.filter((g) => !g.busy && !g.managedBy).length;
      }
    }

    const runningCount = jobs.filter((j) => j.status === 'running').length;
    const queuedCount = jobs.filter((j) => j.status === 'queued').length;

    const machCards = shownMachines.map((m) => {
      const comp = m.compute || {};
      const gpus = Array.isArray(comp.gpus) ? comp.gpus : [];
      return h('div', { class: 'clippy-slash-card' },
        h('div', { class: 'clippy-slash-hd' },
          h('b', { text: `${m.online === false ? '○' : '●'} ${m.machine}` }),
          h('span', {
            class: 'clippy-badge' + (m.online === false ? ' is-muted' : ''),
            text: m.online === false ? '离线' : `运行 ${comp.runningCount || 0} / 排队 ${comp.queuedCount || 0}`,
          })
        ),
        ...(gpus.length
          ? gpus.map((g) => {
              const pct = gpuPct(g);
              const memTxt = g.memTotalMiB
                ? `${Math.round(g.memUsedMiB || 0)} / ${Math.round(g.memTotalMiB)} MiB (${pct}%)`
                : `${pct}%`;
              const stateTxt = g.managedBy ? `作业中` : g.busy ? '占用' : '空闲';
              const isBusy = Boolean(g.managedBy || g.busy);
              return h('div', { class: 'clippy-gpu-row' },
                h('div', { class: 'clippy-gpu-meta' },
                  h('span', { text: `GPU${g.index} · ${shortGpuName(g.name)}` }),
                  h('span', { class: isBusy ? 'clippy-badge is-alert' : 'clippy-badge', text: `${memTxt} · ${stateTxt}` })
                ),
                h('div', { class: 'clippy-meter' },
                  h('i', { class: isBusy ? 'is-busy' : '', style: `width:${pct}%` })
                )
              );
            })
          : [h('div', { class: 'clippy-muted-note', text: `CPU 槽位${comp.cpuBusy ? ' (忙)' : ' (空闲)'}` })])
      );
    });

    const jobNodes = activeJobs.length
      ? h('div', { class: 'clippy-sec' },
          h('b', { text: `运行/排队作业 (${activeJobs.length})：` }),
          ...activeJobs.slice(0, 8).map((j) => {
            const dur = j.status === 'running' && j.startedAt ? fmtDur(Date.now() - j.startedAt) : '排队等待';
            return h('div', { class: 'clippy-job-row' },
              h('span', { class: 'clippy-badge' + (j.status === 'running' ? ' is-alert' : ''), text: j.status === 'running' ? '运行中' : '排队' }),
              h('b', { text: j.label || j.id }),
              h('span', { class: 'clippy-muted-note', text: `${j.machine || '云端'} · ${dur}` })
            );
          })
        )
      : h('div', { class: 'clippy-muted-note', text: '当前无运行中或排队中的算力作业。' });

    bodyArea.replaceChildren(
      headerBar('/gpu', renderGpu),
      h('div', { class: 'clippy-headline', text: `空闲 GPU ${freeGpus} / ${totalGpus} · 运行 ${runningCount} · 排队 ${queuedCount}` }),
      ...(machCards.length ? machCards : [h('div', { class: 'clippy-muted-note', text: '暂无已上报的算力节点。' })]),
      jobNodes,
      h('button', {
        class: 'btn go',
        type: 'button',
        text: '打开设备与算力面板 →',
        onclick: () => router.navigate('#infra?tab=compute'),
      })
    );
  }

  async function renderQuota() {
    bodyArea.replaceChildren(
      headerBar('/quota', renderQuota),
      h('div', { class: 'clippy-muted-note', text: '正在读取今日 AI 额度与调用统计…' })
    );
    const s = await net.getJson('/api/magpie/status?period=today');
    if (!s || (!s.enabled && !Array.isArray(s.accounts))) {
      bodyArea.replaceChildren(
        headerBar('/quota', renderQuota),
        h('div', { class: 'clippy-err', text: '暂未读取到 Magpie 额度状态' }),
        h('button', { class: 'btn go', type: 'button', text: '打开 AI 与额度中心 →', onclick: () => router.navigate('#ai?tab=quota') })
      );
      return;
    }

    const totals = s.totals || {};
    const callsTxt = typeof totals.calls === 'number' ? totals.calls.toLocaleString('zh-CN') : '0';
    const costTxt = typeof totals.cost === 'number' ? `$${totals.cost.toFixed(4)}` : '未知';
    const accounts = Array.isArray(s.accounts) ? s.accounts : [];

    const accCards = accounts.map((q) => {
      const name = q.plan || PROVIDERS[q.provider] || q.name || q.provider || '账号';
      const wins = Array.isArray(q.windows) ? q.windows : [];
      const resets = wins
        .map((w) => (w.resetsAt ? Date.parse(w.resetsAt) : NaN))
        .filter((t) => Number.isFinite(t) && t > Date.now())
        .sort((a, b) => a - b);
      const nearestReset = resets.length ? formatResetAt(new Date(resets[0]).toISOString()) : '';

      return h('div', { class: 'clippy-slash-card' },
        h('div', { class: 'clippy-slash-hd' },
          h('b', { text: `${name}${q.account ? ` · ${q.account}` : ''}` }),
          nearestReset ? h('span', { class: 'clippy-muted-note', text: `${nearestReset}重置` }) : null
        ),
        ...(wins.length
          ? wins.slice(0, 3).map((w) => {
              const known = typeof w.remaining === 'number';
              const pct = known ? Math.min(100, Math.max(0, Math.round(w.remaining))) : (w.unlimited ? 100 : 0);
              const valTxt = w.unlimited ? '不限额' : known ? `余 ${w.remaining.toFixed(1)}%` : '未知';
              const rst = w.resetsAt ? formatResetAt(w.resetsAt) : '';
              return h('div', { class: 'clippy-gpu-row' },
                h('div', { class: 'clippy-gpu-meta' },
                  h('span', { text: w.name || '窗口' }),
                  h('span', { class: known && pct <= 20 ? 'clippy-badge is-alert' : 'clippy-badge', text: rst ? `${valTxt} · ${rst}` : valTxt })
                ),
                h('div', { class: 'clippy-meter' },
                  h('i', { class: known && pct <= 20 ? 'is-busy' : '', style: `width:${pct}%` })
                )
              );
            })
          : q.balance
            ? [h('div', { class: 'clippy-muted-note', text: `余额：${Number(q.balance.amount || 0).toFixed(2)} ${q.balance.currency || ''}` })]
            : [h('div', { class: 'clippy-muted-note', text: q.status === 'error' ? '上游额度读取失败' : '未提供窗口余量' })])
      );
    });

    bodyArea.replaceChildren(
      headerBar('/quota', renderQuota),
      h('div', { class: 'clippy-headline', text: `今日调用 ${callsTxt} 次 · 估算花费 ${costTxt}` }),
      ...(accCards.length ? accCards : [h('div', { class: 'clippy-muted-note', text: s.enabled ? '暂无账号额度记录。' : '尚未启用 Magpie。' })]),
      h('button', {
        class: 'btn go',
        type: 'button',
        text: '打开 AI 与额度中心 →',
        onclick: () => router.navigate('#ai?tab=quota'),
      })
    );
  }

  async function renderTodo(quickAddArg = '') {
    const inlineText = String(quickAddArg || '').trim();
    if (inlineText) {
      const curCtx = getCtx() || {};
      await todos.add(inlineText, { project: curCtx.projectName || curCtx.project || '' });
    }
    await todos.load();
    const today = todayYmd();
    const openItems = todos.list()
      .filter((t) => t && !t.done)
      .sort((a, b) =>
        ((b.star ? 1 : 0) - (a.star ? 1 : 0))
        || (a.due || '9999-99-99').localeCompare(b.due || '9999-99-99')
        || ((a.created || 0) - (b.created || 0))
      );

    const rows = openItems.map((item) => {
      const cb = h('input', { type: 'checkbox', title: '勾选标为已完成' });
      cb.checked = Boolean(item.done);
      const dueBadge = item.due
        ? h('span', {
            class: 'clippy-badge' + (item.due <= today ? ' is-alert' : ''),
            text: item.due < today ? `逾期 ${item.due.slice(5)}` : item.due === today ? '今日到期' : item.due.slice(5),
          })
        : null;
      const row = h('label', { class: 'clippy-todo-row' },
        cb,
        h('span', { class: 'clippy-todo-txt', text: `${item.star ? '★ ' : ''}${item.text}` }),
        item.project ? h('span', { class: 'clippy-badge is-muted', text: item.project }) : null,
        dueBadge
      );
      cb.addEventListener('change', async () => {
        row.classList.toggle('is-done', cb.checked);
        await todos.update(item.id, { done: cb.checked });
      });
      return row;
    });

    const quickIn = h('input', {
      class: 'field clippy-todo-in',
      type: 'text',
      maxLength: 300,
      placeholder: '快速新增重要计划，按回车保存…',
    });
    const addBtn = h('button', { class: 'btn go', type: 'submit', text: '＋添加' });
    const quickForm = h('form', { class: 'clippy-todo-add', autocomplete: 'off' }, quickIn, addBtn);
    quickForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const val = quickIn.value.trim();
      if (!val) return;
      addBtn.disabled = true;
      const curCtx = getCtx() || {};
      const r = await todos.add(val, { project: curCtx.projectName || curCtx.project || '' });
      addBtn.disabled = false;
      if (r && r.ok) {
        await renderTodo();
      }
    });

    const dueCount = openItems.filter((t) => t.due && t.due <= today).length;
    bodyArea.replaceChildren(
      headerBar('/todo', () => renderTodo('')),
      h('div', {
        class: 'clippy-headline',
        text: `未完成计划 ${openItems.length} 项${dueCount ? `（${dueCount} 项今日到期/已逾期）` : ''}`,
      }),
      rows.length
        ? h('div', { class: 'clippy-todo-list' }, ...rows)
        : h('div', { class: 'clippy-muted-note', text: '太棒了，当前没有未完成的重要计划！可在下方快速添加。' }),
      quickForm,
      h('button', {
        class: 'btn',
        type: 'button',
        text: '打开重要计划窗口 →',
        onclick: () => router.navigate('#todo'),
      })
    );
  }

  async function renderOpen(argRaw = '') {
    const query = String(argRaw || '').trim();
    if (!mesh.list().length) {
      try { await mesh.load(); } catch {}
    }
    const targets = collectOpenTargets(getCtx());
    const qLower = query.toLowerCase();

    let openedBanner = null;
    let shown = targets;

    if (qLower) {
      const scored = targets
        .map((t) => ({ t, score: scoreMatch(t, qLower) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score);

      if (scored.length) {
        const top = scored[0];
        const secondScore = scored[1] ? scored[1].score : 0;
        const confident = top.score >= 76 || (top.score >= 68 && top.score > secondScore);
        if (confident) {
          top.t.open();
          openedBanner = h('div', { class: 'clippy-headline', text: `✓ 已打开「${top.t.label}」` });
          const runnerUps = scored.slice(1, 7).map((x) => x.t);
          shown = runnerUps.length
            ? runnerUps
            : targets.filter((x) => x.id !== top.t.id).slice(0, 4);
        } else {
          shown = scored.slice(0, 12).map((x) => x.t);
        }
      } else {
        shown = [];
      }
    }

    const filterIn = h('input', {
      class: 'field clippy-todo-in',
      type: 'text',
      value: query,
      placeholder: '输入窗口名、项目名或机器目录回车直达…',
    });
    const filterForm = h('form', { class: 'clippy-todo-add', autocomplete: 'off' },
      filterIn,
      h('button', { class: 'btn go', type: 'submit', text: '打开' })
    );
    filterForm.addEventListener('submit', (e) => {
      e.preventDefault();
      renderOpen(filterIn.value);
    });

    const cards = shown.slice(0, 16).map((item) => h('button', {
      class: 'clippy-open-item',
      type: 'button',
      onclick: () => {
        item.open();
        renderOpenResultAfterClick(item, shown.filter((x) => x.id !== item.id).slice(0, 6));
      },
    },
      h('span', { class: 'clippy-badge', text: item.kind }),
      h('b', { text: item.label }),
      item.sub ? h('small', { class: 'clippy-muted-note', text: item.sub }) : null
    ));

    bodyArea.replaceChildren(...[
      headerBar(query ? `/open ${query}` : '/open', () => renderOpen(query)),
      openedBanner,
      filterForm,
      !shown.length && !openedBanner
        ? h('div', { class: 'clippy-err', text: `未找到匹配「${query}」的窗口、项目或目录。` })
        : null,
      cards.length
        ? h('div', { class: 'clippy-sec' },
            h('b', { text: openedBanner ? '其他相近入口：' : (query ? '匹配入口（点击打开）：' : '快捷打开桌面窗口 · 项目 · 目录：') }),
            h('div', { class: 'clippy-open-list' }, ...cards)
          )
        : null,
    ].filter(Boolean));
  }

  function renderOpenResultAfterClick(picked, others) {
    bodyArea.replaceChildren(...[
      headerBar(`/open ${picked.label}`, () => renderOpen('')),
      h('div', { class: 'clippy-headline', text: `✓ 已打开「${picked.label}」` }),
      others.length ? h('div', { class: 'clippy-sec' },
        h('b', { text: '其他常用入口：' }),
        h('div', { class: 'clippy-open-list' },
          ...others.map((item) => h('button', {
            class: 'clippy-open-item',
            type: 'button',
            onclick: () => {
              item.open();
              renderOpenResultAfterClick(item, others.filter((x) => x.id !== item.id));
            },
          },
            h('span', { class: 'clippy-badge', text: item.kind }),
            h('b', { text: item.label })
          ))
        )
      ) : null,
    ].filter(Boolean));
  }

  function renderHelp(unknownCmd = '') {
    const omniFeatures = [
      { title: '1. 全域五档联合问答', desc: '支持全域自动、当前项目、跨全部项目、文献库、日报与邮件自由切换，零项目亦可随时提问。', sample: '总结最近三天日报里的关键进展与未闭环事项' },
      { title: '2. Zotero 文献深读与页码直达', desc: '直接引用文献依据并一键跳到对应 PDF 页码对照原文。', sample: '文献库里关于物理光学或共形网格有哪些关键结论与页码？' },
      { title: '3. 日报 · 邮件 · 跨机历史会话溯源', desc: '回答附带关联日报、邮件与历史终端会话卡片，一键跳转原处核查。', sample: '查一下最近关于全量 npz 保存规范的记忆与历史会话' },
      { title: '4. 安全确认式代办预览卡', desc: '可生成加入待办、存入记忆、启动远程会话、提交算力队列预览卡，仅在你点击确认后执行。', sample: '帮我准备一条明日到期的网格收敛验证待办计划' },
    ];

    bodyArea.replaceChildren(...[
      headerBar('/help', () => renderHelp('')),
      unknownCmd ? h('div', { class: 'clippy-err', text: `未识别指令「${unknownCmd}」，以下为可用斜杠指令：` }) : null,
      h('div', { class: 'clippy-headline', text: '毫秒级本地斜杠指令（不等大模型，点击即用）' }),
      h('div', { class: 'clippy-open-list' },
        ...SLASH_COMMANDS.map((c) => h('button', {
          class: 'clippy-open-item',
          type: 'button',
          onclick: () => run(c.cmd === '/open' ? '/open' : c.cmd),
        },
          h('code', { class: 'clippy-citekey', text: c.cmd }),
          h('span', { text: c.desc })
        ))
      ),
      h('div', { class: 'clippy-sec' },
        h('b', { text: '四大全域能力（点击示例直接体验）：' }),
        ...omniFeatures.map((f) => h('button', {
          class: 'clippy-chip',
          type: 'button',
          onclick: () => onAsk(f.sample),
        },
          h('b', { text: f.title }),
          h('div', { class: 'clippy-muted-note', text: f.desc })
        ))
      ),
    ].filter(Boolean));
  }

  function renderScope(argRaw = '') {
    const val = String(argRaw || '').trim().toLowerCase();
    const aliasMap = {
      omni: 'omni', '全域': 'omni', '自动': 'omni', '全域自动': 'omni',
      project: 'project', proj: 'project', '当前': 'project', '当前项目': 'project', '项目': 'project',
      all: 'all', '全部': 'all', '跨全部项目': 'all',
      lit: 'lit', literature: 'lit', zotero: 'lit', '文献': 'lit', '文献库': 'lit',
      reports: 'reports', report: 'reports', mail: 'reports', '日报': 'reports', '邮件': 'reports', '日报与邮件': 'reports',
    };
    const picked = aliasMap[val] || '';
    if (picked && typeof onChangeScope === 'function') {
      onChangeScope(picked);
      const meta = SCOPE_TARGETS.find((s) => s.value === picked);
      bodyArea.replaceChildren(
        headerBar(`/scope ${picked}`, null),
        h('div', { class: 'clippy-headline', text: `✓ 已切换检索范围至「${meta ? meta.title : picked}」` }),
        meta ? h('p', { class: 'clippy-ans-text', text: meta.desc }) : null,
        h('button', { class: 'btn', type: 'button', text: '进入该范围欢迎页 →', onclick: () => onBack() })
      );
      return;
    }
    bodyArea.replaceChildren(
      headerBar('/scope', null),
      h('div', { class: 'clippy-headline', text: '选择 Clippy 问答检索范围：' }),
      h('div', { class: 'clippy-open-list' },
        ...SCOPE_TARGETS.map((sc) => h('button', {
          class: 'clippy-open-item',
          type: 'button',
          onclick: () => renderScope(sc.value),
        },
          h('code', { class: 'clippy-citekey', text: sc.value }),
          h('b', { text: sc.title }),
          h('small', { class: 'clippy-muted-note', text: sc.desc })
        ))
      )
    );
  }

  async function run(rawInput) {
    const raw = String(rawInput || '').trim();
    const spaceIdx = raw.indexOf(' ');
    const cmd = (spaceIdx >= 0 ? raw.slice(0, spaceIdx) : raw).toLowerCase();
    const arg = spaceIdx >= 0 ? raw.slice(spaceIdx + 1).trim() : '';

    if (cmd === '/gpu' || cmd === '/gpus' || cmd === '/compute') return renderGpu();
    if (cmd === '/quota' || cmd === '/magpie' || cmd === '/ai') return renderQuota();
    if (cmd === '/todo' || cmd === '/todos' || cmd === '/plan') return renderTodo(arg);
    if (cmd === '/open' || cmd === '/go') return renderOpen(arg);
    if (cmd === '/scope') return renderScope(arg);
    if (cmd === '/new' || cmd === '/clear' || cmd === '/reset') {
      if (typeof onClearHistory === 'function') onClearHistory();
      return;
    }
    if (cmd === '/history' || cmd === '/hist' || cmd === '/chats') {
      if (typeof onOpenHistory === 'function') onOpenHistory();
      return;
    }
    if (cmd === '/help' || cmd === '/?' || cmd === '/') return renderHelp('');
    return renderHelp(cmd);
  }

  function openDirectTarget(target) {
    if (!target || typeof target.open !== 'function') return renderOpen('');
    target.open();
    const others = collectOpenTargets(getCtx()).filter((x) => x.id !== target.id).slice(0, 5);
    renderOpenResultAfterClick(target, others);
  }

  return { run, openDirectTarget };
}

// Quiet non-intrusive foot capsule (.clippy-mini-pill) — NEVER auto-opens .clippy-balloon!
export function createMiniPillMonitor({ miniPill, root, getCtx, onRunSlash, onOpenWelcome }) {
  const dismissed = new Set();
  const prevJobStatus = new Map();
  let primedJobs = false;
  let manualCue = null;
  let computeCue = null;
  let activeCue = null;
  let pollTimer = null;

  // Isolate pointerdown & click so interacting with miniPill never drags Clippy or toggles balloon
  miniPill.addEventListener('pointerdown', (e) => { e.stopPropagation(); });
  miniPill.addEventListener('click', (e) => { e.stopPropagation(); });

  function dismissKey(key) {
    if (key) dismissed.add(key);
    if (manualCue && manualCue.key === key) manualCue = null;
    if (computeCue && computeCue.key === key) computeCue = null;
    syncPill();
  }

  function computeAutoCue() {
    if (manualCue && !dismissed.has(manualCue.key)) return manualCue;

    // 1. Collaborative topology nodes waiting_review
    const waitingNodes = [];
    for (const p of mesh.list()) {
      for (const n of (p && p.nodes) || []) {
        if (n && !n.archived && n.reviewStatus === 'waiting_review') {
          waitingNodes.push({ projId: p.id, nodeId: n.id });
        }
      }
    }
    if (waitingNodes.length > 0) {
      const key = 'review:' + waitingNodes.map((x) => `${x.projId}/${x.nodeId}`).sort().join('|');
      if (!dismissed.has(key)) {
        const targetProj = waitingNodes[0].projId;
        return {
          key,
          kind: 'alert',
          text: `📋 ${waitingNodes.length} 个节点待验收`,
          title: '点击打开对应项目验收协同节点',
          onAction: () => router.navigate('#proj=' + encodeURIComponent(targetProj)),
        };
      }
    }

    // 2. Newly finished / failed compute job
    if (computeCue && !dismissed.has(computeCue.key)) return computeCue;

    // 3. Today-due or overdue open plans
    const today = todayYmd();
    const dueItems = todos.list().filter((t) => t && !t.done && t.due && String(t.due) <= today);
    if (dueItems.length > 0) {
      const key = `todo:${today}:` + dueItems.map((t) => `${t.id}:${t.due}`).sort().join('|');
      if (!dismissed.has(key)) {
        return {
          key,
          kind: 'alert',
          text: `⏰ ${dueItems.length} 项计划到期/逾期`,
          title: '点击在气泡内查看今日到期与逾期重要计划',
          onAction: () => onRunSlash('/todo'),
        };
      }
    }

    // 4. Project directories with unsummarized new conversations
    const curCtx = getCtx() || {};
    if ((curCtx.changedCount || 0) > 0) {
      const key = `changed:${curCtx.project || 'default'}:${curCtx.changedCount}`;
      if (!dismissed.has(key)) {
        return {
          key,
          kind: 'info',
          text: `📝 ${curCtx.changedCount} 个目录有新进展`,
          title: '点击展开助手查看目录更新提醒',
          onAction: () => onOpenWelcome(),
        };
      }
    }

    return null;
  }

  function syncPill() {
    activeCue = computeAutoCue();
    if (!activeCue) {
      miniPill.classList.remove('is-visible', 'is-alert');
      miniPill.replaceChildren();
      return;
    }
    const cue = activeCue;
    miniPill.classList.add('is-visible');
    miniPill.classList.toggle('is-alert', cue.kind === 'alert');
    miniPill.replaceChildren(
      h('button', {
        class: 'clippy-pill-btn',
        type: 'button',
        title: cue.title || cue.text,
        text: cue.text,
        onclick: (e) => {
          e.preventDefault();
          e.stopPropagation();
          dismissKey(cue.key);
          cue.onAction();
        },
      }),
      h('button', {
        class: 'clippy-pill-x',
        type: 'button',
        title: '忽略此提醒',
        'aria-label': '忽略此提醒',
        text: '×',
        onclick: (e) => {
          e.preventDefault();
          e.stopPropagation();
          dismissKey(cue.key);
        },
      })
    );
  }

  function ingestQueueSnapshot(qRes) {
    if (!qRes || !Array.isArray(qRes.jobs)) return;
    if (!primedJobs) {
      for (const j of qRes.jobs) {
        if (j && j.id) prevJobStatus.set(j.id, j.status);
      }
      primedJobs = true;
      return;
    }
    for (const j of qRes.jobs) {
      if (!j || !j.id) continue;
      const prev = prevJobStatus.get(j.id);
      prevJobStatus.set(j.id, j.status);
      const wasActive = prev === 'running' || prev === 'queued';
      const isDone = j.status === 'done' || j.status === 'succeeded' || j.status === 'completed';
      const isFail = j.status === 'failed' || j.status === 'error';
      if (wasActive && (isDone || isFail)) {
        const key = `job:${j.id}:${j.status}`;
        if (!dismissed.has(key)) {
          computeCue = {
            key,
            kind: isFail ? 'alert' : 'ok',
            text: isFail ? '⚠ 算力作业失败' : '✓ 算力作业已完成',
            title: `${j.label || j.id} — 点击打开 /gpu 查看`,
            onAction: () => onRunSlash('/gpu'),
          };
        }
      }
    }
    syncPill();
  }

  async function pollQueue() {
    if (!document.body.contains(root)) return;
    const qRes = await net.getJson('/api/mesh/queue');
    if (qRes && qRes.ok !== false) ingestQueueSnapshot(qRes);
  }

  function start() {
    if (pollTimer) return;
    mesh.subscribe(() => syncPill());
    todos.subscribe(() => syncPill());
    if (!todos.list().length) todos.load().catch(() => {});
    pollQueue();
    pollTimer = setInterval(pollQueue, 45000);
  }

  function setCue(cue) {
    if (!cue) {
      manualCue = null;
      if (cue === false) computeCue = null;
      syncPill();
      return activeCue;
    }
    if (typeof cue === 'string') {
      const key = `manual:${cue}`;
      dismissed.delete(key);
      manualCue = {
        key,
        kind: 'info',
        text: cue,
        title: cue,
        onAction: () => onOpenWelcome(),
      };
      syncPill();
      return activeCue;
    }
    if (typeof cue === 'object') {
      const key = cue.key || `manual:${cue.text || Date.now()}`;
      dismissed.delete(key);
      manualCue = {
        key,
        kind: cue.kind || 'info',
        text: cue.text || '',
        title: cue.title || cue.text || '',
        onAction: () => {
          manualCue = null;
          if (typeof cue.onClick === 'function') cue.onClick();
          else if (cue.slash) onRunSlash(cue.slash);
          else if (cue.hash) router.navigate(cue.hash);
          else onOpenWelcome();
        },
      };
      syncPill();
      return activeCue;
    }
    return activeCue;
  }

  return {
    start,
    refresh: syncPill,
    ingestQueueSnapshot,
    setCue,
  };
}

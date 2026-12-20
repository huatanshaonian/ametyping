// Cross-machine harness permission policy card for 设备与算力 › Agent 与 Harness (Fleet).
import { h, ago } from '../util.js';
import { confirmBox } from '../dialog.js';

const STATUS_LABEL = {
  updated: '已更新',
  'would-change': '将改动',
  unchanged: '无变化',
  skipped: '跳过',
  error: '失败',
};

const linesOf = (text) => String(text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
const joinLines = (arr) => (Array.isArray(arr) ? arr.join('\n') : '');
const short = (s) => (s ? String(s).slice(0, 8) : '—');

function boolSelect(initial, { trueText, falseText, keepText = '不改动' }) {
  const sel = h('select', { class: 'field' },
    h('option', { value: 'keep', text: keepText }),
    h('option', { value: 'true', text: trueText }),
    h('option', { value: 'false', text: falseText }));
  sel.value = initial === true ? 'true' : initial === false ? 'false' : 'keep';
  return sel;
}
const readBoolSelect = (sel) => (sel.value === 'true' ? true : sel.value === 'false' ? false : null);

function policySummary(p) {
  if (!p) return '未加载策略';
  const cl = p.claude || {}, cx = p.codex || {}, ag = p.agy || {}, kr = p.kiro || {}, oc = p.opencode || {};
  const ocCount = oc.permission && typeof oc.permission === 'object' ? Object.keys(oc.permission).length : 0;
  return [
    `Claude: allow ${(cl.allow || []).length} 条`,
    `Codex: ${cx.approvalPolicy || '—'}/${cx.approvalsReviewer || '—'}`,
    `agy: ${ag.agentMode || '—'}/${ag.toolPermission || '—'}`,
    `Kiro: shell ${(kr.shellAllow || []).length} 条`,
    `OpenCode: ${ocCount ? `${ocCount} 项` : '未设'}`,
  ].join(' · ');
}

export function renderPermResults(box, payload) {
  if (!payload) { box.replaceChildren(); return; }
  const machines = Array.isArray(payload.machines) ? payload.machines : [];
  const headCls = payload.ok ? '' : 'bad';
  const headText = payload.msg || (payload.ok ? (payload.dryRun ? '预览完成' : '同步完成') : '同步失败');
  box.replaceChildren(
    h('p', { class: 'fleet-perm-res-head' + (headCls ? ' bad' : ''), text: headText }),
    ...machines.map((m) => h('div', { class: 'fleet-perm-mach' },
      h('div', { class: 'fleet-perm-mach-h' },
        h('b', { text: m.machine || '—' }),
        h('small', { class: m.ok ? '' : 'bad', text: ` ${m.msg || ''}${m.at ? ' · ' + ago(m.at) : ''}` })),
      Array.isArray(m.results) && m.results.length
        ? h('ul', { class: 'fleet-perm-list' }, ...m.results.map((r) => {
          const stText = STATUS_LABEL[r.status] || r.status || (r.ok ? '完成' : '失败');
          const cls = r.status === 'error' || !r.ok ? 'bad'
            : r.status === 'updated' || r.status === 'would-change' ? 'fleet-perm-chg'
              : '';
          const detail = String(r.msg || '').replace(/^(将改动|已更新)：/, '');
          return h('li', {},
            h('span', { class: `fleet-perm-badge ${cls}`, text: stText }),
            h('b', { class: 'fleet-perm-cli', text: r.label || r.id }),
            h('small', { class: 'fleet-perm-detail' + (r.ok ? '' : ' bad'), text: `${detail}${r.backup ? `（备份：${r.backup}）` : ''}` }));
        }))
        : null
    )).filter(Boolean)
  );
}

export function createPermissionsCard({ post, onSaved, say }) {
  const root = h('div', { class: 'mcp-card fleet-perm' });
  const hashEl = h('small', { class: 'fleet-perm-meta' });
  const summaryEl = h('div', { class: 'fleet-perm-summary' });
  const dirtyEl = h('small', { class: 'fleet-perm-dirty', hidden: true, text: '有未保存的改动' });
  const autoChk = h('input', { type: 'checkbox' });

  // Claude Code fields
  const clBlockReads = boolSelect(false, { trueText: '阻止（true）', falseText: '允许（false）' });
  const clAllow = h('textarea', { class: 'field fleet-perm-ta', rows: 4, spellcheck: 'false', placeholder: '每行一条，例如 Bash(git status *)' });
  const clAutoEnv = h('textarea', { class: 'field fleet-perm-ta', rows: 3, spellcheck: 'false', placeholder: '每行一条，$defaults 建议放第一行' });

  // Codex fields
  const cxPolicyList = h('datalist', { id: 'fleet-codex-approval' },
    ...['on-request', 'on-failure', 'untrusted', 'never'].map((v) => h('option', { value: v })));
  const cxRevList = h('datalist', { id: 'fleet-codex-reviewer' },
    ...['auto_review', 'user'].map((v) => h('option', { value: v })));
  const cxApproval = h('input', { class: 'field', type: 'text', list: 'fleet-codex-approval', placeholder: '留空不改动' });
  const cxReviewer = h('input', { class: 'field', type: 'text', list: 'fleet-codex-reviewer', placeholder: '留空不改动' });
  const cxSandboxWin = h('input', { class: 'field', type: 'text', placeholder: '如 elevated，留空不改动' });
  const cxSandboxLinux = h('input', { class: 'field', type: 'text', placeholder: '留空不改动' });

  // Antigravity (agy) fields
  const agModeList = h('datalist', { id: 'fleet-agy-mode' },
    ...['accept-edits', 'default', 'plan'].map((v) => h('option', { value: v })));
  const agPermList = h('datalist', { id: 'fleet-agy-perm' },
    ...['always-proceed', 'ask-every-time', 'review-driven'].map((v) => h('option', { value: v })));
  const agMode = h('input', { class: 'field', type: 'text', list: 'fleet-agy-mode', placeholder: '如 accept-edits，留空不改动' });
  const agPerm = h('input', { class: 'field', type: 'text', list: 'fleet-agy-perm', placeholder: '如 always-proceed，留空不改动' });
  const agNonWs = boolSelect(true, { trueText: '允许（true）', falseText: '禁止（false）' });
  const agAllow = h('textarea', { class: 'field fleet-perm-ta', rows: 2, spellcheck: 'false', placeholder: '可选，每行一条通用命令规则（不要填本机路径）' });

  // Kiro fields
  const krShell = h('textarea', { class: 'field fleet-perm-ta', rows: 3, spellcheck: 'false', placeholder: '每行一条，例如 git status *' });

  // OpenCode fields
  const ocPerm = h('textarea', { class: 'field fleet-perm-ta', rows: 2, spellcheck: 'false', placeholder: '留空不改动；若填写请用 JSON 对象，如 {"read":"allow"}' });

  const resBox = h('div', { class: 'fleet-perm-res' });
  const saveBtn = h('button', { class: 'btn', type: 'button', text: '保存策略' });
  const previewBtn = h('button', { class: 'btn', type: 'button', text: '预览所有电脑改动' });
  const syncAllBtn = h('button', { class: 'btn go', type: 'button', text: '立即同步到所有电脑' });

  let dirty = false;
  let busy = false;
  let canControl = false;
  let hasControllable = false;

  const markDirty = () => { dirty = true; dirtyEl.hidden = false; };
  for (const el of [autoChk, clBlockReads, clAllow, clAutoEnv, cxApproval, cxReviewer, cxSandboxWin, cxSandboxLinux, agMode, agPerm, agNonWs, agAllow, krShell, ocPerm]) {
    el.addEventListener(el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && el.type === 'text') ? 'input' : 'change', markDirty);
  }

  function fill(policy, hash) {
    const p = policy || {};
    const cl = p.claude || {}, cx = p.codex || {}, ag = p.agy || {}, kr = p.kiro || {}, oc = p.opencode || {};
    autoChk.checked = p.autoSync === true;
    clBlockReads.value = cl.blockReadsOutsideWorkingDirectories === true ? 'true' : cl.blockReadsOutsideWorkingDirectories === false ? 'false' : 'keep';
    clAllow.value = joinLines(cl.allow);
    clAutoEnv.value = joinLines(cl.autoModeEnvironment);
    cxApproval.value = cx.approvalPolicy || '';
    cxReviewer.value = cx.approvalsReviewer || '';
    cxSandboxWin.value = cx.sandboxWin || '';
    cxSandboxLinux.value = cx.sandboxLinux || '';
    agMode.value = ag.agentMode || '';
    agPerm.value = ag.toolPermission || '';
    agNonWs.value = ag.allowNonWorkspaceAccess === true ? 'true' : ag.allowNonWorkspaceAccess === false ? 'false' : 'keep';
    agAllow.value = joinLines(ag.allow);
    krShell.value = joinLines(kr.shellAllow);
    const ocObj = oc.permission && typeof oc.permission === 'object' ? oc.permission : {};
    ocPerm.value = Object.keys(ocObj).length ? JSON.stringify(ocObj, null, 2) : '';
    hashEl.textContent = `策略指纹 ${short(hash)} · 自动同步${p.autoSync ? '已开启' : '已关闭'}`;
    summaryEl.textContent = policySummary(p);
    dirty = false;
    dirtyEl.hidden = true;
  }

  function collect() {
    let permission = {};
    const ocRaw = ocPerm.value.trim();
    if (ocRaw) {
      let parsed;
      try { parsed = JSON.parse(ocRaw); } catch { return { ok: false, msg: 'OpenCode permission 不是有效的 JSON 对象' }; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, msg: 'OpenCode permission 必须是 JSON 对象（例如 {"read":"allow"}）' };
      }
      permission = parsed;
    }
    return {
      ok: true,
      policy: {
        autoSync: autoChk.checked,
        claude: {
          blockReadsOutsideWorkingDirectories: readBoolSelect(clBlockReads),
          allow: linesOf(clAllow.value),
          autoModeEnvironment: linesOf(clAutoEnv.value),
        },
        codex: {
          approvalPolicy: cxApproval.value.trim(),
          approvalsReviewer: cxReviewer.value.trim(),
          sandboxWin: cxSandboxWin.value.trim(),
          sandboxLinux: cxSandboxLinux.value.trim(),
        },
        agy: {
          agentMode: agMode.value.trim(),
          toolPermission: agPerm.value.trim(),
          allowNonWorkspaceAccess: readBoolSelect(agNonWs),
          allow: linesOf(agAllow.value),
        },
        kiro: {
          shellAllow: linesOf(krShell.value),
        },
        opencode: { permission },
      },
    };
  }

  function syncButtons() {
    const dis = busy || !canControl;
    saveBtn.disabled = dis;
    previewBtn.disabled = dis || !hasControllable;
    syncAllBtn.disabled = dis || !hasControllable;
  }

  async function savePolicy() {
    const c = collect();
    if (!c.ok) { say(c.msg); return null; }
    busy = true; syncButtons(); say('正在保存权限策略…');
    const r = await post('settings', { permissions: c.policy });
    busy = false;
    if (r && r.ok) {
      fill(r.permissionsPolicy || c.policy, r.permissionsHash || '');
      say('权限策略已保存');
      if (onSaved) onSaved();
    } else {
      say((r && r.msg) || '保存权限策略失败');
    }
    syncButtons();
    return r;
  }

  async function runSync(machine, { dryRun = false, useFormPolicy = false } = {}) {
    let policy = null;
    if (useFormPolicy) {
      const c = collect();
      if (!c.ok) { say(c.msg); return null; }
      policy = c.policy;
    }
    if (!dryRun) {
      const scope = machine === '*' ? '所有在线且开启远程控制的电脑' : machine;
      const tip = useFormPolicy && dirty ? '\n（将使用表单中当前的策略，建议先保存）' : '';
      const confirmed = await confirmBox(
        `确定把统一权限策略合并写入「${scope}」的各 CLI 配置文件吗？\n只改权限相关字段，不碰密钥/代理/本机目录白名单，改动前自动备份。${tip}`,
        { title: '同步权限策略', ok: '同步' }
      );
      if (!confirmed) return null;
    }
    busy = true; syncButtons();
    say(dryRun ? '正在预览各电脑的权限改动…' : `正在同步权限策略到 ${machine === '*' ? '所有电脑' : machine}…`);
    const body = { machine, dryRun, ...(policy ? { policy } : {}) };
    const r = await post('sync-permissions', body);
    busy = false; syncButtons();
    if (r) {
      renderPermResults(resBox, r);
      say(r.msg || (r.ok ? '完成' : '失败'));
      if (!dryRun && onSaved) onSaved();
    } else {
      say('请求失败');
    }
    return r;
  }

  saveBtn.addEventListener('click', savePolicy);
  previewBtn.addEventListener('click', () => runSync('*', { dryRun: true, useFormPolicy: true }));
  syncAllBtn.addEventListener('click', () => runSync('*', { dryRun: false, useFormPolicy: dirty }));

  const fieldRow = (label, el) => h('label', { class: 'fleet-perm-row' }, h('span', { text: label }), el);
  const details = h('details', { class: 'fleet-perm-details' },
    h('summary', { text: '编辑 5 个 Harness 的统一权限规则（Claude Code / Codex / Antigravity / Kiro / OpenCode）' }),
    cxPolicyList, cxRevList, agModeList, agPermList,
    h('div', { class: 'fleet-perm-grid' },
      h('fieldset', { class: 'fleet-perm-fs' },
        h('legend', { text: 'Claude Code (~/.claude/settings.json)' }),
        fieldRow('工作区外读取', clBlockReads),
        fieldRow('allow 规则（每行一条）', clAllow),
        fieldRow('autoMode 环境说明', clAutoEnv)),
      h('fieldset', { class: 'fleet-perm-fs' },
        h('legend', { text: 'Codex (~/.codex/config.toml)' }),
        fieldRow('approval_policy', cxApproval),
        fieldRow('approvals_reviewer', cxReviewer),
        fieldRow('sandbox (Windows)', cxSandboxWin),
        fieldRow('sandbox (Linux)', cxSandboxLinux)),
      h('fieldset', { class: 'fleet-perm-fs' },
        h('legend', { text: 'Antigravity (~/.gemini/antigravity-cli/settings.json)' }),
        fieldRow('agentMode', agMode),
        fieldRow('toolPermission', agPerm),
        fieldRow('工作区外访问', agNonWs),
        fieldRow('permissions.allow', agAllow)),
      h('fieldset', { class: 'fleet-perm-fs' },
        h('legend', { text: 'Kiro (~/.kiro/settings/permissions.yaml)' }),
        fieldRow('shell allow（每行一条）', krShell)),
      h('fieldset', { class: 'fleet-perm-fs fleet-perm-wide' },
        h('legend', { text: 'OpenCode (~/.config/opencode/opencode.json)' }),
        fieldRow('permission JSON', ocPerm))));

  root.append(
    h('div', { class: 'mcp-h' },
      h('b', { text: '统一权限策略（Permission Mode）' }),
      h('div', { class: 'fleet-perm-head-r' }, dirtyEl, hashEl)),
    summaryEl,
    h('p', { class: 'ghint', text: '只合并通用权限字段，保留每台电脑的密钥、代理、模型及本机目录白名单（Read/additionalDirectories/trustedWorkspaces/trust_level）；改动前自动备份到 ~/.ametyping/config-backups/permissions。' }),
    h('label', { class: 'fleet-perm-auto' }, autoChk, ' 上线或策略变更时自动同步到开启远程控制的电脑（默认关闭，需显式开启）'),
    details,
    h('div', { class: 'fleet-perm-acts' }, saveBtn, previewBtn, syncAllBtn),
    resBox
  );

  return {
    root,
    update(data, controllable) {
      canControl = !!(data && data.control);
      hasControllable = !!controllable;
      if (data && data.permissionsPolicy && !dirty) {
        fill(data.permissionsPolicy, data.permissionsHash || '');
      } else if (data && data.permissionsHash) {
        hashEl.textContent = `策略指纹 ${short(data.permissionsHash)} · 自动同步${autoChk.checked ? '已开启' : '已关闭'}`;
      }
      syncButtons();
    },
    syncMachine(machine) {
      return runSync(machine, { dryRun: false, useFormPolicy: false });
    },
    syncAll() {
      return runSync('*', { dryRun: false, useFormPolicy: dirty });
    },
    setDetailsOpen(open) {
      details.open = !!open;
    },
  };
}

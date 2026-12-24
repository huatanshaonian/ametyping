// Cross-machine & cross-harness permission policy card for 设备与算力 › Agent 与 Harness (Fleet).
import { h, ago } from '../util.js';
import { confirmBox } from '../dialog.js';

const STATUS_LABEL = {
  updated: '已更新',
  'would-change': '将改动',
  unchanged: '已对齐',
  skipped: '跳过',
  error: '失败',
};
const MODE_LABEL = {
  auto: '自动审查 (auto)',
  'accept-edits': '自动改文件 (accept-edits)',
  ask: '每次询问 (ask)',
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
  const u = p.unified || {};
  const cx = p.codex || {};
  const extraLen = (cx.autoReviewExtraPolicy || '').length;
  if (u.enabled) {
    return [
      `统一档位: ${MODE_LABEL[u.mode] || u.mode || 'auto'}`,
      `工作区外读: ${u.allowReadOutsideWorkspace === false ? '阻止' : u.allowReadOutsideWorkspace === true ? '允许' : '不改'}`,
      `shell 白名单: ${(u.shellAllow || []).length} 条`,
      `Codex 审查规则: ${extraLen >= 1024 ? `${Math.round(extraLen / 1024)}KB` : extraLen ? `${extraLen} 字符` : '精简回退'}`,
      `OpenCode: ${u.syncOpenCode ? '同步' : '跳过'}`,
    ].join(' · ');
  }
  const cl = p.claude || {}, ag = p.agy || {}, kr = p.kiro || {}, oc = p.opencode || {};
  const ocCount = oc.permission && typeof oc.permission === 'object' ? Object.keys(oc.permission).length : 0;
  return [
    `逐家模式`,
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

export function openPermissionsInspector({ machine, machines = [], getJson, onImport = null }) {
  const onlineList = machines.filter((m) => m.online && m.version && m.version.control).map((m) => m.name);
  let curMachine = machine || onlineList[0] || '';
  if (curMachine && !onlineList.includes(curMachine)) onlineList.unshift(curMachine);

  const before = document.activeElement;
  const titleText = h('span', { text: `查看权限明文 — ${curMachine || '未选择'}` });
  const metaText = h('small', { class: 'fleet-perm-meta', text: '' });
  const sel = h('select', { class: 'field', title: '切换在线电脑' },
    ...(onlineList.length
      ? onlineList.map((n) => h('option', { value: n, text: n }))
      : [h('option', { value: '', text: '无在线主机' })]));
  sel.value = curMachine;
  const refreshBtn = h('button', { class: 'btn', type: 'button', text: '刷新' });
  const body = h('div', { class: 'fleet-pinsp-body' });

  const close = () => {
    wrap.remove();
    try { before && before.focus && before.focus(); } catch {}
  };

  let seq = 0;
  async function loadMachine(name) {
    curMachine = name;
    titleText.textContent = `查看权限明文 — ${name || '未选择'}`;
    if (!name) {
      metaText.textContent = '';
      body.replaceChildren(h('p', { class: 'ghint', text: '当前没有在线且开启远程控制的电脑。' }));
      return;
    }
    const mySeq = ++seq;
    refreshBtn.disabled = true;
    metaText.textContent = '读取中…';
    body.replaceChildren(h('p', { class: 'ghint', text: `正在向 ${name} 只读采集权限配置…` }));
    let r = null;
    try {
      r = await getJson('/api/fleet/inspect-permissions?machine=' + encodeURIComponent(name));
    } catch { r = { ok: false, msg: '请求失败', items: [] }; }
    if (mySeq !== seq || !wrap.isConnected) return;
    refreshBtn.disabled = false;
    if (!r || !Array.isArray(r.items) || !r.items.length) {
      metaText.textContent = '读取失败';
      body.replaceChildren(h('p', { class: 'bad', text: (r && r.msg) || '读取权限配置失败' }));
      return;
    }
    metaText.textContent = `${r.platform || '—'} · 策略指纹 ${short(r.hash)}${r.inspectedAt ? ' · ' + ago(r.inspectedAt) : ''}`;
    const summaryBar = h('p', {
      class: 'fleet-pinsp-summary' + (r.ok ? '' : ' bad'),
      text: r.msg || (r.ok ? '已采集' : '部分读取失败'),
    });
    const cards = r.items.map((it) => {
      const stText = STATUS_LABEL[it.status] || it.status || (it.ok ? '完成' : '失败');
      const badgeCls = it.status === 'error' || !it.ok ? 'bad'
        : it.status === 'would-change' || it.status === 'updated' ? 'fleet-perm-chg'
          : '';
      const copyBtn = it.text ? h('button', {
        class: 'btn fleet-sm',
        type: 'button',
        text: '复制',
        onclick: async () => {
          try { await navigator.clipboard.writeText(it.text); copyBtn.textContent = '已复制'; setTimeout(() => { copyBtn.textContent = '复制'; }, 1200); }
          catch { copyBtn.textContent = '复制失败'; }
        },
      }) : null;
      const head = h('div', { class: 'fleet-pinsp-card-h' },
        h('div', { class: 'fleet-pinsp-card-hl' },
          h('span', { class: `fleet-perm-badge ${badgeCls}`, text: stText }),
          h('b', { text: it.label || it.id }),
          it.file ? h('code', { class: 'fleet-pinsp-file', text: it.file, title: it.file }) : null),
        copyBtn);
      const diffLine = it.present && it.diffMsg && it.status !== 'unchanged'
        ? h('div', { class: 'fleet-pinsp-diff' + (it.ok ? '' : ' bad'), text: `对比已保存策略：${it.diffMsg}` })
        : it.present && it.status === 'unchanged'
          ? h('div', { class: 'fleet-pinsp-diff ok', text: '对比已保存策略：已完全对齐（无改动）' })
          : null;
      const noteLine = it.note ? h('div', { class: 'fleet-pinsp-note', text: it.note }) : null;
      const pre = it.present && it.text ? h('pre', { class: 'fleet-pinsp-pre', text: it.text }) : null;
      return h('section', { class: 'fleet-pinsp-card' + (it.present ? '' : ' off') }, head, diffLine, noteLine, pre);
    });
    body.replaceChildren(summaryBar, ...cards);
  }

  sel.addEventListener('change', () => loadMachine(sel.value));
  refreshBtn.addEventListener('click', () => loadMachine(curMachine));

  const box = h('div', { class: 'dlgbox fleet-perm-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': '查看权限明文' },
    h('div', { class: 'dlgt' },
      titleText,
      h('button', { class: 'dlgx', type: 'button', title: '关闭', text: '×', onclick: close })),
    h('div', { class: 'dlgb fleet-pinsp-wrap' },
      h('div', { class: 'fleet-pinsp-bar' },
        h('span', { class: 'fleet-pinsp-safe', text: '只读脱敏视图（仅读取权限字段，不读取 env / 密钥 / 代理 / providers）' }),
        h('div', { class: 'fleet-pinsp-ctrl' }, metaText, sel, refreshBtn)),
      body,
      h('div', { class: 'dlga' },
        onImport ? h('button', {
          class: 'btn',
          type: 'button',
          text: '以此机导入为中心模板',
          onclick: () => { const target = curMachine; close(); if (target) onImport(target); },
        }) : null,
        h('button', { class: 'btn go', type: 'button', text: '关闭', onclick: close }))));
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); close(); }
  });
  const wrap = h('div', { class: 'dlg' }, box);
  wrap.addEventListener('pointerdown', (e) => { if (e.target === wrap) close(); });
  document.body.append(wrap);
  loadMachine(curMachine);
  refreshBtn.focus();
}

export function createPermissionsCard({ post, getJson, onSaved, say }) {
  const root = h('div', { class: 'mcp-card fleet-perm' });
  const hashEl = h('small', { class: 'fleet-perm-meta' });
  const summaryEl = h('div', { class: 'fleet-perm-summary' });
  const dirtyEl = h('small', { class: 'fleet-perm-dirty', hidden: true, text: '有未保存的改动' });
  const autoChk = h('input', { type: 'checkbox' });
  const srcSel = h('select', { class: 'field', title: '选择要作为中心模板来源的在线电脑' });
  const importBtn = h('button', { class: 'btn', type: 'button', text: '导入为中心模板（只读去路径）' });
  const importBox = h('div', { class: 'fleet-perm-import', hidden: true });

  // Unified cross-harness intent controls
  const uEnabled = h('input', { type: 'checkbox' });
  const uMode = h('select', { class: 'field' },
    h('option', { value: 'auto', text: '自动审查（auto：Claude autoMode / Codex auto_review / agy always-proceed）' }),
    h('option', { value: 'accept-edits', text: '仅自动改文件（accept-edits：命令仍审查）' }),
    h('option', { value: 'ask', text: '每次询问（ask）' }));
  const uReadOutside = boolSelect(true, { trueText: '允许（true）', falseText: '阻止（false）' });
  const uWebSearch = h('input', { type: 'checkbox' });
  const uSyncOpenCode = h('input', { type: 'checkbox' });
  const uShell = h('textarea', { class: 'field fleet-perm-ta', rows: 4, spellcheck: 'false', placeholder: '每行一条通用命令，例如 git status *（自动翻译到 Claude Bash / Kiro shell / OpenCode bash）' });
  const uReview = h('textarea', { class: 'field fleet-perm-ta', rows: 3, spellcheck: 'false', placeholder: '通用审查环境说明（不含本机盘符/密钥），$defaults 建议放第一行' });

  // Claude Code fields
  const clBlockReads = boolSelect(false, { trueText: '阻止（true）', falseText: '允许（false）' });
  const clAllow = h('textarea', { class: 'field fleet-perm-ta', rows: 3, spellcheck: 'false', placeholder: '额外 Claude allow 规则（每行一条）' });
  const clEnvMode = h('select', { class: 'field' },
    h('option', { value: 'fill-if-empty', text: '仅空缺时填入（保留本机自定义，推荐）' }),
    h('option', { value: 'merge', text: '合并追加到现有说明' }),
    h('option', { value: 'keep', text: '不改动 autoMode.environment' }));
  const clAutoEnv = h('textarea', { class: 'field fleet-perm-ta', rows: 3, spellcheck: 'false', placeholder: '每行一条，$defaults 建议放第一行' });

  // Codex fields
  const cxPolicyList = h('datalist', { id: 'fleet-codex-approval' },
    ...['on-request', 'on-failure', 'untrusted', 'never'].map((v) => h('option', { value: v })));
  const cxRevList = h('datalist', { id: 'fleet-codex-reviewer' },
    ...['auto_review', 'user'].map((v) => h('option', { value: v })));
  const cxSandboxList = h('datalist', { id: 'fleet-codex-sandbox' },
    ...['danger-full-access', 'workspace-write', 'read-only'].map((v) => h('option', { value: v })));
  const cxApproval = h('input', { class: 'field', type: 'text', list: 'fleet-codex-approval', placeholder: '留空不改动' });
  const cxReviewer = h('input', { class: 'field', type: 'text', list: 'fleet-codex-reviewer', placeholder: '留空不改动' });
  const cxSandboxMode = h('input', { class: 'field', type: 'text', list: 'fleet-codex-sandbox', placeholder: '如 danger-full-access，留空不动' });
  const cxSandboxWin = h('input', { class: 'field', type: 'text', placeholder: '写入 [windows].sandbox，如 elevated' });
  const cxExtraMode = h('select', { class: 'field' },
    h('option', { value: 'fill-if-empty', text: '仅空缺时填入（保留主力机完整版，推荐）' }),
    h('option', { value: 'replace', text: '覆盖替换目标机的 extra_policy' }),
    h('option', { value: 'keep', text: '不改动 [auto_review].extra_policy' }));
  const cxExtractSel = h('select', { class: 'field', title: '选择一台在线电脑读取其 Codex extra_policy' });
  const cxExtractBtn = h('button', { class: 'btn', type: 'button', text: '提取去路径规则' });
  const cxExtraLen = h('small', { class: 'fleet-perm-meta' });
  const cxExtra = h('textarea', { class: 'field fleet-perm-ta', rows: 4, spellcheck: 'false', placeholder: '可选：[auto_review].extra_policy 通用规则文本（留空则回退使用上方通用审查环境说明）' });

  // Antigravity (agy) fields
  const agModeList = h('datalist', { id: 'fleet-agy-mode' },
    ...['auto', 'accept-edits', 'default', 'plan'].map((v) => h('option', { value: v })));
  const agPermList = h('datalist', { id: 'fleet-agy-perm' },
    ...['proceed-in-sandbox', 'request-review', 'always-proceed', 'strict'].map((v) => h('option', { value: v })));
  const agMode = h('input', { class: 'field', type: 'text', list: 'fleet-agy-mode', placeholder: '如 accept-edits，留空不改动' });
  const agPerm = h('input', { class: 'field', type: 'text', list: 'fleet-agy-perm', placeholder: '如 always-proceed，留空不改动' });
  const agNonWs = boolSelect(true, { trueText: '允许（true）', falseText: '禁止（false）' });
  const agAllow = h('textarea', { class: 'field fleet-perm-ta', rows: 2, spellcheck: 'false', placeholder: '额外规则（每行一条，不要填本机路径）' });

  // Kiro fields
  const krShell = h('textarea', { class: 'field fleet-perm-ta', rows: 2, spellcheck: 'false', placeholder: '额外 shell allow 规则（每行一条）' });

  // OpenCode fields
  const ocPerm = h('textarea', { class: 'field fleet-perm-ta', rows: 2, spellcheck: 'false', placeholder: '留空不改动；若填写请用 JSON 对象，如 {"read":"allow"}' });

  const uManagedNote = h('small', { class: 'fleet-perm-note', text: '当前已启用「跨 Harness 统一基线」：上方档位/工作区外读字段由统一基线自动编译覆盖；取消勾选可改为逐家独立设置。' });
  const resBox = h('div', { class: 'fleet-perm-res' });
  const inspectBtn = h('button', { class: 'btn', type: 'button', text: '查看实盘权限' });
  const cleanBtn = h('button', { class: 'btn', type: 'button', text: '去除特异性文字', title: '将模板中的主力机 Windows 11 / G: 云盘 / 过时 commit 偏好转为跨平台中性表述（仅更新草稿，需点保存）' });
  const saveBtn = h('button', { class: 'btn go', type: 'button', text: '保存为中心模板' });
  const previewBtn = h('button', { class: 'btn', type: 'button', text: '预览所有电脑改动' });
  const syncAllBtn = h('button', { class: 'btn', type: 'button', text: '立即同步到所有电脑', title: '将已保存的中心模板下发合并到所有在线电脑' });

  // Per-machine trustedDirs & environment notes editor
  const mnSel = h('select', { class: 'field', title: '选择要编辑专属配置的电脑' });
  const tdTa = h('textarea', { class: 'field fleet-perm-ta', rows: 3, spellcheck: 'false', placeholder: '每行一个绝对路径或 ~ 路径，例如：\nD:/\nC:/Users/huatan\n/mnt/data' });
  const mnTa = h('textarea', { class: 'field fleet-perm-ta', rows: 3, spellcheck: 'false', placeholder: '每行一条，例如：\nG: is a cloud-synced drive; avoid whole-drive recursive scans.\nData lives under /data; dual RTX 4090 GPU workstation.' });
  const mnSaveBtn = h('button', { class: 'btn', type: 'button', text: '保存该机专属配置' });
  const mnMeta = h('small', { class: 'fleet-perm-meta' });
  let mnDirty = false;
  let mnLoadedMachine = '';
  const mnMap = new Map();
  const tdMap = new Map();

  let dirty = false;
  let busy = false;
  let canControl = false;
  let hasControllable = false;
  let latestMachines = [];

  const updateExtraLen = () => {
    const n = cxExtra.value.trim().length;
    cxExtraLen.textContent = n ? `${n} 字符（${Math.round(n / 1024 * 10) / 10} KB）` : '未填（回退精简审查说明）';
  };
  const syncUnifiedLocks = () => {
    const on = uEnabled.checked;
    uMode.disabled = !on;
    uReadOutside.disabled = !on;
    uWebSearch.disabled = !on;
    uSyncOpenCode.disabled = !on;
    uShell.disabled = !on;
    uReview.disabled = !on;
    clBlockReads.disabled = on;
    cxApproval.disabled = on;
    cxReviewer.disabled = on;
    agMode.disabled = on;
    agPerm.disabled = on;
    agNonWs.disabled = on;
    uManagedNote.hidden = !on;
  };
  const markDirty = () => { dirty = true; dirtyEl.hidden = false; updateExtraLen(); syncUnifiedLocks(); };

  for (const el of [autoChk, uEnabled, uMode, uReadOutside, uWebSearch, uSyncOpenCode, uShell, uReview,
    clBlockReads, clAllow, clEnvMode, clAutoEnv,
    cxApproval, cxReviewer, cxSandboxMode, cxSandboxWin, cxExtraMode, cxExtra,
    agMode, agPerm, agNonWs, agAllow, krShell, ocPerm]) {
    el.addEventListener(el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && el.type === 'text') ? 'input' : 'change', markDirty);
  }

  function fill(policy, hash) {
    const p = policy || {};
    const u = p.unified || {}, cl = p.claude || {}, cx = p.codex || {}, ag = p.agy || {}, kr = p.kiro || {}, oc = p.opencode || {};
    autoChk.checked = p.autoSync === true;
    uEnabled.checked = u.enabled !== false;
    uMode.value = u.mode || 'auto';
    uReadOutside.value = u.allowReadOutsideWorkspace === true ? 'true' : u.allowReadOutsideWorkspace === false ? 'false' : 'keep';
    uWebSearch.checked = u.webSearch !== false;
    uSyncOpenCode.checked = u.syncOpenCode === true;
    uShell.value = joinLines(u.shellAllow);
    uReview.value = joinLines(u.reviewGuidelines);

    clBlockReads.value = cl.blockReadsOutsideWorkingDirectories === true ? 'true' : cl.blockReadsOutsideWorkingDirectories === false ? 'false' : 'keep';
    clAllow.value = joinLines(cl.allow);
    clEnvMode.value = cl.autoModeEnvMode || 'fill-if-empty';
    clAutoEnv.value = joinLines(cl.autoModeEnvironment);

    cxApproval.value = cx.approvalPolicy || '';
    cxReviewer.value = cx.approvalsReviewer || '';
    cxSandboxMode.value = cx.sandboxMode || cx.sandboxLinux || '';
    cxSandboxWin.value = cx.sandboxWin || '';
    cxExtraMode.value = cx.autoReviewMode || 'fill-if-empty';
    cxExtra.value = cx.autoReviewExtraPolicy || '';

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
    updateExtraLen();
    syncUnifiedLocks();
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
        unified: {
          enabled: uEnabled.checked,
          mode: uMode.value,
          allowReadOutsideWorkspace: readBoolSelect(uReadOutside),
          shellAllow: linesOf(uShell.value),
          webSearch: uWebSearch.checked,
          syncOpenCode: uSyncOpenCode.checked,
          reviewGuidelines: linesOf(uReview.value),
        },
        claude: {
          blockReadsOutsideWorkingDirectories: readBoolSelect(clBlockReads),
          allow: linesOf(clAllow.value),
          autoModeEnvMode: clEnvMode.value,
          autoModeEnvironment: linesOf(clAutoEnv.value),
        },
        codex: {
          approvalPolicy: cxApproval.value.trim(),
          approvalsReviewer: cxReviewer.value.trim(),
          sandboxMode: cxSandboxMode.value.trim(),
          sandboxWin: cxSandboxWin.value.trim(),
          sandboxLinux: '',
          autoReviewMode: cxExtraMode.value,
          autoReviewExtraPolicy: cxExtra.value.trim(),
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
    inspectBtn.disabled = !hasControllable || !getJson;
    cleanBtn.disabled = dis;
    importBtn.disabled = busy || !getJson || !srcSel.value;
    saveBtn.disabled = dis;
    previewBtn.disabled = dis || !hasControllable;
    syncAllBtn.disabled = dis || !hasControllable;
    cxExtractBtn.disabled = dis || !cxExtractSel.value;
    mnSaveBtn.disabled = dis || !mnSel.value;
  }

  function loadNotesFor(machine) {
    mnLoadedMachine = machine;
    const list = mnMap.get(machine) || [];
    const dirs = tdMap.get(machine) || [];
    tdTa.value = joinLines(dirs);
    mnTa.value = joinLines(list);
    mnDirty = false;
    const bits = [];
    if (dirs.length) bits.push(`可信目录 ${dirs.length} 个`);
    if (list.length) bits.push(`说明 ${list.length} 条`);
    mnMeta.textContent = bits.length ? `已保存：${bits.join(' · ')}` : '暂未配置专属项';
  }

  function cleanSpecificsInForm() {
    const changed = [];
    const curLines = linesOf(uReview.value);
    const nextLines = curLines.map((raw) => {
      if (raw === '$defaults') return raw;
      let s = raw;
      s = s.replace(/\bWindows 11 workstation\b/gi, 'workstation');
      s = s.replace(/\s*Claude Code runs in Git Bash and PowerShell\.?/gi, '');
      s = s.replace(/\s*G:\s*is a cloud-synced drive[^.]*\.?/gi, '');
      s = s.replace(/\s{2,}/g, ' ').trim();
      if (s !== raw) changed.push('通用审查说明已改为跨平台中性表述');
      return s;
    }).filter(Boolean);
    if (nextLines.join('\n') !== curLines.join('\n')) {
      uReview.value = [...new Set(nextLines)].join('\n');
    }
    const oldCommitRe = /\s*The user currently wants whether to commit and what to include discussed for each task\.?/gi;
    if (oldCommitRe.test(cxExtra.value)) {
      cxExtra.value = cxExtra.value.replace(oldCommitRe, '').replace(/[ \t]+\n/g, '\n').trim();
      changed.push('Codex extra_policy 已移除过时的 2026-10 commit 偏好句');
    }
    if (changed.length) {
      markDirty();
      say([...new Set(changed)].join('；') + '（尚未保存，请确认后点「保存为中心模板」）');
    } else {
      say('未检测到需要清理的主力机特异性文字');
    }
  }

  async function saveMachineNotes() {
    const machine = mnSel.value;
    if (!machine) return null;
    const notes = linesOf(mnTa.value);
    const trustedDirs = linesOf(tdTa.value);
    busy = true; syncButtons(); say(`正在保存 ${machine} 的专属配置…`);
    const r = await post('machine-notes', { machine, notes, trustedDirs });
    busy = false;
    if (r && r.ok) {
      const saved = Array.isArray(r.notes) ? r.notes : notes;
      const savedDirs = Array.isArray(r.trustedDirs) ? r.trustedDirs : trustedDirs;
      mnMap.set(machine, saved);
      tdMap.set(machine, savedDirs);
      loadNotesFor(machine);
      say(`${machine}：专属配置已保存（可信目录 ${savedDirs.length} 个，说明 ${saved.length} 条；点「预览/同步」后写入 Claude/Codex/agy，跳过 Kiro）`);
      if (onSaved) onSaved();
    } else {
      say((r && r.msg) || '保存专属配置失败');
    }
    syncButtons();
    return r;
  }

  function renderImportReport(r) {
    if (!r || !r.ok) { importBox.hidden = true; importBox.replaceChildren(); return; }
    const section = (title, list, cls = '') => (Array.isArray(list) && list.length
      ? h('div', { class: 'fleet-perm-imp-sec' },
        h('b', { class: cls, text: `${title}（${list.length}）` }),
        h('ul', {}, ...list.map((s) => h('li', { text: s }))))
      : null);
    importBox.hidden = false;
    importBox.replaceChildren(
      h('div', { class: 'fleet-perm-imp-h' },
        h('b', { text: `已从 ${r.machine}（${r.sourcePlatform || '—'}）导入中心模板草稿（未保存、未下发）` }),
        h('button', { class: 'btn fleet-sm', type: 'button', text: '×', title: '关闭报告', onclick: () => { importBox.hidden = true; } })),
      section('已导入到模板', r.imported, 'ok'),
      section('已剥离本机路径/项目项', r.dropped, 'muted'),
      section('需核对提示', r.notes, 'bad'),
      h('small', { class: 'fleet-perm-note', text: '确认无误后请点「保存为中心模板」；之后再点「预览所有电脑改动」或「立即同步到所有电脑」。' })
    );
  }

  async function importFromMachine(targetMachine = '') {
    const machine = targetMachine || srcSel.value;
    if (!machine || !getJson) return null;
    busy = true; syncButtons(); say(`正在从 ${machine} 只读生成中心模板草稿…`);
    let r = null;
    try { r = await getJson('/api/fleet/import-template?machine=' + encodeURIComponent(machine)); }
    catch { r = { ok: false, msg: '请求失败' }; }
    busy = false;
    if (r && r.ok && r.policy) {
      fill(r.policy, r.hash || '');
      markDirty();
      dirtyEl.textContent = `未保存草稿（来自 ${machine}）`;
      renderImportReport(r);
      say(`${machine}：${r.msg || '已生成中心模板草稿（未保存、未下发）'}`);
      root.scrollIntoView({ block: 'nearest' });
    } else {
      say((r && r.msg) || '导入中心模板失败');
    }
    syncButtons();
    return r;
  }

  async function extractFromMachine() {
    const machine = cxExtractSel.value;
    if (!machine) return;
    busy = true; syncButtons(); say(`正在从 ${machine} 读取并剥离本机路径…`);
    const r = await post('export-review-policy', { machine });
    busy = false;
    if (r && r.ok && typeof r.text === 'string') {
      cxExtra.value = r.text;
      markDirty();
      say(`${machine}：${r.msg || '已提取通用审查规则'}（尚未保存，请核对后点「保存策略」）`);
    } else {
      say((r && r.msg) || '提取失败');
    }
    syncButtons();
  }

  async function savePolicy() {
    const c = collect();
    if (!c.ok) { say(c.msg); return null; }
    busy = true; syncButtons(); say('正在保存权限策略…');
    const r = await post('settings', { permissions: c.policy });
    busy = false;
    if (r && r.ok) {
      fill(r.permissionsPolicy || c.policy, r.permissionsHash || '');
      dirtyEl.textContent = '有未保存的改动';
      importBox.hidden = true;
      say('中心模板已保存（未自动下发，可先点「预览所有电脑改动」）');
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

  importBtn.addEventListener('click', () => importFromMachine(''));
  srcSel.addEventListener('change', syncButtons);
  cleanBtn.addEventListener('click', cleanSpecificsInForm);
  mnSel.addEventListener('change', () => { loadNotesFor(mnSel.value); syncButtons(); });
  tdTa.addEventListener('input', () => { mnDirty = true; mnMeta.textContent = '有未保存的改动'; });
  mnTa.addEventListener('input', () => { mnDirty = true; mnMeta.textContent = '有未保存的改动'; });
  mnSaveBtn.addEventListener('click', saveMachineNotes);
  cxExtractBtn.addEventListener('click', extractFromMachine);
  inspectBtn.addEventListener('click', () => {
    const target = srcSel.value || cxExtractSel.value || (latestMachines.find((m) => m.online && m.version && m.version.control) || {}).name || '';
    openPermissionsInspector({ machine: target, machines: latestMachines, getJson, onImport: (m) => importFromMachine(m) });
  });
  saveBtn.addEventListener('click', savePolicy);
  previewBtn.addEventListener('click', () => runSync('*', { dryRun: true, useFormPolicy: true }));
  syncAllBtn.addEventListener('click', () => runSync('*', { dryRun: false, useFormPolicy: dirty }));

  const fieldRow = (label, el) => h('label', { class: 'fleet-perm-row' }, h('span', { text: label }), el);
  const details = h('details', { class: 'fleet-perm-details' },
    h('summary', { text: '编辑统一基线与各 Harness 规则（Claude Code / Codex / Antigravity / Kiro / OpenCode）' }),
    cxPolicyList, cxRevList, cxSandboxList, agModeList, agPermList,
    h('fieldset', { class: 'fleet-perm-fs fleet-perm-unified' },
      h('legend', { text: '跨 Harness 统一规则（写一次，自动翻译到 5 家 CLI）' }),
      h('div', { class: 'fleet-perm-ugrid' },
        fieldRow('通用 shell allow（每行一条）', uShell),
        fieldRow('通用审查环境说明（不含本机路径）', uReview)),
      h('div', { class: 'fleet-perm-uchecks' },
        h('label', {}, uWebSearch, ' Claude 允许 WebSearch'),
        h('label', {}, uSyncOpenCode, ' 同时将统一基线写入 OpenCode permission')),
      uManagedNote),
    h('div', { class: 'fleet-perm-grid' },
      h('fieldset', { class: 'fleet-perm-fs' },
        h('legend', { text: 'Claude Code (~/.claude/settings.json)' }),
        fieldRow('工作区外读取（统一层启用时自动接管）', clBlockReads),
        fieldRow('autoMode.environment 策略', clEnvMode),
        fieldRow('额外 allow 规则', clAllow),
        fieldRow('额外 autoMode 环境说明', clAutoEnv)),
      h('fieldset', { class: 'fleet-perm-fs' },
        h('legend', { text: 'Codex (~/.codex/config.toml)' }),
        fieldRow('approval_policy（统一层启用时自动接管）', cxApproval),
        fieldRow('approvals_reviewer（统一层启用时自动接管）', cxReviewer),
        fieldRow('sandbox_mode（全平台顶层）', cxSandboxMode),
        fieldRow('[windows].sandbox', cxSandboxWin)),
      h('fieldset', { class: 'fleet-perm-fs fleet-perm-wide' },
        h('legend', { text: 'Codex [auto_review].extra_policy（跨机共享自动审查规则）' }),
        h('div', { class: 'fleet-perm-extract' },
          fieldRow('写入策略', cxExtraMode),
          h('div', { class: 'fleet-perm-row' },
            h('span', { text: '从在线主机提取去路径规则（只读，不落盘）' }),
            h('div', { class: 'fleet-perm-inline' }, cxExtractSel, cxExtractBtn))),
        h('div', { class: 'fleet-perm-row' },
          h('div', { class: 'fleet-perm-inline-head' }, h('span', { text: 'extra_policy 正文' }), cxExtraLen),
          cxExtra)),
      h('fieldset', { class: 'fleet-perm-fs' },
        h('legend', { text: 'Antigravity (~/.gemini/antigravity-cli/settings.json)' }),
        fieldRow('agentMode（统一层启用时自动接管）', agMode),
        fieldRow('toolPermission（统一层启用时自动接管）', agPerm),
        fieldRow('工作区外访问（统一层启用时自动接管）', agNonWs),
        fieldRow('额外 permissions.allow', agAllow)),
      h('fieldset', { class: 'fleet-perm-fs' },
        h('legend', { text: 'Kiro（已归档 · ~/.kiro/settings/permissions.yaml）' }),
        fieldRow('额外 shell allow', krShell)),
      h('fieldset', { class: 'fleet-perm-fs fleet-perm-wide' },
        h('legend', { text: 'OpenCode (~/.config/opencode/opencode.json)' }),
        fieldRow('额外 permission JSON（合并覆盖）', ocPerm))));

  const mnDetails = h('details', { class: 'fleet-perm-details fleet-perm-mn' },
    h('summary', { text: '各机专属配置（可信目录 + 环境说明，按机器独立保存，跳过 Kiro）' }),
    h('div', { class: 'fleet-perm-mn-top' },
      h('span', { text: '选择电脑' }),
      mnSel,
      mnMeta,
      mnSaveBtn),
    h('label', { class: 'fleet-perm-row' },
      h('span', { text: '本机可信目录（每行一个绝对路径或 ~；同步时自动放开 Claude Read/Edit/Write + additionalDirectories、Codex trust_level="trusted"、agy trustedWorkspaces，只增不删，跳过 Kiro）' }),
      tdTa),
    h('label', { class: 'fleet-perm-row' },
      h('span', { text: '该机专属环境说明（每行一条；以托管标记写入 Claude [machine] 与 Codex windose-machine-notes 区块，不动原有手写规则）' }),
      mnTa));

  root.append(
    h('div', { class: 'mcp-h' },
      h('b', { text: '权限中心模板（Permission Mode）' }),
      h('div', { class: 'fleet-perm-head-r' }, dirtyEl, hashEl)),
    summaryEl,
    h('p', { class: 'ghint', text: '「同步权限」下发的是这里已保存的中心模板（不会自动读取本机最新文件）。先选一台主力机导入草稿（自动去掉密钥和本机路径），审完点「保存为中心模板」再预览或下发；改动前自动备份到各机 ~/.ametyping/config-backups/permissions。' }),
    h('div', { class: 'fleet-perm-src' },
      h('span', { text: '中心模板来源' }),
      srcSel,
      importBtn),
    importBox,
    h('div', { class: 'fleet-perm-top' },
      h('label', { class: 'fleet-perm-auto' }, uEnabled, ' 启用跨 Harness 统一基线'),
      fieldRow('统一审批档位', uMode),
      fieldRow('工作区外读取', uReadOutside)),
    h('label', { class: 'fleet-perm-auto' }, autoChk, ' 上线或策略变更时自动同步到开启远程控制的电脑（默认关闭，需显式开启）'),
    details,
    mnDetails,
    h('div', { class: 'fleet-perm-acts' }, inspectBtn, cleanBtn, saveBtn, previewBtn, syncAllBtn),
    resBox
  );

  return {
    root,
    update(data, controllable) {
      canControl = !!(data && data.control);
      hasControllable = !!controllable;
      latestMachines = (data && Array.isArray(data.machines)) ? data.machines : [];
      const online = latestMachines.filter((m) => m.online && m.version && m.version.control);
      const syncHostSel = (el) => {
        const prev = el.value;
        el.replaceChildren(
          ...(online.length
            ? online.map((m) => h('option', { value: m.name, text: m.name }))
            : [h('option', { value: '', text: '无在线主机' })])
        );
        if (prev && online.some((m) => m.name === prev)) el.value = prev;
      };
      syncHostSel(srcSel);
      syncHostSel(cxExtractSel);
      mnMap.clear();
      tdMap.clear();
      for (const m of latestMachines) {
        mnMap.set(m.name, Array.isArray(m.permNotes) ? m.permNotes : []);
        tdMap.set(m.name, Array.isArray(m.trustedDirs) ? m.trustedDirs : []);
      }
      const allNames = latestMachines.map((m) => m.name);
      const prevMn = mnSel.value;
      mnSel.replaceChildren(
        ...(allNames.length
          ? allNames.map((n) => {
            const dc = (tdMap.get(n) || []).length;
            const nc = (mnMap.get(n) || []).length;
            const tag = dc || nc ? `（${[dc ? `目录${dc}` : '', nc ? `说明${nc}` : ''].filter(Boolean).join('/')}）` : '';
            return h('option', { value: n, text: n + tag });
          })
          : [h('option', { value: '', text: '无已登记电脑' })])
      );
      if (prevMn && allNames.includes(prevMn)) mnSel.value = prevMn;
      if (mnSel.value && (!mnDirty || mnLoadedMachine !== mnSel.value)) loadNotesFor(mnSel.value);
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
    inspect(machine) {
      return openPermissionsInspector({ machine, machines: latestMachines, getJson, onImport: (m) => importFromMachine(m) });
    },
    setDetailsOpen(open) {
      details.open = !!open;
    },
    setNotesOpen(open) {
      mnDetails.open = !!open;
    },
  };
}

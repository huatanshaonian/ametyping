import { h } from '../util.js';
import * as net from '../net.js';
import * as sound from '../sound.js';
import { renderGitDiff } from './diff-view.js';
const scopes = { global: '共享全局', machine: '机器', project: '项目' };
const categories = {
  duplicate: '去重合并',
  conflict: '冲突核对',
  scope: '归属调整',
  split: '逐条拆分',
  rewrite: '整理表述',
  defensive: '过度防御修正',
  expression: '生硬/奇怪表达润色',
  outdated: '过时/待更新核对',
  tier: '层级归类调整',
};
function categoryLabel(group, snapshotItems = null) {
  const cat = group && group.category;
  if (cat !== 'tier') return categories[cat] || cat || '';
  const ops = Array.isArray(group && group.operations) ? group.operations.filter(o => o && o.action !== 'disable') : [];
  if (!ops.length) return categories.tier;
  if (ops.every(o => o.action === 'create')) {
    const tiers = new Set(ops.map(o => (o.tier === 'rule' ? 'rule' : 'wiki')));
    if (tiers.size === 1) return tiers.has('rule') ? '新增 L0 规则' : '新增 L2 百科';
    return '新增分层记忆';
  }
  const transitions = new Set();
  for (const o of ops) {
    if (o.action !== 'update') continue;
    const snap = o.before || (Array.isArray(snapshotItems) ? snapshotItems.find(x => x.label === o.target) : null);
    const from = (snap && snap.tier) || 'rule';
    const to = (o.tier === 'rule' || o.tier === 'wiki') ? o.tier : from;
    if (from !== to) transitions.add(`${from}->${to}`);
  }
  if (transitions.size === 1) {
    if (transitions.has('rule->wiki')) return '层级调整（rule→wiki）';
    if (transitions.has('wiki->rule')) return '层级调整（wiki→rule）';
  }
  return categories.tier;
}
const statuses = { running: '分析中', ready: '待审阅', failed: '失败', applied: '已应用', discarded: '已丢弃' };
const EFFORT = { low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高', ultra: '极高' };
const GROUP = { claude: 'Claude', codex: 'OpenAI（Codex）', magpie: 'Magpie' };
const button = (text, onclick, cls = '') => h('button', { class: 'btn' + (cls ? ' ' + cls : ''), type: 'button', text, onclick });
export function createReviewPanel({ refs, clearSelection = null, get, notify, applied, initialReviewId = null }) {
  let dead = false, timer = null, ai = null, currentReviewId = null, wasQueueBusy = false;
  let lastQueueSig = '', lastHistorySig = '', queueStatusEl = null, queueDeferredBar = null, queueSweepBtn = null;
  const root = h('div', { class: 'knowledge-review' }), report = h('div', { class: 'knowledge-report-area' }), history = h('div', { class: 'knowledge-history-card knowledge-card' });
  const selBanner = h('div', { class: 'knowledge-banner knowledge-sel-banner' });
  const instructions = h('textarea', { class: 'field knowledge-instruction', placeholder: '例如：把长文拆成一事一条；找出不同电脑上的重复与矛盾；保留日期和证据。' });
  const apiOnly = h('input', { type: 'checkbox', checked: true });
  const model = h('select', { class: 'field', title: '记忆智能整理模型（与控制面板同步）' });
  const effort = h('select', { class: 'field', style: 'max-width:135px', title: '推理强度（与控制面板同步）' });
  const route = h('p', { class: 'ghint' });
  const run = button('智能整理所选', start, 'go');
  const send = async (p, d) => {
    const r = await net.post('/api/knowledge/' + p, d);
    if (!r.ok) throw Error(r.msg || '操作失败');
    return r.item;
  };
  // New project IDs proposed by the review are only registered after the user explicitly confirms each one.
  const applyReview = async (payload) => {
    try { return await send('review/apply', payload); }
    catch (e) {
      const prefix = '需要确认新项目：';
      if (!String(e.message).startsWith(prefix)) throw e;
      const ids = e.message.slice(prefix.length).split(',').map(s => s.trim()).filter(Boolean);
      const approved = [];
      for (const pid of ids) {
        if (confirm(`方案要把记忆归入尚未登记的项目「${pid}」。\n确认登记该项目吗？\n（登记后请在“项目映射”里为各机器补充目录，否则不会下发到工作区）`)) approved.push(pid);
      }
      if (approved.length !== ids.length) throw Error('未确认全部新项目，方案未应用；可把对应条目改到已登记项目后再应用');
      return await send('review/apply', { ...payload, approveProjects: approved });
    }
  };
  const nameOf = (slug, api = '') => {
    if (!ai?.models) return slug || '';
    const m = ai.models.find(x => x.slug === (api ? `api:${api}:${slug}` : slug)) || ai.models.find(x => x.slug === slug) || ai.models.find(x => x.provider === 'magpie' && x.model === slug);
    return (m && m.name) || slug || '';
  };
  function fillModels(init = false) {
    if (!ai) return;
    const memTask = ai.tasks?.find(t => t.id === 'memory');
    if (apiOnly.checked) {
      const current = model.value || memTask?.set?.model || '';
      const list = ai.models.filter(m => m.provider === 'claude' || m.provider === 'magpie');
      const groups = [['claude', 'Claude'], ['magpie', 'Magpie']].map(([p, lbl]) => [lbl, list.filter(m => m.provider === p)]).filter(([, ms]) => ms.length);
      if (groups.length > 1) {
        model.replaceChildren(...groups.map(([lbl, ms]) => h('optgroup', { label: lbl }, ...ms.map(m => h('option', { value: m.slug, text: m.name, title: m.note || '' })))));
      } else {
        model.replaceChildren(...list.map(m => h('option', { value: m.slug, text: m.name, title: m.note || '' })));
      }
      if (list.some(m => m.slug === current)) model.value = current;
    } else {
      const current = init ? (memTask?.set?.model || '') : model.value;
      const defSlug = ai.default?.model || ai.fallbackModel || '';
      const groups = Object.keys(GROUP).map(p => [p, ai.models.filter(m => m.provider === p)]).filter(([, ms]) => ms.length);
      model.replaceChildren(
        h('option', { value: '', text: `跟随控制面板默认（${nameOf(defSlug)}）` }),
        ...groups.map(([p, ms]) => h('optgroup', { label: GROUP[p] }, ...ms.map(m => h('option', { value: m.slug, text: m.name, title: m.note || '' }))))
      );
      if (!current || ai.models.some(m => m.slug === current)) model.value = current;
    }
    const effTargetSlug = model.value || ai.default?.model || ai.fallbackModel || '';
    const mObj = ai.models.find(x => x.slug === effTargetSlug);
    const effList = mObj ? (mObj.efforts || []) : [...new Set(ai.models.flatMap(x => x.efforts || []))];
    const keepEff = init ? (memTask?.set?.effort || '') : (effort.value || memTask?.set?.effort || '');
    effort.replaceChildren(
      h('option', { value: '', text: mObj && mObj.defaultEffort ? `默认强度（${EFFORT[mObj.defaultEffort] || mObj.defaultEffort}）` : (mObj && !effList.length ? '（不分强度）' : '默认强度') }),
      ...effList.map(e => h('option', { value: e, text: `${EFFORT[e] || e}（${e}）` }))
    );
    effort.value = effList.includes(keepEff) ? keepEff : '';
    effort.disabled = !!(mObj && !effList.length);
    const selected = ai.models.find(m => m.slug === model.value);
    const isMagpie = selected?.provider === 'magpie';
    run.disabled = !ai.models.length || (apiOnly.checked && !isMagpie && !ai.api?.has && !selected?.api);
    const u = memTask?.uses;
    const usesStr = u ? `当前生效模型：${nameOf(u.model, u.api)} · ${u.effort ? (EFFORT[u.effort] || u.effort) : '默认强度'}${u.backup ? '；出错时改用 ' + nameOf(u.backup.model, u.backup.api) : ''}。` : '';
    route.textContent = apiOnly.checked
      ? (isMagpie ? '直接调用群晖上的 Magpie 网关 API，沿用网关的账号与路由；失败时不会切换到 CLI。' : selected?.api ? '直接调用 NAS 上的 ' + selected.api + ' API 入口，沿用该入口的模型、密钥和网络；失败时不会切换到 CLI。' : ai.api?.has ? '通过已配置的 Claude API 分析，失败时不会切换到 CLI。' : '尚未配置 Claude API 密钥，请取消勾选「仅使用 API」以使用控制面板模型，或选择 Magpie 模型。')
      : `${usesStr}（与「控制面板 → AI 模型 → 记忆智能整理」双向同步，支持 Magpie、Codex、Claude API 与 CLI）`;
  }
  async function syncTaskSetting() {
    if (!ai) return;
    fillModels(false);
    try {
      const r = await net.post('/api/ai/set', { tasks: { memory: { model: model.value, effort: effort.value } } });
      if (!dead && r.ok && r.tasks) { ai = r; fillModels(false); }
    } catch {}
  }
  apiOnly.addEventListener('change', () => fillModels(false));
  model.addEventListener('change', syncTaskSetting);
  effort.addEventListener('change', syncTaskSetting);
  async function loadModels() {
    try {
      const r = await fetch('/api/ai', { cache: 'no-store' });
      const d = await r.json();
      if (!dead && d.models) {
        ai = d;
        const memTask = ai.tasks?.find(t => t.id === 'memory');
        const configuredSlug = memTask?.set?.model || ai.default?.model || '';
        const configuredNonClaude = configuredSlug && !/^(claude-|opus$|sonnet$|haiku$|fable$|api:)/.test(configuredSlug);
        const hasDirectClaudeApi = !!(ai.api?.has || configuredSlug.startsWith('api:'));
        if (!hasDirectClaudeApi || configuredNonClaude) {
          apiOnly.checked = false;
        }
        fillModels(true);
      }
    } catch { if (!dead) route.textContent = '无法读取 AI 设置，请先配置 AI 模型。'; }
  }
  function renderSelBanner() {
    const curRefs = refs();
    if (curRefs.length) {
      const memCount = curRefs.filter(x => x.kind === 'memory').length;
      const obsCount = curRefs.filter(x => x.kind === 'observed').length;
      if (obsCount > 0 && !instructions.value) {
        instructions.value = '提取所选来源中有价值的通用规范、偏好、本机环境路径与项目规则，与现有记忆比对去重；将混杂长文拆成一事一条，指出冲突项供人工裁决。';
      }
      selBanner.style.borderLeftColor = '#15996b';
      selBanner.style.background = '#eefaf4';
      selBanner.replaceChildren(
        h('span', { text: `📌 已勾选 ${curRefs.length} 项（记忆 ${memCount} 条、来源 ${obsCount} 份），填写下方整理要求后点「智能整理所选」即可。` }),
        ...(clearSelection ? [button('清空已选', () => { clearSelection(); renderSelBanner(); notify('已清空当前勾选内容'); })] : [])
      );
    } else {
      selBanner.style.borderLeftColor = '';
      selBanner.style.background = '';
      selBanner.replaceChildren(
        h('span', { text: '💡 当前未勾选特定条目：可直接点下方「增量自动审阅」处理新采集来源，或点「📅 月度记忆体检」检查全部启用记忆；如需单独整理某台机器来源，可在「记忆来源」页点「整理该机器来源」。' })
      );
    }
  }
  async function start() {
    try {
      if (!refs().length) throw Error('请先在记忆列表或来源列表勾选内容');
      run.disabled = true;
      const setting = await net.post('/api/ai/set', { tasks: { memory: { model: model.value, effort: effort.value } } });
      if (!setting.ok) throw Error(setting.msg || '无法保存模型选择');
      const result = await send('review/start', { refs: refs(), instruction: instructions.value, apiOnly: apiOnly.checked });
      if (dead) return;
      notify('正在分析所选记忆；尚未修改或发布记忆');
      await show(result.id);
    } catch (e) { if (!dead) notify(e.message, true); }
    finally { if (!dead) fillModels(false); }
  }
  function difference(a, b) {
    const other = new Set(b.split('\n').map(s => s.trim()));
    return h('pre', { class: 'knowledge-diff' }, ...a.split('\n').map(line => h('span', {
      class: other.has(line.trim()) ? '' : 'knowledge-diff-only', text: line + '\n',
    })));
  }
  async function align() {
    try {
      const d = await send('align', { refs: refs() });
      if (dead) return;
      const box = h('div', { class: 'knowledge-card' },
        h('h3', { class: 'knowledge-section-title', text: '逐条对照 (2-gram 与语义向量相似度)' }),
        h('p', { class: 'ghint', text: '高亮表示另一条中没有的原文行；相似度（含向量语义预筛）只用于找线索，不代表事实相同或矛盾。' }));
      for (const p of d.pairs) {
        const a = d.items.find(x => x.label === p.left), b = d.items.find(x => x.label === p.right);
        const simLabel = p.kind === 'semantic' ? `语义相似度 ${p.score}%` : (p.semanticScore ? `相似度 ${p.score}%（语义 ${p.semanticScore}%）` : `相似度 ${p.score}%`);
        box.append(h('details', { class: 'knowledge-version-item', open: true }, h('summary', { text: `${a.name} ↔ ${b.name} · ${simLabel} · ${p.note}` }),
          h('div', { class: 'knowledge-columns' }, h('div', {}, h('b', { text: a.source }), difference(a.body, b.body)), h('div', {}, h('b', { text: b.source }), difference(b.body, a.body)))));
      }
      if (!d.pairs.length) box.append(h('p', { text: '没有发现正文重复或明显文字相似的条目，仍可逐条核对或调用智能整理。' }));
      box.append(h('div', { class: 'knowledge-columns' }, ...d.items.map(x => h('details', { class: 'knowledge-version-item' },
        h('summary', { text: x.label + ' · ' + x.name + ' · ' + scopes[x.scope] + (x.owner ? ' / ' + x.owner : '') }), h('small', { text: x.source }), h('pre', { text: x.body })))));
      const published = d.items.filter(x => x.kind === 'memory');
      if (published.length) {
        const label = x => x.name + ' · ' + scopes[x.scope] + (x.owner ? ' / ' + x.owner : '');
        const target = h('select', { class: 'field', title: '更新哪条已发布记忆' }, ...published.map(x => h('option', { value: x.label, text: label(x) })));
        const source = h('select', { class: 'field', title: '参考哪条来源' }, ...d.items.map(x => h('option', { value: x.label, text: label(x) })));
        const body = h('textarea', { class: 'field knowledge-body' });
        body.value = published[0].body;
        target.addEventListener('change', () => { body.value = d.items.find(x => x.label === target.value).body; });
        box.append(h('h3', { class: 'knowledge-section-title', text: '手动对齐合并' }), h('p', { class: 'ghint', text: '选择目标，编辑合并后的正文，再生成待审阅方案。保存方案不会立即发布。' }),
          h('div', { class: 'knowledge-toolbar' }, target, source, button('填入来源正文', () => { body.value = d.items.find(x => x.label === source.value).body; })), body,
          button('生成手动对齐方案', async () => {
            try {
              const x = d.items.find(x => x.label === target.value);
              const r = await send('review/manual', { refs: d.items.map(x => x.ref), groups: [{ title: '对齐 ' + x.name, category: 'rewrite', reason: '用户核对后编辑的合并正文',
                operations: [{ action: 'update', target: x.label, scope: x.scope, owner: x.owner, name: x.name, body: body.value }] }] });
              await show(r.id);
            } catch (e) { notify(e.message, true); }
          }, 'go'));
      }
      report.replaceChildren(box);
    } catch (e) { if (!dead) notify(e.message, true); }
  }
  async function show(id) {
    clearTimeout(timer);
    currentReviewId = id;
    try {
      const r = (await get('/review?id=' + encodeURIComponent(id))).item;
      if (dead || !r) return;
      const kindBadge = r.kind === 'monthly' ? '📅 月度记忆体检（需手动确认）' : r.kind === 'suspect' ? '⚠️ 标黄修订' : r.kind === 'verify' ? '🔍 只读 Agent 实测核查' : r.kind === 'auto' ? '⚡ 每日增量审阅待裁决' : r.kind === 'ai' ? '🤖 智能整理方案' : '✏️ 手动对齐方案';
      const box = h('div', { class: 'knowledge-card' },
        h('div', { class: 'knowledge-card-head' },
          h('h3', { class: 'knowledge-section-title', text: `${kindBadge} · ${statuses[r.status] || r.status}` }),
          h('small', { class: 'ghint', text: new Date(r.created).toLocaleString() })));
      if (r.status === 'running') {
        box.append(h('p', { text: '模型正在分析，离开页面不会丢失任务，稍后可在方案历史中查看。' }));
        report.replaceChildren(box);
        timer = setTimeout(() => show(id), 1500);
        return;
      }
      if (r.error) box.append(h('p', { class: 'ghint bad', text: r.error }));
      if (r.newProjects?.length) box.append(h('p', { class: 'knowledge-banner', text: `📁 方案提议了尚未登记的新项目：${r.newProjects.join('、')}。应用相关分组时会逐个请你确认是否登记。` }));
      if (r.status === 'ready') notify('方案已就绪：可直接修改下方内容、追加手动修改，再单组或勾选批量应用');
      else if (r.status === 'failed') notify(r.error || '分析失败，请检查模型和 API 设置', true);
      if (r.result.summary) box.append(h('p', { class: 'knowledge-banner', text: r.result.summary }));
      if (r.status === 'ready') {
        box.append(h('p', { class: 'ghint', text: '✏️ 提示：你可以直接在下方修改任意条目的范围、归属、名称与正文，或点击「+ 追加手动修改」补充你的修改，然后点「确认并应用本组」或勾选后批量点「应用勾选分组」。' }));
      }
      const chosen = [], edits = [];
      const memoryItems = (r.snapshot?.items || []).filter(x => x.kind === 'memory');
      for (const [gi, group] of (r.result.groups || []).entries()) {
        const pick = h('input', { type: 'checkbox', disabled: r.status !== 'ready' });
        chosen.push({ pick, gi });
        const opsContainer = h('div', { class: 'knowledge-ops-list' });
        const groupEdits = [];
        const renderOp = (op, oi, isAdded = false) => {
          const before = (r.snapshot?.items || []).find(x => x.label === op.target);
          const actionSel = h('select', { class: 'field', style: 'max-width:110px', title: '操作类型' },
            h('option', { value: 'create', text: '新增记忆' }),
            ...(memoryItems.length ? [h('option', { value: 'update', text: '修改记忆' }), h('option', { value: 'disable', text: '停用记忆' })] : []));
          actionSel.value = op.action || 'create';
          const targetSel = h('select', { class: 'field', style: 'max-width:190px', title: '目标记忆' },
            h('option', { value: '', text: '（新增条目无需选择目标）' }),
            ...memoryItems.map(x => h('option', { value: x.label, text: x.label + ' · ' + x.name })));
          targetSel.value = op.target || '';
          const scope = h('select', { class: 'field', style: 'max-width:120px' }, ...Object.entries(scopes).map(([value, text]) => h('option', { value, text })));
          scope.value = op.scope || 'global';
          const initTier = op.action === 'create'
            ? (op.tier === 'rule' ? 'rule' : 'wiki')
            : ((op.tier === 'rule' || op.tier === 'wiki') ? op.tier : ((before && before.tier === 'wiki') ? 'wiki' : 'rule'));
          const tier = h('select', { class: 'field', style: 'max-width:145px', title: '记忆层级（L0 静态加载 / L2 按需检索）' },
            h('option', { value: 'rule', text: 'L0 铁律 (rule)' }),
            h('option', { value: 'wiki', text: 'L2 百科 (wiki)' }));
          tier.value = initTier;
          const owner = h('input', { class: 'field', value: op.owner || '', placeholder: '归属（共享全局留空）' });
          const name = h('input', { class: 'field', value: op.name || '', placeholder: '记忆名称' });
          const body = h('textarea', { class: 'field knowledge-body' });
          body.value = op.body || '';
          const syncLock = () => {
            const locked = r.status !== 'ready' || actionSel.value === 'disable';
            for (const x of [scope, tier, owner, name, body]) x.disabled = locked;
            actionSel.disabled = r.status !== 'ready';
            targetSel.disabled = r.status !== 'ready' || actionSel.value === 'create';
            if (actionSel.value === 'create') targetSel.value = '';
            else if (!targetSel.value && memoryItems[0]) {
              targetSel.value = memoryItems[0].label;
              const m = memoryItems[0];
              scope.value = m.scope; owner.value = m.owner || ''; name.value = m.name;
              tier.value = m.tier === 'wiki' ? 'wiki' : 'rule';
              if (!body.value) body.value = m.body;
            }
          };
          actionSel.addEventListener('change', syncLock);
          targetSel.addEventListener('change', () => {
            const m = memoryItems.find(x => x.label === targetSel.value);
            if (m) {
              scope.value = m.scope; owner.value = m.owner || ''; name.value = m.name;
              tier.value = m.tier === 'wiki' ? 'wiki' : 'rule';
              if (actionSel.value === 'disable') body.value = m.body;
            }
          });
          syncLock();
          const entry = { gi, oi, action: actionSel, target: targetSel, scope, tier, owner, name, body };
          edits.push(entry);
          groupEdits.push(entry);
          const opDiffWrap = h('div', { class: 'git-diff-live-wrap' });
          const opTierWrap = h('div');
          const nmTier = (t) => (t === 'rule' ? 'rule（L0，每次对话加载）' : t === 'wiki' ? 'wiki（L2，按需检索）' : t === 'brief' ? 'brief（L1 简报）' : t);
          const refreshOpTierLine = () => {
            const act = actionSel.value;
            const curBefore = act === 'create' ? null : memoryItems.find(x => x.label === targetSel.value) || before;
            const from = curBefore ? (curBefore.tier || 'rule') : '';
            const to = tier.value;
            opTierWrap.replaceChildren(...(act !== 'disable' && to && (act === 'create' || from !== to)
              ? [h('div', { class: 'knowledge-banner', style: 'margin:4px 0', text: act === 'create' ? `层级：${nmTier(to)}` : `层级：${nmTier(from)} → ${nmTier(to)}` })]
              : []));
          };
          const refreshOpDiff = () => {
            const act = actionSel.value;
            const curBefore = act === 'create' ? null : memoryItems.find(x => x.label === targetSel.value) || before;
            const beforeBody = curBefore ? curBefore.body : '';
            opDiffWrap.replaceChildren(
              renderGitDiff(beforeBody, body.value, {
                mode: act === 'create' ? 'create' : act === 'disable' ? 'disable' : 'update',
                title: act === 'create' ? '新增内容预览' : act === 'disable' ? '将停用的原记忆' : `修改对比（v${curBefore?.ref?.revision ?? '?'} → 修订稿）`,
              })
            );
            refreshOpTierLine();
          };
          body.addEventListener('input', refreshOpDiff);
          actionSel.addEventListener('change', refreshOpDiff);
          targetSel.addEventListener('change', refreshOpDiff);
          tier.addEventListener('change', refreshOpTierLine);
          refreshOpDiff();
          const opBox = h('div', { class: 'knowledge-op-item' },
            h('div', { class: 'knowledge-card-head' },
              h('b', { text: (isAdded ? '➕ 手动追加操作：' : ({ create: '新增', update: '修改', disable: '停用' })[op.action] + '：') + (op.name || '新条目') }),
              isAdded && r.status === 'ready' ? button('移除此项', () => {
                const idx = edits.indexOf(entry); if (idx >= 0) edits.splice(idx, 1);
                const gIdx = groupEdits.indexOf(entry); if (gIdx >= 0) groupEdits.splice(gIdx, 1);
                opBox.remove();
              }) : null
            ),
            opTierWrap,
            opDiffWrap,
            h('details', { class: 'knowledge-version-item' },
              h('summary', { text: '微调字段与正文' }),
              h('div', { class: 'knowledge-toolbar' }, actionSel, targetSel, scope, tier, owner, name),
              body));
          opsContainer.append(opBox);
        };
        for (const [oi, op] of group.operations.entries()) renderOp(op, oi, false);
        const groupBar = h('div', { class: 'capi-btns' });
        const groupErr = h('p', { class: 'gnote bad' });
        if (r.status === 'ready') {
          const applyBtn = button('确认并应用本组（含手动修改）', async () => {
            groupErr.textContent = '';
            applyBtn.disabled = true;
            try {
              const ops = groupEdits.map(x => ({
                action: x.action.value, target: x.action.value === 'create' ? '' : x.target.value,
                scope: x.scope.value, owner: x.scope.value === 'global' ? '' : x.owner.value.trim(),
                ...(x.action.value !== 'disable' ? { tier: x.tier.value } : {}),
                name: x.name.value.trim(), body: x.body.value,
              }));
              const res = await applyReview({ id, groups: [gi], groupOperations: { [gi]: ops }, keepUnselected: true });
              if (!dead) {
                notify('本组修改已应用并同步；' + (res.remainingId ? '其余未处理分组已保留在当前方案中' : '全部待办组已处理完毕'));
                await applied();
                if (res.remainingId) await show(res.remainingId);
              }
            } catch (e) {
              groupErr.textContent = '⚠️ ' + e.message;
              notify(e.message, true);
            } finally {
              applyBtn.disabled = false;
            }
          }, 'go');
          const ignoreBtn = button('忽略本组', async () => {
            groupErr.textContent = '';
            ignoreBtn.disabled = true;
            try {
              const res = await send('review/ignore-group', { id, group: gi });
              if (!dead) {
                notify(res.remaining ? `已忽略该分组，剩余 ${res.remaining} 组待处理` : '已忽略最后一组的方案');
                await applied();
                if (res.remaining) await show(id);
              }
            } catch (e) {
              groupErr.textContent = '⚠️ ' + e.message;
              notify(e.message, true);
            } finally {
              ignoreBtn.disabled = false;
            }
          });
          groupBar.append(
            button('+ 在本组追加手动修改', () => {
              const defTarget = memoryItems[0];
              renderOp({
                action: defTarget ? 'update' : 'create',
                target: defTarget ? defTarget.label : '',
                scope: defTarget ? defTarget.scope : 'global',
                owner: defTarget ? (defTarget.owner || '') : '',
                name: defTarget ? defTarget.name : '',
                body: defTarget ? defTarget.body : '',
              }, groupEdits.length, true);
              pick.checked = true;
            }),
            applyBtn,
            ignoreBtn
          );
        }
        const catBadgeCls = ['conflict', 'defensive', 'outdated'].includes(group.category) ? 'scope-project' : 'scope-global';
        const card = h('section', { class: 'knowledge-proposal' },
          h('label', { class: 'knowledge-proposal-title' }, pick,
            h('span', { class: 'knowledge-badge ' + catBadgeCls, text: categoryLabel(group, r.snapshot?.items) }),
            h('b', { text: group.title + (r.status === 'applied' ? (r.appliedGroups.includes(gi) ? '（已应用）' : '（未选择）') : '') })),
          h('p', { class: 'ghint', text: group.reason }),
          opsContainer,
          groupBar,
          groupErr);
        box.append(card);
      }
      const actBar = h('div', { class: 'capi-btns' });
      const actErr = h('p', { class: 'gnote bad' });
      if (r.status === 'ready') {
        box.append(h('p', { class: 'ghint', text: '勾选完整分组后应用。拆分组中的新增和停用会一起提交；原记忆或来源更新后，需重新分析。' }));
        const batchBtn = button('应用勾选分组', async () => {
          actErr.textContent = '';
          batchBtn.disabled = true;
          try {
            const groups = chosen.filter(x => x.pick.checked).map(x => x.gi);
            const groupOperations = {};
            for (const gIdx of groups) {
              groupOperations[gIdx] = edits.filter(x => x.gi === gIdx).map(x => ({
                action: x.action.value, target: x.action.value === 'create' ? '' : x.target.value,
                scope: x.scope.value, owner: x.scope.value === 'global' ? '' : x.owner.value.trim(),
                ...(x.action.value !== 'disable' ? { tier: x.tier.value } : {}),
                name: x.name.value.trim(), body: x.body.value,
              }));
            }
            await applyReview({
              id, groups, groupOperations,
              edits: edits.filter(x => groups.includes(x.gi) && x.oi < (r.result.groups[x.gi]?.operations?.length || 0)).map(x => ({
                group: x.gi, operation: x.oi, action: x.action.value, target: x.action.value === 'create' ? '' : x.target.value,
                scope: x.scope.value, owner: x.scope.value === 'global' ? '' : x.owner.value.trim(),
                ...(x.action.value !== 'disable' ? { tier: x.tier.value } : {}),
                name: x.name.value, body: x.body.value,
              })),
            });
            if (!dead) { notify('所选方案已应用并发布，修订历史已保留'); await applied(); }
          } catch (e) {
            actErr.textContent = '⚠️ ' + e.message;
            notify(e.message, true);
          } finally {
            batchBtn.disabled = false;
          }
        }, 'go');
        actBar.append(
          button('全选所有分组', () => { for (const x of chosen) x.pick.checked = true; }),
          button('取消全选分组', () => { for (const x of chosen) x.pick.checked = false; }),
          batchBtn);
      }
      if (['ready', 'failed'].includes(r.status)) actBar.append(button('丢弃此方案', async () => {
        actErr.textContent = '';
        try { await send('review/discard', { id }); await applied(); await show(id); }
        catch (e) { actErr.textContent = '⚠️ ' + e.message; notify(e.message, true); }
      }));
      if (actBar.childNodes.length) box.append(actBar, actErr);
      report.replaceChildren(box);
      report.scrollIntoView({ block: 'start' });
      await loadHistory(false);
    } catch (e) { if (!dead) notify(e.message, true); }
  }
  const kindLbl = k => k === 'monthly' ? '📅 月度体检' : k === 'suspect' ? '⚠️ 标黄修订' : k === 'verify' ? '🔍 只读核实' : k === 'auto' ? '⚡ 增量审阅' : k === 'rebase' ? '🔄 自动重对齐' : k === 'ai' ? '智能整理' : '手动对齐';

  function isUserEditingQueue() {
    if (!report) return false;
    if (report.querySelector('details.knowledge-op-edit[open]')) return true;
    const active = document.activeElement;
    if (active && report.contains(active) && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) return true;
    if (report.querySelector('[data-dirty="1"]')) return true;
    return false;
  }

  function queueSignature(q, ap) {
    const props = (q.proposals || []).map(p => [
      p.key,
      p.updated || 0,
      p.stale ? 1 : 0,
      p.rebasing ? 1 : 0,
      p.verifying ? 1 : 0,
      p.title || '',
      (p.operations || []).map(o => `${o.action}:${o.target || ''}:${o.name || ''}:${(o.body || '').length}:${o.before?.currentRev ?? ''}`).join('|'),
    ].join('#')).join(';');
    const approvals = (ap?.items || []).slice(0, 15).map(a => `${a.id}:${a.rolledBack ? 1 : 0}`).join(',');
    const gitTop = (ap?.gitLog || [])[0]?.sha || '';
    return `${props}||${approvals}||${gitTop}||${q.autoApproveEnabled ? 1 : 0}`;
  }

  function queueBusyText(q, ap) {
    const busy = Boolean(q.running || q.rebasing || q.sweeping || q.verifying);
    if (!busy) return '仅展示需人工确认的提案；低风险项可交由独立审批官自动放行，所有变更可一键回滚。';
    const parts = [];
    if (q.running) {
      const kindName = { monthly: '全量体检', auto: '增量审阅', ai: '智能整理', suspect: '标黄修订' };
      const details = (q.runningDetail || []).map((d) => {
        const mins = Math.max(0, Math.round((Date.now() - (d.started || Date.now())) / 60000));
        const batch = d.batch && d.batch.total > 1 ? ` 第 ${d.batch.index + 1}/${d.batch.total} 批` : '';
        return `${kindName[d.kind] || '分析'}${batch}（${d.items} 条，已 ${mins} 分钟）`;
      });
      parts.push(details.length ? details.join('、') : `分析 ${q.running}`);
    }
    if (q.rebasing) parts.push(`重对齐 ${q.rebasing}`);
    if (q.verifying) parts.push(`只读核实 ${q.verifying}`);
    if (q.sweeping || ap?.sweeping) parts.push('自动过筛中');
    return `后台处理中（${parts.join(' · ')}）…`;
  }

  async function loadQueue({ fromPoll = false, force = false } = {}) {
    try {
      const [q, ap] = await Promise.all([
        get('/review/queue'),
        get('/auto-approvals').catch(() => ({ enabled: false, sweeping: false, items: [], gitLog: [] })),
      ]);
      if (dead) return;
      if (fromPoll && currentReviewId !== null) return;
      currentReviewId = null;

      const sig = queueSignature(q, ap);
      const isBusy = Boolean(q.running || q.rebasing || q.sweeping || q.verifying);
      const scheduleNext = () => {
        clearTimeout(timer);
        if (wasQueueBusy && !isBusy) {
          sound.play('tada');
          notify('记忆体检 / 只读核实 / 自动对齐过筛已完成');
        }
        wasQueueBusy = isBusy;
        if (isBusy) {
          timer = setTimeout(() => { if (!dead && currentReviewId === null) loadQueue({ fromPoll: true }); }, 2500);
        }
      };

      // Poll fast-path: keep existing DOM intact when queue data hasn't changed,
      // or when the user is actively expanding/editing a proposal.
      if (fromPoll && !force && report.childNodes.length) {
        if (queueStatusEl) queueStatusEl.textContent = queueBusyText(q, ap);
        if (queueSweepBtn) {
          const sw = Boolean(q.sweeping || ap.sweeping);
          queueSweepBtn.textContent = sw ? '🤖 正在对齐与过筛…' : '🤖 自动对齐并过筛队列';
          queueSweepBtn.disabled = !!(sw || !q.proposals.length);
        }
        if (sig === lastQueueSig) {
          scheduleNext();
          return;
        }
        if (isUserEditingQueue()) {
          if (queueDeferredBar) {
            queueDeferredBar.style.display = 'flex';
          }
          scheduleNext();
          return;
        }
      }

      lastQueueSig = sig;
      const box = h('div', { class: 'knowledge-card' });
      const autoChk = h('input', { type: 'checkbox', checked: !!(q.autoApproveEnabled ?? ap.enabled) });
      autoChk.addEventListener('change', async () => {
        try {
          await send('review/auto-approve-config', { enabled: autoChk.checked });
          notify(autoChk.checked ? '已开启低风险自动审批（独立审批角色复核润色/整理/无损去重，留痕可一键回滚）' : '已关闭自动审批，恢复全人工确认');
        } catch (e) {
          autoChk.checked = !autoChk.checked;
          notify(e.message, true);
        }
      });
      const sweepBtn = button(q.sweeping || ap.sweeping ? '🤖 正在对齐与过筛…' : '🤖 自动对齐并过筛队列', async () => {
        sweepBtn.disabled = true;
        sweepBtn.textContent = '🤖 正在对齐与过筛…';
        try {
          const r = await send('review/sweep-approve', { apiOnly: apiOnly.checked });
          if (!dead) {
            notify(r.skipped ? '自动审批助手正在运行中，请稍候…' : '已启动自动对齐过时草案 + 独立审批官过筛（仅冲突与防御规则留给人工）…');
            await loadQueue({ force: true });
          }
        } catch (e) {
          notify(e.message, true);
          sweepBtn.disabled = false;
          sweepBtn.textContent = '🤖 自动对齐并过筛队列';
        }
      });
      sweepBtn.disabled = !!(q.sweeping || ap.sweeping || !q.proposals.length);
      queueSweepBtn = sweepBtn;

      queueStatusEl = h('small', { class: 'ghint', text: queueBusyText(q, ap) });
      queueDeferredBar = h('div', { class: 'knowledge-banner', style: 'display:none;align-items:center;justify-content:space-between;border-left-color:#15996b;background:#eefaf4;margin-bottom:8px' },
        h('span', { text: '🔔 后台队列已有新变化（检测到你正在展开或编辑记忆，已暂停自动刷新以防丢失修改）' }),
        button('立即刷新队列', () => loadQueue({ force: true }), 'go')
      );

      const verifyBatchBtn = button(q.verifying ? '🔍 正在只读核实…' : '🔍 核实模糊记忆', async () => {
        verifyBatchBtn.disabled = true;
        verifyBatchBtn.textContent = '🔍 正在只读核实…';
        try {
          const r = await send('verify/auto', {});
          if (!dead) {
            if (r.skipped) {
              const dup = r.skippedDuplicate ? `，其中 ${r.skippedDuplicate} 条已有待审核实修订或 7 天内核实过且未改动，已跳过` : '';
              notify(r.reason === 'running' ? '已有只读核实任务在后台运行，请稍候…' : `扫描完成：共 ${r.scanned || 0} 条模糊记忆${dup}，暂无需要核实的条目`);
            } else {
              const dup = r.skippedDuplicate ? `（另有 ${r.skippedDuplicate} 条已有待审修订或 7 天内核实过，已跳过）` : '';
              notify(`已启动只读 Agent 核实 ${r.actionable || 0} 条模糊记忆${dup}（使用 AmeTeam fast-coder 模型池；低风险项将自动审批放行）…`);
            }
            await loadQueue({ force: true });
          }
        } catch (e) {
          notify(e.message, true);
          verifyBatchBtn.disabled = false;
          verifyBatchBtn.textContent = '🔍 核实模糊记忆';
        }
      });
      verifyBatchBtn.disabled = Boolean(q.verifying);

      const head = h('div', { class: 'knowledge-queue-head' },
        h('div', {},
          h('h3', { class: 'knowledge-section-title', style: 'margin:0', text: `📥 待审阅队列（${q.proposals.length} 条）` }),
          queueStatusEl
        ),
        h('div', { class: 'capi-btns' },
          button('▶ 体检（只审新增与改动）', () => runMonthly(), 'go'),
          button('全部重审', () => { if (confirm('全部重审会连已审过、未改动的记忆一起重新体检（仍跳过有待审提案的条目），确定吗？')) runMonthly({ full: true }); }),
          verifyBatchBtn,
          sweepBtn,
          h('label', { class: 'knowledge-check-lbl', title: '开启后，体检与只读核实产出的常规修订由独立审批官复核放行，冲突与防御规则仍留人工' }, autoChk, '自动审批低风险'),
          button('刷新', () => loadQueue({ force: true }))
        )
      );
      box.append(head, queueDeferredBar);

      if (!q.proposals.length) {
        box.append(h('p', { class: 'ghint', text: q.running || q.rebasing ? '后台正在生成/重新对齐提案，稍后自动刷新…' : '当前没有待审阅的记忆修改提案，所有记忆已对齐。' }));
      } else {
        for (const p of q.proposals) {
          const opsWrap = h('div', { class: 'knowledge-ops-wrap' });
          const opInputs = [];
          for (const op of p.operations) {
            const scopeSel = h('select', { class: 'field', style: 'max-width:110px' }, ...Object.entries(scopes).map(([k, v]) => h('option', { value: k, text: v, selected: k === op.scope })));
            const tierFrom = op.before ? (op.before.tier || 'rule') : '';
            const initTier = op.action === 'create'
              ? (op.tier === 'rule' ? 'rule' : 'wiki')
              : ((op.tier === 'rule' || op.tier === 'wiki') ? op.tier : (tierFrom === 'wiki' ? 'wiki' : 'rule'));
            const tierSel = h('select', { class: 'field', style: 'max-width:145px', title: '记忆层级（L0 静态加载 / L2 按需检索）', disabled: op.action === 'disable' },
              h('option', { value: 'rule', text: 'L0 铁律 (rule)', selected: initTier === 'rule' }),
              h('option', { value: 'wiki', text: 'L2 百科 (wiki)', selected: initTier === 'wiki' }));
            tierSel.value = initTier;
            const ownerIn = h('input', { class: 'field', style: 'max-width:160px', value: op.owner || '', placeholder: '机器/项目' });
            const nameIn = h('input', { class: 'field', value: op.name || '', placeholder: '名称' });
            const bodyIn = h('textarea', { class: 'field knowledge-body' });
            bodyIn.value = op.body || '';
            const diffWrap = h('div', { class: 'git-diff-live-wrap' });
            const beforeText = op.before ? (op.before.currentBody ?? op.before.baseBody ?? '') : '';
            // layer change (rule = L0 静态加载, wiki = L2 按需检索): shown on its own line, since the text may not change
            const tierName = (t) => (t === 'rule' ? 'rule（L0，每次对话加载）' : t === 'wiki' ? 'wiki（L2，按需检索）' : t === 'brief' ? 'brief（L1 简报）' : t);
            const tierLineWrap = h('div');
            const refreshTierLine = () => {
              const tierTo = tierSel.value;
              tierLineWrap.replaceChildren(...(op.action !== 'disable' && tierTo && (op.action === 'create' || tierFrom !== tierTo)
                ? [h('div', { class: 'knowledge-banner', style: 'margin:4px 0', text: op.action === 'create' ? `层级：${tierName(tierTo)}` : `层级：${tierName(tierFrom)} → ${tierName(tierTo)}` })]
                : []));
            };
            const refreshDiff = () => {
              diffWrap.replaceChildren(renderGitDiff(beforeText, bodyIn.value, {
                mode: op.action === 'create' ? 'create' : op.action === 'disable' ? 'disable' : 'update',
                title: op.action === 'create'
                  ? `新增：${nameIn.value || op.name}`
                  : op.action === 'disable'
                    ? `停用：${nameIn.value || op.name}`
                    : `修改对比（当前 v${op.before?.currentRev ?? op.before?.baseRev ?? '?'} → 提案稿）`,
              }));
              refreshTierLine();
            };
            const markDirty = () => { bodyIn.dataset.dirty = '1'; };
            bodyIn.addEventListener('input', () => { markDirty(); refreshDiff(); });
            nameIn.addEventListener('input', () => { markDirty(); refreshDiff(); });
            ownerIn.addEventListener('input', markDirty);
            scopeSel.addEventListener('change', markDirty);
            tierSel.addEventListener('change', () => { markDirty(); refreshTierLine(); });
            refreshDiff();
            opInputs.push({ op, scopeSel, tierSel, ownerIn, nameIn, bodyIn });

            opsWrap.append(
              h('div', { class: 'knowledge-op-item' },
                h('div', { class: 'knowledge-card-head' },
                  h('b', { text: `${({ create: '新增', update: '修改', disable: '停用' })[op.action] || op.action}：${op.name || '新条目'}` }),
                  h('small', { class: 'knowledge-badge scope-' + (op.scope || 'global'), text: (scopes[op.scope] || op.scope) + (op.owner ? ' · ' + op.owner : '') })
                ),
                tierLineWrap,
                diffWrap,
                h('details', { class: 'knowledge-version-item knowledge-op-edit' },
                  h('summary', { text: '手动微调层级、归属或正文' }),
                  h('div', { class: 'knowledge-toolbar' }, scopeSel, tierSel, ownerIn, nameIn),
                  bodyIn
                )
              )
            );
          }

          const cardErr = h('p', { class: 'gnote bad' });
          const rebaseBtn = button(p.rebasing ? '正在重新对齐…' : '🔄 重新对齐最新原文', async () => {
            cardErr.textContent = '';
            rebaseBtn.disabled = true;
            rebaseBtn.textContent = '正在重新对齐…';
            try {
              const r = await send('review/rebase', { id: p.reviewId, group: p.groupIndex, apiOnly: apiOnly.checked });
              if (!dead) {
                sound.play('ding');
                notify(r.msg || '已完成重新对齐');
                await applied();
                await loadQueue();
              }
            } catch (e) {
              sound.play('error');
              cardErr.textContent = '⚠️ ' + e.message;
              notify(e.message, true);
              rebaseBtn.disabled = false;
              rebaseBtn.textContent = '🔄 重新对齐最新原文';
            }
          }, p.stale ? 'go' : '');
          rebaseBtn.disabled = !!p.rebasing;

          const staleBar = p.stale ? h('div', { class: 'knowledge-stale-bar' },
            h('span', { text: `⚠️ 原记忆已有更新（${p.staleTargets.map(t => `${t.name} v${t.oldRev}→${t.deleted ? '已删' : 'v' + t.curRev}`).join('、')}），需先重新对齐最新原文。` }),
            rebaseBtn
          ) : null;

          const applyBtn = button('✓ 应用本条修订', async () => {
            cardErr.textContent = '';
            applyBtn.disabled = true;
            try {
              const ops = opInputs.map(x => ({
                action: x.op.action,
                target: x.op.action === 'create' ? '' : (x.op.target || ''),
                scope: x.scopeSel.value,
                owner: x.scopeSel.value === 'global' ? '' : x.ownerIn.value.trim(),
                ...(x.op.action !== 'disable' ? { tier: x.tierSel.value } : {}),
                name: x.nameIn.value.trim(),
                body: x.bodyIn.value,
              }));
              await applyReview({ id: p.reviewId, groups: [p.groupIndex], groupOperations: { [p.groupIndex]: ops }, keepUnselected: true });
              if (!dead) {
                notify('修订已应用并同步（受影响的其他待审提案将自动在后台重新对齐）');
                await applied();
                await loadQueue();
              }
            } catch (e) {
              cardErr.textContent = '⚠️ ' + e.message;
              notify(e.message, true);
            } finally {
              applyBtn.disabled = false;
            }
          }, p.stale ? '' : 'go');
          if (p.stale) {
            applyBtn.disabled = true;
            applyBtn.title = '原记忆已更新，请先点「重新对齐最新原文」';
          }

          const ignoreBtn = button('忽略', async () => {
            cardErr.textContent = '';
            ignoreBtn.disabled = true;
            try {
              await send('review/ignore-group', { id: p.reviewId, group: p.groupIndex });
              if (!dead) {
                notify('已忽略该提案');
                await applied();
                await loadQueue();
              }
            } catch (e) {
              cardErr.textContent = '⚠️ ' + e.message;
              notify(e.message, true);
              ignoreBtn.disabled = false;
            }
          });

          const catBadgeCls = ['conflict', 'defensive', 'outdated'].includes(p.category) ? 'scope-project' : 'scope-global';
          box.append(
            h('section', { class: 'knowledge-proposal' },
              h('div', { class: 'knowledge-proposal-title' },
                h('span', { class: 'knowledge-badge ' + catBadgeCls, text: categoryLabel(p) }),
                h('span', { class: 'knowledge-badge source-badge', text: kindLbl(p.kind) }),
                h('b', { text: p.title })
              ),
              p.reason ? h('p', { class: 'ghint', text: p.reason }) : null,
              staleBar,
              opsWrap,
              h('div', { class: 'capi-btns' }, ...(p.stale ? [] : [applyBtn]), ignoreBtn),
              cardErr
            )
          );
        }
      }

      if (ap && ((ap.items && ap.items.length) || (ap.gitLog && ap.gitLog.length))) {
        const autoSection = h('details', { class: 'knowledge-history-fold', open: Boolean(ap.items && ap.items.some(x => !x.rolledBack)) },
          h('summary', { text: `🤖 自动审批记录与 Git 版本日志（${(ap.items || []).length} 笔自动放行 · ${(ap.gitLog || []).length} 条 Git 提交）` })
        );
        for (const a of (ap.items || []).slice(0, 15)) {
          const rbBtn = a.rolledBack
            ? h('span', { class: 'knowledge-badge source-badge', text: '已回滚' })
            : button('↩ 一键回滚到改前版本', async () => {
              rbBtn.disabled = true;
              try {
                await send('review/rollback-approval', { id: a.id });
                if (!dead) {
                  notify(`已回滚自动审批「${a.title}」并同步各机`);
                  await applied();
                  await loadQueue();
                }
              } catch (e) {
                notify(e.message, true);
                rbBtn.disabled = false;
              }
            });
          const diffNodes = (a.changes || []).map(ch => renderGitDiff(ch.beforeBody || '', ch.afterBody || '', {
            mode: 'update',
            title: `${ch.name}（v${ch.beforeRev} → v${ch.afterRev}）`,
          }));
          autoSection.append(
            h('div', { class: 'knowledge-op-item', style: 'margin-top:6px' },
              h('div', { class: 'knowledge-card-head' },
                h('div', {},
                  h('span', { class: 'knowledge-badge scope-global', text: categories[a.category] || a.category }),
                  ' ',
                  h('b', { text: a.title }),
                  a.gitSha ? h('small', { class: 'ghint', style: 'margin-left:6px', text: `git:${a.gitSha}` }) : null
                ),
                rbBtn
              ),
              h('p', { class: 'ghint', style: 'margin:4px 0', text: `审批官结论：${a.verdict || '低风险放行'} · ${new Date(a.created).toLocaleString()}` }),
              ...diffNodes
            )
          );
        }
        if (ap.gitLog && ap.gitLog.length) {
          autoSection.append(
            h('details', { class: 'knowledge-version-item', style: 'margin-top:6px' },
              h('summary', { text: `📜 本地 memory-git 提交历史（最近 ${ap.gitLog.length} 条）` }),
              h('pre', { text: ap.gitLog.map(g => `${g.sha}  ${new Date(g.ts).toLocaleString()}  ${g.message}`).join('\n') })
            )
          );
        }
        box.append(autoSection);
      }

      report.replaceChildren(box);
      scheduleNext();
      await loadHistory(false);
    } catch (e) { if (!dead) notify(e.message, true); }
  }

  async function runAuto() {
    try {
      notify('正在对新增/变更的记忆来源执行增量自动审阅…');
      const r = await send('review/auto', { apiOnly: apiOnly.checked });
      if (dead) return;
      if (r.skipped) {
        notify(r.reason === 'running' ? '已有记忆整理任务正在后台运行，请稍候…' : '当前没有未审阅的新增记忆来源（未调用大模型）');
      } else if (r.status === 'running' || r.async) {
        notify('增量自动审阅已在后台启动（预计 1~2 分钟），队列将自动刷新结果…');
      } else {
        notify(`增量自动审阅完成：已自动入库 ${r.autoApplied || 0} 条无争议记忆；${r.pendingManual || 0} 条待人工确认`);
        if (r.autoApplied > 0) await applied();
      }
      await loadQueue();
    } catch (e) { if (!dead) notify(e.message, true); }
  }
  async function runMonthly({ full = false } = {}) {
    try {
      notify('正在启动记忆体检（排查重复、层级错放、过时与生硬表达，结果进待审队列）…');
      const r = await send('review/monthly', { apiOnly: apiOnly.checked, force: true, ...(full ? { full: true } : {}) });
      if (dead) return;
      const skippedText = (x) => `跳过有待审提案的 ${x.skippedPending || 0} 条、30 天内已审且未改动的 ${x.skippedReviewed || 0} 条`;
      if (r.skipped) {
        notify(r.reason === 'nothing-to-review' ? `没有需要体检的记忆：${skippedText(r)}` : r.reason === 'running' ? '已有整理任务在后台运行，请稍候' : '当前没有可体检的启用记忆');
      } else if (r.status === 'running' || r.async) {
        notify(`体检已在后台启动：审 ${r.needs || 0} 条（${skippedText(r)}），约 100 条一批、每批 2~3 分钟，队列会自动刷新…`);
      } else {
        notify(`月度记忆体检完成：共发现 ${r.pendingManual || 0} 条修订建议，已加入统一待审阅队列`);
      }
      await loadQueue();
    } catch (e) { if (!dead) notify(e.message, true); }
  }
  async function loadHistory(autoOpenQueue = true) {
    try {
      const d = await get('/reviews');
      if (dead) return;
      const doneItems = d.items.filter(x => x.status !== 'ready');
      const histSig = doneItems.slice(0, 30).map(x => `${x.id}:${x.status}:${x.updated || x.created}`).join('|');
      if (histSig !== lastHistorySig || !history.childNodes.length) {
        const wasOpen = Boolean(history.querySelector('details.knowledge-history-fold[open]'));
        lastHistorySig = histSig;
        history.replaceChildren(
          h('details', { class: 'knowledge-history-fold', ...(wasOpen ? { open: true } : {}) },
            h('summary', { text: `📜 历史处理记录（${doneItems.length} 条已应用/已丢弃/失败）` }),
            doneItems.length
              ? h('div', { class: 'capi-btns', style: 'margin-top:6px' }, ...doneItems.slice(0, 30).map(x => button(new Date(x.created).toLocaleString() + ' · ' + kindLbl(x.kind) + ' · ' + statuses[x.status], () => show(x.id))))
              : h('p', { class: 'ghint', text: '暂无历史记录。' })
          )
        );
      }
      if (autoOpenQueue) {
        await loadQueue({ force: true });
      }
    } catch (e) { if (!dead) notify(e.message, true); }
  }
  const advFold = h('details', { class: 'knowledge-card knowledge-history-fold', open: refs().length > 0 },
    h('summary', { text: '⚙ 高级：自定义整理所选 & 模型设置' }),
    h('div', { style: 'margin-top:8px;display:flex;flex-direction:column;gap:8px' },
      selBanner,
      instructions,
      h('div', { class: 'knowledge-toolbar' },
        model,
        effort,
        h('label', { class: 'knowledge-check-lbl' }, apiOnly, '仅使用 API')),
      h('div', { class: 'capi-btns' },
        run,
        button('核对所选原文', align),
        button('增量审阅新来源', runAuto),
        button('AI 模型设置', async () => (await import('./control.js')).open('ai'))),
      route
    )
  );
  root.append(report, advFold, history);
  run.disabled = true; renderSelBanner(); loadModels(); loadHistory(true);
  return { root, show, destroy() { dead = true; clearTimeout(timer); } };
}

// Which model -- and how hard it thinks (reasoning effort) -- each AI job uses: the daily report, long conversations'
// summaries, the weekly report, 问一问, the mail triage, mail drafts, the literature. One setting for all of them, each
// job may differ; and a backup model (后备模型) for when the chosen one fails or is out of usage (ask.js).
//   <dataDir>/ai-settings.json   { default: { model, effort }, backup: { model, effort }, tasks: { <job>: { model, effort } } }
//                                ('' = as above; backup '' = none)
// The models offered are the ones Codex lists for the account (~/.codex/models_cache.json) and the ones Claude Code
// lists (~/.claude/cache/model-catalog/*.json), both refreshed by the tools themselves, each with the efforts it
// supports; an effort a model does not have falls back to that model's own default. A model's provider says which
// tool runs it. (Claude's models are asked over the Claude API first when there is a key for it, Claude Code after
// that: ask.js decides, the list is the same.)
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { decodeModel } = require('../magpie/ai');
const { describePureSlot } = require('./pure-api');
const { readJsonSafe, writeJsonAtomic } = require('../lib/json-store');

const TASKS = [
  { id: 'daily', name: '工作日报', note: '每天早上读前一天的全部对话写日报，也核对重要计划与编程工具版本更新' },
  { id: 'session', name: '长对话摘要', note: '写日报前，先把特别长的对话单独总结一遍' },
  { id: 'weekly', name: '周报', note: '周日根据七天的日报写周报' },
  { id: 'ask', name: '问一问', note: '找资料、回答你在日报窗口里问的问题' },
  { id: 'memory', name: '记忆智能整理', note: '逐条拆分、去重、冲突核对和归属建议，审阅后应用' },
  { id: 'memoryApprove', name: '记忆自动审批', note: '独立复核低风险记忆润色与去重提案，放行后留存历史可一键回滚' },
  { id: 'mailTriage', name: '邮件把关', note: '每封新邮件：要不要提醒你、有没有值得看的文献' },
  { id: 'mailDraft', name: '邮件起草', note: '写信时「让 AI 起草」' },
  { id: 'litFeed', name: '文献推送', note: '起草画像、每天挑文献并写推荐理由、复习题、速读卡' },
  { id: 'litRead', name: '文献深读', note: '深读卡、读前理解的对照、深读对话、沉淀、专题和相关工作段落' },
  { id: 'litReview', name: '研究回顾', note: '月度 / 季度回顾：各问题的进展、问题和主线该怎么调整的建议（都要你审批）' },
  { id: 'board', name: '画板誊清', note: '把手写的画板誊成整齐的页面和文字档（看图：公式、流程图、导图）' },
  { id: 'boardDesign', name: '画板设计', note: '把誊清后的页面做成有排版设计的 HTML' },
  { id: 'litVision', name: '文献读图', note: '把论文页面看成图片逐页转写（公式、表格），深读前自动做；超过页数上限的要你批准' },
];
const SLUG = /^[\w.:-]{1,120}$/, EFFORT = /^[a-z]{2,10}$/;
// Claude Code's catalog missing (not run yet on this machine): its current main models
const CLAUDE_KNOWN = [
  { slug: 'claude-opus-5-5', name: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
  { slug: 'claude-fable-5-1', name: 'Fable 5.1', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
  { slug: 'claude-sonnet-5-5', name: 'Sonnet 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
  { slug: 'claude-haiku-4-5-20251001', name: 'Haiku 4.5', efforts: [], defaultEffort: '' },
];
const isClaude = (slug) => /^(claude-|opus$|sonnet$|haiku$|fable$)/.test(slug);

// codexHome / claudeHome: the tools' own folders (~/.codex, ~/.claude); fallbackModel: config.json's summary.model
// claudeApis: the NAS's local cc-environments profiles; machine is retained for injected test providers.
function createAiSettings({ dataDir, codexHome = path.join(os.homedir(), '.codex'), claudeHome = path.join(os.homedir(), '.claude'), fallbackModel = 'gpt-6-luna', claudeApis = null, machine = 'nas', magpie = null, googleAi = null, deepseekAi = null }) {
  const file = path.join(dataDir, 'ai-settings.json');
  let st = { default: { model: '', effort: '' }, backup: { model: '', effort: '' }, clippy: { model: '' }, clippyVoice: { model: '' }, l3Judge: { model: '' }, hpcDiag: { model: '' }, tasks: {} };
  const loaded = readJsonSafe(file);
  if (loaded && typeof loaded === 'object') st = { ...st, ...loaded };
  const save = () => writeJsonAtomic(file, st, { indent: 1, mode: 0o600 });

  function codexModels() {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(codexHome, 'models_cache.json'), 'utf8'));
      const list = (j.models || []).filter((m) => m && m.slug && m.visibility !== 'hide').map((m) => ({ slug: m.slug, name: m.display_name || m.slug,
        note: String(m.description || '').slice(0, 80), efforts: (m.supported_reasoning_levels || []).map((e) => e.effort || e).filter((e) => EFFORT.test(e)),
        defaultEffort: m.default_reasoning_level || '', provider: 'codex' }));
      if (list.length) return list;
    } catch {}
    return isClaude(fallbackModel) ? [] : [{ slug: fallbackModel, name: fallbackModel, note: '', efforts: ['low', 'medium', 'high'], defaultEffort: '', provider: 'codex' }];
  }
  // the newest of Claude Code's catalog files: the main models first, then the older ones it still offers
  function claudeModels() {
    try {
      const dir = path.join(claudeHome, 'cache', 'model-catalog');
      let best = null;
      for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json'))) {
        try { const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); if (!best || (j.fetchedAt || 0) > (best.fetchedAt || 0)) best = j; } catch {}
      }
      const ms = (best && best.catalog && best.catalog.config && best.catalog.config.models) || [];
      const list = ms.filter((m) => m && SLUG.test(m.id || '')).map((m) => {
        const opts = (m.thinking && m.thinking.effort_options) || [];
        const rec = opts.find((o) => o.badge);
        return { slug: m.id, name: m.name || m.id, note: String(m.description || (m.section === 'main' ? '' : '旧版')).slice(0, 80), main: m.section === 'main',
          efforts: opts.map((o) => o.id).filter((e) => EFFORT.test(e)), defaultEffort: rec ? rec.id : '', provider: 'claude' };
      }).sort((a, b) => b.main - a.main).map(({ main, ...m }) => m);
      if (list.length) return list;
    } catch {}
    return CLAUDE_KNOWN.map((m) => ({ ...m, note: '', provider: 'claude' }));
  }
  // the same Claude models once per API alias (控制面板 → Claude Code API): the choice is made in the model select,
  // no separate dropdown. The slug keeps the alias, so a job remembers which API it runs on.
  function aliasModels(list) {
    if (!claudeApis || typeof claudeApis.ids !== 'function') return [];
    const out = [];
    for (const id of claudeApis.ids()) {
      const a = claudeApis.resolve(id, machine);
      if (!a || !a.settings || !Object.keys(a.settings).length) continue;
      if (a.local) {
        const model = a.settings.model;
        if (model) out.push({ slug: 'api:' + id + ':default', name: 'claude-' + id + ' · ' + model,
          model, api: id, provider: 'claude', efforts: [], defaultEffort: '', note: '本机 cc-environments 的默认模型' });
        continue;
      }
      const mode = a.proxy === 'direct' ? '直连' : /^https?:\/\//.test(a.proxy || '') ? '指定代理' : '本机代理';
      for (const m of list) out.push({ ...m, slug: `api:${id}:${m.slug}`, name: `claude-${id} · ${m.name}`, note: `API 别名 ${id}（${mode}）`, api: id, model: m.slug });
    }
    return out;
  }
  // [{ slug, name, note, efforts: [], defaultEffort, provider: 'codex' | 'claude', api?, model? }] -- what the accounts can use
  const models = () => {
    const claude = claudeModels();
    const google = googleAi && typeof googleAi.models === 'function' ? googleAi.models() : [];
    const deepseek = deepseekAi && typeof deepseekAi.models === 'function' ? deepseekAi.models() : [];
    return [...codexModels(), ...claude, ...aliasModels(claude), ...google, ...(magpie ? magpie.models() : []), ...deepseek];
  };

  // a model + effort as it will run: the effort only when that model has it; who runs it (and which API alias)
  function resolve(model, effort, list = models()) {
    const m = list.find((x) => x.slug === model);
    // Persisted gateway selections must never fall through to a CLI during an outage.
    const gatewayModel = decodeModel(model);
    if (String(model).startsWith('magpie:')) return { model: gatewayModel, effort: m && m.efforts.includes(effort) ? effort : '', provider: 'magpie' };
    if (String(model).startsWith('google:')) return { model: String(model).slice(7), effort: m && m.efforts.includes(effort) ? effort : '', provider: 'google' };
    if (String(model).startsWith('deepseek:')) return { model: String(model).slice(9), effort: '', provider: 'deepseek' };
    const am = /^api:([A-Za-z0-9._-]{1,40}):(.+)$/.exec(String(model || ''));
    if (effort && m && m.efforts.length && !m.efforts.includes(effort)) effort = '';      // (not one this model has)
    if (m && !m.efforts.length) effort = '';                                               // (one that does not think)
    const base = m && m.model ? m.model : am ? am[2] : model;
    return { model: base, effort, provider: m ? m.provider : isClaude(base) ? 'claude' : 'codex', api: m && m.api ? m.api : am ? am[1] : undefined };
  }
  // what a job runs with: { model, effort ('' = the model's default), provider, backup: { model, effort, provider } | null }
  function pick(task) {
    const list = models();
    const t = st.tasks[task] || {}, d = st.default || {}, b = st.backup || {};
    const selected = t.model || d.model || fallbackModel;
    const use = resolve(selected, t.effort || d.effort || '', list);
    const backup = b.model && b.model !== selected ? resolve(b.model, b.effort || '', list) : null;
    return { ...use, backup };
  }

  // { default?: { model, effort }, backup?: { model, effort }, tasks?: { <job>: { model, effort } } } -- '' clears one
  function set(d) {
    const clean = (x) => ({ model: SLUG.test(x && x.model) ? x.model : '', effort: EFFORT.test(x && x.effort) ? x.effort : '' });
    if (d.default) st.default = clean(d.default);
    if (d.backup) st.backup = clean(d.backup);
    const cleanPure = (obj) => {
      const rawM = String((obj && obj.model) || '').trim();
      return { model: /^[A-Za-z0-9._/:+-]{0,160}$/.test(rawM) ? rawM : '' };
    };
    if (d.clippy && typeof d.clippy === 'object') st.clippy = cleanPure(d.clippy);
    if (d.clippyVoice && typeof d.clippyVoice === 'object') st.clippyVoice = cleanPure(d.clippyVoice);
    if (d.l3Judge && typeof d.l3Judge === 'object') st.l3Judge = cleanPure(d.l3Judge);
    if (d.hpcDiag && typeof d.hpcDiag === 'object') st.hpcDiag = cleanPure(d.hpcDiag);
    if (d.tasks) for (const t of TASKS) if (d.tasks[t.id]) {
      const c = clean(d.tasks[t.id]);
      if (c.model || c.effort) st.tasks[t.id] = c; else delete st.tasks[t.id];
    }
    save();
    return { ok: true };
  }

  function clippyModel() {
    const raw = (st.clippy && st.clippy.model) || '';
    if (!raw) return 'antigravity/gemini-4-hydrogen';
    if (raw.startsWith('magpie:')) return decodeModel(raw) || raw.slice(7) || 'antigravity/gemini-4-hydrogen';
    return raw;
  }

  function pureSlotView(slot) {
    const raw = (st[slot] && st[slot].model) || '';
    return { model: raw, resolved: slot === 'clippy' && (!raw || raw.startsWith('magpie:')) ? clippyModel() : describePureSlot(slot, raw) };
  }

  const view = () => ({
    tasks: TASKS.map((t) => ({ ...t, set: st.tasks[t.id] || { model: '', effort: '' }, uses: pick(t.id) })),
    default: st.default,
    backup: st.backup || { model: '', effort: '' },
    clippy: pureSlotView('clippy'),
    clippyVoice: pureSlotView('clippyVoice'),
    l3Judge: pureSlotView('l3Judge'),
    hpcDiag: pureSlotView('hpcDiag'),
    fallbackModel,
    models: models(),
  });
  return { pick, set, view, models, clippyModel, TASKS };
}

module.exports = { createAiSettings };

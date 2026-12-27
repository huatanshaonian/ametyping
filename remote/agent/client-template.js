'use strict';
// This projection is used before transmission and again on the server. A template
// machine can publish model choices, never endpoints, authentication or arbitrary packages.
const object = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const slots = ['opus', 'sonnet', 'haiku', 'fable'];
const packages = new Set(['@opencode/ai/providers/anthropic-compatible', '@opencode/ai/providers/openai-compatible']);
function id(value) {
  if (typeof value !== 'string' || !/^[\w./:@#-]{1,160}$/.test(value) ||
      /^(?:__proto__|prototype|constructor|sk-|gh[pousr]_|github_pat_)/i.test(value)) throw new Error('模型标识不合法');
  return value;
}
function claudeModels(env) {
  if (!object(env)) throw new Error('Claude Code env 格式错误');
  const out = {};
  for (const k of slots) {
    const v = env['ANTHROPIC_DEFAULT_' + k.toUpperCase() + '_MODEL'];
    if (v !== undefined && v !== '') out[k] = id(v);
  }
  return out;
}
function modelEntry(m) {
  if (!object(m)) throw new Error('OpenCode 模型格式错误');
  const out = {};
  if (m.name !== undefined) {
    if (typeof m.name !== 'string' || m.name.length > 160 || /[\x00-\x1f{}]|sk-|github_pat_/i.test(m.name)) throw new Error('模型名称不合法');
    out.name = m.name;
  }
  if (m.modelID !== undefined) out.modelID = id(m.modelID);
  if (m.package !== undefined) {
    if (!packages.has(m.package)) throw new Error('不支持该模型适配器');
    out.package = m.package;
  }
  if (typeof m.disabled === 'boolean') out.disabled = m.disabled;
  if (object(m.limit)) out.limit = Object.fromEntries(['context', 'input', 'output'].filter((k) => Number.isSafeInteger(m.limit[k])).map((k) => [k, m.limit[k]]));
  const c = m.capabilities;
  if (object(c)) {
    const cap = out.capabilities = {};
    if (typeof c.tools === 'boolean') cap.tools = c.tools;
    for (const k of ['input', 'output']) if (Array.isArray(c[k])) cap[k] = c[k].map(id);
    if (object(c.reasoning)) {
      cap.reasoning = { supported: c.reasoning.supported === true };
      if (Array.isArray(c.reasoning.effort)) cap.reasoning.effort = c.reasoning.effort.map(id);
    }
  }
  return out;
}
function opencodeModels(config) {
  const catalog = config?.providers?.magpie?.models;
  if (!object(catalog) || !Object.keys(catalog).length) throw new Error('缺少 OpenCode Magpie 模型列表');
  const models = Object.fromEntries(Object.entries(catalog).map(([k, v]) => [id(k), modelEntry(v)]));
  function ref(v) {
    if (!id(v).startsWith('magpie/') || !Object.hasOwn(models, v.slice(7))) throw new Error('默认或子 Agent 模型不在 Magpie 列表中');
    return v;
  }
  const out = { providers: { magpie: { models } } };
  for (const k of ['model', 'small_model']) if (config[k] !== undefined) out[k] = ref(config[k]);
  if (object(config.agents)) {
    out.agents = {};
    for (const [k, a] of Object.entries(config.agents)) if (a?.model) out.agents[id(k)] = { model: ref(a.model) };
    if (!Object.keys(out.agents).length) delete out.agents;
  }
  return out;
}
function portable(input) {
  const out = {};
  if (input.claude === null) out.claude = null;
  else if (input.claude !== undefined) {
    if (!object(input.claude)) throw new Error('Claude 映射格式错误');
    out.claude = {};
    for (const k of slots) if (input.claude[k] !== undefined) out.claude[k] = id(input.claude[k]);
  }
  if (input.opencode === null) out.opencode = null;
  else if (input.opencode !== undefined) out.opencode = opencodeModels(input.opencode);
  if (JSON.stringify(out).length > 192 * 1024) throw new Error('模型配置过大');
  return out;
}
module.exports = { claudeModels, opencodeModels, portable };

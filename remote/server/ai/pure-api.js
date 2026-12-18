// Unified Pure-HTTP Structured JSON LLM Caller for real-time assistants & guardians:
//   - Clippy Omni Assistant & Research Directory Summaries (`clippy`)
//   - AmeMesh L3 Auto-Mode Independent Judge (`l3Judge`)
//   - Sugon / Slurm HPC Failure Advisor (`hpcDiag`)
// Supports 5 zero-subprocess pure-HTTP channels:
//   1. Magpie Gateway (`magpie:<b64url>` or plain Magpie slug)
//   2. Google AI Studio (`google:<model>`)
//   3. DeepSeek / OpenAI-compatible API (`deepseek:<model>`)
//   4. Anthropic Claude API (`claude-api:<model>`)
//   5. NAS cc-environments API Aliases (`api:<alias>:<model>`)
'use strict';
const path = require('path');
const { readJsonSafe } = require('../lib/json-store');
const { decodeModel } = require('../magpie/ai');
const { createGoogleAiKey, runGoogleAi } = require('./google-ai-api');
const { createDeepseekKey, runDeepseek } = require('./deepseek-api');
const { createApiKey } = require('./api-key');
const { runApi, plain } = require('./anthropic-api');
const { createProfiles } = require('../../agent/claude-profiles');

function parsePureModelSpec(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return { provider: 'auto', model: '', raw: '' };
  if (s === 'rule-only') return { provider: 'rule-only', model: 'rule-only', raw: s };
  if (s.startsWith('magpie:')) {
    const dec = decodeModel(s) || s.slice(7);
    return { provider: 'magpie', model: dec || 'kiro/claude-opus-5.5', raw: s };
  }
  if (s.startsWith('google:')) {
    return { provider: 'google', model: s.slice(7) || 'gemini-2.5-flash', raw: s };
  }
  if (s.startsWith('deepseek:')) {
    return { provider: 'deepseek', model: s.slice(9) || 'deepseek-chat', raw: s };
  }
  if (s.startsWith('claude-api:')) {
    return { provider: 'claude-api', model: s.slice(11) || 'claude-sonnet-5-5', raw: s };
  }
  const am = /^api:([A-Za-z0-9._-]{1,40}):(.+)$/.exec(s);
  if (am) {
    return { provider: 'claude-alias', api: am[1], model: am[2], raw: s };
  }
  return { provider: 'magpie', model: s, raw: s };
}

function readPureSlot(dataDir, slot) {
  if (!dataDir) return { provider: 'auto', model: '', raw: '' };
  const st = readJsonSafe(path.join(dataDir, 'ai-settings.json'), {}) || {};
  const raw = (st[slot] && typeof st[slot].model === 'string') ? st[slot].model : '';
  return parsePureModelSpec(raw);
}

function describePureSlot(slot, raw = '') {
  const parsed = parsePureModelSpec(raw);
  if (parsed.provider === 'auto') {
    if (slot === 'clippy') return 'kiro/claude-opus-5.5';
    // research/clippy-voice.js pickVoiceGeminiModel: gemini-4-neon first, then the flash models
    if (slot === 'clippyVoice') return 'Google AI Studio · gemini-4-neon（自动）';
    return '自动快模型（Google Flash → Magpie → 规则兜底）';
  }
  if (parsed.provider === 'rule-only') return '仅确定性规则（不调用大模型）';
  if (parsed.provider === 'google') return `Google AI Studio · ${parsed.model}`;
  if (parsed.provider === 'deepseek') return `DeepSeek API · ${parsed.model}`;
  if (parsed.provider === 'claude-api') return `Claude API · ${parsed.model}`;
  if (parsed.provider === 'claude-alias') return `API 别名 ${parsed.api} · ${parsed.model}`;
  return parsed.model;
}

function resolveAliasProfile(apiId, claudeApis = null, machine = 'nas') {
  if (claudeApis && typeof claudeApis.resolve === 'function') {
    const r = claudeApis.resolve(apiId, machine);
    if (r) return r;
  }
  try {
    return createProfiles().resolve(apiId);
  } catch {
    return null;
  }
}

async function callPureSpec({
  spec,
  dataDir,
  prompt,
  schema,
  egress = null,
  magpie = null,
  claudeApis = null,
  machine = 'nas',
  timeoutMs = 120000,
  apiBase = '',
  googleBase = '',
  googleAiKey = null,
  runGoogleAiFn = runGoogleAi,
  systemPrompt = '你是严谨的科研与工程智能助手。只输出符合指定 JSON Schema 的合法 JSON 对象，不输出任何额外解释。',
}) {
  const parsed = typeof spec === 'string' ? parsePureModelSpec(spec) : (spec || { provider: 'auto', model: '' });

  if (parsed.provider === 'google') {
    let key = '';
    if (googleAiKey && typeof googleAiKey.get === 'function') key = googleAiKey.get() || '';
    else if (dataDir) key = createGoogleAiKey({ dataDir }).get() || '';
    if (!key) throw new Error('尚未配置 Google AI Studio API key（请打开 AI 与额度 → 模型路由与能力池 → Google AI Studio API）');
    const data = await runGoogleAiFn({
      key,
      model: parsed.model || 'gemini-2.5-pro',
      prompt,
      schema,
      egress,
      base: googleBase,
      timeoutMs,
    });
    return { data, provider: 'Google AI Studio', model: parsed.model || 'gemini-2.5-pro' };
  }

  if (parsed.provider === 'deepseek') {
    if (!dataDir) throw new Error('缺少 dataDir，无法读取 DeepSeek API 配置');
    const ds = createDeepseekKey({ dataDir }).get();
    if (!ds || !ds.key) throw new Error('尚未配置 DeepSeek API key（请打开 AI 与额度 → 模型路由与能力池 → DeepSeek API）');
    const useModel = parsed.model || ds.model || 'deepseek-chat';
    const r = await runDeepseek({
      key: ds.key,
      base: ds.base,
      model: useModel,
      prompt: plain(prompt),
      schema,
      systemPrompt,
      egress,
      timeoutMs,
    });
    return { data: r.data, provider: 'DeepSeek API', model: r.model || useModel };
  }

  if (parsed.provider === 'claude-api') {
    if (!dataDir) throw new Error('缺少 dataDir，无法读取 Claude API 配置');
    const key = createApiKey({ dataDir }).get();
    if (!key) throw new Error('尚未配置 Claude API key（请打开 AI 与额度 → 模型路由与能力池 → Claude API）');
    const useModel = parsed.model || 'claude-sonnet-5-5';
    const data = await runApi({
      key,
      model: useModel,
      prompt,
      schema,
      egress,
      base: apiBase,
      timeoutMs,
    });
    return { data, provider: 'Claude API', model: useModel };
  }

  if (parsed.provider === 'claude-alias') {
    const alias = resolveAliasProfile(parsed.api, claudeApis, machine);
    const settings = (alias && alias.settings) || {};
    const env = settings.env || {};
    const key = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '';
    const base = env.ANTHROPIC_BASE_URL || '';
    if (!key || !base) throw new Error(`NAS 的 API 别名 ${parsed.api} 尚未配置地址或密钥`);
    const actualModel = parsed.model === 'default'
      ? String(settings.model || 'claude-sonnet-5-5').replace(/\[[^\]]*\]$/, '')
      : String(parsed.model || 'claude-sonnet-5-5').replace(/\[[^\]]*\]$/, '');
    const route = alias.proxy === 'direct'
      ? null
      : /^https?:\/\//.test(alias.proxy || '')
        ? { pick: async () => alias.proxy }
        : egress;
    const data = await runApi({
      key,
      base,
      model: actualModel,
      prompt,
      schema,
      egress: route,
      routeCustomBase: true,
      compat: true,
      timeoutMs,
    });
    return { data, provider: `API 别名 (${parsed.api})`, model: actualModel };
  }

  if (parsed.provider === 'magpie') {
    if (!magpie || typeof magpie.run !== 'function') throw new Error('Magpie 网关尚未启用');
    const useModel = parsed.model || 'kiro/claude-opus-5.5';
    const data = await magpie.run({ model: useModel, prompt, schema, timeoutMs });
    return { data, provider: 'Magpie API', model: useModel };
  }

  throw new Error(`不支持的纯 API 模型配置：${parsed.raw || parsed.provider}`);
}

module.exports = {
  parsePureModelSpec,
  readPureSlot,
  describePureSlot,
  callPureSpec,
};

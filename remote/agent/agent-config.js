// 一键配置 (server/fleet): this computer's coding agents set up for the NAS's Magpie gateway -- what the server sends as
// "agent-config" { gateway, key?, models, targets, proxy, template } is written here:
//   claude    ~/.claude/settings.json      env ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN (+ the opus/sonnet/haiku/fable
//                                          model names when given); ANTHROPIC_API_KEY taken out (it would win). No proxy:
//                                          the gateway is on the LAN / Tailscale -- when the file has proxy variables of
//                                          its own, the gateway's host is added to NO_PROXY so it is reached directly
//   opencode  ~/.config/opencode            the key in .secrets/magpie-nas.key (what the template's apiKey reads), the
//                                          gateway in providers.magpie; a missing opencode.json gets the template,
//                                          an existing one gets the Magpie provider and model choices, keeping local prompts
//   codex     ~/.ametyping/harness-net.json Codex keeps its own ChatGPT sign-in and goes abroad through this computer's
//                                          proxy: the proxy is recorded for it (harness.js), its config.toml untouched
// Only these keys are changed; everything else in the files stays. Each file is copied to
// ~/.ametyping/config-backups first. The key itself is kept in ~/.ametyping/magpie-key.json (0600): the server keeps
// only its id, so a later "agent-config" without a key uses this one.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { isDeepStrictEqual } = require('node:util');
const { claudeModels, opencodeModels, portable } = require('./client-template');
const { readNet, writeNet, PROXY_URL } = require('./harness');

const object = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
function atomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  try { fs.writeFileSync(tmp, text, { mode: 0o600 }); fs.renameSync(tmp, file); } finally { try { fs.unlinkSync(tmp); } catch {} }
}
const PROXY_VARS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
// NO_PROXY with host in it (a comma list; '*' already covers it)
function withBypass(list, host) {
  const items = String(list || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (items.includes('*') || items.some((s) => s.toLowerCase() === host.toLowerCase())) return items.join(',');
  return [...(items.length ? items : ['localhost', '127.0.0.1']), host].join(',');
}
// the targets that use the Magpie key
const KEYED = ['claude', 'opencode'];

function createAgentConfig({ home = os.homedir(), env = process.env } = {}) {
  const keyFile = path.join(home, '.ametyping', 'magpie-key.json');
  const backups = path.join(home, '.ametyping', 'config-backups');
  const claudeDir = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const ocDir = env.OPENCODE_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode');
  function backup(file, tag) {
    if (!fs.existsSync(file)) return '';
    fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
    const b = path.join(backups, `${tag}-${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}-${crypto.randomBytes(2).toString('hex')}${path.extname(file)}`);
    fs.copyFileSync(file, b); try { fs.chmodSync(b, 0o600); } catch {}
    return b;
  }
  const storedKey = () => { try { const k = JSON.parse(fs.readFileSync(keyFile, 'utf8')); return k && typeof k.secret === 'string' ? k : null; } catch { return null; } };
  // what the server may know: the id and name, never the secret
  const keyInfo = () => { const k = storedKey(); return k ? { id: k.id || '', name: k.name || '' } : null; };
  const net = () => readNet(home);

  function readTemplate(targets) {
    const input = {};
    function read(file) {
      const obj = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (!object(obj)) throw new Error('配置格式错误');
      return obj;
    }
    if (targets.includes('claude')) {
      const file = path.join(claudeDir, 'settings.json');
      input.claude = fs.existsSync(file) ? claudeModels(read(file).env ?? {}) : null;
    }
    if (targets.includes('opencode')) {
      const file = path.join(ocDir, 'opencode.json');
      const oc = fs.existsSync(file) ? read(file) : null;
      input.opencode = oc?.providers?.magpie ? opencodeModels(oc) : null;
    }
    return portable(input);
  }

  function claude({ gateway, secret, models = {}, manageModels, checkOnly }) {
    const file = path.join(claudeDir, 'settings.json');
    let j = {};
    if (fs.existsSync(file)) {
      try { j = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { throw new Error('settings.json 不是有效的 JSON，没有改动'); }
      if (!object(j)) throw new Error('settings.json 的格式不对，没有改动');
    }
    const e = object(j.env) ? { ...j.env } : {};
    const base = gateway.replace(/\/+$/, '').replace(/\/v1$/, '');
    e.ANTHROPIC_BASE_URL = base;
    e.ANTHROPIC_AUTH_TOKEN = secret;
    delete e.ANTHROPIC_API_KEY;
    for (const k of ['opus', 'sonnet', 'haiku', 'fable']) {
      const field = `ANTHROPIC_DEFAULT_${k.toUpperCase()}_MODEL`;
      if (typeof models[k] === 'string' && models[k]) e[field] = models[k];
      else if (manageModels) delete e[field]; // Explicitly cleared in the panel. Older senders only patch.
    }
    let msg = '';
    if (PROXY_VARS.some((k) => e[k])) {
      const host = new URL(base).hostname;
      for (const k of ['NO_PROXY', 'no_proxy']) if (k === 'NO_PROXY' || e[k] !== undefined) e[k] = withBypass(e[k] || e.NO_PROXY, host);
      msg = `这里配了代理，网关 ${host} 已加进 NO_PROXY，直连`;
    }
    if (isDeepStrictEqual(j.env, e)) return { file, changed: false };
    if (checkOnly) return { changed: true };
    const b = backup(file, 'claude-settings');
    atomic(file, JSON.stringify({ ...j, env: e }, null, 2) + '\n');
    return { file, backup: b, msg, changed: true };
  }
  function opencode({ gateway, secret, template, checkOnly, source }) {
    const dir = ocDir;
    const keyPath = path.join(dir, '.secrets', 'magpie-nas.key');
    const keyChanged = !fs.existsSync(keyPath) || fs.readFileSync(keyPath, 'utf8') !== secret + '\n';
    if (keyChanged && checkOnly) return { changed: true };
    if (keyChanged) atomic(keyPath, secret + '\n');
    const ref = '{file:' + keyPath.replace(/\\/g, '/') + '}';
    const base = gateway.replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1';
    if (fs.existsSync(path.join(dir, 'opencode.jsonc')) && !fs.existsSync(path.join(dir, 'opencode.json')))
      return { file: keyPath, changed: keyChanged, skipped: true, msg: '这台电脑用的是 opencode.jsonc（带注释），请把其中 magpie 的 apiKey 改成 ' + ref };
    const file = path.join(dir, 'opencode.json');
    let j, previous = null;
    if (fs.existsSync(file)) {
      try { j = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { throw new Error('opencode.json 不是有效的 JSON，只写了密钥文件'); }
      if (!object(j)) throw new Error('opencode.json 的格式不对，没有改动');
      previous = structuredClone(j);
    } else if (object(template)) j = JSON.parse(JSON.stringify(template));
    else return { file: keyPath, changed: keyChanged, skipped: true, msg: '这台电脑还没有 opencode.json（到控制面板的 OpenCode 配置指南生成一份）' };
    const providers = object(j.providers) ? j.providers : (j.providers = {});
    const tpl = object(template) && object(template.providers) && object(template.providers.magpie) && template.providers.magpie;
    // the server's configuration is the one for every computer: the Magpie provider, the default model and the
    // agents' models are replaced by it (no per-computer models); MCP, plugins and other providers stay
    const keepProvider = source && providers.magpie;
    if (tpl && (!keepProvider || !isDeepStrictEqual(opencodeModels(j), opencodeModels(template)))) {
      if (keepProvider) providers.magpie.models = structuredClone(tpl.models);
      else providers.magpie = structuredClone(tpl);
      for (const k of ['model', 'small_model']) {
        if (template[k] === undefined) delete j[k]; else j[k] = template[k];
      }
      // Only the model belongs to Fleet. Prompts and permissions stay local even after a source switch.
      const agents = object(j.agents) ? j.agents : {};
      for (const [k, agent] of Object.entries(agents)) {
        if (!object(agent) || !Object.hasOwn(agent, 'model') || template.agents?.[k]?.model) continue;
        delete agent.model;
        if (!Object.keys(agent).length) delete agents[k];
      }
      for (const [k, agent] of Object.entries(template.agents || {})) {
        if (agent?.model && k !== '__proto__') agents[k] = { ...agents[k], model: agent.model };
      }
      if (Object.keys(agents).length) j.agents = agents; else delete j.agents;
    }
    const mag = object(providers.magpie) ? providers.magpie : (providers.magpie = { name: 'Magpie', package: '@opencode/ai/providers/openai-compatible', models: {} });
    mag.settings = { ...(object(mag.settings) ? mag.settings : {}), baseURL: base, apiKey: ref };
    if (isDeepStrictEqual(previous, j)) return { file, changed: keyChanged };
    if (checkOnly) return { changed: true };
    const b = backup(file, 'opencode');
    atomic(file, JSON.stringify(j, null, 2) + '\n');
    return { file, backup: b, changed: true };
  }
  // Codex: its own sign-in, this computer's proxy (config.toml is not touched)
  // (proxy: set for this computer; else the one the agent found works here; else the panel's default)
  function codex({ proxy, fallback }) {
    const n = net(), via = proxy || n.detected || fallback;
    if (!via) throw new Error('这台电脑没有可用的代理（没设置，自动检测也没找到），Codex 没有改动');
    writeNet({ tools: [...new Set([...n.tools, 'codex'])], ...(proxy || (!n.detected && fallback) ? { proxy: proxy || fallback } : {}) }, home);
    return { file: path.join(home, '.ametyping', 'harness-net.json'),
      msg: `看板启动的 Codex 会话和安装、更新走 ${via}${proxy ? '' : n.detected && via === n.detected ? '（自动检测到的）' : '（默认代理）'}；自己在终端里开的 Codex 用终端的代理设置` };
  }
  const WRITERS = { claude, opencode, codex };

  // d: { gateway, key?: { id, name, secret }, models, targets: [...], proxy?, template?: opencode.json for a computer
  // without one } -> { ok, key: { id, name }, results: [...] }
  function apply(d) {
    const targets = (Array.isArray(d.targets) ? d.targets : []).map(String);
    let gateway = '';
    if (targets.some((t) => KEYED.includes(t))) {
      try { const u = new URL(String(d.gateway || '')); if (!/^https?:$/.test(u.protocol) || u.username || u.password) throw 0; gateway = u.href.replace(/\/+$/, ''); }
      catch { return { ok: false, msg: '网关地址不对' }; }
    }
    const proxy = typeof d.proxy === 'string' ? d.proxy.trim() : '';
    const fallback = typeof d.fallback === 'string' && PROXY_URL.test(d.fallback.trim()) ? d.fallback.trim() : '';
    if (proxy && !PROXY_URL.test(proxy)) return { ok: false, msg: '代理地址格式不对' };
    // the proxy is this computer's: kept for installs and updates even when Codex is not among the targets
    if (proxy && proxy !== net().proxy) writeNet({ ...net(), proxy }, home);
    let key = storedKey();
    if (d.key) {
      if (typeof d.key.secret !== 'string' || d.key.secret.length < 8 || d.key.secret.length > 400 || /[\s"'\\]/.test(d.key.secret)) return { ok: false, msg: '服务器发来的密钥格式不对' };
      key = { id: String(d.key.id || '').slice(0, 80), name: String(d.key.name || '').slice(0, 120), secret: d.key.secret, at: new Date().toISOString() };
      atomic(keyFile, JSON.stringify(key, null, 2));
    }
    if (!key && targets.some((t) => KEYED.includes(t))) return { ok: false, msg: '这台电脑还没有 Magpie 密钥', needKey: true };
    if (d.expectedTemplate) {
      try {
        if (!isDeepStrictEqual(readTemplate(targets), d.expectedTemplate)) return { ok: false, stale: true, key: keyInfo() };
      } catch { return { ok: false, msg: '范本文件无法读取，未覆盖', key: keyInfo() }; }
    }
    const results = [];
    for (const t of targets) {
      if (!WRITERS[t]) { results.push({ target: t, ok: false, msg: '不支持' }); continue; }
      try {
        results.push({ target: t, ok: true, ...WRITERS[t]({ gateway, secret: key && key.secret, proxy: proxy || net().proxy, fallback,
          models: object(d.models) ? d.models : {}, manageModels: d.manageModels === true && object(d.models),
          template: object(d.template) ? d.template : null, source: !!d.expectedTemplate }) });
      } catch (e) { results.push({ target: t, ok: false, msg: e.message }); }
    }
    return { ok: results.every((r) => r.ok), key: key ? { id: key.id, name: key.name } : null, results };
  }

  // Watch directories so editors can replace a file by rename. Only keep the non-secret
  // template for this connection. Reuse the writers' comparison before waking the NAS.
  function watch(notify, { debounceMs = 400, warn = console.error } = {}) {
    const dirs = new Map(), dirty = new Set(), desired = new Map();
    let timer;
    function inspect() {
      const key = storedKey();
      const targets = [...dirty];
      dirty.clear();
      for (const target of targets) {
        const config = desired.get(target);
        if (!config) continue;
        if (config.failed || !key) { notify(); break; }
        try {
          const result = WRITERS[target]({ ...config, secret: key.secret, checkOnly: true });
          if (!result.changed && !result.skipped) continue;
        } catch {
          // Let the normal server request report invalid JSON, without overwriting it.
        }
        notify();
        break;
      }
    }
    function listen(dir, files, target) {
      const entry = dirs.get(dir);
      if (entry) {
        for (const file of files) entry.targets.set(file, target);
        return;
      }
      const targets = new Map(files.map((file) => [file, target]));
      try {
        const watcher = fs.watch(dir, { persistent: false }, (_, file) => {
          if (file && !targets.has(file.toLowerCase())) return;
          if (file) dirty.add(targets.get(file.toLowerCase()));
          else for (const t of targets.values()) dirty.add(t);
          clearTimeout(timer);
          timer = setTimeout(inspect, debounceMs);
          timer.unref();
        });
        dirs.set(dir, { watcher, targets });
        watcher.on('error', (e) => {
          watcher.close();
          dirs.delete(dir);
          warn('客户端配置监听中断：' + e.message);
        });
      } catch (e) { warn('客户端配置监听失败：' + e.message); }
    }
    function update(d, response) {
      for (const r of response.results || []) {
        if (!KEYED.includes(r.target)) continue;
        desired.set(r.target, { gateway: d.gateway, models: d.models, manageModels: d.manageModels,
          template: d.template, source: !!d.expectedTemplate, failed: !r.ok || !!r.skipped });
        if (r.target === 'claude') listen(claudeDir, ['settings.json'], 'claude');
        else {
          listen(ocDir, ['opencode.json', 'opencode.jsonc'], 'opencode');
          listen(path.join(ocDir, '.secrets'), ['magpie-nas.key'], 'opencode');
        }
      }
    }
    function close() {
      clearTimeout(timer);
      for (const { watcher } of dirs.values()) watcher.close();
      dirs.clear(); dirty.clear(); desired.clear();
    }
    function retain(installed) {
      for (const t of desired.keys()) if (!installed.includes(t)) desired.delete(t);
      for (const [dir, entry] of dirs) {
        for (const [file, t] of entry.targets) if (!installed.includes(t)) entry.targets.delete(file);
        if (!entry.targets.size) { entry.watcher.close(); dirs.delete(dir); }
      }
    }
    return { update, close, retain };
  }

  return { apply, keyInfo, net, watch, readTemplate };
}

module.exports = { createAgentConfig, withBypass, KEYED };

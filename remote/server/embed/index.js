// Entry point for the NAS-side embedding subsystem (Stage 1: conversations, Stage 2: memories, literature).
// Returns null when cfg is absent or disabled so existing dashboard behavior is completely unchanged.
'use strict';
const fs = require('fs');
const path = require('path');
const { createClient, DEFAULT_DIMS, DEFAULT_TASK } = require('./client');
const { RULE_VERSION } = require('./clean');
const { openStore } = require('./store');
const { createJob, parseDurationMs } = require('./job');
const { createEmbedSearch, fuseSessions } = require('./search');
const { readJsonSafe, writeJsonAtomic } = require('../lib/json-store');

function open({ cfg = null, dataDir, searchIndex = null, memoryProvider = null, litProvider = null, log = () => {}, fetchImpl = global.fetch } = {}) {
  if (!cfg || cfg.enabled === false || !cfg.url) return null;

  const dims = Number(cfg.dims) || DEFAULT_DIMS;
  const model = String(cfg.model || 'Qwen3-Embedding-4B');
  const task = String(cfg.task || DEFAULT_TASK);

  const client = createClient({
    url: cfg.url,
    key: cfg.key || '',
    keyFile: cfg.keyFile || '',
    dims,
    task,
    queryTimeoutMs: Number(cfg.queryTimeoutMs) || 2000,
    batchTimeoutMs: Number(cfg.batchTimeoutMs) || 120000,
    fetchImpl,
  });

  const store = openStore({
    dataDir,
    model,
    dims,
    task,
    ruleVersion: RULE_VERSION,
    log,
  });
  if (!store) return null;

  const job = createJob({
    client,
    store,
    searchIndex,
    memoryProvider,
    litProvider,
    dataDir,
    batchSize: Number(cfg.batchSize) || 16,
    everyMs: parseDurationMs(cfg.every, 10 * 60 * 1000),
    log,
  });

  const search = createEmbedSearch({ client, store });

  async function status() {
    const health = await client.health();
    return {
      ok: true,
      enabled: true,
      url: client.baseUrl,
      service: health,
      store: store.stats(),
      job: job.status(),
    };
  }

  function close() {
    job.stop();
    store.close();
  }

  return {
    client,
    store,
    job,
    search,
    fuseSessions,
    similarMemoryPairs: store.similarMemoryPairs,
    similarLitItems: store.similarLitItems,
    setLitProvider: job.setLitProvider,
    status,
    close,
  };
}

function openManaged({ cfg = null, dataDir, searchIndex = null, memoryProvider = null, litProvider = null, log = () => {}, fetchImpl = global.fetch } = {}) {
  const settingsFile = path.join(dataDir, 'embed-settings.json');
  let savedLitProvider = typeof litProvider === 'function' ? litProvider : null;
  let shouldAutoStart = false;
  let cur = null;

  const readOverride = () => readJsonSafe(settingsFile, null);
  const effectiveCfg = () => {
    const ov = readOverride();
    const base = (cfg && typeof cfg === 'object') ? cfg : {};
    const merged = { ...base, ...(ov && typeof ov === 'object' ? ov : {}) };
    if (!merged.url) return { ...merged, enabled: false };
    return { ...merged, enabled: merged.enabled !== false };
  };

  function resolveKeyString(eff) {
    if (!eff) return '';
    if (eff.key) return String(eff.key).trim();
    if (eff.keyFile) {
      try { return fs.readFileSync(eff.keyFile, 'utf8').trim(); } catch {}
    }
    return '';
  }

  function mount({ autoStart = shouldAutoStart } = {}) {
    if (cur) {
      try { cur.close(); } catch {}
      cur = null;
    }
    const eff = effectiveCfg();
    if (eff.enabled && eff.url) {
      try {
        cur = open({
          cfg: eff,
          dataDir,
          searchIndex,
          memoryProvider,
          litProvider: savedLitProvider,
          log,
          fetchImpl,
        });
      } catch (e) {
        log('向量检索初始化失败：' + e.message);
        cur = null;
      }
    }
    if (cur && autoStart) {
      cur.job.start();
      setImmediate(() => { if (cur) cur.job.runOnce().catch(() => {}); });
    }
    return cur;
  }

  mount({ autoStart: false });

  const jobProxy = {
    start() {
      shouldAutoStart = true;
      if (cur) cur.job.start();
    },
    stop() {
      shouldAutoStart = false;
      if (cur) cur.job.stop();
    },
    runOnce(opts) {
      return cur ? cur.job.runOnce(opts) : Promise.resolve({ ok: false, skipped: 'disabled' });
    },
    syncLitOnce(opts) {
      return cur ? cur.job.syncLitOnce(opts) : Promise.resolve({ ok: false, skipped: 'disabled' });
    },
    status() {
      return cur ? cur.job.status() : { running: false };
    },
  };

  async function status() {
    return cur ? cur.status() : { ok: true, enabled: false };
  }

  async function configView({ check = false } = {}) {
    const ov = readOverride();
    const eff = effectiveCfg();
    const k = resolveKeyString(eff);
    let service = null;
    if (cur && check) {
      try { service = await cur.client.health(); } catch (e) { service = { ok: false, error: e.message }; }
    }
    return {
      ok: true,
      enabled: !!cur,
      wantEnabled: eff.enabled !== false,
      configured: !!eff.url,
      explicit: !!(ov && typeof ov === 'object'),
      url: eff.url || '',
      model: String(eff.model || 'Qwen3-Embedding-4B'),
      dims: Number(eff.dims) || DEFAULT_DIMS,
      task: String(eff.task || DEFAULT_TASK),
      every: String(eff.every || '10m'),
      batchSize: Number(eff.batchSize) || 16,
      hasKey: !!k,
      tail: k ? k.slice(-4) : '',
      setAt: (ov && ov.setAt) || 0,
      service,
      store: cur ? cur.store.stats() : null,
      job: cur ? cur.job.status() : null,
    };
  }

  function configure(input = {}) {
    if (input.syncNow === true) {
      if (!cur) return { ok: false, msg: '向量检索当前未启用或尚未配置服务地址' };
      setImmediate(() => { if (cur) cur.job.runOnce().catch(() => {}); });
      return { ok: true };
    }
    if (input.remove === true) {
      try { fs.unlinkSync(settingsFile); } catch {}
      mount({ autoStart: shouldAutoStart });
      return { ok: true };
    }
    if (input.rebuild === true) {
      if (cur) {
        try { cur.close(); } catch {}
        cur = null;
      }
      for (const suffix of ['', '-wal', '-shm']) {
        try { fs.rmSync(path.join(dataDir, 'vectors.sqlite' + suffix), { force: true }); } catch {}
      }
      mount({ autoStart: shouldAutoStart || true });
      return { ok: true };
    }

    const prev = readOverride() || {};
    const base = (cfg && typeof cfg === 'object') ? cfg : {};
    const next = { ...prev };

    if (typeof input.enabled === 'boolean') next.enabled = input.enabled;
    if (typeof input.url === 'string') {
      const uStr = input.url.trim().replace(/\/+$/, '');
      if (uStr) {
        let u;
        try { u = new URL(uStr); } catch { return { ok: false, msg: '向量服务地址不是合法的 HTTP/HTTPS URL' }; }
        if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) {
          return { ok: false, msg: '向量服务地址需为无查询参数的 http:// 或 https:// 地址' };
        }
        next.url = uStr;
      } else if (next.enabled === false) {
        next.url = '';
      } else if (!prev.url && !base.url) {
        return { ok: false, msg: '启用向量检索请填写服务地址（如 http://remote3090:8091）' };
      }
    }
    if (typeof input.model === 'string' && input.model.trim()) {
      const m = input.model.trim();
      if (!/^[A-Za-z0-9._/:+-]{1,120}$/.test(m)) return { ok: false, msg: 'Embedding 模型名称格式无效' };
      next.model = m;
    }
    if (input.dims !== undefined && input.dims !== '') {
      const d = Math.trunc(Number(input.dims));
      if (!Number.isFinite(d) || d < 64 || d > 8192) return { ok: false, msg: '向量维度 dims 需在 64 ~ 8192 之间' };
      next.dims = d;
    }
    if (typeof input.every === 'string' && input.every.trim()) {
      const ev = input.every.trim();
      if (!/^\d+\s*(?:ms|s|m|h)?$/i.test(ev)) return { ok: false, msg: '同步周期格式示例：10m、5m、1h' };
      next.every = ev;
    }
    if (input.clearKey === true) {
      next.key = '';
      next.keyFile = '';
    } else if (typeof input.key === 'string' && input.key.trim()) {
      const k = input.key.trim();
      if (k.length > 4096 || /[\r\n]/.test(k)) return { ok: false, msg: 'API 密钥格式无效' };
      next.key = k;
    }
    next.setAt = Date.now();

    try {
      writeJsonAtomic(settingsFile, next, { indent: 2, mode: 0o600, chmod: true });
    } catch (e) {
      return { ok: false, msg: e.message };
    }
    mount({ autoStart: shouldAutoStart || next.enabled !== false });
    return { ok: true };
  }

  function close() {
    shouldAutoStart = false;
    if (cur) {
      try { cur.close(); } catch {}
      cur = null;
    }
  }

  return {
    get enabled() { return !!cur; },
    get client() { return cur ? cur.client : null; },
    get store() { return cur ? cur.store : null; },
    get search() { return cur ? cur.search : null; },
    get job() { return jobProxy; },
    fuseSessions,
    get similarMemoryPairs() { return cur ? cur.similarMemoryPairs : undefined; },
    get similarLitItems() { return cur ? cur.similarLitItems : undefined; },
    setLitProvider(fn) {
      savedLitProvider = typeof fn === 'function' ? fn : null;
      if (cur) cur.setLitProvider(savedLitProvider);
    },
    status,
    configView,
    configure,
    close,
  };
}

module.exports = { open, openManaged };

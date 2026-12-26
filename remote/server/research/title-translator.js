'use strict';
// Lightweight Gemini Flash translator + persistent NAS cache for English AI session titles (primarily agy).
// Shared by both the web dashboard (session-control.js snapshot) and desktop pets (/clippy/voice translate_titles).

const fs = require('fs');
const path = require('path');
const { runGoogleAi } = require('../ai/google-ai-api');
const { writeJsonAtomic } = require('../lib/json-store');

const MAX_CACHE_ENTRIES = 3000;
const MAX_BATCH = 24;
const FAIL_COOLDOWN_MS = 60 * 1000;
const DEBOUNCE_MS = 350;

const TRANSLATE_SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          src: { type: 'string' },
          zh: { type: 'string' },
        },
        required: ['src', 'zh'],
      },
    },
  },
  required: ['items'],
};

const SYSTEM_PROMPT = [
  '你是科研与软件工程助手，负责把简短的英文 AI 对话标题翻译为地道、紧凑的中文标题（尽量 8-18 字）。',
  '规则：',
  '1) 术语约定：desktop pet -> 桌宠，agent -> Agent，master -> Master，worker -> Worker，verifier -> Verifier。',
  '2) 保留专有名词、项目代号、模型名、主机名、文件名和专业缩写原文（如 HPC、AmeMesh、Mini-Slurm、Colab、Codex、Claude、OpenCode、CFIE、CST、FEKO、PPT、Git、Windows、Linux、pythonw.exe、remote3080、dell97、Sub-Data、Neural Em）。',
  '3) 译文自然像人写的中文工作标题，不要翻译腔、不要加句号或引号。',
  '严格按 schema 输出 JSON。',
].join('\n');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PATH_ONLY_RE = /^(?:[A-Za-z]:[\\/]|[\\/]|~[\\/])\S+$/;

function normalizeTitle(raw) {
  return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function needsTranslation(raw) {
  const s = normalizeTitle(raw);
  if (s.length < 4) return false;
  if (/[\u4e00-\u9fff]/.test(s)) return false;
  if (UUID_RE.test(s) || PATH_ONLY_RE.test(s)) return false;
  // Require at least two English words or a clear multi-char English phrase (skip bare tool/folder tokens like "main")
  const words = s.match(/[A-Za-z]{2,}/g) || [];
  return words.length >= 2;
}

function createTitleTranslator({
  dataDir = '',
  googleKey = null,
  egress = null,
  runAi = runGoogleAi,
  onUpdate = () => {},
  now = () => Date.now(),
} = {}) {
  const cacheFile = dataDir ? path.join(dataDir, 'title-translations.json') : '';
  const cache = new Map(); // normalized English -> { zh, at }
  const inFlight = new Map(); // normalized English -> Promise<string>
  const failedAt = new Map(); // normalized English -> ts
  const queued = new Set();
  let queueTimer = null;

  function load() {
    if (!cacheFile) return;
    try {
      const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      const entries = raw && typeof raw === 'object' ? (raw.entries || raw) : {};
      for (const [k, v] of Object.entries(entries)) {
        const nk = normalizeTitle(k);
        const zh = typeof v === 'string' ? normalizeTitle(v) : (v && typeof v.zh === 'string' ? normalizeTitle(v.zh) : '');
        const at = v && typeof v === 'object' && Number.isFinite(Number(v.at)) ? Number(v.at) : 0;
        if (nk && zh) cache.set(nk, { zh, at });
      }
    } catch {}
  }
  load();

  function persist() {
    if (!cacheFile) return;
    if (cache.size > MAX_CACHE_ENTRIES) {
      const sorted = [...cache.entries()].sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
      const drop = sorted.length - MAX_CACHE_ENTRIES;
      for (let i = 0; i < drop; i++) cache.delete(sorted[i][0]);
    }
    const entries = {};
    for (const [k, v] of cache) entries[k] = v;
    try {
      writeJsonAtomic(cacheFile, { v: 1, updatedAt: now(), entries }, { indent: 2 });
    } catch {}
  }

  function cachedOf(raw) {
    const k = normalizeTitle(raw);
    const hit = k ? cache.get(k) : null;
    return hit ? hit.zh : '';
  }

  async function translateBatch(batch) {
    const apiKey = googleKey && typeof googleKey.get === 'function' ? googleKey.get() : '';
    if (!apiKey || !batch.length) return {};
    const res = await runAi({
      key: apiKey,
      model: 'gemini-2.5-flash',
      effort: 'low',
      system: SYSTEM_PROMPT,
      prompt: JSON.stringify(batch),
      schema: TRANSLATE_SCHEMA,
      egress,
      timeoutMs: 18000,
    });
    const out = {};
    const ts = now();
    const wanted = new Set(batch);
    let dirty = false;
    for (const it of (res && Array.isArray(res.items) ? res.items : [])) {
      const src = normalizeTitle(it && it.src);
      const zh = normalizeTitle(it && it.zh).replace(/[。\.]+$/, '').slice(0, 60);
      if (!src || !zh || !wanted.has(src)) continue;
      cache.set(src, { zh, at: ts });
      failedAt.delete(src);
      out[src] = zh;
      dirty = true;
    }
    if (dirty) {
      persist();
      try { onUpdate(out); } catch {}
    }
    return out;
  }

  async function translateMany(rawTitles) {
    const unique = [];
    const seen = new Set();
    for (const r of Array.isArray(rawTitles) ? rawTitles : []) {
      const k = normalizeTitle(r);
      if (!k || seen.has(k) || !needsTranslation(k)) continue;
      seen.add(k);
      unique.push(k);
    }
    const map = {};
    const waitPromises = [];
    const missing = [];
    const ts = now();

    for (const k of unique) {
      const hit = cache.get(k);
      if (hit && hit.zh) {
        map[k] = hit.zh;
        continue;
      }
      if (inFlight.has(k)) {
        waitPromises.push(inFlight.get(k).then((zh) => { if (zh) map[k] = zh; }));
        continue;
      }
      const fAt = failedAt.get(k) || 0;
      if (fAt && ts - fAt < FAIL_COOLDOWN_MS) continue;
      if (missing.length < MAX_BATCH) missing.push(k);
    }

    if (missing.length > 0) {
      let resolveBatch;
      const batchPromise = new Promise((r) => { resolveBatch = r; });
      for (const k of missing) {
        inFlight.set(k, batchPromise.then((res) => (res && res[k]) || ''));
      }
      try {
        const translated = await translateBatch(missing);
        for (const k of missing) {
          if (translated[k]) map[k] = translated[k];
          else failedAt.set(k, now());
        }
        resolveBatch(translated);
      } catch {
        const failTs = now();
        for (const k of missing) failedAt.set(k, failTs);
        resolveBatch({});
      } finally {
        for (const k of missing) inFlight.delete(k);
      }
    }

    if (waitPromises.length) await Promise.all(waitPromises);
    return { ok: true, map };
  }

  function enqueue(raw) {
    const k = normalizeTitle(raw);
    if (!k || !needsTranslation(k) || cache.has(k) || inFlight.has(k) || queued.has(k)) return false;
    const fAt = failedAt.get(k) || 0;
    if (fAt && now() - fAt < FAIL_COOLDOWN_MS) return false;
    if (queued.size >= MAX_BATCH) return false;
    queued.add(k);
    if (!queueTimer) {
      queueTimer = setTimeout(() => {
        queueTimer = null;
        const batch = [...queued];
        queued.clear();
        if (batch.length) translateMany(batch).catch(() => {});
      }, DEBOUNCE_MS);
      if (queueTimer.unref) queueTimer.unref();
    }
    return true;
  }

  return {
    needsTranslation,
    cachedOf,
    translateMany,
    enqueue,
    size: () => cache.size,
  };
}

module.exports = {
  createTitleTranslator,
  needsTranslation,
  normalizeTitle,
};

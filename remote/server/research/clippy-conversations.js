'use strict';
// Server-side persistence for Clippy multi-turn conversations.
// One JSON file per conversation under <dataDir>/clippy-conversations/<id>.json,
// with an in-memory summary index built lazily on first access.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readJsonSafe, writeJsonAtomic } = require('../lib/json-store');

const ID_RE = /^c[a-z0-9]{8,40}$/;
const TITLE_MAX = 40;

function isConversationId(id) {
  return typeof id === 'string' && ID_RE.test(id);
}

function newId() {
  return 'c' + Date.now().toString(36) + crypto.randomBytes(5).toString('hex');
}

// Keep stored items bounded: litEvidence can be large and is only a fallback for paper cards.
function compactItem(item) {
  if (!item || typeof item !== 'object') return {};
  const out = { ...item };
  if (Array.isArray(out.litEvidence)) out.litEvidence = out.litEvidence.slice(0, 6);
  return out;
}

// Citations from one turn, carried into the next turn's evidence/paper/ref pools.
function citedOf(item) {
  const it = item || {};
  return {
    evidence: (Array.isArray(it.evidence) ? it.evidence : []).slice(0, 4).map((e) => ({
      event_id: e.event_id || '',
      project: e.project || '',
      machine: e.machine || '',
      cwd: e.cwd || '',
      session: e.session || '',
      quote: String(e.quote || '').slice(0, 280),
    })).filter((e) => e.event_id),
    papers: (Array.isArray(it.papers) ? it.papers : []).slice(0, 4).map((p) => ({
      zoteroKey: p.zoteroKey || '',
      citekey: p.citekey || '',
      title: p.title || '',
      year: p.year || '',
      venue: p.venue || '',
      page: p.page || 1,
      note: String(p.note || '').slice(0, 280),
      verifiedRatio: typeof p.verifiedRatio === 'number' ? p.verifiedRatio : 0,
    })).filter((p) => p.zoteroKey),
    refs: (Array.isArray(it.refs) ? it.refs : []).slice(0, 4).map((r) => ({
      kind: r.kind || '',
      id: r.id || '',
      title: r.title || '',
      date: r.date || '',
      snippet: String(r.note || r.snippet || '').slice(0, 260),
      machine: r.machine || '',
      session: r.session || '',
    })).filter((r) => r.kind && r.id),
  };
}

function answerText(item) {
  const it = item || {};
  const parts = [it.headline, it.answer];
  if (Array.isArray(it.key_results) && it.key_results.length) parts.push('关键结果：' + it.key_results.join('；'));
  return parts.filter(Boolean).join(' ').trim();
}

function summaryOf(conv) {
  const turns = Array.isArray(conv.turns) ? conv.turns : [];
  const last = turns[turns.length - 1];
  return {
    id: conv.id,
    title: conv.title || '',
    project: conv.project || '',
    scope: conv.scope || 'omni',
    created: conv.created || 0,
    updated: conv.updated || 0,
    turns: turns.length,
    lastQ: last ? String(last.q || '').slice(0, 80) : '',
    lastHeadline: last && last.item ? String(last.item.headline || '').slice(0, 80) : '',
  };
}

function createClippyConversations({ dir, maxConversations = 200, maxTurns = 60, now = () => Date.now() } = {}) {
  if (!dir) throw Error('clippy conversations: dir is required');
  let index = null; // Map id -> summary

  const fileOf = (id) => path.join(dir, id + '.json');

  function loadIndex() {
    if (index) return index;
    index = new Map();
    let names = [];
    try { names = fs.readdirSync(dir); } catch {}
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (!isConversationId(id)) continue;
      const conv = readJsonSafe(path.join(dir, name), null);
      if (conv && conv.id === id) index.set(id, summaryOf(conv));
    }
    return index;
  }

  function get(id) {
    if (!isConversationId(id)) return null;
    const conv = readJsonSafe(fileOf(id), null);
    return conv && conv.id === id ? conv : null;
  }

  function save(conv) {
    writeJsonAtomic(fileOf(conv.id), conv);
    loadIndex().set(conv.id, summaryOf(conv));
  }

  function prune() {
    const idx = loadIndex();
    if (idx.size <= maxConversations) return;
    const victims = [...idx.values()].sort((a, b) => a.updated - b.updated).slice(0, idx.size - maxConversations);
    for (const v of victims) remove(v.id);
  }

  function list({ project = null, limit = 30 } = {}) {
    const lim = Math.max(1, Math.min(200, Number(limit) || 30));
    return [...loadIndex().values()]
      .filter((s) => project === null || project === undefined || s.project === project)
      .sort((a, b) => b.updated - a.updated)
      .slice(0, lim);
  }

  function appendTurn(id, { q, scope = 'omni', project = '', item }) {
    const t = now();
    let conv = get(id);
    if (!conv) {
      conv = {
        id: newId(),
        title: String(q || '').trim().replace(/\s+/g, ' ').slice(0, TITLE_MAX),
        project: String(project || ''),
        scope: String(scope || 'omni'),
        created: t,
        updated: t,
        turns: [],
      };
    }
    conv.turns.push({ t, q: String(q || ''), scope: String(scope || 'omni'), project: String(project || ''), item: compactItem(item) });
    if (conv.turns.length > maxTurns) conv.turns = conv.turns.slice(-maxTurns);
    conv.scope = String(scope || conv.scope || 'omni');
    conv.project = String(project || '');
    conv.updated = t;
    save(conv);
    prune();
    return conv;
  }

  function remove(id) {
    if (!isConversationId(id)) return false;
    loadIndex().delete(id);
    try { fs.rmSync(fileOf(id), { force: true }); return true; } catch { return false; }
  }

  // History in the shape runClippyOmni expects: [{ q, a, cited }], oldest first.
  function historyFor(conv, n = 6) {
    const turns = conv && Array.isArray(conv.turns) ? conv.turns.slice(-n) : [];
    return turns.map((tn) => ({ q: tn.q, a: answerText(tn.item), cited: citedOf(tn.item) }));
  }

  return { list, get, appendTurn, remove, historyFor, summaryOf };
}

module.exports = { createClippyConversations, isConversationId, citedOf, answerText };

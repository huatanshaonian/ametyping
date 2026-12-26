// 下载 for agents: a small HTTP server on a local socket (a Unix socket owned by the server's user, 0600, in the
// module's own 0700 folder; a named pipe on Windows) -- never on a network address. Who can open the socket can use
// it: on the NAS that is the account the server runs as, reached by agents through SSH (mcp.js).
//   GET  /v1/limits                     what the queue allows (see downloads.limits)
//   POST /v1/downloads  { dois, by }    submit up to 20 DOIs -> { ok, results, limits }
//   GET  /v1/downloads?ids=a,b          those jobs (none given: the latest 30) -> { items, limits }
//   GET  /v1/pdf?id=                    a finished job's PDF (application/pdf; X-Job: the job as JSON)
//   GET /v1/search, POST /v1/evidence/query, GET /v1/contradictions, GET /v1/pages: read-only Zotero research
//       (/v1/search?project_only=1: only the papers of the caller's research project)
//   POST /v1/downloads also takes "tags" (labels, tags.js); the papers go into 项目文献/<项目名> of the caller's project
//   POST /v1/projects/add { keys }             papers of the library into the caller's project (projects.js)
//   GET  /v1/projects/papers                   the caller's project's papers with their PDF and card
//   POST /v1/tags/add { keys, tags }           labels onto papers of the library;  GET /v1/tags  the labels there are
// The caller's project is never what the request says: the server works it out from how ame-team bound the
// conversation (mcp-hub.js, projects.js projectOfCaller) and passes it as route(..., { caller: { project, msg } });
// the local socket has none. The same routes answer the agents' MCP coming through the server: createAgentRoutes.
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { readBody: readUtf8Body } = require('../lib/http-util');

const KEY = /^[A-Z0-9]{8}$/;
const DEFAULT_SCHEMA = 'plasma_rcs_v1';
const SCOPE_WARNING = '仅覆盖个人 Zotero 本地库；立项、查新或新点子论证时必须结合外部检索（OpenAlex/NTRS/arXiv/Web）交叉核验';
const KB_ROUTES = new Set(['GET /v1/search', 'POST /v1/evidence/query', 'GET /v1/contradictions', 'GET /v1/pages']);
const MAX_KEYS = 50;

// where the socket is when config.json does not say ("literature": { "agentSocket": ... })
const defaultSocket = (dir) => process.platform === 'win32'
  ? '\\\\.\\pipe\\ame-lit-' + crypto.createHash('sha1').update(path.resolve(dir).toLowerCase()).digest('hex').slice(0, 12)
  : path.join(dir, 'agent.sock');

const readBody = (req, cap = 64 * 1024) => readUtf8Body(req, cap, { overValue: null });

function evidencePaper(item, mirror) {
  const { title = '', year = null, citekey = '' } = mirror.item(item.zoteroKey) || {};
  return { ...item, title, year, citekey };
}

function searchPaper({ key, title, year, venue, citekey, abstract }, score) {
  return { key, title, year, venue, citekey, abstract, score };
}

// route(method, path with its query, body (parsed JSON, or null), { by }) -> { s, j } | { s: 200, buf, name, job } (a PDF)
// projects: projects.js, tagger: tags.js (none: their routes say so)
function createAgentRoutes({ downloads, kb = null, projects = null, tagger = null, audit = () => {} }) {
  // no project for this conversation: what to tell the agent
  const noProject = (caller) => '当前会话没有绑定 ame-team 项目' + (caller && caller.msg ? `（${caller.msg}）` : '') + '；没有项目的会话可以用 tags 加标签辅助分类';
  async function kbRoute(method, url, body, caller) {
    const { mirror, fulltext, kbStruct, paradigm, embed } = kb;
    const library = mirror.items();
    const newestYear = library.reduce((year, it) => Math.max(year, Number(it.year) || 0), 0) || null;
    const reply = (code, data, matched = 0) => ({ s: code, j: {
      ok: code < 400, ...data,
      coverage: { matched, library_total: library.length, newest_year: newestYear, scope_warning: SCOPE_WARNING },
    } });
    const qs = (name) => url.searchParams.get(name) || '';
    try {
      if (url.pathname === '/v1/search') {
        const q = qs('q').trim();
        if (!q) return reply(400, { msg: '缺少检索词 q' });
        const k = Math.min(50, Math.max(1, Math.trunc(Number(qs('k')) || 10)));
        // (the caller's project only: its papers -- the semantic hits looked for among more, then cut to its own)
        let scope = null, project;
        if (qs('project_only') === '1') {
          if (!projects) return reply(503, { msg: '看板服务器没有项目文献功能' });
          if (!caller || !caller.project) return reply(400, { msg: noProject(caller) });
          project = caller.project;
          scope = projects.keysOf(project) || new Set();
        }
        const inScope = (key) => !scope || scope.has(key);
        const extra = project ? { project } : {};
        let semantic = 'off';
        if (typeof embed?.search?.queryLit === 'function') {
          let result;
          try { result = await embed.search.queryLit(q, { topK: scope ? 50 : k }); } catch {}
          if (result?.ok) {
            const items = (result.items || []).flatMap(({ key, score }) => {
              const item = inScope(key) && mirror.item(key);
              return item ? [searchPaper(item, score)] : [];
            }).slice(0, k);
            return reply(200, { semantic: 'ok', ...extra, items }, items.length);
          }
          semantic = 'unavailable';
        }
        const terms = q.toLowerCase().split(/\s+/);
        const items = library.filter((it) => {
          if (!inScope(it.key)) return false;
          const text = [it.title, it.abstract].join(' ').toLowerCase();
          return terms.every((term) => text.includes(term));
        }).slice(0, k).map((it) => searchPaper(it, null));
        return reply(200, { semantic, ...extra, items }, items.length);
      }
      if (url.pathname === '/v1/evidence/query') {
        if (!kbStruct) return reply(503, { msg: '结构化知识库不可用' });
        const d = body;
        if (!d || typeof d !== 'object' || Array.isArray(d)) return reply(400, { msg: '请求体须为 JSON 对象' });
        const { schema_id: schemaId = DEFAULT_SCHEMA, filters = {}, only_verified: onlyVerified = false } = d;
        if (typeof schemaId !== 'string' || !schemaId || !filters || typeof filters !== 'object' || Array.isArray(filters) || typeof onlyVerified !== 'boolean') {
          return reply(400, { msg: 'schema_id、filters 或 only_verified 格式无效' });
        }
        const items = kbStruct.queryEvidence({ schemaId, filters, onlyVerified }).map((item) => evidencePaper(item, mirror));
        return reply(200, { items }, items.length);
      }
      if (url.pathname === '/v1/contradictions') {
        if (!paradigm) return reply(503, { msg: '矛盾分析模块不可用' });
        const schemaId = qs('schema') || DEFAULT_SCHEMA;
        const contradictions = paradigm.listContradictions(schemaId);
        const matrix = paradigm.buildMatrix(schemaId, { rowField: qs('row') || undefined, colField: qs('col') || undefined });
        return reply(200, { contradictions, matrix }, contradictions.length);
      }
      const key = qs('key');
      if (!KEY.test(key)) return reply(400, { msg: 'Zotero 条目键无效' });
      const item = mirror.item(key);
      if (!item) return reply(404, { msg: '找不到这篇' });
      const requested = (qs('pages') || '1').split(',').map((s) => s.trim());
      if (requested.some((s) => !/^[1-9]\d*$/.test(s) || !Number.isSafeInteger(Number(s)))) return reply(400, { msg: '页码须为正整数' });
      const doc = await fulltext.forItem(key);
      if (doc?.missing || !doc?.pages?.length) return reply(404, { msg: '没有可读的页文本', reason: doc?.missing || 'no-text' });
      const pages = [...new Set(requested.map(Number))].slice(0, 8).flatMap((page) => {
        const index = doc.labels ? doc.labels.indexOf(page) : page - 1;
        const text = doc.pages[index];
        return typeof text === 'string' ? [{ page, text: text.slice(0, 8000) }] : [];
      });
      return reply(200, { key, title: item.title, total_pages: doc.visionN || doc.pages.length, pages }, pages.length);
    } catch (e) { return reply(500, { msg: e.message }); }
  }

  const keysOf = (d) => { const keys = d && Array.isArray(d.keys) ? d.keys.map(String) : []; return !keys.length || keys.length > MAX_KEYS || keys.some((k) => !KEY.test(k)) ? null : keys; };
  const badKeys = { s: 400, j: { ok: false, msg: `keys 要是 1～${MAX_KEYS} 个 Zotero 条目键（8 位大写字母和数字）` } };
  async function projectRoute(method, url, body, caller) {
    if (!projects) return { s: 503, j: { ok: false, msg: '看板服务器没有项目文献功能' } };
    const add = method === 'POST' && url.pathname === '/v1/projects/add', list = method === 'GET' && url.pathname === '/v1/projects/papers';
    if (!add && !list) return null;
    if (!caller || !caller.project) return { s: 400, j: { ok: false, msg: noProject(caller) } };
    if (add) {
      const keys = keysOf(body);
      if (!keys) return badKeys;
      const r = await projects.add(keys, caller.project);
      return { s: r.ok || r.results ? 200 : 400, j: r };
    }
    const items = projects.papers(caller.project) || [];
    return { s: 200, j: { ok: true, project: caller.project, folder: `${projects.topName()}/${caller.project}`, items } };
  }
  async function tagRoute(method, url, body) {
    if (!tagger) return { s: 503, j: { ok: false, msg: '看板服务器没有文献标签功能' } };
    if (method === 'GET' && url.pathname === '/v1/tags') return { s: 200, j: { ok: true, prefix: tagger.PREFIX, items: tagger.list() } };
    if (method === 'POST' && url.pathname === '/v1/tags/add') {
      const keys = keysOf(body);
      if (!keys) return badKeys;
      const r = await tagger.tagPapers(keys, body.tags);
      return { s: r.ok || r.results ? 200 : 400, j: r };
    }
    return null;
  }

  async function route(method, raw, body = null, { by = 'agent', via = 'socket', caller = null } = {}) {
    const url = new URL(raw, 'http://local'), p = url.pathname;
    if (method === 'GET' && p === '/v1/limits') return { s: 200, j: downloads.limits() };
    if (method === 'GET' && p === '/v1/downloads') {
      const ids = String(url.searchParams.get('ids') || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 50);
      return { s: 200, j: { items: downloads.list({ ids: ids.length ? ids : null }), limits: downloads.limits() } };
    }
    if (method === 'POST' && p === '/v1/downloads') {
      const d = body;
      if (!d || !Array.isArray(d.dois)) return { s: 400, j: { ok: false, msg: '要 { "dois": ["10.xxxx/..."] }' } };
      const who = String(by || 'agent').replace(/[^\w.@\-+/ ]/g, '').slice(0, 80) || 'agent';
      const project = caller && caller.project ? caller.project : '';
      const r = downloads.submit(d.dois.map(String), { by: 'mcp:' + who, project, tags: d.tags == null ? null : d.tags });
      if (r.ok !== false && !project && !r.tags) r.projectNote = noProject(caller);
      audit('lit-agent-download', via, who, String(r.results ? r.results.filter((x) => x.ok && !x.duplicate).length : 0));
      return { s: 200, j: r };
    }
    if (method === 'GET' && p === '/v1/pdf') {
      const f = downloads.pdf(String(url.searchParams.get('id') || ''));
      if (!f.buf) return { s: 404, j: { ok: false, msg: f.msg } };
      audit('lit-agent-pdf', via, f.job.id);
      return { s: 200, buf: f.buf, name: f.name, job: f.job };
    }
    if (p.startsWith('/v1/projects/')) { const r = await projectRoute(method, url, body, caller); if (r) return r; }
    if (p === '/v1/tags' || p.startsWith('/v1/tags/')) { const r = await tagRoute(method, url, body); if (r) return r; }
    if (kb && KB_ROUTES.has(`${method} ${p}`)) return kbRoute(method, url, body, caller);
    return { s: 404, j: { ok: false, msg: 'not found' } };
  }
  return { route };
}

function createAgentSocket({ socket, downloads, gaps = null, kb, projects = null, tagger = null, log = () => {}, audit = () => {} }) {
  const routes = createAgentRoutes({ downloads, kb, projects, tagger, audit });
  const json = (res, code, o) => { const b = JSON.stringify(o); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(b) }); res.end(b); };
  const server = http.createServer(async (req, res) => {
    try {
      let body = null;
      if (req.method === 'POST') {
        const raw = await readBody(req);
        try { body = JSON.parse(raw); } catch {}
      }
      // Local maintenance only. A batch is bound to the reviewed Zotero keys and DOIs.
      if (gaps && req.url === '/v1/pdf-gaps') {
        if (req.method === 'GET') return json(res, 200, gaps.list());
        if (req.method !== 'POST' || !['batch', 'skip', 'restore'].includes(body?.action)) return json(res, 400, { ok: false });
        const result = await gaps.act(body);
        audit('lit-pdf-gaps', 'socket', body.action, String(result.results?.filter(x => x.ok).length || 0));
        return json(res, 200, result);
      }
      // (the caller's name: what the downloads' body says, as before)
      const r = await routes.route(req.method, req.url, body, { by: body && body.by, via: 'socket' });
      if (r.buf) {
        res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': r.buf.length, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(r.name)}`,
          'X-Job': encodeURIComponent(JSON.stringify(r.job)) });
        return res.end(r.buf);
      }
      json(res, r.s, r.j);
    } catch (e) { json(res, 500, { ok: false, msg: e.message }); }
  });

  function start() {
    if (process.platform !== 'win32') { try { fs.unlinkSync(socket); } catch {} }          // (left over from the last run)
    server.on('error', (e) => log('文献：下载接口的本地 socket 开不了：' + e.message));
    server.listen(socket, () => {
      if (process.platform !== 'win32') { try { fs.chmodSync(socket, 0o600); } catch {} }
      log('文献：下载接口（MCP 用）在 ' + socket);
    });
  }
  const stop = () => { try { server.close(); } catch {} if (process.platform !== 'win32') { try { fs.unlinkSync(socket); } catch {} } };
  return { start, stop, socket, route: routes.route };
}

module.exports = { createAgentSocket, createAgentRoutes, defaultSocket, evidencePaper, DEFAULT_SCHEMA, KEY };

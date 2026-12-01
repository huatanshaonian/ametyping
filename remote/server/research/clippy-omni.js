'use strict';

const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/$/, '');

const VALID_SCOPES = new Set(['project', 'all', 'lit', 'reports', 'omni']);
const VALID_MOODS = new Set(['explain', 'congratulate', 'thinking', 'alert', 'writing']);
const VALID_ACTION_KINDS = new Set([
  'add_todo',
  'save_memory',
  'launch_session',
  'submit_compute',
  'set_pool_priority',
  'memory_manage',
  'sync_fleet',
  'manage_compute',
  'clear_mesh_alerts',
  'download_papers',
]);
const VALID_LAUNCH_TOOLS = new Set(['claude', 'codex', 'opencode', 'agy']);
const VALID_MEMORY_SCOPES = new Set(['global', 'machine', 'project']);
const VALID_MEMORY_TIERS = new Set(['rule', 'brief', 'wiki']);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const ASSISTANT_SCHEMA = {
  type: 'object',
  properties: {
    mood: {
      type: 'string',
      enum: ['explain', 'congratulate', 'thinking', 'alert', 'writing'],
    },
    headline: { type: 'string' },
    answer: { type: 'string' },
    key_results: { type: 'array', items: { type: 'string' } },
    locations: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          machine: { type: 'string' },
          path: { type: 'string' },
          branch: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
          role: { type: 'string' },
        },
        required: ['machine', 'path', 'branch', 'files', 'role'],
      },
    },
    evidence_refs: { type: 'array', items: { type: 'string' } },
    paper_refs: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          ref: { type: 'string' },
          page: { type: 'integer' },
          note: { type: 'string' },
        },
        required: ['ref', 'page', 'note'],
      },
    },
    item_refs: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          ref: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['ref', 'note'],
      },
    },
    actions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: [
              'add_todo',
              'save_memory',
              'launch_session',
              'submit_compute',
              'set_pool_priority',
              'memory_manage',
              'sync_fleet',
              'manage_compute',
              'clear_mesh_alerts',
              'download_papers',
            ],
          },
          title: { type: 'string' },
          summary: { type: 'string' },
          text: { type: 'string' },
          project: { type: 'string' },
          due: { type: 'string' },
          scope: { type: 'string' },
          owner: { type: 'string' },
          tier: { type: 'string' },
          op: { type: 'string' },
          targetId: { type: 'string' },
          pools: { type: 'string' },
          until: { type: 'string' },
          count: { type: 'integer' },
          leadDays: { type: 'integer' },
          dois: { type: 'string' },
          machine: { type: 'string' },
          cwd: { type: 'string' },
          tool: { type: 'string' },
          command: { type: 'string' },
          resource: { type: 'string' },
          gpus: { type: 'integer' },
        },
        required: [
          'kind', 'title', 'summary', 'text', 'project', 'due', 'scope', 'owner',
          'tier', 'op', 'targetId', 'pools', 'until', 'count', 'leadDays', 'dois',
          'machine', 'cwd', 'tool', 'command', 'resource', 'gpus',
        ],
      },
    },
    follow_ups: { type: 'array', items: { type: 'string' } },
  },
  required: [
    'mood',
    'headline',
    'answer',
    'key_results',
    'locations',
    'evidence_refs',
    'paper_refs',
    'item_refs',
    'actions',
    'follow_ups',
  ],
};

function resolveEffectiveScope(scope, project) {
  const raw = VALID_SCOPES.has(scope) ? scope : 'project';
  const cleanProj = String(project || '').trim();
  if (raw === 'project' && !cleanProj) return 'omni';
  return raw;
}

const STOP_WORDS = new Set([
  '有没有', '做过', '什么', '怎么', '哪里', '哪个', '哪些', '位置', '结果', '如何',
  '一下', '可以', '能不能', '请问', '帮我', '查一下', '找一下', '看看', '关于', '项目',
  '目录', '文件夹', '功能', '为什么', '多少', '最近', '今天', '昨天', '本周', '我们',
]);

function extractTokens(q) {
  const text = String(q || '');
  const out = [];
  const seen = new Set();
  const push = (t) => {
    const s = String(t || '').trim();
    if (s.length < 2 || STOP_WORDS.has(s)) return;
    const low = s.toLowerCase();
    if (seen.has(low)) return;
    seen.add(low);
    out.push(s);
  };
  for (const m of text.match(/[A-Za-z0-9_.-]{2,}/g) || []) push(m);
  const zhCleaned = text.replace(/(?:帮我|请问|查一下|找一下|看看|关于|有哪些|有什么|最近|今天|昨天|本周|怎么|哪里|哪个|什么|如何|能否|可以|能不能|以及|或者|中的|里的|入库|记入|加入|保存为|沉淀为)/g, ' ');
  for (const seg of zhCleaned.match(/[\u4e00-\u9fa5]{2,12}/g) || []) {
    const parts = seg.split(/[的了是在和与及对把被让给向从到于吗呢吧啊呀有]/g).filter(Boolean);
    for (const p of parts) {
      if (p.length >= 2 && p.length <= 6) push(p);
      else if (p.length > 6) {
        push(p.slice(0, 4));
        push(p.slice(-4));
      }
      if (p.length >= 4 && p.length <= 8) {
        push(p.slice(0, 2));
        push(p.slice(-2));
      }
    }
  }
  return out.slice(0, 12);
}

// A short question or one with anaphora ("那它呢", "上面那个的残差") leans on the previous turn,
// so retrieval also uses the previous question. Long self-contained questions retrieve alone.
const FOLLOW_UP_RE = /^(?:那|它|这|那个|这个|那些|这些|上面|上述|刚才|刚刚|继续|还有|然后|另外|再|并且|以及|同样|对比一下|换成)|(?:它的|它们|这个|那个|这些|那些|上面|上述|上一|刚才|前面|同一|该方案|该算例|该目录)|[呢吗么]\s*[？?]?\s*$/;

function isFollowUpQuestion(q) {
  const s = String(q || '').trim();
  if (!s) return false;
  return s.length <= 16 || FOLLOW_UP_RE.test(s);
}

function lastHistoryTurn(history) {
  if (!Array.isArray(history) || !history.length) return null;
  const t = history[history.length - 1];
  return t && typeof t === 'object' ? t : null;
}

// Returns { rq, tokens, followUp, prevQ }: rq feeds semantic retrieval; tokens keep the current question first.
function buildRetrievalQuery(q, history) {
  const prev = lastHistoryTurn(history);
  const prevQ = prev ? String(prev.q || '').trim().slice(0, 300) : '';
  const own = extractTokens(q);
  if (!prevQ || !isFollowUpQuestion(q)) return { rq: q, tokens: own, followUp: false, prevQ };
  const seen = new Set(own.map((t) => t.toLowerCase()));
  const merged = [...own];
  for (const t of extractTokens(prevQ)) {
    if (merged.length >= 12) break;
    if (!seen.has(t.toLowerCase())) { seen.add(t.toLowerCase()); merged.push(t); }
  }
  return { rq: `${prevQ}\n${q}`, tokens: merged, followUp: true, prevQ };
}

function parsePageInt(val) {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 1) return Math.trunc(val);
  const m = /(\d+)/.exec(String(val || '').trim());
  const n = m ? parseInt(m[1], 10) : 0;
  return n >= 1 ? n : 0;
}

async function buildPaperPool({ q, tokens, effectiveScope, embed, lit }) {
  const paperPool = [];
  let litEvidence = [];
  let litContradictions = [];
  let litBenchmarks = [];

  if (!['lit', 'omni', 'all', 'project'].includes(effectiveScope) || !lit) {
    return { paperPool, litEvidence, litContradictions, litBenchmarks };
  }

  const kb = lit.kbStruct || null;
  const mirror = lit.mirror || null;
  const lowerTokens = tokens.map((t) => t.toLowerCase());
  const matchText = (txt) => {
    if (!txt) return false;
    const low = String(txt).toLowerCase();
    return lowerTokens.length ? lowerTokens.some((tk) => low.includes(tk)) : false;
  };

  const semKeys = [];
  if (embed && embed.search && typeof embed.search.queryLit === 'function') {
    try {
      const lr = await embed.search.queryLit(q, { topK: 8 }).catch(() => null);
      if (lr && lr.ok && Array.isArray(lr.items)) {
        for (const h of lr.items) if (h && h.key) semKeys.push(String(h.key));
      }
    } catch {}
  }

  const evByKey = new Map();
  const allEv = [];
  if (kb && typeof kb.listEvidence === 'function') {
    try {
      for (const schemaId of ['plasma_rcs_v1', 'aero_stealth_v1']) {
        for (const ev of kb.listEvidence(schemaId) || []) {
          if (!ev || !ev.zoteroKey) continue;
          allEv.push(ev);
          if (!evByKey.has(ev.zoteroKey)) evByKey.set(ev.zoteroKey, ev);
        }
      }
    } catch {}
  }

  // Populate legacy litEvidence / contradictions / benchmarks for backwards compatibility & context
  if (kb) {
    try {
      const pickedEv = [];
      const seenEvKey = new Set();
      const pushLitEv = (ev) => {
        if (!ev || seenEvKey.has(ev.zoteroKey) || pickedEv.length >= 6) return;
        seenEvKey.add(ev.zoteroKey);
        const item = mirror && typeof mirror.item === 'function' ? mirror.item(ev.zoteroKey) : null;
        const compactFields = {};
        for (const [fk, fv] of Object.entries(ev.fields || {})) {
          if (fv && fv.value && fv.verified) {
            compactFields[fk] = { value: String(fv.value).slice(0, 140), page: parsePageInt(fv.page) || 0 };
          }
        }
        pickedEv.push({
          zoteroKey: ev.zoteroKey,
          citekey: item && item.citekey ? item.citekey : '',
          schemaId: ev.schemaId,
          title: item ? String(item.title || '').slice(0, 120) : ev.zoteroKey,
          year: item && item.year ? item.year : '',
          verifiedRatio: ev.verifiedRatio,
          fields: compactFields,
        });
      };
      for (const k of semKeys) pushLitEv(evByKey.get(k));
      if (pickedEv.length < 6 && lowerTokens.length) {
        for (const ev of allEv) {
          const item = mirror && typeof mirror.item === 'function' ? mirror.item(ev.zoteroKey) : null;
          const hay = [item && item.title, JSON.stringify(ev.fields || {})].filter(Boolean).join(' ');
          if (matchText(hay)) pushLitEv(ev);
        }
      }
      if (effectiveScope === 'lit' && pickedEv.length < 4) {
        for (const ev of allEv) pushLitEv(ev);
      }
      litEvidence = pickedEv;

      if (typeof kb.listContradictions === 'function') {
        const allContra = kb.listContradictions() || [];
        litContradictions = allContra
          .filter((c) => !lowerTokens.length || matchText(`${c.topic || ''} ${c.summary || ''}`))
          .slice(0, 4)
          .map((c) => ({ schemaId: c.schemaId, topic: c.topic, verdict: c.verdict, summary: String(c.summary || '').slice(0, 240), status: c.status }));
        if (!litContradictions.length && (litEvidence.length || effectiveScope === 'lit')) {
          litContradictions = allContra.slice(0, 3).map((c) => ({ schemaId: c.schemaId, topic: c.topic, verdict: c.verdict, summary: String(c.summary || '').slice(0, 240), status: c.status }));
        }
      }
      if (typeof kb.listBenchmarks === 'function') {
        litBenchmarks = (kb.listBenchmarks() || []).slice(0, 4).map((b) => ({
          id: b.id,
          title: b.title,
          zoteroKeys: b.zoteroKeys,
          status: b.status,
          errorSummary: b.errorSummary,
          npzPath: b.npzPath,
        }));
      }
    } catch {}
  }

  // Build unified paperPool (P1..P8)
  const seenPaper = new Set();
  const addPaperCandidate = (zoteroKey, hint = {}) => {
    if (!zoteroKey || seenPaper.has(zoteroKey) || paperPool.length >= 8) return;
    const item = mirror && typeof mirror.item === 'function' ? mirror.item(zoteroKey) : (hint.item || null);
    const ev = evByKey.get(zoteroKey) || hint.ev || null;
    if (!item && !ev) return;
    seenPaper.add(zoteroKey);

    const anns = mirror && typeof mirror.annotationsOf === 'function' ? (mirror.annotationsOf(zoteroKey) || []) : [];
    const children = mirror && typeof mirror.childrenOf === 'function' ? (mirror.childrenOf(zoteroKey) || { notes: [] }) : { notes: [] };
    const notes = Array.isArray(children.notes) ? children.notes : [];

    // Extract verified fields and resolve page number priority:
    // 1. kbStruct verified field matching keywords with page > 0 (or any verified field with page > 0)
    // 2. matched annotation page > 0 (or first annotation with page > 0)
    // 3. fallback 1
    const compactFields = {};
    let matchedEvPage = 0;
    let anyEvPage = 0;
    if (ev && ev.fields && typeof ev.fields === 'object') {
      for (const [fk, fv] of Object.entries(ev.fields)) {
        if (!fv || !fv.value) continue;
        const pNum = parsePageInt(fv.page);
        if (fv.verified) {
          compactFields[fk] = { value: String(fv.value).slice(0, 140), page: pNum };
          if (pNum > 0) {
            if (!anyEvPage) anyEvPage = pNum;
            if (!matchedEvPage && matchText(`${fk} ${fv.value} ${fv.quote || ''}`)) matchedEvPage = pNum;
          }
        }
      }
    }

    let matchedAnn = null;
    let firstPagedAnn = null;
    for (const ann of anns) {
      if (!ann) continue;
      const pNum = parsePageInt(ann.page);
      if (pNum > 0 && !firstPagedAnn) firstPagedAnn = { ann, page: pNum };
      if (!matchedAnn && matchText(`${ann.text || ''} ${ann.comment || ''}`)) {
        matchedAnn = { ann, page: pNum || 1 };
      }
    }

    const page = matchedEvPage || anyEvPage || (matchedAnn && matchedAnn.page) || (firstPagedAnn && firstPagedAnn.page) || 1;

    // Build informative snippet
    const snippetParts = [];
    if (matchedAnn) {
      const a = matchedAnn.ann;
      snippetParts.push(`[批注 p.${matchedAnn.page}] ${String(a.text || '').slice(0, 140)}${a.comment ? ' — ' + String(a.comment).slice(0, 100) : ''}`);
    } else if (anns.length) {
      const a = anns[0];
      const ap = parsePageInt(a.page) || 1;
      snippetParts.push(`[批注 p.${ap}] ${String(a.text || '').slice(0, 120)}${a.comment ? ' — ' + String(a.comment).slice(0, 80) : ''}`);
    }
    const matchedNote = notes.find((n) => n && matchText(n.text)) || notes[0];
    if (matchedNote && matchedNote.text) {
      snippetParts.push(`[笔记] ${String(matchedNote.text).replace(/\s+/g, ' ').trim().slice(0, 140)}`);
    }
    if (Object.keys(compactFields).length) {
      const fSummary = Object.entries(compactFields)
        .slice(0, 3)
        .map(([k, v]) => `${k}: ${v.value}${v.page ? ` (p.${v.page})` : ''}`)
        .join('; ');
      snippetParts.push(`[核验证据] ${fSummary}`);
    }
    if (!snippetParts.length && item && item.abstract) {
      snippetParts.push(String(item.abstract).replace(/\s+/g, ' ').trim().slice(0, 220));
    }

    paperPool.push({
      ref: 'P' + (paperPool.length + 1),
      zoteroKey,
      citekey: (item && item.citekey) ? String(item.citekey) : '',
      title: (item && item.title) ? String(item.title) : zoteroKey,
      year: (item && item.year) ? String(item.year) : '',
      venue: (item && item.venue) ? String(item.venue) : '',
      page: Math.max(1, Math.trunc(page) || 1),
      snippet: snippetParts.join(' | ').slice(0, 320),
      verifiedRatio: ev && typeof ev.verifiedRatio === 'number' ? ev.verifiedRatio : 0,
      fields: compactFields,
    });
  };

  // 1) Semantic hits
  for (const k of semKeys) addPaperCandidate(k);

  // 2) Structured kbStruct hits
  for (const ev of litEvidence) addPaperCandidate(ev.zoteroKey);
  if (paperPool.length < 8 && lowerTokens.length) {
    for (const ev of allEv) {
      const item = mirror && typeof mirror.item === 'function' ? mirror.item(ev.zoteroKey) : null;
      const hay = [item && item.title, item && item.citekey, JSON.stringify(ev.fields || {})].filter(Boolean).join(' ');
      if (matchText(hay)) addPaperCandidate(ev.zoteroKey, { item, ev });
    }
  }

  // 3) Full Zotero mirror scan (title, citekey, abstract, tags, venue, annotations, notes)
  const allMirrorItems = mirror && typeof mirror.items === 'function' ? (mirror.items() || []) : [];
  if (paperPool.length < 8 && allMirrorItems.length && lowerTokens.length) {
    const scored = [];
    for (const it of allMirrorItems) {
      if (!it || !it.key || seenPaper.has(it.key)) continue;
      let score = 0;
      const metaHay = [
        it.title,
        it.citekey,
        it.venue,
        Array.isArray(it.tags) ? it.tags.join(' ') : '',
        Array.isArray(it.creators) ? it.creators.join(' ') : '',
      ].filter(Boolean).join(' ').toLowerCase();
      const absHay = String(it.abstract || '').toLowerCase();
      for (const tk of lowerTokens) {
        if (metaHay.includes(tk)) score += 3;
        else if (absHay.includes(tk)) score += 1;
      }
      if (mirror && typeof mirror.annotationsOf === 'function') {
        for (const ann of mirror.annotationsOf(it.key) || []) {
          if (ann && matchText(`${ann.text || ''} ${ann.comment || ''}`)) { score += 4; break; }
        }
      }
      if (mirror && typeof mirror.childrenOf === 'function') {
        const ch = mirror.childrenOf(it.key);
        for (const n of (ch && ch.notes) || []) {
          if (n && matchText(n.text)) { score += 2; break; }
        }
      }
      if (score > 0) scored.push({ it, score });
    }
    scored.sort((a, b) => b.score - a.score || ((b.it.modified || b.it.added || 0) - (a.it.modified || a.it.added || 0)));
    for (const { it } of scored) {
      if (paperPool.length >= 8) break;
      addPaperCandidate(it.key, { item: it });
    }
  }

  // 4) If effectiveScope === 'lit' and hits < 4, pad with newest items up to max 5
  if (effectiveScope === 'lit' && paperPool.length < 4 && allMirrorItems.length) {
    const newest = [...allMirrorItems]
      .filter((it) => it && it.key && !seenPaper.has(it.key))
      .sort((a, b) => ((b.added || b.modified || 0) - (a.added || a.modified || 0)) || String(b.year || '').localeCompare(String(a.year || '')));
    for (const it of newest) {
      if (paperPool.length >= 5) break;
      addPaperCandidate(it.key, { item: it });
    }
  }
  if (effectiveScope === 'lit' && paperPool.length < 4 && allEv.length) {
    for (const ev of allEv) {
      if (paperPool.length >= 5) break;
      addPaperCandidate(ev.zoteroKey, { ev });
    }
  }

  return { paperPool, litEvidence, litContradictions, litBenchmarks };
}

function summarizeReportSnippet(r) {
  if (!r || typeof r !== 'object') return '';
  const parts = [];
  for (const k of ['summary', 'overview', 'narrative']) {
    if (typeof r[k] === 'string' && r[k].trim()) parts.push(r[k].trim());
  }
  if (Array.isArray(r.highlights) && r.highlights.length) {
    parts.push('亮点：' + r.highlights.slice(0, 3).join('；'));
  }
  if (Array.isArray(r.projects) && r.projects.length) {
    const pTxt = r.projects
      .slice(0, 3)
      .map((p) => {
        const detail = p.summary || (Array.isArray(p.progress) ? p.progress.slice(0, 2).join('；') : '') || (Array.isArray(p.done) ? p.done.slice(0, 2).join('；') : '');
        return `${p.name || '项目'}：${detail}`;
      })
      .join(' | ');
    if (pTxt) parts.push(pTxt);
  }
  if (Array.isArray(r.open) && r.open.length) {
    const openTxt = r.open
      .filter((o) => !o.status || o.status === 'open')
      .slice(0, 2)
      .map((o) => o.text || o)
      .join('；');
    if (openTxt) parts.push('待推进：' + openTxt);
  }
  if (r.harness && typeof r.harness === 'object') {
    const hTxt = JSON.stringify(r.harness).slice(0, 100);
    if (hTxt && hTxt !== '{}') parts.push('工具更新：' + hTxt);
  }
  const joined = parts.join(' · ').replace(/\s+/g, ' ').trim();
  if (joined) return joined.slice(0, 280);
  return JSON.stringify(r).slice(0, 240);
}

function reportSearchHaystack(r) {
  if (!r || typeof r !== 'object') return '';
  try {
    return JSON.stringify({
      headline: r.headline,
      summary: r.summary,
      overview: r.overview,
      narrative: r.narrative,
      highlights: r.highlights,
      projects: r.projects,
      open: r.open,
      sessions: r.sessions,
      notes: r.notes,
      harness: r.harness,
      todosDone: r.todosDone,
    }).toLowerCase();
  } catch {
    return '';
  }
}

function fmtIsoDate(val) {
  if (!val) return '';
  if (typeof val === 'string' && DAY_RE.test(val.trim())) return val.trim();
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return String(val).slice(0, 10);
  return d.toISOString().slice(0, 10);
}

function buildRefPool({ q, tokens, effectiveScope, getSummary, getMail, semanticPassages = [] }) {
  if (!['reports', 'omni', 'all'].includes(effectiveScope)) return [];

  const lowerTokens = tokens.map((t) => t.toLowerCase());
  const matchText = (txt) => {
    if (!txt || !lowerTokens.length) return false;
    const low = String(txt).toLowerCase();
    return lowerTokens.some((tk) => low.includes(tk));
  };

  const reportItems = [];
  const seenReportIds = new Set();
  const summary = typeof getSummary === 'function' ? getSummary() : null;
  const reports = summary && summary.reports ? summary.reports : null;

  if (reports) {
    try {
      const candidates = [];
      // 1) draft
      if (typeof reports.get === 'function') {
        const draft = reports.get('draft');
        if (draft && typeof draft === 'object') {
          candidates.push({ id: 'draft', kindType: 'draft', raw: draft });
        }
      }
      // 2) daily reports (up to 30)
      const dailies = typeof reports.list === 'function' ? (reports.list() || []).slice(0, 30) : [];
      for (const d of dailies) {
        if (!d || !d.date) continue;
        const full = typeof reports.get === 'function' ? (reports.get(d.date) || d) : d;
        candidates.push({ id: String(full.date || d.date), kindType: 'daily', raw: full });
      }
      // 3) weekly reports (up to 8, ID must be 'week-' + w.start)
      const weeks = typeof reports.listWeeks === 'function' ? (reports.listWeeks() || []).slice(0, 8) : [];
      for (const w of weeks) {
        if (!w || !w.start) continue;
        const start = String(w.start).replace(/^week-/, '');
        const full = typeof reports.getWeek === 'function'
          ? (reports.getWeek(start) || w)
          : (typeof reports.get === 'function' ? (reports.get('week-' + start) || w) : w);
        candidates.push({ id: 'week-' + start, kindType: 'weekly', raw: full });
      }

      const pushReport = (c) => {
        if (!c || !c.id || seenReportIds.has(c.id) || reportItems.length >= 6) return;
        seenReportIds.add(c.id);
        const r = c.raw || {};
        reportItems.push({
          kind: 'report',
          id: c.id,
          title: String(r.headline || c.id),
          date: c.id,
          snippet: summarizeReportSnippet(r),
        });
      };

      for (const c of candidates) {
        const hay = `${c.id} ${c.raw?.headline || ''} ${reportSearchHaystack(c.raw)}`;
        if (matchText(hay)) pushReport(c);
      }

      const wantReportFallback = effectiveScope === 'reports' || /日报|周报|总结|今天|昨天|最近|本周|进展/.test(q);
      if (wantReportFallback && reportItems.length < 3) {
        // Include latest weekly as well if present so both daily and weekly reports are represented
        const weeklyFirst = /周报|本周/.test(q);
        const weekCands = candidates.filter((c) => c.kindType === 'weekly');
        const dayCands = candidates.filter((c) => c.kindType !== 'weekly');
        const fallbackOrder = weeklyFirst
          ? [...weekCands.slice(0, 2), ...dayCands.slice(0, 3)]
          : [...dayCands.slice(0, 2), ...weekCands.slice(0, 1), ...dayCands.slice(2)];
        for (const c of fallbackOrder) {
          if (reportItems.length >= 3) break;
          pushReport(c);
        }
      }
    } catch {}
  }

  const mailItems = [];
  const seenMailIds = new Set();
  const mailSvc = typeof getMail === 'function' ? getMail() : null;
  const mailStore = mailSvc && mailSvc.store ? mailSvc.store : null;
  if (mailStore && typeof mailStore.list === 'function') {
    try {
      const list = mailStore.list({ limit: 80 }) || [];
      const pushMail = (m) => {
        if (!m || !m.key || seenMailIds.has(m.key) || mailItems.length >= 4) return;
        seenMailIds.add(m.key);
        const fromStr = m.from ? [m.from.name, m.from.address].filter(Boolean).join(' <') + (m.from.name && m.from.address ? '>' : '') : '';
        const snip = [fromStr ? `发件人: ${fromStr}` : '', String(m.snippet || '').trim()].filter(Boolean).join(' · ').slice(0, 240);
        mailItems.push({
          kind: 'mail',
          id: String(m.key),
          title: String(m.subject || '(无主题)'),
          date: fmtIsoDate(m.date),
          snippet: snip,
        });
      };

      for (const m of list) {
        const hay = [m.subject, m.from && m.from.name, m.from && m.from.address, m.snippet].filter(Boolean).join(' ');
        if (matchText(hay)) pushMail(m);
      }

      const wantMailFallback = effectiveScope === 'reports' || /邮件|信箱|收件|通知|审稿|账单/.test(q);
      if (wantMailFallback && mailItems.length < 4) {
        for (const m of list) {
          if (mailItems.length >= 4) break;
          pushMail(m);
        }
      }
    } catch {}
  }

  const sessItems = [];
  const seenSess = new Set();
  for (const s of semanticPassages || []) {
    if (!s || !s.machine || !s.session || sessItems.length >= 4) continue;
    const sid = `${s.machine}|${s.session}`;
    if (seenSess.has(sid)) continue;
    seenSess.add(sid);
    sessItems.push({
      kind: 'session',
      id: sid,
      machine: String(s.machine),
      session: String(s.session),
      title: `${s.machine} 会话记录`,
      date: fmtIsoDate(s.t),
      snippet: String(s.snippet || '').slice(0, 260),
    });
  }

  const combined = [...reportItems, ...mailItems, ...sessItems].slice(0, 12);
  return combined.map((item, idx) => ({
    ref: 'R' + (idx + 1),
    ...item,
  }));
}

function normalizeGpuList(rawGpus) {
  if (!Array.isArray(rawGpus)) return [];
  return rawGpus
    .filter((g) => g && typeof g === 'object')
    .map((g, idx) => ({
      index: Number.isFinite(Number(g.index)) ? Math.trunc(Number(g.index)) : idx,
      name: String(g.name || ''),
      memUsedMiB: Number(g.memUsedMiB ?? g.memoryUsedMiB ?? g.usedMiB ?? 0) || 0,
      memTotalMiB: Number(g.memTotalMiB ?? g.memoryTotalMiB ?? g.totalMiB ?? 0) || 0,
      busy: Boolean(g.busy),
    }));
}

function buildComputeSnapshot({ getMachines, getComputeQueue }) {
  const byMachine = new Map();
  const ensure = (name) => {
    const clean = String(name || '').trim();
    if (!clean) return null;
    if (!byMachine.has(clean)) {
      byMachine.set(clean, {
        machine: clean,
        online: false,
        control: false,
        gpus: [],
        runningCount: 0,
        queuedCount: 0,
        computeDirs: [],
      });
    }
    return byMachine.get(clean);
  };

  // 1) Read machines (supports Map, Array, or plain object)
  const rawMachines = typeof getMachines === 'function' ? getMachines() : null;
  if (rawMachines) {
    const entries = rawMachines instanceof Map
      ? [...rawMachines.entries()]
      : Array.isArray(rawMachines)
        ? rawMachines.map((m) => [m && (m.machine || m.name), m])
        : (typeof rawMachines === 'object' ? Object.entries(rawMachines) : []);
    for (const [key, m] of entries) {
      if (!m || typeof m !== 'object') continue;
      const rec = ensure(m.machine || m.name || key);
      if (!rec) continue;
      rec.online = Boolean(m.online);
      const hasCtrlSock = m.sockets && (Array.isArray(m.sockets) || m.sockets instanceof Set)
        ? [...m.sockets].some((s) => s && s.readyState === 1 && s.remoteControlAllowed === true)
        : false;
      rec.control = Boolean(m.control || hasCtrlSock);
      const probe = m.computeProbe && typeof m.computeProbe === 'object' ? m.computeProbe : null;
      const gpus = Array.isArray(m.gpus) ? m.gpus : (probe && Array.isArray(probe.gpus) ? probe.gpus : []);
      if (gpus.length) rec.gpus = normalizeGpuList(gpus);
      const dirs = Array.isArray(m.computeDirs) ? m.computeDirs : (probe && Array.isArray(probe.computeDirs) ? probe.computeDirs : []);
      if (dirs.length) rec.computeDirs = dirs.map((d) => String(d)).slice(0, 12);
      if (Number.isFinite(Number(m.runningCount))) rec.runningCount = Math.max(0, Math.trunc(Number(m.runningCount)));
      if (Number.isFinite(Number(m.queuedCount))) rec.queuedCount = Math.max(0, Math.trunc(Number(m.queuedCount)));
    }
  }

  // 2) Merge computeQueue (supports status() or list()/topologyFor())
  const cq = typeof getComputeQueue === 'function' ? getComputeQueue() : null;
  if (cq && typeof cq === 'object') {
    try {
      if (typeof cq.status === 'function') {
        const st = cq.status();
        const mList = Array.isArray(st) ? st : (st && Array.isArray(st.machines) ? st.machines : []);
        for (const m of mList) {
          if (!m || typeof m !== 'object') continue;
          const rec = ensure(m.machine || m.name);
          if (!rec) continue;
          if (m.online !== undefined) rec.online = Boolean(m.online);
          if (m.control !== undefined) rec.control = Boolean(m.control);
          if (Array.isArray(m.gpus) && m.gpus.length) rec.gpus = normalizeGpuList(m.gpus);
          if (Array.isArray(m.computeDirs) && m.computeDirs.length) rec.computeDirs = m.computeDirs.map((d) => String(d)).slice(0, 12);
          if (Number.isFinite(Number(m.runningCount))) rec.runningCount = Math.max(0, Math.trunc(Number(m.runningCount)));
          if (Number.isFinite(Number(m.queuedCount))) rec.queuedCount = Math.max(0, Math.trunc(Number(m.queuedCount)));
        }
      }
      if (typeof cq.list === 'function') {
        const listed = cq.list();
        const jobs = listed && Array.isArray(listed.jobs) ? listed.jobs : [];
        const runByM = new Map();
        const qByM = new Map();
        for (const j of jobs) {
          if (!j || !j.machine) continue;
          ensure(j.machine);
          if (j.status === 'running') runByM.set(j.machine, (runByM.get(j.machine) || 0) + 1);
          else if (j.status === 'queued') qByM.set(j.machine, (qByM.get(j.machine) || 0) + 1);
        }
        for (const [mName, rec] of byMachine.entries()) {
          if (runByM.has(mName)) rec.runningCount = runByM.get(mName);
          if (qByM.has(mName)) rec.queuedCount = qByM.get(mName);
          if (!rec.gpus.length && typeof cq.topologyFor === 'function') {
            const topo = cq.topologyFor(mName);
            if (topo && topo.probeFresh && Array.isArray(topo.gpus) && topo.gpus.length) {
              rec.gpus = normalizeGpuList(topo.gpus);
            }
          }
        }
      }
    } catch {}
  }

  return [...byMachine.values()].slice(0, 20);
}

function buildOpenTodosSnapshot(getTodos) {
  try {
    const todos = typeof getTodos === 'function' ? getTodos() : null;
    const open = todos && typeof todos.open === 'function' ? todos.open() : [];
    if (!Array.isArray(open)) return [];
    return open.slice(0, 15).map((t) => ({
      id: String(t.id || ''),
      text: String(t.text || ''),
      project: String(t.project || ''),
      due: DAY_RE.test(String(t.due || '')) ? String(t.due) : '',
      star: Boolean(t.star),
    }));
  } catch {
    return [];
  }
}

const MEM_OWNER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

function resolveProjectOwnerId(rawVal, catalog = []) {
  const s = String(rawVal || '').trim();
  if (!s) return '';
  const hit = (Array.isArray(catalog) ? catalog : []).find(
    (p) => p && (p.id === s || String(p.name || '').toLowerCase() === s.toLowerCase())
  );
  if (hit && hit.id && MEM_OWNER_ID_RE.test(hit.id) && hit.id !== 'global') return hit.id;
  if (MEM_OWNER_ID_RE.test(s) && s !== 'global') return s;
  const slug = s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+|-+$/g, '').slice(0, 79);
  return (slug && MEM_OWNER_ID_RE.test(slug) && slug !== 'global') ? slug : '';
}

function sanitizeActions(rawActions, { catalog = [], defaultProject = '' } = {}) {
  if (!Array.isArray(rawActions)) return [];
  const out = [];
  for (const a of rawActions) {
    if (!a || typeof a !== 'object') continue;
    const kind = String(a.kind || '').trim();
    if (!VALID_ACTION_KINDS.has(kind)) continue;

    let title = String(a.title || '').trim().slice(0, 180);
    const summary = String(a.summary || '').trim().slice(0, 300);
    let text = String(a.text || '').trim().slice(0, 2000);
    let project = String(a.project || '').trim().slice(0, 100);
    const dueRaw = String(a.due || '').trim();
    const due = DAY_RE.test(dueRaw) ? dueRaw : '';

    const machine = String(a.machine || '').trim().slice(0, 80);
    const cwd = norm(String(a.cwd || '').trim()).slice(0, 300);

    const rawMemScope = String(a.scope || '').trim().toLowerCase();
    let scope = VALID_MEMORY_SCOPES.has(rawMemScope)
      ? rawMemScope
      : (project ? 'project' : (machine ? 'machine' : 'global'));
    let owner = String(a.owner || '').trim().slice(0, 80);

    const rawTier = String(a.tier || '').trim().toLowerCase();
    const tier = VALID_MEMORY_TIERS.has(rawTier) ? rawTier : 'rule';
    let op = String(a.op || '').trim().toLowerCase().slice(0, 40);
    const targetId = String(a.targetId || '').trim().slice(0, 120);
    const pools = Array.isArray(a.pools)
      ? a.pools.map((x) => String(x || '').trim()).filter(Boolean).join(',')
      : String(a.pools || '').trim().slice(0, 200);
    const until = String(a.until || '').trim().slice(0, 40);
    const rawCount = Number(a.count);
    const count = Number.isFinite(rawCount) ? Math.max(0, Math.min(100, Math.trunc(rawCount))) : 0;
    const rawLeadDays = Number(a.leadDays);
    const leadDays = Number.isFinite(rawLeadDays) && rawLeadDays > 0 ? Math.min(30, Math.trunc(rawLeadDays)) : 3;
    const dois = Array.isArray(a.dois)
      ? a.dois.map((x) => String(x || '').trim()).filter(Boolean).join(',')
      : String(a.dois || '').trim().slice(0, 1200);

    const rawTool = String(a.tool || '').trim().toLowerCase();
    const tool = VALID_LAUNCH_TOOLS.has(rawTool) ? rawTool : (kind === 'set_pool_priority' ? (rawTool || 'codex') : 'claude');

    const command = String(a.command || '').trim().slice(0, 1000);
    const rawRes = String(a.resource || '').trim().toLowerCase();
    const resource = rawRes === 'cpu' ? 'cpu' : 'gpu';
    const rawGpus = Number(a.gpus);
    const gpus = Number.isFinite(rawGpus) ? Math.max(0, Math.min(16, Math.trunc(rawGpus))) : 0;

    // Payload completeness validation per action kind
    if (kind === 'add_todo') {
      if (!text && !title) continue;
      if (!text) text = title;
      if (!title) title = text.slice(0, 80);
    } else if (kind === 'save_memory') {
      if (!text && !summary) continue;
      if (!text) text = summary;
      if (!title) title = (summary || text).slice(0, 80);
      if (scope === 'global') {
        owner = '';
      } else if (scope === 'machine') {
        owner = (owner || machine).slice(0, 80);
        if (!owner) { scope = 'global'; owner = ''; }
      } else if (scope === 'project') {
        owner = resolveProjectOwnerId(owner || project || defaultProject, catalog);
        if (!owner) { scope = 'global'; owner = ''; }
      }
    } else if (kind === 'launch_session') {
      if (!machine || !cwd) continue;
      if (!title) title = `在 ${machine} 启动 ${tool} 会话`;
    } else if (kind === 'submit_compute') {
      if (!machine || !command) continue;
      if (project) {
        const matchedProj = (Array.isArray(catalog) ? catalog : []).find(
          (p) => p && (p.id === project || String(p.name || '').toLowerCase() === project.toLowerCase())
        );
        project = matchedProj ? matchedProj.id : '';
      }
      if (!title) title = `提交算力作业 (${machine})`;
    } else if (kind === 'set_pool_priority') {
      if (!['promote', 'set-boost', 'clear-boost', 'upsert-reset-card', 'redeem-reset-card'].includes(op)) {
        op = count > 0 && until ? 'upsert-reset-card' : (until ? 'set-boost' : 'promote');
      }
      if ((op === 'set-boost' || op === 'upsert-reset-card') && !until) continue;
      if (!title) {
        title = op === 'upsert-reset-card'
          ? `登记 ${tool} 重置卡（${Math.max(1, count)} 张，${until} 过期）`
          : op === 'redeem-reset-card'
            ? `标记已兑用 1 张 ${tool} 重置卡并清除冷却`
            : op === 'set-boost'
              ? `限时提权 ${tool}（至 ${until}）`
              : op === 'clear-boost'
                ? `取消 ${tool || '全部'} 限时提权`
                : `将 ${tool} 提到能力池第 1 位`;
      }
    } else if (kind === 'memory_manage') {
      if (!['tier', 'flag', 'unflag'].includes(op)) op = 'tier';
      if (!targetId) continue;
      if (op === 'flag' && !text && !summary) continue;
      if (!title) {
        title = op === 'tier' ? `切换记忆层级为 ${tier}` : op === 'flag' ? '标黄疑似过时记忆' : '解除疑似过时标记';
      }
    } else if (kind === 'sync_fleet') {
      if (!['sync-hooks', 'sync-skills', 'update'].includes(op)) op = 'sync-hooks';
      if (op === 'update' && !machine) continue;
      if (!title) {
        title = op === 'update' ? `更新 ${machine} 的 Agent` : op === 'sync-skills' ? `下发 Skill 到 ${machine || '所有在线电脑'}` : `同步 Hook & MCP 到 ${machine || '所有在线电脑'}`;
      }
    } else if (kind === 'manage_compute') {
      if (!['prioritize', 'cancel'].includes(op)) op = 'prioritize';
      if (!targetId) continue;
      if (!title) title = op === 'cancel' ? `取消算力作业 ${targetId}` : `置顶算力作业 ${targetId}`;
    } else if (kind === 'clear_mesh_alerts') {
      if (!['dismiss', 'archive'].includes(op)) op = 'dismiss';
      if (!project || !targetId) continue;
      if (!title) title = op === 'archive' ? `归档退役节点 ${targetId}` : `清除节点 ${targetId} 的看门狗告警`;
    } else if (kind === 'download_papers') {
      if (!dois && !text) continue;
      if (!title) title = '提交 DOI 到文献下载队列';
    }

    out.push({
      kind,
      title,
      summary,
      text,
      project,
      due,
      scope,
      owner,
      tier,
      op,
      targetId,
      pools,
      until,
      count,
      leadDays,
      dois,
      machine,
      cwd,
      tool,
      command,
      resource,
      gpus,
    });
    if (out.length >= 3) break;
  }
  return out;
}

async function runClippyOmni({
  project = '',
  question = '',
  scope = 'project',
  history = [],
  model = '',
  db,
  review,
  getOverview,
  listDirs,
  getEmbed = () => null,
  getLit = () => null,
  getSummary = () => null,
  getMail = () => null,
  getMachines = () => null,
  getComputeQueue = () => null,
  getTodos = () => null,
  invokeModel,
  resolveDefaultModel,
  defaultModel,
}) {
  const q = String(question || '').trim();
  if (!q || q.length > 2000) throw Error('请输入有效的问题（1～2000 字）');

  const cleanProject = String(project || '').trim();
  const effectiveScope = resolveEffectiveScope(scope, cleanProject);
  const cat = (review && typeof review.catalog === 'function' ? review.catalog() : []) || [];

  let targetProjs = [];
  if (effectiveScope === 'project') {
    targetProjs = cat.filter((p) => p.id === cleanProject);
    if (!targetProjs.length) throw Error('找不到目标项目');
  } else if (effectiveScope === 'all' || effectiveScope === 'omni') {
    targetProjs = cat;
  } else {
    // 'lit' or 'reports': do not stuff full directory summaries
    targetProjs = [];
  }

  const { rq, tokens, followUp } = buildRetrievalQuery(q, history);
  const carried = (lastHistoryTurn(history) || {}).cited || {};
  const matchedCatalogNames = (effectiveScope === 'lit' || effectiveScope === 'reports') && tokens.length
    ? cat
        .filter((p) => tokens.some((tk) => `${p.id || ''} ${p.name || ''}`.toLowerCase().includes(tk.toLowerCase())))
        .map((p) => ({ id: p.id, name: p.name }))
    : [];

  const projData = [];
  const evidencePool = [];
  const seenEv = new Set();
  const addEv = (ev) => {
    if (!ev || !ev.event_id || seenEv.has(ev.event_id)) return;
    if (evidencePool.length >= 28) return;
    seenEv.add(ev.event_id);
    evidencePool.push({
      ref: 'E' + (evidencePool.length + 1),
      event_id: ev.event_id,
      project: ev.project || cleanProject || '',
      machine: ev.machine || '',
      cwd: ev.cwd || '',
      session: ev.session || '',
      quote: String(ev.quote || '').slice(0, 280),
    });
  };

  for (const p of targetProjs) {
    const ov = getOverview(p.id);
    const dirs = listDirs(p.id);
    for (const d of dirs) {
      if (!d.body) continue;
      for (const w of d.body.work || []) {
        const wText = JSON.stringify(w).toLowerCase();
        const hit = !tokens.length || tokens.some((tk) => wText.includes(tk.toLowerCase()));
        if (hit) {
          for (const ref of (w.evidence || []).slice(0, 2)) {
            addEv({ event_id: ref.event_id, project: p.id, machine: d.machine, cwd: d.path, session: '', quote: ref.quote });
          }
        }
      }
    }
    projData.push({
      id: p.id,
      name: p.name,
      overview: ov?.body || null,
      directories: dirs.map((d) => ({
        machine: d.machine,
        path: d.path,
        branch: d.branch || '',
        sessions: d.sessions,
        changed: d.changed,
        overview: d.body?.overview || '',
        work: (d.body?.work || []).map((w) => ({
          title: w.title,
          description: w.description,
          results: w.results,
          outputs: w.outputs,
          questions: w.questions,
        })),
        next_steps: d.body?.next_steps || [],
      })),
    });
  }

  // Follow-ups: keep the evidence the previous answer cited so the model can still quote it.
  if (followUp) {
    for (const ev of (Array.isArray(carried.evidence) ? carried.evidence : []).slice(0, 4)) addEv(ev);
  }

  // Search raw research_events by tokens in project / all / omni scopes
  if (tokens.length && db && ['project', 'all', 'omni'].includes(effectiveScope)) {
    try {
      for (const tk of tokens.slice(0, 5)) {
        const like = '%' + tk.replace(/[%_]/g, '') + '%';
        const rows = effectiveScope === 'project'
          ? db.prepare(`SELECT e.id,e.text,d.machine,d.cwd,d.session,ps.project FROM research_events e
               JOIN research_documents d ON d.id=e.document
               JOIN research_project_sources ps ON ps.document=d.id
               WHERE ps.project=? AND e.suppressed=0 AND e.text LIKE ? ORDER BY d.created DESC LIMIT 6`).all(cleanProject, like)
          : db.prepare(`SELECT e.id,e.text,d.machine,d.cwd,d.session,ps.project FROM research_events e
               JOIN research_documents d ON d.id=e.document
               JOIN research_project_sources ps ON ps.document=d.id
               WHERE e.suppressed=0 AND e.text LIKE ? ORDER BY d.created DESC LIMIT 6`).all(like);
        for (const r of rows) {
          addEv({ event_id: r.id, project: r.project || cleanProject || '', machine: r.machine, cwd: r.cwd, session: r.session, quote: r.text });
        }
      }
    } catch {}
  }

  let memories = [];
  const semanticPassages = [];
  let semanticStatus = 'off';
  const embed = typeof getEmbed === 'function' ? getEmbed() : null;
  const allMems = (() => {
    try {
      return db ? db.prepare('SELECT id,scope,owner,name,body,updated FROM memory WHERE enabled=1 ORDER BY updated DESC').all() : [];
    } catch {
      return [];
    }
  })();

  if (embed && embed.search) {
    const [memRes, sessRes] = await Promise.all([
      typeof embed.search.queryMemories === 'function'
        ? embed.search.queryMemories(rq, { topK: 15, kinds: ['memory'] }).catch(() => ({ ok: false, items: [] }))
        : Promise.resolve({ ok: false, items: [] }),
      typeof embed.search.querySessions === 'function'
        ? embed.search.querySessions(rq, { topChunks: 30, maxSessions: 8, hitsPerSession: 2 }).catch(() => ({ ok: false, sessions: [] }))
        : Promise.resolve({ ok: false, sessions: [] }),
    ]);
    if (memRes.ok || sessRes.ok) {
      semanticStatus = 'ok';
      const byId = new Map(allMems.map((m) => [m.id, m]));
      const pickedIds = new Set();
      if (memRes.ok) {
        for (const hit of memRes.items || []) {
          const m = byId.get(hit.key);
          if (m && !pickedIds.has(m.id)) {
            pickedIds.add(m.id);
            memories.push({ ...m, score: Number(Number(hit.score || 0).toFixed(3)) });
          }
        }
      }
      for (const m of allMems) {
        if (memories.length >= 30) break;
        if (!pickedIds.has(m.id)) {
          pickedIds.add(m.id);
          memories.push(m);
        }
      }
      if (sessRes.ok) {
        for (const s of sessRes.sessions || []) {
          for (const h of s.hits || []) {
            if (semanticPassages.length >= 10) break;
            semanticPassages.push({
              machine: s.machine,
              session: s.session,
              t: h.t || s.last || 0,
              role: h.role || '',
              score: Number((h.score || s.vecScore || 0).toFixed(3)),
              snippet: String(h.text || h.snippet || '').slice(0, 360),
            });
          }
          if (semanticPassages.length >= 10) break;
        }
      }
    } else {
      semanticStatus = 'unavailable';
      memories = allMems.slice(0, 30);
    }
  } else {
    memories = allMems.slice(0, 30);
  }

  const lit = typeof getLit === 'function' ? getLit() : null;
  const { paperPool, litEvidence, litContradictions, litBenchmarks } = await buildPaperPool({
    q: rq,
    tokens,
    effectiveScope,
    embed,
    lit,
  });

  const refPool = buildRefPool({
    q: rq,
    tokens,
    effectiveScope,
    getSummary,
    getMail,
    semanticPassages,
  });

  // Follow-ups: append papers / report-mail-session refs the previous answer cited, if not already pooled.
  if (followUp) {
    const havePapers = new Set(paperPool.map((p) => p.zoteroKey));
    for (const p of (Array.isArray(carried.papers) ? carried.papers : []).slice(0, 4)) {
      if (!p || !p.zoteroKey || havePapers.has(p.zoteroKey)) continue;
      havePapers.add(p.zoteroKey);
      paperPool.push({
        ref: 'P' + (paperPool.length + 1),
        zoteroKey: String(p.zoteroKey),
        citekey: String(p.citekey || ''),
        title: String(p.title || p.zoteroKey),
        year: String(p.year || ''),
        venue: String(p.venue || ''),
        page: Math.max(1, parsePageInt(p.page) || 1),
        snippet: ('[上一轮引用] ' + String(p.note || '')).slice(0, 320),
        verifiedRatio: typeof p.verifiedRatio === 'number' ? p.verifiedRatio : 0,
        fields: {},
      });
    }
    const haveRefs = new Set(refPool.map((r) => `${r.kind}:${r.id}`));
    for (const r of (Array.isArray(carried.refs) ? carried.refs : []).slice(0, 4)) {
      if (!r || !r.kind || !r.id || haveRefs.has(`${r.kind}:${r.id}`)) continue;
      haveRefs.add(`${r.kind}:${r.id}`);
      refPool.push({
        ref: 'R' + (refPool.length + 1),
        kind: String(r.kind),
        id: String(r.id),
        title: String(r.title || ''),
        date: String(r.date || ''),
        snippet: ('[上一轮引用] ' + String(r.snippet || '')).slice(0, 260),
        machine: String(r.machine || ''),
        session: String(r.session || ''),
      });
    }
  }

  const openTodos = buildOpenTodosSnapshot(getTodos);
  const computeSnapshot = buildComputeSnapshot({ getMachines, getComputeQueue });

  const recentTurns = Array.isArray(history)
    ? history.slice(-4).map((h) => ({
        q: String(h.q || '').slice(0, 300),
        a: String(h.a || '').slice(0, 600),
      }))
    : [];

  const prompt = [
    '你是 Windose 桌面上的经典 Office 回形针助手 Clippy，拥有全域知识检索与快捷代办动作预览能力。你可以综合跨设备项目档案、目录工作总结、长期记忆、Zotero 文献与深读批注、工作日报/周报、归档邮件以及实时在线设备与算力状态，精准回答用户提问。',
    `当前检索范围（scope）：${effectiveScope}。`,
    '回答要求：',
    '1. 严谨求实：严格依据输入数据回答。涉及代码/实验时，明确指出电脑（machine）、目录（path）、分支（branch）、文件（files）及量化指标（key_results）；涉及文献时标明标题、citekey/Zotero Key 与页码（page）；涉及日报/周报或邮件时准确引用日期和主题。若输入中确实无相关记录，如实说明。',
    '2. 科学表述：对于负面或受限算例结果，客观说明在特定算例/参数下的限制或适用边界，严禁使用“已证伪”等绝对化字眼。',
    '3. mood：从 ["explain", "congratulate", "thinking", "alert", "writing"] 中选择最贴切的一项。',
    '4. headline：1 句话精炼结论（放在气泡顶部）。',
    '5. answer：条理清晰的详细解答（2～5 句话）。',
    '6. locations：相关的电脑与目录 [{ machine, path, branch, files, role }]，无则返回 []。',
    '7. 引用编号映射：',
    '   - evidence_refs：从原文证据池 E1..En 中选择（如 ["E1"]），无则返回 []；',
    '   - paper_refs：从文献池 P1..Pn 中选择 [{ ref: "P1", page: 5, note: "引用要点说明" }]（page 填正整数页码，优先采用核验证据或批注页码），无则返回 []；',
    '   - item_refs：从日报/邮件/会话引用池 R1..Rn 中选择 [{ ref: "R1", note: "引用要点说明" }]，无则返回 []。',
    '8. 快捷动作预览（actions，最多 3 条，只读预览卡）：',
    '   - 仅当用户明确表达操作意图（例如“记入待办/重要计划”、“保存/沉淀为记忆”、“在某台电脑启动会话”、“提交算力/找空闲 GPU 跑脚本作业”）时才生成 actions，并在 answer 中提示用户“已在下方生成预览卡，点击确认即可执行”；',
    '   - 纯提问、检索、总结时 actions 必须返回空数组 []！',
    '   - kind 枚举：',
    '     * "add_todo"：填 title、text（待办内容）、project（项目名，无则 ""）、due（YYYY-MM-DD 或 ""）；',
    '     * "save_memory"：填 title（记忆标题）、summary、text（记忆正文）、scope（"global" | "machine" | "project"）、owner（机器名或项目标识，global 填 ""）、tier（"rule" | "brief" | "wiki"，默认 "rule"）；',
    '     * "launch_session"：填 title、machine（目标电脑）、cwd（目录）、tool（只允许 "claude" | "codex" | "opencode" | "agy"，严禁填 "kiro"！）、text（初始指令，无则 ""）；',
    '     * "submit_compute"：优先从实时算力快照中选择 online=true 且 GPU 空闲（busy=false、显存充足）的机器填 machine，填 cwd、command（运行命令）、resource（"gpu" | "cpu"）、gpus（整数 GPU 数，CPU 作业填 0）、title、summary；',
    '     * "set_pool_priority"：调整模型路由顺位/限时提权/登记重置卡：op 填 "promote" | "set-boost" | "clear-boost" | "upsert-reset-card" | "redeem-reset-card"，tool 填目标 harness（如 "codex"/"agy"/"claude"），pools 填逗号分隔池名（如 "fast-coder,flagship,heavy-reasoner"，空表示全部），until 填到期日 YYYY-MM-DD（set-boost/upsert-reset-card 必填），count 填重置卡张数，leadDays 填提前天数（默认 3），summary 填说明；',
    '     * "memory_manage"：管理已有记忆：op 填 "tier" | "flag" | "unflag"，targetId 填输入 2 中的记忆 id，tier 填 "rule"|"brief"|"wiki"（op=tier 时），text 填疑似过时原因（op=flag 时）；',
    '     * "sync_fleet"：设备同步与更新：op 填 "sync-hooks"（同步 Hook/MCP/Codex 128KB/洁净别名）| "sync-skills" | "update"（更新指定电脑 agent），machine 填机器名或 "*"（update 时必填具体机器名）；',
    '     * "manage_compute"：管理算力队列作业：op 填 "prioritize"（置顶插队）| "cancel"（取消），targetId 填作业 jobId；',
    '     * "clear_mesh_alerts"：清理看门狗告警或退役节点：op 填 "dismiss" | "archive"，project 填 projectId，targetId 填 nodeId；',
    '     * "download_papers"：提交 DOI 下载文献：dois 填逗号分隔的 DOI 列表（如 "10.1109/TAP.2020.1234567"），summary 填论文简述；',
    '   - Schema 中不适用的字符串字段统一填 ""，不适用的整数字段填 0。',
    '9. follow_ups：固定返回空数组 []。',
    '',
    recentTurns.length ? '最近对话上下文（按时间先后，最后一条是上一轮）：\n' + JSON.stringify(recentTurns) + '\n' : '',
    followUp ? '当前问题是对上一轮的追问：请结合最近对话上下文解析“它/那个/上面”等指代；上一轮引用过的证据、文献与日报已并入下方各编号池（文献与日报片段标有 [上一轮引用]），可直接引用。\n' : '',
    projData.length ? '输入 1：结构化项目总览与各目录工作总结：\n' + JSON.stringify(projData) : (matchedCatalogNames.length ? '输入 1：匹配到的项目名参考：\n' + JSON.stringify(matchedCatalogNames) : '输入 1：当前无已登记项目或不在目录总结范围内（[]）。'),
    memories.length ? '\n输入 2：相关全局与项目记忆：\n' + JSON.stringify(memories.map((m) => ({ id: m.id, scope: m.scope, owner: m.owner, tier: m.tier || 'rule', name: m.name, body: String(m.body || '').slice(0, 320) }))) : '',
    evidencePool.length ? '\n输入 3：原文证据池（编号 E1..En）：\n' + JSON.stringify(evidencePool.map(({ event_id, ...rest }) => rest)) : '',
    paperPool.length ? '\n输入 4：文献池（编号 P1..Pn，含 Zotero 条目、批注页码与核验字段）：\n' + JSON.stringify(paperPool) : '',
    (litContradictions.length || litBenchmarks.length) ? '\n输入 4b：跨论文分歧与物理基准复算：\n' + JSON.stringify({ contradictions: litContradictions, benchmarks: litBenchmarks }) : '',
    refPool.length ? '\n输入 5：日报/周报 · 归档邮件 · 跨设备会话引用池（编号 R1..Rn）：\n' + JSON.stringify(refPool) : '',
    (openTodos.length || computeSnapshot.length) ? '\n输入 6：实时系统快照（未完成计划 + 在线设备与 GPU 算力队列，仅供生成动作预览参考）：\n' + JSON.stringify({ openTodos, compute: computeSnapshot }) : '',
    '',
    '用户当前问题：',
    q,
  ].filter(Boolean).join('\n');

  const rawRes = await invokeModel({ model, prompt, schema: ASSISTANT_SCHEMA, timeoutMs: 180000 });
  const res = (rawRes && !rawRes.mood && !rawRes.answer && rawRes.data && typeof rawRes.data === 'object') ? rawRes.data : (rawRes || {});

  const evMap = new Map(evidencePool.map((e) => [e.ref, e]));
  const matchedEv = (Array.isArray(res.evidence_refs) ? res.evidence_refs : []).map((r) => evMap.get(r)).filter(Boolean);

  // Map paper_refs -> papers
  const paperMap = new Map(paperPool.map((p) => [p.ref, p]));
  const seenOutPapers = new Set();
  let papers = [];
  for (const pr of Array.isArray(res.paper_refs) ? res.paper_refs : []) {
    if (!pr || typeof pr !== 'object') continue;
    const p = paperMap.get(String(pr.ref || '').trim());
    if (!p || seenOutPapers.has(p.zoteroKey)) continue;
    seenOutPapers.add(p.zoteroKey);
    const modelPage = parsePageInt(pr.page);
    papers.push({
      zoteroKey: p.zoteroKey,
      citekey: p.citekey,
      title: p.title,
      year: p.year,
      venue: p.venue,
      page: modelPage > 0 ? modelPage : (p.page || 1),
      note: String(pr.note || '').trim() || p.snippet || '',
      verifiedRatio: p.verifiedRatio,
    });
  }
  if (effectiveScope === 'lit' && !papers.length && paperPool.length) {
    papers = paperPool.slice(0, 3).map((p) => ({
      zoteroKey: p.zoteroKey,
      citekey: p.citekey,
      title: p.title,
      year: p.year,
      venue: p.venue,
      page: p.page || 1,
      note: p.snippet || '',
      verifiedRatio: p.verifiedRatio,
    }));
  }

  // Map item_refs -> refs
  const refMap = new Map(refPool.map((r) => [r.ref, r]));
  const seenOutRefs = new Set();
  let refs = [];
  for (const ir of Array.isArray(res.item_refs) ? res.item_refs : []) {
    if (!ir || typeof ir !== 'object') continue;
    const r = refMap.get(String(ir.ref || '').trim());
    if (!r) continue;
    const dedupKey = `${r.kind}:${r.id}`;
    if (seenOutRefs.has(dedupKey)) continue;
    seenOutRefs.add(dedupKey);
    refs.push({
      kind: r.kind,
      id: r.id,
      title: r.title,
      date: r.date || '',
      snippet: r.snippet || '',
      note: String(ir.note || '').trim(),
      machine: r.machine || '',
      session: r.session || '',
    });
  }
  if (effectiveScope === 'reports' && !refs.length && refPool.length) {
    refs = refPool.slice(0, 3).map((r) => ({
      kind: r.kind,
      id: r.id,
      title: r.title,
      date: r.date || '',
      snippet: r.snippet || '',
      note: '',
      machine: r.machine || '',
      session: r.session || '',
    }));
  }

  const actions = sanitizeActions(res.actions, { catalog: cat, defaultProject: cleanProject });
  const fallbackEv = (effectiveScope === 'project' && !papers.length && !refs.length) ? evidencePool.slice(0, 2) : [];

  return {
    scope: effectiveScope,
    mood: VALID_MOODS.has(res.mood) ? res.mood : 'explain',
    headline: String(res.headline || '').trim(),
    answer: String(res.answer || '').trim(),
    key_results: Array.isArray(res.key_results) ? res.key_results.map((x) => String(x).trim()).filter(Boolean) : [],
    locations: Array.isArray(res.locations)
      ? res.locations
          .map((l) => ({
            machine: String((l && l.machine) || '').trim(),
            path: norm(String((l && l.path) || '').trim()),
            branch: String((l && l.branch) || '').trim(),
            files: Array.isArray(l && l.files) ? l.files.map((f) => String(f).trim()).filter(Boolean) : [],
            role: String((l && l.role) || '').trim(),
          }))
          .filter((l) => l.path)
      : [],
    evidence: matchedEv.length ? matchedEv : fallbackEv,
    litEvidence,
    papers,
    refs,
    actions,
    follow_ups: Array.isArray(res.follow_ups) ? res.follow_ups.map((x) => String(x).trim()).filter(Boolean).slice(0, 3) : [],
    model: model || (typeof resolveDefaultModel === 'function' ? resolveDefaultModel() : '') || defaultModel,
    semantic: semanticStatus,
  };
}

module.exports = {
  ASSISTANT_SCHEMA,
  VALID_SCOPES,
  resolveEffectiveScope,
  extractTokens,
  isFollowUpQuestion,
  buildRetrievalQuery,
  buildPaperPool,
  buildRefPool,
  buildComputeSnapshot,
  sanitizeActions,
  runClippyOmni,
};

// Pure helpers, constants, path/boundary utilities, and prompt formatters for AmeMesh.
'use strict';
const crypto = require('crypto');
const zlib = require('zlib');
const { checkBoundaries } = require('../mesh-board');
const { isPlatformInternalGitPath } = require('./git-baseline-sync');

const MAX_PROJECTS = 50;
const MAX_NODES = 60;
const MAX_EDGES = 120;
const MAX_INBOX = 30;
const MAX_TRANSFERS = 100;
const TOOLS = ['claude', 'codex', 'opencode', 'agy', 'kiro']; // coding agents a node / spawn may be

const NOISE_CWD_RE = /^(?:\/tmp(?:\/|$)|\/var\/tmp|[a-z]:\/windows\/system32|[a-z]:\/users\/[^/]+(?:\/desktop|\/downloads|\/documents\/codex|\/appdata\/local\/temp|\/appdata\/roaming\/claude\/scratch-workspaces|\/\.claude\/projects)(?:\/|$)|.*\/\.claude\/worktrees\/|.*\/\.ame-worktrees\/|.*\/ame-(?:launch|mode|key|perm)test)/i;

const SPAWN_ALLOWED_KEYS = new Set([
  'projectId', 'projectName', 'mode', 'machine', 'cwd', 'role', 'pool', 'tool', 'excludeTools', 'model', 'effort', 'api', 'pinModel',
  'alias', 'goal', 'stopCondition', 'prompt', 'boundaries', 'doneWhen', 'checks',
  'workspaceMode', 'branch', 'baseRef', 'resumeSessionId', 'lane',
  'verifierNodeId', 'maxRejects', 'asMission', 'missionName', 'mentionAlias', 'missionWorkspaces', 'parentTaskId',
  // Internal RPC / caller identity fields
  't', 'rid', 'op', 'sessionId', 'nodeId', 'fromNodeId', 'fromMachine', 'fromSessionId', 'callerCwd', 'callerPids',
]);

const isCoworkProject = (proj) => Boolean(proj && proj.mode === 'cowork');
const isAutoArchiveOnExit = (proj, node) => Boolean(
  node && (node.role === 'discuss' || (isCoworkProject(proj) && node.spawned !== false && node.role !== 'master'))
);

const cleanStr = (v, n) => (typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim().slice(0, n) : '');
const normalizeStrArray = (arr, maxLen, itemMax) =>
  (Array.isArray(arr) ? arr.map((x) => cleanStr(x, itemMax)).filter(Boolean).slice(0, maxLen) : []);
const idGen = (prefix = 'p') => `${prefix}_${crypto.randomBytes(5).toString('hex')}`;

let CRC_TABLE = null;
function crc32Of(buf, crc = 0) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf, crc);
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = ~crc >>> 0;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

function normFolderPath(p) {
  let s = String(p || '').trim().replace(/^(?:\\\\\?\\|\/\/\?\/)/, '').replace(/[\\/]+$/, '');
  if (/^[A-Za-z]:$/.test(s)) return s.toLowerCase() + '\\';
  if (/^[A-Za-z]:/.test(s)) return s.replace(/[\\/]+/g, '\\').toLowerCase();
  return s.replace(/\/+/g, '/');
}

// The project (or the nearest ancestor) the user hard-paused in 项目管理 (`paused === true`), or null. While held, every
// automatic wake, delivery, spawn and handoff waits; only direct UI actions go through. A Master's watchdog-only quiet
// wait (`watchdogPaused` without `paused`) is not a hold, and external events still lift it.
function pausedBy(proj, projects = []) {
  let p = proj;
  for (let i = 0; p && i < 6; i++) {
    if (p.paused === true && p.status !== 'completed') return p;
    p = p.parentId ? (projects || []).find((x) => x && x.id === p.parentId) : null;
  }
  return null;
}

function isSubPath(parentPath, childPath) {
  const p = normFolderPath(parentPath);
  const c = normFolderPath(childPath);
  if (!p || !c) return false;
  if (p === c) return true;
  const sep = /^[A-Za-z]:/.test(p) ? '\\' : '/';
  const prefix = p.endsWith(sep) ? p : p + sep;
  return c.startsWith(prefix);
}

// "machine:path" (a file on another computer, e.g. huatanshaonian:C:/x/y.png) -- a drive letter is not a machine
const MACHINE_PATH_RE = /^([A-Za-z0-9][A-Za-z0-9_.-]{1,59}):(?!\/\/)(.+)$/;

// Format a structured message envelope injected into a coding agent's terminal or resume prompt
function formatEnvelope({ project, fromNode, toNode, type, text, goal, stopCondition, artifacts }) {
  const senderLabel = fromNode ? `${fromNode.alias || fromNode.id} (${fromNode.machine})` : '项目管理中心';
  const lines = [];
  if (type === 'report') {
    lines.push(`[AmeMesh 节点汇报 | 项目：${project.name} | 来自：${senderLabel} -> ${toNode.alias || toNode.id}]`);
    lines.push(`汇报内容：${text}`);
    // the same file is often listed both where it was made and where it was sent ("machine:path"): keep the copy
    const all = [...new Set((Array.isArray(artifacts) ? artifacts : []).filter(Boolean).map(String))];
    const base = (a) => a.split(/[\\/]/).pop().toLowerCase();
    const sentNames = new Set(all.filter((a) => MACHINE_PATH_RE.test(a)).map(base));
    const arts = all.filter((a) => MACHINE_PATH_RE.test(a) || !sentNames.has(base(a)));
    if (arts.length) lines.push(`产出文件：${arts.slice(0, 8).join(', ')}${arts.length > 8 ? ` 等 ${arts.length} 个` : ''}`);
    lines.push('→ 检视后 mesh_review(action="approve" / "reject")');
  } else if (type === 'cowork') {
    lines.push(`[AmeMesh 平级协同消息 (Cowork) | 项目：${project.name} | 来自：${senderLabel}]`);
    if (goal) lines.push(`协同目标：${goal}`);
    lines.push(`消息内容：${text}`);
    if (stopCondition) lines.push(`阶段边界（达成即停）：${stopCondition}`);
  } else if (type === 'handoff_ready') {
    lines.push(`[AmeMesh 跨机文件传输就位通知 | 项目：${project.name}]`);
    lines.push(text);
  } else {
    lines.push(`[AmeMesh 主控任务指令 | 项目：${project.name} | 来自：${senderLabel}]`);
    if (goal || toNode.goal) lines.push(`执行目标（Goal）：${goal || toNode.goal}`);
    lines.push(`具体指令：${text}`);
    if (stopCondition || toNode.stopCondition) {
      lines.push(`停机与检视边界（Stop & Review Gate）：${stopCondition || toNode.stopCondition}（达成此条件时用 mesh_report 交卷，遇阻塞时发帖并在开头写 [blocked]，然后停止继续发散、等待检视）`);
    }
  }
  return lines.join('\n');
}

function mentionTokenOf(node) {
  if (!node) return '@master';
  const alias = String(node.alias || '').trim();
  if (alias && !/\s/.test(alias)) return `@${alias}`;
  if (node.role === 'master') return '@master';
  return `@${node.id}`;
}

function sanitizeForOpenCode(text) {
  return String(text || '').replace(/(^|[\s([{"'（【「，。；：、！？])@([#A-Za-z0-9_\u4e00-\u9fa5-]+)/g, '$1＠$2');
}

function deliverPromptFor(tool, text) {
  return (tool === 'opencode' || tool === 'codex') ? sanitizeForOpenCode(text) : text;
}

function inferToolFromSessionId(sid = '') {
  const s = String(sid || '');
  if (s.startsWith('agy:')) return 'agy';
  if (s.startsWith('codex:')) return 'codex';
  if (s.startsWith('opencode:')) return 'opencode';
  if (s.startsWith('kiro:')) return 'kiro';
  return 'claude';
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPENCODE_RAW_RE = /^ses_[A-Za-z0-9]{6,80}$/;
const INTERNAL_MESH_ID_RE = /^(?:node|proj|task|msg|evt|trig|tx)_[0-9a-f]+$/i;
const SESSION_PREFIX_ALIASES = {
  claude: '',
  cc: '',
  'claude-code': '',
  claudecode: '',
  agy: 'agy',
  antigravity: 'agy',
  codex: 'codex',
  openai: 'codex',
  opencode: 'opencode',
  oc: 'opencode',
  kiro: 'kiro',
  'kiro-cli': 'kiro',
};

function canonicalizeSessionIdBasic(rawSid) {
  const s = cleanStr(rawSid, 120);
  if (!s || s.length < 2 || /\s/.test(s) || INTERNAL_MESH_ID_RE.test(s)) return '';
  const colonIdx = s.indexOf(':');
  if (colonIdx > 0) {
    const rawPrefix = s.slice(0, colonIdx).toLowerCase();
    const rest = s.slice(colonIdx + 1).trim();
    if (!rest || /\s/.test(rest)) return '';
    if (Object.prototype.hasOwnProperty.call(SESSION_PREFIX_ALIASES, rawPrefix)) {
      const normPrefix = SESSION_PREFIX_ALIASES[rawPrefix];
      const isUuid = UUID_RE.test(rest);
      const normRest = isUuid ? rest.toLowerCase() : rest;
      if (!normPrefix) {
        // Only strip `claude:` / `cc:` alias when the inner id is a real UUID (Claude Code canonical format).
        // Preserve synthetic non-UUID ids (e.g. test fixtures like `claude:worker-1`).
        return isUuid ? normRest : `${rawPrefix}:${normRest}`;
      }
      return `${normPrefix}:${normRest}`;
    }
  }
  if (UUID_RE.test(s)) return s.toLowerCase();
  if (OPENCODE_RAW_RE.test(s)) return `opencode:${s}`;
  return s;
}

function stripKnownSessionPrefix(sid) {
  const s = String(sid || '');
  const m = /^(?:agy|codex|opencode|kiro):(.+)$/i.exec(s);
  return m ? m[1] : s;
}

// Normalize a caller-provided sessionId (accepts aliases like `claude:<uuid>`, uppercase UUIDs,
// bare `ses_...`, or bare UUIDs that uniquely match a live/stored prefixed session on the same machine).
// Never guesses a different session — only resolves prefix/casing of the exact ID provided by the caller.
function normalizeSessionId(rawSid, { machine = '', machines = null, store = null } = {}) {
  const basic = canonicalizeSessionIdBasic(rawSid);
  if (!basic) return '';
  const bare = stripKnownSessionPrefix(basic);
  const bareLower = UUID_RE.test(bare) ? bare.toLowerCase() : bare;

  if (machine && (machines || store)) {
    const liveM = machines && typeof machines.get === 'function' ? machines.get(machine) : null;
    const liveIds = liveM && liveM.sessions ? [...liveM.sessions.keys()] : [];
    if (liveIds.includes(basic)) return basic;

    // Exact bare-ID match among live sessions on this machine (e.g. caller passed bare UUID for an agy/codex session,
    // or passed `claude:<uuid>` when the live session is actually `codex:<uuid>`).
    const liveMatches = liveIds.filter((id) => {
      const idBare = stripKnownSessionPrefix(id);
      return (UUID_RE.test(idBare) ? idBare.toLowerCase() : idBare) === bareLower;
    });
    if (liveMatches.length === 1) return liveMatches[0];

    // Fallback to stored session metadata on this machine for offline/history sessions.
    if (store && typeof store.info === 'function') {
      if (store.info(machine, basic)) return basic;
      const candidates = UUID_RE.test(bareLower)
        ? [bareLower, `agy:${bareLower}`, `codex:${bareLower}`, `kiro:${bareLower}`]
        : OPENCODE_RAW_RE.test(bare)
          ? [`opencode:${bare}`]
          : [];
      const storedMatches = candidates.filter((cand) => Boolean(store.info(machine, cand)));
      if (storedMatches.length === 1) return storedMatches[0];
    }
  }

  return basic;
}

function sessionIdsMatch(a, b) {
  const na = canonicalizeSessionIdBasic(a);
  const nb = canonicalizeSessionIdBasic(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const ba = stripKnownSessionPrefix(na);
  const bb = stripKnownSessionPrefix(nb);
  if (!ba || !bb) return false;
  const la = UUID_RE.test(ba) ? ba.toLowerCase() : ba;
  const lb = UUID_RE.test(bb) ? bb.toLowerCase() : bb;
  if (la !== lb) return false;
  // Same UUID/ses_id: match if at least one side omitted tool prefix (e.g. bare UUID vs `agy:<uuid>`)
  const pa = na.includes(':') ? na.slice(0, na.indexOf(':')) : '';
  const pb = nb.includes(':') ? nb.slice(0, nb.indexOf(':')) : '';
  return !pa || !pb || pa === pb;
}

// Readable short session label for sender attribution / messages / unregistered-session attribution.
function shortSidLabel(rawSid) {
  const s = String(rawSid || '').trim();
  if (!s) return '';
  const cut = s.indexOf(':');
  const core = cut >= 0 ? s.slice(cut + 1) : s;
  const cleaned = core.replace(/[^A-Za-z0-9_-]/g, '') || s;
  return cleaned.slice(0, 8);
}

function summarizeSnapshot(snap, includeTree = false) {
  if (!snap || typeof snap !== 'object') return null;
  if (includeTree) return snap;
  return {
    sep: snap.sep,
    freeBytes: snap.freeBytes,
    totalBytes: snap.totalBytes,
    gitBranch: snap.gitBranch ?? null,
    count: snap.count || 0,
    truncated: !!snap.truncated,
    scannedAt: snap.scannedAt || 0,
  };
}

function summarizeCatalogItem(item, includeTree = false) {
  if (!item || typeof item !== 'object') return item;
  return {
    ...item,
    snapshot: summarizeSnapshot(item.snapshot, includeTree),
  };
}

function compactProjectForRpc(proj) {
  if (!proj || typeof proj !== 'object') return proj;
  return {
    id: proj.id,
    name: proj.name,
    mode: proj.mode === 'cowork' ? 'cowork' : 'team',
    parentId: proj.parentId || '',
    parentName: proj.parentName || '',
    ...(proj.independentMissions ? { independentMissions: true } : {}),
    ...(proj.parentIndependentMode ? { parentIndependentMode: true } : {}),
    strictMaster: Boolean(proj.strictMaster),
    memoryOwnerId: proj.memoryOwnerId || proj.parentId || proj.id,
    groupId: proj.groupId || '',
    status: proj.status || (proj.watchdogPaused ? 'paused' : 'active'),
    workspacesLocked: !!proj.workspacesLocked,
    paused: proj.paused === true,
    watchdogPaused: !!proj.watchdogPaused,
    watchdogPausedAt: proj.watchdogPausedAt || 0,
    watchdogPauseReason: proj.watchdogPauseReason || '',
    completedAt: proj.completedAt || 0,
    completedSummary: proj.completedSummary || '',
    ...(Array.isArray(proj.missions) ? { missions: proj.missions } : {}),
    ...(proj.parentSummary ? { parentSummary: proj.parentSummary } : {}),
    ...(Array.isArray(proj.siblings) ? { siblings: proj.siblings } : {}),
    retroProfile: proj.retroProfile || null,
    boardSeq: proj.boardSeq || 0,
    workspaces: (proj.workspaces || []).map((w) => ({
      machine: w.machine,
      path: w.path,
      mode: w.mode,
      tag: w.tag || '',
    })),
    nodes: (proj.nodes || []).map((n) => ({
      id: n.id,
      machine: n.machine,
      sessionId: n.sessionId || '',
      alias: n.alias || '',
      role: n.role || 'worker',
      tool: n.tool || '',
      pool: n.pool || '',
      model: n.model || '',
      cwd: n.cwd || '',
      workspaceMode: n.workspaceMode || 'inherit',
      worktreeBranch: n.worktreeBranch || '',
      reviewStatus: n.reviewStatus || 'running',
      ...(n.archived ? { archived: true } : {}),
      liveState: n.liveState || '',
      lastReport: n.lastReport || '',
    })),
    edges: proj.edges || [],
    tasks: proj.tasks || [],
    channels: proj.channels || [],
    eventsCount: (proj.events || []).length,
    transfersCount: (proj.transfers || []).length,
    triggersCount: (proj.triggers || []).length,
  };
}

function normalizeBoundariesForRepo(boundaries, roots) {
  if (!Array.isArray(boundaries) || !boundaries.length) return [];
  const normRoots = [];
  for (const r of Array.isArray(roots) ? roots : []) {
    const s = String(r || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (s && !normRoots.includes(s)) normRoots.push(s);
    // Git for Windows from an MSYS shell reports the root as /g/repo: also compare it as G:/repo.
    const drive = /^\/([A-Za-z])(\/.*)?$/.exec(s);
    const win = drive ? `${drive[1].toUpperCase()}:${drive[2] || ''}` : '';
    if (win && !normRoots.includes(win)) normRoots.push(win);
  }
  const out = [];
  const pushUnique = (v) => { if (v && !out.includes(v)) out.push(v); };
  for (const raw of boundaries) {
    const b = String(raw || '').trim();
    if (!b) continue;
    pushUnique(b);
    const bSlash = b.replace(/\\/g, '/').replace(/\/+$/, '');
    const isAbs = /^[A-Za-z]:\//.test(bSlash) || bSlash.startsWith('/');
    if (!isAbs || !normRoots.length) continue;
    const winAbs = /^[A-Za-z]:\//.test(bSlash);
    const bCmp = winAbs ? bSlash.toLowerCase() : bSlash;
    for (const root of normRoots) {
      const rCmp = (winAbs || /^[A-Za-z]:\//.test(root)) ? root.toLowerCase() : root;
      if (bCmp === rCmp) {
        pushUnique('**');
      } else if (bCmp.startsWith(rCmp + '/')) {
        const rel = bSlash.slice(root.length + 1).replace(/^\/+/, '');
        if (rel) pushUnique(rel);
      }
    }
  }
  return out;
}

function evaluateGitAudit(node, gitAudit, explicitBoundaries, peerBoundaries) {
  if (!gitAudit || !gitAudit.checked || !gitAudit.isGit) return null;
  const repoRoots = [
    gitAudit.repoRoot,
    gitAudit.cwd,
    node && node.cwd,
    node && node.worktreeParentRepo,
  ].filter(Boolean);
  const rawBoundaries = (Array.isArray(explicitBoundaries) && explicitBoundaries.length)
    ? explicitBoundaries
    : (node && Array.isArray(node.boundaries) ? node.boundaries : []);
  const boundaries = normalizeBoundariesForRepo(rawBoundaries, repoRoots);
  const normPeerBoundaries = normalizeBoundariesForRepo(peerBoundaries, repoRoots);
  const rawChangedFiles = (Array.isArray(gitAudit.changedFiles) ? gitAudit.changedFiles : [])
    .filter((f) => !isPlatformInternalGitPath(f));
  const curFingerprints = (gitAudit.fingerprints && typeof gitAudit.fingerprints === 'object') ? gitAudit.fingerprints : null;
  const baseline = node && node.gitBaseline && Array.isArray(node.gitBaseline.files) ? node.gitBaseline : null;
  let changedFiles = rawChangedFiles;
  let baselineExcludedCount = 0;
  if (baseline && baseline.files.length) {
    const baseSet = new Set(baseline.files.map((f) => String(f || '').replace(/\\/g, '/')));
    const baseFp = (baseline.fingerprints && typeof baseline.fingerprints === 'object') ? baseline.fingerprints : null;
    changedFiles = rawChangedFiles.filter((f) => {
      const nf = String(f || '').replace(/\\/g, '/');
      if (!baseSet.has(nf)) return true;
      if (baseFp && curFingerprints && typeof baseFp[nf] === 'string' && typeof curFingerprints[nf] === 'string') {
        if (baseFp[nf] !== curFingerprints[nf]) return true;
      }
      baselineExcludedCount += 1;
      return false;
    });
  }
  const rawCommitted = (Array.isArray(gitAudit.committedFiles) ? gitAudit.committedFiles : [])
    .filter((f) => !isPlatformInternalGitPath(f));
  if (rawCommitted.length || changedFiles.length) {
    const merged = [];
    const seen = new Set();
    for (const f of [...changedFiles, ...rawCommitted]) {
      const nf = String(f || '').replace(/\\/g, '/').trim();
      if (nf && !seen.has(nf)) {
        seen.add(nf);
        merged.push(nf);
      }
    }
    changedFiles = merged;
  }
  const res = checkBoundaries(boundaries, changedFiles);
  const ownChangedCount = changedFiles.length - res.outOfBounds.length;
  let finalOutOfBounds = res.outOfBounds;
  let peerChangedFiles = [];
  if (res.outOfBounds.length > 0 && normPeerBoundaries.length > 0) {
    const peerRes = checkBoundaries(normPeerBoundaries, res.outOfBounds);
    const trueOobSet = new Set(peerRes.outOfBounds);
    finalOutOfBounds = peerRes.outOfBounds;
    peerChangedFiles = res.outOfBounds.filter((f) => !trueOobSet.has(f));
  }
  // HEAD moved since the node's baseline but the agent could not list the commits (older agent, no diff base):
  // the work was committed, so a clean tree is not "no changes".
  const baseHead = node && node.gitBaseline && typeof node.gitBaseline.headSha === 'string' ? node.gitBaseline.headSha : '';
  const committedUnlisted = Boolean(baseHead && gitAudit.headSha && baseHead !== gitAudit.headSha && !rawCommitted.length);
  const emptyChange = boundaries.length > 0 && ownChangedCount === 0 && !committedUnlisted;
  return {
    checked: true,
    isGit: true,
    changedFiles: changedFiles.slice(0, 100),
    outOfBounds: finalOutOfBounds,
    emptyChange,
    ...(baselineExcludedCount > 0 ? { baselineExcludedCount } : {}),
    ...(committedUnlisted ? { committedUnlisted: true } : {}),
    ...(peerChangedFiles.length > 0 ? { peerChangedFiles: peerChangedFiles.slice(0, 100) } : {}),
    ok: finalOutOfBounds.length === 0 && !emptyChange,
  };
}

function formatAuditWarnings(auditRes) {
  if (!auditRes || auditRes.ok) return [];
  const warnings = [];
  if (auditRes.outOfBounds.length) {
    warnings.push(`[边界对账告警] 改动了允许边界之外的文件：${auditRes.outOfBounds.join(', ')}`);
  }
  if (auditRes.emptyChange) {
    const hasPeerOnly = Array.isArray(auditRes.peerChangedFiles) && auditRes.peerChangedFiles.length > 0;
    const hasOutOfBounds = Array.isArray(auditRes.outOfBounds) && auditRes.outOfBounds.length > 0;
    warnings.push(
      hasPeerOnly
        ? '[边界对账告警] 声明完成但允许边界内未检测到任何文件改动（工作区仅有同目录同伴改动）'
        : (hasOutOfBounds
          ? '[边界对账告警] 允许边界内未检测到任何文件改动（上述改动均在允许边界之外）'
          : '[边界对账告警] 声明完成但工作区 git status 未检测到任何文件改动')
    );
  }
  return warnings;
}

// Codex's Windows sandbox denies SMB shares (\\host\share) even with network_access (measured 2026-12-19,
// codex-cli 0.179: only danger-full-access can read them), so a node that works in or with such a path is
// given another harness. Returns the UNC path that triggers it, or ''.
const UNC_RE = /^(?:\\\\|\/\/)[^\\/]+[\\/]/;
function uncWorkspaceOf(proj, machine, cwd = '') {
  if (UNC_RE.test(String(cwd || ''))) return String(cwd);
  const ws = ((proj && proj.workspaces) || []).find((w) => w && (!machine || !w.machine || w.machine === machine) && UNC_RE.test(String(w.path || '')));
  return ws ? String(ws.path) : '';
}

// Shared quota/rate-limit pattern (reused by mesh-watchdog and launch failure classification).
const QUOTA_ERR_RE = /429|RESOURCE_EXHAUSTED|out of credits|credits exhausted|quota|usage limit|rate limit|limit reached|hit your limit|too many requests/i;

// A session's last line (lastAct) for the watchdog. A line describing what the node is doing ("在跑：<command>",
// written by the hooks) is no error even when the command has "fail" in it. Error lines are what the hooks and CLIs
// write for a failure ("出错了：…", "API Error …", "Error: …").
const ACTIVITY_LINE_RE = /^\s*(在跑：|在读 |在改 |在写 |在找|在搜 |在看网页 |派了个助手：|正在：|在整理待办|在用技能 |在用 )/;
const ERROR_LINE_RE = /^\s*(出错了：|API Error|Error[:\s]|\[?error\]?:|Traceback|Exception|错误[:：]|失败[:：])/i;
// limit messages the CLIs print in plain text (a Claude limit notice, Codex's "You've hit your usage limit", Gemini's
// RESOURCE_EXHAUSTED ...): specific enough to count even outside an error line
const QUOTA_NOTICE_RE = /usage limit reached|hit your (usage )?limit|limit will reset|limit (resets|reset at)|5-hour limit|weekly limit|quota (has been |is )?exhausted|exhausted your|RESOURCE_EXHAUSTED|429 Too Many Requests|rate_limit_error|out of credits|credits exhausted/i;

// quota / rate limit: the broad pattern only on a real error line or an error state; in plain text only a
// CLI's own limit notice (an agent writing "处理了 rate limit 重试" is not out of quota)
function looksLikeQuotaError(text, state = '') {
  const s = String(text || '');
  if (!s || ACTIVITY_LINE_RE.test(s)) return false;
  if (state === 'error' || ERROR_LINE_RE.test(s)) return QUOTA_ERR_RE.test(s);
  return s.length <= 400 && QUOTA_NOTICE_RE.test(s);
}

// W4: a line that reports an error (not one that describes running a command whose text mentions "fail")
function looksLikeErrorLine(text, state = '') {
  const s = String(text || '');
  if (state === 'error') return true;
  if (!s || ACTIVITY_LINE_RE.test(s)) return false;
  return ERROR_LINE_RE.test(s) || /\b(error|exception|traceback|enoent|eacces)\b/i.test(s.slice(0, 120));
}
// Deterministic machine / directory / worktree refusals checked before QUOTA_ERR_RE so stderr like "disk quota exceeded" never cools down models.
const LAUNCH_FATAL_RE = /不在允许浏览的范围内|找不到这个文件或文件夹|找不到这个文件夹|这不是文件夹|路径不对|受保护，不能查看|没开放文件浏览|没开远程控制|未开启远程控制|不在线|机器响应超时|发送控制指令失败|糖糖没在运行|没勾「允许远程控制」|目标目录不是 Git 仓库|创建 git worktree 失败|启动入口格式已更新|无效请求/;
const LAUNCH_CANDIDATE_MISSING_RE = /^找不到\s*(?:opencode|codex|agy|kiro-cli|claude(?:\.exe)?)\b|本地启动入口不可用/i;

// Prefer actual binary probe (`installed`, reported by harness.find) over config-folder presence (`present`).
function isClientInstalled(c) {
  if (!c || !c.id) return false;
  return typeof c.installed === 'boolean' ? c.installed : Boolean(c.present);
}

function hasMachineHarnessInventory(m) {
  const clients = Array.isArray(m && m.mcpStatus && m.mcpStatus.clients) ? m.mcpStatus.clients : [];
  return clients.some((c) => c && typeof c.installed === 'boolean');
}

// Classify a `launch` RPC failure:
//   'quota' — rate limit / quota hit (cool down globally & try next candidate)
//   'skip'  — CLI or local launch entry unavailable on this machine (skip in this call only, no global cooldown)
//   'abort' — machine / directory / permission / control / worktree / unknown error (stop immediately, no cooldown, not pool exhaustion)
function classifyLaunchFailure(msg) {
  const text = String(msg || '').trim();
  if (!text) return 'abort';
  if (LAUNCH_FATAL_RE.test(text)) return 'abort';
  if (LAUNCH_CANDIDATE_MISSING_RE.test(text)) return 'skip';
  if (QUOTA_ERR_RE.test(text)) return 'quota';
  return 'abort';
}

// Harnesses that, started with no model, open on whatever model they used last (OpenCode: its TUI's model.json;
// agy: its last session's model) rather than a configured default: an explicit spawn of one needs a model or a pool.
const MODEL_REQUIRED_TOOLS = ['opencode', 'agy'];

// pool name -> the models a harness has in it ({} when none)
function toolModelsByPool(pools, tool) {
  const out = {};
  const h = String(tool || '').toLowerCase();
  for (const [name, list] of Object.entries(pools || {})) {
    const models = (Array.isArray(list) ? list : []).filter((c) => c && String(c.harness || '').toLowerCase() === h).map((c) => c.model || '(默认)');
    if (models.length) out[name] = models;
  }
  return out;
}
function toolPoolHint(pools, tool) {
  const by = toolModelsByPool(pools, tool);
  const lines = Object.entries(by).map(([name, models]) => `  ${name}：${models.join('、')}`);
  return lines.length ? lines.join('\n') : `  （没有哪个模型池含 ${tool} 的候选）`;
}

// How a handoff picks its successor's harness and model:
//   tool + model -> exactly that (direct);  tool alone -> that harness directly, except agy / opencode, which would
//   open on their last model: they take a model from the predecessor's pool among their own candidates (same tier);
//   tool + pool -> that harness's candidates of the pool only;  no tool -> the pool.
function handoffRoutePlan({ tool = '', model = '', pool = '', pools = {}, fallbackPool = 'fast-coder' } = {}) {
  const needsPool = Boolean(tool && !model && MODEL_REQUIRED_TOOLS.includes(tool));
  const direct = Boolean(tool && (model || (!pool && !needsPool)));
  const toolInPool = Boolean(tool && !direct);
  const effectivePool = direct ? '' : (pool || fallbackPool);
  if (toolInPool && !(toolModelsByPool(pools, tool)[effectivePool] || []).length) {
    return { error: `模型池「${effectivePool}」里没有 ${tool} 的候选，交接没有进行。各组里 ${tool} 的候选：\n${toolPoolHint(pools, tool)}\n请指定 pool 或 model 再交接。` };
  }
  return { direct, toolInPool, pool: effectivePool };
}

// The router exclude keys ("harness|model") of every Codex candidate in a pool.
function codexCandidateKeys(pools, poolName) {
  const list = (pools && Array.isArray(pools[poolName])) ? pools[poolName] : [];
  return list.filter((c) => c && String(c.harness || '').toLowerCase() === 'codex').map((c) => `${String(c.harness).trim()}|${String(c.model || '').trim()}`);
}

const AGY_SLUG_CHECK_RE = /^[a-z0-9][a-z0-9._/-]{0,119}$/;
const AGY_LABEL_EXACT = {
  'orchestrator (neon)': 'gemini-pro-orchestrator-neon',
  'orchestrator (carbon)': 'gemini-pro-orchestrator',
};

const AGY_DISPLAY_SAFE_RE = /^(?:gemini|claude|orchestrator|gpt)\b[A-Za-z0-9 ._()+-]{0,100}$/i;

function agyModelSlug(raw) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s || /^none$/i.test(s)) return '';
  if (AGY_SLUG_CHECK_RE.test(s)) return s;
  if (!AGY_DISPLAY_SAFE_RE.test(s)) return '';
  const low = s.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(AGY_LABEL_EXACT, low)) return AGY_LABEL_EXACT[low];
  let base = low, effort = '';
  const ef = /^(.*?)\s*\((none|low|medium|high|xhigh|max)\)\s*$/i.exec(base);
  if (ef) { base = ef[1].trim(); effort = ef[2].toLowerCase(); }
  const gem4 = /^gemini(?:\s+4)?\s+(neon|carbon|hydrogen)$/.exec(base);
  if (gem4) return `gemini-4-${gem4[1]}${effort ? '-' + effort : ''}`;
  if (base === 'gemini helium') return `gemini-helium${effort ? '-' + effort : ''}`;
  const cl = /^claude\s+(opus|sonnet|haiku)(?:\s+([0-9]+(?:\.[0-9]+)*))?$/.exec(base);
  if (cl) return `claude-${cl[1]}${cl[2] ? '-' + cl[2].replace(/\./g, '-') : ''}${effort ? '-' + effort : ''}`;
  const slugBase = base.replace(/\./g, '-').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!slugBase) return '';
  const cand = `${slugBase}${effort ? '-' + effort : ''}`;
  return AGY_SLUG_CHECK_RE.test(cand) ? cand : '';
}

// Normalize a session's stored/live model ({ providerID, id } or string) to a clean CLI model string.
function sessionModelString(modelField, sessionId = '') {
  const sid = String(sessionId || '');
  let raw = '';
  if (typeof modelField === 'string') raw = modelField.trim();
  else if (modelField && typeof modelField === 'object') {
    raw = (sid.startsWith('opencode:') && modelField.providerID && modelField.id)
      ? `${modelField.providerID}/${modelField.id}`
      : String(modelField.id || '').trim();
  }
  if (!raw) return '';
  if (sid.startsWith('agy:')) return agyModelSlug(raw) || (AGY_SLUG_CHECK_RE.test(raw) ? raw : '');
  if (sid.startsWith('kiro:') && raw.toLowerCase() === 'auto') return '';
  return cleanStr(raw, 120);
}

function meshNodeProtocolLines(isReadOnly = false, isDiscuss = false, isCowork = false) {
  if (isDiscuss) {
    return [
      '- 黑板与转达：可用 mesh_board_read 按 #楼层号 查阅项目历史背景；日常与用户讨论无需发帖、也无需调用 mesh_report 交卷；当用户明确要求将新想法或定稿结论转达主控时，调用 mesh_board_post 简要发帖并 at+主控别名（如 @master）。',
      '- 退出与归档：讨论结束由用户在终端输入原生 /exit 或直接关闭窗口，系统会自动将本节点归档保留痕迹。长耗时计算可用 mesh_run，跨机传文件直接调 mesh_transfer。',
    ];
  }
  if (isCowork) {
    return [
      '- 轻量平级协同（Cowork）：进展、提问或结论直接用 mesh_send 发给搭档，或在共享黑板用 mesh_board_post 并用 at+对方别名 点名（用 #楼层号 引用历史，勿复制粘贴长文）；无需调 mesh_report 交卷。若本轮干完把结论写在最后一段回复里直接停下，系统会自动把你的最后回复单向转交给最后与你对话的搭档。',
      '- 隔离工作树与收尾权限：如已自动切出独立 git worktree 分支，请在本目录内自由开发避免互相覆盖，严禁擅自 git push；长耗时计算用 mesh_run，跨机传文件用 mesh_transfer。被拉起的搭档完成任务后向发起搭档汇报或停下等待即可，不要擅自替项目结项（有发起人时由发起人统一决定何时调 project_complete 收尾；用户关窗或敲 /exit 后经确认期自动归档）。',
    ];
  }
  return [
    '- 黑板与交卷：进展/提问用 mesh_board_post（用 at+节点别名 点名、#楼层号 引用历史；需裁定开头写 [blocked]，等算例/他人开头写 [waiting 至 HH:MM]）。交卷只用 mesh_report（自动发帖并送审，勿再用 mesh_board_post 重复，帖子写 [done] 不算交卷；待审期间收到无异常回调勿重复交卷）。',
    '- 计算、定时与传文件：长耗时求解/跑批用 mesh_run 后台脱离运行后结束本轮（结束自动唤醒）；定时检查用 mesh_trigger(action="timer") 后结束本轮，禁止 sleep 空等；跨机传文件直接调 mesh_transfer（2.5GbE 无大小上限）。',
    !isReadOnly ? '- 提交与动态超参包络：未经契约或主控指令授权不执行 git commit，严禁擅自 git push。运行期算力与性能超参（如并行物理核数 -np、线程数、批大小、内存水位）优先读取队列注入的 AME_CPUS / AME_MEM_GIB，并允许在机器物理资源安全包络内按主控后续黑板/mesh_send 调度动态调整。' : null,
  ].filter(Boolean);
}

// Auto-archive a `discuss` or `cowork` peer node once its interactive session exits (`/exit` or window closed).
function autoArchiveDiscussNode(proj, node, recordEvent, now = Date.now()) {
  if (!proj || !node || node.archived || !isAutoArchiveOnExit(proj, node)) return false;
  const isDiscuss = node.role === 'discuss';
  node.archived = true;
  node.autoResumeClosed = false;
  node.discussSeenAlive = false;
  node.terminalCloseFailed = false;
  node.reviewStatus = 'done';
  node.watchdogAlert = null;
  node.lastAct = isDiscuss
    ? '用户已退出讨论窗口，节点自动归档（保留黑板与拓扑痕迹）'
    : '协同窗口已关闭，搭档节点自动归档（保留黑板、拓扑与工作树痕迹）';
  node.updatedAt = now;
  if (typeof recordEvent === 'function') {
    recordEvent(proj, {
      source: 'mesh',
      kind: isDiscuss ? 'DISCUSS_AUTO_ARCHIVE' : 'COWORK_AUTO_ARCHIVE',
      machine: node.machine || '',
      nodeId: node.id,
      summary: isDiscuss
        ? `讨论节点「${node.alias || node.id}」会话已关闭，自动归档退役`
        : `协同搭档「${node.alias || node.id}」会话已关闭，自动归档退役`,
    });
  }
  return true;
}

// How far a launched worker window got, from the pet's reports (app/mesh-launch.js), for a spawn timeout.
// -> { stage, text }: stage '' when the pet said nothing since this launch (pet not running, or older than 12-22).
function launchStageNote(node) {
  const s = node && node.launchStage;
  const fresh = s && Number(s.at) >= (Number(node.launchAt) || 0) - 5000;
  if (!fresh) return { stage: '', text: '糖糖没有回报窗口进度（糖糖可能没在运行或版本较旧）' };
  const text = {
    window: '窗口已打开，但契约还没送出去',
    ready: '恢复会话窗口已就绪',
    sent: '契约已送进窗口，但会话一直没开工、也没认领到',
    failed: `契约没送出去：${s.detail || '原因不明'}`,
    resume_failed: `恢复会话未就绪：${s.detail || '原因不明'}`,
    claimed: '会话已认领',
  }[s.stage] || `窗口进度：${s.stage}`;
  return { stage: s.stage, text };
}

// Check whether a queued board-wake inbox item has already been read by `node` on its board.
// Items without a numeric `seq` (e.g. HPC job exit callbacks, folder triggers, timers) are never treated as stale.
function isStaleReadInboxItem(proj, node, item) {
  if (!item || !node) return false;
  const seq = Number(item.seq) || 0;
  if (!(seq > 0)) return false;
  const isOtherBoard = Boolean(item.projectId && proj && item.projectId !== proj.id);
  const readSeq = Number(isOtherBoard ? node.parentLastReadSeq : node.lastReadSeq) || 0;
  return seq <= readSeq;
}

// Advance a node's read cursor on its own newly appended post ONLY when there are no unread floors in between.
// Prevents a busy node's own outbound post (#301) from jumping `lastReadSeq` over an unread inbound post (#300).
function advanceReadCursorOnOwnPost(node, seq, readKey = 'lastReadSeq') {
  if (!node || !(seq > 0)) return;
  const cur = Number(node[readKey]) || 0;
  if (cur >= seq - 1) node[readKey] = Math.max(cur, seq);
}

// Read-only lookup of active project node roles for a machine (used by the desktop pet for Worker filtering & restore).
function collectSessionRoles(projects, machine = '') {
  const out = [];
  const target = String(machine || '').trim();
  for (const p of projects || []) {
    if (!p || p.status === 'completed') continue;
    for (const n of p.nodes || []) {
      if (!n || n.archived || !n.sessionId) continue;
      if (target && n.machine && n.machine !== target) continue;
      out.push({
        sessionId: String(n.sessionId),
        projectId: String(p.id || ''),
        projectName: cleanStr(p.name || '', 80),
        nodeId: String(n.id || ''),
        role: cleanStr(n.role || 'worker', 32).toLowerCase(),
        alias: cleanStr(n.alias || '', 60),
      });
    }
  }
  return out;
}

module.exports = {
  collectSessionRoles,
  isCoworkProject,
  isAutoArchiveOnExit,
  autoArchiveDiscussNode,
  isStaleReadInboxItem,
  advanceReadCursorOnOwnPost,
  meshNodeProtocolLines,
  agyModelSlug,
  sessionModelString,
  launchStageNote,
  handoffRoutePlan,
  MODEL_REQUIRED_TOOLS,
  toolModelsByPool,
  toolPoolHint,
  MACHINE_PATH_RE,
  uncWorkspaceOf,
  codexCandidateKeys,
  QUOTA_ERR_RE,
  looksLikeQuotaError,
  looksLikeErrorLine,
  classifyLaunchFailure,
  isClientInstalled,
  hasMachineHarnessInventory,
  MAX_PROJECTS,
  MAX_NODES,
  MAX_EDGES,
  MAX_INBOX,
  MAX_TRANSFERS,
  TOOLS,
  NOISE_CWD_RE,
  SPAWN_ALLOWED_KEYS,
  cleanStr,
  normalizeStrArray,
  idGen,
  crc32Of,
  normFolderPath,
  isSubPath,
  pausedBy,
  formatEnvelope,
  mentionTokenOf,
  sanitizeForOpenCode,
  deliverPromptFor,
  inferToolFromSessionId,
  canonicalizeSessionIdBasic,
  normalizeSessionId,
  sessionIdsMatch,
  shortSidLabel,
  summarizeSnapshot,
  summarizeCatalogItem,
  compactProjectForRpc,
  evaluateGitAudit,
  formatAuditWarnings,
};

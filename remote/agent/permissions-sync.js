'use strict';
// Cross-machine & cross-harness permission policy sync (shared by server/fleet and agent/fleet).
//
// Design:
//   1. A single `unified` intent layer (mode, allowReadOutsideWorkspace, shellAllow, webSearch, reviewGuidelines)
//      compiles cleanly into each harness's native config format so Claude Code, Codex, Antigravity, Kiro and
//      OpenCode stay aligned without duplicating rules by hand.
//   2. Harness-specific overrides remain editable for fine-tuning and for fields with no cross-harness equivalent
//      (e.g. Codex [windows].sandbox, Codex [auto_review].extra_policy).
//   3. Merges ONLY permission-related keys; NEVER touches env/tokens/proxies/providers/models/hooks/mcp or local
//      path allowlists (Read(...), additionalDirectories, trustedWorkspaces, trust_level, fs_read).
//   4. Backs up every modified file to ~/.ametyping/config-backups/permissions before atomic replacement.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { readJsonFile, atomicWriteText } = require('./hook-installer-common');

const TARGETS = ['claude', 'codex', 'agy', 'kiro', 'opencode'];
const LABELS = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
  kiro: 'Kiro',
  opencode: 'OpenCode',
};

const UNIFIED_MODES = ['ask', 'accept-edits', 'auto'];
const AUTO_REVIEW_MODES = ['fill-if-empty', 'replace', 'keep'];
const AUTO_MODE_ENV_MODES = ['fill-if-empty', 'merge', 'keep'];

const DEFAULT_SHELL_ALLOW = Object.freeze([
  'git status *',
  'git log *',
  'git diff *',
  'git show *',
  'git fetch *',
  'pdftotext *',
]);

const DEFAULT_REVIEW_GUIDELINES = Object.freeze([
  '$defaults',
  'Single-user personal workstation used for software development and scientific research; routine local file reads, analysis scripts, and read-only git commands are expected.',
  'Sensitive data locations: ~/.ssh, ~/.claude/.credentials.json, ~/.codex/auth.json, and other credential files must never be printed or transmitted.',
]);

const DEFAULT_POLICY = Object.freeze({
  autoSync: false,
  unified: Object.freeze({
    enabled: true,
    mode: 'auto',
    allowReadOutsideWorkspace: true,
    shellAllow: DEFAULT_SHELL_ALLOW,
    webSearch: true,
    syncOpenCode: false,
    reviewGuidelines: DEFAULT_REVIEW_GUIDELINES,
  }),
  claude: Object.freeze({
    blockReadsOutsideWorkingDirectories: false,
    allow: Object.freeze([]),
    autoModeEnvMode: 'fill-if-empty',
    autoModeEnvironment: Object.freeze([]),
  }),
  codex: Object.freeze({
    approvalPolicy: 'on-request',
    approvalsReviewer: 'auto_review',
    sandboxMode: 'danger-full-access',
    sandboxWin: 'elevated',
    sandboxLinux: '',
    autoReviewMode: 'fill-if-empty',
    autoReviewExtraPolicy: '',
  }),
  // Note (tested 2026-12-22 on agy 1.6.2): agy drops agentMode:"auto" at runtime when sandbox is inactive,
  // causing toolPermission:"proceed-in-sandbox" to prompt on every command. Keep accept-edits + always-proceed.
  agy: Object.freeze({
    agentMode: 'accept-edits',
    toolPermission: 'always-proceed',
    allowNonWorkspaceAccess: true,
    allow: Object.freeze([]),
  }),
  kiro: Object.freeze({
    shellAllow: Object.freeze([]),
  }),
  opencode: Object.freeze({
    permission: Object.freeze({}),
  }),
});

const TOKEN_RE = /^[a-z][a-z0-9_-]{0,39}$/;
const MAX_EXTRA_POLICY_LEN = 150000;
const MACHINE_NOTE_PREFIX = '[machine] ';
const NOTES_BLOCK_START = '<!-- windose-machine-notes:start -->';
const NOTES_BLOCK_END = '<!-- windose-machine-notes:end -->';
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const hasPath = (p) => { try { return fs.existsSync(p); } catch { return false; } };

function cleanMachineNotes(list) {
  return cleanStrings(list, { maxItems: 20, maxLen: 800 })
    .map((s) => (s.startsWith(MACHINE_NOTE_PREFIX) ? s.slice(MACHINE_NOTE_PREFIX.length).trim() : s))
    .filter(Boolean);
}

function cleanTrustedDirs(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string') continue;
    let s = item.replace(/[\r\n\0]+/g, '').trim().slice(0, 300);
    if (!s) continue;
    if (!/^~(?:[\\/]|$)/.test(s) && !/^[A-Za-z]:(?:[\\/]|$)/.test(s) && !s.startsWith('/')) continue;
    // Normalize bare Windows drive like "D:" to "D:/" and strip trailing slashes except root.
    if (/^[A-Za-z]:$/.test(s)) s += '/';
    else if (s !== '/' && !/^[A-Za-z]:[\\/]$/.test(s)) s = s.replace(/[\\/]+$/, '');
    const key = s.replace(/\\/g, '/').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= 30) break;
  }
  return out;
}

function expandTrustedDir(dir, home, platform) {
  let d = String(dir || '').trim();
  if (d === '~') d = home;
  else if (/^~[\\/]/.test(d)) d = path.join(home, d.slice(2));
  if (platform === 'win32') {
    d = d.replace(/\//g, '\\');
    if (/^[A-Za-z]:$/.test(d)) d += '\\';
    else if (!/^[A-Za-z]:\\$/.test(d)) d = d.replace(/\\+$/, '');
  } else {
    d = d.replace(/\\/g, '/');
    if (d !== '/') d = d.replace(/\/+$/, '');
  }
  return d;
}

function normDirKey(dir, platform) {
  let s = String(dir || '').trim().replace(/^\\\\\?\\/, '').replace(/\\/g, '/');
  if (/^[A-Za-z]:$/.test(s)) s += '/';
  else if (s !== '/' && !/^[A-Za-z]:\/$/.test(s)) s = s.replace(/\/+$/, '');
  return platform === 'win32' ? s.toLowerCase() : s;
}

function toForwardDir(dir) {
  let s = String(dir || '').trim().replace(/\\/g, '/');
  if (/^[A-Za-z]:$/.test(s)) s += '/';
  else if (s !== '/' && !/^[A-Za-z]:\/$/.test(s)) s = s.replace(/\/+$/, '');
  return s;
}

function toClaudePathPattern(dir, platform) {
  const fwd = toForwardDir(dir);
  if (platform === 'win32') {
    const m = /^([A-Za-z]):\/(.*)$/.exec(fwd);
    if (m) {
      const rest = m[2].replace(/\/+$/, '');
      return rest ? `//${m[1].toLowerCase()}/${rest}/**` : `//${m[1].toLowerCase()}/**`;
    }
  }
  const rest = fwd.replace(/^\/+/, '').replace(/\/+$/, '');
  return rest ? `//${rest}/**` : '/**';
}

function buildEffectiveMachineNotes(machineNotes, trustedDirs, home, platform) {
  const notes = cleanMachineNotes(machineNotes);
  const dirs = cleanTrustedDirs(trustedDirs).map((d) => toForwardDir(expandTrustedDir(d, home, platform)));
  if (dirs.length) {
    notes.push(`Trusted local workspace directories on this machine: ${dirs.join(', ')} (routine reads, edits, and scripts inside them are authorized).`);
  }
  return notes;
}

function upsertManagedNotesBlock(baseText, notes) {
  const startRe = new RegExp(`\\n*${escapeRegExp(NOTES_BLOCK_START)}[\\s\\S]*?${escapeRegExp(NOTES_BLOCK_END)}\\n*`, 'g');
  const stripped = String(baseText || '').replace(startRe, '\n\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  if (!notes.length) return stripped;
  const block = [
    NOTES_BLOCK_START,
    '## Machine-specific notes',
    ...notes.map((n) => `- ${n}`),
    NOTES_BLOCK_END,
  ].join('\n');
  return stripped ? `${stripped}\n\n${block}` : block;
}

// Compute effective fingerprint for a machine: equals policyHash(policy) when no per-machine notes or trustedDirs are set.
function effectivePolicyHash(policy, machineNotes = [], trustedDirs = []) {
  const notes = cleanMachineNotes(machineNotes);
  const dirs = cleanTrustedDirs(trustedDirs);
  if (!notes.length && !dirs.length) return policyHash(policy);
  return crypto.createHash('sha256')
    .update(policyHash(policy) + '\0' + JSON.stringify(notes) + '\0' + JSON.stringify(dirs))
    .digest('hex').slice(0, 16);
}

// Deterministically clean primary-workstation specifics from a central permission template before rollout.
function cleanGenericTemplate(input) {
  const p = normalizePolicy(input);
  const changes = [];
  const nextGuidelines = p.unified.reviewGuidelines.map((raw) => {
    if (raw === '$defaults') return raw;
    let s = raw;
    s = s.replace(/\bWindows 11 workstation\b/gi, 'workstation');
    s = s.replace(/\s*Claude Code runs in Git Bash and PowerShell\.?/gi, '');
    s = s.replace(/\s*G:\s*is a cloud-synced drive[^.]*\.?/gi, '');
    s = s.replace(/\s{2,}/g, ' ').trim();
    if (s !== raw) changes.push('unified.reviewGuidelines：已改为跨平台中性表述');
    return s;
  }).filter(Boolean);

  let nextExtra = p.codex.autoReviewExtraPolicy;
  if (nextExtra) {
    const oldCommitRe = /\s*The user currently wants whether to commit and what to include discussed for each task\.?/gi;
    if (oldCommitRe.test(nextExtra)) {
      nextExtra = nextExtra.replace(oldCommitRe, '').replace(/[ \t]+\n/g, '\n');
      changes.push('codex.autoReviewExtraPolicy：已移除过时的 2026-10 commit 偏好句');
    }
  }

  const next = normalizePolicy({
    ...p,
    unified: { ...p.unified, reviewGuidelines: [...new Set(nextGuidelines)] },
    codex: { ...p.codex, autoReviewExtraPolicy: nextExtra },
  });
  return {
    policy: next,
    changed: changes.length > 0,
    changes: [...new Set(changes)],
  };
}

function cleanStrings(list, { maxItems = 100, maxLen = 300 } = {}) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const s = item.replace(/[\r\n\0]+/g, ' ').trim().slice(0, maxLen);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

function cleanToken(v, fallback = '') {
  if (typeof v !== 'string') return fallback;
  const s = v.trim();
  if (!s) return '';
  return TOKEN_RE.test(s) ? s : fallback;
}

function cleanEnum(v, allowed, fallback) {
  return typeof v === 'string' && allowed.includes(v.trim()) ? v.trim() : fallback;
}

function cleanBoolOrNull(v, fallback = null) {
  if (typeof v === 'boolean') return v;
  if (v === null) return null;
  return fallback;
}

function cleanLongText(v, maxLen = MAX_EXTRA_POLICY_LEN) {
  if (typeof v !== 'string') return '';
  return v.replace(/\0/g, '').replace(/\r\n/g, '\n').trim().slice(0, maxLen);
}

function cleanOpenCodePermission(obj) {
  if (!isObj(obj)) return {};
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (count >= 50) break;
    if (!k || k.length > 64 || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (typeof v === 'string' && v.length <= 40) {
      out[k] = v;
      count++;
    } else if (typeof v === 'boolean') {
      out[k] = v;
      count++;
    } else if (isObj(v)) {
      const sub = {};
      let subCount = 0;
      for (const [sk, sv] of Object.entries(v)) {
        if (subCount >= 100) break;
        if (!sk || sk.length > 200 || sk === '__proto__' || sk === 'constructor' || sk === 'prototype') continue;
        if ((typeof sv === 'string' && sv.length <= 40) || typeof sv === 'boolean') {
          sub[sk] = sv;
          subCount++;
        }
      }
      if (subCount > 0) {
        out[k] = sub;
        count++;
      }
    }
  }
  return out;
}

function mergeUnique(existing, incoming) {
  const base = Array.isArray(existing) ? [...existing] : [];
  const seen = new Set(base.filter((x) => typeof x === 'string'));
  const added = [];
  for (const item of incoming) {
    if (!seen.has(item)) {
      seen.add(item);
      base.push(item);
      added.push(item);
    }
  }
  return { list: base, added };
}

function mergePermissionObjects(base, overlay) {
  const out = cleanOpenCodePermission(base);
  const extra = cleanOpenCodePermission(overlay);
  for (const [k, v] of Object.entries(extra)) {
    if (isObj(v) && isObj(out[k])) out[k] = { ...out[k], ...v };
    else out[k] = isObj(v) ? { ...v } : v;
  }
  return out;
}

function normalizePolicy(input) {
  const src = isObj(input) ? input : {};
  const u = isObj(src.unified) ? src.unified : {};
  const cl = isObj(src.claude) ? src.claude : {};
  const cx = isObj(src.codex) ? src.codex : {};
  const ag = isObj(src.agy) ? src.agy : {};
  const kr = isObj(src.kiro) ? src.kiro : {};
  const oc = isObj(src.opencode) ? src.opencode : {};

  // Legacy policies saved before `unified` existed keep their explicit per-harness values unless unified is provided.
  const hasExplicitUnified = isObj(src.unified);
  const hasExplicitHarness = isObj(src.claude) || isObj(src.codex) || isObj(src.agy) || isObj(src.kiro) || isObj(src.opencode);
  const unifiedEnabled = u.enabled !== undefined
    ? u.enabled === true
    : (hasExplicitUnified || !hasExplicitHarness ? DEFAULT_POLICY.unified.enabled : false);

  return {
    autoSync: src.autoSync === true,
    unified: {
      enabled: unifiedEnabled,
      mode: cleanEnum(u.mode, UNIFIED_MODES, DEFAULT_POLICY.unified.mode),
      allowReadOutsideWorkspace: cleanBoolOrNull(
        u.allowReadOutsideWorkspace,
        DEFAULT_POLICY.unified.allowReadOutsideWorkspace
      ),
      shellAllow: u.shellAllow !== undefined
        ? cleanStrings(u.shellAllow, { maxItems: 100, maxLen: 200 })
        : [...DEFAULT_POLICY.unified.shellAllow],
      webSearch: u.webSearch !== undefined ? u.webSearch === true : DEFAULT_POLICY.unified.webSearch,
      syncOpenCode: u.syncOpenCode === true,
      reviewGuidelines: u.reviewGuidelines !== undefined
        ? cleanStrings(u.reviewGuidelines, { maxItems: 40, maxLen: 1200 })
        : [...DEFAULT_POLICY.unified.reviewGuidelines],
    },
    claude: {
      blockReadsOutsideWorkingDirectories: cleanBoolOrNull(
        cl.blockReadsOutsideWorkingDirectories,
        DEFAULT_POLICY.claude.blockReadsOutsideWorkingDirectories
      ),
      allow: cl.allow !== undefined
        ? cleanStrings(cl.allow, { maxItems: 100, maxLen: 200 })
        : [...DEFAULT_POLICY.claude.allow],
      autoModeEnvMode: cleanEnum(cl.autoModeEnvMode, AUTO_MODE_ENV_MODES, DEFAULT_POLICY.claude.autoModeEnvMode),
      autoModeEnvironment: cl.autoModeEnvironment !== undefined
        ? cleanStrings(cl.autoModeEnvironment, { maxItems: 40, maxLen: 1200 })
        : [...DEFAULT_POLICY.claude.autoModeEnvironment],
    },
    codex: {
      approvalPolicy: cx.approvalPolicy !== undefined
        ? cleanToken(cx.approvalPolicy, '')
        : DEFAULT_POLICY.codex.approvalPolicy,
      approvalsReviewer: cx.approvalsReviewer !== undefined
        ? cleanToken(cx.approvalsReviewer, '')
        : DEFAULT_POLICY.codex.approvalsReviewer,
      sandboxMode: cx.sandboxMode !== undefined
        ? cleanToken(cx.sandboxMode, '')
        : (cx.sandboxLinux ? cleanToken(cx.sandboxLinux, '') : DEFAULT_POLICY.codex.sandboxMode),
      sandboxWin: cx.sandboxWin !== undefined
        ? cleanToken(cx.sandboxWin, '')
        : DEFAULT_POLICY.codex.sandboxWin,
      sandboxLinux: cx.sandboxLinux !== undefined
        ? cleanToken(cx.sandboxLinux, '')
        : DEFAULT_POLICY.codex.sandboxLinux,
      autoReviewMode: cleanEnum(cx.autoReviewMode, AUTO_REVIEW_MODES, DEFAULT_POLICY.codex.autoReviewMode),
      autoReviewExtraPolicy: cx.autoReviewExtraPolicy !== undefined
        ? cleanLongText(cx.autoReviewExtraPolicy)
        : DEFAULT_POLICY.codex.autoReviewExtraPolicy,
    },
    agy: {
      agentMode: ag.agentMode !== undefined
        ? cleanToken(ag.agentMode, '')
        : DEFAULT_POLICY.agy.agentMode,
      toolPermission: ag.toolPermission !== undefined
        ? cleanToken(ag.toolPermission, '')
        : DEFAULT_POLICY.agy.toolPermission,
      allowNonWorkspaceAccess: cleanBoolOrNull(
        ag.allowNonWorkspaceAccess,
        DEFAULT_POLICY.agy.allowNonWorkspaceAccess
      ),
      allow: ag.allow !== undefined
        ? cleanStrings(ag.allow, { maxItems: 100, maxLen: 300 })
        : [...DEFAULT_POLICY.agy.allow],
    },
    kiro: {
      shellAllow: kr.shellAllow !== undefined
        ? cleanStrings(kr.shellAllow, { maxItems: 100, maxLen: 200 })
        : [...DEFAULT_POLICY.kiro.shellAllow],
    },
    opencode: {
      permission: oc.permission !== undefined
        ? cleanOpenCodePermission(oc.permission)
        : {},
    },
  };
}

// Compile the unified intent layer onto each harness's concrete fields (non-mutating).
function compileEffectivePolicy(input) {
  const p = normalizePolicy(input);
  if (!p.unified.enabled) return p;

  const u = p.unified;
  const modeMap = {
    ask: {
      codexApproval: 'untrusted',
      codexReviewer: 'user',
      agyMode: 'default',
      agyPerm: 'strict',
      ocEdit: 'ask',
    },
    'accept-edits': {
      codexApproval: 'on-request',
      codexReviewer: 'user',
      agyMode: 'accept-edits',
      agyPerm: 'request-review',
      ocEdit: 'allow',
    },
    auto: {
      codexApproval: 'on-request',
      codexReviewer: 'auto_review',
      agyMode: 'accept-edits',
      agyPerm: 'always-proceed',
      ocEdit: 'allow',
    },
  };
  const m = modeMap[u.mode] || modeMap.auto;

  const claudeAllowFromUnified = [
    ...u.shellAllow.map((c) => `Bash(${c})`),
    ...(u.webSearch ? ['WebSearch'] : []),
  ];
  const claudeAllow = mergeUnique(claudeAllowFromUnified, p.claude.allow).list;
  const claudeAutoEnv = mergeUnique(u.reviewGuidelines, p.claude.autoModeEnvironment).list;

  // For agy, command rules matter when not already in always-proceed mode (avoid noisy duplicates otherwise).
  const agyAllowFromUnified = u.mode === 'auto' ? [] : u.shellAllow.map((c) => `command(${c})`);
  const agyAllow = mergeUnique(agyAllowFromUnified, p.agy.allow).list;

  const kiroShell = mergeUnique(u.shellAllow, p.kiro.shellAllow).list;

  let ocPerm = cleanOpenCodePermission(p.opencode.permission);
  if (u.syncOpenCode) {
    const compiledOc = { edit: m.ocEdit };
    if (typeof u.allowReadOutsideWorkspace === 'boolean') {
      compiledOc.external_directory = u.allowReadOutsideWorkspace ? 'allow' : 'ask';
    }
    if (u.shellAllow.length > 0) {
      compiledOc.bash = Object.fromEntries(u.shellAllow.map((c) => [c, 'allow']));
    }
    ocPerm = mergePermissionObjects(compiledOc, ocPerm);
  }

  // Fallback for Codex extra_policy when no dedicated extra_policy text is set.
  const reviewNotes = u.reviewGuidelines.filter((x) => x !== '$defaults');
  const codexExtra = p.codex.autoReviewExtraPolicy || (reviewNotes.length
    ? ['# Shared workstation review guidelines', ...reviewNotes.map((line) => `- ${line}`)].join('\n')
    : '');

  return {
    ...p,
    claude: {
      ...p.claude,
      blockReadsOutsideWorkingDirectories: typeof u.allowReadOutsideWorkspace === 'boolean'
        ? !u.allowReadOutsideWorkspace
        : p.claude.blockReadsOutsideWorkingDirectories,
      allow: claudeAllow,
      autoModeEnvironment: claudeAutoEnv,
    },
    codex: {
      ...p.codex,
      approvalPolicy: m.codexApproval,
      approvalsReviewer: m.codexReviewer,
      autoReviewExtraPolicy: codexExtra,
    },
    agy: {
      ...p.agy,
      agentMode: m.agyMode,
      toolPermission: m.agyPerm,
      allowNonWorkspaceAccess: typeof u.allowReadOutsideWorkspace === 'boolean'
        ? u.allowReadOutsideWorkspace
        : p.agy.allowNonWorkspaceAccess,
      allow: agyAllow,
    },
    kiro: {
      ...p.kiro,
      shellAllow: kiroShell,
    },
    opencode: {
      permission: ocPerm,
    },
  };
}

// Fingerprint of the actual rules (excludes autoSync so toggling autoSync alone does not trigger spurious rewrites).
function policyHash(policy) {
  const norm = normalizePolicy(policy);
  const { autoSync: _ignored, ...rules } = norm;
  return crypto.createHash('sha256').update(JSON.stringify(rules)).digest('hex').slice(0, 16);
}

// Strip machine-specific environment sections from a Codex [auto_review].extra_policy export so the generic
// rules (hard_deny, allow exceptions, soft_deny, precedence & boundaries) can be shared safely across machines.
const LOCAL_ENV_SECTION_RE = /^## (?:Environment and task scope|Network and credential handling|Custom environment entries[^\n]*)\s*$/i;
function extractPortableCodexExtraPolicy(rawText) {
  const text = cleanLongText(rawText);
  if (!text) return { text: '', removedSections: [], remainingLocalHints: 0 };
  const sections = text.split(/(?=^## )/m);
  const kept = [];
  const removedSections = [];
  for (const sec of sections) {
    const heading = (sec.split('\n')[0] || '').trim();
    if (LOCAL_ENV_SECTION_RE.test(heading)) {
      removedSections.push(heading.replace(/^##\s+/, ''));
      continue;
    }
    kept.push(sec.trimEnd());
  }
  const out = kept.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
  // Strip URLs (e.g. gopher://, http://...) before matching Windows drive paths to avoid matching "r://" or "p://".
  const noUrls = out.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s`'"<>)]+/gi, '');
  const winPaths = (noUrls.match(/(?:^|[\s`"'(,;])([A-Za-z]:[\\/][A-Za-z0-9_.\-/\\]+)/g) || []).length;
  const userHomes = (noUrls.match(/Users[\\/][A-Za-z0-9._-]+/gi) || []).length;
  return {
    text: out,
    removedSections,
    remainingLocalHints: winPaths + userHomes,
  };
}

function backupFile(file, backupsDir, id) {
  if (!hasPath(file)) return '';
  fs.mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const ext = path.extname(file) || '.bak';
  const base = path.basename(file, ext).replace(/[^A-Za-z0-9._-]/g, '_');
  const dest = path.join(backupsDir, `${id}-${base}-${stamp}-${crypto.randomBytes(2).toString('hex')}${ext}`);
  fs.copyFileSync(file, dest);
  try { fs.chmodSync(dest, 0o600); } catch {}
  return dest;
}

function writeWithBackup(file, content, backupsDir, id, dryRun) {
  if (dryRun) return { backup: '' };
  const backup = backupFile(file, backupsDir, id);
  atomicWriteText(file, content, { mode: 0o600 });
  return { backup };
}

function applyClaude(policy, { home, env, platform, backupsDir, dryRun, machineNotes = [], trustedDirs = [] }) {
  const dir = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  if (!hasPath(dir)) return { id: 'claude', label: LABELS.claude, ok: true, status: 'skipped', file: '', msg: '未安装，跳过', changes: [] };
  const file = path.join(dir, 'settings.json');
  let obj = {};
  let raw = '';
  if (hasPath(file)) {
    try { ({ raw, obj } = readJsonFile(file)); }
    catch { return { id: 'claude', label: LABELS.claude, ok: false, status: 'error', file, msg: 'settings.json 不是有效 JSON，未改动', changes: [] }; }
    if (!isObj(obj)) return { id: 'claude', label: LABELS.claude, ok: false, status: 'error', file, msg: 'settings.json 格式不对，未改动', changes: [] };
  }

  const next = JSON.parse(JSON.stringify(obj));
  const changes = [];
  const cl = policy.claude;
  const expandedDirs = cleanTrustedDirs(trustedDirs).map((d) => expandTrustedDir(d, home, platform));
  const dirAllowRules = [];
  for (const d of expandedDirs) {
    const pat = toClaudePathPattern(d, platform);
    dirAllowRules.push(`Read(${pat})`, `Edit(${pat})`, `Write(${pat})`);
  }
  const allAllow = mergeUnique(cl.allow, dirAllowRules).list;
  const needPerms = typeof cl.blockReadsOutsideWorkingDirectories === 'boolean' || allAllow.length > 0 || expandedDirs.length > 0;
  if (needPerms) {
    const perms = isObj(next.permissions) ? { ...next.permissions } : {};
    if (typeof cl.blockReadsOutsideWorkingDirectories === 'boolean' &&
      perms.blockReadsOutsideWorkingDirectories !== cl.blockReadsOutsideWorkingDirectories) {
      perms.blockReadsOutsideWorkingDirectories = cl.blockReadsOutsideWorkingDirectories;
      changes.push(`blockReadsOutsideWorkingDirectories=${cl.blockReadsOutsideWorkingDirectories}`);
    }
    if (allAllow.length > 0) {
      const m = mergeUnique(perms.allow, allAllow);
      if (m.added.length > 0) {
        perms.allow = m.list;
        changes.push(`allow +${m.added.length} 项（${m.added.slice(0, 3).join('、')}${m.added.length > 3 ? '…' : ''}）`);
      }
    }
    if (expandedDirs.length > 0) {
      const curAdd = Array.isArray(perms.additionalDirectories) ? perms.additionalDirectories : [];
      const seenKeys = new Set(curAdd.filter((x) => typeof x === 'string').map((x) => normDirKey(x, platform)));
      const nextAdd = [...curAdd];
      let addedDirs = 0;
      for (const d of expandedDirs) {
        const fwd = toForwardDir(d);
        const k = normDirKey(fwd, platform);
        if (!seenKeys.has(k)) { seenKeys.add(k); nextAdd.push(fwd); addedDirs++; }
      }
      if (addedDirs > 0) {
        perms.additionalDirectories = nextAdd;
        changes.push(`additionalDirectories +${addedDirs} 个`);
      }
    }
    next.permissions = perms;
  }

  const envMode = cl.autoModeEnvMode || 'fill-if-empty';
  const autoMode = isObj(next.autoMode) ? { ...next.autoMode } : {};
  const curEnv = Array.isArray(autoMode.environment) ? autoMode.environment : [];
  let envList = [...curEnv];
  let envChanged = false;
  if (envMode !== 'keep' && cl.autoModeEnvironment.length > 0) {
    const hasCustomEnv = envList.some((x) => typeof x === 'string' && x.trim() && x.trim() !== '$defaults' && !x.startsWith(MACHINE_NOTE_PREFIX));
    if (envMode === 'merge' || !hasCustomEnv) {
      const m = mergeUnique(envList, cl.autoModeEnvironment);
      if (m.added.length > 0) {
        envList = m.list;
        envChanged = true;
        changes.push(`autoMode.environment +${m.added.length} 条`);
      }
    }
  }
  // Manage per-machine notes + trustedDirs note independently via "[machine] " prefix (never alters handwritten entries).
  const notes = buildEffectiveMachineNotes(machineNotes, trustedDirs, home, platform);
  const existingMachineLines = envList.filter((x) => typeof x === 'string' && x.startsWith(MACHINE_NOTE_PREFIX));
  const wantedMachineLines = notes.map((n) => MACHINE_NOTE_PREFIX + n);
  if (envMode !== 'keep' && JSON.stringify(existingMachineLines) !== JSON.stringify(wantedMachineLines)) {
    envList = [...envList.filter((x) => !(typeof x === 'string' && x.startsWith(MACHINE_NOTE_PREFIX))), ...wantedMachineLines];
    envChanged = true;
    changes.push(wantedMachineLines.length ? `专属说明 ${wantedMachineLines.length} 条` : '已清空旧专属说明');
  }
  if (envChanged) {
    if (envList.includes('$defaults') && envList[0] !== '$defaults') {
      envList = ['$defaults', ...envList.filter((x) => x !== '$defaults')];
    }
    autoMode.environment = envList;
    next.autoMode = autoMode;
  }

  if (!changes.length) {
    return { id: 'claude', label: LABELS.claude, ok: true, status: 'unchanged', file, msg: '无变化', changes: [] };
  }
  const out = JSON.stringify(next, null, 2) + '\n';
  if (hasPath(file) && raw === out) {
    return { id: 'claude', label: LABELS.claude, ok: true, status: 'unchanged', file, msg: '无变化', changes: [] };
  }
  const { backup } = writeWithBackup(file, out, backupsDir, 'claude', dryRun);
  return {
    id: 'claude',
    label: LABELS.claude,
    ok: true,
    status: dryRun ? 'would-change' : 'updated',
    file,
    backup,
    msg: (dryRun ? '将改动：' : '已更新：') + changes.join('；'),
    changes,
  };
}

// Linear O(n) parser for TOML basic ("...") or literal ('...') string values so large policies (e.g. 90 KB) never backtrack.
function parseTomlStringValue(rhs) {
  const s = String(rhs || '').trim();
  if (!s) return { ok: false, value: '', rest: '' };
  const q = s[0];
  if (q === "'") {
    const end = s.indexOf("'", 1);
    if (end === -1) return { ok: false, value: '', rest: '' };
    return { ok: true, value: s.slice(1, end), rest: s.slice(end + 1) };
  }
  if (q === '"') {
    let i = 1;
    while (i < s.length) {
      if (s[i] === '\\') { i += 2; continue; }
      if (s[i] === '"') {
        const rawLit = s.slice(0, i + 1);
        let val = s.slice(1, i);
        try { val = JSON.parse(rawLit); } catch {}
        return { ok: true, value: val, rest: s.slice(i + 1) };
      }
      i++;
    }
  }
  return { ok: false, value: '', rest: '' };
}

// Read ONLY [auto_review].extra_policy from local Codex config.toml and strip machine-specific environment sections.
function readLocalCodexExtraPolicy({ home = os.homedir(), env = process.env } = {}) {
  const dir = env.CODEX_HOME || path.join(home, '.codex');
  const file = path.join(dir, 'config.toml');
  if (!hasPath(file)) return { ok: false, msg: '这台电脑上没有找到 Codex config.toml' };
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return { ok: false, msg: '读取 config.toml 失败：' + e.message }; }
  const lines = raw.split(/\r?\n/);
  const secStart = lines.findIndex((l) => /^\s*\[auto_review\]\s*(?:#.*)?$/.test(l));
  if (secStart === -1) return { ok: false, msg: 'config.toml 里没有 [auto_review] 段' };
  let secEnd = lines.length;
  for (let i = secStart + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i])) { secEnd = i; break; }
  }
  for (let i = secStart + 1; i < secEnd; i++) {
    const m = /^\s*extra_policy\s*=\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const parsed = parseTomlStringValue(m[1]);
    if (!parsed.ok) return { ok: false, msg: '[auto_review].extra_policy 格式暂不支持自动提取（请使用单行双引号/单引号字符串）' };
    const cleaned = extractPortableCodexExtraPolicy(parsed.value);
    if (!cleaned.text) return { ok: false, msg: '提取后的通用规则为空' };
    return {
      ok: true,
      text: cleaned.text,
      originalLength: parsed.value.length,
      length: cleaned.text.length,
      removedSections: cleaned.removedSections,
      remainingLocalHints: cleaned.remainingLocalHints,
      msg: `已提取 ${cleaned.text.length} 字符（原文 ${parsed.value.length} 字符；已剥离 ${cleaned.removedSections.length} 个本机环境段${cleaned.remainingLocalHints ? `；仍检测到 ${cleaned.remainingLocalHints} 处疑似本地路径，请保存前复核` : ''}）`,
    };
  }
  return { ok: false, msg: '[auto_review] 段里没有 extra_policy' };
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatTomlStringChange(key, val, sectionName) {
  const label = sectionName ? `[${sectionName}].${key}` : key;
  return val.length > 60 ? `${label} (${val.length} 字符)` : `${label}=${JSON.stringify(val)}`;
}

function upsertKeysInSlice(lines, entries, { sectionName = '', onlyIfMissing = new Set() } = {}) {
  const out = [...lines];
  const changes = [];
  for (const [key, val] of entries) {
    if (!val) continue;
    const keyRe = new RegExp(`^(\\s*${escapeRegExp(key)}\\s*=\\s*)(.*)$`);
    let found = false;
    for (let i = 0; i < out.length; i++) {
      const m = keyRe.exec(out[i]);
      if (!m) continue;
      found = true;
      if (onlyIfMissing.has(key)) break;
      const parsed = parseTomlStringValue(m[2]);
      if (parsed.ok && parsed.value === val) break;
      const trailingComment = parsed.ok && /^\s*#/.test(parsed.rest) ? parsed.rest : '';
      out[i] = `${m[1]}${JSON.stringify(val)}${trailingComment}`;
      changes.push(formatTomlStringChange(key, val, sectionName));
      break;
    }
    if (!found) {
      let insertAt = out.length;
      while (insertAt > 0 && out[insertAt - 1].trim() === '') insertAt--;
      out.splice(insertAt, 0, `${key} = ${JSON.stringify(val)}`);
      changes.push(formatTomlStringChange(key, val, sectionName));
    }
  }
  return { lines: out, changes };
}

// Section-aware TOML merger: edits top-level keys strictly before the first [section], and edits specified
// [section] tables in place (creating missing tables at EOF) without touching unrelated tables or comments.
function mergeCodexTomlSections(existingText, { top = [], sections = {} } = {}) {
  const eol = existingText.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailing = /\r?\n$/.test(existingText);
  const lines = existingText ? existingText.split(/\r?\n/) : [];
  if (hadTrailing && lines.length && lines[lines.length - 1] === '') lines.pop();

  let firstSec = lines.findIndex((l) => /^\s*\[/.test(l));
  if (firstSec === -1) firstSec = lines.length;
  const topRes = upsertKeysInSlice(lines.slice(0, firstSec), top, { sectionName: '' });
  const changes = [...topRes.changes];
  let topLines = topRes.lines;
  let restLines = lines.slice(firstSec);

  if (restLines.length && topLines.length && topLines[topLines.length - 1].trim() !== '') {
    topLines = [...topLines, ''];
  }

  for (const [secName, spec] of Object.entries(sections)) {
    const entries = (spec && Array.isArray(spec.entries) ? spec.entries : []).filter(([, v]) => !!v);
    if (!entries.length) continue;
    const onlyIfMissing = new Set(spec.onlyIfMissing || []);
    const headerRe = new RegExp(`^\\s*\\[${escapeRegExp(secName)}\\]\\s*(?:#.*)?$`);
    const secStart = restLines.findIndex((l) => headerRe.test(l));
    if (secStart !== -1) {
      let secEnd = restLines.length;
      for (let i = secStart + 1; i < restLines.length; i++) {
        if (/^\s*\[/.test(restLines[i])) { secEnd = i; break; }
      }
      const bodyRes = upsertKeysInSlice(restLines.slice(secStart + 1, secEnd), entries, { sectionName: secName, onlyIfMissing });
      if (bodyRes.changes.length) {
        restLines = [...restLines.slice(0, secStart + 1), ...bodyRes.lines, ...restLines.slice(secEnd)];
        changes.push(...bodyRes.changes);
      }
    } else {
      const created = [`[${secName}]`, ...entries.map(([k, v]) => `${k} = ${JSON.stringify(v)}`)];
      if (restLines.length && restLines[restLines.length - 1].trim() !== '') restLines = [...restLines, ''];
      else if (!restLines.length && topLines.length && topLines[topLines.length - 1].trim() !== '') topLines = [...topLines, ''];
      restLines = [...restLines, ...created];
      for (const [k, v] of entries) changes.push(formatTomlStringChange(k, v, secName));
    }
  }

  if (!changes.length) return { content: existingText, changes: [] };
  return { content: [...topLines, ...restLines].join(eol) + eol, changes };
}

// Backwards-compatible wrapper for top-level-only TOML updates.
function mergeCodexToml(existingText, entries) {
  return mergeCodexTomlSections(existingText, { top: entries });
}

function readRawCodexExtraPolicy(raw) {
  const lines = String(raw || '').split(/\r?\n/);
  const secStart = lines.findIndex((l) => /^\s*\[auto_review\]\s*(?:#.*)?$/.test(l));
  if (secStart === -1) return { found: false, value: '' };
  let secEnd = lines.length;
  for (let i = secStart + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i])) { secEnd = i; break; }
  }
  for (let i = secStart + 1; i < secEnd; i++) {
    const m = /^\s*extra_policy\s*=\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const parsed = parseTomlStringValue(m[1]);
    return parsed.ok ? { found: true, value: parsed.value } : { found: false, value: '' };
  }
  return { found: false, value: '' };
}

function upsertCodexTrustedProjects(existingText, dirs, platform) {
  if (!dirs.length) return { content: existingText, changes: [] };
  const eol = existingText.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailing = /\r?\n$/.test(existingText);
  const lines = existingText ? existingText.split(/\r?\n/) : [];
  if (hadTrailing && lines.length && lines[lines.length - 1] === '') lines.pop();

  // Map existing [projects.<key>] sections by normalized path key.
  const projSections = new Map();
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*\[projects\.(.+)\]\s*(?:#.*)?$/.exec(lines[i]);
    if (!m) continue;
    const rawKey = m[1].trim();
    const parsed = parseTomlStringValue(rawKey);
    const keyVal = parsed.ok ? parsed.value : rawKey.replace(/^['"]|['"]$/g, '');
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      if (/^\s*\[/.test(lines[j])) { end = j; break; }
    }
    projSections.set(normDirKey(keyVal, platform), { start: i, end });
  }

  const changes = [];
  let out = [...lines];
  // First update existing mismatched trust_level in place.
  const toAppend = [];
  for (const d of dirs) {
    const k = normDirKey(d, platform);
    const sec = projSections.get(k);
    if (!sec) { toAppend.push(d); continue; }
    let found = false;
    for (let i = sec.start + 1; i < sec.end; i++) {
      const tm = /^(\s*trust_level\s*=\s*)(.*)$/.exec(out[i]);
      if (!tm) continue;
      found = true;
      const pv = parseTomlStringValue(tm[2]);
      if (pv.ok && pv.value === 'trusted') break;
      out[i] = `${tm[1]}"trusted"`;
      changes.push(`[projects].trust_level="trusted" (${d})`);
      break;
    }
    if (!found) {
      out.splice(sec.end, 0, 'trust_level = "trusted"');
      changes.push(`[projects].trust_level="trusted" (${d})`);
      // Adjust later cached indices
      for (const s of projSections.values()) if (s.start >= sec.end) { s.start++; s.end++; }
      sec.end++;
    }
  }

  let added = 0;
  for (const d of toAppend) {
    const keyLiteral = !d.includes("'") ? `'${d}'` : JSON.stringify(d);
    if (out.length && out[out.length - 1].trim() !== '') out.push('');
    out.push(`[projects.${keyLiteral}]`, 'trust_level = "trusted"');
    added++;
  }
  if (added > 0) changes.push(`[projects.*] trusted +${added} 个`);
  if (!changes.length) return { content: existingText, changes: [] };
  return { content: out.join(eol) + eol, changes };
}

function applyCodex(policy, { home, env, platform, backupsDir, dryRun, machineNotes = [], trustedDirs = [] }) {
  const dir = env.CODEX_HOME || path.join(home, '.codex');
  if (!hasPath(dir)) return { id: 'codex', label: LABELS.codex, ok: true, status: 'skipped', file: '', msg: '未安装，跳过', changes: [] };
  const file = path.join(dir, 'config.toml');
  const raw = hasPath(file) ? fs.readFileSync(file, 'utf8') : '';
  const cx = policy.codex;
  const effectiveSandboxMode = cx.sandboxMode || (platform !== 'win32' ? cx.sandboxLinux : '');
  const top = [
    ['approval_policy', cx.approvalPolicy],
    ['approvals_reviewer', cx.approvalsReviewer],
    ...(effectiveSandboxMode ? [['sandbox_mode', effectiveSandboxMode]] : []),
  ].filter(([, v]) => !!v);

  const sections = {};
  if (platform === 'win32' && cx.sandboxWin) {
    sections.windows = { entries: [['sandbox', cx.sandboxWin]] };
  }
  const extraMode = cx.autoReviewMode || 'fill-if-empty';
  const notes = buildEffectiveMachineNotes(machineNotes, trustedDirs, home, platform);
  const expandedDirs = cleanTrustedDirs(trustedDirs).map((d) => expandTrustedDir(d, home, platform));
  if (extraMode !== 'keep') {
    const curExtra = readRawCodexExtraPolicy(raw);
    const hasManagedBlock = curExtra.found && curExtra.value.includes(NOTES_BLOCK_START);
    if (extraMode === 'replace' && cx.autoReviewExtraPolicy) {
      const nextExtra = upsertManagedNotesBlock(cx.autoReviewExtraPolicy, notes);
      sections.auto_review = { entries: [['extra_policy', nextExtra]], onlyIfMissing: [] };
    } else if (!curExtra.found && (cx.autoReviewExtraPolicy || notes.length)) {
      const nextExtra = upsertManagedNotesBlock(cx.autoReviewExtraPolicy || '', notes);
      sections.auto_review = { entries: [['extra_policy', nextExtra]], onlyIfMissing: [] };
    } else if (curExtra.found && (notes.length > 0 || hasManagedBlock)) {
      const nextExtra = upsertManagedNotesBlock(curExtra.value, notes);
      if (nextExtra !== curExtra.value) {
        sections.auto_review = { entries: [['extra_policy', nextExtra]], onlyIfMissing: [] };
      }
    }
  }

  if (!top.length && !Object.keys(sections).length && !expandedDirs.length) {
    return { id: 'codex', label: LABELS.codex, ok: true, status: 'unchanged', file, msg: '策略未指定 Codex 字段，跳过', changes: [] };
  }
  const r1 = mergeCodexTomlSections(raw, { top, sections });
  const r2 = upsertCodexTrustedProjects(r1.content, expandedDirs, platform);
  const content = r2.content;
  const changes = [...r1.changes, ...r2.changes];
  if (!changes.length) {
    return { id: 'codex', label: LABELS.codex, ok: true, status: 'unchanged', file, msg: '无变化', changes: [] };
  }
  const { backup } = writeWithBackup(file, content, backupsDir, 'codex', dryRun);
  return {
    id: 'codex',
    label: LABELS.codex,
    ok: true,
    status: dryRun ? 'would-change' : 'updated',
    file,
    backup,
    msg: (dryRun ? '将改动：' : '已更新：') + changes.join('；'),
    changes,
  };
}

function applyAgy(policy, { home, env, platform, backupsDir, dryRun, trustedDirs = [] }) {
  const dataDir = env.AGY_DATA_DIR || path.join(home, '.gemini', 'antigravity-cli');
  const cfgDir = env.AGY_CONFIG_DIR || path.join(home, '.gemini', 'config');
  if (!hasPath(dataDir) && !hasPath(cfgDir)) {
    return { id: 'agy', label: LABELS.agy, ok: true, status: 'skipped', file: '', msg: '未安装，跳过', changes: [] };
  }
  const file = path.join(dataDir, 'settings.json');
  let obj = {};
  let raw = '';
  if (hasPath(file)) {
    try { ({ raw, obj } = readJsonFile(file)); }
    catch { return { id: 'agy', label: LABELS.agy, ok: false, status: 'error', file, msg: 'settings.json 不是有效 JSON，未改动', changes: [] }; }
    if (!isObj(obj)) return { id: 'agy', label: LABELS.agy, ok: false, status: 'error', file, msg: 'settings.json 格式不对，未改动', changes: [] };
  }

  const next = JSON.parse(JSON.stringify(obj));
  const changes = [];
  const ag = policy.agy;
  if (ag.agentMode && next.agentMode !== ag.agentMode) {
    next.agentMode = ag.agentMode;
    changes.push(`agentMode="${ag.agentMode}"`);
  }
  if (ag.toolPermission && next.toolPermission !== ag.toolPermission) {
    next.toolPermission = ag.toolPermission;
    changes.push(`toolPermission="${ag.toolPermission}"`);
  }
  if (typeof ag.allowNonWorkspaceAccess === 'boolean' && next.allowNonWorkspaceAccess !== ag.allowNonWorkspaceAccess) {
    next.allowNonWorkspaceAccess = ag.allowNonWorkspaceAccess;
    changes.push(`allowNonWorkspaceAccess=${ag.allowNonWorkspaceAccess}`);
  }
  if (ag.allow.length > 0) {
    const perms = isObj(next.permissions) ? { ...next.permissions } : {};
    const m = mergeUnique(perms.allow, ag.allow);
    if (m.added.length > 0) {
      perms.allow = m.list;
      next.permissions = perms;
      changes.push(`permissions.allow +${m.added.length} 项`);
    }
  }
  const expandedDirs = cleanTrustedDirs(trustedDirs).map((d) => expandTrustedDir(d, home, platform));
  if (expandedDirs.length > 0) {
    const curWs = Array.isArray(next.trustedWorkspaces) ? next.trustedWorkspaces : [];
    const seenKeys = new Set(curWs.filter((x) => typeof x === 'string').map((x) => normDirKey(x, platform)));
    const nextWs = [...curWs];
    let added = 0;
    for (const d of expandedDirs) {
      const k = normDirKey(d, platform);
      if (!seenKeys.has(k)) { seenKeys.add(k); nextWs.push(d); added++; }
    }
    if (added > 0) {
      next.trustedWorkspaces = nextWs;
      changes.push(`trustedWorkspaces +${added} 个`);
    }
  }

  if (!changes.length) {
    return { id: 'agy', label: LABELS.agy, ok: true, status: 'unchanged', file, msg: '无变化', changes: [] };
  }
  const out = JSON.stringify(next, null, 2) + '\n';
  if (hasPath(file) && raw === out) {
    return { id: 'agy', label: LABELS.agy, ok: true, status: 'unchanged', file, msg: '无变化', changes: [] };
  }
  const { backup } = writeWithBackup(file, out, backupsDir, 'agy', dryRun);
  return {
    id: 'agy',
    label: LABELS.agy,
    ok: true,
    status: dryRun ? 'would-change' : 'updated',
    file,
    backup,
    msg: (dryRun ? '将改动：' : '已更新：') + changes.join('；'),
    changes,
  };
}

function unquoteYaml(s) {
  const t = String(s || '').trim();
  const dm = /^"((?:[^"\\]|\\.)*)"$/.exec(t);
  if (dm) { try { return JSON.parse(`"${dm[1]}"`); } catch { return dm[1]; } }
  const sm = /^'((?:[^']|'')*)'$/.exec(t);
  if (sm) return sm[1].replace(/''/g, "'");
  return t;
}

function mergeKiroYaml(existingText, shellAllow) {
  if (!shellAllow.length) return { ok: true, content: existingText, changes: [] };
  const eol = existingText.includes('\r\n') ? '\r\n' : '\n';
  const clean = existingText.replace(/^\uFEFF/, '');
  if (!clean.trim()) {
    const content = [
      'rules:',
      '  - capability: shell',
      '    match:',
      ...shellAllow.map((x) => `      - ${JSON.stringify(x)}`),
      '    effect: allow',
      '',
    ].join(eol);
    return { ok: true, content, changes: [`shell allow +${shellAllow.length} 项`] };
  }
  const unquotedNoComment = clean.replace(/#.*$/gm, '').replace(/"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'/g, '""');
  if (/^\s*rules:\s*\[/m.test(unquotedNoComment) || /[&*][A-Za-z0-9_-]+/.test(unquotedNoComment)) {
    return { ok: false, msg: 'permissions.yaml 含有复杂 YAML 语法，未自动改写' };
  }

  const hadTrailing = /\r?\n$/.test(clean);
  const lines = clean.split(/\r?\n/);
  if (hadTrailing && lines.length && lines[lines.length - 1] === '') lines.pop();

  const rulesIdx = lines.findIndex((l) => /^rules:\s*(?:#.*)?$/.test(l));
  if (rulesIdx === -1) {
    return { ok: false, msg: 'permissions.yaml 未找到顶层 rules: 段，未自动改写' };
  }

  let rulesEnd = lines.length;
  for (let i = rulesIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() === '' || /^\s*#/.test(l)) continue;
    if (/^\S/.test(l)) { rulesEnd = i; break; }
  }
  const blocks = [];
  let curStart = -1;
  let itemIndent = '  ';
  for (let i = rulesIdx + 1; i < rulesEnd; i++) {
    const m = /^(\s*)-\s+/.exec(lines[i]);
    if (m && (curStart === -1 || m[1].length <= itemIndent.length)) {
      if (curStart !== -1) blocks.push({ start: curStart, end: i, indent: itemIndent });
      curStart = i;
      itemIndent = m[1];
    }
  }
  if (curStart !== -1) blocks.push({ start: curStart, end: rulesEnd, indent: itemIndent });

  const denied = new Set();
  let target = null;
  for (const blk of blocks) {
    const body = lines.slice(blk.start, blk.end);
    let cap = '', effect = '';
    for (const l of body) {
      const cm = /^\s*(?:-\s+)?capability:\s*(.+?)\s*(?:#.*)?$/.exec(l);
      if (cm) cap = unquoteYaml(cm[1]);
      const em = /^\s*(?:-\s+)?effect:\s*(.+?)\s*(?:#.*)?$/.exec(l);
      if (em) effect = unquoteYaml(em[1]);
    }
    if (cap !== 'shell') continue;
    const matchIdxRel = body.findIndex((l) => /^\s*(?:-\s+)?match:\s*(?:#.*)?$/.test(l));
    if (matchIdxRel === -1) {
      if (body.some((l) => /^\s*(?:-\s+)?match:\s*\[/.test(l))) {
        return { ok: false, msg: 'permissions.yaml 的 shell match 为行内数组，未自动改写' };
      }
      continue;
    }
    const matchHeaderLine = body[matchIdxRel];
    const matchIndentLen = (/^(\s*)/.exec(matchHeaderLine) || ['', ''])[1].length;
    const items = [];
    let listIndent = ' '.repeat(matchIndentLen + 2);
    let lastItemRel = matchIdxRel;
    for (let j = matchIdxRel + 1; j < body.length; j++) {
      const l = body[j];
      if (l.trim() === '' || /^\s*#/.test(l)) continue;
      const lm = /^(\s*)-\s+(.+?)\s*$/.exec(l);
      if (lm && lm[1].length >= matchIndentLen) {
        if (items.length === 0) listIndent = lm[1];
        items.push(unquoteYaml(lm[2]));
        lastItemRel = j;
      } else {
        break;
      }
    }
    if (effect === 'deny') {
      for (const x of items) denied.add(x);
    } else if (effect === 'allow' && !target) {
      target = { blk, items, listIndent, insertAt: blk.start + lastItemRel + 1 };
    }
  }

  const wanted = shellAllow.filter((x) => !denied.has(x));
  if (target) {
    const existing = new Set(target.items);
    const toAdd = wanted.filter((x) => !existing.has(x));
    if (!toAdd.length) return { ok: true, content: existingText, changes: [] };
    lines.splice(target.insertAt, 0, ...toAdd.map((x) => `${target.listIndent}- ${JSON.stringify(x)}`));
    return {
      ok: true,
      content: lines.join(eol) + eol,
      changes: [`shell allow +${toAdd.length} 项（${toAdd.slice(0, 3).join('、')}${toAdd.length > 3 ? '…' : ''}）`],
    };
  }

  if (!wanted.length) return { ok: true, content: existingText, changes: [] };
  const ind = itemIndent;
  const newBlock = [
    `${ind}- capability: shell`,
    `${ind}  match:`,
    ...wanted.map((x) => `${ind}    - ${JSON.stringify(x)}`),
    `${ind}  effect: allow`,
  ];
  let insertAt = rulesEnd;
  while (insertAt > rulesIdx + 1 && lines[insertAt - 1].trim() === '') insertAt--;
  if (insertAt > rulesIdx + 1) newBlock.unshift('');
  lines.splice(insertAt, 0, ...newBlock);
  return {
    ok: true,
    content: lines.join(eol) + eol,
    changes: [`shell allow +${wanted.length} 项（新增规则块）`],
  };
}

function applyKiro(policy, { home, env, backupsDir, dryRun }) {
  const base = env.KIRO_HOME || path.join(home, '.kiro');
  if (!hasPath(base)) return { id: 'kiro', label: LABELS.kiro, ok: true, status: 'skipped', file: '', msg: '未安装，跳过', changes: [] };
  const file = path.join(base, 'settings', 'permissions.yaml');
  if (!policy.kiro.shellAllow.length) {
    return { id: 'kiro', label: LABELS.kiro, ok: true, status: 'unchanged', file, msg: '策略未指定 Kiro 规则，跳过', changes: [] };
  }
  const raw = hasPath(file) ? fs.readFileSync(file, 'utf8') : '';
  const m = mergeKiroYaml(raw, policy.kiro.shellAllow);
  if (!m.ok) return { id: 'kiro', label: LABELS.kiro, ok: false, status: 'error', file, msg: m.msg, changes: [] };
  if (!m.changes.length) {
    return { id: 'kiro', label: LABELS.kiro, ok: true, status: 'unchanged', file, msg: '无变化', changes: [] };
  }
  const { backup } = writeWithBackup(file, m.content, backupsDir, 'kiro', dryRun);
  return {
    id: 'kiro',
    label: LABELS.kiro,
    ok: true,
    status: dryRun ? 'would-change' : 'updated',
    file,
    backup,
    msg: (dryRun ? '将改动：' : '已更新：') + m.changes.join('；'),
    changes: m.changes,
  };
}

function applyOpenCode(policy, { home, env, backupsDir, dryRun }) {
  const xdg = env.XDG_CONFIG_HOME || path.join(home, '.config');
  const dir = env.OPENCODE_CONFIG_DIR || path.join(xdg, 'opencode');
  if (!hasPath(dir)) return { id: 'opencode', label: LABELS.opencode, ok: true, status: 'skipped', file: '', msg: '未安装，跳过', changes: [] };
  const desired = policy.opencode.permission || {};
  if (!Object.keys(desired).length) {
    return { id: 'opencode', label: LABELS.opencode, ok: true, status: 'unchanged', file: path.join(dir, 'opencode.json'), msg: '策略未指定 OpenCode permission，跳过', changes: [] };
  }
  const jsoncFile = path.join(dir, 'opencode.jsonc');
  const file = path.join(dir, 'opencode.json');
  if (hasPath(jsoncFile) && !hasPath(file)) {
    return { id: 'opencode', label: LABELS.opencode, ok: true, status: 'skipped', file: jsoncFile, msg: '使用的是 opencode.jsonc（带注释），未自动改写', changes: [] };
  }
  let obj = {};
  let raw = '';
  if (hasPath(file)) {
    try { ({ raw, obj } = readJsonFile(file)); }
    catch { return { id: 'opencode', label: LABELS.opencode, ok: false, status: 'error', file, msg: 'opencode.json 不是有效 JSON，未改动', changes: [] }; }
    if (!isObj(obj)) return { id: 'opencode', label: LABELS.opencode, ok: false, status: 'error', file, msg: 'opencode.json 格式不对，未改动', changes: [] };
  }

  const next = JSON.parse(JSON.stringify(obj));
  const cur = isObj(next.permission) ? { ...next.permission } : {};
  const changes = [];
  for (const [k, v] of Object.entries(desired)) {
    if (isObj(v)) {
      const sub = isObj(cur[k]) ? { ...cur[k] } : {};
      let subChanged = 0;
      for (const [sk, sv] of Object.entries(v)) {
        if (sub[sk] !== sv) { sub[sk] = sv; subChanged++; }
      }
      if (subChanged > 0) {
        cur[k] = sub;
        changes.push(`permission.${k} (${subChanged} 项)`);
      }
    } else if (cur[k] !== v) {
      cur[k] = v;
      changes.push(`permission.${k}=${JSON.stringify(v)}`);
    }
  }
  if (!changes.length) {
    return { id: 'opencode', label: LABELS.opencode, ok: true, status: 'unchanged', file, msg: '无变化', changes: [] };
  }
  next.permission = cur;
  const out = JSON.stringify(next, null, 2) + '\n';
  if (hasPath(file) && raw === out) {
    return { id: 'opencode', label: LABELS.opencode, ok: true, status: 'unchanged', file, msg: '无变化', changes: [] };
  }
  const { backup } = writeWithBackup(file, out, backupsDir, 'opencode', dryRun);
  return {
    id: 'opencode',
    label: LABELS.opencode,
    ok: true,
    status: dryRun ? 'would-change' : 'updated',
    file,
    backup,
    msg: (dryRun ? '将改动：' : '已更新：') + changes.join('；'),
    changes,
  };
}

const APPLIERS = {
  claude: applyClaude,
  codex: applyCodex,
  agy: applyAgy,
  kiro: applyKiro,
  opencode: applyOpenCode,
};

function applyPermissionsPolicy({
  policy: rawPolicy,
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  dryRun = false,
  targets = null,
  machineNotes = [],
  trustedDirs = [],
} = {}) {
  const effective = compileEffectivePolicy(rawPolicy);
  const notes = cleanMachineNotes(machineNotes);
  const dirs = cleanTrustedDirs(trustedDirs);
  const hash = effectivePolicyHash(rawPolicy, notes, dirs);
  const wanted = Array.isArray(targets) && targets.length
    ? TARGETS.filter((t) => targets.includes(t))
    : TARGETS;
  const backupsDir = path.join(home, '.ametyping', 'config-backups', 'permissions');
  const ctx = { home, env, platform, backupsDir, dryRun: dryRun === true, machineNotes: notes, trustedDirs: dirs };
  const results = wanted.map((id) => {
    try { return APPLIERS[id](effective, ctx); }
    catch (e) { return { id, label: LABELS[id], ok: false, status: 'error', file: '', msg: e.message, changes: [] }; }
  });
  const errors = results.filter((r) => !r.ok);
  const changed = results.filter((r) => r.status === 'updated' || r.status === 'would-change');
  const skipped = results.filter((r) => r.status === 'skipped');
  const unchanged = results.filter((r) => r.status === 'unchanged');
  const ok = errors.length === 0;
  let msg;
  if (dryRun) {
    msg = errors.length
      ? `预览有 ${errors.length} 项报错；将改动 ${changed.length} 项`
      : changed.length
        ? `预览：将改动 ${changed.length} 项（${changed.map((r) => r.label).join('、')}）`
        : `预览：已全部一致（无变化 ${unchanged.length}，跳过 ${skipped.length}）`;
  } else {
    msg = errors.length
      ? `有 ${errors.length} 项失败（${errors.map((r) => r.label).join('、')}）；更新 ${changed.length} 项`
      : changed.length
        ? `已更新 ${changed.length} 项（${changed.map((r) => r.label).join('、')}），无变化 ${unchanged.length}，跳过 ${skipped.length}`
        : `已是最新（无变化 ${unchanged.length}，跳过 ${skipped.length}）`;
  }
  return { ok, dryRun: dryRun === true, hash, msg, results };
}

// Read-only, allowlist-sanitized inspection of a machine's current permission settings across all 5 harnesses.
// Never returns env, tokens, API keys, proxies, providers, models, hooks, or arbitrary unknown keys.
function inspectClaude({ home, env }) {
  const dir = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  if (!hasPath(dir)) return { present: false, file: '', text: '', note: '未安装' };
  const file = path.join(dir, 'settings.json');
  if (!hasPath(file)) return { present: true, file, text: '（尚无 settings.json）', note: '' };
  let obj;
  try { ({ obj } = readJsonFile(file)); } catch { return { present: true, file, error: 'settings.json 不是有效 JSON', text: '' }; }
  if (!isObj(obj)) return { present: true, file, error: 'settings.json 格式不对', text: '' };
  const picked = {};
  if (isObj(obj.permissions)) {
    const p = {};
    for (const k of ['defaultMode', 'blockReadsOutsideWorkingDirectories', 'allow', 'deny', 'ask', 'additionalDirectories']) {
      if (obj.permissions[k] !== undefined) p[k] = obj.permissions[k];
    }
    picked.permissions = p;
  }
  if (isObj(obj.autoMode) && Array.isArray(obj.autoMode.environment)) {
    picked.autoMode = { environment: obj.autoMode.environment.filter((x) => typeof x === 'string') };
  }
  const hasLocal = hasPath(path.join(dir, 'settings.local.json'));
  const hasData = Object.keys(picked).length > 0;
  return {
    present: true,
    file,
    note: hasLocal ? '另检测到 settings.local.json（局部规则未合并进此视图）' : '',
    text: hasData ? JSON.stringify(picked, null, 2) : '（settings.json 中未设置 permissions / autoMode.environment）',
    data: picked,
  };
}

function inspectCodex({ home, env }) {
  const dir = env.CODEX_HOME || path.join(home, '.codex');
  if (!hasPath(dir)) return { present: false, file: '', text: '', note: '未安装' };
  const file = path.join(dir, 'config.toml');
  if (!hasPath(file)) return { present: true, file, text: '（尚无 config.toml）', note: '' };
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return { present: true, file, error: '读取失败：' + e.message, text: '' }; }

  const lines = raw.split(/\r?\n/);
  const out = { top: {}, windows: {}, autoReview: { present: false }, mcpApprove: [] };
  let section = '';
  for (const line of lines) {
    const sm = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (sm) {
      section = sm[1].trim();
      continue;
    }
    const km = /^\s*([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (!km) continue;
    const key = km[1];
    const parsed = parseTomlStringValue(km[2]);
    if (!parsed.ok) continue;
    if (section === '' && ['approval_policy', 'approvals_reviewer', 'sandbox_mode'].includes(key)) {
      out.top[key] = parsed.value;
    } else if (section === 'windows' && key === 'sandbox') {
      out.windows.sandbox = parsed.value;
    } else if (section === 'auto_review' && key === 'extra_policy') {
      const text = parsed.value;
      const tLines = text.split(/\r?\n/);
      const headings = tLines.filter((l) => /^##\s+/.test(l)).slice(0, 30);
      out.autoReview = {
        present: true,
        chars: text.length,
        lines: tLines.length,
        headings,
        preview: text.slice(0, 1500) + (text.length > 1500 ? `\n…（已截断，共 ${text.length} 字符）` : ''),
      };
    } else if (section.startsWith('mcp_servers.') && key === 'default_tools_approval_mode') {
      out.mcpApprove.push(`${section.slice('mcp_servers.'.length)}=${parsed.value}`);
    }
  }

  const parts = [];
  if (Object.keys(out.top).length) {
    for (const [k, v] of Object.entries(out.top)) parts.push(`${k} = ${JSON.stringify(v)}`);
  } else {
    parts.push('（顶层未设置 approval_policy / approvals_reviewer / sandbox_mode）');
  }
  if (out.windows.sandbox) parts.push('', '[windows]', `sandbox = ${JSON.stringify(out.windows.sandbox)}`);
  if (out.autoReview.present) {
    parts.push('', `[auto_review]  # extra_policy: ${out.autoReview.chars} 字符 / ${out.autoReview.lines} 行`);
    if (out.autoReview.headings.length) {
      parts.push('# 章节：', ...out.autoReview.headings.map((h) => '#   ' + h));
    }
    parts.push('', out.autoReview.preview);
  } else {
    parts.push('', '# [auto_review].extra_policy：未设置');
  }
  if (out.mcpApprove.length) {
    parts.push('', `# MCP 免确认（${out.mcpApprove.length} 个）：${out.mcpApprove.join(', ')}`);
  }
  return {
    present: true,
    file,
    note: out.autoReview.present ? `extra_policy 共 ${out.autoReview.chars} 字符（仅显示前 1500 字符预览）` : '',
    text: parts.join('\n'),
    data: out,
  };
}

function inspectAgy({ home, env }) {
  const dataDir = env.AGY_DATA_DIR || path.join(home, '.gemini', 'antigravity-cli');
  const cfgDir = env.AGY_CONFIG_DIR || path.join(home, '.gemini', 'config');
  if (!hasPath(dataDir) && !hasPath(cfgDir)) return { present: false, file: '', text: '', note: '未安装' };
  const file = path.join(dataDir, 'settings.json');
  if (!hasPath(file)) return { present: true, file, text: '（尚无 settings.json）', note: '' };
  let obj;
  try { ({ obj } = readJsonFile(file)); } catch { return { present: true, file, error: 'settings.json 不是有效 JSON', text: '' }; }
  if (!isObj(obj)) return { present: true, file, error: 'settings.json 格式不对', text: '' };
  const picked = {};
  for (const k of ['agentMode', 'toolPermission', 'allowNonWorkspaceAccess', 'permissions', 'trustedWorkspaces']) {
    if (obj[k] !== undefined) picked[k] = obj[k];
  }
  return {
    present: true,
    file,
    note: '',
    text: Object.keys(picked).length ? JSON.stringify(picked, null, 2) : '（settings.json 中未设置权限字段）',
    data: picked,
  };
}

function inspectKiro({ home, env }) {
  const base = env.KIRO_HOME || path.join(home, '.kiro');
  if (!hasPath(base)) return { present: false, file: '', text: '', note: '未安装' };
  const file = path.join(base, 'settings', 'permissions.yaml');
  if (!hasPath(file)) return { present: true, file, text: '（尚无 permissions.yaml）', note: '' };
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return { present: true, file, error: '读取失败：' + e.message, text: '' }; }
  const max = 16000;
  const text = raw.length > max ? raw.slice(0, max) + `\n…（已截断，共 ${raw.length} 字符）` : raw;
  return { present: true, file, note: raw.length > max ? `原文 ${raw.length} 字符，仅展示前 ${max}` : '', text: text || '（空文件）' };
}

function inspectOpenCode({ home, env }) {
  const xdg = env.XDG_CONFIG_HOME || path.join(home, '.config');
  const dir = env.OPENCODE_CONFIG_DIR || path.join(xdg, 'opencode');
  if (!hasPath(dir)) return { present: false, file: '', text: '', note: '未安装' };
  const jsoncFile = path.join(dir, 'opencode.jsonc');
  const file = path.join(dir, 'opencode.json');
  if (hasPath(jsoncFile) && !hasPath(file)) {
    return { present: true, file: jsoncFile, note: '使用的是 opencode.jsonc（带注释，未自动解析）', text: '（opencode.jsonc 暂不自动解析）' };
  }
  if (!hasPath(file)) return { present: true, file, text: '（尚无 opencode.json）', note: '' };
  let obj;
  try { ({ obj } = readJsonFile(file)); } catch { return { present: true, file, error: 'opencode.json 不是有效 JSON', text: '' }; }
  if (!isObj(obj)) return { present: true, file, error: 'opencode.json 格式不对', text: '' };
  const picked = obj.permission !== undefined ? { permission: obj.permission } : {};
  return {
    present: true,
    file,
    note: '',
    text: Object.keys(picked).length ? JSON.stringify(picked, null, 2) : '（opencode.json 中未设置 permission）',
    data: picked,
  };
}

const INSPECTORS = {
  claude: inspectClaude,
  codex: inspectCodex,
  agy: inspectAgy,
  kiro: inspectKiro,
  opencode: inspectOpenCode,
};

function inspectLocalPermissions({
  policy: rawPolicy = DEFAULT_POLICY,
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  machineNotes = [],
  trustedDirs = [],
} = {}) {
  const dry = applyPermissionsPolicy({ policy: rawPolicy, home, env, platform, dryRun: true, machineNotes, trustedDirs });
  const ctx = { home, env, platform };
  const byId = new Map(dry.results.map((r) => [r.id, r]));
  const items = TARGETS.map((id) => {
    let info;
    try { info = INSPECTORS[id](ctx); }
    catch (e) { info = { present: true, file: '', error: e.message, text: '', note: '' }; }
    const d = byId.get(id) || { ok: true, status: 'skipped', msg: '', changes: [] };
    return {
      id,
      label: LABELS[id],
      ok: d.ok && !info.error,
      present: !!info.present,
      status: info.error ? 'error' : d.status,
      file: info.file || d.file || '',
      diffMsg: info.error || d.msg || '',
      diffChanges: Array.isArray(d.changes) ? d.changes : [],
      note: info.note || '',
      text: info.text || '',
    };
  });
  return {
    ok: items.every((x) => x.ok),
    platform,
    hash: dry.hash,
    inspectedAt: new Date().toISOString(),
    msg: dry.msg,
    items,
  };
}

// Detect machine-specific local paths, usernames, Git Bash drive prefixes, or LAN/loopback IPs.
// Portable home references like "~/" and URLs like "https://..." are allowed.
function isLocalPathText(raw) {
  const s = String(raw || '');
  const noUrls = s.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s`'"<>)]+/gi, '');
  if (/(?:^|[\s`"'(,;])[A-Za-z]:[\\/]/.test(noUrls)) return true;
  if (/(?:^|[\s`"'(,;])\/\/[A-Za-z]\//.test(noUrls)) return true;
  if (/(?:^|[\s`"'(,;])\/(?:Users|home)\/[A-Za-z0-9._-]+/.test(noUrls)) return true;
  if (/Users[\\/][A-Za-z0-9._-]+/i.test(noUrls)) return true;
  if (/\b(?:127\.0\.0\.1|192\.168\.\d+\.\d+|100\.\d+\.\d+\.\d+)\b/.test(noUrls)) return true;
  return false;
}

// Parse Kiro permissions.yaml rules into simple { cap, effect, match } entries (read-only helper).
function parseKiroYamlRules(rawText) {
  const clean = String(rawText || '').replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/);
  const rulesIdx = lines.findIndex((l) => /^rules:\s*(?:#.*)?$/.test(l));
  if (rulesIdx === -1) return [];
  const out = [];
  let cur = null;
  let inMatch = false;
  let matchIndent = 0;
  for (let i = rulesIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() === '' || /^\s*#/.test(l)) continue;
    if (/^\S/.test(l)) break;
    const cm = /^(\s*)-\s+capability:\s*(.+?)\s*(?:#.*)?$/.exec(l);
    if (cm) {
      if (cur) out.push(cur);
      cur = { cap: unquoteYaml(cm[2]), effect: '', match: [] };
      inMatch = false;
      continue;
    }
    if (!cur) continue;
    const em = /^\s*effect:\s*(.+?)\s*(?:#.*)?$/.exec(l);
    if (em) { cur.effect = unquoteYaml(em[1]); inMatch = false; continue; }
    const mm = /^(\s*)match:\s*(?:#.*)?$/.exec(l);
    if (mm) { inMatch = true; matchIndent = mm[1].length; continue; }
    if (inMatch) {
      const lm = /^(\s*)-\s+(.+?)\s*$/.exec(l);
      if (lm && lm[1].length >= matchIndent) { cur.match.push(unquoteYaml(lm[2])); continue; }
      inMatch = false;
    }
  }
  if (cur) out.push(cur);
  return out;
}

// Build a portable central permission policy draft from ONE machine's current CLI configs.
// Strictly read-only: never modifies local files, never extracts secrets/env/proxies/providers/models,
// and explicitly reports every imported rule, every dropped local-path item, and any conflicts.
function buildTemplateFromLocal({
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
} = {}) {
  const imported = [];
  const dropped = [];
  const notes = [];
  const shellSet = new Set();
  const claudeExtra = [];
  const agyExtra = [];
  const reviewGuidelines = [];
  let webSearch = false;
  let allowReadOutside = null;
  let inferredMode = '';
  let codexMode = '';
  let agyModeInferred = '';
  let codexSandboxMode = DEFAULT_POLICY.codex.sandboxMode;
  let codexSandboxWin = DEFAULT_POLICY.codex.sandboxWin;
  let codexSandboxLinux = '';
  let codexExtraPolicy = '';
  let opencodePermission = {};
  let syncOpenCode = false;
  let foundAny = false;

  const pushShell = (cmd) => {
    const s = String(cmd || '').replace(/[\r\n\0]+/g, ' ').trim();
    if (!s) return false;
    if (isLocalPathText(s)) return false;
    shellSet.add(s);
    return true;
  };

  // 1) Claude Code
  const claudeDir = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const claudeFile = path.join(claudeDir, 'settings.json');
  if (hasPath(claudeFile)) {
    try {
      const { obj } = readJsonFile(claudeFile);
      if (isObj(obj)) {
        foundAny = true;
        const p = isObj(obj.permissions) ? obj.permissions : {};
        if (typeof p.blockReadsOutsideWorkingDirectories === 'boolean') {
          allowReadOutside = !p.blockReadsOutsideWorkingDirectories;
          imported.push(`Claude Code：工作区外读取 = ${allowReadOutside ? '允许' : '阻止'}`);
        }
        const allowList = Array.isArray(p.allow) ? p.allow : [];
        let clShell = 0, clDrop = 0, clOther = 0;
        for (const r of allowList) {
          if (typeof r !== 'string') continue;
          const t = r.trim();
          if (t === 'WebSearch') { webSearch = true; imported.push('Claude Code：WebSearch = 允许'); continue; }
          const bm = /^Bash\((.+)\)$/.exec(t);
          if (bm) {
            if (isLocalPathText(bm[1])) { clDrop++; continue; }
            if (pushShell(bm[1])) clShell++;
            continue;
          }
          if (isLocalPathText(t) || /^Read\(/.test(t)) { clDrop++; continue; }
          claudeExtra.push(t);
          clOther++;
        }
        if (clShell) imported.push(`Claude Code：提取通用 Bash 命令 ${clShell} 条 → unified.shellAllow`);
        if (clOther) imported.push(`Claude Code：保留其他通用规则 ${clOther} 条 → claude.allow`);
        if (clDrop) dropped.push(`Claude Code：剥离本机路径/Read 规则 ${clDrop} 条`);
        if (Array.isArray(p.additionalDirectories) && p.additionalDirectories.length) {
          dropped.push(`Claude Code：剥离本机 additionalDirectories ${p.additionalDirectories.length} 条`);
        }
        const envArr = isObj(obj.autoMode) && Array.isArray(obj.autoMode.environment) ? obj.autoMode.environment : [];
        let envKept = 0, envDrop = 0;
        for (const entry of envArr) {
          if (typeof entry !== 'string') continue;
          const s = entry.trim();
          if (!s) continue;
          if (s === '$defaults') { if (!reviewGuidelines.includes('$defaults')) reviewGuidelines.unshift('$defaults'); continue; }
          if (isLocalPathText(s)) { envDrop++; continue; }
          if (!reviewGuidelines.includes(s)) { reviewGuidelines.push(s); envKept++; }
        }
        if (envKept) imported.push(`Claude Code：提取通用 autoMode.environment ${envKept} 条`);
        if (envDrop) dropped.push(`Claude Code：剥离含本机路径/IP 的 autoMode.environment ${envDrop} 条`);
        if (hasPath(path.join(claudeDir, 'settings.local.json'))) {
          notes.push('检测到 settings.local.json（仅读取主 settings.json；如其中有 WebSearch 等想共享的规则可手动加入）');
        }
      }
    } catch (e) {
      notes.push('Claude Code settings.json 解析失败：' + e.message);
    }
  }

  // 2) Codex
  const codexFile = path.join(env.CODEX_HOME || path.join(home, '.codex'), 'config.toml');
  if (hasPath(codexFile)) {
    try {
      const raw = fs.readFileSync(codexFile, 'utf8');
      foundAny = true;
      const lines = raw.split(/\r?\n/);
      let sec = '';
      let ap = '', rv = '', sbMode = '', sbWin = '';
      let trustCount = 0;
      for (const l of lines) {
        const sm = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(l);
        if (sm) {
          sec = sm[1].trim();
          if (sec.startsWith('projects.')) trustCount++;
          continue;
        }
        const km = /^\s*([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(l);
        if (!km) continue;
        const parsed = parseTomlStringValue(km[2]);
        if (!parsed.ok) continue;
        if (sec === '' && km[1] === 'approval_policy') ap = parsed.value;
        else if (sec === '' && km[1] === 'approvals_reviewer') rv = parsed.value;
        else if (sec === '' && km[1] === 'sandbox_mode') sbMode = parsed.value;
        else if (sec === 'windows' && km[1] === 'sandbox') sbWin = parsed.value;
      }
      if (rv === 'auto_review') codexMode = 'auto';
      else if (ap === 'untrusted') codexMode = 'ask';
      else if (ap === 'on-request' || ap === 'on-failure') codexMode = 'accept-edits';
      if (codexMode) imported.push(`Codex：审批策略 ${ap || '—'} / ${rv || '—'} → unified.mode = ${codexMode}`);
      if (sbWin) { codexSandboxWin = sbWin; imported.push(`Codex：[windows].sandbox = "${sbWin}"`); }
      if (sbMode) { codexSandboxMode = sbMode; imported.push(`Codex：sandbox_mode = "${sbMode}"`); }
      if (trustCount) dropped.push(`Codex：剥离本机 [projects.*] 信任条目 ${trustCount} 条`);

      const exp = readLocalCodexExtraPolicy({ home, env });
      if (exp.ok && exp.text) {
        codexExtraPolicy = exp.text;
        imported.push(`Codex：[auto_review].extra_policy 通用规则 ${exp.length} 字符（原文 ${exp.originalLength}）`);
        if (exp.removedSections.length) {
          dropped.push(`Codex：剥离 extra_policy 本机环境段 ${exp.removedSections.length} 个（${exp.removedSections.join('、')}）`);
        }
        if (exp.remainingLocalHints) {
          notes.push(`Codex extra_policy 仍检测到 ${exp.remainingLocalHints} 处疑似本地路径，保存前请复核`);
        }
      }
    } catch (e) {
      notes.push('Codex config.toml 读取失败：' + e.message);
    }
  }

  // 3) Antigravity (agy)
  const agyData = env.AGY_DATA_DIR || path.join(home, '.gemini', 'antigravity-cli');
  const agyFile = path.join(agyData, 'settings.json');
  if (hasPath(agyFile)) {
    try {
      const { obj } = readJsonFile(agyFile);
      if (isObj(obj)) {
        foundAny = true;
        if (obj.agentMode === 'auto' || obj.toolPermission === 'always-proceed') agyModeInferred = 'auto';
        else if (obj.toolPermission === 'strict') agyModeInferred = 'ask';
        else if (obj.agentMode === 'accept-edits' || obj.toolPermission === 'request-review') agyModeInferred = 'accept-edits';
        if (agyModeInferred) imported.push(`Antigravity：${obj.agentMode || '—'} / ${obj.toolPermission || '—'} → ${agyModeInferred}`);
        if (typeof obj.allowNonWorkspaceAccess === 'boolean') {
          if (allowReadOutside === null) {
            allowReadOutside = obj.allowNonWorkspaceAccess;
            imported.push(`Antigravity：工作区外访问 = ${allowReadOutside ? '允许' : '阻止'}`);
          } else if (allowReadOutside !== obj.allowNonWorkspaceAccess) {
            notes.push(`Claude 工作区外读取（${allowReadOutside}）与 Antigravity（${obj.allowNonWorkspaceAccess}）不一致，当前保留 Claude 设置`);
          }
        }
        const allowList = isObj(obj.permissions) && Array.isArray(obj.permissions.allow) ? obj.permissions.allow : [];
        let agKept = 0, agDrop = 0;
        for (const r of allowList) {
          if (typeof r !== 'string') continue;
          const t = r.trim();
          if (isLocalPathText(t)) { agDrop++; continue; }
          const cm = /^command\((.+)\)$/.exec(t);
          if (cm && shellSet.has(cm[1].trim())) continue;
          agyExtra.push(t);
          agKept++;
        }
        if (agKept) imported.push(`Antigravity：保留通用 permissions.allow ${agKept} 条`);
        if (agDrop) dropped.push(`Antigravity：剥离含本机路径的命令规则 ${agDrop} 条`);
        if (Array.isArray(obj.trustedWorkspaces) && obj.trustedWorkspaces.length) {
          dropped.push(`Antigravity：剥离本机 trustedWorkspaces ${obj.trustedWorkspaces.length} 条`);
        }
      }
    } catch (e) {
      notes.push('Antigravity settings.json 解析失败：' + e.message);
    }
  }

  // 4) Kiro
  const kiroFile = path.join(env.KIRO_HOME || path.join(home, '.kiro'), 'settings', 'permissions.yaml');
  if (hasPath(kiroFile)) {
    try {
      const raw = fs.readFileSync(kiroFile, 'utf8');
      foundAny = true;
      const rules = parseKiroYamlRules(raw);
      let krShell = 0, krDrop = 0;
      for (const rule of rules) {
        if (rule.cap === 'shell' && rule.effect === 'allow') {
          for (const m of rule.match) {
            if (isLocalPathText(m)) krDrop++;
            else if (pushShell(m)) krShell++;
          }
        } else if (rule.cap === 'fs_read') {
          krDrop += rule.match.length || 1;
        }
      }
      if (krShell) imported.push(`Kiro：合并通用 shell allow ${krShell} 条 → unified.shellAllow`);
      if (krDrop) dropped.push(`Kiro：剥离本机路径/fs_read 规则 ${krDrop} 条`);
    } catch (e) {
      notes.push('Kiro permissions.yaml 读取失败：' + e.message);
    }
  }

  // 5) OpenCode
  const ocDir = env.OPENCODE_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode');
  const ocFile = path.join(ocDir, 'opencode.json');
  if (hasPath(ocFile)) {
    try {
      const { obj } = readJsonFile(ocFile);
      if (isObj(obj) && isObj(obj.permission) && Object.keys(obj.permission).length) {
        foundAny = true;
        const cleaned = cleanOpenCodePermission(obj.permission);
        let ocDrop = 0;
        const portableOc = {};
        for (const [k, v] of Object.entries(cleaned)) {
          if (isLocalPathText(k)) { ocDrop++; continue; }
          if (isObj(v)) {
            const sub = {};
            for (const [sk, sv] of Object.entries(v)) {
              if (isLocalPathText(sk)) ocDrop++;
              else sub[sk] = sv;
            }
            if (Object.keys(sub).length) portableOc[k] = sub;
          } else {
            portableOc[k] = v;
          }
        }
        if (Object.keys(portableOc).length) {
          opencodePermission = portableOc;
          syncOpenCode = true;
          imported.push(`OpenCode：提取 permission 字段 ${Object.keys(portableOc).length} 项`);
        }
        if (ocDrop) dropped.push(`OpenCode：剥离含本机路径的 permission 项 ${ocDrop} 条`);
      }
    } catch (e) {
      notes.push('OpenCode opencode.json 解析失败：' + e.message);
    }
  }

  if (!foundAny) {
    return { ok: false, sourcePlatform: platform, msg: '这台电脑上没有找到任何可读的 CLI 权限配置', imported, dropped, notes };
  }

  inferredMode = codexMode || agyModeInferred || DEFAULT_POLICY.unified.mode;
  if (codexMode && agyModeInferred && codexMode !== agyModeInferred) {
    notes.push(`Codex 档位（${codexMode}）与 Antigravity（${agyModeInferred}）不一致，当前优先采用 Codex`);
  }

  const finalGuidelines = reviewGuidelines.length
    ? (reviewGuidelines[0] === '$defaults' ? reviewGuidelines : ['$defaults', ...reviewGuidelines])
    : [...DEFAULT_REVIEW_GUIDELINES];
  if (!reviewGuidelines.some((x) => x !== '$defaults')) {
    notes.push('Claude 本机 autoMode.environment 全部含本机路径，已回退为通用默认审查说明');
  }

  const policy = normalizePolicy({
    autoSync: false,
    unified: {
      enabled: true,
      mode: inferredMode,
      allowReadOutsideWorkspace: allowReadOutside !== null ? allowReadOutside : DEFAULT_POLICY.unified.allowReadOutsideWorkspace,
      shellAllow: [...shellSet],
      webSearch,
      syncOpenCode,
      reviewGuidelines: finalGuidelines,
    },
    claude: {
      blockReadsOutsideWorkingDirectories: allowReadOutside !== null ? !allowReadOutside : false,
      allow: claudeExtra,
      autoModeEnvMode: 'fill-if-empty',
      autoModeEnvironment: [],
    },
    codex: {
      sandboxMode: codexSandboxMode,
      sandboxWin: codexSandboxWin,
      sandboxLinux: codexSandboxLinux,
      autoReviewMode: 'fill-if-empty',
      autoReviewExtraPolicy: codexExtraPolicy,
    },
    agy: {
      allow: agyExtra,
    },
    kiro: {
      shellAllow: [],
    },
    opencode: {
      permission: opencodePermission,
    },
  });

  return {
    ok: true,
    sourcePlatform: platform,
    hash: policyHash(policy),
    policy,
    imported,
    dropped,
    notes,
    msg: `已生成中心模板草稿（导入 ${imported.length} 项，剥离本机项 ${dropped.length} 项${notes.length ? `，提示 ${notes.length} 条` : ''}；未保存、未下发）`,
  };
}

module.exports = {
  TARGETS,
  LABELS,
  UNIFIED_MODES,
  AUTO_REVIEW_MODES,
  AUTO_MODE_ENV_MODES,
  DEFAULT_POLICY,
  normalizePolicy,
  compileEffectivePolicy,
  extractPortableCodexExtraPolicy,
  readLocalCodexExtraPolicy,
  inspectLocalPermissions,
  buildTemplateFromLocal,
  cleanMachineNotes,
  cleanTrustedDirs,
  toClaudePathPattern,
  cleanGenericTemplate,
  upsertManagedNotesBlock,
  policyHash,
  effectivePolicyHash,
  applyPermissionsPolicy,
  mergeCodexToml,
  mergeCodexTomlSections,
  mergeKiroYaml,
};

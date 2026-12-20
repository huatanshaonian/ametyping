'use strict';
// Cross-machine harness permission policy sync (shared by server/fleet and agent/fleet).
// Merges ONLY permission-related keys into each CLI's config file:
//   claude    ~/.claude/settings.json                permissions.{blockReadsOutsideWorkingDirectories,allow}, autoMode.environment
//   codex     ~/.codex/config.toml                   top-level approval_policy, approvals_reviewer, sandbox (per OS)
//   agy       ~/.gemini/antigravity-cli/settings.json agentMode, toolPermission, allowNonWorkspaceAccess, permissions.allow
//   kiro      ~/.kiro/settings/permissions.yaml      rules[capability=shell, effect=allow].match
//   opencode  ~/.config/opencode/opencode.json       permission (only when non-empty)
// Never touches env/tokens/proxies/providers/models/hooks/mcp/trustedWorkspaces/trust_level or local path allowlists.
// Backs up every modified file to ~/.ametyping/config-backups/permissions before atomic replacement.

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

const DEFAULT_POLICY = Object.freeze({
  autoSync: false,
  claude: Object.freeze({
    blockReadsOutsideWorkingDirectories: false,
    allow: Object.freeze([
      'Bash(git status *)',
      'Bash(git log *)',
      'Bash(git diff *)',
      'Bash(git show *)',
      'Bash(git fetch *)',
      'Bash(pdftotext *)',
      'WebSearch',
    ]),
    autoModeEnvironment: Object.freeze([
      '$defaults',
      'Single-user personal workstation used for software development and scientific research; routine local file reads, analysis scripts, and read-only git commands are expected.',
      'Sensitive data locations: ~/.ssh, ~/.claude/.credentials.json, ~/.codex/auth.json, and other credential files must never be printed or transmitted.',
    ]),
  }),
  codex: Object.freeze({
    approvalPolicy: 'on-request',
    approvalsReviewer: 'auto_review',
    sandboxWin: 'elevated',
    sandboxLinux: '',
  }),
  agy: Object.freeze({
    agentMode: 'accept-edits',
    toolPermission: 'always-proceed',
    allowNonWorkspaceAccess: true,
    allow: Object.freeze([]),
  }),
  kiro: Object.freeze({
    shellAllow: Object.freeze([
      'git status *',
      'git log *',
      'git diff *',
      'git show *',
      'git fetch *',
      'pdftotext *',
    ]),
  }),
  opencode: Object.freeze({
    permission: Object.freeze({}),
  }),
});

const TOKEN_RE = /^[a-z][a-z0-9_-]{0,39}$/;
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const hasPath = (p) => { try { return fs.existsSync(p); } catch { return false; } };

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

function cleanBoolOrNull(v, fallback = null) {
  if (typeof v === 'boolean') return v;
  if (v === null) return null;
  return fallback;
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

function normalizePolicy(input) {
  const src = isObj(input) ? input : {};
  const cl = isObj(src.claude) ? src.claude : {};
  const cx = isObj(src.codex) ? src.codex : {};
  const ag = isObj(src.agy) ? src.agy : {};
  const kr = isObj(src.kiro) ? src.kiro : {};
  const oc = isObj(src.opencode) ? src.opencode : {};

  return {
    autoSync: src.autoSync === true,
    claude: {
      blockReadsOutsideWorkingDirectories: cleanBoolOrNull(
        cl.blockReadsOutsideWorkingDirectories,
        DEFAULT_POLICY.claude.blockReadsOutsideWorkingDirectories
      ),
      allow: cl.allow !== undefined
        ? cleanStrings(cl.allow, { maxItems: 100, maxLen: 200 })
        : [...DEFAULT_POLICY.claude.allow],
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
      sandboxWin: cx.sandboxWin !== undefined
        ? cleanToken(cx.sandboxWin, '')
        : DEFAULT_POLICY.codex.sandboxWin,
      sandboxLinux: cx.sandboxLinux !== undefined
        ? cleanToken(cx.sandboxLinux, '')
        : DEFAULT_POLICY.codex.sandboxLinux,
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

// Fingerprint of the actual rules (excludes autoSync so toggling autoSync alone does not trigger spurious rewrites).
function policyHash(policy) {
  const norm = normalizePolicy(policy);
  const { autoSync: _ignored, ...rules } = norm;
  return crypto.createHash('sha256').update(JSON.stringify(rules)).digest('hex').slice(0, 16);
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

function applyClaude(policy, { home, env, backupsDir, dryRun }) {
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
  const needPerms = typeof cl.blockReadsOutsideWorkingDirectories === 'boolean' || cl.allow.length > 0;
  if (needPerms) {
    const perms = isObj(next.permissions) ? { ...next.permissions } : {};
    if (typeof cl.blockReadsOutsideWorkingDirectories === 'boolean' &&
      perms.blockReadsOutsideWorkingDirectories !== cl.blockReadsOutsideWorkingDirectories) {
      perms.blockReadsOutsideWorkingDirectories = cl.blockReadsOutsideWorkingDirectories;
      changes.push(`blockReadsOutsideWorkingDirectories=${cl.blockReadsOutsideWorkingDirectories}`);
    }
    if (cl.allow.length > 0) {
      const m = mergeUnique(perms.allow, cl.allow);
      if (m.added.length > 0) {
        perms.allow = m.list;
        changes.push(`allow +${m.added.length} 项（${m.added.slice(0, 3).join('、')}${m.added.length > 3 ? '…' : ''}）`);
      }
    }
    next.permissions = perms;
  }

  if (cl.autoModeEnvironment.length > 0) {
    const autoMode = isObj(next.autoMode) ? { ...next.autoMode } : {};
    const curEnv = Array.isArray(autoMode.environment) ? autoMode.environment : [];
    const m = mergeUnique(curEnv, cl.autoModeEnvironment);
    if (m.added.length > 0) {
      let envList = m.list;
      if (cl.autoModeEnvironment[0] === '$defaults' && envList.includes('$defaults') && envList[0] !== '$defaults') {
        envList = ['$defaults', ...envList.filter((x) => x !== '$defaults')];
      }
      autoMode.environment = envList;
      next.autoMode = autoMode;
      changes.push(`autoMode.environment +${m.added.length} 条`);
    }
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

// Parse a simple TOML string literal value (double or single quoted) at the start of rhs.
function parseTomlStringValue(rhs) {
  const s = String(rhs || '').trim();
  const dm = /^"((?:[^"\\]|\\.)*)"(.*)$/.exec(s);
  if (dm) {
    let val = dm[1];
    try { val = JSON.parse(`"${dm[1]}"`); } catch {}
    return { ok: true, value: val, rest: dm[2] };
  }
  const sm = /^'([^']*)'(.*)$/.exec(s);
  if (sm) return { ok: true, value: sm[1], rest: sm[2] };
  return { ok: false, value: '', rest: '' };
}

function mergeCodexToml(existingText, entries) {
  const eol = existingText.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailing = /\r?\n$/.test(existingText);
  const lines = existingText ? existingText.split(/\r?\n/) : [];
  if (hadTrailing && lines.length && lines[lines.length - 1] === '') lines.pop();

  let secIdx = lines.findIndex((l) => /^\s*\[/.test(l));
  if (secIdx === -1) secIdx = lines.length;
  const topLines = lines.slice(0, secIdx);
  const restLines = lines.slice(secIdx);
  const changes = [];

  for (const [key, val] of entries) {
    if (!val) continue;
    const keyRe = new RegExp(`^(\\s*${key}\\s*=\\s*)(.*)$`);
    let found = false;
    for (let i = 0; i < topLines.length; i++) {
      const m = keyRe.exec(topLines[i]);
      if (!m) continue;
      found = true;
      const parsed = parseTomlStringValue(m[2]);
      if (parsed.ok && parsed.value === val) break;
      const trailingComment = parsed.ok && /^\s*#/.test(parsed.rest) ? parsed.rest : '';
      topLines[i] = `${m[1]}${JSON.stringify(val)}${trailingComment}`;
      changes.push(`${key}="${val}"`);
      break;
    }
    if (!found) {
      let insertAt = topLines.length;
      while (insertAt > 0 && topLines[insertAt - 1].trim() === '') insertAt--;
      topLines.splice(insertAt, 0, `${key} = ${JSON.stringify(val)}`);
      changes.push(`${key}="${val}"`);
    }
  }

  if (!changes.length) return { content: existingText, changes: [] };
  if (restLines.length && topLines.length && topLines[topLines.length - 1].trim() !== '') {
    topLines.push('');
  }
  return { content: [...topLines, ...restLines].join(eol) + eol, changes };
}

function applyCodex(policy, { home, env, platform, backupsDir, dryRun }) {
  const dir = env.CODEX_HOME || path.join(home, '.codex');
  if (!hasPath(dir)) return { id: 'codex', label: LABELS.codex, ok: true, status: 'skipped', file: '', msg: '未安装，跳过', changes: [] };
  const file = path.join(dir, 'config.toml');
  const raw = hasPath(file) ? fs.readFileSync(file, 'utf8') : '';
  const cx = policy.codex;
  const sandbox = platform === 'win32' ? cx.sandboxWin : cx.sandboxLinux;
  const entries = [
    ['approval_policy', cx.approvalPolicy],
    ['approvals_reviewer', cx.approvalsReviewer],
    ['sandbox', sandbox],
  ].filter(([, v]) => !!v);
  if (!entries.length) {
    return { id: 'codex', label: LABELS.codex, ok: true, status: 'unchanged', file, msg: '策略未指定 Codex 字段，跳过', changes: [] };
  }
  const { content, changes } = mergeCodexToml(raw, entries);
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

function applyAgy(policy, { home, env, backupsDir, dryRun }) {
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

  // Locate the end of the rules: block and split into "- " item blocks.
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

  // Inspect existing shell+allow block and refuse to auto-add entries matching a shell deny rule.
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
} = {}) {
  const policy = normalizePolicy(rawPolicy);
  const hash = policyHash(policy);
  const wanted = Array.isArray(targets) && targets.length
    ? TARGETS.filter((t) => targets.includes(t))
    : TARGETS;
  const backupsDir = path.join(home, '.ametyping', 'config-backups', 'permissions');
  const ctx = { home, env, platform, backupsDir, dryRun: dryRun === true };
  const results = wanted.map((id) => {
    try { return APPLIERS[id](policy, ctx); }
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

module.exports = {
  TARGETS,
  LABELS,
  DEFAULT_POLICY,
  normalizePolicy,
  policyHash,
  applyPermissionsPolicy,
  mergeCodexToml,
  mergeKiroYaml,
};

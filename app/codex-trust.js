// Pre-trust Codex project directories before launching an interactive Codex session so ame-team / dashboard
// launches skip the "Trust this folder? -> Trust and continue" gate without touching login or model settings.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

let atomicWriteText = null;
try {
  ({ atomicWriteText } = require('../remote/agent/hook-installer-common'));
} catch {}

const EPHEMERAL_DIR_RE = /[\\/]\.(?:ame-worktrees|claude[\\/]worktrees)(?:[\\/]|$)|[\\/]ame-(?:launch|mode|key|perm)test/i;

function codexDirOf({ home = os.homedir(), codexHome = '' } = {}) {
  return codexHome || process.env.CODEX_HOME || path.join(home, '.codex');
}

function codexConfigPath(opts = {}) {
  return path.join(codexDirOf(opts), 'config.toml');
}

function stripExtendedPrefix(p) {
  return String(p || '').replace(/^\\\\\?\\/, '');
}

function normalizeProjectKey(dir, platform = process.platform) {
  let raw = String(dir || '').trim();
  if (!raw) return '';
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  try {
    if (platform === process.platform && fs.existsSync(raw)) raw = fs.realpathSync.native(raw);
    else raw = pathMod.resolve(raw);
  } catch {
    try { raw = pathMod.resolve(raw); } catch {}
  }
  raw = stripExtendedPrefix(raw);
  if (platform === 'win32') {
    raw = raw.replace(/\//g, '\\');
    // Strip trailing backslashes except drive root (e.g. C:\)
    raw = raw.replace(/\\+$/, (m, offset, str) => (offset === 2 && /^[A-Za-z]:/.test(str) ? '\\' : ''));
    if (/^[A-Za-z]:$/.test(raw)) raw += '\\';
    return raw.toLowerCase();
  }
  raw = raw.replace(/\\/g, '/');
  if (raw.length > 1) raw = raw.replace(/\/+$/, '');
  return raw;
}

// Fast pure-JS upward lookup for the nearest .git directory/file (works for both normal repos and git worktrees).
function findGitRoot(dir) {
  let cur;
  try {
    cur = fs.existsSync(dir) ? fs.realpathSync.native(dir) : path.resolve(dir);
  } catch {
    cur = path.resolve(dir);
  }
  for (let i = 0; i < 30; i++) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) return cur;
    } catch {}
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return '';
}

function isEphemeralDir(dir, platform = process.platform, tmpDir = os.tmpdir()) {
  const norm = normalizeProjectKey(dir, platform);
  if (!norm) return true;
  if (EPHEMERAL_DIR_RE.test(norm)) return true;
  const tmpNorm = tmpDir ? normalizeProjectKey(tmpDir, platform) : '';
  if (tmpNorm) {
    const sep = platform === 'win32' ? '\\' : '/';
    const prefix = tmpNorm.endsWith(sep) ? tmpNorm : tmpNorm + sep;
    if (norm === tmpNorm || norm.startsWith(prefix)) return true;
  }
  return false;
}

function formatTomlKey(key) {
  const s = String(key || '');
  if (!s.includes("'") && !/[\r\n\t\x00-\x1f\x7f]/.test(s)) return `'${s}'`;
  return JSON.stringify(s);
}

// Parse a TOML [projects.'...'] or [projects."..."] section header into its raw project path.
function parseProjectSectionHeader(line) {
  const trimmed = String(line || '').trim();
  let m = /^\[projects\.'([^']*)'\]\s*(?:#.*)?$/.exec(trimmed);
  if (m) return m[1];
  m = /^\[projects\.("(?:[^"\\]|\\.)*")\]\s*(?:#.*)?$/.exec(trimmed);
  if (m) {
    try { return JSON.parse(m[1]); } catch { return ''; }
  }
  return '';
}

function canonicalComparable(rawPath, platform = process.platform) {
  let s = stripExtendedPrefix(String(rawPath || '').trim());
  if (!s) return '';
  if (platform === 'win32') {
    s = s.replace(/\//g, '\\');
    s = s.replace(/\\+$/, (m, offset, str) => (offset === 2 && /^[A-Za-z]:/.test(str) ? '\\' : ''));
    if (/^[A-Za-z]:$/.test(s)) s += '\\';
    return s.toLowerCase();
  }
  s = s.replace(/\\/g, '/');
  if (s.length > 1) s = s.replace(/\/+$/, '');
  return s;
}

// Pure function: appends missing [projects.'<dir>'] trust_level = "trusted" entries without altering existing sections.
// Any project already listed in config.toml (whether trusted or explicitly untrusted) is left untouched.
function mergeCodexProjectTrust(raw, dirs, { platform = process.platform } = {}) {
  const src = String(raw || '');
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const existing = new Set();
  for (const line of src.split(/\r?\n/)) {
    const p = parseProjectSectionHeader(line);
    if (p) existing.add(canonicalComparable(p, platform));
  }

  const added = [];
  const blocks = [];
  for (const dir of dirs || []) {
    const key = canonicalComparable(dir, platform);
    if (!key || existing.has(key)) continue;
    existing.add(key);
    added.push(key);
    blocks.push(`[projects.${formatTomlKey(key)}]${eol}trust_level = "trusted"`);
  }
  if (!blocks.length) return { next: src, added: [], changed: false };

  const body = src.replace(/(?:\r?\n)*$/, '');
  const next = body ? `${body}${eol}${eol}${blocks.join(`${eol}${eol}`)}${eol}` : `${blocks.join(`${eol}${eol}`)}${eol}`;
  return { next, added, changed: next !== src };
}

function writeTextAtomic(file, content) {
  if (typeof atomicWriteText === 'function') {
    atomicWriteText(file, content, { backupExt: '.ame-backup-trust', backupOnce: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.ame-tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, file);
}

// Resolve target project keys (cwd + git root if different) for Codex trust.
function targetProjectKeys(cwd, platform = process.platform) {
  const keys = [];
  const add = (p) => {
    const k = normalizeProjectKey(p, platform);
    if (k && !keys.includes(k)) keys.push(k);
  };
  const gitRoot = findGitRoot(cwd);
  if (gitRoot) add(gitRoot);
  add(cwd);
  return keys;
}

// Build the `-c projects={'<path>'={trust_level='trusted'},...}` CLI args for a one-shot launch override.
// It has to be ONE inline table, not `-c projects.'<path>'.trust_level='trusted'`: codex-cli 0.177.1 splits the dotted
// path at every "." even inside the quotes, so a directory with a dotted part (.ame-worktrees, .claude/worktrees, a
// "my.proj" folder) fails at startup with "unknown configuration field `projects.*.ame-worktrees\...'`" and the window
// closes at once. The inline table is merged with the [projects.*] of config.toml (measured: an entry already in
// config.toml is kept) and has no spaces, so it survives PowerShell / cmd.exe argument handling as one argument.
// When launched via Windows cmd.exe shim (codex.cmd), skip keys containing cmd metacharacters (&|<>^%!).
function buildCodexTrustArgs(keys, { cmdSafe = false } = {}) {
  const entries = [];
  for (const key of keys || []) {
    if (!key || /[\r\n\x00-\x1f\x7f]/.test(key)) continue;
    if (cmdSafe && /[&|<>^%!]/.test(key)) continue;
    entries.push(`${formatTomlKey(key)}={trust_level='trusted'}`);
  }
  return entries.length ? ['-c', `projects={${entries.join(',')}}`] : [];
}

// Main entry used before launching Codex:
// - Persists non-ephemeral target directories into ~/.codex/config.toml (if missing)
// - Always returns `-c` CLI args covering both regular and ephemeral/worktree directories
function prepareCodexTrust(cwd, { home = os.homedir(), codexHome = '', platform = process.platform, persist = true, cmdSafe = false, tmpDir = os.tmpdir() } = {}) {
  const keys = targetProjectKeys(cwd, platform);
  const cliArgs = buildCodexTrustArgs(keys, { cmdSafe });
  const configPath = codexConfigPath({ home, codexHome });
  const persisted = [];
  const skippedEphemeral = [];

  if (persist && keys.length) {
    const toPersist = [];
    for (const k of keys) {
      if (isEphemeralDir(k, platform, tmpDir)) skippedEphemeral.push(k);
      else toPersist.push(k);
    }
    if (toPersist.length) {
      try {
        const dir = path.dirname(configPath);
        if (fs.existsSync(configPath) || fs.existsSync(dir)) {
          const raw = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
          const merged = mergeCodexProjectTrust(raw, toPersist, { platform });
          if (merged.changed) {
            writeTextAtomic(configPath, merged.next);
            persisted.push(...merged.added);
          }
        }
      } catch {
        // Non-fatal: CLI -c override and TUI greet fallback still protect the launch.
      }
    }
  }

  return { keys, cliArgs, persisted, skippedEphemeral, configPath };
}

// Codex asks "Hooks need review" whenever a hook it runs is new or changed (12-22, dell97: Codex 0.179 started
// running the PreCompact / PostCompact / Subagent* hooks AmeTyping installed earlier, and every mesh worker stopped
// there). A launch may answer "Trust all" for the user only when every hook Codex could be asking about is
// AmeTyping's own: ~/.codex/hooks.json holds nothing but codex-hook.js of an AmeTyping copy, config.toml defines no
// hooks of its own, no plugin ships a hooks.json, and the folder (or a parent) has no project .codex/hooks.json.
// -> { ok: true } | { ok: false, why }
const OWN_HOOK_RE = /ametyping[\\/][^'"\s]*codex-hook\.js['"]?\s*$/i;
function ownHooksOnly({ cwd = '', home = os.homedir(), codexHome = '' } = {}) {
  const dir = codexDirOf({ home, codexHome });
  let hooks;
  try { hooks = JSON.parse(fs.readFileSync(path.join(dir, 'hooks.json'), 'utf8')); } catch { return { ok: false, why: '读不了 hooks.json' }; }
  const events = (hooks && hooks.hooks) || {};
  for (const [ev, groups] of Object.entries(events)) {
    for (const g of Array.isArray(groups) ? groups : []) {
      for (const h of (g && Array.isArray(g.hooks)) ? g.hooks : []) {
        for (const c of [h && h.command, h && h.command_windows].filter(Boolean)) {
          if (!OWN_HOOK_RE.test(String(c))) return { ok: false, why: `hooks.json 的 ${ev} 里有别的命令` };
        }
      }
    }
  }
  try {
    const toml = fs.readFileSync(path.join(dir, 'config.toml'), 'utf8');
    if (/^\s*\[\[?\s*hooks\.(?!state\b)/m.test(toml)) return { ok: false, why: 'config.toml 里另配了 hooks' };
  } catch {}
  const walk = (d, depth) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return false; }
    for (const e of ents) {
      if (e.isFile() && /^hooks\.json$/i.test(e.name)) return true;
      if (e.isDirectory() && depth > 0 && e.name !== 'node_modules' && walk(path.join(d, e.name), depth - 1)) return true;
    }
    return false;
  };
  if (walk(path.join(dir, 'plugins'), 6)) return { ok: false, why: '有插件自带 hooks' };
  for (let d = cwd ? path.resolve(cwd) : ''; d; ) {
    const userLevel = [path.resolve(dir, '..'), path.resolve(home), path.resolve(os.homedir())].includes(path.resolve(d));   // ~/.codex itself
    if (!userLevel && fs.existsSync(path.join(d, '.codex', 'hooks.json'))) return { ok: false, why: `${d} 有项目级 hooks` };
    const up = path.dirname(d);
    d = up === d ? '' : up;
  }
  return { ok: true };
}

module.exports = {
  ownHooksOnly,
  codexDirOf,
  codexConfigPath,
  normalizeProjectKey,
  findGitRoot,
  isEphemeralDir,
  formatTomlKey,
  parseProjectSectionHeader,
  mergeCodexProjectTrust,
  targetProjectKeys,
  buildCodexTrustArgs,
  prepareCodexTrust,
};

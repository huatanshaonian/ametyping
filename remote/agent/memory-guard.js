'use strict';
// Synchronous (<1 ms, zero network) PreToolUse guard shared by Claude Code, Codex, and AGY hooks.
// Blocks direct writes/edits to native local memory files (such as ~/.claude/projects/*/memory/*.md,
// ~/.codex/memories/*.md, ~/.claude/CLAUDE.md, ~/.gemini/GEMINI.md, ~/.codex/AGENTS.md) and redirects
// agents to submit structured proposals through the `windose-memory` MCP (`memory_propose`).

const os = require('os');
const path = require('path');

const FILE_WRITE_TOOLS = new Set([
  'write', 'edit', 'multiedit', 'notebookedit',
  'write_file', 'write_to_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content',
]);
const SHELL_TOOLS = new Set(['bash', 'run_command', 'shell', 'powershell']);
const SHELL_WRITE_RE = /(?:>>?|\btee\b|\bset-content\b|\badd-content\b|\bout-file\b|\bcp\b|\bmv\b|\brm\b|\bcopy-item\b|\bmove-item\b|\bremove-item\b|\bdel\b|\bpython(?:\d|\.\d)?\s+-c\b|\bnode\s+-e\b)/i;

function normSlashes(p) {
  let s = String(p || '').trim().replace(/^["']|["']$/g, '');
  if (!s) return '';
  s = s.replace(/^(?:\\\\\?\\|\/\/\?\/)/, '').replace(/\\/g, '/').replace(/\/+/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

function expandTilde(p, home) {
  const s = String(p || '').trim().replace(/^["']|["']$/g, '');
  if (!s) return '';
  if (s === '~') return home;
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(home, s.slice(2));
  return s;
}

function resolveAbs(rawPath, { cwd = '', home = os.homedir() } = {}) {
  const expanded = expandTilde(rawPath, home);
  if (!expanded) return '';
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(expanded) || /^\\\\[^\\]/.test(expanded);
  const isPosixAbs = expanded.startsWith('/');
  if (isWinAbs || isPosixAbs) return normSlashes(expanded);
  if (cwd) return normSlashes(path.resolve(cwd, expanded));
  return normSlashes(expanded);
}

function isProtectedMemoryPath(rawPath, { cwd = '', home = os.homedir(), env = process.env } = {}) {
  const abs = resolveAbs(rawPath, { cwd, home });
  if (!abs) return false;
  const cmp = (p) => (process.platform === 'win32' || /^[A-Za-z]:\//.test(abs) ? normSlashes(p).toLowerCase() : normSlashes(p));
  const target = cmp(abs);
  const h = cmp(home);
  const claudeDir = cmp(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'));
  const codexDir = cmp(env.CODEX_HOME || path.join(home, '.codex'));
  const agyCfg = cmp(env.AGY_CONFIG_DIR || path.join(home, '.gemini', 'config'));
  const opencodeDir = cmp(env.OPENCODE_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode'));

  // 1. Exact user-level instruction / memory entry files
  const exact = new Set([
    `${claudeDir}/claude.md`,
    `${codexDir}/agents.md`,
    `${codexDir}/agents.override.md`,
    `${h}/.gemini/gemini.md`,
    `${opencodeDir}/agents.md`,
  ]);
  if (exact.has(target)) return true;

  // 2. Managed memory & rules directories
  const prefixes = [
    `${claudeDir}/rules/`,
    `${codexDir}/memories/`,
    `${codexDir}/memories_v2/`,
    `${agyCfg}/rules/`,
    `${h}/.agents/rules/`,
  ];
  if (prefixes.some((pre) => target.startsWith(pre))) return true;

  // 3. Claude Code per-project auto-memory (~/.claude/projects/<encoded>/memory/**)
  const claudeProjPrefix = `${claudeDir}/projects/`;
  if (target.startsWith(claudeProjPrefix)) {
    const rest = target.slice(claudeProjPrefix.length);
    if (/^[^/]+\/memory(?:\/|$)/.test(rest)) return true;
  }
  return false;
}

function extractWriteTargetPaths(toolName, toolInput, { cwd = '', home = os.homedir() } = {}) {
  const name = String(toolName || '').trim().toLowerCase();
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  const paths = [];
  if (FILE_WRITE_TOOLS.has(name)) {
    for (const k of ['file_path', 'path', 'Path', 'TargetFile', 'AbsolutePath', 'FilePath', 'notebook_path']) {
      if (typeof input[k] === 'string' && input[k].trim()) paths.push(input[k].trim());
    }
    if (Array.isArray(input.edits)) {
      for (const e of input.edits) {
        if (e && typeof e.file_path === 'string' && e.file_path.trim()) paths.push(e.file_path.trim());
      }
    }
    return paths;
  }
  if (name === 'apply_patch') {
    const body = String(input.command || input.patch || input.input || '');
    for (const m of body.matchAll(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/gm)) {
      if (m[1] && m[1].trim()) paths.push(m[1].trim());
    }
    return paths;
  }
  if (SHELL_TOOLS.has(name)) {
    const rawCmd = Array.isArray(input.command) ? input.command.join(' ') : String(input.CommandLine || input.command || '');
    if (!rawCmd || !SHELL_WRITE_RE.test(rawCmd)) return [];
    const tokens = rawCmd.match(/(?:"[^"]+"|'[^']+'|[^\s"'|&;]+)/g) || [];
    for (const tok of tokens) {
      const cleaned = tok.replace(/^["'>]+|["']+$/g, '');
      if (/[\\/]/.test(cleaned) && /(?:claude|codex|gemini|agents|opencode|memory|memories|rules)/i.test(cleaned)) {
        paths.push(cleaned);
      }
    }
  }
  return paths;
}

function buildBlockReason(targetPath) {
  return [
    `[AmeTyping 记忆写入拦截] 禁止直接编辑本地原生记忆文件（${targetPath}）。`,
    '本系统长期记忆以 Windose 统一记忆库为唯一真源：',
    '- 沉淀可复用经验、用户纠正/偏好、实测结论或环境事实：请调用 `windose-memory` MCP 的 `memory_propose`（填写 scope、kind、evidence；用户偏好/纠正标 kind="preference"/"correction" 由用户审批进 L0，其余实测/踩坑默认进 L2 wiki）。',
    '- 当前任务的阶段进度、计划或跨压缩工作快照：请写到当前工作区的 `.ame/state/<名称>.md`（或使用 AmeMesh 黑板与任务表），不要写进系统记忆路径。',
  ].join('\n');
}

function checkMemoryFileWrite({ toolName = '', toolInput = {}, cwd = '', home = os.homedir(), env = process.env } = {}) {
  if (env && env.AME_ALLOW_MEMORY_FILE_WRITE === '1') return { allow: true };
  const candidates = extractWriteTargetPaths(toolName, toolInput, { cwd, home });
  for (const p of candidates) {
    if (isProtectedMemoryPath(p, { cwd, home, env })) {
      return { allow: false, path: p, reason: buildBlockReason(p) };
    }
  }
  return { allow: true };
}

module.exports = {
  checkMemoryFileWrite,
  isProtectedMemoryPath,
  extractWriteTargetPaths,
};

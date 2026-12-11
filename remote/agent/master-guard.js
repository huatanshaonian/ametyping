'use strict';
// Local, synchronous (<1 ms) Master Guard policy engine shared by AGY, Codex, and Claude Code PreToolUse hooks.
// When a session is registered as the active Master of a project with `strictMaster: true`, this module blocks
// hands-on execution (editing non-.md files, running non-git/non-readonly shell commands, submitting HPC jobs)
// while allowing planning/docs (.md), all git operations, read-only inspection, and mesh/read-only-HPC MCP tools.
const fs = require('fs');
const os = require('os');
const path = require('path');

const GUARD_FILE = process.env.AME_MASTER_GUARD_FILE || path.join(os.homedir(), '.ametyping', 'master-guard.json');

const WRITE_TOOLS = new Set([
  'write', 'edit', 'multiedit', 'notebookedit',
  'write_file', 'edit_file', 'multi_edit', 'replace_file_content', 'multi_replace_file_content',
  'apply_patch', 'create_file', 'delete_file', 'patch_file', 'write_to_file',
]);

const SHELL_TOOLS = new Set([
  'bash', 'run_command', 'shell', 'execute_command', 'terminal', 'run_shell_command',
]);

const BLOCKED_HPC_TOOLS = new Set([
  'hpc_submit', 'hpc_cancel', 'hpc_prioritize',
]);

// Commands allowed in Master strict mode: ALL git operations + pure read-only inspection/navigation.
const ALLOWED_SHELL_CMDS = new Set([
  'git',
  'cd', 'set-location', 'sl', 'pushd', 'popd', 'pwd', 'get-location', 'gl',
  'ls', 'dir', 'get-childitem', 'gci', 'tree',
  'cat', 'type', 'get-content', 'gc', 'head', 'tail', 'less', 'more', 'wc', 'stat', 'file',
  'grep', 'egrep', 'fgrep', 'rg', 'select-string', 'sls', 'find', 'findstr', 'where', 'which', 'get-command', 'gcm',
  'echo', 'write-output', 'printf', 'true', 'false', 'test', '[',
  'select-object', 'select', 'where-object', 'where', 'sort-object', 'sort', 'measure-object', 'measure',
  'format-table', 'ft', 'format-list', 'fl', 'out-string', 'convertto-json', 'convertfrom-json', 'foreach-object',
]);

function stripSidPrefix(sid) {
  const s = String(sid || '').trim();
  const m = /^(?:claude|agy|codex|opencode|kiro):(.+)$/i.exec(s);
  return (m ? m[1] : s).toLowerCase();
}

function writeMasterGuardRules(rules, file = GUARD_FILE) {
  const list = Array.isArray(rules) ? rules : [];
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, updatedAt: Date.now(), rules: list }, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

function readMasterGuardRules(file = GUARD_FILE) {
  try {
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed && parsed.rules) ? parsed.rules : [];
  } catch {
    return [];
  }
}

function findMatchingRule(sessionId, file = GUARD_FILE) {
  const normSid = stripSidPrefix(sessionId);
  if (!normSid) return null;
  const rules = readMasterGuardRules(file);
  for (const r of rules) {
    if (!r || !r.sessionId || r.strictMaster === false) continue;
    if (stripSidPrefix(r.sessionId) === normSid) return r;
  }
  return null;
}

function extractTargetPaths(toolName, input) {
  if (!input || typeof input !== 'object') return [];
  const lower = String(toolName || '').toLowerCase();
  if (lower === 'apply_patch') {
    const raw = String(input.command || input.patch || input.input || '');
    return [...raw.matchAll(/^\*\*\* (?:Update|Add|Delete) File:\s*(.+?)\s*$/gm)].map((m) => m[1]);
  }
  const paths = [];
  for (const k of ['Path', 'path', 'file_path', 'filePath', 'TargetFile', 'target_file', 'notebook_path', 'FilePath']) {
    if (typeof input[k] === 'string' && input[k].trim()) paths.push(input[k].trim());
  }
  return paths;
}

function isMarkdownPath(p) {
  return /\.(?:md|markdown)$/i.test(String(p || '').trim());
}

function stripQuoted(str) {
  let out = '';
  let quote = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < str.length) { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out;
}

function hasFileWriteRedirection(unquoted) {
  // Remove harmless fd/null redirects like `2>&1`, `>&2`, `> /dev/null`, `> $null`, `> NUL`
  const cleaned = unquoted
    .replace(/\d*>&\d+/g, ' ')
    .replace(/\d*>>?\s*(?:\/dev\/null|nul|\$null)\b/gi, ' ');
  return /(?:^|[\s;()|&])\d*>>?/.test(cleaned);
}

function splitShellSegments(unquoted) {
  return unquoted
    .split(/(?:\r?\n|&&|\|\||;|\|)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function extractCommandVerb(segment) {
  const tokens = segment.split(/\s+/).filter(Boolean);
  for (const raw of tokens) {
    // Skip leading env assignments (`FOO=bar`), PowerShell `$env:FOO=...`, or subshell parens
    const tok = raw.replace(/^[({]+/, '').replace(/[)}]+$/, '');
    if (!tok) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue;
    if (/^\$env:[A-Za-z0-9_]+=/i.test(tok)) continue;
    if (/^(?:if|then|else|elif|fi|for|do|done|in)$/i.test(tok)) continue;
    // Strip path prefix (e.g. `/usr/bin/git` or `C:\...\git.exe`) and `.exe`
    const base = tok.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
    return base;
  }
  return '';
}

function isAllowedMasterShellCommand(cmdStr) {
  const raw = String(cmdStr || '').trim();
  if (!raw) return true;
  const unquoted = stripQuoted(raw);
  // Reject subshell command substitution (`$(...)` or backticks) outside quotes to prevent bypasses like `echo $(pytest)`.
  if (/\$\(|`/.test(unquoted)) return false;
  if (hasFileWriteRedirection(unquoted)) return false;
  const segments = splitShellSegments(unquoted);
  if (!segments.length) return true;
  for (const seg of segments) {
    const verb = extractCommandVerb(seg);
    if (!verb) continue;
    if (!ALLOWED_SHELL_CMDS.has(verb)) return false;
  }
  return true;
}

function resolveBlockedMcpTool(toolName, input) {
  const rawName = String(toolName || '').trim();
  const lower = rawName.toLowerCase();
  if (lower === 'call_mcp_tool' && input && typeof input === 'object') {
    const inner = String(input.ToolName || input.toolName || '').trim().toLowerCase();
    if (BLOCKED_HPC_TOOLS.has(inner)) return inner;
    return '';
  }
  // Claude Code / Codex MCP naming: `mcp__windose-hpc__hpc_submit` or bare `hpc_submit`
  const tail = lower.includes('__') ? lower.slice(lower.lastIndexOf('__') + 2) : lower;
  if (BLOCKED_HPC_TOOLS.has(tail)) return tail;
  return '';
}

function denyMessage(rule, actionDesc) {
  const projLabel = rule.projectName || rule.projectId || '当前项目';
  return `[AmeMesh 主控统筹围栏] 项目「${projLabel}」已开启「主控禁动手」（strictMaster），禁止 Master 直接${actionDesc}。请使用 mesh_spawn 派给专职 Worker 执行（Master 允许：读写 .md 文档、任意 git 操作、只读查文件/查日志、ame-mesh 调度与 hpc 只读查询）。如确需临时亲自操作，请在项目管理顶栏取消勾选「主控禁动手」。`;
}

function checkMasterToolUse({ sessionId, toolName, toolInput, isSubagent = false, guardFile = GUARD_FILE } = {}) {
  if (isSubagent || !sessionId || !toolName) return { allow: true };
  const rule = findMatchingRule(sessionId, guardFile);
  if (!rule) return { allow: true };

  const lowerTool = String(toolName).trim().toLowerCase();
  const input = (toolInput && typeof toolInput === 'object') ? toolInput : {};

  // 1. File write/edit tools: allow ONLY .md/.markdown files
  if (WRITE_TOOLS.has(lowerTool)) {
    const paths = extractTargetPaths(toolName, input);
    if (paths.length > 0 && paths.every(isMarkdownPath)) {
      return { allow: true };
    }
    const label = paths.length ? `修改非文档文件（${paths.slice(0, 3).join(', ')}）` : `调用写文件工具 ${toolName}`;
    return { allow: false, rule, reason: denyMessage(rule, label) };
  }

  // 2. Shell/terminal execution tools: allow ALL git operations + pure read-only commands
  if (SHELL_TOOLS.has(lowerTool)) {
    const cmd = input.CommandLine || input.command || input.cmd || '';
    if (isAllowedMasterShellCommand(cmd)) {
      return { allow: true };
    }
    const preview = String(cmd).replace(/\s+/g, ' ').trim().slice(0, 80);
    return { allow: false, rule, reason: denyMessage(rule, `执行非只读/非 git 命令（${preview || toolName}）`) };
  }

  // 3. Blocked write/submit MCP tools (e.g. windose-hpc hpc_submit/hpc_cancel/hpc_prioritize)
  const blockedMcp = resolveBlockedMcpTool(toolName, input);
  if (blockedMcp) {
    return { allow: false, rule, reason: denyMessage(rule, `调用算力变更工具 ${blockedMcp}`) };
  }

  return { allow: true };
}

module.exports = {
  GUARD_FILE,
  writeMasterGuardRules,
  readMasterGuardRules,
  isAllowedMasterShellCommand,
  checkMasterToolUse,
};

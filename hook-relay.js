#!/usr/bin/env node
'use strict';
// Claude Code hook relay -> the AmeTyping desktop pet (listens on 127.0.0.1:3940).
// Maps the hook JSON to a pet event plus a short human-readable progress line
// ("在读 renderer.js", "完成了：..."), fires non-blocking POSTs, and always exits fast
// so hooks never slow Claude down (a pet not running = silently ignored). Local only.
const path = require('path');
const {
  cut: cutCommon,
  baseName: base,
  looksLikeToolFailure,
  readFileTail,
  postLoopbackJson,
  runJsonHook,
  readL1BriefIfMain,
  reportMeshNodeSession,
  reportMeshToolHint,
  matchProjectBriefForPrompt,
  combineAdditionalContext,
  prefetchMemoriesForPrompt,
} = require('./remote/agent/hook-common');

const { isWaitingForUserReply } = require('./app/reply-waiting');

const PORTS = [Number(process.env.AME_PORT) || 3940];
const READING_TOOLS = new Set(['Read', 'NotebookRead']);
const ASK_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);
const COMPACT_CMD_RE = /^\/(?:compact|autocompact|clear)(?:\s|$)/i;
const cut = (s, n) => cutCommon(s, n, true);

function classifyNotification(p) {
  const ntype = String((p && p.notification_type) || '').trim().toLowerCase();
  const msg = String((p && p.message) || '');
  if (ntype === 'idle_prompt' || /waiting for your input/i.test(msg)) {
    return { event: 'idle', asking: false };
  }
  if (ntype === 'permission_prompt' || ntype === 'elicitation_dialog' || /permission to use|needs your permission|needs your approval/i.test(msg)) {
    return { event: 'waiting', asking: true };
  }
  return { event: 'waiting', asking: false };
}

function stopReplyText(p) {
  if (p && p.last_assistant_message) return String(p.last_assistant_message);
  return lastAssistantText(p && p.transcript_path, true);
}

function mapEvent(p) {
  if (!p || typeof p !== 'object') return null;
  // subagent internals: only their tool calls
  if (p.agent_id && !['PreToolUse', 'PostToolUse', 'PostToolUseFailure'].includes(p.hook_event_name)) return null;
  switch (p.hook_event_name) {
    case 'UserPromptSubmit':
      return COMPACT_CMD_RE.test(String(p.prompt || '').trim()) ? 'thinking' : 'message';
    case 'PreCompact':
    case 'PostCompact': return 'thinking';
    case 'PreToolUse':
      if (!p.agent_id && ASK_TOOLS.has(p.tool_name)) return 'waiting';
      return READING_TOOLS.has(p.tool_name) ? 'reading' : 'thinking';
    case 'PostToolUse': return looksLikeToolFailure(p.tool_response) ? 'error' : 'thinking';
    case 'PostToolUseFailure': return 'error';
    case 'Notification': return classifyNotification(p).event;
    case 'Stop': return isWaitingForUserReply(stopReplyText(p)) ? 'waiting' : 'done';
    case 'StopFailure': return 'error';
    case 'SessionStart': return 'idle';
    case 'SessionEnd': return 'quit';
    default: return null;
  }
}

function describeTool(name, i) {
  i = i || {};
  switch (name) {
    case 'Read': case 'NotebookRead': return `在读 ${base(i.file_path || i.notebook_path)}`;
    case 'Edit': case 'MultiEdit': case 'NotebookEdit': return `在改 ${base(i.file_path || i.notebook_path)}`;
    case 'Write': return `在写 ${base(i.file_path)}`;
    case 'Bash': case 'PowerShell': return `在跑：${cut(i.description || i.command, 56)}`;
    case 'Grep': return `在找 “${cut(i.pattern, 24)}”`;
    case 'Glob': return `在找文件 ${cut(i.pattern, 26)}`;
    case 'WebSearch': return `在搜 ${cut(i.query, 48)}`;
    case 'WebFetch': return `在看网页 ${cut((i.url || '').replace(/^https?:\/\//, ''), 30)}`;
    case 'Agent': case 'Task': return `派了个助手：${cut(i.description || i.prompt, 48)}`;
    case 'TodoWrite': {
      const cur = (i.todos || []).find((t) => t.status === 'in_progress');
      return cur ? `正在：${cut(cur.activeForm || cur.content, 50)}` : '在整理待办';
    }
    case 'Skill': return `在用技能 ${cut(i.skill, 24)}`;
    case 'AskUserQuestion': return '向你提问';
    case 'ExitPlanMode': return '等你确认计划';
    default: return `在用 ${cut(String(name || '').replace(/^mcp__[^_]+__/, ''), 28)}`;
  }
}

function sessionTitle(file) {
  if (!file) return '';
  for (const n of [256e3, 4e6]) {
    let tail = '';
    try { tail = readFileTail(file, n); } catch { return ''; }
    if (!tail) return '';
    const lines = tail.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i];
      if (!l.includes('"custom-title"') && !l.includes('"agent-name"')) continue;
      try {
        const o = JSON.parse(l);
        const t = o.customTitle || o.agentName;
        if (t) return String(t).slice(0, 60);
      } catch {}
    }
  }
  return '';
}

function lastAssistantText(file, preserveLines = false) {
  let tail = '';
  try { tail = readFileTail(file, 300000); } catch { return ''; }
  if (!tail) return '';
  const lines = tail.split('\n').reverse();
  for (const l of lines) {
    let o;
    try { o = JSON.parse(l); } catch { continue; }
    const m = o && o.message;
    if (!o || o.type !== 'assistant' || !m || !Array.isArray(m.content)) continue;
    const t = m.content.filter((c) => c && c.type === 'text').map((c) => c.text).join('\n').trim();
    if (t) return preserveLines ? t : t.replace(/[#*`>|_]/g, '').replace(/\s+/g, ' ');
  }
  return '';
}

function describe(p, event) {
  switch (p.hook_event_name) {
    case 'UserPromptSubmit':
      return COMPACT_CMD_RE.test(String(p.prompt || '').trim()) ? '正在压缩上下文…' : `收到：${cut(p.prompt, 56)}`;
    case 'PreCompact': return '正在压缩上下文…';
    case 'PostCompact': return '上下文已压缩，继续工作';
    case 'PreToolUse': return describeTool(p.tool_name, p.tool_input);
    case 'PostToolUse': return event === 'error' ? `出错了：${p.tool_name}` : '';
    case 'PostToolUseFailure': return `出错了：${p.tool_name}`;
    case 'Notification': {
      const msg = String(p.message || '');
      const perm = /permission to use (.+)$/i.exec(msg);
      if (perm) return `要你确认：用 ${cut(perm[1], 30)}`;
      if (/needs your permission|needs your approval/i.test(msg)) return '要你确认权限';
      if (/waiting for your input/i.test(msg)) return '在等你回复～';
      return `等你一下：${cut(msg, 50)}`;
    }
    case 'StopFailure': return `出错了：${p.error_type || 'API error'}`;
    case 'Stop': {
      const t = p.last_assistant_message
        ? String(p.last_assistant_message).replace(/[#*`>|_]/g, '').replace(/\s+/g, ' ')
        : lastAssistantText(p.transcript_path);
      if (event === 'waiting') return t ? `等你回复：${cut(t, 150)}` : '在等你回复';
      return t ? `完成了：${cut(t, 150)}` : '完成了';
    }
    default: return '';
  }
}

function run() {
  runJsonHook({
    initialTimeoutMs: 700,
    notifyRequestBudgetMs: 400,
    fallbackOutput: '',
    formatOutput: (out) => (typeof out === 'string' ? out : JSON.stringify(out)),
    onPayload: async (p, ctx) => {
      const event = mapEvent(p);
      if (!event) return ctx.finish('');
      let text = '';
      try { text = describe(p, event); } catch {}
      let title = '';
      try { title = sessionTitle(p.transcript_path); } catch {}
      let api;
      try { api = require('./remote/agent/claude-profiles').createProfiles().infer() || undefined; } catch {}
      const isCompacting = p.hook_event_name === 'PreCompact' || p.hook_event_name === 'PostCompact' ||
        (p.hook_event_name === 'UserPromptSubmit' && COMPACT_CMD_RE.test(String(p.prompt || '').trim()));
      const notifInfo = p.hook_event_name === 'Notification' ? classifyNotification(p) : null;
      const isAskTool = p.hook_event_name === 'PreToolUse' && !p.agent_id && ASK_TOOLS.has(p.tool_name);
      const isStopReplyWait = p.hook_event_name === 'Stop' && event === 'waiting';
      const payload = {
        session: p.session_id || null,
        text,
        title,
        project: p.cwd ? path.basename(p.cwd) : '',
        cwd: p.cwd || '',
        transcript: p.transcript_path || '',
        pid: process.ppid,
        api,
        hookEvent: p.hook_event_name,
        agentId: p.agent_id || '',
        ...(isCompacting ? { compacting: true } : {}),
        ...(p.hook_event_name === 'StopFailure' ? { turnEnded: true } : {}),
        ...(isAskTool ? { asking: true } : {}),
        ...(isStopReplyWait ? { asking: false, replyWaiting: true } : {}),
        ...(notifInfo ? { asking: notifInfo.asking, ...(notifInfo.event === 'idle' ? { forceIdle: true } : {}) } : {}),
        eventAt: ctx.eventAt,
      };
      const budget = Math.max(50, ctx.notifyBudgetMs());
      const isUserPromptTurn = p.hook_event_name === 'UserPromptSubmit' && !p.agent_id && Boolean(p.prompt);
      const prefetchTimeout = Number(process.env.AME_MEMORY_PREFETCH_TIMEOUT_MS) || 1800;
      if (isUserPromptTurn) ctx.setGuardTimeout(Math.max(budget, 2200), '');
      const shouldBackfillMesh = !p.agent_id && p.session_id && ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'Stop'].includes(p.hook_event_name);
      const shouldReportToolHint = !p.agent_id && p.session_id && p.hook_event_name === 'PreToolUse' && typeof p.tool_name === 'string' && /mesh_/i.test(p.tool_name);
      const results = await Promise.all([
        ...PORTS.map((port) => postLoopbackJson({
          port,
          route: `/event/${event}`,
          body: payload,
          timeoutMs: budget,
          parseJson: false,
        })),
        shouldBackfillMesh
          ? reportMeshNodeSession({ sessionId: p.session_id, cwd: p.cwd || '', timeoutMs: Math.min(1200, budget) })
          : Promise.resolve(false),
        shouldReportToolHint
          ? reportMeshToolHint({ sessionId: p.session_id, toolName: p.tool_name, input: p.tool_input, cwd: p.cwd || '', timeoutMs: Math.min(350, budget) })
          : Promise.resolve(false),
        isUserPromptTurn
          ? prefetchMemoriesForPrompt({
            prompt: p.prompt,
            sessionId: p.session_id || '',
            cwd: p.cwd || '',
            client: 'claude-hook',
            timeoutMs: prefetchTimeout,
          })
          : Promise.resolve(''),
      ]);
      const prefetched = results[results.length - 1] || '';
      if (p.hook_event_name === 'SessionStart' && !p.agent_id) {
        const brief = readL1BriefIfMain({ cwd: p.cwd || '' });
        if (brief) {
          return ctx.finish({
            hookSpecificOutput: {
              hookEventName: 'SessionStart',
              additionalContext: `[Windose L1 近期态势简报 — 仅作参考初值，实测与当前源码永远优先]\n\n${brief}`,
            },
          });
        }
      }
      if (isUserPromptTurn) {
        const projBrief = matchProjectBriefForPrompt({ prompt: p.prompt, sessionId: p.session_id || '', cwd: p.cwd || '' });
        const extra = combineAdditionalContext(projBrief, prefetched);
        if (extra) {
          return ctx.finish({
            hookSpecificOutput: {
              hookEventName: 'UserPromptSubmit',
              additionalContext: extra,
            },
          });
        }
      }
      ctx.finish('');
    },
  });
}

if (require.main === module) run();
module.exports = { mapEvent, classifyNotification, describeTool, describe, sessionTitle, lastAssistantText };

#!/usr/bin/env node
'use strict';
// Codex lifecycle + permission adapter. stdout is reserved for the hook protocol.
const path = require('path');
const { cutRawWs: cut, looksLikeToolFailure, postLoopbackJson, runJsonHook, readL1BriefIfMain, reportMeshNodeSession, matchProjectBriefForPrompt, combineAdditionalContext, prefetchMemoriesForPrompt } = require('./remote/agent/hook-common');
const { checkMasterToolUse } = require('./remote/agent/master-guard');
const { checkMemoryFileWrite } = require('./remote/agent/memory-guard');
const { detectWake, fallbackReason, takeOverWake } = require('./remote/agent/wake-guard');
const { isWaitingForUserReply } = require('./app/reply-waiting');

function mapHook(p, eventAt = Date.now()) {
  if (!p || typeof p.session_id !== 'string' || !p.session_id) return null;
  const body = {
    provider: 'codex',
    session: p.session_id,
    project: path.basename(p.cwd || ''),
    cwd: p.cwd || '',
    hookEvent: p.hook_event_name,
    eventAt,
    // pid: what started us (Codex, or the shell it runs hooks through): the pet walks up from it to the terminal
    pid: p.agent_id ? undefined : process.ppid,
    transcript: !p.agent_id && typeof p.transcript_path === 'string' ? p.transcript_path : undefined,
    agentId: p.agent_id || '',
    subagent: p.agent_type || '',
  };
  const input = p.tool_input || {};
  if (p.hook_event_name === 'PermissionRequest') {
    return { route: '/permission', body: { ...body, tool: p.tool_name || '工具', input } };
  }
  let event, text = '';
  switch (p.hook_event_name) {
    case 'SessionStart': event = 'idle'; break;
    case 'SessionEnd': event = 'quit'; break;
    case 'UserPromptSubmit':
      if (/^\/(?:compact|autocompact|clear)(?:\s|$)/i.test(String(p.prompt || '').trim())) {
        event = 'thinking'; text = '正在压缩上下文'; body.compacting = true;
      } else {
        event = 'message'; text = `收到：${cut(p.prompt)}`;
      }
      break;
    case 'PreToolUse': {
      if (!p.agent_id && (p.tool_name === 'request_user_input' || p.tool_name === 'AskUserQuestion')) {
        event = 'waiting';
        body.asking = true;
        text = '向你提问';
        break;
      }
      event = 'thinking';
      if (p.tool_name === 'apply_patch') {
        const files = [...String(input.command || '').matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map((m) => m[1]);
        text = files.length ? `在改：${cut(files.join('、'))}` : '在修改文件';
      } else if (p.tool_name === 'Bash') text = `在跑：${cut(input.description || input.command)}`;
      else text = `在用 ${cut(p.tool_name)}`;
      break;
    }
    case 'PostToolUse': {
      const failed = looksLikeToolFailure(p.tool_response);
      event = failed ? 'error' : 'thinking';
      text = failed ? `出错了：${cut(p.tool_name)}` : '';
      break;
    }
    case 'Stop': {
      const lastMsg = typeof p.last_assistant_message === 'string' ? p.last_assistant_message : '';
      if (!p.agent_id && isWaitingForUserReply(lastMsg)) {
        event = 'waiting';
        body.asking = false;
        body.replyWaiting = true;
        text = lastMsg ? `等你回复：${cut(lastMsg, 200)}` : '在等你回复';
      } else {
        event = 'done';
        text = lastMsg ? `完成了：${cut(lastMsg, 200)}` : '完成了';
      }
      break;
    }
    case 'Interrupt': event = 'paused'; text = '已中断'; break;
    case 'PreCompact': event = 'thinking'; text = '正在压缩上下文'; body.compacting = true; break;
    case 'PostCompact': event = 'thinking'; text = '上下文已压缩，继续工作'; body.compacting = true; break;
    case 'SubagentStart': event = 'thinking'; text = `子代理开始：${cut(p.agent_type || p.agent_id)}`; break;
    case 'SubagentStop': event = 'thinking'; text = `子代理完成：${cut(p.agent_type || p.agent_id)}`; break;
    default: return null;
  }
  // A child finishing must not mark its still-working parent as done (or close it).
  if (p.agent_id && (event === 'done' || event === 'quit' || event === 'idle')) event = 'thinking';
  return { route: '/event/' + event, body: { ...body, text } };
}

function decision(d) {
  if (!d || !['allow', 'deny'].includes(d.choice)) return {};
  return {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: {
        behavior: d.choice,
        ...(d.choice === 'deny' ? { message: '在糖糖的面板上被拒绝了' } : {}),
      },
    },
  };
}

function run() {
  runJsonHook({
    fallbackOutput: {},
    onPayload: async (p, ctx) => {
      if (p && p.hook_event_name === 'PreToolUse') {
        const mem = checkMemoryFileWrite({
          toolName: p.tool_name || '',
          toolInput: p.tool_input || {},
          cwd: p.cwd || '',
        });
        if (!mem.allow) {
          return ctx.finish({
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: mem.reason,
            },
            decision: 'block',
            reason: mem.reason,
          });
        }
      }
      if (p && p.hook_event_name === 'PreToolUse' && !p.agent_id && typeof p.session_id === 'string' && p.session_id) {
        const guard = checkMasterToolUse({
          sessionId: p.session_id,
          toolName: p.tool_name || '',
          toolInput: p.tool_input || {},
          isSubagent: false,
        });
        if (!guard.allow) {
          return ctx.finish({
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: guard.reason,
            },
            decision: 'block',
            reason: guard.reason,
          });
        }
        // Mesh nodes: a pure timed sleep becomes an AmeMesh timer (if the hook budget runs out, deny with the manual way).
        const wake = detectWake({ toolName: p.tool_name || '', toolInput: p.tool_input || {} });
        if (wake) {
          const out = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason }, decision: 'block', reason });
          ctx.setGuardTimeout(3500, out(fallbackReason(wake)));
          return ctx.finish(out(await takeOverWake(wake, { sessionId: p.session_id, cwd: p.cwd || '' }).catch(() => fallbackReason(wake))));
        }
      }
      const mapped = mapHook(p, ctx.eventAt);
      if (!mapped) return ctx.finish({});
      const permission = mapped.route === '/permission';
      const budget = permission ? ctx.permissionTimeoutMs : ctx.notifyBudgetMs();
      if (!permission && budget <= 0) return ctx.finish({});
      const isUserPromptTurn = !permission && p.hook_event_name === 'UserPromptSubmit' && !p.agent_id && Boolean(p.prompt);
      const normSid = p.session_id.startsWith('codex:') ? p.session_id : `codex:${p.session_id}`;
      const turnBudget = isUserPromptTurn ? Math.max(budget, 2200) : budget;
      ctx.setGuardTimeout(turnBudget, {});
      const shouldBackfillMesh = !permission && !p.agent_id && ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'Stop'].includes(p.hook_event_name);
      const prefetchTimeout = Number(process.env.AME_MEMORY_PREFETCH_TIMEOUT_MS) || 1800;
      const [res, , prefetched] = await Promise.all([
        postLoopbackJson({
          route: mapped.route,
          body: mapped.body,
          timeoutMs: budget,
          parseJson: permission,
        }),
        shouldBackfillMesh
          ? reportMeshNodeSession({
            sessionId: normSid,
            cwd: p.cwd || '',
            timeoutMs: Math.min(1200, budget),
          })
          : Promise.resolve(false),
        isUserPromptTurn
          ? prefetchMemoriesForPrompt({
            prompt: p.prompt,
            sessionId: normSid,
            cwd: p.cwd || '',
            client: 'codex-hook',
            timeoutMs: Math.min(prefetchTimeout, Math.max(120, turnBudget - 120)),
          })
          : Promise.resolve(''),
      ]);
      if (permission) return ctx.finish(res.ok ? decision(res.data) : {});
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
        const projBrief = matchProjectBriefForPrompt({ prompt: p.prompt, sessionId: p.session_id, cwd: p.cwd || '' });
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
      ctx.finish({});
    },
  });
}

if (require.main === module) run();
module.exports = { mapHook, decision };

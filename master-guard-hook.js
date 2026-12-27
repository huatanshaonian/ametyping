#!/usr/bin/env node
'use strict';
// Synchronous Claude Code PreToolUse guard hook (<5ms, zero network):
// Enforces project-level `strictMaster` (主控禁动手) using ~/.ametyping/master-guard.json, and (mesh nodes only) turns a
// pure timed `sleep` / ScheduleWakeup into an AmeMesh timer (remote/agent/wake-guard.js; one loopback call, only then).
const { checkMasterToolUse } = require('./remote/agent/master-guard');
const { checkMemoryFileWrite } = require('./remote/agent/memory-guard');
const { detectWake, fallbackReason, takeOverWake } = require('./remote/agent/wake-guard');

const deny = (reason) => process.stdout.write(JSON.stringify({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
}));

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('end', async () => {
  try {
    const p = JSON.parse(raw || '{}');
    const mem = checkMemoryFileWrite({
      toolName: p.tool_name || '',
      toolInput: p.tool_input || {},
      cwd: p.cwd || '',
    });
    if (!mem.allow) return deny(mem.reason);
    const res = checkMasterToolUse({
      sessionId: p.session_id || '',
      toolName: p.tool_name || '',
      toolInput: p.tool_input || {},
      isSubagent: Boolean(p.agent_id),
    });
    if (!res.allow) return deny(res.reason);
    const wake = p.agent_id ? null : detectWake({ toolName: p.tool_name, toolInput: p.tool_input });
    if (wake) deny(await takeOverWake(wake, { sessionId: p.session_id || '', cwd: p.cwd || '' }).catch(() => fallbackReason(wake)));
  } catch {}
});

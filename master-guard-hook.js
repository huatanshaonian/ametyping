#!/usr/bin/env node
'use strict';
// Synchronous Claude Code PreToolUse guard hook (<5ms, zero network):
// Enforces project-level `strictMaster` (主控禁动手) using ~/.ametyping/master-guard.json.
const { checkMasterToolUse } = require('./remote/agent/master-guard');

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('end', () => {
  try {
    const p = JSON.parse(raw || '{}');
    const res = checkMasterToolUse({
      sessionId: p.session_id || '',
      toolName: p.tool_name || '',
      toolInput: p.tool_input || {},
      isSubagent: Boolean(p.agent_id),
    });
    if (!res.allow) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: res.reason,
        },
      }));
    }
  } catch {}
});

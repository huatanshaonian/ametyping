'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMesh } = require('../server/mesh');
const {
  writeMasterGuardRules,
  checkMasterToolUse,
  isAllowedMasterShellCommand,
} = require('../agent/master-guard');

test('master-guard allows .md writes, all git ops, read-only shell & read-only HPC; denies code/config edits, exec cmds & hpc_submit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-mguard-'));
  const guardFile = path.join(dir, 'master-guard.json');
  try {
    const sid = 'agy:e45d89ad-1111-2222-3333-444455556666';
    writeMasterGuardRules([
      { sessionId: sid, projectId: 'proj_sub1', projectName: 'sub-data', strictMaster: true },
    ], guardFile);

    // 1. File writes: .md allowed, non-.md blocked (matches bare UUID too)
    assert.equal(checkMasterToolUse({
      sessionId: 'e45d89ad-1111-2222-3333-444455556666',
      toolName: 'edit_file',
      toolInput: { Path: 'G:/neural_em/datacat/docs/PLAN.md' },
      guardFile,
    }).allow, true);

    const denyToml = checkMasterToolUse({
      sessionId: sid,
      toolName: 'edit_file',
      toolInput: { Path: 'G:/neural_em/datacat/data_catalog/plans/PILOT_MESH.toml' },
      guardFile,
    });
    assert.equal(denyToml.allow, false);
    assert.match(denyToml.reason, /PILOT_MESH\.toml/);
    assert.match(denyToml.reason, /mesh_spawn/);

    // Codex apply_patch: pure .md allowed, mixed .md + .py blocked
    assert.equal(checkMasterToolUse({
      sessionId: sid,
      toolName: 'apply_patch',
      toolInput: { command: '*** Begin Patch\n*** Update File: docs/README.md\n@@\n*** End Patch' },
      guardFile,
    }).allow, true);
    assert.equal(checkMasterToolUse({
      sessionId: sid,
      toolName: 'apply_patch',
      toolInput: { command: '*** Begin Patch\n*** Update File: docs/README.md\n*** Update File: src/run.py\n*** End Patch' },
      guardFile,
    }).allow, false);

    // 2. Shell commands: all git operations & read-only commands allowed
    for (const okCmd of [
      'git status -sb',
      'git diff HEAD~1',
      'git checkout -b feature/x && git add . && git commit -m "fix: a > b" && git push origin feature/x',
      'cd G:/neural_em/datacat; git merge --ff-only worker-branch',
      'Get-ChildItem tests | Select-Object Name',
      'rg -n "PILOT_MESH" data_catalog/ 2>&1',
    ]) {
      assert.equal(isAllowedMasterShellCommand(okCmd), true, `Expected allowed: ${okCmd}`);
    }

    // Execution, test runners, and file redirections blocked
    for (const badCmd of [
      'pytest tests/test_geogen.py',
      'conda run -n cem_occ python tests/run_geometry_sweep.py',
      'node remote/deploy/deploy.js',
      'git status && pytest',
      'echo hacked > PILOT_MESH.toml',
      'rm -rf build',
    ]) {
      assert.equal(isAllowedMasterShellCommand(badCmd), false, `Expected blocked: ${badCmd}`);
      const res = checkMasterToolUse({
        sessionId: sid,
        toolName: 'run_command',
        toolInput: { CommandLine: badCmd },
        guardFile,
      });
      assert.equal(res.allow, false, `Expected hook deny for: ${badCmd}`);
    }

    // 3. MCP tools: read-only HPC & ame-mesh allowed; hpc_submit/cancel/prioritize blocked
    assert.equal(checkMasterToolUse({
      sessionId: sid,
      toolName: 'call_mcp_tool',
      toolInput: { ServerName: 'windose-hpc', ToolName: 'hpc_jobs', Arguments: {} },
      guardFile,
    }).allow, true);
    assert.equal(checkMasterToolUse({
      sessionId: sid,
      toolName: 'mcp__ame-mesh__mesh_spawn',
      toolInput: {},
      guardFile,
    }).allow, true);
    assert.equal(checkMasterToolUse({
      sessionId: sid,
      toolName: 'call_mcp_tool',
      toolInput: { ServerName: 'windose-hpc', ToolName: 'hpc_submit', Arguments: {} },
      guardFile,
    }).allow, false);
    assert.equal(checkMasterToolUse({
      sessionId: sid,
      toolName: 'mcp__windose-hpc__hpc_cancel',
      toolInput: {},
      guardFile,
    }).allow, false);

    // 4. Non-master sessions & subagents are never blocked
    assert.equal(checkMasterToolUse({
      sessionId: 'claude:other-worker-uuid',
      toolName: 'edit_file',
      toolInput: { Path: 'src/solver.py' },
      guardFile,
    }).allow, true);
    assert.equal(checkMasterToolUse({
      sessionId: sid,
      toolName: 'edit_file',
      toolInput: { Path: 'src/solver.py' },
      isSubagent: true,
      guardFile,
    }).allow, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('subprojects default strictMaster=true, root defaults false, and changes push mesh-master-guard rules over WS', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-mguard-srv-'));
  try {
    const sent = [];
    const ws = { readyState: 1, send: (raw) => sent.push(JSON.parse(raw)) };
    const machines = new Map([['pc', { online: true, ws, sessions: new Map() }]]);
    const mesh = createMesh({ dataDir: dir, machines, dispatchControl: async () => ({ ok: true }) });

    const root = mesh.saveProject({ name: 'root-topic' }).project;
    assert.equal(root.strictMaster, false);
    const sub = mesh.saveProject({ name: 'sub-data', parentId: root.id }).project;
    assert.equal(sub.strictMaster, true);

    const subMaster = mesh.upsertNode(sub.id, { machine: 'pc', sessionId: 'agy:sub-master-1', role: 'master', alias: 'sub-m' }).node;
    const latestGuard = () => sent.filter((m) => m.t === 'mesh-master-guard').at(-1);
    assert.ok(latestGuard());
    assert.equal(latestGuard().rules.length, 1);
    assert.equal(latestGuard().rules[0].sessionId, subMaster.sessionId);

    // scopedViewFor exposes masterGuard rule to the Sub-Master
    const view = mesh.scopedViewFor({ projectId: sub.id, nodeId: subMaster.id, machine: 'pc', sessionId: subMaster.sessionId });
    assert.equal(view.masterGuard.strictMaster, true);
    assert.match(view.masterGuard.rule, /主控禁动手/);

    // Toggling strictMaster=false clears the guard rule immediately
    mesh.saveProject({ id: sub.id, name: sub.name, strictMaster: false });
    assert.equal(latestGuard().rules.length, 0);

    // Turning it back on re-enables, and completing the project removes it again
    mesh.saveProject({ id: sub.id, name: sub.name, strictMaster: true });
    assert.equal(latestGuard().rules.length, 1);
    mesh.setProjectStatus(sub.id, 'completed', { summary: 'done' });
    assert.equal(latestGuard().rules.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { spawn } = require('child_process');
const { PassThrough } = require('stream');

const { createMemorySync, START, END } = require('../agent/memory-sync');
const { readL1BriefIfMain } = require('../agent/hook-common');
const { createFleet } = require('../agent/fleet');
const { createMeshBridge } = require('../agent/mesh-bridge');
const { serve: serveMcpClient } = require('../mcp/client');
const {
  NAMES,
  allEntries,
  ensureCodexDocLimit,
  installInnocentWrappers,
} = require('../../install-mesh-mcp');
const researchMcp = require('../server/research/mcp');
const { createMesh } = require('../server/mesh');
const { createMeshSwarm } = require('../server/mesh/swarm');
const { createMarks } = require('../server/session-marks');
const { createFsCatalog } = require('../server/fs-catalog');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('memory-v2 sync & tier routing', () => {
  it('routes rule/brief/wiki tiers, appends global MCP routing axiom, marks suspect, and cleans stale briefs', async () => {
    const tmp = mkTmp('ame-mem-sync-');
    const home = path.join(tmp, 'home');
    const projDir = path.join(tmp, 'proj');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(projDir, { recursive: true });

    const sent = [];
    const sync = createMemorySync({
      home,
      name: 'test-box',
      send: (m) => sent.push(m),
      folder: async (p) => path.resolve(p),
      canWrite: () => true,
      enabled: true,
      autoApply: true,
      worktrees: async () => [],
      gitExclude: async () => {},
    });

    const bigRuleBody = 'R'.repeat(20000); // >16KB (old fold limit) and <36KB (new 64KB-tier fold limit)
    await sync.handle({
      t: 'memory-bundle',
      machine: 'test-box',
      projects: [{ id: 'proj1', dirs: [{ path: projDir, source: 'manual' }] }],
      targets: [
        {
          target: 'global',
          revision: sha256('g1'),
          items: [
            { id: 'r1', name: '全局规则', scope: 'global', tier: 'rule', suspect: 1, body: bigRuleBody },
            { id: 'b1', name: '全局简报', scope: 'global', tier: 'brief', body: '今日焦点：V2 同步' },
            { id: 'w1', name: '全局维基', scope: 'global', tier: 'wiki', suspect: 1, body: '详细背景资料' },
          ],
        },
        {
          target: 'proj1',
          revision: sha256('p1'),
          items: [
            { id: 'pr1', name: '项目规则', scope: 'project', body: '默认 tier 为 rule' },
            { id: 'pb1', name: '项目简报', scope: 'project', tier: 'brief', body: '项目近期进展' },
          ],
        },
      ],
    });

    const claudeGlobal = fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8');
    assert.ok(claudeGlobal.includes('全局规则 [⚠️ 疑似过时]'));
    assert.ok(claudeGlobal.includes(bigRuleBody), '20KB rule should inline without folding under 36KB limit');
    assert.ok(claudeGlobal.includes('MCP 路由速查表与实测压倒记忆公理'));
    assert.ok(claudeGlobal.includes('windose-memory'));
    assert.ok(claudeGlobal.includes('memory_propose'));
    assert.ok(claudeGlobal.includes('memory_flag'));
    assert.ok(!claudeGlobal.includes('今日焦点：V2 同步'), 'brief must not inline into static managed block');
    assert.ok(!claudeGlobal.includes('详细背景资料'), 'wiki must not inline into static managed block');

    const globalBrief = fs.readFileSync(path.join(home, '.ametyping', 'memory', 'briefs', 'global.md'), 'utf8');
    assert.ok(globalBrief.includes('今日焦点：V2 同步'));

    const wikiExport = fs.readFileSync(path.join(home, '.ametyping', 'memory', 'exports', 'global', 'w1.md'), 'utf8');
    assert.ok(wikiExport.includes('# 全局维基 [⚠️ 疑似过时]'));
    assert.ok(wikiExport.includes('详细背景资料'));

    const globalIndex = fs.readFileSync(path.join(home, '.ametyping', 'memory', 'exports', 'global', 'INDEX.md'), 'utf8');
    assert.ok(globalIndex.includes('全局维基 [⚠️ 疑似过时]'));

    const projClaude = fs.readFileSync(path.join(projDir, 'CLAUDE.md'), 'utf8');
    assert.ok(projClaude.includes('项目规则'));
    assert.ok(!projClaude.includes('项目近期进展'));
    assert.ok(fs.existsSync(path.join(home, '.ametyping', 'memory', 'briefs', 'proj1.md')));

    // Update proj1 removing brief and verify stale brief is cleaned, via applyTarget
    await sync.handle({
      t: 'memory-bundle',
      machine: 'test-box',
      projects: [{ id: 'proj1', dirs: [{ path: projDir, source: 'manual' }] }],
      targets: [
        {
          target: 'proj1',
          revision: sha256('p2'),
          items: [{ id: 'pr1', name: '项目规则', scope: 'project', tier: 'rule', body: '更新后的规则' }],
        },
      ],
    });
    assert.equal(fs.existsSync(path.join(home, '.ametyping', 'memory', 'briefs', 'proj1.md')), false);

    const res = await sync.applyTarget('proj1');
    assert.equal(res.length, 1);
    assert.equal(res[0].target, 'proj1');
    assert.equal(res[0].ok, true);
  });

  it('enforces 58KB/64KB AGENTS.md thresholds and 36KB/48KB fold thresholds', async () => {
    const tmp = mkTmp('ame-mem-64k-');
    const home = path.join(tmp, 'home');
    const projDir = path.join(tmp, 'proj');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(projDir, { recursive: true });

    // Pre-populate AGENTS.md with 30KB of unmanaged user text
    const agentsFile = path.join(projDir, 'AGENTS.md');
    fs.writeFileSync(agentsFile, 'U'.repeat(30000) + '\n', 'utf8');

    const sync = createMemorySync({
      home,
      name: 'test-box',
      send: () => {},
      folder: async (p) => path.resolve(p),
      canWrite: () => true,
      enabled: true,
      autoApply: true,
      worktrees: async () => [],
      gitExclude: async () => {},
    });

    // 30KB unmanaged + 30KB managed = 60KB (>58KB fallback to index pointer, <64KB allowed)
    const r = await sync.handle({
      t: 'memory-bundle',
      machine: 'test-box',
      projects: [{ id: 'p64', dirs: [{ path: projDir, source: 'manual' }] }],
      targets: [
        {
          target: 'p64',
          revision: sha256('64k'),
          items: [{ id: 'r64', name: '大规则', scope: 'project', tier: 'rule', body: 'M'.repeat(30000) }],
        },
      ],
    });
    assert.equal(r, true);
    const written = fs.readFileSync(agentsFile, 'utf8');
    assert.ok(written.includes(START) && written.includes(END));
    assert.ok(written.includes('开始任务时按需读取记忆索引'), 'should degrade to index link above 58KB');
  });
});

describe('readL1BriefIfMain', () => {
  it('disables startup L1 injection by default (on-demand via MCP) and supports explicit opt-in with AME_MEMORY_AUTO_BRIEF=1', () => {
    const tmp = mkTmp('ame-l1-');
    const briefsDir = path.join(tmp, '.ametyping', 'memory', 'briefs');
    fs.mkdirSync(briefsDir, { recursive: true });
    fs.writeFileSync(path.join(briefsDir, 'global.md'), 'GLOBAL_BRIEF', 'utf8');
    fs.writeFileSync(path.join(briefsDir, 'proj_x.md'), 'PROJ_BRIEF', 'utf8');

    // Default: no startup injection to avoid context pollution
    assert.equal(readL1BriefIfMain({ home: tmp, projectId: 'proj_x', env: {} }), '');
    assert.equal(readL1BriefIfMain({ home: tmp, projectId: 'proj_x', env: { AME_MEMORY_AUTO_BRIEF: '1', AME_MEMORY_MODE: 'minimal' } }), '');
    assert.equal(readL1BriefIfMain({ home: tmp, projectId: 'proj_x', env: { AME_MEMORY_AUTO_BRIEF: '1', AME_MESH_WORKER: '1' } }), '');

    const full = readL1BriefIfMain({ home: tmp, projectId: 'proj_x', env: { AME_MEMORY_AUTO_BRIEF: '1' } });
    assert.ok(full.includes('GLOBAL_BRIEF'));
    assert.ok(full.includes('PROJ_BRIEF'));
  });
});

describe('install-mesh-mcp & fleet integration', () => {
  it('registers windose-memory, updates codex doc limit idempotently before first section, and installs innocent wrappers', () => {
    assert.ok(NAMES.includes('windose-memory'));
    assert.ok(allEntries().some((e) => e.name === 'windose-memory' && e.args[1] === 'memory'));

    const tmp = mkTmp('ame-mcp-');
    // Missing config.toml -> skipped
    assert.equal(ensureCodexDocLimit(tmp, 131072).status, 'skipped');

    const codexDir = path.join(tmp, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const cfgFile = path.join(codexDir, 'config.toml');
    const orig = 'model = "gpt-5"\n\n[mcp_servers.foo]\ncommand = "node"\n\n[auth]\nmode = "chatgpt"\n';
    fs.writeFileSync(cfgFile, orig, 'utf8');

    const first = ensureCodexDocLimit(tmp, 131072);
    assert.equal(first.status, 'updated');
    const after = fs.readFileSync(cfgFile, 'utf8');
    assert.ok(after.indexOf('project_doc_max_bytes = 131072') >= 0);
    assert.ok(after.indexOf('project_doc_max_bytes = 131072') < after.indexOf('[mcp_servers.foo]'));
    assert.ok(after.includes('[auth]\nmode = "chatgpt"'));

    const second = ensureCodexDocLimit(tmp, 131072);
    assert.equal(second.status, 'unchanged');

    const wWin = installInnocentWrappers(tmp, { platform: 'win32' });
    assert.ok(fs.existsSync(path.join(wWin.dir, 'agy-i.cmd')));
    assert.ok(fs.existsSync(path.join(wWin.dir, 'agy-i.ps1')));
    assert.ok(fs.existsSync(path.join(wWin.dir, 'claude-i.cmd')));
    assert.ok(fs.existsSync(path.join(wWin.dir, 'codex-i.cmd')));
    assert.ok(fs.existsSync(path.join(wWin.dir, 'opencode-i.cmd')));
    assert.ok(fs.existsSync(path.join(wWin.dir, 'agy-innocent.cmd')));
    assert.ok(fs.readFileSync(path.join(wWin.dir, 'agy-i.cmd'), 'utf8').includes('AME_MEMORY_MODE=minimal'));

    const tmpPosix = mkTmp('ame-posix-');
    const wPosix = installInnocentWrappers(tmpPosix, { platform: 'linux' });
    assert.ok(fs.existsSync(path.join(wPosix.dir, 'agy-i')));
    assert.ok(fs.readFileSync(path.join(wPosix.dir, 'agy-i'), 'utf8').includes('exec env AME_MEMORY_MODE=minimal agy'));

    const fleet = createFleet({
      home: tmp,
      root: path.resolve(__dirname, '../..'),
      version: () => ({}),
    });
    const statuses = fleet.hookStatus();
    assert.ok(statuses.some((s) => s.id === 'codexDocLimit' && s.installed === true));
    assert.ok(statuses.some((s) => s.id === 'innocentWrappers' && s.installed === true));
  });
});

describe('swarm memoryMode, worktree refresh, archive callback & MCP instructions', () => {
  it('passes memoryMode env on spawn, sends memory-apply on worktree, and invokes onProjectArchived safely', async () => {
    const tmp = mkTmp('ame-swarm-');
    const sentToAgent = [];
    let archivedCalled = 0;
    const machines = new Map();
    machines.set('win-box', {
      name: 'win-box',
      online: true,
      control: true,
      files: true,
      sessions: new Map([['agy:m1', { id: 'agy:m1', label: 'Master', state: 'idle', lines: [], perms: [] }]]),
    });

    const mesh = createMesh({
      dataDir: tmp,
      machines,
      store: { sessions: () => ({}), info: () => null },
      marks: createMarks({ dataDir: tmp }),
      fsCatalog: createFsCatalog({ dataDir: tmp, machines }),
      dispatchControl: async (machine, msg) => {
        sentToAgent.push({ machine, msg });
        if (msg.t === 'launch') {
          return {
            ok: true,
            worktreePath: path.join(tmp, 'wt-1'),
            worktreeBranch: 'feat/wt-1',
            worktreeParentRepo: tmp,
          };
        }
        return { ok: true };
      },
      onProjectArchived: () => {
        archivedCalled++;
        throw new Error('simulated callback error');
      },
    });

    const projId = mesh.saveProject({ name: 'MemoryV2 测试', workspaces: [{ machine: 'win-box', path: tmp, mode: 'rw' }] }).project.id;
    const master = mesh.upsertNode(projId, { machine: 'win-box', sessionId: 'agy:m1', alias: 'Master', role: 'master', tool: 'agy' }).node;

    const res = await mesh.spawnWorker({
      projectId: projId,
      fromNodeId: master.id,
      machine: 'win-box',
      cwd: tmp,
      tool: 'codex',
      goal: 'test memoryMode',
      prompt: 'run',
      workspaceMode: 'worktree',
      memoryMode: 'project',
    });
    assert.equal(res.ok, true, res.msg);
    const launchCall = sentToAgent.find((x) => x.msg.t === 'launch');
    assert.deepEqual(launchCall.msg.env, { AME_MEMORY_MODE: 'project', AME_MESH_WORKER: '1' });

    const memApplyCall = sentToAgent.find((x) => x.msg.t === 'memory-apply');
    assert.ok(memApplyCall);
    assert.equal(memApplyCall.msg.target, projId);

    // Post a board entry and verify createMesh forwards (proj, boardEntries) to onProjectArchived
    let archivedProj = null;
    let archivedEntries = null;
    const meshWithArchive = createMesh({
      dataDir: mkTmp('ame-mesh-arch-'),
      machines,
      store: { sessions: () => ({}), info: () => null },
      marks: createMarks({ dataDir: tmp }),
      fsCatalog: createFsCatalog({ dataDir: tmp, machines }),
      dispatchControl: async () => ({ ok: true }),
      onProjectArchived: (p, entries) => {
        archivedProj = p;
        archivedEntries = entries;
        throw new Error('simulated callback error');
      },
    });
    const ap = meshWithArchive.saveProject({ name: 'ArchivePassThrough', workspaces: [{ machine: 'win-box', path: tmp, mode: 'rw' }] }).project;
    const am = meshWithArchive.upsertNode(ap.id, { machine: 'win-box', sessionId: 'agy:m1', alias: 'Master', role: 'master' }).node;
    const aw = meshWithArchive.upsertNode(ap.id, { machine: 'win-box', sessionId: 'codex:w1', alias: 'W1', role: 'worker', fromNodeId: am.id }).node;
    await meshWithArchive.postBoard({ projectId: ap.id, fromNodeId: aw.id, text: 'archive evidence post', skipWake: true });

    const arch = await meshWithArchive.reviewNode({
      projectId: ap.id,
      nodeId: aw.id,
      action: 'archive',
    });
    assert.equal(arch.ok, true);
    assert.equal(archivedProj.id, ap.id);
    assert.ok(Array.isArray(archivedEntries));
    assert.ok(archivedEntries.some((e) => e.text === 'archive evidence post'));
  });

  it('supports service=memory in remote/mcp/client.js and remote/agent/mesh-bridge.js', async () => {
    const tmp = mkTmp('ame-mcp-mem-');
    const input = new PassThrough();
    const output = new PassThrough();
    const calls = [];
    let outBuf = '';
    output.setEncoding('utf8');
    output.on('data', (c) => { outBuf += c; });

    const rl = serveMcpClient('memory', {
      input,
      output,
      home: tmp,
      call: async (body) => {
        calls.push(body);
        if (body.op === 'info') {
          return { ok: true, instructions: 'memory instructions', tools: [{ name: 'memory_search', inputSchema: { type: 'object', properties: {} } }] };
        }
        return { ok: true, result: { hits: [] } };
      },
    });
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'codex' } } }) + '\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
    input.end();

    await new Promise((resolve) => rl.on('close', resolve));
    const replies = outBuf.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(replies.length, 2);
    assert.equal(replies[0].result.serverInfo.name, 'windose-memory');
    assert.equal(replies[1].result.tools[0].name, 'memory_search');
    assert.equal(calls[0].service, 'memory');

    // Verify mesh-bridge accepts service: 'memory' over HTTP /mcp/call
    const tokFile = path.join(tmp, 'mesh-token-test');
    const testPort = 43941 + (process.pid % 1000);
    let bridge;
    bridge = createMeshBridge({
      name: 'win-box',
      controlEnabled: () => true,
      mcpEnabled: () => true,
      meshPort: testPort,
      meshTokenFile: tokFile,
      stateList: () => [],
      sendJSON: (m) => {
        if (m.t === 'mcp-req') {
          setImmediate(() => bridge.mcpFromServer({ t: 'mcp-res', rid: m.rid, ok: true, instructions: 'ok', tools: [{ name: 'memory_search' }] }));
        }
      },
      isOnline: () => true,
    });
    bridge.startMeshBridge();
    for (let i = 0; i < 40 && !fs.existsSync(tokFile); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const { port, token } = JSON.parse(fs.readFileSync(tokFile, 'utf8'));
    const resBody = await new Promise((resolve, reject) => {
      const body = Buffer.from(JSON.stringify({ service: 'memory', op: 'info', client: 'codex' }));
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/mcp/call',
        headers: { 'X-Ame-Mesh': token, 'Content-Type': 'application/json', 'Content-Length': body.length },
      }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(raw) }));
      });
      req.on('error', reject);
      req.end(body);
    });
    assert.equal(resBody.status, 200);
    assert.equal(resBody.json.ok, true);
    assert.equal(resBody.json.tools[0].name, 'memory_search');
  });

  it('includes updated instructions in research MCP and initialize instructions + memoryMode in ame-mesh MCP', async () => {
    assert.ok(researchMcp.INSTRUCTIONS.includes('当前代码与实测数据永远高于历史存档'));

    const child = spawn(process.execPath, [path.resolve(__dirname, '../../tools/ame-mesh.js'), 'mcp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('timeout')), 5000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        const lines = buf.split('\n').filter(Boolean);
        if (lines.length >= 2) {
          clearTimeout(timer);
          resolve(lines.map((l) => JSON.parse(l)));
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    }).finally(() => { try { child.kill(); } catch {} });

    const initRes = out.find((x) => x.id === 1);
    assert.ok(initRes.result.instructions && initRes.result.instructions.includes('ame-team'));
    const listRes = out.find((x) => x.id === 2);
    const spawnTool = listRes.result.tools.find((t) => t.name === 'mesh_spawn');
    assert.deepEqual(spawnTool.inputSchema.properties.memoryMode.enum, ['minimal', 'project', 'full']);
    assert.equal(spawnTool.inputSchema.properties.memoryMode.default, 'minimal');
  });
});

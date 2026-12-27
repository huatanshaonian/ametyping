'use strict';
// Tests for local pet <-> agent caller identity resolution (ancestor PID chain + tool-call fingerprint cache)
// and removeNode marks cleanup + cowork unbound caller warning.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const {
  parseMeshToolOp,
  extractToolHint,
  parseLinuxParentPid,
  collectAncestorPids,
  resolveSessionByPids,
  createToolCallTracker,
} = require('../agent/caller-identity');
const { createMeshBridge } = require('../agent/mesh-bridge');
const { createMesh } = require('../server/mesh');
const { createMarks } = require('../server/session-marks');

describe('caller-identity pure helpers', () => {
  it('parses MCP tool names across Claude, OpenCode, and bare formats', () => {
    assert.equal(parseMeshToolOp('mcp__ame-mesh__mesh_spawn'), 'spawn');
    assert.equal(parseMeshToolOp('ame-mesh_mesh_board_post'), 'board_post');
    assert.equal(parseMeshToolOp('mesh_status'), 'status');
    assert.equal(parseMeshToolOp('Bash'), '');
    assert.equal(parseMeshToolOp('mesh_unknown_op'), '');
  });

  it('parses Linux /proc/<pid>/stat ppid even when comm contains spaces and parentheses', () => {
    assert.equal(parseLinuxParentPid('4200 (claude (v2) bin) S 3100 3100 3100 0 -1'), 3100);
    assert.equal(parseLinuxParentPid('1 (systemd) S 0 0 0'), 0);
    assert.equal(parseLinuxParentPid(''), 0);
  });

  it('collects multi-hop Linux and Windows ancestor PIDs with cycle protection', () => {
    const table = {
      500: '500 (node) S 400 0',
      400: '400 (sh) S 300 0',
      300: '300 (claude) S 200 0',
      200: '200 (tmux) S 300 0', // synthetic cycle
    };
    const linuxPids = collectAncestorPids({
      pid: 600,
      ppid: 500,
      platform: 'linux',
      readProcStat: (p) => table[p] || '',
    });
    assert.deepEqual(linuxPids, [600, 500, 400, 300, 200]);

    const winPids = collectAncestorPids({
      pid: 900,
      ppid: 800,
      platform: 'win32',
      queryWinParents: () => [700, 600, 500],
    });
    assert.deepEqual(winPids, [900, 800, 700, 600, 500]);
  });

  it('resolves closest live non-opencode session by PID, skips ended, refuses ties, and falls back to agy-sessions', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-cid-'));
    try {
      const agyDir = path.join(tmpHome, '.ametyping', 'agy-sessions');
      fs.mkdirSync(agyDir, { recursive: true });
      const agyUuid = '11111111-2222-3333-4444-555555555555';
      fs.writeFileSync(path.join(agyDir, `${agyUuid}.json`), JSON.stringify({
        id: agyUuid,
        pid: 7777,
        transcript: '/home/u/.gemini/antigravity/brain/11111111-2222-3333-4444-555555555555/transcript.jsonl',
      }));

      const petSessions = [
        { id: 'claude-live-1', provider: 'claude', state: 'thinking', pid: 300 },
        { id: 'claude-ended', provider: 'claude', state: 'ended', pid: 400 },
        { id: 'opencode:ses_shared', provider: 'opencode', state: 'thinking', pid: 400 },
        { id: 'tie-a', provider: 'claude', state: 'idle', pid: 999 },
        { id: 'tie-b', provider: 'claude', state: 'idle', pid: 999 },
      ];

      // Closest ancestor (400 is ended + opencode -> skipped; 300 matches claude-live-1)
      assert.equal(resolveSessionByPids([600, 500, 400, 300], petSessions, { home: tmpHome }), 'claude-live-1');
      // Tie on same PID -> refuses to guess
      assert.equal(resolveSessionByPids([999], petSessions, { home: tmpHome }), '');
      // Multi-hop agy fallback when petMap doesn't have the PID
      assert.equal(resolveSessionByPids([9001, 9002, 7777], petSessions, { home: tmpHome }), `agy:${agyUuid}`);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('tracks tool-call fingerprints for OpenCode multi-session disambiguation and rejects ties', () => {
    let clock = 10000;
    const tracker = createToolCallTracker({ ttlMs: 10000, now: () => clock });
    const hintA = extractToolHint('spawn', { machine: 'dell97', cwd: '/repo/a', alias: 'peer-a', mode: 'cowork' });
    const hintB = extractToolHint('spawn', { machine: 'dell97', cwd: '/repo/b', alias: 'peer-b', mode: 'cowork' });

    tracker.record({ sessionId: 'opencode:ses_A', op: 'spawn', cwd: '/repo/a', hint: hintA, ts: clock });
    tracker.record({ sessionId: 'opencode:ses_B', op: 'spawn', cwd: '/repo/b', hint: hintB, ts: clock });

    assert.equal(tracker.match({ op: 'spawn', cwd: '/repo/b', hint: hintB }), 'opencode:ses_B');
    assert.equal(tracker.match({ op: 'spawn', cwd: '/repo/a', hint: hintA }), 'opencode:ses_A');
    // Already consumed -> no stale reuse
    assert.equal(tracker.match({ op: 'spawn', cwd: '/repo/a', hint: hintA }), '');

    // Identical concurrent calls from two different OpenCode sessions -> refuse to guess
    tracker.record({ sessionId: 'opencode:ses_1', op: 'status', cwd: '/same', hint: 'proj_x', ts: clock });
    tracker.record({ sessionId: 'opencode:ses_2', op: 'status', cwd: '/same', hint: 'proj_x', ts: clock });
    assert.equal(tracker.match({ op: 'status', cwd: '/same', hint: 'proj_x' }), '');

    // Expired entries are ignored
    tracker.record({ sessionId: 'opencode:ses_old', op: 'send', cwd: '/x', hint: 'n1|hi', ts: clock });
    clock += 15000;
    assert.equal(tracker.match({ op: 'send', cwd: '/x', hint: 'n1|hi' }), '');
  });
});

describe('mesh-bridge pet <-> agent caller identity integration', () => {
  function postJson(port, token, reqPath, body) {
    return new Promise((resolve, reject) => {
      const data = JSON.stringify(body);
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: reqPath,
        method: 'POST',
        headers: {
          'X-Ame-Mesh': token,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
        },
      }, (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
      });
      req.on('error', reject);
      req.end(data);
    });
  }

  it('auto-fills sessionId via petMap PID (with on-demand refreshPet) and via /mesh/tool-hint, stripping callerPids', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-mb-'));
    const tokenFile = path.join(dir, 'mesh-token.json');
    const petMap = new Map();
    const sent = [];
    let refreshed = 0;

    const bridge = createMeshBridge({
      name: 'pc-test',
      controlEnabled: false,
      mcpEnabled: false,
      meshPort: 0,
      meshTokenFile: tokenFile,
      stateList: () => [],
      petMap,
      refreshPet: async () => {
        refreshed++;
        petMap.set('aaaaaaaa-1111-2222-3333-444444444444', {
          id: 'aaaaaaaa-1111-2222-3333-444444444444',
          provider: 'claude',
          state: 'thinking',
          pid: 43210,
        });
      },
      sendJSON: (msg) => {
        sent.push(msg);
        setImmediate(() => bridge.onMeshRes({ t: 'mesh-res', rid: msg.rid, ok: true }));
      },
      isOnline: () => true,
    });

    try {
      bridge.startMeshBridge();
      // Wait for token file written on listen
      for (let i = 0; i < 40 && !fs.existsSync(tokenFile); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const { port, token } = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));

      // 1) Claude MCP call with empty sessionId + callerPids -> triggers refreshPet and auto-fills sessionId
      const r1 = await postJson(port, token, '/mesh/rpc', {
        op: 'spawn',
        mode: 'cowork',
        machine: 'dell97',
        cwd: '/repo',
        callerCwd: 'D:\\repo',
        sessionId: '',
        callerPids: [99999, 43210],
      });
      assert.equal(r1.body.ok, true);
      assert.equal(refreshed, 1);
      const rpcs1 = sent.filter((m) => m.t === 'mesh-req');
      assert.equal(rpcs1.length, 1);
      assert.equal(rpcs1[0].sessionId, 'aaaaaaaa-1111-2222-3333-444444444444');
      assert.equal(rpcs1[0].fromSessionId, 'aaaaaaaa-1111-2222-3333-444444444444');
      assert.equal(rpcs1[0].callerPids, undefined, 'internal callerPids must be stripped before forwarding to NAS');

      // 2) OpenCode session posts /mesh/tool-hint then invokes /mesh/rpc without sessionId/PID match
      const hint = extractToolHint('spawn', { machine: 'dell97', cwd: '/repo2', alias: 'oc-buddy', mode: 'cowork' });
      const hr = await postJson(port, token, '/mesh/tool-hint', {
        sessionId: 'opencode:ses_oc999',
        op: 'spawn',
        cwd: 'D:\\oc-proj',
        hint,
      });
      assert.equal(hr.body.ok, true);

      const r2 = await postJson(port, token, '/mesh/rpc', {
        op: 'spawn',
        mode: 'cowork',
        machine: 'dell97',
        cwd: '/repo2',
        alias: 'oc-buddy',
        callerCwd: 'D:\\oc-proj',
        sessionId: '',
      });
      assert.equal(r2.body.ok, true);
      const rpcs2 = sent.filter((m) => m.t === 'mesh-req');
      assert.equal(rpcs2.length, 2);
      assert.equal(rpcs2[1].sessionId, 'opencode:ses_oc999');
      assert.equal(rpcs2[1].fromSessionId, 'opencode:ses_oc999');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('removeNode marks cleanup and cowork unbound caller warning', () => {
  it('clears project group mark on removeNode and warns when cowork spawn has fromMachine without fromSessionId', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-rm-'));
    try {
      const marks = createMarks({ dataDir: dir });
      const machines = new Map([['pc-a', {
        name: 'pc-a', online: true, control: true, sessions: new Map(),
        sockets: new Set([{
          readyState: 1,
          remoteControlAllowed: true,
          send(raw) {
            const p = JSON.parse(raw);
            if (p.t === 'launch') setImmediate(() => mesh.fromAgentResult('pc-a', { rid: p.rid, ok: true }));
          },
        }]),
      }]]);
      const mesh = createMesh({ dataDir: dir, machines, marks });
      mesh.modelRouter.savePools({ 'fast-coder': [{ harness: 'claude', model: 'sonnet', magpieProvider: 'claude' }] });

      // 1) Cowork spawn from an agent machine without fromSessionId emits an explicit warning
      const spWarn = await mesh.spawnWorker({
        mode: 'cowork',
        fromMachine: 'pc-a',
        machine: 'pc-a',
        cwd: 'D:\\repo',
        pool: 'fast-coder',
        alias: 'no-caller',
        goal: 'test',
        prompt: 'test',
      });
      assert.equal(spWarn.ok, true);
      assert.match(String(spWarn.warning || ''), /未识别到发起会话 ID/);

      // 2) Binding a peer sets marks group; removing the node clears that project group mark
      const added = mesh.upsertNode(spWarn.project.id, {
        machine: 'pc-a',
        sessionId: 'agy:temp-node-1',
        role: 'peer',
        alias: 'temp-peer',
      });
      assert.equal(added.ok, true);
      const key = 'pc-a|agy:temp-node-1';
      assert.equal(marks.get().sessions[key]?.group, spWarn.project.groupId);

      mesh.removeNode(spWarn.project.id, added.node.id);
      assert.equal(marks.get().sessions[key]?.group, undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses real binary installed flag over config-dir present, blocks spawn on harness-less machines, and preserves per-candidate failure reasons', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-inst-'));
    try {
      const machines = new Map([
        ['ubuntu_hpc', {
          name: 'ubuntu_hpc', online: true, control: true, sessions: new Map(),
          mcpStatus: {
            clients: [
              { id: 'claude', present: true, installed: false, servers: ['ame-mesh'] },
              { id: 'codex', present: true, installed: false, servers: ['ame-mesh'] },
              { id: 'agy', present: true, installed: false, servers: ['ame-mesh'] },
              { id: 'opencode', present: true, installed: false, servers: ['ame-mesh'] },
            ],
          },
          sockets: new Set(),
        }],
        ['pc-partial', {
          name: 'pc-partial', online: true, control: true, sessions: new Map(),
          mcpStatus: {
            clients: [
              { id: 'claude', present: true, installed: true, servers: ['ame-mesh'] },
              { id: 'codex', present: true, installed: true, servers: ['ame-mesh'] },
            ],
          },
          sockets: new Set([{
            readyState: 1,
            remoteControlAllowed: true,
            send(raw) {
              const p = JSON.parse(raw);
              if (p.t === 'launch') setImmediate(() => mesh.fromAgentResult('pc-partial', { rid: p.rid, ok: false, msg: `找不到 ${p.tool}` }));
            },
          }]),
        }],
      ]);
      const mesh = createMesh({ dataDir: dir, machines });
      mesh.modelRouter.savePools({
        flagship: [
          { harness: 'claude', model: 'opus', magpieProvider: 'claude' },
          { harness: 'codex', model: 'gpt-6.3-astra' },
        ],
      });

      // 1) machinesSummary reports empty harnesses for ubuntu_hpc even though config dirs exist (present:true)
      const hpcInfo = mesh.machinesSummary().find((m) => m.machine === 'ubuntu_hpc');
      assert.deepEqual(hpcInfo.harnesses, []);
      assert.deepEqual(hpcInfo.meshReadyHarnesses, []);

      // 2) spawnWorker immediately refuses ubuntu_hpc with a clear message instead of looping the pool
      const spHpc = await mesh.spawnWorker({
        mode: 'cowork',
        machine: 'ubuntu_hpc',
        cwd: '/home/ubuntu_hpc',
        pool: 'flagship',
        alias: 'hpc-peer',
        goal: 'test',
        prompt: 'test',
      });
      assert.equal(spHpc.ok, false);
      assert.match(spHpc.msg, /未安装任何可用的编码 Agent/);

      // 3) When every candidate fails with missing binary (including Linux `找不到 claude`), error lists real per-candidate reasons
      const spFail = await mesh.spawnWorker({
        mode: 'cowork',
        machine: 'pc-partial',
        cwd: '/tmp/work',
        pool: 'flagship',
        alias: 'fail-peer',
        goal: 'test',
        prompt: 'test',
      });
      assert.equal(spFail.ok, false);
      assert.equal(spFail.exhausted, true);
      assert.match(spFail.msg, /找不到 claude/);
      assert.match(spFail.msg, /找不到 codex/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

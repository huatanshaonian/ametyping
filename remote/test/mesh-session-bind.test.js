'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {
  normalizeSessionId,
  sessionIdsMatch,
  inferToolFromSessionId,
} = require('../server/mesh/helpers');
const { createMesh } = require('../server/mesh');
const { reportMeshNodeSession } = require('../agent/hook-common');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ame-mesh-bind-'));
}

describe('sessionId fuzzy normalization and matching', () => {
  const uuid = '11111111-2222-3333-4444-555555555555';
  const uuidUpper = '11111111-2222-3333-4444-555555555555'.toUpperCase();

  it('normalizes Claude / AGY / Codex / OpenCode / Kiro prefix aliases and casing', () => {
    assert.equal(normalizeSessionId(`claude:${uuidUpper}`), uuid);
    assert.equal(normalizeSessionId(`CC:${uuid}`), uuid);
    assert.equal(normalizeSessionId(`claude-code:${uuid}`), uuid);
    assert.equal(normalizeSessionId(uuidUpper), uuid);
    assert.equal(normalizeSessionId(`AGY:${uuidUpper}`), `agy:${uuid}`);
    assert.equal(normalizeSessionId(`antigravity:${uuid}`), `agy:${uuid}`);
    assert.equal(normalizeSessionId(`CODEX:${uuidUpper}`), `codex:${uuid}`);
    assert.equal(normalizeSessionId(`openai:${uuid}`), `codex:${uuid}`);
    assert.equal(normalizeSessionId('ses_Abc123456'), 'opencode:ses_Abc123456');
    assert.equal(normalizeSessionId('oc:ses_Abc123456'), 'opencode:ses_Abc123456');
    assert.equal(normalizeSessionId(`kiro-cli:${uuid}`), `kiro:${uuid}`);
    assert.equal(normalizeSessionId('node_bc5798d84f'), '');
    assert.equal(normalizeSessionId('proj_91c5faab73'), '');
    assert.equal(normalizeSessionId('bad session id'), '');
  });

  it('resolves exact bare UUID against live machine sessions without guessing other sessions', () => {
    const agyUuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const otherUuid = '99999999-8888-7777-6666-555555555555';
    const machines = new Map([
      ['pc1', {
        sessions: new Map([
          [`agy:${agyUuid}`, { id: `agy:${agyUuid}`, state: 'idle' }],
          [otherUuid, { id: otherUuid, state: 'working' }],
        ]),
      }],
    ]);

    // Bare UUID uniquely matches agy:<uuid> on pc1
    assert.equal(normalizeSessionId(agyUuid, { machine: 'pc1', machines }), `agy:${agyUuid}`);
    // Wrong prefix with exact UUID gets corrected to the live canonical id
    assert.equal(normalizeSessionId(`claude:${agyUuid}`, { machine: 'pc1', machines }), `agy:${agyUuid}`);
    // Unrelated UUID is NOT guessed to otherUuid; keeps its normalized form
    assert.equal(normalizeSessionId(uuid, { machine: 'pc1', machines }), uuid);
    // Matching helper treats bare UUID and prefixed UUID as equal
    assert.equal(sessionIdsMatch(`claude:${uuid}`, uuid), true);
    assert.equal(sessionIdsMatch(agyUuid, `agy:${agyUuid}`), true);
    assert.equal(sessionIdsMatch(`agy:${agyUuid}`, `codex:${agyUuid}`), false);
  });
});

describe('Master late-binding without guessing', () => {
  it('reproduces CEM_PO scenario: warns when unbound, late-binds via mesh_status with claude: prefix even after lock, and delivers @master', async () => {
    const dir = makeTempDir();
    const claudeUuid = 'aaaaaaaa-1111-2222-3333-444444444444';
    const sent = [];
    const machines = new Map([
      ['huatanshaonian', {
        name: 'huatanshaonian',
        sessions: new Map([
          [claudeUuid, { id: claudeUuid, state: 'idle', cwd: 'G:/CEM/cem_base' }],
        ]),
      }],
    ]);

    const mesh = createMesh({
      dataDir: dir,
      machines,
      dispatchControl: async (machine, payload) => {
        sent.push({ machine, payload });
        return { ok: true, msg: 'delivered' };
      },
    });

    try {
      // 1) Master calls mesh_workspace WITHOUT sessionId -> locked, no guessing, returns warning
      const wsRes = mesh.configureWorkspaces({
        projectName: 'CEM_PO_Test',
        fromMachine: 'huatanshaonian',
        callerCwd: 'G:/CEM/cem_base',
        workspaces: [{ machine: 'huatanshaonian', path: 'G:/CEM/cem_base', mode: 'rw' }],
        lock: true,
      });
      assert.equal(wsRes.ok, true);
      assert.equal(wsRes.workspacesLocked, true);
      assert.ok(wsRes.warning && wsRes.warning.includes('尚未绑定 Master'));
      assert.equal(wsRes.project.nodes.length, 0); // must NOT guess the live session

      const projId = wsRes.project.id;

      // 2) Add a worker node
      const wRes = mesh.upsertNode(projId, {
        machine: 'huatanshaonian',
        sessionId: '',
        alias: 'worker-base',
        role: 'worker',
        tool: 'codex',
        cwd: 'G:/CEM/cem_base',
      });
      assert.equal(wRes.ok, true);
      const workerId = wRes.node.id;

      // 3a) Plain mesh_status (scopedViewFor) is strictly read-only and must NEVER auto-bind Master
      const roRes = mesh.scopedViewFor({
        projectId: projId,
        machine: 'huatanshaonian',
        sessionId: `claude:${claudeUuid.toUpperCase()}`,
        callerCwd: 'G:/CEM/cem_base',
      });
      assert.equal(roRes.ok, true);
      assert.equal(roRes.masterBound, undefined);
      assert.equal(roRes.self, null);

      // 3b) Master late-binds via mesh_status only when bindMaster: true is passed explicitly
      const stRes = mesh.scopedViewFor({
        projectId: projId,
        machine: 'huatanshaonian',
        sessionId: `claude:${claudeUuid.toUpperCase()}`,
        callerCwd: 'G:/CEM/cem_base',
        bindMaster: true,
      });
      assert.equal(stRes.ok, true);
      assert.equal(stRes.masterBound, true);
      assert.equal(stRes.warning, undefined);
      assert.ok(stRes.self);
      assert.equal(stRes.self.role, 'master');
      assert.equal(stRes.self.sessionId, claudeUuid);
      assert.equal(inferToolFromSessionId(stRes.self.sessionId), 'claude');

      // 4) Another session calling scopedViewFor must NOT hijack the already-bound Master
      const otherUuid = 'bbbbbbbb-1111-2222-3333-444444444444';
      const stOther = mesh.scopedViewFor({
        projectId: projId,
        machine: 'huatanshaonian',
        sessionId: otherUuid,
      });
      assert.equal(stOther.masterBound, undefined);
      assert.equal(stOther.self, null);

      // 5) Worker posts @master -> targets resolves to Master and delivers directly to claudeUuid
      const postRes = await mesh.postBoard({
        projectId: projId,
        fromNodeId: workerId,
        fromMachine: 'huatanshaonian',
        text: '@master [blocked] 需要裁定',
      });
      assert.equal(postRes.ok, true);
      assert.deepEqual(postRes.entry.targets, [stRes.self.id]);
      assert.equal(postRes.deliveries.length, 1);
      assert.equal(postRes.deliveries[0].delivered, true);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].payload.t, 'send');
      assert.equal(sent[0].payload.id, claudeUuid);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('allows pure Master late-binding via configureWorkspaces without workspaces even when locked, while still blocking workspace edits', () => {
    const dir = makeTempDir();
    const claudeUuid = 'cccccccc-1111-2222-3333-444444444444';
    const mesh = createMesh({ dataDir: dir, machines: new Map() });
    try {
      const ws1 = mesh.configureWorkspaces({
        projectName: 'LockBind',
        fromMachine: 'huatanshaonian',
        workspaces: [{ machine: 'huatanshaonian', path: 'D:/repo', mode: 'rw' }],
        lock: true,
      });
      assert.equal(ws1.ok, true);
      const projId = ws1.project.id;

      // Pure bind without workspaces succeeds despite lock
      const bindOnly = mesh.configureWorkspaces({
        projectId: projId,
        fromMachine: 'huatanshaonian',
        fromSessionId: `claude:${claudeUuid}`,
      });
      assert.equal(bindOnly.ok, true);
      assert.equal(bindOnly.masterBound, true);
      assert.equal(bindOnly.self.sessionId, claudeUuid);

      // Trying to alter workspaces without userApproved is still blocked
      const blocked = mesh.configureWorkspaces({
        projectId: projId,
        fromMachine: 'huatanshaonian',
        fromSessionId: claudeUuid,
        workspaces: [{ machine: 'huatanshaonian', path: 'D:/other', mode: 'rw' }],
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.locked, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Worker hook backfill, unbound @master desktop notify, and emitEvent attribution', () => {
  it('reportMeshNodeSession posts bind_session RPC when AME_PROJECT_ID + AME_NODE_ID are set, and no-ops otherwise', async () => {
    const home = makeTempDir();
    const received = [];
    const srv = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        received.push({ url: req.url, token: req.headers['x-ame-mesh'], body: JSON.parse(body || '{}') });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    try {
      fs.mkdirSync(path.join(home, '.ametyping'), { recursive: true });
      fs.writeFileSync(path.join(home, '.ametyping', `mesh-token-${port}`), JSON.stringify({ port, token: 'tok-xyz' }));

      // No AME_PROJECT_ID / AME_NODE_ID -> instant no-op
      assert.equal(await reportMeshNodeSession({
        sessionId: 'codex:11111111-2222-3333-4444-555555555555',
        env: { AME_MESH_PORT: String(port) },
        home,
      }), false);
      assert.equal(received.length, 0);

      // With AME_PROJECT_ID + AME_NODE_ID -> sends bind_session RPC
      assert.equal(await reportMeshNodeSession({
        sessionId: 'codex:11111111-2222-3333-4444-555555555555',
        cwd: 'G:/CEM/cem_base',
        env: { AME_MESH_PORT: String(port), AME_PROJECT_ID: 'proj_1', AME_NODE_ID: 'node_1' },
        home,
      }), true);
      assert.equal(received.length, 1);
      assert.equal(received[0].url, '/mesh/rpc');
      assert.equal(received[0].token, 'tok-xyz');
      assert.deepEqual(received[0].body, {
        op: 'bind_session',
        projectId: 'proj_1',
        nodeId: 'node_1',
        sessionId: 'codex:11111111-2222-3333-4444-555555555555',
        callerCwd: 'G:/CEM/cem_base',
      });
    } finally {
      srv.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('bind_session RPC backfills spawning codex worker sessionId and flushes queued inbox on idle', async () => {
    const dir = makeTempDir();
    const codexSid = 'codex:dddddddd-1111-2222-3333-444444444444';
    const sent = [];
    const machines = new Map([
      ['huatanshaonian', { name: 'huatanshaonian', sessions: new Map() }],
    ]);
    const mesh = createMesh({
      dataDir: dir,
      machines,
      dispatchControl: async (machine, payload) => {
        sent.push({ machine, payload });
        return { ok: true, msg: 'ok' };
      },
    });
    try {
      const p = mesh.saveProject({ name: 'WorkerBind' }).project;
      const w = mesh.upsertNode(p.id, {
        machine: 'huatanshaonian',
        sessionId: '',
        alias: 'worker-base',
        role: 'worker',
        tool: 'codex',
        cwd: 'G:/CEM/cem_base',
      }).node;

      // Message sent while still spawning is queued in inbox
      const q = await mesh.postBoard({ projectId: p.id, text: '@worker-base 请开始' });
      assert.equal(q.deliveries[0].queued, true);

      // Hook sends bind_session RPC -> server binds worker.sessionId immediately
      let rpcReply = null;
      await mesh.fromAgentRpc(
        'huatanshaonian',
        { t: 'mesh-req', rid: 'r1', op: 'bind_session', projectId: p.id, nodeId: w.id, sessionId: codexSid, callerCwd: 'G:/CEM/cem_base' },
        { send: (s) => { rpcReply = JSON.parse(s); } },
      );
      assert.equal(rpcReply.ok, true);
      assert.equal(rpcReply.sessionId, codexSid);

      // When the session reports idle, queued inbox is flushed to codexSid
      machines.get('huatanshaonian').sessions.set(codexSid, { id: codexSid, state: 'idle', cwd: 'G:/CEM/cem_base' });
      mesh.onMachineState('huatanshaonian', [...machines.get('huatanshaonian').sessions.values()]);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].payload.id, codexSid);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('notifies desktop when @master/W8 has no bound Master, and emitEvent never blames proj.nodes[0] for unbound remote jobs', async () => {
    const dir = makeTempDir();
    const notices = [];
    const mesh = createMesh({
      dataDir: dir,
      machines: new Map(),
      notify: (n) => notices.push(n),
    });
    try {
      const p = mesh.saveProject({ name: 'CEM_PO' }).project;
      const worker = mesh.upsertNode(p.id, {
        machine: 'huatanshaonian',
        sessionId: '',
        alias: 'worker-base',
        role: 'worker',
        tool: 'codex',
        cwd: 'G:/CEM/cem_base',
      }).node;

      // 1) Worker posts @master with no Master bound -> masterUnbound + desktop notify
      const postRes = await mesh.postBoard({
        projectId: p.id,
        fromNodeId: worker.id,
        fromMachine: 'huatanshaonian',
        text: '@master [blocked] 触发 Stop Gate',
      });
      assert.equal(postRes.ok, true);
      assert.equal(postRes.masterUnbound, true);
      assert.equal(notices.length, 1);
      assert.match(notices[0].title, /@master/);

      // 2) W8 watchdog alert with no Master bound -> desktop notify
      const w8 = await mesh.postBoard({
        projectId: p.id,
        agent: '看门狗',
        kind: 'watchdog',
        text: '@master [W8] 蜂群全组停滞告警',
      });
      assert.equal(w8.masterUnbound, true);
      assert.equal(notices.length, 2);
      assert.match(notices[1].title, /看门狗告警/);

      // 3) Remote dell97 mesh_run job submitted by unbound Master (nodeId='') -> evt.nodeId must be null (NOT worker.id) + desktop notify
      const evRes = await mesh.emitEvent({
        source: 'run',
        kind: 'exit_ok',
        machine: 'dell97',
        projectId: p.id,
        nodeId: '',
        label: '第0步 全量回归门基线',
        exitCode: 0,
        durationMs: 12000,
      });
      assert.equal(evRes.ok, true);
      assert.equal(evRes.event.nodeId, null);
      assert.equal(evRes.delivered, false);
      assert.equal(notices.length, 3);
      assert.match(notices[2].title, /后台作业已完成/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('On-demand transparent send+resume and Master terminal restore', () => {
  it('resumes closed worker on demand via t:resume, deduplicates concurrent messages into inbox, leaves idle history workers untouched, and flushes on online', async () => {
    const dir = makeTempDir();
    const masterSid = 'eeeeeeee-1111-2222-3333-444444444444';
    const worker1Sid = 'codex:11111111-aaaa-bbbb-cccc-000000000001';
    const worker2Sid = 'codex:22222222-aaaa-bbbb-cccc-000000000002';
    const dispatched = [];
    const machines = new Map([
      ['huatanshaonian', {
        name: 'huatanshaonian',
        sessions: new Map([
          [masterSid, { id: masterSid, state: 'idle', cwd: 'G:/CEM/cem_base' }],
        ]),
      }],
    ]);
    const mesh = createMesh({
      dataDir: dir,
      machines,
      dispatchControl: async (machine, payload) => {
        dispatched.push({ machine, payload });
        return { ok: true, msg: 'ok' };
      },
    });
    try {
      const p = mesh.saveProject({ name: 'ResumeOnDemand' }).project;
      const master = mesh.upsertNode(p.id, { machine: 'huatanshaonian', sessionId: masterSid, alias: 'master', role: 'master', cwd: 'G:/CEM/cem_base' }).node;
      const w1 = mesh.upsertNode(p.id, { machine: 'huatanshaonian', sessionId: worker1Sid, alias: 'worker-base', role: 'worker', tool: 'codex', cwd: 'G:/CEM/cem_base' }).node;
      mesh.upsertNode(p.id, { machine: 'huatanshaonian', sessionId: worker2Sid, alias: 'worker-old', role: 'worker', tool: 'codex', cwd: 'G:/CEM/old' });

      // 1) Master sends to closed worker-base -> triggers single t:resume with persisted cwd + meshEnv, queues message
      const s1 = await mesh.sendMessage({ projectId: p.id, fromNodeId: master.id, toNodeId: w1.id, text: '第一条恢复任务' });
      assert.equal(s1.ok, true);
      assert.equal(s1.resumed, true);
      assert.equal(s1.queued, true);
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0].payload.t, 'resume');
      assert.equal(dispatched[0].payload.id, worker1Sid);
      assert.equal(dispatched[0].payload.cwd, 'G:/CEM/cem_base');
      assert.deepEqual(dispatched[0].payload.meshEnv, { AME_PROJECT_ID: p.id, AME_NODE_ID: w1.id });

      // 2) Second message while resuming -> merged into inbox, NO duplicate t:resume window
      const s2 = await mesh.sendMessage({ projectId: p.id, fromNodeId: master.id, toNodeId: w1.id, text: '第二条补充要求' });
      assert.equal(s2.ok, true);
      assert.equal(s2.resuming, true);
      assert.equal(dispatched.length, 1);

      // 3) worker-old was never messaged -> never resumed
      assert.equal(dispatched.some((x) => x.payload.id === worker2Sid), false);

      // 4) Once worker-base terminal comes up idle, inbox flushes automatically via t:send
      machines.get('huatanshaonian').sessions.set(worker1Sid, { id: worker1Sid, state: 'idle', cwd: 'G:/CEM/cem_base' });
      mesh.onMachineState('huatanshaonian', [...machines.get('huatanshaonian').sessions.values()]);
      assert.equal(dispatched.length, 2);
      assert.equal(dispatched[1].payload.t, 'send');
      assert.equal(dispatched[1].payload.id, worker1Sid);
      assert.match(dispatched[1].payload.text, /第一条恢复任务/);
      assert.match(dispatched[1].payload.text, /第二条补充要求/);

      // 5) resumeNodeTerminal: online master returns alreadyOnline; offline master resumes only master
      const rOnline = await mesh.resumeNodeTerminal(p.id, master.id);
      assert.equal(rOnline.ok, true);
      assert.equal(rOnline.alreadyOnline, true);
      assert.equal(dispatched.length, 2);

      machines.get('huatanshaonian').sessions.delete(masterSid);
      const rOffline = await mesh.resumeNodeTerminal(p.id, master.id);
      assert.equal(rOffline.ok, true);
      assert.equal(rOffline.resumed, true);
      assert.equal(dispatched.length, 3);
      assert.equal(dispatched[2].payload.t, 'resume');
      assert.equal(dispatched[2].payload.id, masterSid);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('inherits and syncs active model across AGY/Codex Master restarts, Worker resumes, and pet-client local transcripts', async () => {
    const { resolveResumeModel } = require('../agent/pet-client');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-resume-model-'));
    const agyMasterSid = 'agy:11111111-2222-4333-8444-555555555555';
    const claudeWorkerSid = '66666666-7777-4888-9999-aaaaaaaaaaaa';
    const dispatched = [];
    const sessions = new Map([
      [agyMasterSid, {
        id: agyMasterSid,
        state: 'idle',
        cwd: 'D:/ametyping',
        model: { providerID: 'google', id: 'Gemini Neon (High)' },
      }],
    ]);
    const machines = new Map([
      ['huatanshaonian', { name: 'huatanshaonian', online: true, control: true, files: true, sessions }],
    ]);
    const savedSessions = {
      huatanshaonian: [
        { id: agyMasterSid, cwd: 'D:/ametyping', model: { providerID: 'anthropic', id: 'Claude Opus 5.5 (High)' } },
      ],
    };
    const store = {
      sessions: () => savedSessions,
      info: (_m, id) => savedSessions.huatanshaonian.find((x) => x.id === id) || null,
    };
    const mesh = createMesh({
      dataDir: dir,
      machines,
      store,
      dispatchControl: async (machine, payload) => {
        dispatched.push({ machine, payload });
        return { ok: true };
      },
    });
    try {
      // 1) Manually opened AGY Master binds via configureWorkspaces: object model is normalized to CLI slug (never [object Object])
      const cfg = mesh.configureWorkspaces({
        projectName: '模型继承测试',
        fromMachine: 'huatanshaonian',
        fromSessionId: agyMasterSid,
        callerCwd: 'D:/ametyping',
        workspaces: [{ machine: 'huatanshaonian', path: 'D:/ametyping', mode: 'rw' }],
      });
      assert.equal(cfg.ok, true, cfg.msg);
      const projId = cfg.project.id;
      let master = mesh.getProject(projId).nodes.find((n) => n.role === 'master');
      assert.equal(master.model, 'gemini-4-neon-high');
      assert.equal(typeof master.model, 'string');

      // 2) User switches model inside AGY Master terminal via /model -> onMachineState syncs node.model automatically
      sessions.set(agyMasterSid, {
        id: agyMasterSid,
        state: 'idle',
        cwd: 'D:/ametyping',
        model: { providerID: 'anthropic', id: 'Claude Opus 5.5 (High)' },
      });
      mesh.onMachineState('huatanshaonian', [...sessions.values()]);
      master = mesh.getProject(projId).nodes.find((n) => n.role === 'master');
      assert.equal(master.model, 'claude-opus-5-5-high');

      // 3) Master dies / closes -> resumeNodeTerminal passes exact `--model` slug `claude-opus-5-5-high`
      sessions.delete(agyMasterSid);
      const rMaster = await mesh.resumeNodeTerminal(projId, master.id);
      assert.equal(rMaster.ok, true, rMaster.msg);
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0].payload.t, 'resume');
      assert.equal(dispatched[0].payload.id, agyMasterSid);
      assert.equal(dispatched[0].payload.model, 'claude-opus-5-5-high');

      // 4) Claude Worker with explicit model + api profile also preserves both on wake/resume
      const wNode = mesh.upsertNode(projId, {
        machine: 'huatanshaonian',
        sessionId: claudeWorkerSid,
        role: 'worker',
        tool: 'claude',
        model: 'sonnet',
        api: 'nebula',
        cwd: 'D:/ametyping',
      }).node;
      const rWake = await mesh.sendMessage({
        projectId: projId,
        fromNodeId: master.id,
        toNodeId: wNode.id,
        text: '继续执行验证',
        forceWake: true,
      });
      assert.equal(rWake.ok, true, rWake.msg);
      const claudeRes = dispatched.find((d) => d.payload.t === 'resume' && d.payload.id === claudeWorkerSid);
      assert.ok(claudeRes, 'Expected resume dispatch for closed Claude worker');
      assert.equal(claudeRes.payload.model, 'sonnet');
      assert.deepEqual(claudeRes.payload.api, { id: 'nebula', local: true });

      // 5) Agent-side resolveResumeModel prefers local AGY / Codex transcript model on disk over stale/empty request
      const agyFile = path.join(dir, 'transcript.jsonl');
      fs.writeFileSync(agyFile, [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>hi</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-carbon-medium', content: 'ok' }),
      ].join('\n') + '\n');
      assert.equal(resolveResumeModel(agyMasterSid, { file: agyFile, agy: true }, ''), 'gemini-4-carbon-medium');

      const codexFile = path.join(dir, 'rollout-test-11111111-2222-4333-8444-555555555555.jsonl');
      fs.writeFileSync(codexFile, [
        JSON.stringify({ type: 'session_meta', payload: { id: '11111111-2222-4333-8444-555555555555', cwd: 'D:/ametyping' } }),
        JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.3-astra', effort: 'high' } }),
      ].join('\n') + '\n');
      assert.equal(
        resolveResumeModel('codex:11111111-2222-4333-8444-555555555555', { file: codexFile, codex: true }, ''),
        'gpt-6.3-astra-high',
      );
      assert.equal(resolveResumeModel('opencode:ses_abc12345', { opencode: true }, 'magpie/foo'), '');
    } finally {
      if (mesh.watchdog) mesh.watchdog.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

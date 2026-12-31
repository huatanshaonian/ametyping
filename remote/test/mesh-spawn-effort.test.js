'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  EFFORT_LEVELS,
  normalizeEffort,
  isValidEffortInput,
  splitModelEffort,
  codexModelEffortArgs,
  claudeModelEffortArgs,
  agyModelEffortArgs,
  opencodeModelWithEffort,
  cliModelEffortArgs,
} = require('../../app/cli-effort');
const { buildTail } = require('../../headless/launch');
const { execResumeArgs } = require('../../headless/codex');
const { createRemoteControl } = require('../../app/remote-control');
const { createPetClient } = require('../agent/pet-client');
const { createMesh } = require('../server/mesh');
const { createMarks } = require('../server/session-marks');
const { createFsCatalog } = require('../server/fs-catalog');
const { MCP_TOOLS } = require('../../tools/ame-mesh');

describe('app/cli-effort: shared reasoning-effort resolver', () => {
  it('validates and normalizes effort inputs', () => {
    for (const lvl of EFFORT_LEVELS) {
      assert.equal(normalizeEffort(lvl), lvl);
      assert.equal(normalizeEffort(` ${lvl.toUpperCase()} `), lvl);
      assert.equal(isValidEffortInput(lvl), true);
    }
    assert.equal(isValidEffortInput(''), true);
    assert.equal(isValidEffortInput(undefined), true);
    assert.equal(isValidEffortInput('hig'), false);
    assert.equal(isValidEffortInput(123), false);
    assert.equal(normalizeEffort('bogus'), '');
  });

  it('maps Codex effort from explicit parameter, suffix, override, or effort-only', () => {
    assert.deepEqual(codexModelEffortArgs('gpt-6.3-astra', 'high'), ['--model', 'gpt-6.3-astra', '-c', 'model_reasoning_effort="high"']);
    assert.deepEqual(codexModelEffortArgs('gpt-6.3-astra-medium', 'high'), ['--model', 'gpt-6.3-astra', '-c', 'model_reasoning_effort="high"']);
    assert.deepEqual(codexModelEffortArgs('gpt-6.3-astra-high', ''), ['--model', 'gpt-6.3-astra', '-c', 'model_reasoning_effort="high"']);
    assert.deepEqual(codexModelEffortArgs('', 'high'), ['-c', 'model_reasoning_effort="high"']);
    assert.deepEqual(codexModelEffortArgs('gpt-6.2-sol', ''), ['--model', 'gpt-6.2-sol']);
    assert.deepEqual(splitModelEffort('gpt-6.3-astra-medium', 'high'), { baseModel: 'gpt-6.3-astra', effort: 'high', fromSuffix: false });
  });

  it('maps Claude Code, AGY, and OpenCode effort consistently', () => {
    assert.deepEqual(claudeModelEffortArgs('opus', 'high'), ['--model', 'opus', '--effort', 'high']);
    assert.deepEqual(claudeModelEffortArgs('', 'xhigh'), ['--effort', 'xhigh']);
    assert.deepEqual(claudeModelEffortArgs('opus', 'ultra'), ['--model', 'opus', '--effort', 'max']);
    assert.deepEqual(claudeModelEffortArgs('opus', 'none'), ['--model', 'opus']);

    assert.deepEqual(agyModelEffortArgs('gemini-4-carbon-medium', 'high'), ['--model', 'gemini-4-carbon-high', '--effort', 'high']);
    assert.deepEqual(agyModelEffortArgs('gemini-pro-orchestrator-neon', 'high'), ['--model', 'gemini-pro-orchestrator-neon', '--effort', 'high']);
    assert.deepEqual(agyModelEffortArgs('gemini-4-carbon-high', ''), ['--model', 'gemini-4-carbon-high']);
    assert.deepEqual(agyModelEffortArgs('', 'low'), ['--effort', 'low']);

    assert.equal(opencodeModelWithEffort('magpie/group/opus-main', 'high'), 'magpie/group/opus-main#high');
    assert.equal(opencodeModelWithEffort('magpie/group/opus-main#low', 'xhigh'), 'magpie/group/opus-main#xhigh');
    assert.equal(opencodeModelWithEffort('magpie/group/opus-main', ''), 'magpie/group/opus-main');

    assert.deepEqual(cliModelEffortArgs('kiro', 'auto-model', 'high'), ['--model', 'auto-model']);
  });
});

describe('headless & Windows launchers with explicit effort', () => {
  it('headless buildTail and codex execResumeArgs emit per-CLI effort flags', () => {
    const codexTail = buildTail({ codex: true, model: 'gpt-6.3-astra', effort: 'high', prompt: 'hi' });
    assert.match(codexTail, /--model 'gpt-6\.3-astra' -c 'model_reasoning_effort="high"'/);

    const codexEffortOnly = buildTail({ codex: true, model: '', effort: 'high', prompt: 'hi' });
    assert.match(codexEffortOnly, /-c 'model_reasoning_effort="high"'/);
    assert.doesNotMatch(codexEffortOnly, /--model/);

    const claudeTail = buildTail({ model: 'opus', effort: 'xhigh', prompt: 'hi' });
    assert.match(claudeTail, /--model 'opus' --effort 'xhigh'/);

    const agyTail = buildTail({ agy: true, model: 'gemini-4-carbon-medium', effort: 'high', prompt: 'hi' });
    assert.match(agyTail, /--model 'gemini-4-carbon-high' --effort 'high'/);

    assert.deepEqual(
      execResumeArgs('019c0000-0000-7000-8000-000000000001', 'gpt-6.3-astra', 'high'),
      ['exec', 'resume', '--skip-git-repo-check', '--model', 'gpt-6.3-astra', '-c', 'model_reasoning_effort="high"', '019c0000-0000-7000-8000-000000000001', '-'],
    );
  });

  it('Windows remote-control launch forwards effort to Claude and Codex CLI args', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-effort-rc-'));
    const launched = [];
    const rc = createRemoteControl({
      sessions: new Map(),
      permissions: { list: () => [] },
      bridge: {
        launch: async (exe, args) => { launched.push({ exe, args }); return 4242; },
        screen: async () => null,
        key: async () => ({ ok: true }),
      },
      procAlive: async () => false,
      pushBubble: () => {},
      home: () => tmp,
    });

    try {
      const r1 = await rc.launch(tmp, 'check', '', 'claude', null, null, 'opus', 'high');
      if (r1.ok) {
        const last = launched[launched.length - 1];
        const joined = last.args.join(' ');
        assert.match(joined, /--model opus --effort high/);
      }
      const r2 = await rc.launch(tmp, 'check', '', 'codex', null, null, 'gpt-6.3-astra', 'high');
      if (r2.ok) {
        const last = launched[launched.length - 1];
        const cmdText = last.args.includes('-EncodedCommand')
          ? Buffer.from(last.args[last.args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le')
          : last.args.join(' ');
        assert.match(cmdText, /--model.*gpt-6\.3-astra.*-c.*model_reasoning_effort="high"/);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('AmeMesh spawn, handoff, resume and MCP schema support effort', () => {
  it('exposes effort on mesh_spawn and mesh_review MCP schemas', () => {
    const spawnSchema = MCP_TOOLS.find((t) => t.name === 'mesh_spawn');
    const reviewSchema = MCP_TOOLS.find((t) => t.name === 'mesh_review');
    assert.ok(spawnSchema && spawnSchema.inputSchema.properties.effort);
    assert.deepEqual(spawnSchema.inputSchema.properties.effort.enum, [...EFFORT_LEVELS]);
    assert.ok(reviewSchema && reviewSchema.inputSchema.properties.effort);
    assert.deepEqual(reviewSchema.inputSchema.properties.effort.enum, [...EFFORT_LEVELS]);
  });

  it('validates, stores, dispatches, resumes and hands off effort end-to-end', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-mesh-effort-'));
    const dispatches = [];
    const machines = new Map([
      ['box1', {
        online: true,
        mcpStatus: { clients: [{ id: 'codex', installed: true }, { id: 'claude', installed: true }, { id: 'agy', installed: true }] },
        sessions: new Map(),
      }],
    ]);
    const mesh = createMesh({
      dataDir: tmp,
      machines,
      store: { sessions: () => ({}), info: () => null },
      marks: createMarks({ dataDir: tmp }),
      fsCatalog: createFsCatalog({ dataDir: tmp, machines }),
      dispatchControl: async (machine, payload) => {
        dispatches.push({ machine, payload });
        return { ok: true, msg: 'ok' };
      },
    });

    try {
      const projRes = mesh.saveProject({ name: 'effort-test' });
      const pid = projRes.project.id;
      mesh.configureWorkspaces({ projectId: pid, workspaces: [{ machine: 'box1', path: 'D:/work', mode: 'rw' }], lock: false });

      // 1. Invalid effort rejected before creating node or dispatching
      const bad = await mesh.spawnWorker({
        projectId: pid, machine: 'box1', cwd: 'D:/work', tool: 'codex', effort: 'super-high',
        goal: 'g', prompt: 'p', _origin: 'ui',
      });
      assert.equal(bad.ok, false);
      assert.match(bad.msg, /不支持的 effort/);
      assert.equal(dispatches.length, 0);

      // 2. Explicit tool + effort (without model/pool)
      const s1 = await mesh.spawnWorker({
        projectId: pid, machine: 'box1', cwd: 'D:/work', tool: 'codex', effort: 'HIGH', alias: 'cx-high',
        goal: 'g1', prompt: 'p1', _origin: 'ui',
      });
      assert.equal(s1.ok, true);
      assert.equal(s1.node.effort, 'high');
      assert.equal(dispatches[dispatches.length - 1].payload.t, 'launch');
      assert.equal(dispatches[dispatches.length - 1].payload.effort, 'high');

      // 3. Pool + effort override
      const s2 = await mesh.spawnWorker({
        projectId: pid, machine: 'box1', cwd: 'D:/work', pool: 'flagship', effort: 'xhigh', alias: 'pool-xhigh',
        goal: 'g2', prompt: 'p2', _origin: 'ui',
      });
      assert.equal(s2.ok, true);
      assert.equal(s2.node.effort, 'xhigh');
      assert.equal(dispatches[dispatches.length - 1].payload.effort, 'xhigh');

      // 4. Resume forwards persisted node.effort
      mesh.upsertNode(pid, { id: s1.node.id, machine: 'box1', sessionId: 'codex:019c0000-0000-7000-8000-000000000002' });
      const resR = await mesh.resumeNodeTerminal(pid, s1.node.id);
      assert.equal(resR.ok, true);
      assert.equal(dispatches[dispatches.length - 1].payload.t, 'resume');
      assert.equal(dispatches[dispatches.length - 1].payload.effort, 'high');

      // 5. Handoff inherits target.effort by default, and lets explicit effort override
      const h1 = await mesh.reviewNode({
        projectId: pid, nodeId: s1.node.id, action: 'handoff', summarize: false, closeTerminal: false, _origin: 'ui',
      });
      assert.equal(h1.ok, true);
      assert.equal(dispatches[dispatches.length - 1].payload.t, 'launch');
      assert.equal(dispatches[dispatches.length - 1].payload.effort, 'high');

      const h2 = await mesh.reviewNode({
        projectId: pid, nodeId: h1.toNode.id, action: 'handoff', tool: 'claude', model: 'opus', effort: 'max',
        summarize: false, closeTerminal: false, _origin: 'ui',
      });
      assert.equal(h2.ok, true);
      assert.equal(dispatches[dispatches.length - 1].payload.tool, 'claude');
      assert.equal(dispatches[dispatches.length - 1].payload.model, 'opus');
      assert.equal(dispatches[dispatches.length - 1].payload.effort, 'max');
    } finally {
      if (mesh && mesh.watchdog) mesh.watchdog.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('pet-client forwards normalized effort on launch and resume', async () => {
    const http = require('http');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-pet-effort-'));
    const received = [];
    const srv = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        if (req.url === '/control/launch') {
          received.push(JSON.parse(body || '{}'));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, pid: 1001, msg: 'ok' }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const tokFile = path.join(tmp, 'pet-token');
    fs.writeFileSync(tokFile, 'tok', 'utf8');
    const pc = createPetClient({
      controlEnabled: true,
      petPort: port,
      petTokenFile: tokFile,
      browse: { enabled: true, folder: async (p) => p },
      sessionFile: () => ({ codex: true, cwd: tmp }),
      sendJSON: () => {},
      isOnline: () => true,
      onAfterControl: () => {},
    });
    try {
      const r1 = await pc.control({ t: 'launch', cwd: tmp, prompt: 'go', tool: 'codex', model: 'gpt-6.3-astra', effort: 'HIGH' });
      assert.equal(r1.ok, true);
      assert.equal(received[0].effort, 'high');
      assert.equal(received[0].model, 'gpt-6.3-astra');

      const r2 = await pc.control({ t: 'resume', id: 'codex:019c0000-0000-7000-8000-000000000003', cwd: tmp, effort: 'xhigh' });
      assert.equal(r2.ok, true);
      assert.equal(received[1].effort, 'xhigh');

      const r3 = await pc.control({ t: 'launch', cwd: tmp, prompt: 'go', tool: 'codex', effort: 'invalid' });
      assert.equal(r3.ok, true);
      assert.equal(received[2].effort, undefined);
    } finally {
      srv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

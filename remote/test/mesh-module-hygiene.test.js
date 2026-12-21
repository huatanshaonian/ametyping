'use strict';
// Mechanical modularity gate for the AmeMesh server modules (remote/server/mesh.js, mesh-*.js, mesh/**/*.js):
// 1. Line-count red lines (`wc -l` counting): target <= 600 (diagnostic only), hard line <= 800; existing oversized
//    files are frozen in LEGACY_LIMITS (may only shrink, never grow).
// 2. Static relative-require graph across ./ and ../ (top-level mesh-*.js <-> mesh/**): literal requires only,
//    no unresolved relative paths, zero cycles; sub-module directories carry no index.js.
// 3. Export snapshots of the facades: createMeshSwarm (23 keys) and createMeshTopology (26 keys).
// 4. Proxy assembly check: while a real createMesh() synchronously assembles createMeshTopology / createMeshSwarm,
//    reading a key that does not exist on ctx yet (e.g. eagerly destructuring a late-bound `ctx.federation`) throws.
//    The check is armed only during the factory call; runtime lazy reads (`ctx.federation` at call time) stay allowed.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SERVER = path.resolve(__dirname, '..', 'server');
const MESH_DIR = path.join(SERVER, 'mesh');

const TARGET_LINES = 600;
const HARD_LINES = 800;
// Existing top-level files above the hard line: frozen at their current size (may only shrink).
const LEGACY_LIMITS = {};

const EXPECTED_SWARM_KEYS = [
  'deliverToNode', 'handleQuotaExhausted', 'handleSpawnTimeout', 'handleL3Idle', 'postBoard', 'readBoard', 'manageChannel',
  'manageTrack', 'manageTask', 'manageDecision', 'spawnWorker', 'checkNodeWorktree', 'removeNodeWorktree',
  'reviewNode', 'sendMessage', 'reportResult', 'flushInbox', 'resumeNodeTerminal', 'onMachineState',
  'onSessionMeta', 'syncAgentTriggers', 'upsertTrigger', 'removeTrigger', 'emitEvent',
];
const EXPECTED_TOPOLOGY_KEYS = [
  'sendToAgent', 'closeNodeForMachine', 'fromAgentResult', 'syncMarksGroup', 'liveSessionOf', 'enrichProject',
  'listProjects', 'getProject', 'findBySession', 'findProjectNode', 'ensureMasterSessionBind',
  'unboundMasterWarning', 'resolveCaller', 'getMissionProxies', 'collectAvailableFolders', 'scopedViewFor',
  'saveProject', 'setProjectStatus', 'inferParentProject', 'deleteProject', 'configureWorkspaces',
  'checkWorkspaceAccess', 'upsertNode', 'removeNode', 'addEdge', 'removeEdge',
];

const rel = (abs) => path.relative(SERVER, abs).split(path.sep).join('/');

function wcLines(file) {
  const content = fs.readFileSync(file, 'utf8');
  return content.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length;
}

function walkJs(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJs(abs, out);
    else if (ent.isFile() && ent.name.endsWith('.js')) out.push(abs);
  }
  return out;
}

// Scan scope: remote/server/mesh.js + remote/server/mesh-*.js + remote/server/mesh/**/*.js
function scanFiles() {
  const top = fs.readdirSync(SERVER)
    .filter((n) => n === 'mesh.js' || (n.startsWith('mesh-') && n.endsWith('.js')))
    .map((n) => path.join(SERVER, n))
    .filter((abs) => fs.statSync(abs).isFile());
  return [...top, ...walkJs(MESH_DIR)].sort();
}

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function parseRequires(src) {
  const code = stripComments(src);
  const all = (code.match(/\brequire\s*\(/g) || []).length;
  const specs = [];
  const re = /\brequire\s*\(\s*(['"])([^'"`$\n]+)\1\s*\)/g;
  let m;
  while ((m = re.exec(code))) specs.push(m[2]);
  return { specs, nonLiteral: all - specs.length };
}

// Node CJS resolution order for a relative spec: exact file, then `.js`, then `<dir>/index.js`.
function resolveRelative(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [base, `${base}.js`, path.join(base, 'index.js')];
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {}
  }
  return null;
}

function buildGraph(files) {
  const set = new Set(files);
  const graph = new Map();
  const problems = [];
  for (const file of files) {
    const { specs, nonLiteral } = parseRequires(fs.readFileSync(file, 'utf8'));
    if (nonLiteral > 0) problems.push(`${rel(file)}: ${nonLiteral} 处 require 不是静态字面量路径`);
    const edges = [];
    for (const spec of specs) {
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
      const target = resolveRelative(file, spec);
      if (!target) {
        problems.push(`${rel(file)}: require('${spec}') 无法解析`);
        continue;
      }
      if (set.has(target)) edges.push(rel(target));
    }
    graph.set(rel(file), [...new Set(edges)]);
  }
  return { graph, problems };
}

function findCycles(graph) {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map([...graph.keys()].map((k) => [k, WHITE]));
  const stack = [];
  const cycles = [];
  function dfs(node) {
    color.set(node, GRAY);
    stack.push(node);
    for (const next of graph.get(node) || []) {
      const c = color.get(next) || WHITE;
      if (c === GRAY) cycles.push([...stack.slice(stack.indexOf(next)), next].join(' -> '));
      else if (c === WHITE) dfs(next);
    }
    stack.pop();
    color.set(node, BLACK);
  }
  for (const node of graph.keys()) if (color.get(node) === WHITE) dfs(node);
  return cycles;
}

// Wraps a factory so that, only during its synchronous call, reading a ctx key that is not present throws.
function strictAssembly(factory, label, violations) {
  return function guardedFactory(ctx, ...rest) {
    let armed = true;
    const proxy = new Proxy(ctx, {
      get(target, key, receiver) {
        if (armed && typeof key === 'string' && !(key in target)) {
          const msg = `${label}: 工厂同步装配期读取了 ctx 上尚不存在的 key "${key}"`;
          violations.push(msg);
          throw new Error(msg);
        }
        return Reflect.get(target, key, receiver);
      },
    });
    try {
      return factory(proxy, ...rest);
    } finally {
      armed = false;
    }
  };
}

describe('mesh module hygiene: line-count red lines', () => {
  it(`every scanned file stays <= ${HARD_LINES} lines (LEGACY_LIMITS frozen, may only shrink)`, (t) => {
    const files = scanFiles();
    assert.ok(files.length >= 20, `扫描范围异常：只找到 ${files.length} 个文件`);
    const over = [];
    const aboveTarget = [];
    for (const file of files) {
      const name = rel(file);
      const lines = wcLines(file);
      const limit = Object.prototype.hasOwnProperty.call(LEGACY_LIMITS, name) ? LEGACY_LIMITS[name] : HARD_LINES;
      if (lines > limit) over.push(`${name}: ${lines} 行 > 上限 ${limit}`);
      else if (lines > TARGET_LINES) aboveTarget.push(`${name}: ${lines}`);
    }
    if (aboveTarget.length) t.diagnostic(`超过目标 ${TARGET_LINES} 行（未超硬线，仅提示）：${aboveTarget.join(', ')}`);
    assert.deepEqual(over, [], `超过行数上限，请拆出子模块并经 Facade 接线：\n${over.join('\n')}`);
  });

  it('LEGACY_LIMITS entries still exist and are still above the hard line (otherwise remove the entry)', () => {
    const stale = [];
    for (const [name, limit] of Object.entries(LEGACY_LIMITS)) {
      const abs = path.join(SERVER, name);
      assert.ok(fs.existsSync(abs), `LEGACY_LIMITS 登记的文件不存在：${name}`);
      assert.ok(limit > HARD_LINES, `LEGACY_LIMITS 只登记超过硬线的存量文件：${name}=${limit}`);
      if (wcLines(abs) <= HARD_LINES) stale.push(name);
    }
    assert.deepEqual(stale, [], `这些存量文件已降到硬线以内，请从 LEGACY_LIMITS 删除：${stale.join(', ')}`);
  });
});

describe('mesh module hygiene: relative require graph', () => {
  it('cycle detector reports a synthetic cycle (self-check)', () => {
    const g = new Map([['a.js', ['b.js']], ['b.js', ['c.js']], ['c.js', ['a.js']], ['d.js', ['a.js']]]);
    assert.deepEqual(findCycles(g), ['a.js -> b.js -> c.js -> a.js']);
    assert.deepEqual(findCycles(new Map([['a.js', ['b.js']], ['b.js', []]])), []);
  });

  it('only literal requires, all relative requires resolve, and the ./ + ../ graph has zero cycles', () => {
    const { graph, problems } = buildGraph(scanFiles());
    assert.deepEqual(problems, [], problems.join('\n'));
    // The graph must actually cover the cross-directory links in both directions.
    const has = (from, to) => (graph.get(from) || []).includes(to);
    assert.ok(has('mesh.js', 'mesh/swarm.js'), 'mesh.js -> mesh/swarm.js 未被扫描到');
    assert.ok(has('mesh.js', 'mesh/topology.js'), 'mesh.js -> mesh/topology.js 未被扫描到');
    assert.ok(has('mesh/swarm.js', 'mesh/swarm/delivery.js'), 'mesh/swarm.js -> mesh/swarm/delivery.js 未被扫描到');
    assert.ok(has('mesh/topology.js', 'mesh/topology/relay.js'), 'mesh/topology.js -> mesh/topology/relay.js 未被扫描到');
    assert.ok(has('mesh/helpers.js', 'mesh-board.js'), 'mesh/helpers.js -> ../mesh-board.js 未被扫描到');
    assert.ok(has('mesh-watchdog.js', 'mesh/watchdog-stall.js'), 'mesh-watchdog.js -> ./mesh/watchdog-stall.js 未被扫描到');
    assert.ok(has('mesh/watchdog-stall.js', 'mesh/federation.js'), 'mesh/watchdog-stall.js -> ./federation.js 未被扫描到');
    assert.ok(has('mesh/swarm/spawn.js', 'mesh-model-router.js'), 'mesh/swarm/spawn.js -> ../../mesh-model-router.js 未被扫描到');
    const cycles = findCycles(graph);
    assert.deepEqual(cycles, [], `发现循环依赖：\n${cycles.join('\n')}`);
  });

  it('sub-module directories have no index.js (facade file wins Node resolution)', () => {
    for (const dir of ['swarm', 'topology']) {
      const abs = path.join(MESH_DIR, dir);
      assert.ok(fs.statSync(abs).isDirectory(), `缺少子模块目录 mesh/${dir}`);
      assert.ok(fs.existsSync(path.join(MESH_DIR, `${dir}.js`)), `缺少 Facade mesh/${dir}.js`);
      assert.equal(fs.existsSync(path.join(abs, 'index.js')), false, `mesh/${dir}/index.js 不应存在`);
    }
  });
});

describe('mesh module hygiene: facade export snapshots', () => {
  it('createMeshSwarm exposes exactly the 24 expected keys (23 original + handleSpawnTimeout)', () => {
    const { createMeshSwarm } = require('../server/mesh/swarm');
    assert.equal(EXPECTED_SWARM_KEYS.length, 24);
    assert.deepEqual(Object.keys(createMeshSwarm({})), EXPECTED_SWARM_KEYS);
  });

  it('createMeshTopology exposes exactly the 26 original keys (minimal ctx {data, save})', () => {
    const { createMeshTopology } = require('../server/mesh/topology');
    assert.equal(EXPECTED_TOPOLOGY_KEYS.length, 26);
    assert.deepEqual(Object.keys(createMeshTopology({ data: { projects: [] }, save() {} })), EXPECTED_TOPOLOGY_KEYS);
  });
});

describe('mesh module hygiene: Proxy assembly check', () => {
  it('the guard throws on an eager read of a missing key, and allows the same read after assembly (self-check)', () => {
    const violations = [];
    const eager = strictAssembly((ctx) => {
      const { federation } = ctx;
      return { federation };
    }, 'eager', violations);
    assert.throws(() => eager({ data: {} }), /federation/);
    assert.equal(violations.length, 1);

    const lazy = strictAssembly((ctx) => {
      const { data } = ctx;
      return { data, readLater: () => ctx.federation };
    }, 'lazy', []);
    const api = lazy({ data: {} });
    assert.equal(api.readLater(), undefined);
  });

  it('real createMesh(): topology/swarm factories read no missing ctx key while assembling', () => {
    const topologyMod = require('../server/mesh/topology');
    const swarmMod = require('../server/mesh/swarm');
    const meshPath = require.resolve('../server/mesh');
    const original = { topology: topologyMod.createMeshTopology, swarm: swarmMod.createMeshSwarm };
    const violations = [];
    const calls = { topology: [], swarm: [] };
    const record = (name, factory) => {
      const guarded = strictAssembly(factory, name, violations);
      return (ctx) => {
        const out = guarded(ctx);
        calls[name].push(Object.keys(out));
        return out;
      };
    };

    const { createMarks } = require('../server/session-marks');
    const { createFsCatalog } = require('../server/fs-catalog');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-hygiene-'));
    let mesh = null;
    topologyMod.createMeshTopology = record('topology', original.topology);
    swarmMod.createMeshSwarm = record('swarm', original.swarm);
    delete require.cache[meshPath];
    try {
      const { createMesh } = require('../server/mesh');
      const machines = new Map();
      mesh = createMesh({
        dataDir: tmp,
        machines,
        store: { sessions: () => ({}), info: () => null },
        marks: createMarks({ dataDir: tmp }),
        fsCatalog: createFsCatalog({ dataDir: tmp, machines }),
        dispatchControl: async () => ({ ok: true, msg: 'ok' }),
      });
    } finally {
      topologyMod.createMeshTopology = original.topology;
      swarmMod.createMeshSwarm = original.swarm;
      delete require.cache[meshPath];
    }

    try {
      assert.deepEqual(violations, []);
      assert.equal(calls.topology.length, 1, 'createMeshTopology 未经守卫装配（拦截失效）');
      assert.equal(calls.swarm.length, 1, 'createMeshSwarm 未经守卫装配（拦截失效）');
      assert.deepEqual(calls.topology[0], EXPECTED_TOPOLOGY_KEYS);
      assert.deepEqual(calls.swarm[0], EXPECTED_SWARM_KEYS);

      // After assembly the guard is disarmed: call-time lazy reads (ctx.federation in setProjectStatus) still work.
      const res = mesh.saveProject({ name: 'hygiene 装配检查' });
      assert.ok(res && res.ok, `saveProject 失败：${res && res.msg}`);
      assert.equal(mesh.listProjects().length, 1);
      const done = mesh.setProjectStatus(res.project.id, 'completed', { summary: 'hygiene' });
      assert.ok(done && done.ok, `setProjectStatus 失败：${done && done.msg}`);
    } finally {
      if (mesh && mesh.watchdog) mesh.watchdog.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

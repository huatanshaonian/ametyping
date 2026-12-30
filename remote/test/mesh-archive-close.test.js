'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createArchiveCloseWatchdog } = require('../server/mesh/watchdog-archive-close');
const { createSwarmReview } = require('../server/mesh/swarm/review');

describe('archive deferred terminal close (pendingTerminalClose)', () => {
  it('tags busy worker with pendingTerminalClose on archive and clears on unarchive', async () => {
    const node = { id: 'node_w1', alias: 'fdtd-mgpu', role: 'worker', machine: 'pc1', sessionId: 's1', reviewStatus: 'running', archived: false };
    const proj = { id: 'proj_1', name: 'CEM', status: 'active', nodes: [node] };
    let closeCalls = 0;
    const review = createSwarmReview({
      data: { projects: [proj] },
      save: () => {},
      recordEvent: () => {},
      notify: () => {},
      liveSessionOf: () => ({ online: true, state: 'thinking', steps: 12, asking: false }),
      isMasterOrUi: () => true,
      resolveCaller: () => ({ isUiOrigin: true }),
      assertInFence: () => ({ ok: true }),
      enrichProject: (p) => p,
      findBySession: () => null,
      store: { info: () => null },
      sendToAgent: async () => ({ ok: true }),
      closeNodeForMachine: async () => ({ ok: true, closed: true }),
    }, {
      deliverToNode: async () => ({ ok: true }),
      resumeNodeTerminal: async () => ({ ok: true }),
      boardProxies: () => [],
      parentAccess: () => ({ ok: true }),
      collectPeerBoundaries: () => [],
      postBoard: async () => ({ ok: true }),
      handoffNode: async () => ({ ok: true }),
      closeNodeWindow: async () => { closeCalls++; return { closed: true }; },
    });

    const res = await review.reviewNode({ projectId: 'proj_1', nodeId: 'node_w1', action: 'archive', _origin: 'ui' });
    assert.equal(res.ok, true);
    assert.equal(closeCalls, 0);
    assert.equal(node.archived, true);
    assert.equal(node.pendingTerminalClose, true);
    assert.equal(node.pendingCloseBaseSteps, 12);
    assert.equal(res.node.pendingTerminalClose, true);

    // Unarchive clears pendingTerminalClose
    const un = await review.reviewNode({ projectId: 'proj_1', nodeId: 'node_w1', action: 'unarchive', openTerminal: false, _origin: 'ui' });
    assert.equal(un.ok, true);
    assert.equal(node.archived, false);
    assert.equal(node.pendingTerminalClose, false);
  });

  it('auto-closes archived node once safe-idle past grace when deltaSteps <= 2', async () => {
    const node = {
      id: 'node_w1', alias: 'fdtd-mgpu', role: 'worker', machine: 'pc1', sessionId: 's1',
      archived: true, pendingTerminalClose: true, pendingCloseSince: 1000, pendingCloseBaseSteps: 10,
    };
    const proj = { id: 'proj_1', name: 'CEM', status: 'active', nodes: [node] };
    let live = { online: true, state: 'thinking', steps: 11, asking: false, bgWaiting: false };
    let hasJobs = false;
    const closedNodes = [];
    const events = [];
    const wd = createArchiveCloseWatchdog({
      liveSessionOf: () => live,
      hasPendingJobs: () => hasJobs,
      onCloseNodeWindow: async (n) => { closedNodes.push(n.id); return { closed: true }; },
      recordEvent: (_p, e) => events.push(e),
      save: () => {},
    });

    // Still thinking -> no close
    wd.checkProject(proj, { pendingCloseGraceSec: 25 }, 5000);
    assert.equal(closedNodes.length, 0);

    // Idle but bgWaiting -> no close
    live = { online: true, state: 'idle', steps: 11, asking: false, bgWaiting: true };
    wd.checkProject(proj, { pendingCloseGraceSec: 25 }, 10_000);
    wd.checkProject(proj, { pendingCloseGraceSec: 25 }, 40_000);
    assert.equal(closedNodes.length, 0);

    // Safe idle starts at t=50s, not yet past 25s at t=70s
    live = { online: true, state: 'done', steps: 12, asking: false, bgWaiting: false };
    wd.checkProject(proj, { pendingCloseGraceSec: 25 }, 50_000);
    wd.checkProject(proj, { pendingCloseGraceSec: 25 }, 70_000);
    assert.equal(closedNodes.length, 0);

    // Past 25s grace at t=76s, deltaSteps = 2 -> auto-closes silently
    wd.checkProject(proj, { pendingCloseGraceSec: 25 }, 76_000);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(closedNodes, ['node_w1']);
    assert.equal(node.pendingTerminalClose, false);
    assert.equal(node.terminalCloseFailed, false);
    assert.ok(events.some((e) => e.kind === 'ARCHIVE_AUTO_CLOSED'));
  });

  it('asks Master on board instead of force-closing when archived node performed substantial extra work (deltaSteps >= 3)', async () => {
    const master = { id: 'node_m', alias: 'master', role: 'master', archived: false };
    const node = {
      id: 'node_w2', alias: 'mom-worker', role: 'worker', machine: 'pc1', sessionId: 's2',
      archived: true, pendingTerminalClose: true, pendingCloseSince: 1000, pendingCloseBaseSteps: 5,
    };
    const proj = { id: 'proj_1', name: 'CEM', status: 'active', nodes: [master, node] };
    const posts = [];
    const events = [];
    let closed = 0;
    const wd = createArchiveCloseWatchdog({
      liveSessionOf: () => ({ online: true, state: 'done', steps: 11, asking: false, bgWaiting: false }),
      hasPendingJobs: () => false,
      onCloseNodeWindow: async () => { closed++; return { closed: true }; },
      postBoard: async (d) => { posts.push(d); return { ok: true }; },
      recordEvent: (_p, e) => events.push(e),
      save: () => {},
    });

    wd.checkProject(proj, { pendingCloseGraceSec: 25 }, 10_000);
    wd.checkProject(proj, { pendingCloseGraceSec: 25 }, 40_000);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(closed, 0);
    assert.equal(node.pendingTerminalClose, false);
    assert.equal(node.pendingCloseNotified, true);
    assert.equal(posts.length, 1);
    assert.match(posts[0].text, /@master/);
    assert.match(posts[0].text, /6 个步骤/);
    assert.ok(events.some((e) => e.kind === 'ARCHIVE_CLOSE_CONFIRM'));
  });
});

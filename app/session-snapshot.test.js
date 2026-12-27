'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createSnapshotStore,
  roleCategoryOf,
  isPrimaryRole,
  isRestorableSession,
  modelStringForLaunch,
} = require('./session-snapshot');
const { createPanelAndGestures } = require('./main-gestures');
const { collectSessionRoles } = require('../remote/server/mesh/helpers');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ame-snap-test-'));
}

describe('session-snapshot: role classification and filtering', () => {
  it('classifies solo, master, and worker/verifier sessions cleanly', () => {
    assert.equal(roleCategoryOf({ id: 'a' }), 'solo');
    assert.equal(roleCategoryOf({ id: 'b', mesh: { projectId: 'p1', nodeId: 'n1', role: 'master' } }), 'master');
    assert.equal(roleCategoryOf({ id: 'c', mesh: { projectId: 'p1', nodeId: 'n2', role: 'worker' } }), 'worker');
    assert.equal(roleCategoryOf({ id: 'd', mesh: { projectId: 'p1', nodeId: 'n3', role: 'verifier' } }), 'worker');
    assert.equal(roleCategoryOf({ id: 'e', mesh: { projectId: 'p1', nodeId: 'n4' } }), 'worker');
    assert.equal(isPrimaryRole({ id: 'a' }), true);
    assert.equal(isPrimaryRole({ id: 'b', mesh: { projectId: 'p1', nodeId: 'n1', role: 'master' } }), true);
    assert.equal(isPrimaryRole({ id: 'c', mesh: { projectId: 'p1', nodeId: 'n2', role: 'worker' } }), false);
  });

  it('filters out non-restorable sessions (ended, headless, parked, IDE, missing cwd)', () => {
    const parked = new Set(['s-parked']);
    assert.equal(isRestorableSession({ id: 's1', provider: 'claude', cwd: 'D:/work', state: 'idle', terminal: true }, parked), true);
    assert.equal(isRestorableSession({ id: 's2', provider: 'opencode', cwd: 'D:/work', state: 'idle', terminal: false }, parked), true);
    assert.equal(isRestorableSession({ id: 's3', provider: 'claude', cwd: 'D:/work', state: 'ended', terminal: true }, parked), false);
    assert.equal(isRestorableSession({ id: 's4', provider: 'claude', cwd: 'D:/work', state: 'idle', terminal: true, headless: true }, parked), false);
    assert.equal(isRestorableSession({ id: 's5', provider: 'claude', cwd: 'D:/work', state: 'idle', terminal: false }, parked), false);
    assert.equal(isRestorableSession({ id: 's5b', provider: 'agy', cwd: 'D:/work', state: 'idle' }, parked), true);
    assert.equal(isRestorableSession({ id: 's-parked', provider: 'claude', cwd: 'D:/work', state: 'idle', terminal: true }, parked), false);
    assert.equal(isRestorableSession({ id: 's6', provider: 'claude', cwd: '', state: 'idle', terminal: true }, parked), false);
  });

  it('formats launch model string for string and object models', () => {
    assert.equal(modelStringForLaunch({ provider: 'codex', model: 'gpt-6.3-astra-high' }), 'gpt-6.3-astra-high');
    assert.equal(modelStringForLaunch({ provider: 'opencode', model: { providerID: 'magpie', id: 'group/opus-main' } }), 'magpie/group/opus-main');
    assert.equal(modelStringForLaunch({ provider: 'agy', model: { id: 'gemini-4-neon' } }), 'gemini-4-neon');
  });
});

describe('session-snapshot: persistence, shutdown storm protection, and deduplication', () => {
  it('survives reboot, keeps boot snapshot when no new sessions opened, and skips already-live sessions', () => {
    const dir = tmpDir();
    const cwdA = path.join(dir, 'proj-a');
    const cwdB = path.join(dir, 'proj-b');
    fs.mkdirSync(cwdA);
    fs.mkdirSync(cwdB);
    const snapFile = path.join(dir, 'session-snapshot.json');
    let clock = 1_700_000_000_000;

    // Boot 1: save 3 sessions (solo, master, worker)
    const store1 = createSnapshotStore({ file: snapFile, now: () => clock, emptyGraceMs: 50 });
    const live1 = new Map([
      ['s-solo', { id: 's-solo', provider: 'claude', cwd: cwdA, project: 'proj-a', title: 'SOLO', state: 'idle', terminal: true, last: clock - 1000 }],
      ['codex:m1', { id: 'codex:m1', provider: 'codex', rawSession: 'm1', cwd: cwdB, project: 'proj-b', title: 'MASTER', state: 'idle', terminal: true, mesh: { projectId: 'p1', nodeId: 'n1', role: 'master' }, last: clock - 500 }],
      ['agy:w1', { id: 'agy:w1', provider: 'agy', rawSession: 'w1', cwd: cwdB, project: 'proj-b', title: 'WORKER', state: 'idle', terminal: true, mesh: { projectId: 'p1', nodeId: 'n2', role: 'worker' }, last: clock }],
    ]);
    store1.syncLive(live1);

    // Simulate Windows shutdown: freeze before terminals send SessionEnd
    store1.freeze();
    store1.syncLive(new Map());

    // Boot 2: load snapshot
    clock += 60_000;
    const store2 = createSnapshotStore({ file: snapFile, now: () => clock, emptyGraceMs: 50 });
    const loaded = store2.loadBoot();
    assert.equal(loaded.length, 3);

    // Calling syncLive with empty sessions before any new session starts must NOT erase boot snapshot
    store2.syncLive(new Map());
    const store2b = createSnapshotStore({ file: snapFile, now: () => clock });
    assert.equal(store2b.loadBoot().length, 3);

    // Master & solo are sorted before worker; live session is deduplicated
    const live2 = new Map([
      ['s-solo', { id: 's-solo', provider: 'claude', cwd: cwdA, state: 'idle', terminal: true }],
    ]);
    const pending = store2.listPending(live2);
    assert.equal(pending.length, 2);
    assert.equal(pending[0].id, 'codex:m1');
    assert.equal(pending[0].roleCategory, 'master');
    assert.equal(pending[0].cwdExists, true);
    assert.equal(pending[1].id, 'agy:w1');
    assert.equal(pending[1].roleCategory, 'worker');

    // Dismiss clears boot snapshot on disk when no live sessions were recorded yet
    store2.dismissAll();
    assert.equal(store2.listPending().length, 0);
    const store3 = createSnapshotStore({ file: snapFile, now: () => clock + 1000 });
    assert.equal(store3.loadBoot().length, 0);
  });

  it('delays empty-clear during shutdown storm even if freeze arrives shortly after SessionEnd', async () => {
    const dir = tmpDir();
    const cwdA = path.join(dir, 'proj-a');
    fs.mkdirSync(cwdA);
    const snapFile = path.join(dir, 'session-snapshot.json');
    const store = createSnapshotStore({ file: snapFile, emptyGraceMs: 80 });

    store.syncLive(new Map([
      ['s1', { id: 's1', provider: 'claude', cwd: cwdA, state: 'idle', terminal: true }],
    ]));
    // Terminals killed first during shutdown -> empty live list
    store.syncLive(new Map());
    // Freeze arrives 20ms later (before 80ms grace expires)
    await new Promise((r) => setTimeout(r, 20));
    store.freeze();
    await new Promise((r) => setTimeout(r, 90));

    // Disk snapshot must still contain s1!
    const nextBoot = createSnapshotStore({ file: snapFile });
    const loaded = nextBoot.loadBoot();
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].id, 's1');
  });

  it('clears snapshot after emptyGraceMs during normal use when all terminals are closed', async () => {
    const dir = tmpDir();
    const cwdA = path.join(dir, 'proj-a');
    fs.mkdirSync(cwdA);
    const snapFile = path.join(dir, 'session-snapshot.json');
    const store = createSnapshotStore({ file: snapFile, emptyGraceMs: 40 });

    store.syncLive(new Map([
      ['s1', { id: 's1', provider: 'claude', cwd: cwdA, state: 'idle', terminal: true }],
    ]));
    store.syncLive(new Map());
    await new Promise((r) => setTimeout(r, 80));

    const nextBoot = createSnapshotStore({ file: snapFile });
    assert.equal(nextBoot.loadBoot().length, 0);
  });

  it('preserves ALL sessions during sequential shutdown teardown (3 -> 2 -> 1 -> 0) and drops manually closed ones after grace', async () => {
    const dir = tmpDir();
    const cwdA = path.join(dir, 'proj-a');
    fs.mkdirSync(cwdA);
    const snapFile = path.join(dir, 'session-snapshot.json');
    const store = createSnapshotStore({ file: snapFile, dropGraceMs: 80 });

    const s1 = { id: 's1', provider: 'claude', cwd: cwdA, state: 'idle', terminal: true };
    const s2 = { id: 's2', provider: 'codex', cwd: cwdA, state: 'idle', terminal: true };
    const s3 = { id: 's3', provider: 'agy', cwd: cwdA, state: 'idle', terminal: true };

    store.syncLive(new Map([['s1', s1], ['s2', s2], ['s3', s3]]));
    // Simulate Windows killing terminals one by one before shutdown freeze arrives
    store.syncLive(new Map([['s2', s2], ['s3', s3]]));
    await new Promise((r) => setTimeout(r, 15));
    store.syncLive(new Map([['s3', s3]]));
    await new Promise((r) => setTimeout(r, 15));
    store.syncLive(new Map());
    store.freeze();
    await new Promise((r) => setTimeout(r, 100));

    // All 3 sessions must survive on disk!
    const nextBoot = createSnapshotStore({ file: snapFile });
    assert.deepEqual(nextBoot.loadBoot().map((x) => x.id).sort(), ['s1', 's2', 's3']);

    // During normal use (not frozen), closing only s2 drops s2 after dropGraceMs while keeping s1 & s3
    const snapFile2 = path.join(dir, 'session-snapshot-2.json');
    const storeNormal = createSnapshotStore({ file: snapFile2, dropGraceMs: 40 });
    storeNormal.syncLive(new Map([['s1', s1], ['s2', s2], ['s3', s3]]));
    storeNormal.syncLive(new Map([['s1', s1], ['s3', s3]]));
    // Immediately still has all 3
    assert.equal(createSnapshotStore({ file: snapFile2 }).loadBoot().length, 3);
    await new Promise((r) => setTimeout(r, 75));
    // After grace expires, s2 is cleanly removed
    assert.deepEqual(createSnapshotStore({ file: snapFile2 }).loadBoot().map((x) => x.id).sort(), ['s1', 's3']);
  });

  it('enriches pending snapshot items via applyMeshRoles', () => {
    const dir = tmpDir();
    const cwdA = path.join(dir, 'proj-a');
    fs.mkdirSync(cwdA);
    const snapFile = path.join(dir, 'session-snapshot.json');
    const store1 = createSnapshotStore({ file: snapFile });
    store1.syncLive(new Map([
      ['s-master', { id: 's-master', provider: 'claude', cwd: cwdA, state: 'idle', terminal: true }],
    ]));
    const store2 = createSnapshotStore({ file: snapFile });
    store2.loadBoot();
    assert.equal(store2.listPending()[0].roleCategory, 'solo');

    const changed = store2.applyMeshRoles([
      { sessionId: 's-master', projectId: 'proj_1', projectName: 'Alpha', nodeId: 'node_m', role: 'master', alias: '主控' },
    ]);
    assert.equal(changed, true);
    const pending = store2.listPending();
    assert.equal(pending[0].roleCategory, 'master');
    assert.equal(pending[0].mesh.projectName, 'Alpha');
  });

  it('freezeNow writes immediately, locks against later empty syncs, and unfreeze restores normal tracking', async () => {
    const dir = tmpDir();
    const cwdA = path.join(dir, 'proj-a');
    fs.mkdirSync(cwdA);
    const snapFile = path.join(dir, 'session-snapshot.json');
    const store = createSnapshotStore({ file: snapFile, dropGraceMs: 30 });

    const live = new Map([
      ['s1', { id: 's1', provider: 'claude', cwd: cwdA, title: '主控', state: 'idle', terminal: true, mesh: { projectId: 'p1', nodeId: 'n1', role: 'master' } }],
      ['s2', { id: 's2', provider: 'codex', cwd: cwdA, title: '独立', state: 'idle', terminal: true }],
    ]);
    const locked = store.freezeNow(live);
    assert.equal(locked.length, 2);
    assert.equal(store.isFrozen(), true);

    // Subsequent empty syncs must NOT alter the frozen snapshot even after dropGraceMs
    store.syncLive(new Map());
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(createSnapshotStore({ file: snapFile }).loadBoot().map((x) => x.id).sort(), ['s1', 's2']);

    // Unfreezing (e.g. if shutdown command failed) resumes normal expiration
    store.unfreeze();
    assert.equal(store.isFrozen(), false);
    store.syncLive(new Map());
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(createSnapshotStore({ file: snapFile }).loadBoot().length, 0);
  });

  it('snapshotPreview and freezeNow exclude sessions that were just closed and are only in drop grace', () => {
    const dir = tmpDir();
    const cwdA = path.join(dir, 'proj-a');
    fs.mkdirSync(cwdA);
    const snapFile = path.join(dir, 'session-snapshot.json');
    const store = createSnapshotStore({ file: snapFile, dropGraceMs: 15000 });

    const s1 = { id: 's1', provider: 'claude', cwd: cwdA, title: '保留', state: 'idle', terminal: true };
    const s2 = { id: 's2', provider: 'agy', cwd: cwdA, title: '刚关掉的', state: 'idle', terminal: true };
    store.syncLive(new Map([['s1', s1], ['s2', s2]]));
    // User closes s2 right before clicking rose dome
    store.syncLive(new Map([['s1', s1]]));

    // Background disk still keeps s2 for 15s shutdown fallback,
    // but rose dome preview & freezeNow must ONLY show and lock s1!
    const preview = store.snapshotPreview(new Map([['s1', s1]]));
    assert.deepEqual(preview.map((x) => x.id), ['s1']);
    const locked = store.freezeNow(new Map([['s1', s1]]));
    assert.deepEqual(locked.map((x) => x.id), ['s1']);
    assert.deepEqual(createSnapshotStore({ file: snapFile }).loadBoot().map((x) => x.id), ['s1']);
  });

  it('eliminates high-frequency disk writes when only volatile timestamps/steps change', () => {
    const dir = tmpDir();
    const cwdA = path.join(dir, 'proj-a');
    fs.mkdirSync(cwdA);
    const snapFile = path.join(dir, 'session-snapshot.json');
    let diskWrites = 0;
    const store = createSnapshotStore({
      file: snapFile,
      onDiskWrite: (f) => { if (f === snapFile) diskWrites++; },
    });

    // 200 rapid tool-call ticks updating `last`, `state`, and `steps` -> ONLY 1 disk write!
    for (let i = 0; i < 200; i++) {
      store.syncLive(new Map([
        ['agy:1', { id: 'agy:1', provider: 'agy', cwd: cwdA, title: '初始标题', state: i % 2 ? 'thinking' : 'reading', steps: i, last: 1_700_000_000_000 + i * 200 }],
      ]));
    }
    assert.equal(diskWrites, 1, 'volatile tool-step timestamps must never trigger repeated disk writes');

    // Actual metadata change (title updated) -> triggers exactly 1 more disk write
    store.syncLive(new Map([
      ['agy:1', { id: 'agy:1', provider: 'agy', cwd: cwdA, title: '生成后的正式标题', state: 'idle', steps: 201, last: 1_700_000_999_000 }],
    ]));
    assert.equal(diskWrites, 2);
  });

  it('recovers from BSOD NUL-filled primary file via .bak fallback and preserves unrestored queue across multiple boots', () => {
    const dir = tmpDir();
    const cwdA = path.join(dir, 'proj-a');
    fs.mkdirSync(cwdA);
    const snapFile = path.join(dir, 'session-snapshot.json');
    const store1 = createSnapshotStore({ file: snapFile });

    // Write 1 -> creates primary
    store1.syncLive(new Map([
      ['s-master', { id: 's-master', provider: 'claude', cwd: cwdA, title: '主控', state: 'idle' }],
      ['s-solo', { id: 's-solo', provider: 'agy', cwd: cwdA, title: '独立', state: 'idle' }],
    ]));
    // Write 2 -> copies previous healthy primary to .bak, then writes new primary
    store1.syncLive(new Map([
      ['s-master', { id: 's-master', provider: 'claude', cwd: cwdA, title: '主控', state: 'idle' }],
      ['s-solo', { id: 's-solo', provider: 'agy', cwd: cwdA, title: '独立', state: 'idle' }],
      ['s-worker', { id: 's-worker', provider: 'codex', cwd: cwdA, title: 'Worker', state: 'idle' }],
    ]));

    // Simulate NTFS BSOD: primary file becomes 4096 NUL bytes on reboot!
    fs.writeFileSync(snapFile, Buffer.alloc(4096, 0));

    // Boot 2: seamlessly falls back to .bak and moves items into persistent restore queue
    const store2 = createSnapshotStore({ file: snapFile });
    const recovered = store2.loadBoot();
    assert.deepEqual(recovered.map((x) => x.id).sort(), ['s-master', 's-solo']);

    // Boot 2 auto-launches ONLY a new worker (overwriting active `session-snapshot.json`), then pet restarts again!
    store2.syncLive(new Map([
      ['s-new-worker', { id: 's-new-worker', provider: 'agy', cwd: cwdA, title: '新Worker', state: 'idle' }],
    ]));

    // Boot 3: s-master and s-solo MUST STILL BE in the pending restore queue!
    const store3 = createSnapshotStore({ file: snapFile });
    const boot3Ids = store3.loadBoot().map((x) => x.id).sort();
    assert.ok(boot3Ids.includes('s-master'), 'unrestored s-master must survive across pet restarts');
    assert.ok(boot3Ids.includes('s-solo'), 'unrestored s-solo must survive across pet restarts');
  });

  it('salvages orphan dead-PID CLI registry files after BSOD, blocks cross-provider agy pollution, and respects dismissAll', () => {
    const fakeHome = tmpDir();
    const cwdA = path.join(fakeHome, 'work');
    fs.mkdirSync(cwdA);
    const snapFile = path.join(fakeHome, '.ametyping', 'session-snapshot.json');
    const agySessions = require('./agy-sessions');

    // agy-sessions must reject non-agy providers so Claude/Codex sessions never pollute it
    agySessions.remember({ id: '11111111-1111-4111-8111-111111111111', provider: 'claude', pid: 999991, cwd: cwdA }, fakeHome);
    assert.equal(agySessions.list(fakeHome).length, 0);

    // Plant a dead-PID Codex registry entry & a dead-PID Claude session record (no session-snapshot.json at all!)
    const codexDir = path.join(fakeHome, '.ametyping', 'codex-sessions');
    fs.mkdirSync(codexDir, { recursive: true });
    const cxUuid = '01a2b91a-6b58-7f20-a5f3-861ab7cd1bef';
    fs.writeFileSync(path.join(codexDir, `${cxUuid}.json`), JSON.stringify({
      id: cxUuid,
      pid: 999992,
      cwd: cwdA,
      title: '复核VVD交叉验证收尾',
      identity: '12345',
    }));
    const claudeDir = path.join(fakeHome, '.claude', 'sessions');
    fs.mkdirSync(claudeDir, { recursive: true });
    const clUuid = '22222222-2222-4222-8222-222222222222';
    fs.writeFileSync(path.join(claudeDir, '999993.json'), JSON.stringify({
      pid: 999993,
      sessionId: clUuid,
      cwd: cwdA,
      kind: 'interactive',
      entrypoint: 'cli',
      name: '等离子体仿真',
    }));

    const store1 = createSnapshotStore({
      file: snapFile,
      home: fakeHome,
      pidAlive: () => false,
    });
    const salvaged = store1.loadBoot();
    assert.deepEqual(salvaged.map((x) => x.id).sort(), [clUuid, `codex:${cxUuid}`]);

    // User clicks Dismiss -> subsequent reboot must NOT resurrect the dismissed orphan files
    store1.dismissAll();
    const store2 = createSnapshotStore({
      file: snapFile,
      home: fakeHome,
      pidAlive: () => false,
    });
    assert.equal(store2.loadBoot().length, 0);
  });
});

describe('main-gestures: free bubble panel drag above pet without moving pet', () => {
  it('moves bubble panel freely above pet body without dragging the pet window', async () => {
    const ipc = new Map();
    const ipcMain = { on: (ch, fn) => ipc.set(ch, fn) };
    let cursor = { x: 1000, y: 700 };
    const workArea = { x: 0, y: 0, width: 1920, height: 1040 };
    const screen = {
      getCursorScreenPoint: () => ({ ...cursor }),
      getDisplayMatching: () => ({ workArea }),
      getPrimaryDisplay: () => ({ workArea }),
    };

    const petBounds = { x: 1200, y: 680, width: 640, height: 360 };
    let petMovedCount = 0;
    const petWin = {
      isDestroyed: () => false,
      getBounds: () => ({ ...petBounds }),
      getPosition: () => [petBounds.x, petBounds.y],
      setBounds: (b) => { petMovedCount++; Object.assign(petBounds, b); },
      setPosition: (x, y) => { petMovedCount++; petBounds.x = x; petBounds.y = y; },
      webContents: { send: () => {} },
    };

    let bubbleBounds = { x: 900, y: 680, width: 680, height: 460 };
    let bubbleVisible = false;
    class FakeBrowserWindow {
      constructor(opts) {
        bubbleBounds = { x: opts.x || 900, y: opts.y || 680, width: opts.width, height: opts.height };
        this.webContents = { on: () => {}, send: () => {} };
      }
      isDestroyed() { return false; }
      isVisible() { return bubbleVisible; }
      show() { bubbleVisible = true; }
      hide() { bubbleVisible = false; }
      setAlwaysOnTop() {}
      moveTop() {}
      loadFile() {}
      on() {}
      getBounds() { return { ...bubbleBounds }; }
      setBounds(b) { Object.assign(bubbleBounds, b); }
    }

    const settings = { panelMode: 'pchan', alwaysOnTop: true, barMode: 'full', panelX: null, panelY: null };
    let saved = 0;
    const ui = createPanelAndGestures({
      app: { getPath: () => os.tmpdir() },
      BrowserWindow: FakeBrowserWindow,
      ipcMain,
      screen,
      settings,
      save: () => { saved++; },
      ART_W: () => 640,
      winSize: () => ({ width: 640, height: 360 }),
      setScale: () => {},
      buildMenu: () => {},
      bridge: { start: () => {} },
      getWin: () => petWin,
      getSessions: () => new Map(),
      getRestorableCount: () => ({ primary: 2, total: 2 }),
      onPushBubble: () => {},
    });

    ui.createBubble();
    // Even with 0 live sessions, restorable > 0 allows clicking rabbit to open panel
    ui.expandPanel();
    assert.equal(bubbleVisible, true);

    // Place bubble near bottom then drag it far ABOVE the pet window (y = 120, pet is at y = 680)
    bubbleBounds.x = 900;
    bubbleBounds.y = 650;
    cursor = { x: 1000, y: 660 };
    ipc.get('bubble-gesture')(null, 'drag-start');
    cursor = { x: 400, y: 120 }; // move left 600px, UP 540px
    await new Promise((r) => setTimeout(r, 30));
    ipc.get('bubble-gesture')(null, 'drag-end');

    assert.equal(petMovedCount, 0, 'dragging panel upward must never move the pet window');
    assert.equal(petBounds.y, 680);
    assert.equal(bubbleBounds.x, 300);
    assert.equal(bubbleBounds.y, 110);
    assert.equal(settings.panelX, 300);
    assert.equal(settings.panelY, 110);
    assert.ok(saved > 0);
  });
});

describe('mesh helpers: collectSessionRoles', () => {
  it('collects non-archived active project node roles filtered by machine', () => {
    const projects = [
      {
        id: 'p1',
        name: 'Proj 1',
        status: 'active',
        nodes: [
          { id: 'n1', role: 'master', machine: 'pc1', sessionId: 's1', alias: 'Master' },
          { id: 'n2', role: 'worker', machine: 'pc1', sessionId: 'codex:w1', alias: 'W1' },
          { id: 'n3', role: 'worker', machine: 'pc2', sessionId: 's3', alias: 'Remote' },
          { id: 'n4', role: 'worker', machine: 'pc1', sessionId: 's4', archived: true },
        ],
      },
      {
        id: 'p2',
        name: 'Done Proj',
        status: 'completed',
        nodes: [{ id: 'n5', role: 'master', machine: 'pc1', sessionId: 's5' }],
      },
    ];
    const roles = collectSessionRoles(projects, 'pc1');
    assert.equal(roles.length, 2);
    assert.deepEqual(roles.map((r) => [r.sessionId, r.role]), [['s1', 'master'], ['codex:w1', 'worker']]);
  });
});

if (process.platform === 'win32') {
  describe('bridge: OS kernel Process.Exited event-driven notification', () => {
    it('pushes exit event immediately when a watched process dies without disturbing sync calls', async () => {
      const { spawn } = require('child_process');
      const bridge = require('./bridge');
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { windowsHide: true });
      try {
        const exited = new Promise((resolve) => {
          const off = bridge.onExit((pid) => {
            if (pid === child.pid) {
              off();
              resolve(Date.now());
            }
          });
        });
        const ok = await bridge.watchExit(child.pid);
        assert.equal(ok, true);
        assert.equal(await bridge.alive(child.pid), true);

        const killedAt = Date.now();
        child.kill();
        const notifiedAt = await Promise.race([
          exited,
          new Promise((_, rej) => setTimeout(() => rej(new Error('exit event timed out')), 3000)),
        ]);
        const latencyMs = notifiedAt - killedAt;
        assert.ok(latencyMs < 1500, `expected fast kernel exit event, got ${latencyMs}ms`);
        // Sync bridge calls still work cleanly afterwards
        assert.equal(await bridge.alive(child.pid), false);
      } finally {
        try { child.kill(); } catch {}
        bridge.stop();
      }
    });
  });
}

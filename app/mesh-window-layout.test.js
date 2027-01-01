'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  classifyMeshRole,
  classifySessionRole,
  pickDisplays,
  computeGridSlots,
  chooseWorkerSlot,
  computeMasterLayers,
  chooseMasterLayer,
  shouldAutoRaise,
  createMeshWindowLayout,
} = require('./mesh-window-layout');

const THREE_SCREENS = [
  { deviceName: '\\\\.\\DISPLAY1', primary: false, workArea: { x: 2560, y: 189, w: 1920, h: 1080 } },
  { deviceName: '\\\\.\\DISPLAY2', primary: true, workArea: { x: 0, y: 0, w: 2560, h: 1440 } },
  { deviceName: '\\\\.\\DISPLAY3', primary: false, workArea: { x: -1080, y: -247, w: 1080, h: 1920 } },
];

describe('mesh-window-layout pure logic', () => {
  it('classifies mesh roles and ignores non-mesh launches', () => {
    assert.equal(classifyMeshRole(null), null);
    assert.equal(classifyMeshRole({}), null);
    assert.equal(classifyMeshRole({ AME_PROJECT_ID: 'proj_1', AME_NODE_ID: 'node_1', AME_NODE_ROLE: 'master' }), 'master');
    assert.equal(classifyMeshRole({ AME_PROJECT_ID: 'proj_1', AME_NODE_ID: 'node_1', AME_NODE_ROLE: 'MASTER' }), 'master');
    assert.equal(classifyMeshRole({ AME_PROJECT_ID: 'proj_1', AME_NODE_ID: 'node_2', AME_NODE_ROLE: 'worker' }), 'worker');
    assert.equal(classifyMeshRole({ AME_PROJECT_ID: 'proj_1', AME_NODE_ID: 'node_3', AME_NODE_ROLE: 'discuss' }), 'worker');
    assert.equal(classifyMeshRole({ AME_PROJECT_ID: 'proj_1', AME_NODE_ID: 'node_4' }), 'worker');

    assert.equal(classifySessionRole({ id: 's1' }), null);
    assert.equal(classifySessionRole({ id: 's2', mesh: { projectId: 'p1', nodeId: 'n1', role: 'master' } }), 'master');
    assert.equal(classifySessionRole({ id: 's3', mesh: { projectId: 'p1', nodeId: 'n2', role: 'worker' } }), 'worker');
  });

  it('auto-picks DISPLAY1 for workers and DISPLAY3 for masters, and safely skips on single monitor', () => {
    const picked = pickDisplays(THREE_SCREENS);
    assert.equal(picked.workerScreen.deviceName, '\\\\.\\DISPLAY1');
    assert.equal(picked.masterScreen.deviceName, '\\\\.\\DISPLAY3');

    const single = pickDisplays([THREE_SCREENS[1]]);
    assert.equal(single.workerScreen, null);
    assert.equal(single.masterScreen, null);

    const explicit = pickDisplays(THREE_SCREENS, {
      worker: { display: 'DISPLAY2' },
      master: { display: 'DISPLAY1' },
    });
    assert.equal(explicit.workerScreen.deviceName, '\\\\.\\DISPLAY2');
    assert.equal(explicit.masterScreen.deviceName, '\\\\.\\DISPLAY1');
  });

  it('splits DISPLAY1 into exact 960x540 2x2 grid slots', () => {
    const slots = computeGridSlots(THREE_SCREENS[0].workArea, 2, 2);
    assert.equal(slots.length, 4);
    assert.deepEqual(slots[0], { index: 0, row: 0, col: 0, x: 2560, y: 189, w: 960, h: 540 });
    assert.deepEqual(slots[1], { index: 1, row: 0, col: 1, x: 3520, y: 189, w: 960, h: 540 });
    assert.deepEqual(slots[2], { index: 2, row: 1, col: 0, x: 2560, y: 729, w: 960, h: 540 });
    assert.deepEqual(slots[3], { index: 3, row: 1, col: 1, x: 3520, y: 729, w: 960, h: 540 });
  });

  it('chooses empty slot first, then idle/non-active slot, then least-stacked slot', () => {
    const slots = computeGridSlots(THREE_SCREENS[0].workArea, 2, 2);
    const w0 = { hwnd: '100', dwm: { x: 2560, y: 189, w: 960, h: 540 } };
    const w1 = { hwnd: '101', dwm: { x: 3520, y: 189, w: 960, h: 540 } };
    const w2 = { hwnd: '102', dwm: { x: 2560, y: 729, w: 960, h: 540 } };
    const w3 = { hwnd: '103', dwm: { x: 3520, y: 729, w: 960, h: 540 } };

    // Slot 3 empty -> pick 3
    assert.equal(chooseWorkerSlot({ slots, windows: [w0, w1, w2] }).index, 3);

    // All 4 occupied, only slot 2 is idle -> pick 2
    const active = new Set(['100', '101', '103']);
    assert.equal(chooseWorkerSlot({ slots, windows: [w0, w1, w2, w3], activeHwnds: active }).index, 2);

    // All 4 active, slot 0 has 2 stacked -> pick least stacked + oldest
    const w0b = { hwnd: '104', dwm: { x: 2560, y: 189, w: 960, h: 540 } };
    active.add('102');
    const lastUsed = new Map([[0, 10], [1, 30], [2, 20], [3, 40]]);
    assert.equal(chooseWorkerSlot({ slots, windows: [w0, w0b, w1, w2, w3], activeHwnds: active, slotLastUsed: lastUsed }).index, 2);
  });

  it('cascades master layers on portrait DISPLAY3 without overlapping existing layers', () => {
    const area = THREE_SCREENS[2].workArea;
    const layers = computeMasterLayers(area, { heightRatio: 0.63, cascadeStep: 95, maxLayers: 3 });
    assert.equal(layers.length, 3);
    assert.equal(layers[0].x, -1080);
    assert.equal(layers[0].w, 1080);
    assert.equal(layers[0].y, -247);
    assert.equal(layers[1].y, -152);
    assert.equal(layers[2].y, -57);

    // Two existing manual terminals at top (-247) and second (-127) -> new master takes layer 2 (-57)
    const existing = [
      { hwnd: '201', dwm: { x: -1078, y: -247, w: 1078, h: 1280 } },
      { hwnd: '202', dwm: { x: -1080, y: -127, w: 1080, h: 1293 } },
    ];
    const picked = chooseMasterLayer({ workArea: area, windows: existing, cfg: { heightRatio: 0.63, cascadeStep: 95, maxLayers: 3 } });
    assert.equal(picked.index, 2);
    assert.equal(picked.y, -57);
  });

  it('only auto-raises active worker sessions after cooldown and never masters', () => {
    assert.equal(shouldAutoRaise({ role: 'worker', eventType: 'thinking', lastRaiseAt: 0, now: 10000 }), true);
    assert.equal(shouldAutoRaise({ role: 'worker', eventType: 'waiting', lastRaiseAt: 0, now: 10000 }), true);
    assert.equal(shouldAutoRaise({ role: 'worker', eventType: 'idle', lastRaiseAt: 0, now: 10000 }), false);
    assert.equal(shouldAutoRaise({ role: 'worker', eventType: 'done', lastRaiseAt: 0, now: 10000 }), false);
    assert.equal(shouldAutoRaise({ role: 'master', eventType: 'thinking', lastRaiseAt: 0, now: 10000 }), false);
    assert.equal(shouldAutoRaise({ role: 'worker', eventType: 'thinking', lastRaiseAt: 9000, now: 10000 }), false);
    assert.equal(shouldAutoRaise({ role: 'worker', eventType: 'thinking', lastRaiseAt: 7000, now: 10000 }), true);
  });
});

describe('createMeshWindowLayout controller', () => {
  it('places workers into DISPLAY1 2x2, masters into DISPLAY3 cascade, and raises only active workers', async () => {
    let clock = 10000;
    const placed = [];
    const raised = [];
    const liveWindows = [
      { hwnd: '9001', dwm: { x: 2560, y: 189, w: 960, h: 540 } },
      { hwnd: '9002', dwm: { x: 3520, y: 189, w: 960, h: 540 } },
      { hwnd: '9003', dwm: { x: 2560, y: 729, w: 960, h: 540 } },
    ];
    const pidHwnd = new Map([[111, '5001'], [222, '5002'], [333, '5003']]);

    const driver = {
      async inspectAndFind(pid) {
        return { hwnd: pidHwnd.get(pid) || '', screens: THREE_SCREENS, windows: liveWindows };
      },
      async placeWindow(hwnd, rect) {
        placed.push({ hwnd, rect });
        liveWindows.push({ hwnd, dwm: { ...rect } });
        return true;
      },
      async raiseWindow(hwnd, area) {
        raised.push({ hwnd, area });
        return 'ok';
      },
    };

    const sessions = new Map();
    const layout = createMeshWindowLayout({
      sessions,
      platform: 'win32',
      driver,
      readConfig: () => ({}),
      now: () => clock,
    });

    // Non-mesh launch is skipped
    const skip = await layout.onLaunched({ pid: 111, meshEnv: null });
    assert.equal(skip.skipped, true);
    assert.equal(placed.length, 0);

    // Worker launch fills empty slot 3 (bottom-right of DISPLAY1)
    const wRes = await layout.onLaunched({
      pid: 111,
      meshEnv: { AME_PROJECT_ID: 'p1', AME_NODE_ID: 'node_w1', AME_NODE_ROLE: 'worker' },
    });
    assert.equal(wRes.ok, true);
    assert.equal(wRes.role, 'worker');
    assert.equal(wRes.slot.index, 3);
    assert.equal(placed[0].hwnd, '5001');
    assert.deepEqual(placed[0].rect, { index: 3, row: 1, col: 1, x: 3520, y: 729, w: 960, h: 540 });

    // Master resume goes to DISPLAY3 portrait layer 0
    const mRes = await layout.onLaunched({
      pid: 222,
      resume: 'agy:master-1',
      meshEnv: { AME_PROJECT_ID: 'p1', AME_NODE_ID: 'node_m1', AME_NODE_ROLE: 'master' },
    });
    assert.equal(mRes.ok, true);
    assert.equal(mRes.role, 'master');
    assert.equal(mRes.slot.index, 0);
    assert.equal(placed[1].rect.x, -1080);
    assert.equal(placed[1].rect.y, -247);

    // Second master cascades down to layer 1
    const mRes2 = await layout.onLaunched({
      pid: 333,
      resume: 'agy:master-2',
      meshEnv: { AME_PROJECT_ID: 'p1', AME_NODE_ID: 'node_m2', AME_NODE_ROLE: 'master' },
    });
    assert.equal(mRes2.ok, true);
    assert.equal(mRes2.slot.index, 1);
    assert.equal(placed[2].rect.y, -152);

    // Master activity never auto-raises
    clock += 5000;
    const mAct = await layout.onSessionActivity({ id: 'agy:master-1', mesh: { projectId: 'p1', nodeId: 'node_m1', role: 'master' }, claudePid: 222 }, 'thinking');
    assert.equal(mAct.skipped, true);
    assert.equal(raised.length, 0);

    // Worker activity triggers auto-raise using cached nodeId -> hwnd without beacon lookup
    const wSess = { id: 'codex:w1', mesh: { projectId: 'p1', nodeId: 'node_w1', role: 'worker' }, claudePid: 9999 };
    const wAct = await layout.onSessionActivity(wSess, 'thinking');
    assert.equal(wAct.ok, true);
    assert.equal(raised.length, 1);
    assert.equal(raised[0].hwnd, '5001');
    assert.equal(raised[0].area.x, 2560);

    // Immediate second event hits cooldown
    clock += 500;
    const wCool = await layout.onSessionActivity(wSess, 'reading');
    assert.equal(wCool.skipped, true);
    assert.equal(raised.length, 1);

    // After cooldown expires, raises again
    clock += 3000;
    const wAct2 = await layout.onSessionActivity(wSess, 'waiting');
    assert.equal(wAct2.ok, true);
    assert.equal(raised.length, 2);
  });
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const createLayer = require('./touch-layer');

test('only the input child is clipped and it follows the pet', () => {
  let child;
  class Surface extends EventEmitter {
    constructor(opts) {
      super();
      this.webContents = new EventEmitter();
      if (opts) child = this;
    }
    loadURL() {}
    getBounds() { return { x: 30, y: 40, width: 500, height: 400 }; }
    setBounds(b) { this.bounds = b; }
    isDestroyed() { return false; }
    isVisible() { return !!this.visible; }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    setShape(s) { this.shape = s; }
    destroy() { this.emit('closed'); }
  }
  const parent = new Surface();
  parent.showInactive();
  const input = createLayer(parent, Surface);
  input.update([[1, 2, 3, 4]]);
  assert.equal(child.isVisible(), false);
  child.webContents.emit('did-finish-load');
  assert.equal(child.isVisible(), true);
  assert.deepEqual(child.shape, [{ x: 1, y: 2, width: 3, height: 4 }]);
  assert.equal(parent.shape, undefined);
  assert.ok(input.owns(child.webContents));
  assert.ok(!input.owns(parent.webContents));
  parent.emit('move');
  assert.deepEqual(child.bounds, parent.getBounds());
  input.hide();
  parent.emit('show');
  assert.equal(child.isVisible(), false);
  input.destroy();
  assert.deepEqual(parent.eventNames(), []);
});

test('the input surface captures touch and forwards local coordinates', () => {
  const handlers = {};
  let captured, sent;
  require('node:vm').runInNewContext(require('node:fs').readFileSync(require.resolve('./touch-preload'), 'utf8'), {
    window: { addEventListener(type, fn) { handlers[type] = fn; } },
    require: () => ({ ipcRenderer: { send(...args) { sent = args; } } }),
  });
  handlers.pointerdown({ target: { setPointerCapture(id) { captured = id; } },
    pointerId: 7, pointerType: 'touch', clientX: 45, clientY: 90 });
  assert.equal(captured, 7);
  assert.deepEqual(sent.slice(0, 2), ['touch-input', 'pointerdown']);
  assert.equal(sent[2].pointerType, 'touch');
  assert.equal(sent[2].clientX, 45);
  assert.equal(sent[2].clientY, 90);
});

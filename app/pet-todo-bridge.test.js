'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { createMeshBridge } = require('../remote/agent/mesh-bridge');
const { createTodos } = require('../remote/server/todos');

function postJson(port, urlPath, headers, body) {
  return new Promise((resolve, reject) => {
    const raw = Buffer.from(JSON.stringify(body || {}), 'utf8');
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': raw.length, ...headers },
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(buf || '{}') }); }
        catch { resolve({ status: res.statusCode, json: null }); }
      });
    });
    req.on('error', reject);
    req.end(raw);
  });
}

test('mesh-bridge /pet/todos proxies list, add, update, step, list-change and handles disconnect', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-pet-todos-'));
  const tokenFile = path.join(tmpDir, 'mesh-token-test');
  const todos = createTodos({ dataDir: tmpDir });
  let online = true;
  let bridge = null;

  // Simulate NAS server handling pet-todos-req identically to remote/server/server.js
  const sendJSON = (msg) => {
    if (msg.t !== 'pet-todos-req') return;
    setImmediate(() => {
      const op = msg.op || 'list';
      const data = msg.data || {};
      let resObj = { ok: true };
      if (op === 'add') resObj = todos.add(data);
      else if (op === 'update') resObj = todos.update(data);
      else if (op === 'delete') resObj = todos.remove(String(data.id || ''));
      else if (op === 'step') resObj = todos.step(data);
      else if (op === 'list-change') resObj = todos.changeList(data);
      bridge.onPetTodosRes({ t: 'pet-todos-res', rid: msg.rid, ...resObj, items: todos.list(), lists: todos.lists() });
    });
  };

  bridge = createMeshBridge({
    name: 'test-pc',
    controlEnabled: true,
    mcpEnabled: false,
    meshPort: 0,
    meshTokenFile: tokenFile,
    stateList: () => [],
    sendJSON,
    isOnline: () => online,
  });

  const srv = bridge.startMeshBridge();
  await new Promise((r) => srv.once('listening', r));
  await new Promise((r) => setTimeout(r, 30));
  const port = srv.address().port;
  const tokInfo = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
  const hdr = { 'x-ame-mesh': tokInfo.token };

  try {
    // Unauthorized rejected
    const unauth = await postJson(port, '/pet/todos', {}, { op: 'list' });
    assert.equal(unauth.status, 403);

    // 1. Add custom list
    const rList = await postJson(port, '/pet/todos', hdr, { op: 'list-change', data: { op: 'add', name: '科研推进' } });
    assert.equal(rList.status, 200);
    assert.equal(rList.json.ok, true);
    assert.equal(rList.json.lists.length, 2);
    const listId = rList.json.list.id;

    // 2. Add plan into custom list with due date & star
    const rAdd = await postJson(port, '/pet/todos', hdr, {
      op: 'add',
      data: { text: '复核 FEKO MLFMM 曲线', due: '2026-12-26', list: listId, star: true },
    });
    assert.equal(rAdd.json.ok, true);
    assert.equal(rAdd.json.items.length, 1);
    const planId = rAdd.json.item.id;
    assert.equal(rAdd.json.item.list, listId);
    assert.equal(rAdd.json.item.star, true);

    // 3. Add and complete a step under the plan
    const rStAdd = await postJson(port, '/pet/todos', hdr, { op: 'step', data: { id: planId, op: 'add', text: '导出对比图' } });
    assert.equal(rStAdd.json.ok, true);
    const sid = rStAdd.json.step.id;
    const rStDone = await postJson(port, '/pet/todos', hdr, { op: 'step', data: { id: planId, op: 'update', sid, done: true } });
    assert.equal(rStDone.json.ok, true);
    assert.equal(rStDone.json.items[0].steps[0].done, true);

    // 4. Mark plan completed
    const rDone = await postJson(port, '/pet/todos', hdr, { op: 'update', data: { id: planId, done: true } });
    assert.equal(rDone.json.ok, true);
    assert.equal(rDone.json.items[0].done, true);

    // 5. Offline returns graceful error
    online = false;
    const rOff = await postJson(port, '/pet/todos', hdr, { op: 'list' });
    assert.equal(rOff.json.ok, false);
    assert.match(rOff.json.msg, /群晖服务器/);
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('bar-decor exposes silhouette shadow helpers and inward right-front spell fan geometry', () => {
  const src = fs.readFileSync(path.join(__dirname, 'pet', 'bar-decor.js'), 'utf8');
  assert.match(src, /drawSilhouetteStandShadow/);
  assert.match(src, /drawSilhouetteFlatShadow/);
  assert.match(src, /drawPropRim/);
  assert.match(src, /const deckRot = -1\.04 \+ \(15 \* Math\.PI\) \/ 180/);
  assert.match(src, /const baseX = cx - spanX \* 0\.36/);

  const propsSrc = fs.readFileSync(path.join(__dirname, 'pet', 'bar-props.js'), 'utf8');
  assert.match(propsSrc, /rects\.plan_book\s*=/);
  assert.match(propsSrc, /'plan_book'/);
  assert.doesNotMatch(propsSrc, /reflect\s*:\s*true/);
});

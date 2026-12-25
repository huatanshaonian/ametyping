'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { createMeshBridge } = require('../remote/agent/mesh-bridge');
const { createTodos, splitPlanNote, joinPlanNote } = require('../remote/server/todos');
const { createNotes } = require('../remote/server/notes');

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

test('plan linked notes: lazy create, title preservation, conflict safety, keep note on plan delete, and bridge RPC', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-plan-notes-'));
  const tokenFile = path.join(tmpDir, 'mesh-token-notes');
  const notes = createNotes({ dataDir: tmpDir });
  const todos = createTodos({ dataDir: tmpDir, notes });
  let bridge = null;

  // Pure helper edge cases
  assert.deepEqual(splitPlanNote('计划标题\n\n第一行\n第二行', '计划标题'), { header: '计划标题', body: '第一行\n第二行' });
  assert.deepEqual(splitPlanNote('仅剩一行正文', '计划标题'), { header: '', body: '仅剩一行正文' });
  assert.equal(joinPlanNote('自定义标题', '要点A\n要点B', '原计划'), '自定义标题\n\n要点A\n要点B');

  const sendJSON = (msg) => {
    if (msg.t !== 'pet-todos-req') return;
    setImmediate(() => {
      const op = msg.op || 'list';
      const data = msg.data || {};
      let resObj = { ok: true };
      if (op === 'add') resObj = todos.add(data);
      else if (op === 'delete') resObj = todos.remove(String(data.id || ''));
      else if (op === 'note-get') resObj = todos.getNote(String(data.id || ''));
      else if (op === 'note-save') resObj = todos.saveNote(data);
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
    isOnline: () => true,
  });

  const srv = bridge.startMeshBridge();
  await new Promise((r) => srv.once('listening', r));
  await new Promise((r) => setTimeout(r, 30));
  const port = srv.address().port;
  const tokInfo = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
  const hdr = { 'x-ame-mesh': tokInfo.token };

  try {
    const rAdd = await postJson(port, '/pet/todos', hdr, { op: 'add', data: { text: '整理乘波体汇报 PPT' } });
    assert.equal(rAdd.json.ok, true);
    const planId = rAdd.json.item.id;
    assert.equal(rAdd.json.item.noteId, undefined);

    // 1. Blank save does NOT lazily create an empty note
    const rBlank = await postJson(port, '/pet/todos', hdr, { op: 'note-save', data: { id: planId, body: '   \n  ' } });
    assert.equal(rBlank.json.ok, true);
    assert.equal(rBlank.json.note, null);
    assert.equal(notes.list().length, 0);

    // 2. First non-empty save lazily creates a linked notepad entry with plan title as line 1
    const rSave1 = await postJson(port, '/pet/todos', hdr, { op: 'note-save', data: { id: planId, body: '重点对比 10 GHz 曲线\n补一页网格收敛表' } });
    assert.equal(rSave1.json.ok, true);
    assert.ok(rSave1.json.note && rSave1.json.note.id);
    const noteId = rSave1.json.note.id;
    assert.equal(notes.list().length, 1);
    const rawNote = notes.get(noteId);
    assert.equal(rawNote.title, '整理乘波体汇报 PPT');
    assert.equal(rawNote.text, '整理乘波体汇报 PPT\n\n重点对比 10 GHz 曲线\n补一页网格收敛表');

    // 3. Editing title directly in 记事本 is preserved on subsequent plan-note saves
    notes.save({ id: noteId, text: '乘波体组会笔记（改过标题）\n\n从记事本加的一行' });
    const rGet = await postJson(port, '/pet/todos', hdr, { op: 'note-get', data: { id: planId } });
    assert.equal(rGet.json.ok, true);
    assert.equal(rGet.json.note.header, '乘波体组会笔记（改过标题）');
    assert.equal(rGet.json.note.body, '从记事本加的一行');

    const rSave2 = await postJson(port, '/pet/todos', hdr, {
      op: 'note-save',
      data: { id: planId, body: '从记事本加的一行\n再补一条结论', base: rGet.json.note.updated },
    });
    assert.equal(rSave2.json.ok, true);
    assert.equal(notes.get(noteId).text, '乘波体组会笔记（改过标题）\n\n从记事本加的一行\n再补一条结论');

    // 4. Deleting the plan keeps the linked notepad entry intact
    const rDel = await postJson(port, '/pet/todos', hdr, { op: 'delete', data: { id: planId } });
    assert.equal(rDel.json.ok, true);
    assert.ok(notes.get(noteId));
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

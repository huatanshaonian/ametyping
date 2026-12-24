'use strict';
// 通知中心 (server/push/notices.js + push/index.js): every notification is kept whether a phone got it or not; a newer
// one with the same tag replaces it; what is over clears by itself (resolve / quiet), by hand one or all; the history
// survives a restart; approvals answered and contexts with room again resolve from push/events.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { createNotices } = require('../server/push/notices');
const { createPush } = require('../server/push');
const { createPushEvents } = require('../server/push/events');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ame-notices-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('notices: kept, replaced by tag, resolved, cleared, listed newest first, persisted', async () => {
  const dir = tmp(), file = path.join(dir, 'notices.json');
  const changes = [];
  const n = createNotices({ file, onChange: (c) => changes.push(c.active) });
  const a = n.add('infra', { title: 'A', body: 'a', tag: 'gpu-health-pc1', url: '/#infra?tab=compute' });
  const b = n.add('done', { title: 'B', tag: 'done-x' });
  n.add('mesh', { title: 'C' });                                   // no tag: never replaced or auto-cleared
  assert.equal(n.active(), 3);
  assert.equal(n.hasActive('gpu-health-pc1'), true);
  assert.equal(n.hasActive('no-such-tag'), false);
  assert.deepEqual(n.list().map((x) => x.title), ['C', 'B', 'A']);
  const b2 = n.add('done', { title: 'B2', tag: 'done-x' });         // same tag: the old one gives way
  assert.equal(n.list({ all: true }).find((x) => x.id === b.id).cleared.by, 'replaced');
  assert.equal(n.active(), 3);
  n.add('infra', { title: '恢复', tag: 'gpu-health-pc1', resolve: true });   // the trouble is over: both go to the history
  assert.equal(n.hasActive('gpu-health-pc1'), false);
  assert.equal(n.list({ all: true }).find((x) => x.id === a.id).cleared.by, 'auto');
  assert.equal(n.list({ all: true })[0].cleared.by, 'auto');
  assert.equal(n.active(), 2);
  assert.equal(n.resolve('done-x'), 1);
  assert.equal(n.list({ all: true }).find((x) => x.id === b2.id).cleared.by, 'auto');
  assert.equal(n.resolve('no-such-tag'), 0);
  assert.equal(n.clear({ all: true }), 1);
  assert.equal(n.active(), 0);
  assert.equal(n.list().length, 0);
  assert.equal(n.list({ all: true }).length, 5);
  assert.equal(changes[changes.length - 1], 0);
  n.flush();
  const again = createNotices({ file });
  assert.equal(again.list({ all: true }).length, 5);
  assert.equal(again.list({ all: true })[0].title, '恢复');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('push.notify: kept without any device, with what happened per phone; test ones are not', async () => {
  const dir = tmp();
  const seen = [];
  const push = createPush({ dataDir: dir, request: async () => { throw new Error('no network in this test'); }, onNotices: (c) => seen.push(c.active) });
  await push.notify('mesh', { title: '看门狗', body: '停滞', tag: 'wd-1', url: '/#proj=p1' });
  let items = push.notices.list();
  assert.equal(items.length, 1);
  assert.deepEqual([items[0].kind, items[0].url, items[0].sent, items[0].of, items[0].skipped], ['mesh', '/#proj=p1', 0, 0, 0]);
  assert.ok(seen.length >= 1);

  // a phone whose Windose page is on screen: skipped, still in the 通知中心
  const ep = 'https://fcm.googleapis.com/fcm/send/abc';
  const sub = { endpoint: ep, keys: { p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth: 'tBHItJI5svbpez7KI4CCXg' } };
  const reqs = [];
  const json = (res, code, obj) => { res.code = code; res.body = obj; };
  const call = async (method, url, body) => {
    const res = {};
    const handled = await push.handle({ method, url }, res, url.split('?')[0], '127.0.0.1', json, async () => JSON.stringify(body || {}));
    reqs.push(handled);
    return res.body;
  };
  assert.equal((await call('POST', '/api/push/subscribe', { sub, name: '手机' })).ok, true);
  push.here(ep, true);
  await push.notify('approval', { title: '需要确认', tag: 'perm-1', url: '/#s=a%7Cb' });
  items = push.notices.list();
  assert.equal(items[0].title, '需要确认');
  assert.deepEqual([items[0].of, items[0].skipped], [0, 1]);

  // quiet resolve: nothing sent, it leaves the 通知中心
  const r = await push.notify('mesh', { tag: 'perm-1', resolve: true, quiet: true });
  assert.deepEqual(r, { sent: 0, of: 0 });
  assert.equal(push.notices.list().length, 1);
  assert.equal(push.notices.list({ all: true }).find((x) => x.tag === 'perm-1').cleared.by, 'auto');

  // the test button is about devices, not kept
  await call('POST', '/api/push/test', {});
  assert.equal(push.notices.list({ all: true }).length, 2);

  // the web API
  const now = await call('GET', '/api/push/notices');
  assert.equal(now.active, 1);
  assert.equal(now.items.length, 1);
  const all = await call('GET', '/api/push/notices?all=1');
  assert.equal(all.items.length, 2);
  assert.deepEqual(await call('POST', '/api/push/clear', { id: now.items[0].id }), { ok: true, cleared: 1 });
  assert.equal((await call('GET', '/api/push/notices')).active, 0);
  await push.notify('done', { title: 'x' }); await push.notify('done', { title: 'y' });
  assert.deepEqual(await call('POST', '/api/push/clear', { all: true }), { ok: true, cleared: 2 });
  assert.ok(reqs.every(Boolean));
  push.notices.flush();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('events: an answered approval and a context with room again resolve their notices', async () => {
  const sent = [], resolved = [];
  const ev = createPushEvents({ push: { notify: (kind, msg) => sent.push({ kind, msg }), resolve: (tag) => resolved.push(tag) }, permGraceMs: 0 });
  const perm = { id: 'p9', tool: 'Bash', input: JSON.stringify({ command: 'rm -rf build' }) };
  ev.sessions('pc1', [{ id: 's1', label: 'S', state: 'waiting', perms: [perm], lines: [] }], true);
  assert.equal(sent.length, 1);
  // a report that cannot show cards (no control) says nothing about it
  ev.sessions('pc1', [{ id: 's1', label: 'S', state: 'thinking', perms: [], lines: [] }], false);
  assert.deepEqual(resolved, []);
  // another machine's report says nothing about it either
  ev.sessions('pc2', [], true);
  assert.deepEqual(resolved, []);
  ev.sessions('pc1', [{ id: 's1', label: 'S', state: 'thinking', perms: [], lines: [] }], true);
  assert.deepEqual(resolved, ['perm-p9']);
  ev.sessions('pc1', [{ id: 's1', label: 'S', state: 'thinking', perms: [], lines: [] }], true);
  assert.deepEqual(resolved, ['perm-p9']);                         // once

  ev.ctx('pc1', 's1', { win: 200000, used: 165000 }, 'S');          // low: told
  assert.equal(sent[sent.length - 1].kind, 'ctx');
  ev.ctx('pc1', 's1', { win: 200000, used: 20000 }, 'S');           // compacted: room again
  assert.deepEqual(resolved, ['perm-p9', 'ctx-pc1|s1']);
  ev.ctx('pc1', 's1', { win: 200000, used: 20000 }, 'S');
  assert.equal(resolved.length, 2);

  // a push without resolve (older stand-ins) still works
  const ev2 = createPushEvents({ push: { notify: () => {} }, permGraceMs: 0 });
  ev2.sessions('pc1', [{ id: 's1', label: 'S', state: 'waiting', perms: [perm], lines: [] }], true);
  ev2.sessions('pc1', [{ id: 's1', label: 'S', state: 'idle', perms: [], lines: [] }], true);
  await sleep(1);
});

'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const { createStore } = require('../server/store');

describe('dashboard live-first sorting & internal/probe test session filtering', () => {
  it('dash-sort keeps live & actionable sessions above old pinned history and sorts buckets by live heat', async () => {
    const mod = await import(pathToFileURL(path.join(__dirname, '../public/js/apps/dash-sort.js')).href);
    const { compareSessions, bucketMetrics, compareBuckets } = mod;
    const onlineM = { machine: 'huatanshaonian', online: true };
    const offlineM = { machine: 'remote3080', online: false };

    const items = [
      { m: onlineM, mk: { pinned: true }, s: { id: 'old-pin-hist', state: 'history', last: 9000 } },
      { m: onlineM, mk: {}, s: { id: 'live-idle', state: 'idle', last: 5000 } },
      { m: onlineM, mk: { pinned: true }, s: { id: 'live-pin-idle', state: 'idle', last: 4000 } },
      { m: onlineM, mk: {}, s: { id: 'live-working', state: 'thinking', last: 3000 } },
      { m: onlineM, mk: {}, s: { id: 'live-reply', state: 'waiting', asking: false, last: 2000 } },
      { m: onlineM, mk: {}, s: { id: 'live-perm', state: 'waiting', asking: true, perms: [{ id: 'p1' }], last: 1000 } },
      { m: offlineM, mk: { pinned: true }, s: { id: 'offline-pin', state: 'thinking', last: 9500 } },
    ];
    const sorted = [...items].sort(compareSessions);
    assert.deepEqual(sorted.map((x) => x.s.id), [
      'live-perm',
      'live-reply',
      'live-working',
      'live-pin-idle',
      'live-idle',
      'offline-pin',
      'old-pin-hist',
    ]);

    // Bucket sorting: live waiting folder > live working project > live idle project > old history group
    const bOld = { name: 'MIS-01', ...bucketMetrics([items[0]]) };
    const bIdle = { name: 'VVD', ...bucketMetrics([items[1]]) };
    const bWork = { name: 'AmeTyping', ...bucketMetrics([items[3], items[0]]) };
    const bWait = { name: 'plasma', ...bucketMetrics([items[4]]) };
    const bSorted = [bOld, bIdle, bWork, bWait].sort(compareBuckets);
    assert.deepEqual(bSorted.map((b) => b.name), ['plasma', 'AmeTyping', 'VVD', 'MIS-01']);
  });

  it('store.isInternal filters prefixed memory-verify, OK-probe tests, and empty shell sessions while keeping real chats', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-store-int-'));
    try {
      const store = createStore(dir);
      const t = Date.now();
      // 1. Prefixed memory verifier (/plan and <USER_REQUEST> wrapped)
      store.accept('dell97', { id: 'agy:mem1', from: 0, to: 10, project: 'ametyping', recs: [{ role: 'user', text: '/plan 你是只读的「记忆核查员」。核对记忆', t }] });
      store.accept('dell97', { id: 'agy:mem2', from: 0, to: 10, project: 'dell', recs: [{ role: 'user', text: '<USER_REQUEST>\n/plan 你是只读的「记忆核查员」，现在运行在机器 dell97 上。', t }] });
      // 2. OK probe tests & bare /model probe
      store.accept('dell97', { id: 'agy:ok1', from: 0, to: 10, project: 'dell', recs: [{ role: 'user', text: '/plan Reply with exactly: OK', t }] });
      store.accept('dell211', { id: 'codex:ok2', from: 0, to: 10, project: 'TOP', recs: [{ role: 'user', text: 'reply ONLY the word OK', t }] });
      store.accept('dell211', { id: 'codex:ok3', from: 0, to: 10, project: 'TOP', recs: [{ role: 'user', text: 'Line 1\nLine 2\nReply ok only', t }] });
      store.accept('dell97', { id: 'c:mod1', from: 0, to: 10, project: 'dell', recs: [{ role: 'user', text: '/model', t }] });
      // 3. Empty shell (no title, only mode/ctx record, zero user/assistant text)
      store.accept('dell97', { id: 'agy:empty1', from: 0, to: 10, project: 'dell', recs: [{ role: 'mode', text: 'auto', t }] });
      // 4. Normal user conversation
      store.accept('huatanshaonian', { id: 'agy:real1', from: 0, to: 10, project: 'ametyping', title: '修复看板排序', recs: [{ role: 'user', text: '看看糖糖看板排序为什么不对', t }] });
      store.flush();

      assert.equal(store.isInternal('dell97', 'agy:mem1'), true);
      assert.equal(store.isInternal('dell97', 'agy:mem2'), true);
      assert.equal(store.isInternal('dell97', 'agy:ok1'), true);
      assert.equal(store.isInternal('dell211', 'codex:ok2'), true);
      assert.equal(store.isInternal('dell211', 'codex:ok3'), true);
      assert.equal(store.isInternal('dell97', 'c:mod1'), true);
      assert.equal(store.isInternal('dell97', 'agy:empty1'), true);
      assert.equal(store.isInternal('huatanshaonian', 'agy:real1'), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

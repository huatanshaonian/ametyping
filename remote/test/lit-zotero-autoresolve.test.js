'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { entries } = require('../server/literature/zotero/webdav');
const { ADDON_ID, buildXpiBuffer, installToProfile } = require('../deploy/nas/zotero/autoresolve/build-xpi');

test('build-xpi creates valid XPI and idempotently installs sideload prefs in user.js', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-zot-xpi-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const buf = buildXpiBuffer();
  const names = entries(buf).map((e) => e.name).sort();
  assert.deepEqual(names, ['bootstrap.js', 'manifest.json']);

  const res = installToProfile(tmp);
  assert.ok(fs.existsSync(res.xpiPath));
  assert.ok(res.xpiPath.endsWith(`${ADDON_ID}.xpi`));
  // Second run must stay idempotent without duplicating lines
  installToProfile(tmp);
  const userJs = fs.readFileSync(res.userJsPath, 'utf8');
  assert.equal((userJs.match(/autoDisableScopes/g) || []).length, 1);
  assert.equal((userJs.match(/startupScanScopes/g) || []).length, 1);
});

test('autoresolve bootstrap resolves multi-page conflicts via event listener without polling', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-zot-merge-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const listeners = new Set();
  const logs = [];
  global.Zotero = {
    initializationPromise: Promise.resolve(),
    DataDirectory: { dir: tmp },
    debug: (m) => logs.push(m),
  };
  global.PathUtils = { join: (...a) => path.join(...a) };
  global.IOUtils = {
    writeUTF8: async (p, text) => { fs.appendFileSync(p, text, 'utf8'); },
  };
  global.Services = {
    wm: {
      addListener: (l) => listeners.add(l),
      removeListener: (l) => listeners.delete(l),
      getEnumerator: () => ({ hasMoreElements: () => false, getNext: () => null }),
    },
  };
  t.after(() => {
    delete global.Zotero;
    delete global.PathUtils;
    delete global.IOUtils;
    delete global.Services;
  });

  const addon = require('../deploy/nas/zotero/autoresolve/bootstrap');
  await addon.startup();
  assert.equal(listeners.size, 1);

  // Simulate a 2-conflict wizard:
  // Page 1: filename conflict (NAS DOI name vs desktop renamed PDF) -> should pick remote (rightPane)
  // Page 2: remote deleted, local still exists -> should pick local (leftPane) and finish
  const conflicts = [
    {
      left: { key: '649ZM7ZJ', itemType: 'attachment', filename: '10.1090_mcom_3307.pdf' },
      right: { key: '649ZM7ZJ', itemType: 'attachment', filename: 'Bécache 等 - 2018 - On the analysis.pdf' },
    },
    {
      left: { key: 'KEEPME01', itemType: 'journalArticle', title: 'Keep local paper' },
      right: { key: 'KEEPME01', deleted: true },
    },
  ];
  let idx = 0;
  const picks = [];
  let finished = false;
  const page = { next: 'page-id' };
  const mg = {
    leftPane: { id: 'left-pane' },
    rightPane: { id: 'right-pane' },
    data: conflicts[0],
    choosePane(p) { picks.push(p.id); },
  };
  const wiz = {
    getButton(kind) {
      if (kind === 'next') {
        return {
          click() {
            idx++;
            mg.data = conflicts[idx];
            if (idx === conflicts.length - 1) page.next = '';
          },
        };
      }
      if (kind === 'finish') {
        return { click() { finished = true; } };
      }
      return null;
    },
  };

  const domWin = {
    closed: false,
    location: { href: addon.MERGE_URI },
    document: {
      readyState: 'complete',
      documentURI: addon.MERGE_URI,
      getElementById: (id) => (id === 'merge-window' ? wiz : null),
      querySelector: (sel) => (sel === 'wizardpage' ? page : sel === 'merge-group' ? mg : null),
    },
    setTimeout: (fn) => setImmediate(fn),
  };

  // Trigger via onOpenWindow event (no polling)
  for (const l of listeners) l.onOpenWindow({ docShell: { domWindow: domWin } });
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(finished, true);
  assert.deepEqual(picks, ['right-pane', 'left-pane']);
  const auditLines = fs.readFileSync(path.join(tmp, 'auto-merge.log'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(auditLines.length, 2);
  assert.equal(auditLines[0].chosen, 'remote');
  assert.equal(auditLines[0].key, '649ZM7ZJ');
  assert.equal(auditLines[1].chosen, 'local-keep-undeleted');

  addon.shutdown();
  assert.equal(listeners.size, 0);
});

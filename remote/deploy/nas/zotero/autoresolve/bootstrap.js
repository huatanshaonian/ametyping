/* global Zotero, Services, PathUtils, IOUtils */
'use strict';

const MERGE_URI = 'chrome://zotero/content/merge.xhtml';
let windowListener = null;

async function appendAuditLog(entry) {
  try {
    if (typeof Zotero === 'undefined' || !Zotero.DataDirectory || !Zotero.DataDirectory.dir) return;
    const logPath = PathUtils.join(Zotero.DataDirectory.dir, 'auto-merge.log');
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n';
    await IOUtils.writeUTF8(logPath, line, { mode: 'appendOrCreate' });
  } catch (e) {
    try { Zotero.debug('[windose-autoresolve] log write failed: ' + e); } catch {}
  }
}

function summarizeSide(side) {
  if (!side) return {};
  if (side.deleted) return { deleted: true };
  return {
    key: side.key || '',
    version: side.version || 0,
    itemType: side.itemType || '',
    filename: side.filename || '',
    title: String(side.title || '').slice(0, 80),
    dateModified: side.dateModified || '',
  };
}

function attachToMergeWindow(domWin) {
  let tries = 0;
  let handledPages = 0;

  const step = () => {
    try {
      if (!domWin || domWin.closed) return;
      const doc = domWin.document;
      if (!doc) return;
      const loc = String((domWin.location && domWin.location.href) || doc.documentURI || '');
      if (!loc.startsWith(MERGE_URI)) return;

      const wiz = doc.getElementById('merge-window');
      const page = doc.querySelector('wizardpage');
      const mg = doc.querySelector('merge-group');

      if (!wiz || !page || !mg || !mg.data || !mg.leftPane || !mg.rightPane) {
        if (++tries <= 30) domWin.setTimeout(step, 100);
        return;
      }

      if (++handledPages > 500) {
        Zotero.debug('[windose-autoresolve] safety stop after 500 conflicts');
        return;
      }

      const left = mg.data.left || {};
      const right = mg.data.right || {};
      let chosen = 'remote';
      // Prefer the remote version (e.g. desktop Zotero's auto-renamed PDF or user edits),
      // except when remote deleted an item that still exists locally.
      if (right.deleted && !left.deleted) {
        mg.choosePane(mg.leftPane);
        chosen = 'local-keep-undeleted';
      } else {
        mg.choosePane(mg.rightPane);
        chosen = 'remote';
      }

      appendAuditLog({
        action: 'auto-resolve',
        page: handledPages,
        chosen,
        key: right.key || left.key || '',
        parentItem: right.parentItem || left.parentItem || '',
        left: summarizeSide(left),
        right: summarizeSide(right),
      });

      const isLast = !page.next;
      if (isLast) {
        const finishBtn = wiz.getButton('finish');
        if (finishBtn) finishBtn.click();
      } else {
        const nextBtn = wiz.getButton('next');
        if (nextBtn) {
          nextBtn.click();
          domWin.setTimeout(step, 60);
        }
      }
    } catch (e) {
      try { Zotero.debug('[windose-autoresolve] step error: ' + e); } catch {}
    }
  };

  domWin.setTimeout(step, 120);
}

function inspectWindow(domWin) {
  if (!domWin) return;
  const check = () => {
    try {
      const loc = String((domWin.location && domWin.location.href) || (domWin.document && domWin.document.documentURI) || '');
      if (loc.startsWith(MERGE_URI)) attachToMergeWindow(domWin);
    } catch {}
  };
  if (domWin.document && domWin.document.readyState === 'complete') {
    check();
  } else {
    domWin.addEventListener('load', check, { once: true });
  }
}

function install() {}

async function startup() {
  if (typeof Zotero !== 'undefined' && Zotero.initializationPromise) {
    await Zotero.initializationPromise;
  }

  windowListener = {
    onOpenWindow(xulWin) {
      try {
        const domWin = xulWin.docShell && xulWin.docShell.domWindow;
        inspectWindow(domWin);
      } catch {}
    },
    onCloseWindow() {},
    onWindowTitleChange() {},
  };

  Services.wm.addListener(windowListener);

  // Also check any windows already open when the extension starts
  const wins = Services.wm.getEnumerator(null);
  while (wins.hasMoreElements()) {
    try {
      inspectWindow(wins.getNext());
    } catch {}
  }
}

function onMainWindowLoad() {}
function onMainWindowUnload() {}

function shutdown() {
  if (windowListener && typeof Services !== 'undefined' && Services.wm) {
    try { Services.wm.removeListener(windowListener); } catch {}
    windowListener = null;
  }
}

function uninstall() {}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { startup, shutdown, attachToMergeWindow, inspectWindow, MERGE_URI };
}

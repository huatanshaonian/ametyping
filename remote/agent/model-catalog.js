// The models each coding agent on this computer offers its account right now, reported to the server so the model
// pools can follow new releases (mesh-model-catalog.js on the server):
//   codex: ~/.codex/models_cache.json (what Codex itself lists; hidden entries left out)
//   agy:   `agy models` (fetched over the network by agy, so at most every few hours)
// Claude Code is not listed: the pools use its `opus` / `sonnet` aliases, which always mean the newest one.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { quietAgyEnv } = require('./agy-quota');

const ID =/^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;
const AGY_EVERY_MS = 6 * 3600e3;

function codexModels(home = os.homedir(), env = process.env) {
  try {
    const file = path.join(env.CODEX_HOME || path.join(home, '.codex'), 'models_cache.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return (j.models || []).filter((m) => m && ID.test(m.slug || '') && m.visibility !== 'hide').map((m) => m.slug).slice(0, 200);
  } catch { return null; }
}

// `agy models` prints "<id>\t<label>" per line after a "Fetching…" banner.
function parseAgyModels(out) {
  const ids = [];
  for (const line of String(out || '').split(/\r?\n/)) {
    const id = line.split('\t')[0].trim();
    if (line.includes('\t') && ID.test(id)) ids.push(id);
  }
  return ids.slice(0, 200);
}

function createModelCatalog({ send, harness, home = os.homedir(), env = process.env, now = () => Date.now(), log = () => {} }) {
  let agy = null, agyAt = 0, agyBusy = false, lastSig = '';

  async function refreshAgy(force = false) {
    if (agyBusy || (!force && agy && now() - agyAt < AGY_EVERY_MS)) return;
    const bin = harness && typeof harness.find === 'function' ? harness.find('agy') : '';
    if (!bin) { agy = null; return; }
    agyBusy = true;
    try {
      const { execFile } = require('child_process');
      const proxy = typeof harness.proxyFor === 'function' ? harness.proxyFor('agy') : '';
      const childEnv = quietAgyEnv(typeof harness.childEnv === 'function' ? harness.childEnv(proxy) : env);
      const out = await new Promise((resolve) => execFile(bin, ['models'], { windowsHide: true, timeout: 60e3, env: childEnv, maxBuffer: 4e6 },
        (e, stdout) => resolve(e ? '' : String(stdout || ''))));
      const ids = parseAgyModels(out);
      if (ids.length) { agy = ids; agyAt = now(); }
    } catch (e) { log('agy 模型清单读取失败：' + e.message); } finally { agyBusy = false; }
  }

  // Sends only when the lists changed since the last report on this connection (force: on (re)connect).
  async function report(force = false) {
    if (force) lastSig = '';
    await refreshAgy();
    const models = {};
    const codex = codexModels(home, env);
    if (codex && codex.length) models.codex = codex;
    if (agy && agy.length) models.agy = agy;
    const sig = JSON.stringify(models);
    if (!Object.keys(models).length || sig === lastSig) return false;
    lastSig = sig;
    send({ t: 'model-catalog', models, at: now() });
    return true;
  }

  return { report, refreshAgy };
}

module.exports = { createModelCatalog, codexModels, parseAgyModels };

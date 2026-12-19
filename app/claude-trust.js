// Pre-accept Claude Code's "Do you trust this folder?" prompt for a folder an AmeMesh worker is launched in.
// The launcher also answers the prompt on screen (remote-control.js answerTrust), but that cannot work when the
// window is too short to show the choices ("To trust this folder, first make the window taller"): the session then
// never starts and the node stays "spawning". Only mesh launches call this: their folder has already passed the
// project's workspace check on the server. Only `projects[<folder>].hasTrustDialogAccepted` is added; nothing else
// in ~/.claude.json is changed, and a folder already listed as trusted is left as it is.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

function sameDirKey(a, b, platform) {
  const norm = (p) => {
    const s = String(p || '').replace(/[\\/]+/g, '/').replace(/\/+$/, '');
    return platform === 'win32' ? s.toLowerCase() : s;
  };
  return norm(a) === norm(b);
}

function claudeConfigPath({ home = os.homedir() } = {}) {
  return path.join(process.env.CLAUDE_CONFIG_DIR || home, '.claude.json');
}

// -> { ok, changed, key, msg }
function ensureClaudeTrust(cwd, { home = os.homedir(), file = '', platform = process.platform } = {}) {
  const target = file || claudeConfigPath({ home });
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const key = pathMod.resolve(String(cwd || ''));
  if (!cwd || !key) return { ok: false, changed: false, key: '', msg: '没有目录' };
  let raw;
  try {
    raw = fs.readFileSync(target, 'utf8');
  } catch {
    return { ok: false, changed: false, key, msg: '找不到 ~/.claude.json' };
  }
  let cfg;
  try {
    cfg = JSON.parse(raw);
  } catch {
    return { ok: false, changed: false, key, msg: '~/.claude.json 不是有效的 JSON，未改动' };
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { ok: false, changed: false, key, msg: '~/.claude.json 格式不对，未改动' };
  const projects = cfg.projects && typeof cfg.projects === 'object' && !Array.isArray(cfg.projects) ? cfg.projects : null;
  if (projects) {
    const hit = Object.keys(projects).find((k) => sameDirKey(k, key, platform) && projects[k] && projects[k].hasTrustDialogAccepted === true);
    if (hit) return { ok: true, changed: false, key: hit, msg: '已信任' };
  }
  const nextProjects = projects || {};
  const existingKey = Object.keys(nextProjects).find((k) => sameDirKey(k, key, platform));
  const useKey = existingKey || key;
  const entry = nextProjects[useKey] && typeof nextProjects[useKey] === 'object' ? nextProjects[useKey] : {};
  nextProjects[useKey] = { ...entry, hasTrustDialogAccepted: true };
  cfg.projects = nextProjects;
  const tmp = `${target}.ame-trust-${process.pid}-${Date.now()}.tmp`;
  try {
    // Re-read right before writing: Claude Code may have saved the file since; never write back an older copy.
    if (fs.readFileSync(target, 'utf8') !== raw) return { ok: false, changed: false, key: useKey, msg: '~/.claude.json 刚被改动，本次未写入' };
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    return { ok: false, changed: false, key: useKey, msg: '写入 ~/.claude.json 失败：' + (e && e.message ? e.message : e) };
  }
  return { ok: true, changed: true, key: useKey, msg: '已为该目录预先确认信任' };
}

module.exports = { ensureClaudeTrust, claudeConfigPath, sameDirKey };

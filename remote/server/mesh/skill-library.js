'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { checkDir, checkName, statSafe, scan, digest, receiver } = require('../../agent/skill-package');

// The upload endpoint is confined to the user library. In-tree Skills remain
// under revision control, even when the panel has overridden their Markdown.
function createSkillLibrary({ dataDir, builtinSkillsDirs, userSkillsDir, audit = () => {} }) {
  function roots(name) {
    checkName(name);
    const found = [];
    for (const base of [...builtinSkillsDirs, userSkillsDir]) {
      if (found.length && base !== userSkillsDir) continue;
      const dir = path.join(base, name);
      if (checkDir(base) && checkDir(dir) && statSafe(path.join(dir, 'SKILL.md'))?.isFile()) found.push(dir);
    }
    return found;
  }
  function read(name) {
    const dirs = roots(name);
    return dirs.length ? scan(name, ...dirs) : null;
  }

  function install(name, files, contents, replace) {
    const target = path.join(userSkillsDir, name);
    checkDir(userSkillsDir);
    fs.mkdirSync(userSkillsDir, { recursive: true, mode: 0o700 });
    if (!replace && statSafe(target)) throw new Error('目标目录已存在，未覆盖');
    const stage = fs.mkdtempSync(path.join(userSkillsDir, '.upload-'));
    let backup;
    try {
      for (const f of files) {
        const dest = path.join(stage, f.path);
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
        fs.writeFileSync(dest, contents.get(f.path), { flag: 'wx', mode: 0o600 });
      }
      if (replace) {
        const dir = path.join(dataDir, 'mesh-skill-backups');
        checkDir(dir);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        backup = path.join(dir, name + '-' + Date.now() + '-' + crypto.randomUUID());
        fs.renameSync(target, backup);
      }
      try { fs.renameSync(stage, target); }
      catch (e) {
        if (backup) fs.renameSync(backup, target);
        throw e;
      }
    } finally { fs.rmSync(stage, { recursive: true, force: true }); }
  }

  const sessions = new WeakMap();
  function upload(machine, ws, input) {
    if (!ws.fleet?.control) return { ok: false, msg: '上传 Skill 需要已开启远程控制的设备' };
    if (!sessions.has(ws)) sessions.set(ws, receiver((d, files) => {
      const name = d.name, dirs = roots(name);
      const current = dirs.length ? scan(name, ...dirs) : null;
      const hash = digest(JSON.stringify(files));
      const previous = new Map(current?.files.map((f, i) => [f.path, { ...f, bytes: current.contents[i] }]));
      const need = files.map((_, i) => i).filter((i) => previous.get(files[i].path)?.hash !== files[i].hash);
      const paths = new Set(files.map((f) => f.path));
      const info = { name, hash, currentHash: current?.hash || '', fileCount: files.length,
        changed: need.map((i) => files[i].path), removed: [...previous.keys()].filter((p) => !paths.has(p)) };
      const builtin = dirs.some((dir) => path.dirname(dir) !== userSkillsDir);
      if (d.preview === true) return { ok: true, ...info, builtin, preview: true };
      if (builtin) return { ok: false, ...info, msg: 'MCP 不覆盖仓库内置 Skill，请使用新名称' };
      if (hash === current?.hash) return { ok: true, ...info, unchanged: true };
      if ((d.expectedHash ?? '') !== info.currentHash)
        return { ok: false, ...info, msg: '同名 Skill 已存在或版本已变化，请核对差异后传 expectedHash' };
      return { need, commit(received) {
        if ((read(name)?.hash || '') !== info.currentHash) throw new Error('上传期间 Skill 已变化，请重新预览');
        for (const f of files) if (!received.has(f.path)) received.set(f.path, previous.get(f.path).bytes);
        install(name, files, received, !!current);
        audit('mesh-skill-upload', machine, name, info.currentHash + ' -> ' + hash);
        return { ok: true, ...info, msg: '已入库，可从 Skill 管理面板下发' };
      } };
    }));
    return sessions.get(ws)(input);
  }
  return { read, upload };
}

module.exports = { createSkillLibrary };

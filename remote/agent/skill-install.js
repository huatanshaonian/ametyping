'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { receiver, digest, checkDir, statSafe, pack, checkName, checkPath } = require('./skill-package');

function inspect(root, name, file) {
  const dir = path.join(root, name);
  checkDir(root);
  checkDir(dir);
  let target = dir;
  const parts = file.path.split('/');
  for (const part of parts.slice(0, -1)) {
    target = path.join(target, part);
    checkDir(target);
  }
  target = path.join(target, parts.at(-1));
  const st = statSafe(target);
  if (st && (!st.isFile() || st.nlink > 1)) throw new Error('拒绝覆盖特殊文件: ' + file.path);
  const same = st?.size === file.size && digest(fs.readFileSync(target)) === file.hash;
  return { target, same, exists: !!st, mode: st?.mode };
}

function createSkillInstall(home, destinations) {
  const backups = path.join(home, '.ametyping', 'config-backups', 'skills');
  const ledger = path.join(home, '.ametyping', 'managed-skill-files.json');
  const load = () => new Map(statSafe(ledger) ? JSON.parse(fs.readFileSync(ledger, 'utf8')) : []);
  function save(records) {
    fs.mkdirSync(path.dirname(ledger), { recursive: true, mode: 0o700 });
    const tmp = ledger + '.' + crypto.randomUUID() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify([...records]), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, ledger);
  }

  // Never infer ownership from a directory name. Only files we created can
  // be retired. Recompute the exact candidates after the confirmation dialog.
  function cleanup(input) {
    if (!Array.isArray(input.active)) throw new Error('缺少完整 Skill 清单');
    const active = new Set(input.active.map((s) => s.toLowerCase())), records = load(), roots = destinations();
    const moves = [], conflicts = [];
    for (const [key, rec] of records) {
      if (!roots.includes(rec.root) || active.has((rec.name + '/' + rec.path).toLowerCase())) continue;
      checkName(rec.name);
      checkPath(rec.path);
      const entry = inspect(rec.root, rec.name, rec);
      if (!entry.exists) continue;
      if (!entry.same) conflicts.push(entry.target);
      else moves.push({ key, target: entry.target, hash: rec.hash });
    }
    const token = digest(JSON.stringify(moves));
    if (input.phase === 'preview') return { ok: true, token, files: moves.map((m) => m.target), conflicts };
    if (input.token !== token) throw new Error('清理清单已变化，请重新检查');
    const batch = path.join(backups, 'retired-' + Date.now() + '-' + crypto.randomUUID());
    for (const { key, target } of moves) {
      const rec = records.get(key);
      const dest = path.join(batch, digest(rec.root).slice(0, 16), rec.name, rec.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      fs.copyFileSync(target, dest, fs.constants.COPYFILE_EXCL);
      if (!inspect(rec.root, rec.name, rec).same || digest(fs.readFileSync(dest)) !== rec.hash)
        throw new Error('清理前文件已变化，保留原文件');
      fs.unlinkSync(target);
      records.delete(key);
      for (let dir = path.dirname(target); dir !== rec.root; dir = path.dirname(dir)) {
        try { fs.rmdirSync(dir); } catch { break; } // empty directories only
      }
    }
    if (moves.length) save(records);
    return { ok: true, moved: moves.length, backup: moves.length ? batch : '', conflicts };
  }

  function plan({ name }, files) {
    const targets = destinations();
    if (!targets.length) throw new Error('这台电脑上没有找到任何已安装的 CLI 配置目录');
    const need = [];
    files.forEach((file, i) => {
      if (targets.some((root) => !inspect(root, name, file).same)) need.push(i);
    });
    return { need, commit(received) {
      const changes = [];
      // Recheck before committing, including files skipped during the handshake.
      for (const root of targets) {
        for (const file of files) {
          const state = inspect(root, name, file);
          if (state.same) continue;
          if (!received.has(file.path)) throw new Error('传输期间本地文件已变化，请重试: ' + file.path);
          changes.push({ ...state, root, file, tmp: state.target + '.' + crypto.randomUUID() + '.tmp' });
        }
      }
      try {
        for (const c of changes) {
          fs.mkdirSync(path.dirname(c.target), { recursive: true });
          if (c.exists) {
            fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
            c.backup = path.join(backups, [name, Date.now(), crypto.randomUUID(), path.basename(c.target)].join('-'));
            fs.copyFileSync(c.target, c.backup, fs.constants.COPYFILE_EXCL);
          }
          fs.writeFileSync(c.tmp, received.get(c.file.path), { flag: 'wx', mode: c.mode ?? 0o600 });
        }
        for (const c of changes) {
          fs.renameSync(c.tmp, c.target);
          c.installed = true;
        }
        if (changes.length) {
          const records = load();
          for (const c of changes) {
            if (!c.exists || records.has(c.target)) records.set(c.target, { root: c.root, name, ...c.file });
          }
          save(records);
        }
      } catch (e) {
        for (const c of changes.reverse()) {
          if (!c.installed) continue;
          if (c.backup) fs.copyFileSync(c.backup, c.target);
          else fs.unlinkSync(c.target);
        }
        throw e;
      } finally {
        for (const c of changes) if (!c.installed) fs.rmSync(c.tmp, { force: true });
      }
      return { ok: true, targets, written: changes.length, unchanged: files.length * targets.length - changes.length };
    } };
  }

  const receive = receiver(plan);
  function syncSkills(input) {
    try {
      if (input?.phase === 'preview' || input?.phase === 'retire') return cleanup(input);
      if (!Array.isArray(input)) return receive(input);
      // Old servers can still send their single-file format during rolling upgrades.
      if (!input.length) throw new Error('没有可下发的有效 Skill');
      const packages = input.map(({ name, raw }) => {
        if (typeof raw !== 'string') throw new Error('无效 Skill 正文');
        return pack(name, [['SKILL.md', Buffer.from(raw)]]);
      });
      let written = 0, unchanged = 0, targets;
      for (const pkg of packages) {
        const r = plan(pkg, pkg.files).commit(new Map([['SKILL.md', pkg.contents[0]]]));
        written += r.written;
        unchanged += r.unchanged;
        targets = r.targets;
      }
      return { ok: true, targets, written, unchanged, synced: packages.map((s) => s.name),
        msg: '已下发 ' + packages.length + ' 个 Skill，写入 ' + written + '，无变化 ' + unchanged };
    } catch (e) { return { ok: false, msg: e.message, synced: [], targets: [] }; }
  }
  syncSkills.reset = receive.reset;
  return syncSkills;
}
module.exports = { createSkillInstall };

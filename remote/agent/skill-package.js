// Shared wire format for local MCP -> library and library -> fleet. Only a manifest
// goes over the wire initially. The receiver asks for the files it needs by index.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isUtf8 } = require('buffer');

const MAX_FILE = 5 * 1024 * 1024, MAX_TOTAL = 10 * 1024 * 1024;
const CHUNK = 39 * 1024; // Base64 plus the mesh RPC envelope must fit 65536 characters.
const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const ignored = /^(?:\.git|\.venv|__pycache__|node_modules|\.pytest_cache|\.DS_Store|.*\.py[co])$/i;
const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function checkName(name) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(name) || reserved.test(name))
    throw new Error('无效 Skill 名称');
}

function checkPath(rel) {
  if (typeof rel !== 'string' || rel.length > 128 || rel.split('/').length > 9 ||
      rel.split('/').some((s) => !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(s) ||
        s.endsWith('.') || reserved.test(s) || ignored.test(s))) {
    throw new Error('非法 Skill 路径（限英文、数字、点、下划线、连字符，最多 8 层）: ' + String(rel).slice(0, 150));
  }
}

// Check existing components individually, including junctions on Windows.
function statSafe(target) {
  const st = fs.lstatSync(target, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) throw new Error('拒绝 Skill 链接: ' + path.basename(target));
  return st;
}

function checkDir(dir) {
  const st = statSafe(dir);
  if (st && !st.isDirectory()) throw new Error('Skill 目录被文件占用: ' + path.basename(dir));
  return !!st;
}

function checkManifest(name, files) {
  checkName(name);
  if (!Array.isArray(files) || !files.length || files.length > 200) throw new Error('Skill 须含 1~200 个文件');
  const seen = new Map();
  let total = 0;
  const result = files.map(({ path: rel, size, hash }) => {
    checkPath(rel);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE || (total += size) > MAX_TOTAL ||
        typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('文件大小或哈希无效: ' + rel);
    // Reject duplicate files, mixed case spellings and a file used as a directory.
    const parts = rel.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join('/'), key = prefix.toLowerCase();
      if (seen.has(key) && (i === parts.length || seen.get(key) !== prefix)) throw new Error('Skill 路径冲突: ' + rel);
      seen.set(key, i === parts.length ? null : prefix);
    }
    return { path: rel, size, hash };
  });
  if (!result.some((f) => f.path === 'SKILL.md')) throw new Error('缺少 SKILL.md');
  return result;
}

function verify(file, bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length !== file.size || digest(bytes) !== file.hash)
    throw new Error('Skill 内容校验失败: ' + file.path);
  if (file.path === 'SKILL.md' && (!isUtf8(bytes) || !bytes.toString().trim() || bytes.toString().length > 100000))
    throw new Error('SKILL.md 须为非空 UTF-8 文本且不超过 100000 字符');
}

function pack(name, entries) {
  const sorted = [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const files = checkManifest(name, sorted.map(([p, b]) => ({ path: p, size: b.length, hash: digest(b) })));
  files.forEach((f, i) => verify(f, sorted[i][1]));
  return { name, files, hash: digest(JSON.stringify(files)), contents: sorted.map(([, b]) => b) };
}

// Later roots override individual files (e.g. a panel edit of an in-tree SKILL.md).
function scan(name, ...roots) {
  checkName(name);
  const entries = new Map();
  let total = 0;
  function visit(dir, prefix) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ignored.test(ent.name)) continue;
      const rel = prefix + ent.name, file = path.join(dir, ent.name);
      checkPath(rel);
      const st = statSafe(file);
      if (st.isDirectory()) { visit(file, rel + '/'); continue; }
      if (!st.isFile() || st.nlink > 1 || st.size > MAX_FILE) throw new Error('不支持的文件或超过 5 MiB: ' + rel);
      total += st.size - (entries.get(rel)?.length || 0);
      if (total > MAX_TOTAL || (!entries.has(rel) && entries.size >= 200)) throw new Error('Skill 超过 10 MiB 或 200 个文件');
      entries.set(rel, fs.readFileSync(file));
    }
  }
  for (const root of roots) {
    if (!checkDir(root)) throw new Error('Skill 目录不存在');
    visit(root, '');
  }
  return pack(name, entries);
}

async function send(pkg, request, options = {}, chunkSize = CHUNK) {
  const r = await request({ phase: 'begin', name: pkg.name, files: pkg.files, ...options });
  if (!r.ok || !r.id) return r;
  if (!Array.isArray(r.need) || r.need.length > pkg.files.length ||
      r.need.some((i, n) => !Number.isInteger(i) || i < 0 || i >= pkg.files.length || (n && i <= r.need[n - 1]))) {
    throw new Error('接收端请求了无效的文件清单');
  }
  const bytes = Buffer.concat(r.need.map((i) => pkg.contents[i]));
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const data = bytes.subarray(offset, offset + chunkSize).toString('base64');
    const ack = await request({ phase: 'chunk', id: r.id, offset, data });
    if (!ack.ok) return ack;
  }
  return request({ phase: 'finish', id: r.id });
}

// One bounded, expiring transaction per authenticated peer. No partial writes on disconnect.
function receiver(prepare) {
  let pending, timer;
  function clear() { clearTimeout(timer); pending = null; }
  function touch() { clearTimeout(timer); timer = setTimeout(clear, 60000); timer.unref(); }
  function receive(d) {
    if (d.phase === 'begin') {
      const files = checkManifest(d.name, d.files);
      const plan = prepare(d, files);
      if (!plan.commit) return plan;
      if (pending) return { ok: false, msg: '已有 Skill 传输进行中，请稍后重试' };
      const need = plan.need, id = crypto.randomUUID();
      const size = need.reduce((n, i) => n + files[i].size, 0);
      pending = { id, plan, files, buffer: Buffer.alloc(size), offset: 0 };
      touch();
      return { ok: true, id, need };
    }
    if (!pending || d.id !== pending.id) throw new Error('Skill 传输不存在或已超时');
    const { plan, files, buffer, offset } = pending;
    if (d.phase === 'chunk') {
      if (d.offset !== offset || typeof d.data !== 'string' || d.data.length > 2 * 1024 * 1024) {
        clear(); throw new Error('Skill 分块顺序或大小错误');
      }
      const bytes = Buffer.from(d.data, 'base64');
      if (!bytes.length || offset + bytes.length > buffer.length || bytes.toString('base64') !== d.data) {
        clear(); throw new Error('无效的 Skill 数据块');
      }
      bytes.copy(buffer, offset);
      pending.offset += bytes.length;
      touch();
      return { ok: true };
    }
    clear();
    if (d.phase !== 'finish' || offset !== buffer.length) throw new Error('Skill 数据不完整');
    const received = new Map();
    let pos = 0;
    for (const i of plan.need) {
      const file = files[i], bytes = buffer.subarray(pos, pos + file.size);
      verify(file, bytes);
      received.set(file.path, bytes);
      pos += file.size;
    }
    return plan.commit(received);
  }
  receive.reset = clear;
  return receive;
}

module.exports = { checkName, checkPath, checkDir, statSafe, digest, pack, scan, send, receiver };

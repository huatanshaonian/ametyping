// Answers the server's file requests for the dashboard's explorer (files.js does the access checks):
//   {t:'fs', rid, op:'roots'|'list'}      -> {t:'fs-res', rid, ok, ...}
//   {t:'fs', rid, op:'tree', path, depth?} -> {t:'fs-res', rid, ok, path, tree, freeBytes, ...} (shallow VFS structure)
//   {t:'fs', rid, op:'read', path}         -> {t:'fs-res', rid, ok, size, mtime, from, path}, then {t:'fs-chunk', rid, i, data(base64)}...,
//                                             then {t:'fs-end', rid}
//      dl:true   a download to disk: no 100 MB limit;   from:n   start at byte n (said back in from)
//   {t:'fs-ack', rid, i}                   the server passed chunk i on: at most WINDOW chunks travel unacknowledged
//   {t:'fs-cancel', rid}                   stop reading
//   {t:'fs', rid, op:'locate', path, session, at}   where a path named in a session's conversation (at time at) is
//                                          (locate.js) -> {t:'fs-res', rid, ok, found:[{path, how}]}
// (uploads into a folder here: fs-upload.js)
'use strict';
const { createFsUpload } = require('./fs-upload');
const { locate } = require('./locate');
const {
  KIND_CHUNK,
  KIND_UP,
  LAN_CHUNK,
  LAN_WINDOW,
  WAN_CHUNK,
  WAN_WINDOW,
  encodeFsFrame,
} = require('./fs-wire');
const STALL_MS = 60e3;

// sessionFile(id): that session's transcript ({ file, cwd }), for locate
function createFsServe(files, send, { sessionFile = () => null, sendBinary = null, isLan = () => false } = {}) {
  const reads = new Map();                 // rid -> { stream, sent, acked, timer }

  function stop(rid) {
    const r = reads.get(rid); if (!r) return;
    reads.delete(rid); clearTimeout(r.timer);
    try { r.stream.destroy(); } catch {}
  }
  const fail = (rid, e) => send({ t: 'fs-res', rid, ok: false, msg: String(e && e.message || e || '失败').slice(0, 200) });

  async function read(rid, p, opts) {
    const useBin = opts.bin === true && typeof sendBinary === 'function';
    const lan = useBin && typeof isLan === 'function' && isLan();
    const chunkSize = useBin ? (lan ? LAN_CHUNK : WAN_CHUNK) : WAN_CHUNK;
    const win = useBin ? (lan ? LAN_WINDOW : WAN_WINDOW) : WAN_WINDOW;
    let f;
    try { f = await files.open(p, chunkSize, { big: opts.big, from: opts.from }); } catch (e) { return fail(rid, e); }
    const r = { stream: f.stream, sent: 0, acked: -1, timer: null };
    reads.set(rid, r);
    const stall = () => { clearTimeout(r.timer); r.timer = setTimeout(() => stop(rid), STALL_MS); };   // nobody is taking it
    send({ t: 'fs-res', rid, ok: true, size: f.size, mtime: f.mtime, from: f.from, path: f.path, ...(useBin ? { bin: true } : {}) });
    stall();
    f.stream.on('data', (buf) => {
      if (useBin) sendBinary(encodeFsFrame(KIND_CHUNK, rid, r.sent++, buf));
      else send({ t: 'fs-chunk', rid, i: r.sent++, data: buf.toString('base64') });
      if (r.sent - 1 - r.acked >= win) f.stream.pause();
    });
    f.stream.on('end', () => { if (reads.has(rid)) { send({ t: 'fs-end', rid }); stop(rid); } });
    f.stream.on('error', (e) => { if (reads.has(rid)) { fail(rid, e.code === 'EBUSY' || e.code === 'EPERM' ? '文件被占用或没有权限' : '读取失败'); stop(rid); } });
    r.ack = (i) => { r.acked = Math.max(r.acked, i); stall(); if (r.sent - 1 - r.acked < win && f.stream.isPaused()) f.stream.resume(); };
  }

  async function handle(d) {
    if (d.t === 'fs-ack') { const r = reads.get(d.rid); if (r && r.ack && Number.isInteger(d.i)) r.ack(d.i); return; }
    if (d.t === 'fs-cancel') { stop(d.rid); return upload.handle(d); }
    if (d.t === 'fs-up' || d.t === 'fs-up-end') return upload.handle(d);
    if (d.t !== 'fs' || typeof d.rid !== 'string') return;
    if (!files.enabled) return fail(d.rid, '这台电脑没开放文件浏览（agent.json 里设 "files"）');
    if (d.op === 'up-open') return upload.handle(d);
    try {
      if (d.op === 'roots') send({ t: 'fs-res', rid: d.rid, ok: true, roots: await files.roots(true) });   // (looked up now: a drive put in since is there)
      else if (d.op === 'list') send({ t: 'fs-res', rid: d.rid, ok: true, ...(await files.list(d.path)) });
      else if (d.op === 'tree') send({ t: 'fs-res', rid: d.rid, ok: true, ...(await files.tree(d.path, { maxDepth: d.depth, maxNodes: d.maxNodes })) });
      else if (d.op === 'read') await read(d.rid, d.path, { big: d.dl === true, from: d.from, bin: d.bin === true });
      else if (d.op === 'locate') send({ t: 'fs-res', rid: d.rid, ...(await locate({ files, sessionFile }, { p: d.path, session: d.session, at: d.at })) });
      else fail(d.rid, '无效请求');
    } catch (e) { fail(d.rid, e); }
  }
  const upload = createFsUpload(files, send);
  function handleBinary(frame) {
    if (!frame) return;
    if (frame.kind === KIND_UP) return upload.pieceBinary(frame);
  }
  const stopAll = () => { for (const rid of [...reads.keys()]) stop(rid); upload.stopAll(); };
  return { handle, handleBinary, stopAll };
}

module.exports = { createFsServe };

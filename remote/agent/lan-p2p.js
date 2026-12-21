// Layer 3: Same-subnet Agent-to-Agent HTTP raw binary stream direct transfer (2.5GbE / 10GbE line-rate).
// Supports:
//   - Pull mode: source listens (HEAD + GET /p2p with Range), destination connects, writes .ame-upload, checks CRC-32 trailer
//   - Push mode: destination listens (HEAD + PUT /p2p), source connects, sends prefix-aware CRC-32 trailer, destination verifies & renames
// Security:
//   - Binds ephemeral port 0 on specific LAN IP
//   - Bearer token verified with crypto.timingSafeEqual
//   - Single-use listener closed immediately after transfer starts or 15s idle timeout
//   - 1500ms TCP connect timeout -> emits p2p-fallback for seamless Layer 2 WS binary fallback
'use strict';

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const LISTEN_IDLE_MS = 15000;
const CONNECT_TIMEOUT_MS = 1500;
const STREAM_CHUNK = 2 * 1024 * 1024;
const PROGRESS_MS = 2000;

let TABLE = null;
function crcOf(buf, crc = 0) {
  if (zlib.crc32) return zlib.crc32(buf, crc);
  if (!TABLE) {
    TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      TABLE[n] = c >>> 0;
    }
  }
  let c = ~crc >>> 0;
  for (let i = 0; i < buf.length; i++) c = TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

async function fileCrc(p, tick = () => {}, endExclusive = null) {
  let crc = 0, n = 0;
  const opts = { highWaterMark: 1024 * 1024 };
  if (endExclusive != null) {
    if (endExclusive <= 0) return 0;
    opts.start = 0;
    opts.end = endExclusive - 1;
  }
  for await (const buf of fs.createReadStream(p, opts)) {
    crc = crcOf(buf, crc);
    if (++n % 64 === 0) tick();
  }
  return crc >>> 0;
}

function tokenMatch(authHeader, expectedToken) {
  if (typeof authHeader !== 'string' || typeof expectedToken !== 'string' || !expectedToken) return false;
  if (!authHeader.startsWith('Bearer ')) return false;
  const got = Buffer.from(authHeader.slice(7), 'utf8');
  const exp = Buffer.from(expectedToken, 'utf8');
  if (got.length !== exp.length) return false;
  return crypto.timingSafeEqual(got, exp);
}

function parseRangeStart(header, maxSize) {
  if (typeof header !== 'string') return 0;
  const m = /^bytes=(\d+)-$/i.exec(header.trim());
  if (!m) return 0;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 && n <= maxSize ? n : 0;
}

function parseCrcHeader(val) {
  if (val == null || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0 || n > 0xffffffff) return null;
  return n >>> 0;
}

function createLanP2P({ browse, sendJSON }) {
  const active = new Map(); // xferId -> { reported, cleanups }

  function emitFallback(xferId, reason) {
    const rec = active.get(xferId);
    if (rec && rec.reported) return;
    if (rec) rec.reported = true;
    cleanup(xferId);
    sendJSON({ t: 'p2p-fallback', xferId, reason: String(reason || 'p2p-error').slice(0, 200) });
  }

  function cleanup(xferId) {
    const rec = active.get(xferId);
    if (!rec) return;
    active.delete(xferId);
    for (const fn of rec.cleanups) {
      try { fn(); } catch {}
    }
  }

  function register(xferId) {
    cleanup(xferId);
    const rec = { reported: false, cleanups: [] };
    active.set(xferId, rec);
    return rec;
  }

  async function resolveSource(srcPath) {
    if (typeof srcPath !== 'string' || !srcPath) throw new Error('源路径无效');
    const realPath = typeof browse.resolve === 'function' ? await browse.resolve(srcPath) : path.resolve(srcPath);
    const st = await fsp.stat(realPath);
    if (st.isDirectory()) throw new Error('这是文件夹');
    return { realPath, size: st.size, mtime: st.mtimeMs };
  }

  // mkdir: a missing target folder may be created (files.js makeFolder, same root rules)
  async function resolveTarget(dstDir, dstName, overwrite, mkdir = false) {
    if (typeof dstDir !== 'string' || !dstDir || typeof dstName !== 'string' || !dstName) {
      throw new Error('目标路径无效');
    }
    if (typeof browse.target === 'function') {
      const t = await browse.target(dstDir, dstName, { mkdir });
      if (t.exists && overwrite !== true) throw new Error('那里已经有同名的文件');
      return t;
    }
    if (/[\\/\u0000]/.test(dstName) || dstName === '.' || dstName === '..' || /\.ame-upload$/.test(dstName)) {
      throw new Error('文件名不能用');
    }
    const w = typeof browse.writableFolder === 'function' ? await browse.writableFolder(dstDir) : dstDir;
    let dir;
    if (typeof w === 'string') dir = w;
    else if (w && w.ok && typeof w.dir === 'string') dir = w.dir;
    else throw new Error((w && w.msg) || '目录不可写');
    const p = path.join(dir, dstName);
    let exists = false;
    try { exists = !(await fsp.stat(p)).isDirectory(); } catch {}
    if (exists && overwrite !== true) throw new Error('那里已经有同名的文件');
    return { dir, path: p, exists };
  }

  async function checkSpace(dir, needBytes) {
    if (needBytes <= 0 || typeof fsp.statfs !== 'function') return;
    try {
      const s = await fsp.statfs(dir);
      if (s && s.bavail * s.bsize < needBytes) throw new Error('磁盘空间不足');
    } catch (e) {
      if (e && e.message === '磁盘空间不足') throw e;
    }
  }

  // Pump from browse.open() result (supports both Node ReadStream and async read()/close() shims) to writable stream.
  async function pumpSource(opened, writable, initCrc, isAborted) {
    let crc = initCrc >>> 0;
    if (opened.stream) {
      const stream = opened.stream;
      await new Promise((resolve, reject) => {
        stream.on('data', (chunk) => {
          if (isAborted()) { try { stream.destroy(); } catch {} return resolve(); }
          crc = crcOf(chunk, crc);
          if (!writable.write(chunk)) {
            stream.pause();
            writable.once('drain', () => { if (!isAborted()) stream.resume(); });
          }
        });
        stream.on('end', resolve);
        stream.on('error', reject);
      });
      return crc >>> 0;
    }
    if (typeof opened.read === 'function') {
      try {
        while (!isAborted()) {
          const chunk = await opened.read();
          if (!chunk || chunk.length === 0) break;
          crc = crcOf(chunk, crc);
          if (!writable.write(chunk)) {
            await new Promise((r) => writable.once('drain', r));
          }
        }
      } finally {
        if (typeof opened.close === 'function') try { opened.close(); } catch {}
      }
      return crc >>> 0;
    }
    throw new Error('unsupported-browse-open');
  }

  // HTTP request with strict TCP connect timeout (CONNECT_TIMEOUT_MS).
  function requestWithConnectTimeout(options, onResponse, onError) {
    let connected = false;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(ct);
      onError(err);
    };
    const req = http.request(options, (res) => {
      connected = true;
      clearTimeout(ct);
      if (settled) { res.resume(); return; }
      settled = true;
      onResponse(res);
    });
    const ct = setTimeout(() => {
      if (!connected) {
        try { req.destroy(new Error('connect-timeout')); } catch {}
        fail(new Error('connect-timeout'));
      }
    }, CONNECT_TIMEOUT_MS);
    if (ct.unref) ct.unref();
    req.on('socket', (sock) => {
      if (sock.connecting) {
        sock.once('connect', () => {
          connected = true;
          clearTimeout(ct);
        });
      } else {
        connected = true;
        clearTimeout(ct);
      }
    });
    req.on('error', (err) => fail(err));
    return { req, cancelTimer: () => clearTimeout(ct) };
  }

  // ---- PULL LISTENER (source machine serves HEAD + GET /p2p) ----
  async function startPullListener(d) {
    const xferId = d.xferId;
    const host = d.host;
    const token = d.token;
    const srcPath = d.srcPath || d.path;
    const rec = register(xferId);
    let srcInfo;
    try {
      srcInfo = await resolveSource(srcPath);
    } catch (e) {
      return emitFallback(xferId, e && e.message || 'source-unavailable');
    }

    let consumed = false;
    const server = http.createServer(async (req, res) => {
      if (req.url !== '/p2p') { res.writeHead(404); res.end(); return; }
      if (!tokenMatch(req.headers['authorization'], token)) { res.writeHead(403); res.end(); return; }

      if (req.method === 'HEAD') {
        resetIdle();
        res.writeHead(200, {
          'x-file-size': String(srcInfo.size),
          'x-file-mtime': String(Math.round(srcInfo.mtime)),
        });
        res.end();
        return;
      }

      if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
      if (consumed) { res.writeHead(410); res.end(); return; }
      consumed = true;
      clearTimeout(idleTimer);
      try { server.close(); } catch {}

      const from = parseRangeStart(req.headers['range'], srcInfo.size);
      let opened = null;
      let aborted = false;
      const onAbort = () => {
        aborted = true;
        if (opened && opened.stream) try { opened.stream.destroy(); } catch {}
        if (opened && typeof opened.close === 'function') try { opened.close(); } catch {}
      };
      req.on('aborted', onAbort);
      res.on('close', () => { if (!res.writableEnded) onAbort(); });

      try {
        let crc = 0;
        if (from > 0) {
          crc = await fileCrc(srcInfo.realPath, () => {}, from);
        }
        opened = await browse.open(srcPath, STREAM_CHUNK, { big: true, from });
        if (opened && opened.ok === false) throw new Error(opened.msg || 'open-failed');
        rec.cleanups.push(onAbort);
        const fileSize = Number.isSafeInteger(opened.size) ? opened.size : srcInfo.size;
        const fileMtime = Number.isFinite(opened.mtime) ? opened.mtime : srcInfo.mtime;
        const startFrom = Number.isSafeInteger(opened.from) ? opened.from : from;
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Trailer': 'x-file-crc',
          'x-file-size': String(fileSize),
          'x-file-mtime': String(Math.round(fileMtime)),
          'x-file-from': String(startFrom),
        });
        crc = await pumpSource(opened, res, crc, () => aborted);
        if (!aborted) {
          res.addTrailers({ 'x-file-crc': String(crc >>> 0) });
          res.end();
          cleanup(xferId);
        }
      } catch (e) {
        onAbort();
        if (!res.headersSent) { res.writeHead(500); res.end(); }
        else { try { res.destroy(); } catch {} }
        emitFallback(xferId, e && e.message || 'pull-serve-error');
      }
    });

    let idleTimer = null;
    const resetIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (!consumed) emitFallback(xferId, 'listen-idle-timeout');
      }, LISTEN_IDLE_MS);
      if (idleTimer.unref) idleTimer.unref();
    };
    rec.cleanups.push(() => {
      clearTimeout(idleTimer);
      try { server.close(); } catch {}
    });

    await new Promise((resolve) => {
      server.on('error', (e) => {
        emitFallback(xferId, e && e.message || 'listen-error');
        resolve();
      });
      server.listen(0, host, () => {
        if (!active.has(xferId)) { try { server.close(); } catch {} return resolve(); }
        resetIdle();
        const addr = server.address();
        sendJSON({ t: 'p2p-listening', xferId, host, port: addr.port });
        resolve();
      });
    });
  }

  // ---- PULL CONNECTOR (destination machine connects HEAD? + GET /p2p) ----
  async function startPullConnector(d) {
    const xferId = d.xferId;
    const host = d.host;
    const port = d.port;
    const token = d.token;
    const dstDir = d.dstDir || d.dir;
    const dstName = d.dstName || d.name;
    const overwrite = d.overwrite;
    const rec = register(xferId);
    let targetInfo;
    try {
      targetInfo = await resolveTarget(dstDir, dstName, overwrite, d.mkdir === true);
    } catch (e) {
      return emitFallback(xferId, e && e.message || 'target-unavailable');
    }

    let knownSize = Number.isSafeInteger(d.size) && d.size > 0 ? d.size : 0;
    if (!knownSize) {
      const headInfo = await new Promise((resolve) => {
        const { req } = requestWithConnectTimeout(
          { host, port, path: '/p2p', method: 'HEAD', headers: { Authorization: 'Bearer ' + token } },
          (res) => {
            res.resume();
            if (res.statusCode !== 200) return resolve(null);
            resolve({
              size: Number(res.headers['x-file-size']) || 0,
              mtime: Number(res.headers['x-file-mtime']) || 0,
            });
          },
          () => resolve(null)
        );
        rec.cleanups.push(() => { try { req.destroy(); } catch {} });
        req.end();
      });
      if (!headInfo) return emitFallback(xferId, 'head-failed');
      knownSize = headInfo.size;
    }

    const partPath = path.join(targetInfo.dir, `.${dstName}.${knownSize}.ame-upload`);
    let have = 0;
    if (knownSize > 0) {
      try {
        const st = await fsp.stat(partPath);
        if (st.size > 0 && st.size <= knownSize) have = st.size;
      } catch {}
    }

    try {
      await checkSpace(targetInfo.dir, knownSize - have);
    } catch (e) {
      return emitFallback(xferId, e.message);
    }

    const headers = { Authorization: 'Bearer ' + token };
    if (have > 0) headers['Range'] = `bytes=${have}-`;

    await new Promise((resolveDone) => {
      const finish = () => resolveDone();
      const { req } = requestWithConnectTimeout(
        { host, port, path: '/p2p', method: 'GET', headers },
        async (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            emitFallback(xferId, 'http-' + res.statusCode);
            return finish();
          }
          const fileSize = Number(res.headers['x-file-size']);
          const fileMtime = Number(res.headers['x-file-mtime']) || 0;
          const startFrom = Number(res.headers['x-file-from']) || 0;
          if (!Number.isSafeInteger(fileSize) || fileSize < 0) {
            res.resume();
            emitFallback(xferId, 'invalid-size');
            return finish();
          }
          const finalPart = path.join(targetInfo.dir, `.${dstName}.${fileSize}.ame-upload`);
          let fh;
          try {
            await checkSpace(targetInfo.dir, fileSize - startFrom);
            fh = await fsp.open(finalPart, startFrom > 0 ? 'r+' : 'w');
            await fh.truncate(startFrom);
          } catch (e) {
            res.resume();
            emitFallback(xferId, e && e.message || 'open-part-failed');
            return finish();
          }

          let closedFh = false;
          const closeFh = async () => {
            if (closedFh) return;
            closedFh = true;
            try { await fh.close(); } catch {}
          };
          rec.cleanups.push(() => { closeFh(); try { res.destroy(); } catch {} });

          let written = startFrom;
          let q = Promise.resolve();
          let inFlight = 0;
          let failed = false;
          let lastProg = Date.now();

          res.on('data', (chunk) => {
            if (failed) return;
            const at = written;
            written += chunk.length;
            inFlight += chunk.length;
            if (inFlight >= 8 * 1024 * 1024) res.pause();
            q = q.then(() => fh.write(chunk, 0, chunk.length, at)).then(() => {
              inFlight -= chunk.length;
              if (!failed && inFlight < 4 * 1024 * 1024 && res.isPaused()) res.resume();
              const now = Date.now();
              if (now - lastProg >= PROGRESS_MS) {
                lastProg = now;
                sendJSON({ t: 'p2p-progress', xferId, done: written, total: fileSize });
              }
            }, (err) => {
              if (!failed) {
                failed = true;
                try { res.destroy(); } catch {}
                closeFh().then(() => { emitFallback(xferId, err && err.message || 'write-error'); finish(); });
              }
            });
          });

          let ended = false;
          res.on('end', async () => {
            ended = true;
            if (failed) return;
            try { await q; } catch { return; }
            if (failed) return;
            if (written !== fileSize) {
              await closeFh();
              emitFallback(xferId, 'incomplete-transfer');
              return finish();
            }
            try {
              await fh.sync();
              await closeFh();
              const expectedCrc = parseCrcHeader(res.trailers['x-file-crc'] || res.headers['x-expected-crc']);
              const actualCrc = await fileCrc(finalPart, () => sendJSON({ t: 'p2p-progress', xferId, done: written, total: fileSize, checking: true }));
              if (expectedCrc === null || actualCrc !== expectedCrc) {
                await fsp.unlink(finalPart).catch(() => {});
                emitFallback(xferId, 'crc-mismatch');
                return finish();
              }
              let there = false;
              try { await fsp.stat(targetInfo.path); there = true; } catch {}
              if (there && overwrite !== true) {
                emitFallback(xferId, 'target-exists');
                return finish();
              }
              await fsp.rename(finalPart, targetInfo.path);
              if (Number.isFinite(fileMtime) && fileMtime > 0) {
                await fsp.utimes(targetInfo.path, new Date(), new Date(fileMtime)).catch(() => {});
              }
              rec.reported = true;
              cleanup(xferId);
              sendJSON({ t: 'p2p-done', ok: true, xferId, path: targetInfo.path, size: fileSize, crc: actualCrc });
              finish();
            } catch (e) {
              await closeFh();
              emitFallback(xferId, e && e.message || 'finalize-error');
              finish();
            }
          });

          res.on('error', (err) => {
            if (failed) return;
            failed = true;
            closeFh().then(() => { emitFallback(xferId, err && err.message || 'res-error'); finish(); });
          });
          res.on('close', () => {
            if (!ended && !failed) {
              failed = true;
              closeFh().then(() => { emitFallback(xferId, 'res-closed-early'); finish(); });
            }
          });
        },
        (err) => {
          emitFallback(xferId, err && err.message || 'connect-error');
          finish();
        }
      );
      rec.cleanups.push(() => { try { req.destroy(); } catch {} });
      req.end();
    });
  }

  // ---- PUSH LISTENER (destination machine serves HEAD + PUT /p2p) ----
  async function startPushListener(d) {
    const xferId = d.xferId;
    const host = d.host;
    const token = d.token;
    const dstDir = d.dstDir || d.dir;
    const dstName = d.dstName || d.name;
    const overwrite = d.overwrite;
    const rec = register(xferId);
    let targetInfo;
    try {
      targetInfo = await resolveTarget(dstDir, dstName, overwrite, d.mkdir === true);
    } catch (e) {
      return emitFallback(xferId, e && e.message || 'target-unavailable');
    }

    let consumed = false;
    const server = http.createServer(async (req, res) => {
      if (req.url !== '/p2p') { res.writeHead(404); res.end(); return; }
      if (!tokenMatch(req.headers['authorization'], token)) { res.writeHead(403); res.end(); return; }

      if (req.method === 'HEAD') {
        resetIdle();
        const fileSize = Number(req.headers['x-file-size'] != null ? req.headers['x-file-size'] : d.size);
        if (!Number.isSafeInteger(fileSize) || fileSize < 0) { res.writeHead(400); res.end(); return; }
        const partPath = path.join(targetInfo.dir, `.${dstName}.${fileSize}.ame-upload`);
        let have = 0;
        try {
          const st = await fsp.stat(partPath);
          if (st.size > 0 && st.size <= fileSize) have = st.size;
        } catch {}
        try {
          await checkSpace(targetInfo.dir, fileSize - have);
        } catch (e) {
          res.writeHead(507); res.end();
          return emitFallback(xferId, e.message);
        }
        res.writeHead(200, { 'x-have-bytes': String(have) });
        res.end();
        return;
      }

      if (req.method !== 'PUT') { res.writeHead(405); res.end(); return; }
      if (consumed) { res.writeHead(410); res.end(); return; }
      consumed = true;
      clearTimeout(idleTimer);
      try { server.close(); } catch {}

      const fileSize = Number(req.headers['x-file-size'] != null ? req.headers['x-file-size'] : d.size);
      const startOff = Number(req.headers['x-start-offset']) || 0;
      const fileMtime = Number(req.headers['x-file-mtime'] != null ? req.headers['x-file-mtime'] : d.mtime) || 0;
      if (!Number.isSafeInteger(fileSize) || fileSize < 0 || !Number.isSafeInteger(startOff) || startOff < 0 || startOff > fileSize) {
        res.writeHead(400); res.end();
        return emitFallback(xferId, 'invalid-push-headers');
      }

      const partPath = path.join(targetInfo.dir, `.${dstName}.${fileSize}.ame-upload`);
      let fh;
      try {
        await checkSpace(targetInfo.dir, fileSize - startOff);
        fh = await fsp.open(partPath, startOff > 0 ? 'r+' : 'w');
        await fh.truncate(startOff);
      } catch (e) {
        res.writeHead(500); res.end();
        return emitFallback(xferId, e && e.message || 'open-part-failed');
      }

      let closedFh = false;
      const closeFh = async () => {
        if (closedFh) return;
        closedFh = true;
        try { await fh.close(); } catch {}
      };
      rec.cleanups.push(() => { closeFh(); try { req.destroy(); } catch {} });

      let written = startOff;
      let q = Promise.resolve();
      let inFlight = 0;
      let failed = false;
      let lastProg = Date.now();

      req.on('data', (chunk) => {
        if (failed) return;
        const at = written;
        written += chunk.length;
        inFlight += chunk.length;
        if (inFlight >= 8 * 1024 * 1024) req.pause();
        q = q.then(() => fh.write(chunk, 0, chunk.length, at)).then(() => {
          inFlight -= chunk.length;
          if (!failed && inFlight < 4 * 1024 * 1024 && req.isPaused()) req.resume();
          const now = Date.now();
          if (now - lastProg >= PROGRESS_MS) {
            lastProg = now;
            sendJSON({ t: 'p2p-progress', xferId, done: written, total: fileSize });
          }
        }, (err) => {
          if (!failed) {
            failed = true;
            try { res.writeHead(500); res.end(); } catch {}
            closeFh().then(() => emitFallback(xferId, err && err.message || 'write-error'));
          }
        });
      });

      let ended = false;
      req.on('end', async () => {
        ended = true;
        if (failed) return;
        try { await q; } catch { return; }
        if (failed) return;
        if (written !== fileSize) {
          await closeFh();
          res.writeHead(400); res.end();
          return emitFallback(xferId, 'incomplete-push');
        }
        try {
          await fh.sync();
          await closeFh();
          const expectedCrc = parseCrcHeader(req.trailers['x-file-crc'] || req.headers['x-expected-crc']);
          const actualCrc = await fileCrc(partPath, () => sendJSON({ t: 'p2p-progress', xferId, done: written, total: fileSize, checking: true }));
          if (expectedCrc === null || actualCrc !== expectedCrc) {
            await fsp.unlink(partPath).catch(() => {});
            res.writeHead(400); res.end('crc-mismatch');
            return emitFallback(xferId, 'crc-mismatch');
          }
          let there = false;
          try { await fsp.stat(targetInfo.path); there = true; } catch {}
          if (there && overwrite !== true) {
            res.writeHead(409); res.end();
            return emitFallback(xferId, 'target-exists');
          }
          await fsp.rename(partPath, targetInfo.path);
          if (Number.isFinite(fileMtime) && fileMtime > 0) {
            await fsp.utimes(targetInfo.path, new Date(), new Date(fileMtime)).catch(() => {});
          }
          res.writeHead(200); res.end('ok');
          rec.reported = true;
          cleanup(xferId);
          sendJSON({ t: 'p2p-done', ok: true, xferId, path: targetInfo.path, size: fileSize, crc: actualCrc });
        } catch (e) {
          await closeFh();
          try { res.writeHead(500); res.end(); } catch {}
          emitFallback(xferId, e && e.message || 'finalize-error');
        }
      });

      req.on('aborted', () => {
        if (!ended && !failed) {
          failed = true;
          closeFh().then(() => emitFallback(xferId, 'push-aborted'));
        }
      });
      req.on('error', (err) => {
        if (!failed) {
          failed = true;
          closeFh().then(() => emitFallback(xferId, err && err.message || 'push-req-error'));
        }
      });
    });

    let idleTimer = null;
    const resetIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (!consumed) emitFallback(xferId, 'listen-idle-timeout');
      }, LISTEN_IDLE_MS);
      if (idleTimer.unref) idleTimer.unref();
    };
    rec.cleanups.push(() => {
      clearTimeout(idleTimer);
      try { server.close(); } catch {}
    });

    await new Promise((resolve) => {
      server.on('error', (e) => {
        emitFallback(xferId, e && e.message || 'listen-error');
        resolve();
      });
      server.listen(0, host, () => {
        if (!active.has(xferId)) { try { server.close(); } catch {} return resolve(); }
        resetIdle();
        const addr = server.address();
        sendJSON({ t: 'p2p-listening', xferId, host, port: addr.port });
        resolve();
      });
    });
  }

  // ---- PUSH CONNECTOR (source machine sends HEAD + PUT /p2p) ----
  async function startPushConnector(d) {
    const xferId = d.xferId;
    const host = d.host;
    const port = d.port;
    const token = d.token;
    const srcPath = d.srcPath || d.path;
    const rec = register(xferId);
    let srcInfo;
    try {
      srcInfo = await resolveSource(srcPath);
    } catch (e) {
      return emitFallback(xferId, e && e.message || 'source-unavailable');
    }

    const haveRes = await new Promise((resolve) => {
      const { req } = requestWithConnectTimeout(
        {
          host, port, path: '/p2p', method: 'HEAD',
          headers: { Authorization: 'Bearer ' + token, 'x-file-size': String(srcInfo.size) },
        },
        (res) => {
          res.resume();
          if (res.statusCode !== 200) return resolve({ ok: false, reason: 'head-http-' + res.statusCode });
          const n = Number(res.headers['x-have-bytes']) || 0;
          resolve({ ok: true, have: Number.isSafeInteger(n) && n > 0 && n <= srcInfo.size ? n : 0 });
        },
        (err) => resolve({ ok: false, reason: err && err.message || 'head-connect-error' })
      );
      rec.cleanups.push(() => { try { req.destroy(); } catch {} });
      req.end();
    });

    if (!haveRes.ok) return emitFallback(xferId, haveRes.reason);
    const have = haveRes.have;

    let crc = 0;
    try {
      if (have > 0) crc = await fileCrc(srcInfo.realPath, () => {}, have);
    } catch (e) {
      return emitFallback(xferId, e && e.message || 'prefix-crc-error');
    }

    let opened;
    try {
      opened = await browse.open(srcPath, STREAM_CHUNK, { big: true, from: have });
      if (opened && opened.ok === false) throw new Error(opened.msg || 'open-failed');
    } catch (e) {
      return emitFallback(xferId, e && e.message || 'open-src-error');
    }
    rec.cleanups.push(() => {
      if (opened.stream) try { opened.stream.destroy(); } catch {}
      if (typeof opened.close === 'function') try { opened.close(); } catch {}
    });

    const fileSize = Number.isSafeInteger(opened.size) ? opened.size : srcInfo.size;
    const fileMtime = Number.isFinite(opened.mtime) ? opened.mtime : srcInfo.mtime;

    await new Promise((resolveDone) => {
      let aborted = false;
      const { req } = requestWithConnectTimeout(
        {
          host, port, path: '/p2p', method: 'PUT',
          headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/octet-stream',
            'Transfer-Encoding': 'chunked',
            'Trailer': 'x-file-crc',
            'x-start-offset': String(have),
            'x-file-size': String(fileSize),
            'x-file-mtime': String(Math.round(fileMtime)),
          },
        },
        (res) => {
          res.resume();
          if (res.statusCode === 200) {
            rec.reported = true;
            cleanup(xferId);
          } else {
            emitFallback(xferId, 'put-http-' + res.statusCode);
          }
          resolveDone();
        },
        (err) => {
          aborted = true;
          if (opened.stream) try { opened.stream.destroy(); } catch {}
          if (typeof opened.close === 'function') try { opened.close(); } catch {}
          emitFallback(xferId, err && err.message || 'put-connect-error');
          resolveDone();
        }
      );
      rec.cleanups.push(() => { aborted = true; try { req.destroy(); } catch {} });

      pumpSource(opened, req, crc, () => aborted).then((finalCrc) => {
        if (aborted) return;
        try {
          req.addTrailers({ 'x-file-crc': String(finalCrc >>> 0) });
          req.end();
        } catch (e) {
          emitFallback(xferId, e && e.message || 'put-end-error');
          resolveDone();
        }
      }, (err) => {
        aborted = true;
        try { req.destroy(); } catch {}
        emitFallback(xferId, err && err.message || 'src-stream-error');
        resolveDone();
      });
    });
  }

  function handle(d) {
    if (!d || typeof d.xferId !== 'string') return Promise.resolve();
    if (d.t === 'p2p-cancel') {
      cleanup(d.xferId);
      return Promise.resolve();
    }
    if (d.t === 'p2p-listen') {
      if (d.mode === 'pull') return startPullListener(d).catch((e) => emitFallback(d.xferId, e && e.message));
      if (d.mode === 'push') return startPushListener(d).catch((e) => emitFallback(d.xferId, e && e.message));
      emitFallback(d.xferId, 'unknown-mode');
      return Promise.resolve();
    }
    if (d.t === 'p2p-connect') {
      if (d.mode === 'pull') return startPullConnector(d).catch((e) => emitFallback(d.xferId, e && e.message));
      if (d.mode === 'push') return startPushConnector(d).catch((e) => emitFallback(d.xferId, e && e.message));
      emitFallback(d.xferId, 'unknown-mode');
      return Promise.resolve();
    }
    return Promise.resolve();
  }

  function stopAll() {
    for (const id of [...active.keys()]) cleanup(id);
  }

  return { handle, stopAll };
}

module.exports = { createLanP2P, crcOf, fileCrc };

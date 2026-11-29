'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const http = require('node:http');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const WEB_WIRE_URL = pathToFileURL(path.join(ROOT, 'public', 'js', 'fs-wire.js')).href;
const AGENT_WIRE_PATH = path.join(ROOT, 'agent', 'fs-wire.js');
const LAN_P2P_PATH = path.join(ROOT, 'agent', 'lan-p2p.js');

test('ESM fs-wire: constants, encodeFsFrame & decodeFsFrame roundtrip including >4GB offsets', async () => {
  const wire = await import(WEB_WIRE_URL);
  assert.equal(wire.KIND_CHUNK, 1);
  assert.equal(wire.KIND_UP, 2);
  assert.equal(wire.LAN_CHUNK, 2 * 1024 * 1024);
  assert.equal(wire.LAN_WINDOW, 16);
  assert.equal(wire.WAN_CHUNK, 512 * 1024);
  assert.equal(wire.WAN_WINDOW, 8);

  const payload = new Uint8Array([0x10, 0x20, 0x30, 0x40, 0x55, 0xaa]);
  const bigOffset = 5 * 1024 * 1024 * 1024 + 777; // > 4 GiB (tests BigUint64BE)
  const frame = wire.encodeFsFrame(wire.KIND_UP, 'u123-abc', bigOffset, payload);

  assert.equal(frame[0], 0x41);
  assert.equal(frame[1], 0x01);
  assert.equal(frame[2], wire.KIND_UP);
  assert.equal(frame[3], 8);
  assert.equal(frame.byteLength, 12 + 8 + payload.byteLength);

  // Decode from Uint8Array
  const decU8 = wire.decodeFsFrame(frame);
  assert.ok(decU8);
  assert.equal(decU8.kind, wire.KIND_UP);
  assert.equal(decU8.rid, 'u123-abc');
  assert.equal(decU8.value, bigOffset);
  assert.deepEqual(Array.from(decU8.data), Array.from(payload));

  // Decode from ArrayBuffer
  const ab = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
  const decAb = wire.decodeFsFrame(ab);
  assert.ok(decAb);
  assert.equal(decAb.kind, wire.KIND_UP);
  assert.equal(decAb.rid, 'u123-abc');
  assert.equal(decAb.value, bigOffset);
  assert.deepEqual(Array.from(decAb.data), Array.from(payload));

  // Decode empty payload (KIND_CHUNK, seq = 0)
  const emptyFrame = wire.encodeFsFrame(wire.KIND_CHUNK, 'r1', 0, new Uint8Array(0));
  const decEmpty = wire.decodeFsFrame(emptyFrame);
  assert.ok(decEmpty);
  assert.equal(decEmpty.kind, wire.KIND_CHUNK);
  assert.equal(decEmpty.rid, 'r1');
  assert.equal(decEmpty.value, 0);
  assert.equal(decEmpty.data.byteLength, 0);

  // Invalid frames return null
  assert.equal(wire.decodeFsFrame(null), null);
  assert.equal(wire.decodeFsFrame(new Uint8Array(12)), null);
  const badMagic = frame.slice();
  badMagic[0] = 0x42;
  assert.equal(wire.decodeFsFrame(badMagic), null);
  const badVer = frame.slice();
  badVer[1] = 0x02;
  assert.equal(wire.decodeFsFrame(badVer), null);
  const badKind = frame.slice();
  badKind[2] = 9;
  assert.equal(wire.decodeFsFrame(badKind), null);
  const badRidLen = frame.slice();
  badRidLen[3] = 0;
  assert.equal(wire.decodeFsFrame(badRidLen), null);
  const trunc = frame.slice(0, 12 + 7);
  assert.equal(wire.decodeFsFrame(trunc), null);
});

test('CJS/ESM fs-wire cross-codec byte-for-byte parity & LAN IP helpers', async (t) => {
  if (!fs.existsSync(AGENT_WIRE_PATH)) {
    t.skip('remote/agent/fs-wire.js not yet present');
    return;
  }
  const webWire = await import(WEB_WIRE_URL);
  const agentWire = require(AGENT_WIRE_PATH);

  assert.equal(agentWire.KIND_CHUNK, webWire.KIND_CHUNK);
  assert.equal(agentWire.KIND_UP, webWire.KIND_UP);
  assert.equal(agentWire.LAN_CHUNK, webWire.LAN_CHUNK);
  assert.equal(agentWire.LAN_WINDOW, webWire.LAN_WINDOW);
  assert.equal(agentWire.WAN_CHUNK, webWire.WAN_CHUNK);
  assert.equal(agentWire.WAN_WINDOW, webWire.WAN_WINDOW);

  const payload = crypto.randomBytes(4099);
  const bigOffset = 5 * 1024 * 1024 * 1024 + 12345;

  // Web encode -> Agent decode
  const webBuf = webWire.encodeFsFrame(webWire.KIND_UP, 'up-cross-1', bigOffset, payload);
  const agentBuf = agentWire.encodeFsFrame(agentWire.KIND_UP, 'up-cross-1', bigOffset, payload);
  assert.equal(Buffer.compare(Buffer.from(webBuf), agentBuf), 0);

  const decByAgent = agentWire.decodeFsFrame(Buffer.from(webBuf));
  assert.ok(decByAgent);
  assert.equal(decByAgent.kind, agentWire.KIND_UP);
  assert.equal(decByAgent.rid, 'up-cross-1');
  assert.equal(decByAgent.value, bigOffset);
  assert.equal(Buffer.compare(decByAgent.data, payload), 0);

  // Agent encode -> Web decode
  const agentChunk = agentWire.encodeFsFrame(agentWire.KIND_CHUNK, 'rd-cross-2', 42, payload);
  const decByWeb = webWire.decodeFsFrame(agentChunk);
  assert.ok(decByWeb);
  assert.equal(decByWeb.kind, webWire.KIND_CHUNK);
  assert.equal(decByWeb.rid, 'rd-cross-2');
  assert.equal(decByWeb.value, 42);
  assert.equal(Buffer.compare(Buffer.from(decByWeb.data), payload), 0);

  // isPrivateLanIp
  assert.equal(agentWire.isPrivateLanIp('192.168.114.6'), true);
  assert.equal(agentWire.isPrivateLanIp('::ffff:192.168.114.6'), true);
  assert.equal(agentWire.isPrivateLanIp('10.0.5.12'), true);
  assert.equal(agentWire.isPrivateLanIp('172.16.0.1'), true);
  assert.equal(agentWire.isPrivateLanIp('172.31.255.254'), true);
  assert.equal(agentWire.isPrivateLanIp('172.15.0.1'), false);
  assert.equal(agentWire.isPrivateLanIp('172.32.0.1'), false);
  assert.equal(agentWire.isPrivateLanIp('100.65.10.90'), false);   // Tailscale CGNAT
  assert.equal(agentWire.isPrivateLanIp('100.127.255.254'), false);
  assert.equal(agentWire.isPrivateLanIp('127.0.0.1'), false);
  assert.equal(agentWire.isPrivateLanIp('169.254.10.1'), false);
  assert.equal(agentWire.isPrivateLanIp('8.8.8.8'), false);
  assert.equal(agentWire.isPrivateLanIp(''), false);

  // sameSubnet24
  const match = agentWire.sameSubnet24(['10.0.0.5', '192.168.114.10'], ['192.168.114.20', '172.16.1.2']);
  assert.deepEqual(match, { ipA: '192.168.114.10', ipB: '192.168.114.20' });
  assert.equal(agentWire.sameSubnet24(['192.168.114.10'], ['192.168.115.20']), null);
  assert.equal(agentWire.sameSubnet24(['100.65.10.1'], ['100.65.10.2']), null);
});

test('lan-p2p: Pull/Push resume, CRC-32 tamper rejection, and 1.5s port-unreachable fallback', async (t) => {
  if (!fs.existsSync(LAN_P2P_PATH)) {
    t.skip('remote/agent/lan-p2p.js not yet present');
    return;
  }
  const { createLanP2P } = require(LAN_P2P_PATH);
  assert.equal(typeof createLanP2P, 'function');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-lan-p2p-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const srcDir = path.join(tmp, 'src');
  const dstDir = path.join(tmp, 'dst');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(dstDir, { recursive: true });

  const data = crypto.randomBytes(3 * 1024 * 1024 + 123);
  const srcFile = path.join(srcDir, 'sample.bin');
  fs.writeFileSync(srcFile, data);
  const expectedCrc = zlib.crc32(data) >>> 0;
  const srcStat = fs.statSync(srcFile);

  // Minimal browse shim compatible with agent/files.js
  const makeBrowse = (rootDir) => ({
    open: (p, chunkSize, opts = {}) => {
      const from = opts.from || 0;
      const st = fs.statSync(p);
      const fd = fs.openSync(p, 'r');
      let pos = from;
      return {
        ok: true,
        size: st.size,
        mtime: st.mtimeMs,
        from,
        read: async () => {
          const buf = Buffer.allocUnsafe(Math.min(chunkSize, Math.max(0, st.size - pos)));
          if (!buf.length) return null;
          const n = fs.readSync(fd, buf, 0, buf.length, pos);
          pos += n;
          return n === buf.length ? buf : buf.subarray(0, n);
        },
        close: () => { try { fs.closeSync(fd); } catch {} },
      };
    },
    writableFolder: (dir) => {
      const resolved = path.resolve(dir);
      if (!resolved.startsWith(path.resolve(rootDir))) return { ok: false, msg: 'outside root' };
      return { ok: true, dir: resolved };
    },
    fileCrc: async (p) => zlib.crc32(fs.readFileSync(p)) >>> 0,
  });

  const srcMsgs = [];
  const dstMsgs = [];
  const srcP2P = createLanP2P({ browse: makeBrowse(srcDir), sendJSON: (m) => srcMsgs.push(m) });
  const dstP2P = createLanP2P({ browse: makeBrowse(dstDir), sendJSON: (m) => dstMsgs.push(m) });

  // 1) Pull mode with pre-existing .ame-upload partial file (resume)
  const pullTarget = path.join(dstDir, 'pulled.bin');
  const pullPart = path.join(dstDir, `.pulled.bin.${data.length}.ame-upload`);
  const resumeAt = 512 * 1024;
  fs.writeFileSync(pullPart, data.subarray(0, resumeAt));

  const tokenPull = crypto.randomBytes(32).toString('hex');
  await srcP2P.handle({
    t: 'p2p-listen',
    xferId: 'xp-pull-1',
    mode: 'pull',
    host: '127.0.0.1',
    token: tokenPull,
    path: srcFile,
    size: data.length,
    mtime: srcStat.mtimeMs,
  });
  const listenPull = srcMsgs.find((m) => m.t === 'p2p-listening' && m.xferId === 'xp-pull-1');
  assert.ok(listenPull && listenPull.port > 0, 'pull listener should report bound port');

  // Verify wrong token is rejected with 401/403
  const badAuthRes = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: listenPull.port, path: '/p2p', method: 'GET',
      headers: { Authorization: 'Bearer ' + '0'.repeat(64) } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.ok(badAuthRes === 401 || badAuthRes === 403, `expected 401/403 for bad token, got ${badAuthRes}`);

  await dstP2P.handle({
    t: 'p2p-connect',
    xferId: 'xp-pull-1',
    mode: 'pull',
    host: '127.0.0.1',
    port: listenPull.port,
    token: tokenPull,
    dir: dstDir,
    name: 'pulled.bin',
    size: data.length,
    mtime: srcStat.mtimeMs,
    overwrite: true,
  });
  const pullDone = dstMsgs.find((m) => m.t === 'p2p-done' && m.xferId === 'xp-pull-1');
  assert.ok(pullDone && pullDone.ok, `pull should succeed: ${JSON.stringify(dstMsgs)}`);
  assert.equal(zlib.crc32(fs.readFileSync(pullTarget)) >>> 0, expectedCrc);
  assert.equal(fs.existsSync(pullPart), false, '.ame-upload should be renamed away');

  // 2) Push mode with pre-existing .ame-upload partial file (resume)
  const pushTarget = path.join(dstDir, 'pushed.bin');
  const pushPart = path.join(dstDir, `.pushed.bin.${data.length}.ame-upload`);
  fs.writeFileSync(pushPart, data.subarray(0, 700 * 1024));

  const tokenPush = crypto.randomBytes(32).toString('hex');
  await dstP2P.handle({
    t: 'p2p-listen',
    xferId: 'xp-push-1',
    mode: 'push',
    host: '127.0.0.1',
    token: tokenPush,
    dir: dstDir,
    name: 'pushed.bin',
    size: data.length,
    mtime: srcStat.mtimeMs,
    overwrite: true,
  });
  const listenPush = dstMsgs.find((m) => m.t === 'p2p-listening' && m.xferId === 'xp-push-1');
  assert.ok(listenPush && listenPush.port > 0, 'push listener should report bound port');

  await srcP2P.handle({
    t: 'p2p-connect',
    xferId: 'xp-push-1',
    mode: 'push',
    host: '127.0.0.1',
    port: listenPush.port,
    token: tokenPush,
    path: srcFile,
    size: data.length,
    mtime: srcStat.mtimeMs,
  });
  const pushDone = dstMsgs.find((m) => m.t === 'p2p-done' && m.xferId === 'xp-push-1');
  assert.ok(pushDone && pushDone.ok, `push should succeed: ${JSON.stringify(dstMsgs)}`);
  assert.equal(zlib.crc32(fs.readFileSync(pushTarget)) >>> 0, expectedCrc);
  assert.equal(fs.existsSync(pushPart), false);

  // 3) Tampered data / CRC mismatch in Push mode must NOT rename .ame-upload to final file
  const badToken = crypto.randomBytes(32).toString('hex');
  await dstP2P.handle({
    t: 'p2p-listen',
    xferId: 'xp-bad-crc',
    mode: 'push',
    host: '127.0.0.1',
    token: badToken,
    dir: dstDir,
    name: 'tampered.bin',
    size: 1024,
    mtime: 0,
    overwrite: true,
  });
  const listenBad = dstMsgs.find((m) => m.t === 'p2p-listening' && m.xferId === 'xp-bad-crc');
  assert.ok(listenBad && listenBad.port > 0);
  const tamperedBuf = crypto.randomBytes(1024);
  const wrongCrc = ((zlib.crc32(tamperedBuf) >>> 0) ^ 0xffffffff) >>> 0;
  const putRes = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: listenBad.port,
      path: '/p2p',
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${badToken}`,
        'Transfer-Encoding': 'chunked',
        'x-start-offset': '0',
        'x-file-size': '1024',
        Trailer: 'x-file-crc',
      },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.write(tamperedBuf);
    req.addTrailers({ 'x-file-crc': String(wrongCrc) });
    req.end();
  });
  assert.ok(putRes >= 400, `tampered CRC should fail with 4xx/5xx, got ${putRes}`);
  assert.equal(fs.existsSync(path.join(dstDir, 'tampered.bin')), false, 'tampered file must not be promoted');

  // 4) Unreachable port triggers p2p-fallback within ~1.5s
  const deadSrv = http.createServer();
  await new Promise((r) => deadSrv.listen(0, '127.0.0.1', r));
  const deadPort = deadSrv.address().port;
  await new Promise((r) => deadSrv.close(r));

  const t0 = Date.now();
  await dstP2P.handle({
    t: 'p2p-connect',
    xferId: 'xp-fallback-1',
    mode: 'pull',
    host: '127.0.0.1',
    port: deadPort,
    token: crypto.randomBytes(32).toString('hex'),
    dir: dstDir,
    name: 'never.bin',
    size: 1024,
    mtime: 0,
    overwrite: true,
  });
  const elapsed = Date.now() - t0;
  const fb = dstMsgs.find((m) => m.t === 'p2p-fallback' && m.xferId === 'xp-fallback-1');
  assert.ok(fb, 'unreachable port must emit p2p-fallback');
  assert.ok(elapsed < 2000, `fallback took too long: ${elapsed}ms`);
});

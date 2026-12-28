// Cross-machine streaming file transfer state machine for AmeMesh (2.5GbE LAN full-size auto transfer with CRC-32).
'use strict';
const crypto = require('crypto');
const path = require('path');
const {
  KIND_CHUNK,
  KIND_UP,
  encodeFsFrame,
  sameSubnet24,
} = require('../../agent/fs-wire');
const {
  MAX_TRANSFERS,
  cleanStr,
  idGen,
  crc32Of,
  normFolderPath,
  formatEnvelope,
} = require('./helpers');
const { createTransferNotifier, noticeTarget } = require('./transfer-notify');

function createMeshTransfer(ctx) {
  const {
    data,
    machines,
    save,
    recordEvent,
    checkWorkspaceAccess,
    enrichProject,
  } = ctx;

  const activeTransfers = new Map(); // readRid | upRid -> transfer state
  const activeP2P = new Map();       // xferId -> p2p transfer state
  // ctx.deliverToNode is created later (swarm): read at call time
  const notifier = createTransferNotifier({ deliver: (p, n, text) => ctx.deliverToNode(p, n, text) });

  function agentFileSock(machineName, needUpload = false) {
    const m = machines && machines.get(machineName);
    if (!m || !m.online || !m.files || !m.sockets || !m.sockets.size) return null;
    const open = [...m.sockets].reverse().filter((s) => s && s.readyState === 1);
    if (!open.length) return null;
    if (needUpload) {
      const hasUpload = m.upload || open.some((s) => s.uploadAllowed === true);
      if (!hasUpload) return null;
      return open.find((s) => s.uploadAllowed === true && s.filesAllowed !== false) ||
        open.find((s) => s.filesAllowed !== false) ||
        open[0];
    }
    return open.find((s) => s.filesAllowed === true) || open.find((s) => s.filesAllowed !== false) || open[0];
  }

  function sendAgentFs(machineName, needUpload, payload) {
    const sock = agentFileSock(machineName, needUpload);
    if (!sock) return false;
    try {
      sock.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  function sendAgentBinary(machineName, needUpload, buf) {
    const sock = agentFileSock(machineName, needUpload);
    if (!sock) return false;
    try {
      sock.send(buf, { binary: true });
      return true;
    } catch {
      return false;
    }
  }

  function completeTransfer(proj, item, dstName, finalPath, via = 'ws') {
    item.status = 'completed';
    item.error = '';
    item.updatedAt = Date.now();
    recordEvent(proj, {
      source: 'transfer',
      kind: 'auto_done',
      machine: item.toMachine,
      summary: `跨机文件自动传输完成${via === 'p2p' ? '（LAN P2P 直传）' : ''}：` + dstName,
    });
    if (finalPath) item.finalPath = cleanStr(finalPath, 600);
    // the requester hears of it, transfers finishing together in one short notice (mesh/transfer-notify.js)
    notifier.notify(proj, item, { ok: true, finalPath: finalPath || item.toPath });
  }

  function cleanupTransfer(st) {
    if (st.done) return;
    st.done = true;
    clearTimeout(st.timer);
    activeTransfers.delete(st.readRid);
    activeTransfers.delete(st.upRid);
  }

  function failTransfer(st, reason) {
    if (st.done) return;
    cleanupTransfer(st);
    st.item.status = 'pending';
    st.item.error = cleanStr(reason || '传输失败', 300);
    st.item.updatedAt = Date.now();
    save();
    // the requester learns it failed (it used to stay silent, and a report could claim the file had arrived)
    if (st.proj) notifier.notify(st.proj, st.item, { ok: false, error: st.item.error });
  }

  function touchTransfer(st) {
    clearTimeout(st.timer);
    st.timer = setTimeout(() => {
      if (st.done) return;
      sendAgentFs(st.fromMachine, false, { t: 'fs-cancel', rid: st.readRid });
      sendAgentFs(st.toMachine, true, { t: 'fs-cancel', rid: st.upRid, drop: false });
      failTransfer(st, '跨机传输超时（60秒无响应）');
    }, 60e3);
    if (st.timer.unref) st.timer.unref();
  }

  function processTransferChunk(st, i, buf) {
    const off = st.sentOff;
    st.sentOff += buf.length;
    st.crc = crc32Of(buf, st.crc);
    const endOff = off + buf.length;
    if (endOff <= st.have) {
      sendAgentFs(st.fromMachine, false, { t: 'fs-ack', rid: st.readRid, i });
      return true;
    }
    const sendOff = off < st.have ? st.have : off;
    const slice = off < st.have ? buf.subarray(st.have - off) : buf;
    st.awaitingAck.push({ i, endOff });
    const ok = st.toBin
      ? sendAgentBinary(st.toMachine, true, encodeFsFrame(KIND_UP, st.upRid, sendOff, slice))
      : sendAgentFs(st.toMachine, true, {
        t: 'fs-up',
        rid: st.upRid,
        off: sendOff,
        data: slice.toString('base64'),
      });
    if (!ok) {
      sendAgentFs(st.fromMachine, false, { t: 'fs-cancel', rid: st.readRid });
      failTransfer(st, '向目标机器发送数据块失败');
      return false;
    }
    return true;
  }

  function finishTransferReadIfReady(st) {
    if (st.done || st.upEndSent || !st.readEnded || st.phase !== 'streaming') return;
    st.upEndSent = true;
    st.phase = 'finishing';
    const ok = sendAgentFs(st.toMachine, true, { t: 'fs-up-end', rid: st.upRid, crc: st.crc >>> 0 });
    if (!ok) {
      failTransfer(st, '向目标机器发送结束校验请求失败');
    }
  }

  function startAutoTransfer(proj, item) {
    const readRid = 'mfs-r-' + crypto.randomBytes(8).toString('hex');
    const upRid = 'mfs-u-' + crypto.randomBytes(8).toString('hex');
    const remotePath = /^[A-Za-z]:[\\/]/.test(item.toPath) || /^\\\\/.test(item.toPath) ? path.win32 : path.posix;
    const fromSock = agentFileSock(item.fromMachine, false);
    const toSock = agentFileSock(item.toMachine, true);
    const fromBin = !!(fromSock && fromSock.binFs === true);
    const toBin = !!(toSock && toSock.binFs === true);
    const st = {
      proj,
      item,
      readRid,
      upRid,
      fromMachine: item.fromMachine,
      toMachine: item.toMachine,
      fromBin,
      toBin,
      dstDir: remotePath.dirname(item.toPath),
      dstName: remotePath.basename(item.toPath),
      phase: 'reading',
      size: 0,
      mtime: 0,
      have: 0,
      sentOff: 0,
      crc: 0,
      pendingChunks: [],
      awaitingAck: [],
      readEnded: false,
      upEndSent: false,
      timer: null,
      done: false,
    };
    activeTransfers.set(readRid, st);
    activeTransfers.set(upRid, st);
    touchTransfer(st);
    const ok = sendAgentFs(st.fromMachine, false, {
      t: 'fs',
      rid: readRid,
      op: 'read',
      path: item.fromPath,
      dl: true,
      ...(fromBin ? { bin: true } : {}),
    });
    if (!ok) {
      failTransfer(st, '向源机器发送读取请求失败');
    }
  }

  // ---- Layer 3: Same-subnet P2P HTTP raw stream direct transfer with automatic Layer 2 fallback ----
  function cleanupP2P(pst) {
    if (pst.done) return;
    pst.done = true;
    clearTimeout(pst.timer);
    activeP2P.delete(pst.xferId);
  }

  function fallbackP2P(pst) {
    if (pst.done) return;
    cleanupP2P(pst);
    sendAgentFs(pst.item.fromMachine, false, { t: 'p2p-cancel', xferId: pst.xferId });
    sendAgentFs(pst.item.toMachine, true, { t: 'p2p-cancel', xferId: pst.xferId });
    startAutoTransfer(pst.proj, pst.item);
  }

  function setP2PWatchdog(pst, ms) {
    clearTimeout(pst.timer);
    pst.timer = setTimeout(() => {
      if (!pst.done) fallbackP2P(pst);
    }, ms);
    if (pst.timer.unref) pst.timer.unref();
  }

  function startP2PTransfer(proj, item, fromM, toM, pair) {
    const remotePath = /^[A-Za-z]:[\\/]/.test(item.toPath) || /^\\\\/.test(item.toPath) ? path.win32 : path.posix;
    const dstDir = remotePath.dirname(item.toPath);
    const dstName = remotePath.basename(item.toPath);
    // Linux <-> Windows: always let Linux listen to avoid Windows Defender Firewall popups.
    // Same OS: default to destination listening (Push mode).
    const fromWin = fromM.platform === 'win32';
    const toWin = toM.platform === 'win32';
    const mode = (!fromWin && toWin) ? 'pull' : 'push';
    const listenerMachine = mode === 'pull' ? item.fromMachine : item.toMachine;
    const connectorMachine = mode === 'pull' ? item.toMachine : item.fromMachine;
    const listenHost = mode === 'pull' ? pair.ipA : pair.ipB;
    const token = crypto.randomBytes(32).toString('hex');

    const pst = {
      xferId: item.id,
      proj,
      item,
      mode,
      listenerMachine,
      connectorMachine,
      listenHost,
      token,
      dstDir,
      dstName,
      phase: 'listening',
      timer: null,
      done: false,
    };
    activeP2P.set(item.id, pst);
    setP2PWatchdog(pst, 4000);

    const listenPayload = mode === 'pull'
      ? { t: 'p2p-listen', xferId: item.id, mode: 'pull', host: listenHost, token, srcPath: item.fromPath }
      : { t: 'p2p-listen', xferId: item.id, mode: 'push', host: listenHost, token, dstDir, dstName, size: item.size || 0, overwrite: true, mkdir: true };

    if (!sendAgentFs(listenerMachine, mode === 'push', listenPayload)) {
      fallbackP2P(pst);
    }
  }

  function fromAgentP2P(machineObj, d) {
    if (!d || typeof d.xferId !== 'string') return false;
    const pst = activeP2P.get(d.xferId);
    if (!pst || pst.done) return true;
    const mName = typeof machineObj === 'string' ? machineObj : (machineObj && machineObj.name);
    if (mName && mName !== pst.item.fromMachine && mName !== pst.item.toMachine) return true;

    if (d.t === 'p2p-listening' || d.t === 'p2p-ready') {
      if (pst.phase !== 'listening' || !Number.isInteger(d.port) || d.port <= 0) return true;
      pst.phase = 'connecting';
      setP2PWatchdog(pst, 4000);
      const connectPayload = pst.mode === 'pull'
        ? {
          t: 'p2p-connect', xferId: pst.xferId, mode: 'pull',
          host: d.host || pst.listenHost, port: d.port, token: pst.token,
          dstDir: pst.dstDir, dstName: pst.dstName, size: pst.item.size || 0, overwrite: true, mkdir: true,
        }
        : {
          t: 'p2p-connect', xferId: pst.xferId, mode: 'push',
          host: d.host || pst.listenHost, port: d.port, token: pst.token,
          srcPath: pst.item.fromPath,
        };
      if (!sendAgentFs(pst.connectorMachine, pst.mode === 'pull', connectPayload)) {
        fallbackP2P(pst);
      }
      return true;
    }

    if (d.t === 'p2p-progress') {
      pst.phase = 'transferring';
      setP2PWatchdog(pst, 60e3);
      if (Number.isSafeInteger(d.total) && d.total > 0 && pst.item.size !== d.total) {
        pst.item.size = d.total;
        pst.item.updatedAt = Date.now();
      }
      return true;
    }

    if (d.t === 'p2p-done') {
      cleanupP2P(pst);
      if (Number.isSafeInteger(d.size) && d.size >= 0) pst.item.size = d.size;
      completeTransfer(pst.proj, pst.item, pst.dstName, d.path || pst.item.toPath, 'p2p');
      return true;
    }

    if (d.t === 'p2p-fallback') {
      fallbackP2P(pst);
      return true;
    }
    return false;
  }

  function fromAgentBinary(machineObj, frame) {
    if (!frame || frame.kind !== KIND_CHUNK || typeof frame.rid !== 'string' || !frame.rid.startsWith('mfs-')) return false;
    const st = activeTransfers.get(frame.rid);
    if (!st || st.done) return true;
    const mName = typeof machineObj === 'string' ? machineObj : (machineObj && machineObj.name);
    if (frame.rid !== st.readRid || (mName && mName !== st.fromMachine)) return true;

    touchTransfer(st);
    if (st.phase === 'up_opening' || st.phase === 'reading') {
      if (st.pendingChunks.length < 32) st.pendingChunks.push({ i: frame.value, buf: frame.data });
    } else if (st.phase === 'streaming') {
      processTransferChunk(st, frame.value, frame.data);
    }
    return true;
  }

  function fromAgentFs(machineObj, d) {
    if (!d || typeof d.rid !== 'string' || !d.rid.startsWith('mfs-')) return false;
    const st = activeTransfers.get(d.rid);
    if (!st || st.done) return true;
    const mName = typeof machineObj === 'string' ? machineObj : (machineObj && machineObj.name);
    if (d.rid === st.readRid && mName && mName !== st.fromMachine) return true;
    if (d.rid === st.upRid && mName && mName !== st.toMachine) return true;

    touchTransfer(st);

    if (d.rid === st.readRid) {
      if (d.t === 'fs-res') {
        if (!d.ok) {
          const rawMsg = String(d.msg || '');
          const hint = /不在允许浏览的范围内/.test(rawMsg)
            ? `${rawMsg}（请检查源机器「${st.fromMachine}」本地 agent.json 的 files.roots 是否已包含该路径）`
            : rawMsg;
          failTransfer(st, '读取源文件失败：' + hint);
          return true;
        }
        const sz = Number(d.size) || 0;
        st.size = sz;
        st.mtime = Number.isFinite(d.mtime) ? d.mtime : 0;
        st.item.size = sz;
        st.item.updatedAt = Date.now();
        st.phase = 'up_opening';
        save();
        const ok = sendAgentFs(st.toMachine, true, {
          t: 'fs',
          rid: st.upRid,
          op: 'up-open',
          path: st.dstDir,
          name: st.dstName,
          size: sz,
          mtime: st.mtime,
          overwrite: true,
          mkdir: true, // a missing target folder is created on the target machine (inside its allowed roots)
          ...(st.toBin ? { bin: true } : {}),
        });
        if (!ok) {
          sendAgentFs(st.fromMachine, false, { t: 'fs-cancel', rid: st.readRid });
          failTransfer(st, '向目标机器发送写入请求失败');
        }
        return true;
      }
      if (d.t === 'fs-chunk') {
        const buf = typeof d.data === 'string' ? Buffer.from(d.data, 'base64') : Buffer.alloc(0);
        if (st.phase === 'up_opening' || st.phase === 'reading') {
          if (st.pendingChunks.length < 16) st.pendingChunks.push({ i: d.i, buf });
        } else if (st.phase === 'streaming') {
          processTransferChunk(st, d.i, buf);
        }
        return true;
      }
      if (d.t === 'fs-end') {
        st.readEnded = true;
        finishTransferReadIfReady(st);
        return true;
      }
      return true;
    }

    if (d.rid === st.upRid) {
      if (d.t === 'fs-res') {
        if (!d.ok) {
          sendAgentFs(st.fromMachine, false, { t: 'fs-cancel', rid: st.readRid });
          const rawMsg = String(d.msg || '');
          const hint = /不在允许浏览的范围内/.test(rawMsg)
            ? `${rawMsg}（请检查目标机器「${st.toMachine}」本地 agent.json 的 files.roots 是否已包含该路径）`
            : rawMsg;
          failTransfer(st, '目标写入失败：' + hint);
          return true;
        }
        st.have = Number.isSafeInteger(d.have) && d.have > 0 ? d.have : 0;
        st.phase = 'streaming';
        const buffered = st.pendingChunks.splice(0, st.pendingChunks.length);
        for (const c of buffered) {
          if (!processTransferChunk(st, c.i, c.buf)) return true;
        }
        finishTransferReadIfReady(st);
        return true;
      }
      if (d.t === 'fs-up-ack') {
        if (d.checking) return true;
        while (
          st.awaitingAck.length > 0 &&
          (typeof d.have !== 'number' || st.awaitingAck[0].endOff <= d.have)
        ) {
          const acked = st.awaitingAck.shift();
          sendAgentFs(st.fromMachine, false, { t: 'fs-ack', rid: st.readRid, i: acked.i });
        }
        return true;
      }
      if (d.t === 'fs-up-done') {
        if (d.ok) {
          cleanupTransfer(st);
          completeTransfer(st.proj, st.item, st.dstName, d.path || st.item.toPath, 'ws');
        } else {
          failTransfer(st, d.msg || '传输校验失败');
        }
        return true;
      }
    }
    return true;
  }

  function requestTransfer({
    projectId,
    fromMachine,
    fromPath,
    toMachine,
    toPath,
    size = 0,
    mode = '',
    notifyNodeId = '',
    requesterNodeId = '',
    note = '',
  }) {
    const proj = projectId ? data.projects.find((x) => x.id === projectId) : data.projects[0];
    if (!proj) return { ok: false, msg: '请先创建或指定协同项目' };
    const cleanFromM = cleanStr(fromMachine, 60), cleanFromP = cleanStr(fromPath, 600);
    const cleanToM = cleanStr(toMachine, 60), cleanToP = cleanStr(toPath, 600);
    if (!cleanFromM || !cleanFromP || !cleanToM || !cleanToP) return { ok: false, msg: '源路径和目标路径不能为空' };
    if (cleanFromM === cleanToM && normFolderPath(cleanFromP) === normFolderPath(cleanToP)) {
      return { ok: false, msg: '源路径与目标路径完全相同，无需传输' };
    }

    const remotePath = /^[A-Za-z]:[\\/]/.test(cleanToP) || /^\\\\/.test(cleanToP) ? path.win32 : path.posix;
    const dstCheck = checkWorkspaceAccess(proj, cleanToM, remotePath.dirname(cleanToP), true);
    if (!dstCheck.ok) return dstCheck;

    const numSize = +size || 0;
    const finalMode = mode === 'manual_disk' ? 'manual_disk' : 'auto';
    const item = {
      id: idGen('xfer'),
      fromMachine: cleanFromM,
      fromPath: cleanFromP,
      toMachine: cleanToM,
      toPath: cleanToP,
      size: numSize,
      mode: finalMode,
      status: 'pending',
      notifyNodeId: cleanStr(notifyNodeId, 40),
      requesterNodeId: cleanStr(requesterNodeId, 40),
      note: cleanStr(note, 500),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    proj.transfers = proj.transfers || [];
    if (proj.transfers.length >= MAX_TRANSFERS) proj.transfers.pop();
    proj.transfers.unshift(item);

    if (finalMode === 'auto') {
      const fromSock = agentFileSock(cleanFromM, false);
      const toSock = agentFileSock(cleanToM, true);
      if (fromSock && toSock) {
        item.status = 'transferring';
        item.error = '';
        save();
        const fromM = machines && machines.get(cleanFromM);
        const toM = machines && machines.get(cleanToM);
        const pair = cleanFromM !== cleanToM && fromSock.p2pFs === true && toSock.p2pFs === true
          ? sameSubnet24(fromM && fromM.lanIps, toM && toM.lanIps)
          : null;
        if (pair) {
          startP2PTransfer(proj, item, fromM, toM, pair);
        } else {
          startAutoTransfer(proj, item);
        }
        return { ok: true, transfer: item, project: enrichProject(proj) };
      }
      const fromM = machines && machines.get(cleanFromM);
      const toM = machines && machines.get(cleanToM);
      const toHasUpload = toM && (toM.upload || [...(toM.sockets || [])].some((s) => s && s.readyState === 1 && s.uploadAllowed === true));
      if (!fromM || !fromM.online) item.error = `源机器「${cleanFromM}」不在线`;
      else if (!fromM.files) item.error = `源机器「${cleanFromM}」未开启文件服务`;
      else if (!fromSock) item.error = `源机器「${cleanFromM}」无可用文件连接`;
      else if (!toM || !toM.online) item.error = `目标机器「${cleanToM}」不在线`;
      else if (!toM.files) item.error = `目标机器「${cleanToM}」未开启文件服务`;
      else if (!toHasUpload) item.error = `目标机器「${cleanToM}」未开启文件上传`;
      else item.error = `目标机器「${cleanToM}」无可用上传连接`;
    }

    save();
    return { ok: true, transfer: item, project: enrichProject(proj) };
  }

  async function confirmTransfer(projectId, transferId, { newToPath = '', wake = true } = {}) {
    const proj = data.projects.find((x) => x.id === projectId);
    if (!proj) return { ok: false, msg: '找不到该项目' };
    const xfer = (proj.transfers || []).find((t) => t.id === transferId);
    if (!xfer) return { ok: false, msg: '找不到该文件传输记录' };
    for (const st of activeTransfers.values()) {
      if (st.item === xfer && !st.done) {
        sendAgentFs(st.fromMachine, false, { t: 'fs-cancel', rid: st.readRid });
        sendAgentFs(st.toMachine, true, { t: 'fs-cancel', rid: st.upRid, drop: true });
        cleanupTransfer(st);
      }
    }
    const pst = activeP2P.get(xfer.id);
    if (pst && !pst.done) {
      cleanupP2P(pst);
      sendAgentFs(xfer.fromMachine, false, { t: 'p2p-cancel', xferId: xfer.id });
      sendAgentFs(xfer.toMachine, true, { t: 'p2p-cancel', xferId: xfer.id });
    }
    if (typeof newToPath === 'string' && newToPath.trim()) {
      xfer.toPath = cleanStr(newToPath, 600);
    }
    xfer.status = 'completed';
    xfer.updatedAt = Date.now();
    save();

    const targetNode = noticeTarget(proj, xfer);

    if (wake && targetNode) {
      const msg = formatEnvelope({
        project: proj,
        toNode: targetNode,
        type: 'handoff_ready',
        text: `超大文件已通过人工硬盘拷贝就位：源 [${xfer.fromMachine}:${xfer.fromPath}] -> 目标 [${xfer.toMachine}:${xfer.toPath}]。请直接读取该路径继续后续任务。`,
      });
      await ctx.deliverToNode(proj, targetNode, msg, { forceWake: true });
    }
    return { ok: true, transfer: xfer, project: enrichProject(proj) };
  }

  return {
    fromAgentFs,
    fromAgentBinary,
    fromAgentP2P,
    requestTransfer,
    confirmTransfer,
  };
}

module.exports = { createMeshTransfer };

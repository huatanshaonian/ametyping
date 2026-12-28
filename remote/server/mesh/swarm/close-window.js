// AmeMesh Swarm: closing a node's terminal window (archive, handoff, spawn timeout) and saying whether it is really gone.
'use strict';

function createSwarmCloseWindow(ctx) {
  const { sendToAgent, closeNodeForMachine, liveSessionOf } = ctx;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // /exit first when the session is live, then the agent kills whatever is left of the node's processes (by
  // AME_NODE_ID, then the window PID recorded at launch). Typing /exit alone proves nothing: the window counts as
  // closed only when the agent killed it or found nothing of it left. -> { closed, exitSent, detail }
  async function closeNodeWindow(target, { exitWaitMs = 0 } = {}) {
    if (!target || target.role === 'master') return { closed: false, exitSent: false, detail: '安全保护：禁止关闭主控会话终端' };
    let exitSent = false;
    if (target.sessionId && target.machine) {
      const live = liveSessionOf(target.machine, target.sessionId);
      if (live && live.online && live.state !== 'history' && live.state !== 'ended') {
        const r = await sendToAgent(target.machine, { t: 'send', id: target.sessionId, text: '/exit' });
        exitSent = Boolean(r && r.ok);
        if (exitSent && exitWaitMs > 0) await sleep(exitWaitMs);
      }
    }
    if (!target.machine || typeof closeNodeForMachine !== 'function') {
      return { closed: false, exitSent, detail: exitSent ? '已发送 /exit，但无法确认窗口已关闭' : '无法关闭（没有机器信息）' };
    }
    const k = await closeNodeForMachine(target.machine, target.id, target.role, {
      ...(target.launchPid ? { launchPid: target.launchPid } : {}),
      ...(target.sessionId ? { sessionId: target.sessionId } : {}),
    });
    const killed = Boolean(k && k.closed);
    const nothingLeft = Boolean(k && k.ok && !k.closed && k.gone === true);   // the agent looked and found none of it
    const closed = killed || nothingLeft;
    const detail = String((k && k.detail) || (k && k.msg) || (closed ? '' : '机器没有回应'));
    return { closed, exitSent, detail };
  }

  return { closeNodeWindow };
}

module.exports = { createSwarmCloseWindow };

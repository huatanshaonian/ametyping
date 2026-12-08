// AmeMesh Swarm recovery: quota-exhaustion failover and L3 idle auto-judge.
'use strict';
const { judgeL3Stall } = require('../../mesh-auto-judge');
const {
  TOOLS,
  cleanStr,
  normFolderPath,
  mentionTokenOf,
  deliverPromptFor,
} = require('../helpers');

function createSwarmRecovery(ctx, { postBoard, projectModelCounts, getConcurrencyCaps, activeModelCounts, machineHarnesses }) {
  const {
    dataDir,
    machines,
    getMagpie,
    getEgress,
    notify,
    pendingSpawns,
    save,
    recordEvent,
    roleStore,
    board,
    modelRouter,
    sendToAgent,
    liveSessionOf,
  } = ctx;

  async function handleQuotaExhausted(proj, node, reason = 'quota') {
    if (!proj || !node) return;
    const prevKey = `${node.tool || 'claude'}|${node.model || ''}`;
    modelRouter.markCooldown(node.tool || 'claude', node.model || '', reason);
    const masterNode = (proj.nodes || []).find((n) => n.role === 'master' && n.id !== node.id);
    const masterMention = `${mentionTokenOf(masterNode)} `;

    if (node.pool) {
      const exclude = [prevKey];
      const relayCwd = node.cwd || ((proj.workspaces || []).find((w) => w.machine === node.machine) || {}).path || '';
      const roleDef = roleStore.get(node.role);
      const availHarnesses = machineHarnesses(node.machine);

      const liveM = machines && machines.get(node.machine);
      const liveSess = liveM && liveM.sessions && node.sessionId ? liveM.sessions.get(node.sessionId) : null;
      const recentLines = liveSess && Array.isArray(liveSess.lines)
        ? liveSess.lines.filter((l) => l && l.text).slice(-10).map((l) => `  - ${String(l.text).slice(0, 180)}`)
        : [];
      const recentBoard = board.read(proj.id, { since: 0, limit: 12 }).entries || [];
      const boardSummary = recentBoard.slice(-6).map((e) => `  - #${e.seq} [${e.agent}]: ${String(e.text || '').replace(/\s+/g, ' ').slice(0, 160)}`);
      const myTasks = (proj.tasks || []).filter((t) => t.status !== 'done' && (!t.ownerNodeId || t.ownerNodeId === node.id));

      for (let attempt = 0; attempt < 10; attempt++) {
        const pick = modelRouter.selectCandidate(node.pool, {
          exclude,
          activeCounts: activeModelCounts(),
          availableHarnesses: availHarnesses.length ? availHarnesses : null,
          projectCounts: projectModelCounts(proj),
          concurrencyCaps: getConcurrencyCaps(),
        });
        if (!pick.ok || !pick.candidate) break;
        const fb = pick.candidate;
        const fbTool = TOOLS.includes(fb.harness) ? fb.harness : 'claude';
        const fbModel = fb.model || '';
        const fbKey = `${fb.harness}|${fbModel}`;

        await postBoard({
          projectId: proj.id,
          agent: '模型路由',
          kind: 'watchdog',
          text: `节点 ${node.alias || node.id} (${node.tool}${node.model ? ':' + node.model : ''}) 命中额度/限流熔断（${cleanStr(reason, 80)}），自动回落至 ${fbTool}${fbModel ? ':' + fbModel : ''}（模型池 ${node.pool}）接力执行。`,
          skipWake: true,
        });

        if (!relayCwd) {
          node.tool = fbTool;
          node.model = fbModel;
          node.updatedAt = Date.now();
          save();
          return;
        }

        const sinceSeq = Math.max(0, node.lastReadSeq || 0);
        const relayLines = [
          `[AmeMesh 跨 Harness 上下文完整接力 | 项目：${proj.name}]`,
          `- 接管节点：${node.alias || node.id} (projectId="${proj.id}", nodeId="${node.id}")`,
          `- 接力原因：原模型 ${prevKey} 额度耗尽/限流，由模型池「${node.pool}」自动切换至 ${fbTool}${fbModel ? ':' + fbModel : ''}`,
          roleDef && roleDef.body ? `- 角色规范（${roleDef.name}）：\n${roleDef.body}` : null,
          roleDef && roleDef.readOnly ? '- [只读角色硬约束] 你是只读验收角色，严禁修改任何业务代码或产出文件。' : null,
          fb.quirks ? `- 模型微调提示：${fb.quirks}` : null,
          node.goal ? `- 当前目标：${node.goal}` : null,
          node.stopCondition ? `- 停机条件：${node.stopCondition}` : null,
          Array.isArray(node.boundaries) && node.boundaries.length ? `- 允许修改边界（Boundaries）：${node.boundaries.join(', ')}` : null,
          Array.isArray(node.doneWhen) && node.doneWhen.length ? `- 验收条件（Done When）：\n${node.doneWhen.map((x, i) => `  ${i + 1}. ${String(x).replace(/^\s*\d+[\.\)、]\s*/, '')}`).join('\n')}` : null,
          Array.isArray(node.checks) && node.checks.length ? `- 必跑验证命令：${node.checks.join(' ; ')}` : null,
          node.lastReport ? `- 上次阶段汇报：${node.lastReport.slice(0, 400)}` : null,
          myTasks.length ? `- 待完成任务：\n${myTasks.map((t) => `  - [${t.id}] (${t.status}) ${t.title}`).join('\n')}` : null,
          recentLines.length ? `- 前任会话最后进展（上下文继承）：\n${recentLines.join('\n')}` : null,
          boardSummary.length ? `- 最近黑板记录：\n${boardSummary.join('\n')}` : null,
          `- 如需更多历史细节可调用 mesh_board_read(since=${sinceSeq})，请基于上述继承上下文无缝继续完成任务。`,
        ].filter(Boolean);

        const prevTool = node.tool;
        const prevModel = node.model;
        const prevSid = node.sessionId;
        node.tool = fbTool;
        node.model = fbModel;
        node.sessionId = '';
        node.reviewStatus = 'running';
        node.lastAct = '';
        node.updatedAt = Date.now();

        const spKey = `${node.machine}|${normFolderPath(relayCwd)}`;
        const spList = pendingSpawns.get(spKey) || [];
        spList.push({ projectId: proj.id, nodeId: node.id, t0: Date.now() });
        pendingSpawns.set(spKey, spList);

        const launchRes = await sendToAgent(node.machine, {
          t: 'launch',
          cwd: relayCwd,
          prompt: deliverPromptFor(fbTool, relayLines.join('\n').slice(0, 7800)),
          tool: fbTool,
          ...(fbModel ? { model: fbModel } : {}),
          meshEnv: { AME_PROJECT_ID: proj.id, AME_NODE_ID: node.id },
        });
        if (launchRes && launchRes.ok) {
          save();
          return;
        }
        const rem = (pendingSpawns.get(spKey) || []).filter((x) => x.nodeId !== node.id);
        if (rem.length) pendingSpawns.set(spKey, rem);
        else pendingSpawns.delete(spKey);
        node.tool = prevTool;
        node.model = prevModel;
        node.sessionId = prevSid;
        modelRouter.markCooldown(fb.harness, fbModel, (launchRes && launchRes.msg) || 'relay_launch_failed');
        exclude.push(fbKey);
      }

      node.watchdogAlert = { code: 'POOL_EXHAUSTED', label: '模型池全部耗尽', at: Date.now() };
      recordEvent(proj, {
        source: 'watchdog',
        kind: 'POOL_EXHAUSTED',
        machine: node.machine,
        nodeId: node.id,
        summary: `模型池「${node.pool}」内所有候选均已冷却或耗尽`,
        payload: { pool: node.pool, reason: cleanStr(reason, 120) },
      });
      await postBoard({
        projectId: proj.id,
        agent: '模型路由',
        kind: 'watchdog',
        text: `${masterMention}[模型池耗尽] 节点 ${node.alias || node.id} 所属模型池「${node.pool}」内所有候选模型均已冷却或耗尽（原因：${cleanStr(reason, 120)}），请介入降级模型组或等待额度重置。`,
      });
      if (typeof notify === 'function') {
        notify({
          title: '看门狗 · 模型池全部耗尽',
          body: `${proj.name} / 模型池「${node.pool}」内所有候选均不可用`,
          tag: `pool-exhausted-${proj.id}-${node.pool}`,
          url: `/#proj=${proj.id}`,
        });
      }
      save();
      return;
    }

    recordEvent(proj, {
      source: 'watchdog',
      kind: 'QUOTA_EXHAUSTED',
      machine: node.machine,
      nodeId: node.id,
      summary: `节点 ${node.alias || node.id} (${prevKey}) 额度耗尽，已熔断冷却`,
      payload: { reason: cleanStr(reason, 120) },
    });
    await postBoard({
      projectId: proj.id,
      agent: '模型路由',
      kind: 'watchdog',
      text: `${masterMention}[额度耗尽] 节点 ${node.alias || node.id} (${prevKey}) 触发额度/限流熔断，未绑定模型池无法自动回落，请手动处理。`,
    });
    if (typeof notify === 'function') {
      notify({
        title: '看门狗 · 节点额度耗尽',
        body: `${proj.name} / ${node.alias || node.id} (${prevKey}) 额度耗尽`,
        tag: `quota-${node.id}`,
        url: `/#proj=${proj.id}`,
      });
    }
    save();
  }

  async function handleL3Idle(proj, masterNode) {
    if (!proj || !masterNode || proj.deliveryGate !== 'L3' || proj.autoJudgeDone === true) return null;
    proj.lastAutoJudgeAt = Date.now();
    const live = liveSessionOf(masterNode.machine, masterNode.sessionId);
    const masterLastOutput = [
      masterNode.lastReport || '',
      (live && (live.tail || live.lastAct || live.preview)) || '',
    ].filter(Boolean).join('\n---\n');
    let boardEntries = [];
    try {
      const b = board.read(proj.id, { since: 0, limit: 30 });
      boardEntries = (b && Array.isArray(b.entries)) ? b.entries.slice(-15) : [];
    } catch {}

    const count = Number(proj.autoJudgeCount) || 0;
    const cap = Number(proj.maxAutoJudge) || 5;
    const verdictRes = await judgeL3Stall({
      project: proj,
      masterLastOutput,
      boardEntries,
      autoJudgeCount: count,
      maxAutoJudge: cap,
      dataDir,
      egress: typeof getEgress === 'function' ? getEgress() : null,
      magpie: typeof getMagpie === 'function' ? getMagpie() : null,
    });

    const tagInfo = `${verdictRes.provider}${verdictRes.model ? ' · ' + verdictRes.model : ''}`;
    if (verdictRes.verdict === 'CONTINUE' && verdictRes.followupPrompt) {
      proj.autoJudgeCount = count + 1;
      recordEvent(proj, {
        source: 'watchdog',
        kind: 'L3_AUTO_CONTINUE',
        machine: masterNode.machine,
        nodeId: masterNode.id,
        summary: `L3 裁判续推 (${proj.autoJudgeCount}/${cap})：${verdictRes.reason}`,
        payload: { provider: verdictRes.provider, model: verdictRes.model },
      });
      try {
        await postBoard({
          projectId: proj.id,
          agent: 'L3 裁判',
          kind: 'control',
          text: `[L3 自动续推 ${proj.autoJudgeCount}/${cap} · ${tagInfo}] ${verdictRes.reason}`,
        });
      } catch {}
      await sendToAgent(masterNode.machine, {
        t: 'send',
        id: masterNode.sessionId,
        text: `[L3 Auto-Mode 裁判指令 ${proj.autoJudgeCount}/${cap}]\n${verdictRes.followupPrompt}`,
      });
      save();
      return verdictRes;
    }

    proj.autoJudgeDone = true;
    const isDone = verdictRes.verdict === 'DONE';
    recordEvent(proj, {
      source: 'watchdog',
      kind: isDone ? 'L3_AUTO_DONE' : 'L3_AUTO_ESCALATE',
      machine: masterNode.machine,
      nodeId: masterNode.id,
      summary: `L3 裁判${isDone ? '确认完成' : '请求人工介入'}：${verdictRes.reason}`,
      payload: { verdict: verdictRes.verdict, provider: verdictRes.provider, model: verdictRes.model },
    });
    try {
      await postBoard({
        projectId: proj.id,
        agent: 'L3 裁判',
        kind: isDone ? 'control' : 'alert',
        text: `[L3 裁判 · ${verdictRes.verdict} · ${tagInfo}] ${verdictRes.reason}`,
      });
    } catch {}
    if (typeof notify === 'function') {
      try {
        notify({
          title: isDone ? `L3 项目已完成 · ${proj.name}` : `L3 项目需人工拍板 · ${proj.name}`,
          body: `${verdictRes.reason}（已自动续推 ${count}/${cap} 轮）`,
          tag: `l3-judge-${proj.id}`,
          url: `/#proj=${proj.id}`,
        });
      } catch {}
    }
    save();
    return verdictRes;
  }

  return { handleQuotaExhausted, handleL3Idle };
}

module.exports = { createSwarmRecovery };

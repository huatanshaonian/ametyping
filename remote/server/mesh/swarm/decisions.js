// AmeMesh Swarm human decisions: file-ref parsing, option/context normalization and decision queue.
'use strict';
const { cleanStr, normalizeStrArray, idGen, shortSidLabel } = require('../helpers');

function createSwarmDecisions(ctx, { postBoard }) {
  const {
    notify,
    save,
    recordEvent,
    board,
    enrichProject,
    ensureMasterSessionBind,
    resolveCaller,
  } = ctx;
  // its phone notification's tag; once decided or set aside it leaves the page's 通知中心 (push/notices.js)
  const decisionTag = (proj, dec) => `decision-${proj.id}-${dec.id}`;
  const quietNotice = (proj, dec) => {
    if (typeof notify !== 'function') return;
    try { Promise.resolve(notify({ tag: decisionTag(proj, dec), resolve: true, quiet: true })).catch(() => {}); } catch {}
  };

  // ---------- Human-in-the-loop Decision Queue (Non-blocking bypass + Context Deep Links) ----------
  function parseFileRefSpec(raw, defaultMachine = '') {
    const s = String(raw || '').trim();
    if (!s) return null;
    // Match trailing :line or :line-endLine (careful not to strip Windows drive letter C:\...)
    let filePath = s;
    let line = 0;
    let endLine = 0;
    const m = /^(.+?):(\d+)(?:-(\d+))?$/.exec(s);
    if (m && m[1].length > 1) {
      filePath = m[1].trim();
      line = parseInt(m[2], 10) || 0;
      endLine = m[3] ? (parseInt(m[3], 10) || 0) : 0;
    }
    const base = filePath.split(/[\\/]/).filter(Boolean).pop() || filePath;
    return {
      type: 'file',
      machine: cleanStr(defaultMachine, 60),
      path: cleanStr(filePath, 400),
      ...(line > 0 ? { line } : {}),
      ...(endLine > line ? { endLine } : {}),
      label: line > 0 ? `${base}:${line}${endLine > line ? '-' + endLine : ''}` : base,
    };
  }

  function normalizeDecisionOptions(rawOptions, defaultOptionRaw = '') {
    const arr = Array.isArray(rawOptions) ? rawOptions : [];
    const out = [];
    const seen = new Set();
    const defLow = cleanStr(defaultOptionRaw, 120).toLowerCase();
    for (let i = 0; i < arr.length && out.length < 10; i++) {
      const item = arr[i];
      if (!item) continue;
      if (typeof item === 'string') {
        const lbl = cleanStr(item, 160);
        if (!lbl) continue;
        const oid = `opt${out.length + 1}`;
        seen.add(oid);
        out.push({
          id: oid,
          label: lbl,
          detail: '',
          recommended: Boolean(defLow && (oid === defLow || lbl.toLowerCase() === defLow)),
        });
      } else if (typeof item === 'object') {
        const lbl = cleanStr(item.label || item.title || item.text || item.id, 160);
        if (!lbl) continue;
        let oid = cleanStr(item.id, 40) || `opt${out.length + 1}`;
        while (seen.has(oid)) oid = `${oid}_${out.length + 1}`;
        seen.add(oid);
        const rec = Boolean(item.recommended || (defLow && (oid.toLowerCase() === defLow || lbl.toLowerCase() === defLow)));
        out.push({
          id: oid,
          label: lbl,
          detail: cleanStr(item.detail || item.desc || item.prosCons || '', 300),
          recommended: rec,
        });
      }
    }
    return out;
  }

  function normalizeContextRefs(proj, rawRefs = [], { sourceNode = null, defaultMachine = '', channel = 'main', boardRefs = [], files = [], taskIds = [], quote = '', ts = 0 } = {}) {
    const refs = [];
    const keys = new Set();
    const pushRef = (r) => {
      if (!r || !r.type) return;
      const key = r.type === 'session' ? `session:${r.machine}:${r.sessionId}:${r.quote || ''}:${r.turnIndex || ''}`
        : r.type === 'board' ? `board:${r.channel || 'main'}:${r.seq}`
        : r.type === 'file' ? `file:${r.machine}:${r.path}:${r.line || 0}`
        : r.type === 'task' ? `task:${r.taskId}`
        : '';
      if (!key || keys.has(key)) return;
      keys.add(key);
      refs.push(r);
    };

    for (const item of Array.isArray(rawRefs) ? rawRefs.slice(0, 20) : []) {
      if (!item || typeof item !== 'object') continue;
      const type = cleanStr(item.type, 20).toLowerCase();
      if (type === 'session') {
        const targetNode = item.nodeId ? (proj.nodes || []).find((n) => n.id === item.nodeId || n.alias === item.nodeId) : null;
        const mach = cleanStr(item.machine || (targetNode && targetNode.machine) || defaultMachine, 60);
        const sid = cleanStr(item.sessionId || (targetNode && targetNode.sessionId), 120);
        if (mach && sid) {
          pushRef({
            type: 'session',
            machine: mach,
            sessionId: sid,
            nodeId: cleanStr(item.nodeId || (targetNode && targetNode.id) || '', 60),
            label: cleanStr(item.label || (targetNode ? `会话 · ${targetNode.alias || targetNode.id}` : '定位会话上下文'), 80),
            ...(item.quote ? { quote: cleanStr(item.quote, 200) } : {}),
            ...(Number.isInteger(item.turnIndex) && item.turnIndex >= 0 ? { turnIndex: item.turnIndex } : {}),
            ...(Number(item.ts) > 0 ? { ts: Number(item.ts) } : {}),
          });
        }
      } else if (type === 'board') {
        const seq = parseInt(item.seq, 10);
        if (Number.isSafeInteger(seq) && seq > 0) {
          pushRef({
            type: 'board',
            seq,
            channel: cleanStr(item.channel || channel, 40) || 'main',
            label: cleanStr(item.label || `黑板 #${seq}`, 60),
          });
        }
      } else if (type === 'file') {
        const fpath = cleanStr(item.path, 400);
        if (fpath) {
          const line = parseInt(item.line, 10) || 0;
          const endLine = parseInt(item.endLine || item.to, 10) || 0;
          const base = fpath.split(/[\\/]/).filter(Boolean).pop() || fpath;
          pushRef({
            type: 'file',
            machine: cleanStr(item.machine || defaultMachine, 60),
            path: fpath,
            ...(line > 0 ? { line } : {}),
            ...(endLine > line ? { endLine } : {}),
            label: cleanStr(item.label || (line > 0 ? `${base}:${line}${endLine > line ? '-' + endLine : ''}` : base), 80),
          });
        }
      } else if (type === 'task') {
        const tid = cleanStr(item.taskId || item.id, 40);
        if (tid) {
          const tObj = (proj.tasks || []).find((t) => t.id === tid);
          pushRef({
            type: 'task',
            taskId: tid,
            label: cleanStr(item.label || (tObj ? `[${tid}] ${tObj.title}` : `[${tid}]`), 80),
          });
        }
      }
    }

    // Auto-attach caller/source session context link so user can jump straight to 糖糖看板
    if (sourceNode && sourceNode.machine && sourceNode.sessionId) {
      pushRef({
        type: 'session',
        machine: sourceNode.machine,
        sessionId: sourceNode.sessionId,
        nodeId: sourceNode.id,
        label: `定位会话 · ${sourceNode.alias || sourceNode.id}`,
        ...(quote ? { quote: cleanStr(quote, 200) } : {}),
        ...(ts > 0 ? { ts } : {}),
      });
    }

    for (const seq of boardRefs) {
      const n = parseInt(seq, 10);
      if (Number.isSafeInteger(n) && n > 0) {
        pushRef({ type: 'board', seq: n, channel, label: `黑板 #${n}` });
      }
    }

    for (const rawFile of files) {
      const parsed = parseFileRefSpec(rawFile, defaultMachine);
      if (parsed) pushRef(parsed);
    }

    for (const tid of taskIds) {
      const tObj = (proj.tasks || []).find((t) => t.id === tid);
      pushRef({
        type: 'task',
        taskId: tid,
        label: tObj ? `[${tid}] ${tObj.title}` : `[${tid}]`,
      });
    }

    return refs.slice(0, 20);
  }

  async function manageDecision(d = {}) {
    const rawAct = cleanStr(d.action, 20).toLowerCase() || 'list';
    const action = rawAct === 'create' || rawAct === 'add' ? 'ask'
      : rawAct === 'reply' || rawAct === 'answer' ? 'resolve'
      : rawAct === 'cancel' ? 'dismiss'
      : rawAct;
    // `list` is read-only: resolving the caller must not late-bind a session (resolveCaller's
    // maybeBindNodeSession path), otherwise a plain listing would mutate the empty Master slot.
    const resolved = resolveCaller({
      projectId: d.projectId,
      nodeId: d.fromNodeId || d.nodeId,
      machine: d.fromMachine || d.machine,
      sessionId: d.fromSessionId || d.sessionId,
      callerCwd: d.callerCwd || d.cwd,
      readOnly: action === 'list',
    });
    const proj = resolved.project;
    if (!proj) return { ok: false, msg: '找不到所属项目' };
    proj.decisions = Array.isArray(proj.decisions) ? proj.decisions : [];
    proj.tasks = Array.isArray(proj.tasks) ? proj.tasks : [];

    let fromNode = resolved.node || null;

    // Bind only for write actions.
    if (action !== 'list' && !fromNode && (d.fromMachine || d.machine) && (d.fromSessionId || d.sessionId)) {
      const bindRes = ensureMasterSessionBind(proj, {
        machine: d.fromMachine || d.machine,
        sessionId: d.fromSessionId || d.sessionId,
        callerCwd: d.callerCwd || d.cwd,
        callerNodeId: d.fromNodeId || d.nodeId,
      });
      if (bindRes.node) fromNode = bindRes.node;
    }

    // Phase 1a: cross-project and unregistered session writes are rejected; list stays readable.
    if (action !== 'list') {
      if (resolved.isCrossProject) {
        const fromName = (resolved.sourceProject && (resolved.sourceProject.name || resolved.sourceProject.id)) || '其他活跃项目';
        return {
          ok: false,
          crossProject: true,
          msg: `跨项目决策写入暂未开放（Phase 1a）：当前会话归属「${fromName}」，不能修改项目 ${proj.id} 的决策；请核对 projectId。`,
        };
      }
      const isUiOrigin = d._origin === 'ui';
      const rawSession = d.fromSessionId || d.sessionId;
      if (!isUiOrigin && rawSession && !fromNode) {
        return {
          ok: false,
          unregistered: true,
          msg: `未登记会话（${shortSidLabel(rawSession)}）无权在项目 ${proj.id} 上发起或处理决策；请先补绑 Master 会话，或仅使用 action='list' 只读查看。`,
        };
      }
    }

    if (action !== 'list' && fromNode) fromNode.lastActAt = Date.now(); // acting on a decision answers an @ (watchdog W7)
    if (action === 'list') {
      const st = cleanStr(d.status, 20).toLowerCase();
      const list = st && st !== 'all'
        ? proj.decisions.filter((x) => x && x.status === st)
        : proj.decisions;
      return { ok: true, decisions: list, project: enrichProject(proj) };
    }

    if (action === 'ask') {
      const question = cleanStr(d.question || d.text || d.desc, 4000);
      const title = cleanStr(d.title, 160) || cleanStr(question.split(/\r?\n/)[0], 80);
      if (!question && !title) return { ok: false, msg: '决策问题或标题不能为空' };
      if (proj.decisions.length >= 200) return { ok: false, msg: '项目决策条目数量已达上限 (200)' };

      const now = Date.now();
      const channel = cleanStr(d.channel, 40) || 'main';
      const options = normalizeDecisionOptions(d.options, d.defaultOption || '');
      const recOpt = options.find((o) => o.recommended) || null;
      const defaultOption = cleanStr(d.defaultOption, 120) || (recOpt ? recOpt.id : '');

      const sourceNode = d.sourceNodeId
        ? ((proj.nodes || []).find((n) => n.id === d.sourceNodeId || n.alias === d.sourceNodeId) || fromNode)
        : fromNode;
      const defaultMachine = cleanStr(
        d.machine || (sourceNode && sourceNode.machine) || (fromNode && fromNode.machine) || ((proj.workspaces || [])[0] && proj.workspaces[0].machine) || '',
        60
      );

      // Collect taskIds and suspend them as waiting_human (non-blocking for other independent tasks)
      const requestedTaskIds = normalizeStrArray(d.taskIds || (d.taskId ? [d.taskId] : []), 20, 40);
      const decId = cleanStr(d.decisionId || d.id, 40) || idGen('dec');
      const suspendedTaskIds = [];
      for (const tid of requestedTaskIds) {
        const task = proj.tasks.find((t) => t.id === tid);
        if (!task || task.status === 'done') continue;
        if (task.status !== 'blocked') {
          task.prevStatusBeforeDecision = task.status;
        }
        task.status = 'blocked';
        task.blockReason = 'human_decision';
        task.waitingDecisionId = decId;
        task.updatedAt = now;
        suspendedTaskIds.push(task.id);
      }

      // Auto-parse #seq refs from question text + explicit boardRefs
      const parsedSeqs = [];
      const seqRe = /#(\d+)/g;
      let m;
      while ((m = seqRe.exec(question)) !== null) {
        const n = parseInt(m[1], 10);
        if (Number.isSafeInteger(n) && n > 0) parsedSeqs.push(n);
      }
      const explicitSeqs = Array.isArray(d.boardRefs)
        ? d.boardRefs.map((x) => parseInt(x, 10)).filter((n) => Number.isSafeInteger(n) && n > 0)
        : [];
      const boardRefs = [...new Set([...explicitSeqs, ...parsedSeqs])];

      const files = normalizeStrArray([
        ...(Array.isArray(d.files) ? d.files : []),
        ...(Array.isArray(d.artifacts) ? d.artifacts : []),
      ], 16, 400);

      const contextRefs = normalizeContextRefs(proj, d.contextRefs, {
        sourceNode,
        defaultMachine,
        channel,
        boardRefs,
        files,
        taskIds: requestedTaskIds,
        quote: cleanStr(d.quote || d.contextQuote || '', 200),
        ts: now,
      });

      const createdByAlias = cleanStr(d.agent, 60) || (fromNode ? (fromNode.alias || fromNode.id) : '管理员');
      const optSummary = options.length
        ? '\n选项：\n' + options.map((o, idx) => `  ${idx + 1}. ${o.label}${o.recommended ? ' [推荐]' : ''}${o.detail ? ` — ${o.detail}` : ''}`).join('\n')
        : '';
      const taskNote = suspendedTaskIds.length ? `\n挂起任务：${suspendedTaskIds.map((t) => `[${t}]`).join(' ')}（其余无依赖任务继续推进）` : '';
      const boardText = `[待我决策 · ${decId}] ${title}${question && question !== title ? `\n${question}` : ''}${optSummary}${taskNote}`;

      const postRes = await postBoard({
        projectId: proj.id,
        channel,
        kind: 'decision',
        agent: createdByAlias,
        fromNodeId: fromNode ? fromNode.id : undefined,
        text: boardText,
        skipTextMentionParse: true,
        decisionId: decId,
        artifacts: files,
      });
      const boardSeq = (postRes && postRes.entry && postRes.entry.seq) || 0;

      const dec = {
        id: decId,
        title,
        question: question || title,
        options,
        defaultOption,
        status: 'open',
        createdByNodeId: fromNode ? fromNode.id : '',
        createdByAlias,
        createdAt: now,
        updatedAt: now,
        boardSeq,
        channel,
        taskIds: requestedTaskIds,
        contextRefs,
        resolution: null,
      };
      proj.decisions.unshift(dec);
      if (proj.decisions.length > 200) proj.decisions = proj.decisions.slice(0, 200);

      recordEvent(proj, {
        source: 'mesh',
        kind: 'HUMAN_DECISION_REQUESTED',
        machine: defaultMachine,
        nodeId: fromNode ? fromNode.id : null,
        summary: `新增待我决策「${title}」${suspendedTaskIds.length ? `（已挂起 ${suspendedTaskIds.join(', ')}，旁路继续）` : ''}`,
        payload: { decisionId: dec.id, taskIds: suspendedTaskIds, boardSeq },
      });

      if (typeof notify === 'function') {
        try {
          notify({
            title: `待我决策 · ${proj.name}`,
            body: `${title}${suspendedTaskIds.length ? `（已挂起 ${suspendedTaskIds.join('/')}，其他独立支路继续推进）` : ''}`,
            tag: decisionTag(proj, dec),
            url: `/#proj=${encodeURIComponent(proj.id)}&tab=board&decision=${encodeURIComponent(dec.id)}`,
          });
        } catch {}
      }

      save();
      return {
        ok: true,
        decision: dec,
        suspendedTaskIds,
        decisions: proj.decisions,
        project: enrichProject(proj),
      };
    }

    const decId = cleanStr(d.decisionId || d.id, 60);
    const dec = proj.decisions.find((x) => x && x.id === decId);
    if (!dec) return { ok: false, msg: '找不到指定的决策条目' };

    if (action === 'resolve') {
      if (dec.status !== 'open' && !d.force) {
        return { ok: false, msg: `该决策当前状态为 ${dec.status}，无法重复批复` };
      }
      const optionId = cleanStr(d.optionId, 60);
      const pickedOpt = optionId ? (dec.options || []).find((o) => o.id === optionId || o.label === optionId) : null;
      const replyText = cleanStr(d.reply || d.text || d.note, 4000);
      if (!pickedOpt && !optionId && !replyText) {
        return { ok: false, msg: '请选择一个方案或填写批复内容' };
      }

      const now = Date.now();
      const by = cleanStr(d.by || d.agent, 60) || (fromNode ? (fromNode.alias || fromNode.id) : '管理员');
      const reopenTasks = d.reopenTasks !== false;
      const unlockedTasks = [];
      if (reopenTasks) {
        for (const t of proj.tasks) {
          if (!t) continue;
          const bound = t.waitingDecisionId === dec.id || ((dec.taskIds || []).includes(t.id) && t.blockReason === 'human_decision');
          if (!bound) continue;
          delete t.blockReason;
          delete t.waitingDecisionId;
          const restore = (t.prevStatusBeforeDecision && t.prevStatusBeforeDecision !== 'blocked')
            ? t.prevStatusBeforeDecision
            : 'pending';
          t.status = restore;
          delete t.prevStatusBeforeDecision;
          t.updatedAt = now;
          unlockedTasks.push(t);
        }
      }

      // Reset L3 auto-judge done flag so autonomous progress can resume after human answers
      proj.autoJudgeDone = false;

      // Determine wake targets: default Master (+ optional explicit wakeNodeIds; if no Master, wake unlocked task owners)
      const masterNode = (proj.nodes || []).find((n) => !n.archived && n.role === 'master') || null;
      const wakeSet = new Set();
      if (masterNode) wakeSet.add(masterNode.alias || masterNode.id);
      for (const wid of normalizeStrArray(d.wakeNodeIds, 10, 60)) {
        const wn = (proj.nodes || []).find((n) => !n.archived && (n.id === wid || n.alias === wid));
        if (wn) wakeSet.add(wn.alias || wn.id);
      }
      if (!masterNode) {
        for (const ut of unlockedTasks) {
          if (!ut.ownerNodeId) continue;
          const on = (proj.nodes || []).find((n) => !n.archived && (n.id === ut.ownerNodeId || n.alias === ut.ownerNodeId));
          if (on) wakeSet.add(on.alias || on.id);
        }
      }
      const mentionList = [...wakeSet];
      const mentionPrefix = mentionList.map((m) => `@${m}`).join(' ');
      const choiceText = pickedOpt ? pickedOpt.label : optionId;
      const parts = [
        `${mentionPrefix ? mentionPrefix + ' ' : ''}[人类已拍板 · ${dec.id}] ${dec.title}${dec.boardSeq ? `（关联 #${dec.boardSeq}）` : ''}`,
        choiceText ? `选定方案：${choiceText}` : null,
        replyText ? `批复说明：${replyText}` : null,
        unlockedTasks.length ? `已自动解锁任务：${unlockedTasks.map((t) => `[${t.id}] ${t.title}`).join('、')}，请继续推进。` : '请结合以上决定继续推进相关工作。',
      ].filter(Boolean);

      const postRes = await postBoard({
        projectId: proj.id,
        channel: dec.channel || 'main',
        kind: 'decision',
        agent: by,
        text: parts.join('\n'),
        mentions: mentionList,
        decisionId: dec.id,
      });

      dec.status = 'resolved';
      dec.updatedAt = now;
      quietNotice(proj, dec);
      dec.resolution = {
        optionId: pickedOpt ? pickedOpt.id : optionId,
        optionLabel: choiceText || '',
        reply: replyText,
        by,
        at: now,
        boardSeq: (postRes && postRes.entry && postRes.entry.seq) || 0,
      };

      recordEvent(proj, {
        source: 'ui',
        kind: 'HUMAN_DECISION_RESOLVED',
        machine: masterNode ? masterNode.machine : '',
        nodeId: masterNode ? masterNode.id : null,
        summary: `已拍板「${dec.title}」${choiceText ? ` → ${choiceText}` : ''}${unlockedTasks.length ? `（解锁 ${unlockedTasks.map((t) => t.id).join(', ')}）` : ''}`,
        payload: { decisionId: dec.id, optionId: dec.resolution.optionId, unlockedTaskIds: unlockedTasks.map((t) => t.id) },
      });

      save();
      return {
        ok: true,
        decision: dec,
        unlockedTasks,
        woken: (postRes && postRes.woken) || [],
        decisions: proj.decisions,
        project: enrichProject(proj),
      };
    }

    if (action === 'dismiss') {
      const now = Date.now();
      const unlockedTasks = [];
      for (const t of proj.tasks) {
        if (!t) continue;
        if (t.waitingDecisionId === dec.id) {
          delete t.blockReason;
          delete t.waitingDecisionId;
          t.status = (t.prevStatusBeforeDecision && t.prevStatusBeforeDecision !== 'blocked')
            ? t.prevStatusBeforeDecision
            : 'pending';
          delete t.prevStatusBeforeDecision;
          t.updatedAt = now;
          unlockedTasks.push(t);
        }
      }
      dec.status = 'dismissed';
      dec.updatedAt = now;
      quietNotice(proj, dec);
      dec.resolution = {
        optionId: '',
        optionLabel: '',
        reply: cleanStr(d.reason || d.reply || '已搁置/取消该决策请求', 500),
        by: cleanStr(d.by || d.agent, 60) || '管理员',
        at: now,
        boardSeq: 0,
      };
      save();
      return { ok: true, decision: dec, unlockedTasks, decisions: proj.decisions, project: enrichProject(proj) };
    }

    if (action === 'reopen') {
      dec.status = 'open';
      dec.resolution = null;
      dec.updatedAt = Date.now();
      save();
      return { ok: true, decision: dec, decisions: proj.decisions, project: enrichProject(proj) };
    }

    return { ok: false, msg: '未知的 decision 操作：' + action };
  }

  return { manageDecision };
}

module.exports = { createSwarmDecisions };

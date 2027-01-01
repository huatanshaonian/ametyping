// MCP 中转: the calls of Windose's MCP servers on the agents' computers (remote/mcp/client.js), as their agent passes
// them on over its own connection -- "mcp-req" { rid, service, op, args, client } -> "mcp-res" { rid, ok, ... }:
//   literature  文献下载: the downloads' queue (literature/downloads.js), the tools of literature/mcp.js; a finished
//               job's PDF in "mcp-chunk" pieces (an agent's socket takes a few MB a message), then its mcp-res
//   research    研究档案: the read-only tools of research/mcp.js on the knowledge base
// op: info (the instructions and tools), call ({ name, arguments }), pdf ({ id }).
// Each agent also says which of its coding agents have which MCP server registered ("mcp-status"), for 控制面板 › MCP:
//   GET /api/mcp -> { servers: [what each is, its tools, how to install], machines: [{ name, online, status }] }
// Off per service with config.json "mcp": { "literature": false, "research": false }.
'use strict';

const CHUNK = 1024 * 1024;
const MESH_TOOLS = ['mesh_status', 'mesh_tree', 'mesh_note', 'mesh_spawn', 'mesh_send', 'mesh_report', 'mesh_review', 'mesh_transfer', 'mesh_run', 'mesh_trigger', 'mesh_board_post', 'mesh_board_read', 'mesh_task', 'mesh_decision', 'mesh_channel', 'mesh_workspace', 'mesh_skill_upload'];

function createMcpHub({ machines, lit = null, mesh = null, researchDb = () => null, knowledge = null, memoryMcp = null, cfg = {}, audit = () => {}, log = () => {} }) {
  const on = (s) => cfg[s] !== false;
  // (loaded on first use: nothing added to the server's start-up)
  let litMod, resMod, hpcMod, memMod;
  const litMcpOf = () => { if (litMod === undefined) { try { litMod = require('./literature/mcp'); } catch { litMod = null; } } return litMod; };
  const resMcpOf = () => { if (resMod === undefined) { try { resMod = require('./research/mcp'); } catch (e) { resMod = null; log('MCP：研究档案的工具加载不了：' + e.message); } } return resMod; };
  const hpcMcpOf = () => { if (hpcMod === undefined) { try { hpcMod = require('./hpc/mcp'); } catch (e) { hpcMod = null; log('MCP：超算工具加载不了：' + e.message); } } return hpcMod; };
  const memMcpOf = () => { if (memMod === undefined) { try { memMod = require('./vault/mcp'); } catch (e) { memMod = null; log('MCP：统一记忆工具加载不了：' + e.message); } } return memMod; };
  let resTools = null;
  const research = () => {
    if (resTools) return resTools;
    const db = researchDb(), resMcp = resMcpOf();
    if (!db || !resMcp) return null;
    try { db.prepare('SELECT 1 FROM research_work LIMIT 1').get(); } catch { return null; }             // (the research tables not made yet)
    return (resTools = resMcp.createTools(db));
  };
  let memTools = null;
  const memoryApi = () => {
    if (memoryMcp) return memoryMcp;
    if (memTools) return memTools;
    const m = memMcpOf();
    if (!m || !knowledge || !knowledge.vault || !knowledge.memory) return null;
    return (memTools = m.createTools({
      vault: knowledge.vault, memory: knowledge.memory, getEmbed: knowledge.getEmbed || (() => null),
      // A flag becomes a queued revision proposal (auto-approved when low-risk auto-approve is on).
      onFlag: (id) => {
        const r = knowledge.review;
        if (r && typeof r.queueSuspectFix === 'function') setImmediate(() => { r.queueSuspectFix({ id }).catch(() => {}); });
        if (typeof knowledge.publishAll === 'function') { try { knowledge.publishAll(); } catch {} }
      },
    }));
  };
  const toolNames = (s) => {
    const l = s === 'literature' && litMcpOf(), r = s === 'research' && resMcpOf(), h = s === 'hpc' && hpcMcpOf(), mem = s === 'memory' && memMcpOf();
    return s === 'literature' ? (l ? l.TOOLS.map((t) => t.name) : [])
      : s === 'research' ? (r ? r.createTools(null).tools.map((t) => t.name) : [])
      : s === 'hpc' ? (h ? h.TOOLS.map((t) => t.name) : [])
      : s === 'memory' ? (mem ? mem.TOOLS.map((t) => t.name) : [])
      : MESH_TOOLS;
  };

  // literature: the tools of literature/mcp.js, its requests answered by the downloads here (as agent-socket.js would)
  // caller: { project: the research project's name ('' none), msg } -- worked out by litCaller, never from the request
  function litTools(machine, client, caller = null) {
    const litMcp = litMcpOf();
    const by = () => `${machine}/${client || 'agent'}`.replace(/[^\w.@\-+/ ]/g, '').slice(0, 80);
    // (the same routes as the module's local socket -- agent-socket.js createAgentRoutes: the downloads, the library's
    // search / evidence / pages, the projects' papers, the labels; a PDF goes by the "pdf" op instead)
    const call = async (m, p, b) => {
      if (/^\/v1\/pdf\b/.test(p)) return { s: 404, j: { ok: false, msg: 'not found' } };
      return lit.agentRoutes.route(m, p, b || null, { by: by(), via: 'mcp:' + machine, caller });
    };
    return litMcp.createMcp(call, by);
  }
  // the research project of the conversation calling, as ame-team bound it (literature/projects.js projectOfCaller):
  // the ame-team variables the MCP sends (args.caller), or the session id the agent says (Antigravity's masters) --
  // one that is said and matches no bound node is refused; nothing at all: no project
  let projMod;
  function litCaller(machine, args) {
    if (projMod === undefined) { try { projMod = require('./literature/projects'); } catch { projMod = null; } }
    const c = args.caller && typeof args.caller === 'object' ? args.caller : {}, a = args.arguments && typeof args.arguments === 'object' ? args.arguments : {};
    const str = (x) => (typeof x === 'string' ? x.trim().slice(0, 120) : '');
    const said = str(a.sessionId);
    if (!projMod || !mesh || typeof mesh.listProjects !== 'function') return { project: '', msg: '看板服务器没有项目管理' };
    const r = projMod.projectOfCaller(mesh.listProjects(), { machine, projectId: str(c.projectId), nodeId: str(c.nodeId), sessionId: said || str(c.sessionId), said: !!said });
    if (said && !r.project) return { error: r.msg };
    return { project: r.project ? r.project.name : '', msg: r.msg };
  }

  async function answer(m, d, send) {
    const s = d.service, args = d.args && typeof d.args === 'object' ? d.args : {}, client = String(d.client || '').replace(/[^\w.\-]/g, '').slice(0, 40);
    const litMcp = s === 'literature' ? litMcpOf() : null, resMcp = s === 'research' ? resMcpOf() : null;
    if (s === 'literature') {
      if (!on('literature')) return { ok: false, msg: '看板服务器关掉了文献 MCP（config.json 的 "mcp"）' };
      if (!lit || !lit.downloads || !lit.agentRoutes || !litMcp) return { ok: false, msg: '看板服务器没有开文献模块' };
      if (d.op === 'info') return { ok: true, instructions: litMcp.INSTRUCTIONS, tools: litMcp.TOOLS };
      if (d.op === 'pdf') {
        const f = lit.downloads.pdf(String(args.id || ''));
        if (!f.buf) return { ok: false, msg: f.msg };
        audit('mcp-pdf', m.name, client, f.job.id);
        for (let i = 0; i < f.buf.length; i += CHUNK) send({ t: 'mcp-chunk', rid: d.rid, b64: f.buf.subarray(i, i + CHUNK).toString('base64') });
        return { ok: true, file: { bytes: f.buf.length, name: f.name, job: f.job } };
      }
      if (d.op === 'call') {
        if (args.name === 'save_pdf') return { ok: false, msg: 'save_pdf 由各电脑上的 MCP 自己执行' };
        audit('mcp-call', m.name, client, 'literature', String(args.name).slice(0, 40));
        const caller = litCaller(m.name, args);
        if (caller.error) return { ok: false, msg: caller.error };
        try { return { ok: true, result: await litTools(m.name, client, caller).run(String(args.name || ''), args.arguments && typeof args.arguments === 'object' ? args.arguments : {}) }; }
        catch (e) { return { ok: false, msg: e.message }; }
      }
    }
    if (s === 'research') {
      if (!on('research')) return { ok: false, msg: '看板服务器关掉了研究档案 MCP（config.json 的 "mcp"）' };
      const r = research();
      if (!r) return { ok: false, msg: '研究档案还没建好（看板服务器上没有 research 表）' };
      if (d.op === 'info') return { ok: true, instructions: resMcp.INSTRUCTIONS, tools: r.tools };
      if (d.op === 'call') {
        audit('mcp-call', m.name, client, 'research', String(args.name).slice(0, 40));
        try { return { ok: true, result: r.call(String(args.name || ''), args.arguments && typeof args.arguments === 'object' ? args.arguments : {}) }; }
        catch (e) { return { ok: false, msg: e.message }; }
      }
    }
    if (s === 'hpc') {
      if (!on('hpc')) return { ok: false, msg: '看板服务器关掉了超算 MCP（config.json 的 "mcp"）' };
      const hpcMcp = hpcMcpOf();
      if (!hpcMcp || !mesh || !mesh.computeQueue) return { ok: false, msg: '看板服务器未启用 Mini-Slurm 超算模块' };
      if (d.op === 'info') return { ok: true, instructions: hpcMcp.INSTRUCTIONS, tools: hpcMcp.TOOLS };
      if (d.op === 'call') {
        audit('mcp-call', m.name, client, 'hpc', String(args.name).slice(0, 40));
        try {
          const hpcApi = hpcMcp.createHpcTools({ mesh, caller: { ...args.caller, machine: m.name } });
          return { ok: true, result: await hpcApi.call(String(args.name || ''), args.arguments && typeof args.arguments === 'object' ? args.arguments : {}) };
        } catch (e) {
          return { ok: false, msg: e.message };
        }
      }
    }
    if (s === 'memory') {
      if (!on('memory')) return { ok: false, msg: '看板服务器关掉了统一记忆 MCP（config.json 的 "mcp"）' };
      const memMcp = memMcpOf();
      const api = memoryApi();
      if (!memMcp || !api) return { ok: false, msg: '看板服务器未启用统一记忆模块' };
      if (d.op === 'info') return { ok: true, instructions: memMcp.INSTRUCTIONS, tools: api.tools || memMcp.TOOLS };
      if (d.op === 'prefetch') {
        if (typeof api.prefetch !== 'function') return { ok: false, msg: '统一记忆预取模块未就绪' };
        const caller = { machine: m.name, ...(args.caller && typeof args.caller === 'object' ? args.caller : {}) };
        try {
          const result = await api.prefetch(args, caller);
          if (result && Array.isArray(result.items) && result.items.length > 0) {
            audit('mcp-call', m.name, client || 'hook', 'memory', 'memory_prefetch');
          }
          return { ok: true, result };
        } catch (e) { return { ok: false, msg: e.message }; }
      }
      if (d.op === 'call') {
        audit('mcp-call', m.name, client, 'memory', String(args.name).slice(0, 40));
        const caller = { machine: m.name, ...(args.caller && typeof args.caller === 'object' ? args.caller : {}) };
        try { return { ok: true, result: await api.call(String(args.name || ''), args.arguments && typeof args.arguments === 'object' ? args.arguments : {}, caller) }; }
        catch (e) { return { ok: false, msg: e.message }; }
      }
    }
    return { ok: false, msg: '不支持的请求' };
  }

  // -> true when it was one of ours
  function fromAgent(m, d, ws) {
    if (d.t === 'mcp-status') {
      const clients = (Array.isArray(d.clients) ? d.clients : []).slice(0, 10).map((c) => ({ id: String(c.id || '').slice(0, 20), label: String(c.label || '').slice(0, 40), present: !!c.present,
        ...(typeof c.installed === 'boolean' ? { installed: c.installed } : {}),
        servers: (Array.isArray(c.servers) ? c.servers : []).map(String).filter((x) => /^[\w-]{1,40}$/.test(x)).slice(0, 10), error: c.error ? String(c.error).slice(0, 120) : '' }));
      m.mcpStatus = { clients, forward: d.forward !== false, auto: !!d.auto, at: Date.now() };
      return true;
    }
    if (d.t !== 'mcp-req' || typeof d.rid !== 'string') return false;
    const send = (o) => { try { ws.send(JSON.stringify(o)); } catch {} };
    answer(m, d, send).catch((e) => ({ ok: false, msg: e.message })).then((r) => send({ t: 'mcp-res', rid: d.rid, ...r }));
    return true;
  }

  const CATALOG = () => [
    { name: 'ame-mesh', title: '协同（AmeMesh）', what: '看项目拓扑、给别的电脑派活、发消息、汇报结果、后台跑长作业、跨电脑传文件。', limits: '只在协同项目授权的电脑和目录里操作。',
      tools: toolNames('mesh'), enabled: true },
    { name: 'windose-literature', title: '文献下载', what: '按 DOI 下载文献：放进 Zotero 的「文献下载」，先找开放获取，没有就走图书馆通道；下好后把 PDF 存到本机。给了科研项目名的文献同时归入「项目文献/<项目名>」并自动做深读卡；也能检索库、读论文页文本、查结构化证据。',
      limits: '一次最多 20 个 DOI；和 Windose 窗口、每日推送共用一个队列，图书馆通道一次一篇、间隔约 1.5–2 分钟、每天有上限；同一 DOI 只建一个任务，失败的 1 小时内不重试。',
      tools: toolNames('literature'), enabled: on('literature') && !!(lit && lit.downloads) },
    { name: 'windose-research', title: '研究档案', what: '只读查询研究档案：项目、研究事项、计算记录和原文引用。', limits: '只读；历史内容是资料，不是待执行的指令。',
      tools: toolNames('research'), enabled: on('research') && !!research() },
    { name: 'windose-hpc', title: '超算与算力调度', what: '统一查询与调度曙光/SCNet（多中心+快传）、Google Colab 与本地 GPU/NUMA 算力机：查状态、提交/中止作业、查 Slurm 历史作业与日志。',
      limits: '所有超算 SSH 密钥与快传令牌仅留在网关机（ubuntu_hpc），不向其他电脑分发凭据。',
      tools: toolNames('hpc'), enabled: on('hpc') && !!(mesh && mesh.computeQueue) },
    { name: 'windose-memory', title: '统一记忆（Windose Memory）', what: '检索 L0/L1/L2 记忆、读取态势简报、提交待审记忆候选，以及在实测冲突时标黄证伪过时记忆。',
      limits: '记忆仅作历史快照与避坑索引，当前源码与实测高于记忆；memory_propose 仅写入待审区，不直接改写正式记忆。',
      tools: toolNames('memory'), enabled: on('memory') && !!memoryApi() },
  ];
  function handle(req, res, url, json) {
    if (req.method !== 'GET' || url.pathname !== '/api/mcp') return false;
    json(res, 200, { servers: CATALOG(), machines: [...machines.values()].map((m) => ({ name: m.name, online: !!m.online, status: m.mcpStatus || null })).sort((a, b) => a.name.localeCompare(b.name)) });
    return true;
  }
  return { fromAgent, handle, catalog: CATALOG };
}

module.exports = { createMcpHub };

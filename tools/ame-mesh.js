#!/usr/bin/env node
// AmeMesh Cross-Machine & Cross-Agent Bridge:
// Works as both:
//   1) A command-line tool (`node tools/ame-mesh.js <command> [options]`) for any coding agent with shell access
//   2) A standard JSON-RPC 2.0 stdio MCP server (`node tools/ame-mesh.js mcp`) for Claude Code / Codex / OpenCode / Antigravity
//
// Connects locally to `remote/agent/agent.js` on 127.0.0.1:3941 using the per-user token in ~/.ametyping/mesh-token-3941.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const child_process = require('child_process');
const { collectAncestorPids, readAgySessionByPids } = require('../remote/agent/caller-identity');

const DEFAULT_PORT = +process.env.AME_MESH_PORT || +process.env.AME_MESH_BRIDGE_PORT || 3941;

function loadAuth(port = DEFAULT_PORT, home = os.homedir()) {
  const file = path.join(home, '.ametyping', `mesh-token-${port}`);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { port: +raw.port || port, token: String(raw.token || ''), machine: String(raw.machine || os.hostname()) };
}

function callLocal(method, urlPath, body, opts = {}) {
  let auth;
  try {
    auth = opts.auth || loadAuth(opts.port, opts.home);
  } catch {
    return Promise.resolve({ ok: false, msg: '找不到本机 AmeMesh 令牌文件（请确认 remote/agent 正在运行）' });
  }
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : '';
    const req = http.request({
      host: '127.0.0.1',
      port: auth.port,
      method,
      path: urlPath,
      timeout: 22000,
      headers: {
        'X-Ame-Mesh': auth.token,
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      },
    }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { b += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(b)); } catch { resolve({ ok: false, msg: '解析响应失败' }); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, msg: '请求本机 agent 超时' }); });
    req.on('error', (e) => resolve({ ok: false, msg: '无法连接本机 agent：' + e.message }));
    req.end(data);
  });
}

function savePendingMeshEvent(evt, home = os.homedir()) {
  try {
    const dir = path.join(home, '.ametyping');
    fs.mkdirSync(dir, { recursive: true });
    const pendingFile = path.join(dir, 'pending-mesh-events.json');
    let list = [];
    try {
      const raw = fs.readFileSync(pendingFile, 'utf8');
      list = JSON.parse(raw);
      if (!Array.isArray(list)) list = [];
    } catch {}
    list.push(evt);
    const tmpFile = pendingFile + '.tmp-' + process.pid + '-' + Date.now();
    fs.writeFileSync(tmpFile, JSON.stringify(list, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpFile, pendingFile);
  } catch {}
}

function buildAssignedEnv(job, baseEnv = process.env) {
  const env = { ...baseEnv };
  if (!job || typeof job !== 'object') return env;

  // Always this job's id (a nested job must not inherit its parent's), unlike the user-overridable slot vars below.
  if (typeof job.id === 'string' && job.id) env.AME_QJOB_ID = job.id;

  if (Array.isArray(job.assignedGpus) && job.assignedGpus.length > 0) {
    const gpuStr = job.assignedGpus.join(',');
    if (env.AME_ASSIGNED_GPUS === undefined) env.AME_ASSIGNED_GPUS = gpuStr;
    if (env.CUDA_VISIBLE_DEVICES === undefined) env.CUDA_VISIBLE_DEVICES = gpuStr;
  }
  if (Array.isArray(job.assignedNuma) && job.assignedNuma.length > 0) {
    const numaStr = job.assignedNuma.join(',');
    if (env.AME_ASSIGNED_NUMA === undefined) env.AME_ASSIGNED_NUMA = numaStr;
  }
  if (typeof job.assignedCpus === 'string' && job.assignedCpus.trim()) {
    if (env.AME_ASSIGNED_CPUS === undefined) env.AME_ASSIGNED_CPUS = job.assignedCpus.trim();
  }
  const physCpus = Number(job.assignedPhysicalCpus) || 0;
  if (physCpus > 0) env.AME_CPUS = String(physCpus);
  if (Number(job.memGiB) > 0) env.AME_MEM_GIB = String(job.memGiB);
  // Set OMP_NUM_THREADS to physical cores allocated to this CPU job (never Hyper-Threading logical threads)
  if (job.resource === 'cpu' && env.OMP_NUM_THREADS === undefined) {
    if (physCpus > 0) {
      env.OMP_NUM_THREADS = String(physCpus);
    } else if (Array.isArray(job.assignedNuma) && job.assignedNuma.length === 1) {
      const cpuCount = Number(job.assignedCpuCount) || 0;
      if (cpuCount > 0) {
        const threads = cpuCount >= 4 ? Math.max(1, Math.floor(cpuCount / 2)) : cpuCount;
        env.OMP_NUM_THREADS = String(threads);
      }
    }
  }
  return env;
}

function defaultRunLogFile(cwd, projectId = '', label = '') {
  const cleanProj = String(projectId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
  const cwdStr = String(cwd || process.cwd());
  const cwdBase = path.basename(cwdStr).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'run';
  const cwdHash = crypto.createHash('sha1').update(cwdStr.toLowerCase()).digest('hex').slice(0, 6);
  const bucket = cleanProj || `${cwdBase}-${cwdHash}`;
  const labelSlug = String(label || '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28);
  const fileName = `${Date.now()}${labelSlug ? '-' + labelSlug : ''}.log`;
  return path.join(os.homedir(), '.ametyping', 'run-logs', bucket, fileName);
}

function writeExitMarker(logFile, payload) {
  if (!logFile) return '';
  const exitFile = `${logFile}.exit`;
  try {
    fs.mkdirSync(path.dirname(exitFile), { recursive: true });
    fs.writeFileSync(exitFile, JSON.stringify(payload, null, 2), 'utf8');
    return exitFile;
  } catch {
    return '';
  }
}

async function executeCommandWorker({ commandArgs, label, logFile, cwd, projectId, nodeId, sessionId, resource = 'none', gpus, numa, cpus, memGiB, opts = {} }) {
  const startMs = Date.now();
  const exitFile = `${logFile}.exit`;
  const logDir = path.dirname(logFile);
  try { fs.mkdirSync(logDir, { recursive: true }); } catch {}
  const outStream = fs.createWriteStream(logFile, { flags: 'a' });
  const rpcOpts = { ...opts, cwd: cwd || opts.cwd };

  // Optional Mini-Slurm resource slot acquisition (gpu / cpu); resource === 'none' still registers a lightweight bg_run lease so the watchdog knows this node is waiting on a local job.
  let queueJobId = '';
  let localRunId = '';
  let grantedJob = null;
  let hbTimer = null;
  const cleanRes = resource === 'gpu' || resource === 'cpu' ? resource : 'none';
  if (cleanRes === 'none') {
    localRunId = `lrun_${startMs}_${process.pid}`;
    rpc('bg_run', {
      action: 'start',
      runId: localRunId,
      label: label || commandArgs[0],
      workerPid: process.pid,
      logFile,
      exitFile,
      cwd: cwd || process.cwd(),
      projectId: projectId || '',
      nodeId: nodeId || '',
      sessionId: sessionId || '',
    }, rpcOpts).catch(() => {});
    hbTimer = setInterval(() => {
      rpc('bg_run', { action: 'heartbeat', runId: localRunId }, rpcOpts).catch(() => {});
    }, 30000);
    if (hbTimer.unref) hbTimer.unref();
  } else {
    try {
      const enqPayload = {
        action: 'enqueue',
        resource: cleanRes,
        label: label || commandArgs[0],
        command: commandArgs.join(' ').slice(0, 400),
        projectId: projectId || '',
        nodeId: nodeId || '',
      };
      if (gpus !== undefined && gpus !== null && gpus !== '') enqPayload.gpus = gpus;
      if (numa !== undefined && numa !== null && numa !== '') enqPayload.numa = numa;
      if (cpus !== undefined && cpus !== null && cpus !== '') enqPayload.cpus = cpus;
      if (memGiB !== undefined && memGiB !== null && memGiB !== '') enqPayload.memGiB = memGiB;
      const enq = await rpc('queue', enqPayload, rpcOpts);
      if (enq && enq.ok && enq.job) {
        queueJobId = enq.job.id;
        if (enq.granted) {
          grantedJob = enq.job;
        } else {
          outStream.write(`[AmeMesh 算力队列] 作业 ${queueJobId} 已入队等待 ${cleanRes.toUpperCase()} 槽位（${enq.job.waitReason || '排队中'}）...\n`);
          while (true) {
            await new Promise((r) => setTimeout(r, 5000));
            const pr = await rpc('queue', { action: 'poll', jobId: queueJobId }, rpcOpts);
            if (!pr || !pr.ok) break;
            if (pr.job && pr.job.status === 'cancelled') {
              outStream.write('[AmeMesh 算力队列] 作业已被取消，退出。\n');
              outStream.end();
              return { ok: false, cancelled: true, exitCode: 1, logFile };
            }
            if (pr.granted) {
              grantedJob = pr.job;
              break;
            }
          }
          const allocSummary = grantedJob
            ? [
              grantedJob.assignedGpus && grantedJob.assignedGpus.length ? `GPU=[${grantedJob.assignedGpus.join(',')}]` : '',
              grantedJob.assignedNuma && grantedJob.assignedNuma.length ? `NUMA=[${grantedJob.assignedNuma.join(',')}]` : '',
              grantedJob.assignedPhysicalCpus ? `AME_CPUS=${grantedJob.assignedPhysicalCpus}` : (grantedJob.assignedCpus ? `CPUS=${grantedJob.assignedCpus}` : ''),
            ].filter(Boolean).join(' ')
            : '';
          outStream.write(`[AmeMesh 算力队列] 已获得 ${cleanRes.toUpperCase()} 槽位${allocSummary ? '（' + allocSummary + '）' : ''}，开始执行。\n`);
        }
        hbTimer = setInterval(() => {
          rpc('queue', { action: 'heartbeat', jobId: queueJobId }, rpcOpts).catch(() => {});
        }, 30000);
        if (hbTimer.unref) hbTimer.unref();
      }
    } catch {}
  }

  const releaseSlot = async (ok, reason = '') => {
    if (hbTimer) { clearInterval(hbTimer); hbTimer = null; }
    if (localRunId) {
      try { await rpc('bg_run', { action: 'stop', runId: localRunId }, rpcOpts); } catch {}
    }
    if (queueJobId) {
      try { await rpc('queue', { action: 'complete', jobId: queueJobId, ok, reason }, rpcOpts); } catch {}
    }
  };

  const rollingLines = [];

  const isBatch = /\.(cmd|bat)$/i.test(commandArgs[0]);
  const useShell = commandArgs.length === 1 || isBatch;
  const childEnv = buildAssignedEnv(grantedJob, process.env);
  const child = child_process.spawn(commandArgs[0], commandArgs.slice(1), {
    cwd: cwd || process.cwd(),
    shell: useShell,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    // 输出已全部写入 logFile；Windows 上不加此项会因父进程无控制台而弹出空白 cmd 窗口
    windowsHide: true,
  });
  if (localRunId && child.pid > 0) {
    rpc('bg_run', { action: 'update', runId: localRunId, pid: child.pid }, rpcOpts).catch(() => {});
  }

  function handleChunk(chunk) {
    outStream.write(chunk);
    const str = chunk.toString('utf8');
    const lines = str.split(/\r?\n/);
    for (const l of lines) {
      if (l.trim()) {
        rollingLines.push(l);
        if (rollingLines.length > 40) rollingLines.shift();
      }
    }
  }

  if (child.stdout) child.stdout.on('data', handleChunk);
  if (child.stderr) child.stderr.on('data', handleChunk);

  return new Promise((resolve) => {
    child.on('close', async (exitCode) => {
      outStream.end();
      const durationMs = Date.now() - startMs;
      const code = exitCode !== null ? exitCode : 1;
      const tail = rollingLines.join('\n');
      writeExitMarker(logFile, {
        runId: localRunId || queueJobId || '',
        label: label || commandArgs[0],
        pid: child.pid || 0,
        ok: code === 0,
        exitCode: code,
        durationMs,
        endedAt: Date.now(),
        logFile,
        tail,
      });
      await releaseSlot(code === 0, code === 0 ? '' : `exit ${code}`);
      const evt = {
        source: 'run',
        kind: code === 0 ? 'exit_ok' : 'exit_err',
        ...(localRunId ? { runId: localRunId } : {}),
        pid: child.pid || 0,
        label: label || commandArgs[0],
        exitCode: code,
        durationMs,
        tail,
        cwd: cwd || process.cwd(),
        logFile,
        exitFile,
        projectId: projectId || '',
        nodeId: nodeId || '',
        sessionId: sessionId || '',
      };
      try {
        const r = await rpc('event', evt, rpcOpts);
        if (!r || !r.ok) {
          savePendingMeshEvent(evt);
        }
      } catch {
        savePendingMeshEvent(evt);
      }
      resolve({ ok: code === 0, exitCode: code, durationMs, logFile, exitFile });
    });
    child.on('error', async (err) => {
      outStream.end();
      const durationMs = Date.now() - startMs;
      const tail = '启动进程失败: ' + err.message;
      writeExitMarker(logFile, {
        runId: localRunId || queueJobId || '',
        label: label || commandArgs[0],
        pid: child.pid || 0,
        ok: false,
        exitCode: 1,
        durationMs,
        endedAt: Date.now(),
        logFile,
        tail,
      });
      await releaseSlot(false, err.message);
      const evt = {
        source: 'run',
        kind: 'exit_err',
        ...(localRunId ? { runId: localRunId } : {}),
        pid: child.pid || 0,
        label: label || commandArgs[0],
        exitCode: 1,
        durationMs,
        tail,
        cwd: cwd || process.cwd(),
        logFile,
        exitFile,
        projectId: projectId || '',
        nodeId: nodeId || '',
        sessionId: sessionId || '',
      };
      try {
        const r = await rpc('event', evt, rpcOpts);
        if (!r || !r.ok) savePendingMeshEvent(evt);
      } catch {
        savePendingMeshEvent(evt);
      }
      resolve({ ok: false, exitCode: 1, durationMs, error: err.message, logFile, exitFile });
    });
  });
}

function watchPidWorker({ pid, label, cwd, projectId, nodeId, sessionId, intervalMs = 2000, opts = {} }) {
  const startMs = Date.now();
  const targetPid = +pid;
  const rpcOpts = { ...opts, cwd: cwd || opts.cwd };
  const localRunId = `lwatch_${startMs}_${process.pid}`;
  rpc('bg_run', {
    action: 'start',
    runId: localRunId,
    pid: targetPid,
    label: label || ('进程 PID ' + targetPid),
    cwd: cwd || process.cwd(),
    projectId: projectId || '',
    nodeId: nodeId || '',
    sessionId: sessionId || '',
  }, rpcOpts).catch(() => {});
  const hbTimer = setInterval(() => {
    rpc('bg_run', { action: 'heartbeat', runId: localRunId }, rpcOpts).catch(() => {});
  }, 30000);
  if (hbTimer.unref) hbTimer.unref();
  return new Promise((resolve) => {
    const timer = setInterval(async () => {
      let alive = false;
      try {
        process.kill(targetPid, 0);
        alive = true;
      } catch (e) {
        alive = e.code === 'EPERM';
      }
      if (!alive) {
        clearInterval(timer);
        clearInterval(hbTimer);
        rpc('bg_run', { action: 'stop', runId: localRunId }, rpcOpts).catch(() => {});
        const durationMs = Date.now() - startMs;
        const evt = {
          source: 'run',
          kind: 'pid_exit',
          runId: localRunId,
          label: label || ('进程 PID ' + targetPid),
          exitCode: 0,
          durationMs,
          cwd: cwd || process.cwd(),
          projectId: projectId || '',
          nodeId: nodeId || '',
          sessionId: sessionId || '',
        };
        try {
          const r = await rpc('event', evt, rpcOpts);
          if (!r || !r.ok) savePendingMeshEvent(evt);
        } catch {
          savePendingMeshEvent(evt);
        }
        resolve({ ok: true, exited: true, pid: targetPid, durationMs });
      }
    }, intervalMs);
  });
}

async function runBgMcp(args = {}, opts = {}) {
  const cmdStr = args.command;
  if (!cmdStr || typeof cmdStr !== 'string') return { ok: false, msg: '缺少 command 参数' };
  const cwd = args.cwd || opts.cwd || process.cwd();
  const label = args.label || cmdStr.slice(0, 60);
  const sessionId = args.sessionId || process.env.AME_SESSION_ID || process.env.CLAUDE_SESSION_ID || '';
  const projectId = args.projectId || process.env.AME_PROJECT_ID || '';
  const nodeId = args.targetNodeId || args.nodeId || process.env.AME_NODE_ID || '';
  const resource = args.resource === 'gpu' || args.resource === 'cpu' ? args.resource : 'none';
  const priority = ['urgent', 'normal', 'low'].includes(args.priority) ? args.priority : 'normal';

  // Remote headless submission via NAS Mini-Slurm central queue (zero Worker needed on compute node!)
  if (typeof args.machine === 'string' && args.machine.trim()) {
    const r = await rpc('queue', {
      action: 'submit',
      machine: args.machine.trim(),
      resource: resource === 'none' ? 'gpu' : resource,
      ...(args.gpus !== undefined ? { gpus: args.gpus } : {}),
      ...(args.numa !== undefined ? { numa: args.numa } : {}),
      ...(args.cpus !== undefined ? { cpus: args.cpus } : {}),
      ...(args.memGiB !== undefined ? { memGiB: args.memGiB } : {}),
      priority,
      cwd,
      label,
      projectId,
      nodeId,
      command: cmdStr,
    }, { ...opts, cwd });
    if (!r || !r.ok) return r || { ok: false, msg: '远程算例入队失败' };
    const j = r.job || {};
    return {
      ok: true,
      remote: true,
      jobId: j.id,
      machine: j.machine,
      status: j.status,
      granted: !!r.granted,
      position: r.position || 0,
      assignedGpus: j.assignedGpus || [],
      assignedNuma: j.assignedNuma || [],
      ...(j.assignedPhysicalCpus ? { assignedPhysicalCpus: j.assignedPhysicalCpus } : {}),
      msg: r.granted
        ? `远程算例「${label}」已在 ${j.machine} 直接开跑（${j.id}，分配 GPU=${(j.assignedGpus || []).join(',') || '—'}${j.assignedPhysicalCpus ? `，AME_CPUS=${j.assignedPhysicalCpus}` : ''}）。完成后结果与日志将自动回传项目看板并唤醒主控。`
        : `远程算例「${label}」已进入 ${j.machine} 排队（${j.id}，队位 #${r.position || 1}，${j.waitReason || '等待资源空闲'}）。空出资源后自动开跑并回传结果。`,
    };
  }

  const logFile = args.logFile || defaultRunLogFile(cwd, projectId, label);
  const workerPayload = {
    commandArgs: [cmdStr],
    label,
    logFile,
    cwd,
    projectId,
    nodeId,
    sessionId,
    resource,
    ...(args.gpus !== undefined ? { gpus: args.gpus } : {}),
    ...(args.numa !== undefined ? { numa: args.numa } : {}),
    ...(args.cpus !== undefined ? { cpus: args.cpus } : {}),
    ...(args.memGiB !== undefined ? { memGiB: args.memGiB } : {}),
  };
  const child = child_process.spawn(
    process.execPath,
    [__filename, '__run_worker', JSON.stringify(workerPayload)],
    { detached: true, stdio: 'ignore', cwd, windowsHide: true }
  );
  child.unref();
  return {
    ok: true,
    pid: child.pid,
    label,
    logFile,
    msg: '计算作业「' + label + '」已在后台脱离运行 (PID ' + child.pid + ')。日志写入 ' + logFile + '。计算结束后会自动向会话发送就绪事件唤醒。现在可以结束本轮回复，期间不用汇报。',
  };
}

function defaultEnvSessionId() {
  if (process.env.AME_SESSION_ID) return process.env.AME_SESSION_ID;
  if (process.env.CLAUDE_SESSION_ID) return process.env.CLAUDE_SESSION_ID;
  if (process.env.CODEX_THREAD_ID) return process.env.CODEX_THREAD_ID.startsWith('codex:') ? process.env.CODEX_THREAD_ID : `codex:${process.env.CODEX_THREAD_ID}`;
  return agySessionFromParent();
}

// agy gives the MCP servers it starts no session id, so a Master opened by hand (no AME_NODE_ID either) went
// unrecognised and its mesh_send was filed under 项目管理中心 (sub-data #245, 12-21). The pet records every agy
// window it tracks (~/.ametyping/agy-sessions/<id>.json: { id, pid, transcript }); the one whose pid is this
// server's parent agy.exe is this session.
function agySessionFromParent({ home = os.homedir(), ppid = process.ppid } = {}) {
  if (!(ppid > 0)) return '';
  return readAgySessionByPids([ppid], { home });
}

function rpc(op, params = {}, opts = {}) {
  const sessionId = params.sessionId || defaultEnvSessionId();
  const projectId = params.projectId || process.env.AME_PROJECT_ID || process.env.AME_MESH_PROJECT_ID || '';
  const envNodeId = process.env.AME_NODE_ID || process.env.AME_MESH_NODE_ID || '';
  const fromNodeId = params.fromNodeId || envNodeId;
  const nodeId = params.nodeId || envNodeId;
  const callerCwd = params.callerCwd || opts.cwd || process.cwd();
  const payload = {
    op,
    ...params,
    sessionId,
    callerCwd,
  };
  if (!sessionId) {
    const pids = Array.isArray(params.callerPids) ? params.callerPids : collectAncestorPids({ useCache: true });
    if (pids.length) payload.callerPids = pids;
  }
  if (projectId) payload.projectId = projectId;
  if (fromNodeId) payload.fromNodeId = fromNodeId;
  if (nodeId) payload.nodeId = nodeId;
  return callLocal('POST', '/mesh/rpc', payload, opts);
}

// ---- MCP Server (JSON-RPC 2.0 over stdio) ----
const MCP_TOOLS = [
  {
    name: 'mesh_skill_upload',
    description: '把本机含 SKILL.md 的整个目录上传到共享用户 Skill 库，供面板下发或 Fleet 自动同步。仅上传用户指定且已检查的目录，不含私密文件。可先 preview，更新同名用户 Skill 需传 currentHash 作为 expectedHash，整包替换并备份旧版。不可覆盖内置 Skill。',
    inputSchema: {
      type: 'object', required: ['path'], additionalProperties: false,
      properties: {
        path: { type: 'string', description: '本机 Skill 目录绝对路径，目录名即 Skill 名，单文件 ≤5 MiB，整包 ≤10 MiB、200 个文件' },
        preview: { type: 'boolean', description: '只比较清单，不上传文件正文或写入' },
        expectedHash: { type: 'string', description: '更新时传已核对的共享库当前版本 SHA-256' },
      },
    },
  },
  {
    name: 'mesh_status',
    description: '只读查看当前会话所属协同项目的局部拓扑状态表（上下游 Master/Worker/Peer 节点、目标 Goal、停机条件 Stop Gate）、授权目录摘要、roleCatalog（外置角色名片目录）、pools（可用模型分组池健康概览）及各机器已安装的 Harness（harnesses）；未绑定项目时会返回已有项目精简列表（projects）与跨机目录摘要（默认纯只读不写盘）。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '可选，项目 ID（不填则自动按当前会话匹配）' },
        sessionId: { type: 'string', description: '可选，当前会话 ID（Claude Code 传纯 UUID 或 claude:<UUID> 均可，AGY 传 agy:<UUID>，Codex 传 codex:<UUID>，OpenCode 传 opencode:<id>）' },
        detail: { type: 'string', enum: ['compact', 'full'], description: '可选，默认 compact（精简模式，仅返回在岗节点与近期摘要，防输出过大）；排障需查完整历史事件/归档节点时传 full' },
        focusNode: { type: 'string', description: '可选，仅查看指定节点（传 nodeId 或别名）的完整状态与契约详情' },
        includeArchived: { type: 'boolean', description: '可选，compact 模式下是否包含已归档历史节点（默认 false）' },
        bindMaster: { type: 'boolean', description: '可选，默认 false（纯只读）；仅在重型 Team 项目尚无已绑定 Master 且需要显式补绑空槽位时传 true（Cowork 项目不支持）' },
        includeTree: { type: 'boolean', description: '可选，是否附带目录完整文件树（默认 false，只返回轻量摘要防输出过大；需查文件树请按需调 mesh_tree）' },
      },
    },
  },
  {
    name: 'mesh_tree',
    description: '按需查看某台电脑上指定文件夹的浅层目录结构树、Git 分支与磁盘可用空间（从群晖缓存秒读或触发轻量扫描，无需拉取实际文件）。',
    inputSchema: {
      type: 'object',
      properties: {
        machine: { type: 'string', description: '目标电脑名称（不填则为本机）' },
        path: { type: 'string', description: '目标文件夹绝对路径' },
        depth: { type: 'number', description: '展开层级（1~5，默认 3）' },
        refresh: { type: 'boolean', description: '是否强制向目标机器重新扫描刷新' },
      },
      required: ['path'],
    },
  },
  {
    name: 'mesh_note',
    description: '为某台电脑上的文件夹更新「AI 备注」（记录该目录的代码入口、运行环境、产物输出规律等经验，不会覆盖用户的「我的备注」）。',
    inputSchema: {
      type: 'object',
      properties: {
        machine: { type: 'string', description: '目标电脑名称（不填则为本机）' },
        path: { type: 'string', description: '文件夹绝对路径' },
        aiNote: { type: 'string', description: 'AI 备注内容' },
        tag: { type: 'string', description: '可选语义标签（仅在该文件夹尚无用户标签时生效：solver/results/code/data/docs）' },
      },
      required: ['path', 'aiNote'],
    },
  },
  {
    name: 'mesh_spawn',
    description: '在目标电脑的指定文件夹启动一个新的协同会话（支持重型 Team Worker 或轻量 Cowork 搭档，也可传入 resumeSessionId 挂载/恢复本机既有历史对话并弹出原窗口续做；支持 claude / codex / opencode / agy / kiro），自动加入当前项目拓扑与糖糖看板分组。轻量搭档请传 mode="cowork"（默认 role="peer"、自动切 git worktree 独立分支防编辑冲突、非 Git 目录平滑回落、免 mesh_report 交卷催促、关窗自动归档，发起方照常自由工作）。选型：按任务难度传 pool（fast-coder / flagship / heavy-reasoner），由路由按额度挑 Agent 与模型；只有确需某个 Agent 时才加 tool，agy / opencode 还必须带 pool 或 model。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '可选，所属项目 ID' },
        projectName: { type: 'string', description: '若尚未创建项目，自动新建的项目名' },
        mode: { type: 'string', enum: ['team', 'cowork'], description: '可选，自动建项目时的协同模式：team=主控编排（默认），cowork=轻量平级搭档（默认 role=peer、自动 git worktree 防冲突、免交卷催促、保留最后回复自动转交与点名防丢、关窗自动归档）' },
        asMission: { type: 'boolean', description: '由父课题 Master 创建子局并启动 Sub-Master' },
        missionName: { type: 'string', description: '子局名称' },
        mentionAlias: { type: 'string', description: '子局在父黑板的可选别名' },
        missionWorkspaces: { type: 'array', items: { type: 'object' }, description: '子局独立工作区围栏（省略时默认继承父课题围栏，配置后以子局自身围栏为准）' },
        parentTaskId: { type: 'string', description: '关联父课题任务 ID' },
        sessionId: { type: 'string', description: '可选，当前主控会话自身 ID（Claude Code 传纯 UUID 或 claude:<UUID> 均可，AGY 传 agy:<UUID>，Codex 传 codex:<UUID>）；手动开启的 Master 首次派活或补绑时传入，服务端精准绑定为 Master（绝不盲猜）' },
        lane: { type: 'string', description: '可选，把新节点挂到一条泳道分支上（纯可视化，不改变派活与汇报关系）：传分支名称，不存在就从 main 新建。用户让你「就 xxx 派人展开调研/推进」时顺手传；要写来源楼层或挂文档时先 mesh_task(action="lane_add") 再传同一个名字。名字与已有分支相近时节点照常启动但暂不挂上，返回 laneConfirm，再用 mesh_task(action="lane_attach") 确认' },
        resumeSessionId: { type: 'string', description: '可选，传入目标电脑上已有的历史会话 ID（如 "agy:<UUID>"、"codex:<UUID>" 或 Claude "<UUID>"）：不新建空白对话，而是将该历史对话挂载/解除归档并经桌宠/无头服务在目标电脑弹出原对话窗口（保留完整上下文与原模型）续做' },
        machine: { type: 'string', description: '目标电脑名称' },
        cwd: { type: 'string', description: '目标电脑上的工作目录绝对路径（需在项目允许访问范围内）' },
        tool: { type: 'string', enum: ['claude', 'codex', 'opencode', 'agy', 'kiro'], description: '可选，指定 Coding Agent。日常派活不传 tool、只传 pool。传 tool 时：tool+model 按指定拉起；tool+pool 在该组里只挑这个 Agent 的模型；agy / opencode 必须带 pool 或 model，否则拒绝（它们不带模型会沿用上次的模型）' },
        excludeTools: { type: 'array', items: { type: 'string', enum: ['claude', 'codex', 'opencode', 'agy', 'kiro'] }, description: '可选，路由选型时排除的 Agent 列表（如 ["codex"]），避免多 Worker 撞同一 Agent' },
        role: { type: 'string', description: '可选，节点角色名（内置 master / worker / verifier / peer / discuss 或自定义角色，自动加载对应规范；其中 discuss 为「人机讨论节点」，供用户直接推敲方案、免看门狗催交卷/自动转交，用户敲 /exit 或关窗即自动归档，用户授意时发帖 @master 转达结论）。只填角色，节点显示名/别名请用 alias 字段' },
        pool: { type: 'string', description: '模型能力组：fast-coder（日常编码）/ flagship（复杂任务）/ heavy-reasoner（强推理、物理与架构判断），按任务难度选；由路由按额度健康度自动选模型并故障回落。与 tool 同时传时只在该组里挑这个 Agent 的模型' },
        model: { type: 'string', description: '可选，显式指定具体模型名（推理强度建议用独立的 effort 参数，也向后兼容 Codex/AGY 的 -low/-medium/-high/-xhigh 后缀）' },
        effort: { type: 'string', enum: ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'], description: '可选，显式指定推理强度（服务端按目标 CLI 自动翻译：Codex → -c model_reasoning_effort=...，Claude/AGY → --effort ...，OpenCode → #variant）；可与 pool、tool 或 model 任意组合，传入时优先覆盖池子或模型名自带的默认强度' },
        pinModel: { type: 'boolean', description: '可选，固定当前模型（额度耗尽/限流时不自动换模型交接，保留原终端等待额度恢复后自动续跑）；显式指定 tool+model 且未传 pool 时默认 true，传 pool 时默认 false' },
        alias: { type: 'string', description: '给该节点起一个易读别名（如：FEKO求解节点）' },
        goal: { type: 'string', description: '本阶段明确的执行目标（Goal）' },
        stopCondition: { type: 'string', description: '停机与检视边界（Stop & Review Gate）：达成何种状态必须停下等待 Review' },
        prompt: { type: 'string', description: '首轮详细执行指令' },
        boundaries: { type: 'array', items: { type: 'string' }, description: '允许该节点修改的文件或目录白名单（由主控拆分配置，交卷时自动核对防越界）' },
        doneWhen: { type: 'array', items: { type: 'string' }, description: '编号的可核对验收条件列表' },
        checks: { type: 'array', items: { type: 'string' }, description: '交卷前必跑的验证命令列表' },
        workspaceMode: { type: 'string', enum: ['inherit', 'worktree'], description: '工作区模式：inherit 共用目录（默认），worktree 自动从主干（main/master）最新提交切出独立 git worktree 分支并发隔离' },
        branch: { type: 'string', description: '可选，workspaceMode=worktree 时指定新分支名' },
        baseRef: { type: 'string', description: '可选，workspaceMode=worktree 时指定切出基线（分支名或 commit SHA）；默认自动切自主干（main 或 master）最新提交，需从当前分支派生可传 "HEAD"' },
        memoryMode: { type: 'string', enum: ['minimal', 'project', 'full'], default: 'minimal', description: '可选，Worker 记忆注入模式（minimal 默认洁净 / project 项目级 / full 全量）' },
        verifierNodeId: { type: 'string', description: '可选，指定验收该节点的只读 verifier 节点 ID 或别名（交卷时优先路由给 verifier 形成闭环，无需每次绕道 Master）' },
        maxRejects: { type: 'number', description: '可选，最大自动打回返工轮次（默认 3；超限触发迭代熔断并通知 Master 介入）' },
      },
      required: ['machine', 'cwd', 'goal', 'prompt'],
    },
  },
  {
    name: 'mesh_send',
    description: '向当前项目拓扑内的另一个节点（Worker 或平级 Cowork 节点）发送指令或协作消息。发给 Worker/Peer 且对方运行中时，若无权限弹窗与人工草稿会直接送入目标 Harness 原生队列（工具间隙即读到）；发给 Master 仍待本轮空闲后合并投递。需立刻叫停跑偏操作时由 Master 传 interrupt=true（安全中断当前轮次并注入紧急插话）。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '可选，项目 ID' },
        toNodeId: { type: 'string', description: '目标节点 ID 或别名' },
        text: { type: 'string', description: '发送的具体指令或协作消息内容' },
        fromNodeId: { type: 'string', description: '可选，发送方自己的节点 ID（契约里的 nodeId；不传时按会话自动识别）' },
        sessionId: { type: 'string', description: '可选，发送方自己的会话 ID（agy 传 agy:<UUID>，Codex 传 codex:<UUID>）；自动识别不到身份、消息被记成「项目管理中心」时传入' },
        goal: { type: 'string', description: '可选，更新目标节点的阶段 Goal' },
        stopCondition: { type: 'string', description: '可选，更新目标节点的停机检视条件 Stop Gate' },
        interrupt: { type: 'boolean', description: '可选（仅 Master 可对非 Master 节点使用）：传 true 时立即安全中断目标当前正在执行的轮次（原生 interrupt 或 Esc 等停稳，绝不误触权限/菜单框）并插播紧急指令' },
        unarchive: { type: 'boolean', description: '可选，目标节点已归档时是否自动解除归档并在目标电脑弹出原对话窗口投递（Master 调用时默认自动解除归档，普通节点需显式传 true）' },
      },
      required: ['toNodeId', 'text'],
    },
  },
  {
    name: 'mesh_report',
    description: '交卷专用：Worker 达成契约目标（Stop Gate）时提交结果摘要、产出文件路径和逐条验收自检，进入 waiting_review 状态，并自动送达验收节点或主控（同时自动发一帖黑板，不要再用 mesh_board_post 重复同一内容）。契约有 doneWhen 时，doneWhenStatus 必须按顺序逐条回填，少一条会被拒收。阻塞、待命、等算例不要用本工具：用 mesh_board_post，开头写 [blocked] 或 [waiting 至 HH:MM]。已交卷且正等待批复时勿重复调用。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '可选，项目 ID' },
        fromNodeId: { type: 'string', description: '可选，当前节点 ID' },
        summary: { type: 'string', description: '执行结果摘要、关键数值指标或阻塞原因' },
        reviewStatus: { type: 'string', enum: ['waiting_review', 'done', 'blocked'], description: '交卷状态（默认 waiting_review）；blocked 仅为兼容保留，阻塞请改用 mesh_board_post 开头写 [blocked]' },
        toParent: { type: 'boolean', description: 'Sub-Master 显式传 true 才向父课题上报' },
        artifacts: { type: 'array', items: { type: 'string' }, description: '产出的图表或数据文件路径列表' },
        doneWhenStatus: { type: 'array', items: { type: 'string' }, description: '按契约 doneWhen 的顺序逐条回填，每条写「通过 / 未通过 + 依据」（如 "1. 单测全绿：通过，node --test 42/42"）；契约有 doneWhen 时必填且条数不能少' },
        checksOutput: { type: 'string', description: '验证命令实际输出摘要' },
        boundaries: { type: 'array', items: { type: 'string' }, description: '可选，显式覆盖本次核对的文件边界白名单' },
      },
      required: ['summary'],
    },
  },
  {
    name: 'mesh_review',
    description: 'Master 专用结单与节点生命周期管理：approve（静默批准结单）、reject（打回返工并可附反馈唤醒）、archive（归档退役：停止唤醒与看门狗监控，但永久保留拓扑与黑板痕迹）、unarchive（解除归档并经桌宠/无头服务在目标电脑重新弹出该节点原对话窗口继续工作，保留完整历史与原模型，可选传 note 直接下发续做指令）、handoff（标准化交接接力：自动继承契约/任务/verifier 引用、注入指定黑板 #楼层与工作区检查指令、按模型池选余量充足的新节点接续并归档前任）、pin/unpin（动态开启或取消节点固定模型：固定后额度耗尽不自动换人，保留原窗口等待额度恢复后自动续跑）。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '可选，项目 ID' },
        nodeId: { type: 'string', description: '目标节点 ID 或别名' },
        action: { type: 'string', enum: ['approve', 'reject', 'archive', 'unarchive', 'handoff', 'pin', 'unpin'], description: 'approve=静默批准结单, reject=打回返工, archive=退役归档保留痕迹, unarchive=解除归档并重弹原对话窗口恢复工作, handoff=标准化交接给新节点继续工作, pin=固定当前模型不自动换人, unpin=取消固定模型恢复自动回落' },
        note: { type: 'string', description: '可选，结单备注、打回返工意见、解除归档后的续做指令或交接补充指令' },
        pool: { type: 'string', description: '仅 action=handoff 时生效；可选，指定继任者使用的模型池（默认沿用前任模型池或角色默认池并排除前任模型）' },
        tool: { type: 'string', enum: ['claude', 'codex', 'agy', 'opencode', 'kiro'], description: '仅 action=handoff 时生效；可选，显式指定继任 CLI（不传则由模型池自动按余量选型）' },
        model: { type: 'string', description: '仅 action=handoff 时生效；可选，配合 tool 指定具体模型名' },
        effort: { type: 'string', enum: ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'], description: '仅 action=handoff 时生效；可选，显式指定继任节点的推理强度（覆盖池子或模型名自带的默认强度）' },
        pinModel: { type: 'boolean', description: '仅 action=handoff 时生效；可选，控制继任节点是否固定模型（显式 tool+model 且未传 pool 时默认 true）' },
        machine: { type: 'string', description: '仅 action=handoff 时生效；可选，指定继任节点运行机器（默认与前任同机）' },
        alias: { type: 'string', description: '仅 action=handoff 时生效；可选，继任节点别名（默认自动生成如 <原别名>-r2）' },
        boardRefs: { type: 'array', items: { type: 'number' }, description: '仅 action=handoff 时生效；可选，Master 指定继任者必读的黑板 #楼层号列表（自动与任务 boardRefs 及前任最后发帖楼层合并）' },
        closeTerminal: { type: 'boolean', description: 'archive 与 handoff 默认都关闭 Worker 窗口（传 false 保留现场）；archive 时节点仍在运行则默认保留窗口，要关需同时传 forceClose:true；从不关闭 master' },
        openTerminal: { type: 'boolean', description: '仅 action=unarchive 时生效：是否同时在目标电脑弹出恢复原会话终端窗口（默认 true；传 false 则仅解除归档状态，待后续发消息时按需唤醒）' },
        forceClose: { type: 'boolean', description: '显式允许关闭仍在运行的终端' },
      },
      required: ['nodeId', 'action'],
    },
  },
  {
    name: 'mesh_transfer',
    description: '请求跨机器自动流式传输文件（2.5GbE 局域网全尺寸直传，无大小上限）：源机器与目标机器在线且开启文件浏览与上传（files & upload）时，自动以 512KB 滑动窗口分块流式传输、支持断点续传并做 CRC-32 整文件校验。传完或失败时通知发起传输的节点（一起完成的多个文件合成一条）。目标文件夹不存在时会自动新建（须在项目允许读写的目录内）。交卷时 artifacts 里写的「机器:路径」会与传输记录核对。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '可选，项目 ID' },
        fromMachine: { type: 'string', description: '源电脑名称' },
        fromPath: { type: 'string', description: '源文件路径' },
        toMachine: { type: 'string', description: '目标电脑名称' },
        toPath: { type: 'string', description: '目标存放路径' },
        size: { type: 'number', description: '可选，预估文件字节大小' },
        note: { type: 'string', description: '可选，传输说明备注' },
      },
      required: ['fromMachine', 'fromPath', 'toMachine', 'toPath'],
    },
  },
  {
    name: 'mesh_run',
    description: '在后台脱离当前会话启动长时间计算或跑批命令（如 FEKO / CEM 求解器），进程退出时自动捕获退出码与日志末尾并向目标会话发送完成事件唤醒，无需占着会话轮询。',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的完整命令字符串' },
        label: { type: 'string', description: '作业易读名称（如：FEKO球体扫频）' },
        cwd: { type: 'string', description: '执行工作目录（默认当前目录）' },
        logFile: { type: 'string', description: '可选，输出日志文件路径' },
        projectId: { type: 'string', description: '可选，所属项目 ID' },
        targetNodeId: { type: 'string', description: '可选，完成后唤醒的目标节点 ID' },
        machine: { type: 'string', description: '可选目标算力机名（如 dell97 / dell211）；传入后直接通过 NAS 中心队列远程无头执行，无需在目标机拉起 Worker 会话，跑完自动回传项目看板' },
        priority: { type: 'string', enum: ['urgent', 'normal', 'low'], default: 'normal', description: '可选排队优先级（urgent 紧急插队 / normal 普通 / low 低优）' },
        resource: { type: 'string', enum: ['none', 'gpu', 'cpu'], default: 'none', description: '可选算力排队锁：gpu 或 cpu 时自动按机排队（若外部进程正占硬件自动等待空闲再跑，默认 none 直接执行）' },
        gpus: { description: '可选（resource="gpu" 时生效）：申请的 GPU 卡数，支持正整数（如 1、2）或 "all"（整机合并），默认 1；拿到槽位后自动注入 CUDA_VISIBLE_DEVICES / AME_ASSIGNED_GPUS / AME_ASSIGNED_NUMA / AME_CPUS' },
        numa: { description: '可选（resource="cpu" 时生效）：申请的 NUMA 节点槽位数，支持正整数（如 1、2）或 "all"，默认 1；拿到槽位后自动注入 AME_ASSIGNED_NUMA / AME_ASSIGNED_CPUS / AME_CPUS / OMP_NUM_THREADS' },
        cpus: { type: 'integer', minimum: 1, maximum: 1024, description: '可选：本次作业申请的并行物理核数配额（自动注入环境变量 AME_CPUS，命令中统一写 -np $env:AME_CPUS 或 -np $AME_CPUS，严禁超线程凑数；不填则按所分配 NUMA 槽位的物理核数扣减系统预留核自动计算）' },
        memGiB: { type: 'number', description: '可选：作业预计占用的主机内存 GiB（自动注入 AME_MEM_GIB；同机运行中作业申报之和加本作业超过总内存 90% 时排队等待）' },
      },
      required: ['command'],
    },
  },
  {
    name: 'mesh_trigger',
    description: '管理项目的文件夹外部事件触发器（监听指定文件夹内新生成的仿真结果文件，文件写入稳定后自动唤醒节点处理；进程退出监听请使用 mesh_run 或 CLI watch-pid）；定时唤醒（timer：过 after 时长后唤醒自己，Master 可用 toNodeId 指定节点；协同节点需要「过一段时间再回来看」时必须用它，不要用 sleep / Start-Sleep / ScheduleWakeup 空等——登记后直接结束本轮回复，项目被用户暂停时唤醒自动推迟；timer_list 列出、timer_cancel 取消）；以及由 Master 管理项目生命周期与看门狗（watchdog_pause/resume/status、project_complete 结项归档并自动生成复盘画像、project_reopen 重新打开）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'list', 'remove', 'pause', 'resume', 'timer', 'timer_list', 'timer_cancel', 'watchdog_pause', 'watchdog_resume', 'watchdog_status', 'project_complete', 'project_reopen'], description: '触发器、定时唤醒、看门狗或项目生命周期操作（watchdog_pause/resume、project_complete/reopen 仅 Master 可调用）' },
        after: { type: 'string', description: 'timer 时必填：多久后唤醒，如 "20m"、"1h30m"、"900s"（60 秒～7 天）' },
        text: { type: 'string', description: 'timer 时填写：醒来后要做什么（会原样出现在唤醒消息里）' },
        toNodeId: { type: 'string', description: 'timer 可选：要唤醒的节点（仅 Master 可指定他人，默认唤醒自己）' },
        timerId: { type: 'string', description: 'timer_cancel 时必填：定时器 ID' },
        projectId: { type: 'string', description: '项目 ID（watchdog_* / project_* 可省略，自动按当前会话/目录解析）' },
        triggerId: { type: 'string', description: '触发器 ID（remove/pause/resume 时必填）' },
        reason: { type: 'string', description: '可选，暂停、恢复或重开的原因说明' },
        summary: { type: 'string', description: '可选，项目结项摘要（project_complete 时写入复盘画像与记忆）' },
        force: { type: 'boolean', description: '可选（仅 cowork 发起人在 project_complete 时生效）：忽略仍在工作的搭档确认，立即强制解散并关闭拉起的搭档窗口' },
        notifyParent: { type: 'boolean', description: '结项时是否通知父课题，默认 true' },
        type: { type: 'string', enum: ['folder'], description: '触发器类型（仅支持 folder；进程退出监听由 mesh_run / CLI watch-pid 处理）' },
        machine: { type: 'string', description: '监听的目标电脑名称' },
        path: { type: 'string', description: '监听的文件夹绝对路径（需在项目授权工作区内）' },
        glob: { type: 'string', description: '文件名匹配通配符（如 *.ffe, *.out, *.csv，默认 *）' },
        maxDepth: { type: 'number', description: '目录递归扫描深度（1~6，默认 4）' },
        targetNodeId: { type: 'string', description: '触发后通知的目标节点 ID（不填则通知主控节点）' },
        label: { type: 'string', description: '触发器说明标签' },
      },
      required: ['action'],
    },
  },
  {
    name: 'mesh_board_post',
    description: '向项目黑板发帖：进展、提问、阻塞、待命都用它。帖子开头写 [blocked] 表示需要主控裁定（自动送达主控）；写 [waiting 至 HH:MM] 或 [waiting 30m] 表示在等算例或别人（只上黑板，不打扰主控，到点恢复巡检）；不写标签是普通进展。交卷不用它：用 mesh_report（写 [done] 不算交卷）。默认本子局；回复父黑板须显式传 projectId="parent" 或父课题 ID。支持 @节点、@all 和 @#频道名。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '可选，项目 ID' },
        nodeId: { type: 'string', description: '强烈建议传入，当前发言节点 ID（防止同目录多节点并行时身份串台）' },
        text: { type: 'string', description: '帖子内容（支持 @节点别名 / @all / @#频道名 点名，以及 #楼层号 引用）' },
        channel: { type: 'string', default: 'main', description: "频道名称（默认 'main'）" },
        artifacts: { type: 'array', items: { type: 'string' }, description: '可选，关联产物文件路径列表' },
        supersedes: { type: 'array', items: { type: 'number' }, description: '可选，本帖修正或覆盖的旧楼层号列表（正文写「覆盖/修正/更正 #N」会自动识别；识别不到时显式传）。读到旧楼层时会附 supersededBy 指向本帖' },
      },
      required: ['text'],
    },
  },
  {
    name: 'mesh_board_read',
    description: '按楼层读取黑板（同时自动推进当前节点的已读游标并清理收件箱中已读楼层的待投递唤醒）；默认本子局，读取父黑板须显式传 projectId="parent" 或父课题 ID。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '可选，项目 ID' },
        nodeId: { type: 'string', description: '可选，当前读取节点 ID（同目录多节点并行或手动开启的 Master 建议传入，以便精准同步已读游标并消去收件箱滞后通知）' },
        sessionId: { type: 'string', description: '可选，当前会话 ID（如 agy:<UUID>）' },
        since: { type: 'number', description: '可选，从该楼层号之后开始增量拉取' },
        limit: { type: 'number', description: '可选，最多拉取条数' },
        channel: { type: 'string', description: '可选，按频道过滤' },
        seqList: { type: 'array', items: { type: 'number' }, description: '可选，精准读取指定的 #楼层号列表' },
        lane: { type: 'string', description: '可选，只读某条泳道分支的帖子（发帖节点或被点名节点挂在该分支上）。返回的条目带 lane；被后续帖修正过的带 supersededBy' },
      },
    },
  },
  {
    name: 'mesh_task',
    description: '管理当前项目的共享任务板与项目画布（Canvas，原推进泳道），支持任务依赖 blockedBy 自动解锁与文件边界 boundaries 声明。lane_add / lane_attach / lane_find 管理项目画布（Canvas）上的可视化分支（不建频道、不设负责人，仍归本项目 Master 管）：有灵感还没计划时用 lane_add(..., planned=false) 记为构想；已有计划但还没开工时用 lane_add(..., planned=true) 记为待办；用户说「开始推进 xxx 时留下的构想/待办」时先 lane_find。新名字与已有分支相近时不会直接建，会返回 needsConfirm 和 similar：同一方向就改用已有分支名，确实是新方向就加 confirmNew=true。分支一律用名字指代，不用记 ID；名字不要带「待办」之类的状态词，状态会自动推算。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'claim', 'update', 'remove', 'track_list', 'track_upsert', 'track_remove', 'lane_add', 'lane_attach', 'lane_find'], description: '任务板与推进泳道操作（含 track_* 管理主线/子项目泳道，lane_* 管理纯可视化泳道分支）' },
        parent: { type: 'string', description: 'lane_add / track_upsert：从哪条泳道长出来（写泳道名称或 ID，默认主线）' },
        planned: { type: 'boolean', description: 'lane_add / track_upsert：区分构想与待办——false/省略=构想（有灵感暂无计划），true=待办（已有计划尚未开工）' },
        done: { type: 'boolean', description: 'lane_add / track_upsert：手动将泳道分支判定为已收口（done=true）或重开（done=false）；用户创建的分支（createdByUser=true）Agent 不可修改名称/说明/归属/文档或删除，仅可调整 planned/done 状态或挂接节点推进' },
        seq: { type: 'number', description: 'lane_add：来源黑板楼层号（可选）' },
        docs: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, machine: { type: 'string' }, note: { type: 'string' } }, required: ['path'] }, description: 'lane_add：挂在分支上的文档（写具体路径，如 docs/ideas/xxx.md；machine 省略为调用方所在电脑）' },
        query: { type: 'string', description: 'lane_find：关键词（空格分隔，需全部命中；匹配名称、说明、文档路径与挂载节点的目标）' },
        state: { type: 'string', enum: ['all', 'idea', 'todo', 'active', 'stalled', 'done'], description: 'lane_find：idea=构想（有灵感无计划、未开工）、todo=待办（已立计划或仅 pending 任务、尚未开工）、active=推进中、stalled=停滞（超过 3 天无动静）、done=已收口（节点全部结单或归档、任务全部完成）；默认 all' },
        targetNodeId: { type: 'string', description: 'lane_attach：要挂上分支的节点 ID 或别名（配合 lane；lane 传空串表示从分支上取下）' },
        targetNodeIds: { type: 'array', items: { type: 'string' }, description: 'lane_attach：一次挂多个节点（ID 或别名），可与 targetNodeId 同时给；有一个找不到就整次不改' },
        lane: { type: 'string', description: 'lane_attach：分支名称' },
        confirmNew: { type: 'boolean', description: 'lane_add / lane_attach：确认这是新方向，跳过相近分支提示直接新建' },
        scope: { type: 'string', enum: ['project', 'family'], description: 'lane_find：project=本项目（默认）；family=连同父课题与兄弟子局一起查（只读）' },
        projectId: { type: 'string', description: '可选，项目 ID' },
        nodeId: { type: 'string', description: '可选，当前调用节点 ID' },
        taskId: { type: 'string', description: '任务 ID（claim/update/remove 时使用）' },
        trackId: { type: 'string', description: '泳道 ID（track_upsert/track_remove 时使用，如 sub-solver）' },
        name: { type: 'string', description: '泳道显示名称（track_upsert 时使用，如 GPU 求解器子项目）' },
        leadNodeId: { type: 'string', description: '泳道负责人/小队长节点 ID 或别名（track_upsert 时使用）' },
        channel: { type: 'string', description: '可选，泳道绑定的黑板频道名（track_upsert 时默认与 trackId 同名）' },
        title: { type: 'string', description: '任务标题' },
        summary: { type: 'string', description: '可选，项目画布分支的一句话总结（最多 160 字，卡片上优先展示；省略则自动摘取 desc 首两行）' },
        desc: { type: 'string', description: '详细展开说明（项目画布分支上限 4000 字、任务上限 2000 字；若超长被截断会返回 warning 提示）' },
        track: { type: 'string', description: '可选，所属推进泳道（默认 main；可写已有泳道分支的名称；子项目写 ID 如 sub-solver，传新 ID 将自动建立子泳道）' },
        phase: { type: 'string', description: '可选，所属阶段/里程碑列标题（如 Phase 1 · 接口定稿；留空按依赖深度自动排布）' },
        milestone: { type: 'boolean', description: '可选，是否为关键里程碑节点（子泳道关键里程碑完成时自动向主线汇报）' },
        ownerNodeId: { type: 'string', description: '负责节点 ID 或别名' },
        status: { type: 'string', enum: ['pending', 'in_progress', 'review', 'done', 'blocked'], description: '任务状态' },
        blockReason: { type: 'string', description: '可选，blocked 原因（如 human_decision / error / external；human_decision 不阻断无依赖旁路任务的 L3 自动推进）' },
        blockedBy: { type: 'array', items: { type: 'string' }, description: '前置依赖任务 ID 列表' },
        boundaries: { type: 'array', items: { type: 'string' }, description: '允许修改的文件或目录白名单' },
        doneWhen: { type: 'array', items: { type: 'string' }, description: '编号的可核对验收条件列表' },
        checks: { type: 'array', items: { type: 'string' }, description: '交卷前必跑的验证命令列表' },
        verifierNodeId: { type: 'string', description: '可选，本任务的验收节点 ID 或别名（claim 时连同 boundaries/doneWhen/checks 一起同步到认领节点）' },
        boardRefs: { type: 'array', items: { type: 'number' }, description: '关联的黑板 #楼层号列表' },
        artifacts: { type: 'array', items: { type: 'string' }, description: '关联产出文件路径列表' },
        missionId: { type: 'string', description: '可选，绑定该父课题任务对应的子协作局 ID（子局结项时自动联动推进）' },
        rejectNote: { type: 'string', description: '可选，总 Master 将 review 任务退回 in_progress 时填写的驳回原因与返工要求' },
      },
      required: ['action'],
    },
  },
  {
    name: 'mesh_channel',
    description: '管理当前项目黑板的多频道事件溯源（创建频道、订阅/退订频道、归档频道，支持 @#频道名 定向唤醒订阅成员）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'subscribe', 'unsubscribe', 'archive'], description: '频道操作' },
        projectId: { type: 'string', description: '可选，项目 ID' },
        channel: { type: 'string', description: '频道名称（create/subscribe/unsubscribe/archive 时必填）' },
        desc: { type: 'string', description: '可选，频道描述' },
        nodeId: { type: 'string', description: '可选，目标节点 ID 或别名' },
      },
      required: ['action'],
    },
  },
  {
    name: 'mesh_workspace',
    description: '仅限 Master 主控使用：为项目一次性配置跨机器工作区安全围栏（rw 读写 / ro 只读），配置后默认自动上锁（workspacesLocked=true）。锁定后禁止擅自改动或扩权；仅当用户明确授意时方可传 userApproved=true 与 reason 解锁更新，并在黑板留审计记录。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '可选，项目 ID（不填且提供 projectName 时自动建项目）' },
        projectName: { type: 'string', description: '可选，新建项目或子协作局的名称' },
        parentId: { type: 'string', description: '可选，归属大课题 ID（传入后作为该大课题的子协作局，自动继承父课题跨机目录围栏且记忆归口到父课题）' },
        sessionId: { type: 'string', description: '可选，当前主控会话自身 ID（Claude Code 传纯 UUID 或 claude:<UUID> 均可，AGY 传 agy:<UUID>，Codex 传 codex:<UUID>）；首次建项目或围栏已锁定时补绑 Master 均可传入，服务端自动规范化前缀并精准绑定' },
        workspaces: {
          type: 'array',
          description: '允许访问的跨机器文件夹列表',
          items: {
            type: 'object',
            properties: {
              machine: { type: 'string', description: '电脑名称' },
              path: { type: 'string', description: '目录绝对路径' },
              mode: { type: 'string', enum: ['rw', 'ro'], description: '读写权限（rw 或 ro）' },
              tag: { type: 'string', description: '可选语义标签（solver/results/code/data/docs）' },
            },
            required: ['machine', 'path'],
          },
        },
        lock: { type: 'boolean', description: '配置后是否立即上锁（默认 true）' },
        userApproved: { type: 'boolean', description: '仅在已锁定且获得用户明确授意时设为 true' },
        reason: { type: 'string', description: '解锁更新围栏时的原因说明（记录在黑板）' },
      },
      required: ['workspaces'],
    },
  },
  {
    name: 'mesh_decision',
    description: '面向人类管理员的非阻塞异步决策队列：遇到必须由人拍板的架构/方案/风险分叉时，由 Master 汇总发起（action="ask"），自动挂起关联 taskIds 并在看板置顶待决策卡片（自动绑定会话上下文/黑板 #楼层/文件行号锚点），同时允许其余无依赖支路继续并行推进；用户批复后自动解锁任务并唤醒 Master。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'ask', 'resolve', 'dismiss', 'reopen'], description: '操作：list 查看决策队列，ask 发起待人工决策项，resolve 批复结案，dismiss 搁置取消，reopen 重开' },
        projectId: { type: 'string', description: '可选，项目 ID' },
        nodeId: { type: 'string', description: '可选，当前调用节点 ID' },
        decisionId: { type: 'string', description: '决策 ID（resolve/dismiss/reopen 时必填）' },
        status: { type: 'string', enum: ['all', 'open', 'resolved', 'dismissed'], description: 'list 时的状态筛选' },
        title: { type: 'string', description: '简短决策标题（ask 时使用）' },
        question: { type: 'string', description: '决策背景、权衡点与具体需要拍板的问题（支持 #楼层 与 [[citekey]] 引用）' },
        options: {
          type: 'array',
          description: '可选，结构化备选方案列表（字符串数组或 {id, label, detail, recommended} 对象数组）',
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  label: { type: 'string' },
                  detail: { type: 'string' },
                  recommended: { type: 'boolean' },
                },
                required: ['label'],
              },
            ],
          },
        },
        defaultOption: { type: 'string', description: '可选，推荐选项的 id 或 label' },
        taskIds: { type: 'array', items: { type: 'string' }, description: '可选，依赖此决策的任务 ID 列表（发起后自动标为 blocked + human_decision，批复后自动解锁）' },
        channel: { type: 'string', default: 'main', description: '关联黑板频道（默认 main）' },
        sourceNodeId: { type: 'string', description: '可选，若 Master 代某个 Worker 提请决策，可传该 Worker 的 nodeId/alias 以便一键定位到其糖糖看板会话' },
        quote: { type: 'string', description: '可选，源会话中关键原文片段（用于糖糖看板一键滚动高亮定位）' },
        boardRefs: { type: 'array', items: { type: 'number' }, description: '可选，关联的黑板 #楼层号列表' },
        files: { type: 'array', items: { type: 'string' }, description: '可选，关联文件路径列表（支持 path:line 或 path:line-endLine 直接跳转高亮）' },
        contextRefs: {
          type: 'array',
          description: '可选，自定义上下文联动锚点数组（{type:"session"|"board"|"file"|"task", ...}）',
          items: { type: 'object' },
        },
        optionId: { type: 'string', description: 'resolve 时选定的选项 id 或 label' },
        reply: { type: 'string', description: 'resolve 时的文字批复说明' },
        wakeNodeIds: { type: 'array', items: { type: 'string' }, description: 'resolve 时除 Master 外额外唤醒的节点 ID/别名' },
      },
      required: ['action'],
    },
  },
];

async function handleMcpCall(name, args = {}, opts = {}) {
  if (name === 'mesh_skill_upload') {
    try {
      if (typeof args.path !== 'string' || !path.isAbsolute(args.path)) throw new Error('请指定 Skill 目录的绝对路径');
      if (args.preview !== undefined && typeof args.preview !== 'boolean') throw new Error('preview 必须为布尔值');
      const { scan, send } = require('../remote/agent/skill-package');
      const dir = path.resolve(args.path);
      const pkg = scan(path.basename(dir), dir);
      return await send(pkg, (d) => rpc('skill_upload', d, opts),
        { preview: args.preview === true, expectedHash: args.expectedHash });
    } catch (e) { return { ok: false, msg: e.message }; }
  }
  switch (name) {
    case 'mesh_status': return rpc('status', args, opts);
    case 'mesh_tree': return rpc('tree', args, opts);
    case 'mesh_note': return rpc('note', args, opts);
    case 'mesh_spawn': return rpc('spawn', args, opts);
    case 'mesh_send': return rpc('send', args, opts);
    case 'mesh_report': return rpc('report', args, opts);
    case 'mesh_review': return rpc('review', args, opts);
    case 'mesh_transfer': return rpc('transfer', args, opts);
    case 'mesh_run': return runBgMcp(args, opts);
    case 'mesh_trigger': return rpc('trigger', args, opts);
    case 'mesh_board_post': return rpc('board_post', args, opts);
    case 'mesh_board_read': return rpc('board_read', args, opts);
    case 'mesh_task': return rpc('task', args, opts);
    case 'mesh_decision': return rpc('decision', args, opts);
    case 'mesh_channel': return rpc('channel', args, opts);
    case 'mesh_workspace': return rpc('workspace', args, opts);
    default: return { ok: false, msg: '未知的工具：' + name };
  }
}

function startMcpStdio(opts = {}) {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'ame-mesh', version: '1.0.0' },
            instructions: 'ame-mesh 用于跨机协同派活（含轻量 Cowork 搭档直拉 mode="cowork" 与重型 Team 编排）、黑板协同（#seq 引用历史帖子）、跨机大文件直传（mesh_transfer）与后台长计算托管（mesh_run）。用户提 cowork / 轻量协同 / 拉个搭档或大项目协同前先读 ame-team skill；未经契约或主控指令授权不执行 git commit，严禁擅自 git push。',
          },
        }) + '\n');
      } else if (msg.method === 'tools/list') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: MCP_TOOLS },
        }) + '\n');
      } else if (msg.method === 'tools/call') {
        const p = msg.params || {};
        const r = await handleMcpCall(p.name, p.arguments || {}, opts);
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(r, null, 2) }],
            isError: r.ok === false,
          },
        }) + '\n');
      } else if (msg.id !== undefined) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
      }
    }
  });
}

// ---- CLI parser for direct command execution ----
function parseCliFlags(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) out[a.slice(2, eq)] = a.slice(eq + 1);
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) out[a.slice(2)] = argv[++i];
      else out[a.slice(2)] = true;
    } else {
      out._.push(a);
    }
  }
  return out;
}

async function runCli(argv = process.argv.slice(2), opts = {}) {
  const flags = parseCliFlags(argv);
  const cmd = flags._[0] || 'status';
  if (cmd === '__run_worker') {
    const payload = JSON.parse(argv[1]);
    await executeCommandWorker(payload);
    return;
  }
  if (cmd === '__watch_worker') {
    const payload = JSON.parse(argv[1]);
    await watchPidWorker(payload);
    return;
  }
  if (cmd === 'run') {
    const dashDashIdx = argv.indexOf('--');
    const subArgv = dashDashIdx >= 0 ? argv.slice(0, dashDashIdx) : argv;
    const runFlags = parseCliFlags(subArgv);
    const commandArgs = dashDashIdx >= 0 ? argv.slice(dashDashIdx + 1) : runFlags._.slice(1);
    if (!commandArgs.length) {
      console.error('缺少要执行的命令。用法: node tools/ame-mesh.js run [options] -- <cmd> [args...]');
      process.exitCode = 1;
      return;
    }
    const cwd = runFlags.cwd || process.cwd();
    const label = runFlags.label || path.basename(commandArgs[0]);
    const logFile = runFlags.log || defaultRunLogFile(cwd, runFlags.project || process.env.AME_PROJECT_ID || '', runFlags.label || cmdArgs[0] || '');
    const projectId = runFlags.projectId || process.env.AME_PROJECT_ID || '';
    const nodeId = runFlags.nodeId || runFlags.targetNodeId || process.env.AME_NODE_ID || '';
    const sessionId = runFlags.sessionId || process.env.AME_SESSION_ID || process.env.CLAUDE_SESSION_ID || '';
    const resource = runFlags.resource === 'gpu' || runFlags.resource === 'cpu' ? runFlags.resource : 'none';
    const gpus = runFlags.gpus !== undefined ? (String(runFlags.gpus).toLowerCase() === 'all' ? 'all' : Number(runFlags.gpus)) : undefined;
    const numa = runFlags.numa !== undefined ? (String(runFlags.numa).toLowerCase() === 'all' ? 'all' : Number(runFlags.numa)) : undefined;
    const cpus = runFlags.cpus !== undefined ? Number(runFlags.cpus) : undefined;
    const memGiB = runFlags.memGiB !== undefined ? Number(runFlags.memGiB) : undefined;
    const isFg = Boolean(runFlags.fg);
    const runPayload = {
      commandArgs,
      label,
      logFile,
      cwd,
      projectId,
      nodeId,
      sessionId,
      resource,
      ...(gpus !== undefined ? { gpus } : {}),
      ...(numa !== undefined ? { numa } : {}),
      ...(cpus !== undefined ? { cpus } : {}),
      ...(memGiB !== undefined ? { memGiB } : {}),
    };
    if (isFg) {
      const r = await executeCommandWorker(runPayload);
      console.log(JSON.stringify(r, null, 2));
      if (!r.ok) process.exitCode = r.exitCode || 1;
      return;
    }
    const child = child_process.spawn(
      process.execPath,
      [__filename, '__run_worker', JSON.stringify(runPayload)],
      { detached: true, stdio: 'ignore', cwd, windowsHide: true }
    );
    child.unref();
    console.log(JSON.stringify({ ok: true, bg: true, pid: child.pid, label, logFile }, null, 2));
    return;
  }
  if (cmd === 'watch-pid') {
    const pid = +flags.pid;
    if (!pid) {
      console.error('缺少 --pid 参数。用法: node tools/ame-mesh.js watch-pid --pid <pid> [--label <name>]');
      process.exitCode = 1;
      return;
    }
    const cwd = flags.cwd || process.cwd();
    const label = flags.label || ('PID ' + pid);
    const projectId = flags.projectId || process.env.AME_PROJECT_ID || '';
    const nodeId = flags.nodeId || flags.targetNodeId || process.env.AME_NODE_ID || '';
    const sessionId = flags.sessionId || process.env.AME_SESSION_ID || process.env.CLAUDE_SESSION_ID || '';
    const intervalMs = +flags.intervalMs || 2000;
    const isFg = Boolean(flags.fg);
    if (isFg) {
      const r = await watchPidWorker({ pid, label, cwd, projectId, nodeId, sessionId, intervalMs });
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    const child = child_process.spawn(
      process.execPath,
      [__filename, '__watch_worker', JSON.stringify({ pid, label, cwd, projectId, nodeId, sessionId, intervalMs })],
      { detached: true, stdio: 'ignore', cwd, windowsHide: true }
    );
    child.unref();
    console.log(JSON.stringify({ ok: true, bg: true, pid: child.pid, watchingPid: pid }, null, 2));
    return;
  }
  if (cmd === 'mcp') return startMcpStdio();
  if (flags.help || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log([
      'AmeMesh 跨机器/跨 Agent 协同工具 (CLI & MCP)',
      '用法:',
      '  node tools/ame-mesh.js status [--projectId <id>] [--sessionId <id>]',
      '  node tools/ame-mesh.js tree --path <dir> [--machine <pc>] [--refresh]',
      '  node tools/ame-mesh.js note --path <dir> --aiNote <text> [--machine <pc>] [--tag <tag>]',
      '  node tools/ame-mesh.js spawn --machine <pc> --cwd <dir> --goal <goal> --prompt <text> [--resumeSessionId <sid>] [--stopCondition <gate>] [--tool claude|codex|opencode|agy|kiro] [--role <role>] [--pool <pool>] [--model <model>] [--alias <name>] [--workspaceMode inherit|worktree] [--branch <name>] [--lane <lane>]',
      '  node tools/ame-mesh.js send --toNodeId <node> --text <msg> [--goal <goal>] [--stopCondition <gate>] [--unarchive]',
      '  node tools/ame-mesh.js review --nodeId <node> --action approve|reject|archive|unarchive|handoff [--note <text>] [--openTerminal true|false]',
      '  node tools/ame-mesh.js report --summary <text> [--reviewStatus waiting_review|done|blocked] [--artifacts a.png,b.csv]',
      '  node tools/ame-mesh.js transfer --fromMachine <pc1> --fromPath <p1> --toMachine <pc2> --toPath <p2> [--size <bytes>] [--note <text>]',
      '  node tools/ame-mesh.js run [--cwd <dir>] [--label <name>] [--log <file>] [--projectId <id>] [--nodeId <id>] [--resource none|gpu|cpu] [--gpus <n|all>] [--numa <n|all>] [--fg] -- <cmd> [args...]',
      '  node tools/ame-mesh.js watch-pid --pid <pid> [--label <name>] [--cwd <dir>] [--projectId <id>] [--nodeId <id>] [--intervalMs <ms>] [--fg]',
      '  node tools/ame-mesh.js trigger --action add|list|remove|pause|resume [--projectId <id>] [--triggerId <id>] [--machine <pc>] [--path <dir>] [--glob <pattern>] [--maxDepth <1-6>] [--targetNodeId <id>] [--label <text>]',
      '  node tools/ame-mesh.js board-post --text <msg> [--projectId <id>] [--channel main] [--artifacts a,b] [--done] [--doneWhenStatus s1,s2] [--checksOutput <text>] [--boundaries p1,p2]',
      '  node tools/ame-mesh.js board-read [--projectId <id>] [--since <seq>] [--limit <n>] [--channel main] [--seqList 1,2,3]',
      '  node tools/ame-mesh.js task --action list|add|claim|update|remove [--projectId <id>] [--taskId <id>] [--title <text>] [--desc <text>] [--ownerNodeId <node>] [--status pending|in_progress|review|done|blocked] [--blockedBy t1,t2] [--boundaries p1,p2] [--doneWhen w1,w2] [--checks c1,c2] [--boardRefs 1,2] [--artifacts a,b]',
      '  node tools/ame-mesh.js channel --action list|create|subscribe|unsubscribe|archive [--projectId <id>] [--channel <name>] [--desc <text>] [--nodeId <id>]',
      '  node tools/ame-mesh.js mcp   (启动标准 stdio MCP Server)',
    ].join('\n'));
    return;
  }
  for (const key of ['artifacts', 'boundaries', 'doneWhen', 'checks', 'blockedBy', 'doneWhenStatus']) {
    if (typeof flags[key] === 'string') {
      flags[key] = flags[key].split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  for (const key of ['seqList', 'boardRefs']) {
    if (typeof flags[key] === 'string') {
      flags[key] = flags[key].split(',').map((s) => s.trim()).filter(Boolean).map(Number).filter((n) => Number.isInteger(n));
    }
  }
  if (flags.size != null) flags.size = +flags.size || 0;
  if (flags.depth != null) flags.depth = +flags.depth || 3;
  for (const key of ['since', 'limit', 'maxDepth']) {
    if (flags[key] != null) {
      const n = Number(flags[key]);
      if (Number.isFinite(n)) flags[key] = n;
    }
  }
  for (const key of ['done', 'openTerminal', 'closeTerminal', 'forceClose', 'unarchive', 'bindMaster']) {
    if (flags[key] === true || flags[key] === 'true') flags[key] = true;
    else if (flags[key] === false || flags[key] === 'false') flags[key] = false;
  }
  delete flags._;
  const CLI_OP_MAP = {
    'board-post': 'board_post',
    'board-read': 'board_read',
    task: 'task',
    channel: 'channel',
  };
  const op = CLI_OP_MAP[cmd] || cmd;
  const res = await rpc(op, flags, opts);
  console.log(JSON.stringify(res, null, 2));
  if (res.ok === false) process.exitCode = 1;
}

if (require.main === module) {
  runCli();
}

module.exports = { rpc, handleMcpCall, MCP_TOOLS, agySessionFromParent, loadAuth, callLocal, savePendingMeshEvent, buildAssignedEnv, executeCommandWorker, watchPidWorker, runBgMcp, runCli, parseCliFlags };

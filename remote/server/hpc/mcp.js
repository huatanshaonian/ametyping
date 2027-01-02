// Windose HPC MCP (windose-hpc): unified interface for Sugon/SCNet (11 clusters + rayfile-c),
// Google Colab, and local Mini-Slurm GPU/NUMA compute machines.
// All SSH keys and rayfile-c tokens stay exclusively on the gateway (ubuntu_hpc); client agents never see credentials.
'use strict';

const INSTRUCTIONS = [
  'Windose 统一超算与算力调度 MCP（覆盖曙光/SCNet 多中心集群、Google Colab 与本地 GPU/NUMA 算力机）。',
  '1. 提交前先调 hpc_status 查看可用集群/分区/GPU 负载与 Colab 余额；',
  '2. 曙光大算例产物需要高速回传（rayfile-c 720Mbps）时，工作目录应落在对应账号的快传共享根目录下（如合肥 huatan 的 /public/home/huatan/workspace/... 或 acc143g266 的 /public/home/acc143g266/TangYC/...），outputDir 指向 /mnt/nas/sugon-out/...；',
  '3. 批量投产（>=2 个作业）务必传相同的 batchId（默认 notifyMode="batch_or_error"）：单作业 exit 0 静默记账不唤醒，非 0 立即通知负责节点，整批结束后统一汇总。失败时按事件中的说明反馈处置结果，10 分钟内无处理回执才向用户升级。作业脚本末尾应自带物理/数据硬自检并在异常时返回非 0 退出码，防止 exit 0 假成功；',
  '4. 科研算例失败严禁盲目重投或擅改科研代码，先调 hpc_logs / hpc_history 收集报错证据向用户或 Master 汇报。',
].join('\n');

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const MUTATING = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

const TOOLS = [
  {
    name: 'hpc_status',
    description: '查看全部算力状态：本地 GPU/NUMA 算力机负载、Google Colab 余额/运行时、以及曙光/SCNet 全部超算入口的在线状态、分区、在途作业、快传支持与密钥到期提醒。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
  },
  {
    name: 'hpc_jobs',
    description: '查询 Mini-Slurm 队列中的运行中、排队中与近期已完成作业列表。',
    inputSchema: {
      type: 'object',
      properties: {
        machine: { type: 'string', description: '可选：按算力机或网关机名过滤' },
        providerType: { type: 'string', enum: ['local-agent', 'colab', 'sugon'], description: '可选：按算力提供方过滤' },
        status: { type: 'string', enum: ['running', 'queued', 'done', 'failed', 'cancelled'], description: '可选：按状态过滤' },
        batchId: { type: 'string', description: '可选：按批次 ID 过滤' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '返回条数上限（默认 30）' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'hpc_submit',
    description: '远程提交无人值守计算作业到曙光超算（sugon）、Google Colab（colab）或本地算力机（local-agent）。',
    inputSchema: {
      type: 'object',
      properties: {
        providerType: { type: 'string', enum: ['sugon', 'colab', 'local-agent'], description: '算力提供方（默认 sugon）' },
        command: { type: 'string', description: '要执行的完整命令' },
        label: { type: 'string', description: '作业名称/备注' },
        sugonProfile: { type: 'string', description: '曙光入口 ID（如 hf-huatan / hf-acc / ks-acc / hrb-acc / wuzh-acc / xa-acc / xh5-acc / ty-acc）' },
        partition: { type: 'string', description: '曙光 Slurm 分区名（留空使用该入口默认分区）' },
        nodes: { type: 'integer', minimum: 1, maximum: 128, description: '曙光节点数（默认 1）' },
        ntasks: { type: 'integer', minimum: 1, maximum: 4096, description: '曙光总进程/核数（默认 1）' },
        gpus: { type: 'integer', minimum: 0, maximum: 16, description: 'GPU 卡数（曙光或本地 GPU）' },
        walltime: { type: 'string', description: '曙光巡检提醒间隔，如 12:00:00。仅提醒，不设置 Slurm 时限。留空沿用网关配置 maxWalltime，未配置时为 24 小时' },
        remoteWorkDir: { type: 'string', description: '曙光远端工作目录（留空使用配置默认）' },
        uploadPaths: { type: 'array', items: { type: 'string' }, description: '需上传的网关机本地文件/目录路径列表' },
        downloadPath: { type: 'string', description: '完成后需拉回的远端相对或绝对路径' },
        outputDir: { type: 'string', description: '网关机保存目录（推荐 /mnt/nas/sugon-out/... 或 /mnt/nas/colab-out/...）；Colab 作业会同时在此目录持续落盘完整运行日志 job.log、定时增量同步产物，且非 0 退出/超时时也会抢救下载并写入 _INCOMPLETE.json' },
        colabGpu: { type: 'string', enum: ['H100', 'A100', 'G4', 'L4', 'T4'], description: 'Colab GPU 型号（首选）' },
        fallbackGpus: { type: 'array', items: { type: 'string', enum: ['H100', 'A100', 'G4', 'L4', 'T4'] }, description: '可选：Colab 备选降级 GPU 列表（传空数组 [] 表示仅抢首选卡不降级；默认 ["L4","T4"]）' },
        colabHighMem: { type: 'boolean', description: '可选：是否申请 Colab 高内存机型（--high-mem）。标准 T4 主机内存仅约 12.7 GB，高内存 T4 约 51 GB；大 FDTD/网格/后处理作业建议默认开启 colabHighMem: true 以避免 OOM (-9/137/247)' },
        reuseSession: { type: 'boolean', description: 'Colab 正常完成或脚本报错后保留会话供后续同卡型作业直接接手（不限同批次，不重启卡）。A100/H100/G4 默认保留 15 分钟，其余卡显式开启后保留 45 秒；传 false 则跑完即退卡且拒绝复用已有闲置卡。' },
        acquireRetries: { type: 'integer', minimum: 0, maximum: 3000, description: '可选：Colab 抢卡重试轮数（默认 0，上限 3000，按 30s/轮可覆盖 24 小时；遇 503/412 无库存时恒定短步长重试，遇 400 无资格自动剔除，遇 429/冷却立即停止保护账号）' },
        acquireWaitSec: { type: 'integer', minimum: 5, maximum: 300, description: '可选：Colab 抢卡轮询间隔秒数（默认 30，恒定步长 ±15% 随机抖动，不做指数退避放大）' },
        acquireTimeoutMin: { type: 'integer', minimum: 0, maximum: 1440, description: '可选：Colab 抢卡最大总等待时长（分钟，上限 1440 即 24 小时，0 表示仅受 acquireRetries 限制）' },
        maxDurationMin: { type: 'integer', minimum: 1, description: '巡检提醒时长（分钟），优先于 walltime。Colab 默认 120，曙光默认取网关 maxWalltime，本地算力仅显式指定时启用。到时唤醒提交节点核查 hpc_jobs / hpc_logs，不中断作业。重复提醒至少间隔 30 分钟' },
        minBalanceCcu: { type: 'number', minimum: 0, description: 'Colab 余额红线（CCU）' },
        machine: { type: 'string', description: '本地算力机名（local-agent 必填；sugon/colab 可留空自动选网关）' },
        resource: { type: 'string', enum: ['gpu', 'cpu'], description: '资源类型（local-agent 用）' },
        numa: { type: 'integer', minimum: 1, maximum: 32, description: '本地 CPU/NUMA 路数' },
        cpus: { type: 'integer', minimum: 1, maximum: 1024, description: '可选（local-agent 用）：本次作业申请的并行物理核数配额（自动注入环境变量 AME_CPUS，供 -np $env:AME_CPUS / -np $AME_CPUS 读取；不填则按所分配 NUMA 槽位的物理核数扣减系统预留核自动计算，不超线程凑数）' },
        memGiB: { type: 'number', exclusiveMinimum: 0, maximum: 4096, description: '可选（local-agent 用）：作业预计占用的主机内存 GiB（自动注入 AME_MEM_GIB）。填写后，同机运行中作业申报之和加本作业超过总内存 90% 时排队等待，避免两个大作业同时把内存吃满（如 dell97 双 MoM 作业约 120 GB）' },
        cwd: { type: 'string', description: '工作目录' },
        priority: { type: 'string', enum: ['urgent', 'normal', 'low'], description: '队列优先级（默认 normal）' },
        projectId: { type: 'string', description: '可选：关联 AmeMesh 项目 ID（完成后结果回传黑板）' },
        nodeId: { type: 'string', description: '可选：关联提交节点 ID（定向唤醒该 Worker）' },
        batchId: { type: 'string', description: '可选：批次 ID（如 PILOT_MESH / P0_BENCH）；填写后默认启用 batch_or_error 通知模式：单作业 exit 0 静默不唤醒，非 0 立刻报警，整批结束统一汇总唤醒一次' },
        notifyMode: { type: 'string', enum: ['batch_or_error', 'each', 'error_only'], description: '可选：完成通知模式（传 batchId 时默认 batch_or_error，否则默认 each；error_only 仅失败时通知）' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    annotations: MUTATING,
  },
  {
    name: 'hpc_cancel',
    description: '中止运行中作业（曙光自动 scancel、Colab 自动 colab stop、本地 kill）或取消排队作业。',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Mini-Slurm 作业 ID（qjob_...）' },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
  {
    name: 'hpc_colab_hold',
    description: '管理作业结束后的闲置 Colab 卡。原节点 request 申请延长 1–60 分钟，项目 Master 用 requestId approve/reject。空闲询问须原节点用 confirm 加确认码 requestId 明确回复，超时退卡。release 主动退卡。身份取自当前 Mesh 会话。',
    inputSchema: { type: 'object', required: ['jobId', 'action'], properties: {
      jobId: { type: 'string' },
      action: { type: 'string', enum: ['status', 'request', 'approve', 'reject', 'confirm', 'release'] },
      minutes: { type: 'integer', minimum: 1, maximum: 60 },
      reason: { type: 'string' }, requestId: { type: 'string' },
    } },
  },
  {
    name: 'hpc_prioritize',
    description: '调整排队中计算作业的优先级（urgent / normal / low）。',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: '排队中的作业 ID（qjob_...）' },
        priority: { type: 'string', enum: ['urgent', 'normal', 'low'], description: '目标优先级' },
      },
      required: ['jobId', 'priority'],
      additionalProperties: false,
    },
    annotations: MUTATING,
  },
  {
    name: 'hpc_history',
    description: '实时查询指定（或全部）曙光/SCNet 入口近 N 天的真实 Slurm 历史作业记录（sacct）。',
    inputSchema: {
      type: 'object',
      properties: {
        profile: { type: 'string', description: '可选：曙光入口 ID（如 hf-huatan、hf-acc、ks-acc）；留空则并发查询全部入口' },
        days: { type: 'integer', minimum: 1, maximum: 180, description: '回溯天数（默认 30 天）' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '每个入口最多返回条数（默认 20）' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'hpc_logs',
    description: '读取指定曙光/SCNet Slurm 作业的 stderr/stdout 尾部日志，或读取 Mini-Slurm 作业日志尾部。',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Mini-Slurm 作业 ID（qjob_...）；与 profile+slurmJobId 二选一' },
        profile: { type: 'string', description: '曙光入口 ID（如 hf-huatan / hf-acc）' },
        slurmJobId: { type: 'string', description: 'Slurm 数字作业 ID（如 29317793）' },
        workDir: { type: 'string', description: '可选：作业目录（留空自动通过 sacct 查询）' },
        lines: { type: 'integer', minimum: 10, maximum: 300, description: '读取行数（默认 80）' },
        keepAlive: { type: 'boolean', description: '可选：收到 Colab 空跑关机预警后传 true 发送保留信号，取消当前 10 分钟自动关机倒计时' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
];

function createHpcTools({ mesh, caller }) {
  async function call(name, args = {}) {
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) throw new Error('未知工具：' + name);
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('参数必须是对象');
    for (const k of Object.keys(args)) {
      if (!Object.hasOwn(tool.inputSchema.properties, k)) throw new Error('未知参数：' + k);
    }
    if (!mesh || !mesh.computeQueue) throw new Error('看板服务器未启用 Mini-Slurm 算力队列');

    if (name === 'hpc_colab_hold') return mesh.colabHolds.call(args, caller);
    if (name === 'hpc_status') {
      const q = mesh.computeQueue.list({});
      const machines = typeof mesh.machinesSummary === 'function' ? mesh.machinesSummary() : [];
      return {
        ok: true,
        providers: q.providers || [],
        machines,
        activeJobs: (q.jobs || []).filter((j) => j.status === 'running' || j.status === 'queued').length,
      };
    }

    if (name === 'hpc_jobs') {
      const q = mesh.computeQueue.list({ machine: args.machine || '' });
      let jobs = Array.isArray(q.jobs) ? q.jobs : [];
      if (args.providerType) jobs = jobs.filter((j) => j.providerType === args.providerType);
      if (args.status) jobs = jobs.filter((j) => j.status === args.status);
      if (args.batchId) jobs = jobs.filter((j) => j.batchId === String(args.batchId).trim());
      const lim = Math.min(100, Math.max(1, Number(args.limit) || 30));
      return { ok: true, total: jobs.length, jobs: jobs.slice(-lim).reverse() };
    }

    if (name === 'hpc_submit') {
      const command = typeof args.command === 'string' ? args.command.trim() : '';
      if (!command) throw new Error('参数无效：command 不能为空');
      const provType = args.providerType || 'sugon';
      if (provType === 'local-agent' && !args.machine) throw new Error('参数无效：local-agent 模式必须提供 machine');
      return mesh.computeQueue.enqueue({
        machine: args.machine || '',
        providerType: provType,
        mode: 'remote',
        resource: args.resource || (provType === 'colab' || (Number(args.gpus) || 0) > 0 ? 'gpu' : 'cpu'),
        gpus: args.gpus,
        numa: args.numa,
        cpus: args.cpus,
        memGiB: args.memGiB,
        priority: args.priority || 'normal',
        sugonProfile: args.sugonProfile || '',
        partition: args.partition || '',
        nodes: args.nodes,
        ntasks: args.ntasks,
        walltime: args.walltime || '',
        remoteWorkDir: args.remoteWorkDir || '',
        uploadPaths: args.uploadPaths,
        downloadPath: args.downloadPath || '',
        outputDir: args.outputDir || '',
        colabGpu: args.colabGpu || '',
        fallbackGpus: Array.isArray(args.fallbackGpus) ? args.fallbackGpus : undefined,
        colabHighMem: Boolean(args.colabHighMem),
        reuseSession: args.reuseSession,
        acquireRetries: args.acquireRetries,
        acquireWaitSec: args.acquireWaitSec,
        acquireTimeoutMin: args.acquireTimeoutMin,
        maxDurationMin: args.maxDurationMin,
        minBalanceCcu: args.minBalanceCcu,
        cwd: args.cwd || '',
        label: args.label || command.slice(0, 50),
        projectId: args.projectId || '',
        nodeId: args.nodeId || '',
        batchId: args.batchId || '',
        notifyMode: args.notifyMode || '',
        command,
      });
    }

    if (name === 'hpc_cancel') {
      if (typeof args.jobId !== 'string' || !args.jobId.trim()) throw new Error('参数无效：缺少 jobId');
      return mesh.computeQueue.cancel(args.jobId.trim());
    }

    if (name === 'hpc_prioritize') {
      if (typeof args.jobId !== 'string' || !args.jobId.trim()) throw new Error('参数无效：缺少 jobId');
      return mesh.computeQueue.setPriority(args.jobId.trim(), args.priority || 'urgent');
    }

    if (name === 'hpc_history') {
      if (typeof mesh.querySugon !== 'function') throw new Error('当前服务端版本不支持实时查询超算历史');
      return await mesh.querySugon('history', {
        profile: typeof args.profile === 'string' ? args.profile.trim() : '',
        days: Math.min(180, Math.max(1, Number(args.days) || 30)),
        limit: Math.min(100, Math.max(1, Number(args.limit) || 20)),
      });
    }

    if (name === 'hpc_logs') {
      if (args.jobId) {
        const jid = String(args.jobId).trim();
        const q = mesh.computeQueue.list({});
        const job = (q.jobs || []).find((j) => j.id === jid);
        if (!job) throw new Error('找不到作业：' + args.jobId);
        const ka = args.keepAlive === true && typeof mesh.keepAliveJob === 'function'
          ? mesh.keepAliveJob(jid, 'hpc_logs(keepAlive=true)')
          : null;
        return {
          ok: true, jobId: job.id, status: job.status, exitCode: job.exitCode,
          ...(job.gpuUtilPct != null ? { gpuUtilPct: job.gpuUtilPct } : {}),
          ...(job.cpuSec != null ? { cpuSec: job.cpuSec } : {}),
          ...(job.memUsedGiB != null ? { memUsedGiB: job.memUsedGiB } : {}),
          ...(ka && ka.ok ? { keepAlive: true, keptUntil: ka.keptUntil } : {}),
          reason: job.reason || '', tail: job.tail || '',
        };
      }
      if (!args.slurmJobId || !/^\d{1,20}$/.test(String(args.slurmJobId).trim())) {
        throw new Error('参数无效：请提供 jobId 或有效的数字 slurmJobId');
      }
      if (typeof mesh.querySugon !== 'function') throw new Error('当前服务端版本不支持实时读取超算日志');
      return await mesh.querySugon('logs', {
        profile: typeof args.profile === 'string' ? args.profile.trim() : '',
        slurmJobId: String(args.slurmJobId).trim(),
        workDir: typeof args.workDir === 'string' ? args.workDir.trim() : '',
        lines: Math.min(300, Math.max(10, Number(args.lines) || 80)),
      });
    }

    throw new Error('不支持的工具：' + name);
  }

  return { tools: TOOLS, call };
}

module.exports = { TOOLS, INSTRUCTIONS, createHpcTools };

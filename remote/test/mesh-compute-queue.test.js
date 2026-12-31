'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createComputeQueue } = require('../server/mesh-compute-queue');
const {
  probeGpu,
  probeCpu,
  probeCompute,
  parseNvidiaSmiOutput,
  parseNvidiaSmiPmonOutput,
  evaluateGpuBusy,
  parseCpuListCount,
  normalizePciBusId,
  readPciNumaNode,
  readNumaNodes,
} = require('../agent/compute-probe');
const { buildAssignedEnv, MCP_TOOLS } = require('../../tools/ame-mesh');

function makeDell97Probe({ gpu0Busy = false, gpu1Busy = false, numa0Busy = false, numa1Busy = false, at = 1000000 } = {}) {
  return {
    at,
    hasGpu: true,
    gpuBusy: gpu0Busy && gpu1Busy,
    gpus: [
      {
        index: 0,
        name: 'NVIDIA GeForce RTX 4090',
        pciBusId: '00000000:73:00.0',
        memUsedMiB: gpu0Busy ? 8000 : 1,
        memTotalMiB: 24564,
        utilPct: gpu0Busy ? 65 : 0,
        busy: gpu0Busy,
        numaNode: 0,
      },
      {
        index: 1,
        name: 'NVIDIA GeForce RTX 4090',
        pciBusId: '00000000:A6:00.0',
        memUsedMiB: gpu1Busy ? 8000 : 1,
        memTotalMiB: 24564,
        utilPct: gpu1Busy ? 65 : 0,
        busy: gpu1Busy,
        numaNode: 1,
      },
    ],
    cores: 104,
    cpuCount: 104,
    load1: (numa0Busy && numa1Busy) ? 96.0 : 2.1,
    loadRatio: (numa0Busy && numa1Busy) ? 0.923 : 0.02,
    cpuBusy: numa0Busy && numa1Busy,
    numaNodes: [
      { id: 0, cpuList: '0-25,52-77', cpuCount: 52, busy: numa0Busy },
      { id: 1, cpuList: '26-51,78-103', cpuCount: 52, busy: numa1Busy },
    ],
  };
}

describe('mesh-compute-queue (Mini-Slurm multi-GPU & dual-socket NUMA scheduler)', () => {
  it('enforces per-machine exclusive GPU slots (backward compat), allows cross-machine parallelism, and promotes FIFO on complete', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-cq-'));
    try {
      let curTime = 1000000;
      const q = createComputeQueue({ dataDir: tmp, now: () => curTime });

      // 1) First GPU job on remote3090 granted immediately
      const j1 = q.enqueue({ machine: 'remote3090', resource: 'gpu', label: 'CuPy MoM 1' });
      assert.equal(j1.ok, true);
      assert.equal(j1.granted, true);
      assert.equal(j1.job.status, 'running');
      assert.deepEqual(j1.job.assignedGpus, [0]);

      // 2) Second GPU job on remote3090 queues behind j1
      curTime += 100;
      const j2 = q.enqueue({ machine: 'remote3090', resource: 'gpu', label: 'Train AE 2' });
      assert.equal(j2.ok, true);
      assert.equal(j2.granted, false);
      assert.equal(j2.job.status, 'queued');
      assert.equal(j2.position, 1);

      // 3) GPU job on dell211 does NOT block on remote3090
      const jOther = q.enqueue({ machine: 'dell211', resource: 'gpu', label: 'FEKO dell211' });
      assert.equal(jOther.ok, true);
      assert.equal(jOther.granted, true);

      // 4) CPU job on remote3090 does NOT block on its GPU slot
      const jCpu = q.enqueue({ machine: 'remote3090', resource: 'cpu', label: 'Mesh gen CPU' });
      assert.equal(jCpu.ok, true);
      assert.equal(jCpu.granted, true);

      // 5) Completing j1 automatically promotes j2 to running
      const c1 = q.complete(j1.job.id, { ok: true });
      assert.equal(c1.ok, true);
      const p2 = q.poll(j2.job.id);
      assert.equal(p2.granted, true);
      assert.equal(p2.job.status, 'running');
      assert.deepEqual(p2.job.assignedGpus, [0]);

      // 6) Persistence survives reload
      const qReload = createComputeQueue({ dataDir: tmp, now: () => curTime });
      const listed = qReload.list({ machine: 'remote3090' });
      assert.ok(listed.jobs.some((x) => x.id === j2.job.id && x.status === 'running'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('defers queued GPU job when external manual process occupies GPU (legacy probe), then grants once free, and reclaims stale leases', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-cq-ext-'));
    try {
      let curTime = 2000000;
      let gpuBusy = true;
      const q = createComputeQueue({
        dataDir: tmp,
        now: () => curTime,
        leaseMs: 60000,
        getMachineProbe: (m) => (m === 'remote3090' ? { hasGpu: true, gpuBusy, cpuBusy: false, at: curTime } : null),
      });

      // External manual FEKO/PyTorch is occupying 3090 -> queued job waits
      const j1 = q.enqueue({ machine: 'remote3090', resource: 'gpu', label: 'Wait external GPU' });
      assert.equal(j1.ok, true);
      assert.equal(j1.granted, false);
      assert.match(j1.job.waitReason, /外部进程占用/);

      // External process finishes -> next poll grants slot immediately
      gpuBusy = false;
      curTime += 5000;
      const p1 = q.poll(j1.job.id);
      assert.equal(p1.granted, true);
      assert.equal(p1.job.status, 'running');

      // Second job queues; if j1 crashes (no heartbeat > leaseMs), j1 is reclaimed and j2 promoted
      const j2 = q.enqueue({ machine: 'remote3090', resource: 'gpu', label: 'After crash' });
      assert.equal(j2.granted, false);
      curTime += 65000;
      const p2 = q.poll(j2.job.id);
      assert.equal(p2.granted, true);
      assert.equal(p2.job.status, 'running');
      const all = q.list({ machine: 'remote3090' }).jobs;
      assert.equal(all.find((x) => x.id === j1.job.id).status, 'failed');

      // Cancel releases slot
      const can = q.cancel(j2.job.id);
      assert.equal(can.ok, true);
      assert.equal(can.job.status, 'cancelled');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports dual-GPU parallel execution on dell97 with exact card & NUMA affinity assignment', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-cq-dual-'));
    try {
      let curTime = 3000000;
      const q = createComputeQueue({
        dataDir: tmp,
        now: () => curTime,
        getMachineProbe: (m) => (m === 'dell97' ? makeDell97Probe({ at: curTime }) : null),
      });

      assert.deepEqual(q.slotsFor('dell97'), { gpu: 2, cpu: 2 });

      const j1 = q.enqueue({ machine: 'dell97', resource: 'gpu', gpus: 1, label: 'Run A' });
      assert.equal(j1.granted, true);
      assert.deepEqual(j1.job.assignedGpus, [0]);
      assert.deepEqual(j1.job.assignedNuma, [0]);
      assert.equal(j1.job.assignedCpus, '0-25,52-77');

      curTime += 100;
      const j2 = q.enqueue({ machine: 'dell97', resource: 'gpu', gpus: 1, label: 'Run B' });
      assert.equal(j2.granted, true);
      assert.deepEqual(j2.job.assignedGpus, [1]);
      assert.deepEqual(j2.job.assignedNuma, [1]);
      assert.equal(j2.job.assignedCpus, '26-51,78-103');

      // Third 1-GPU job queues until one finishes
      curTime += 100;
      const j3 = q.enqueue({ machine: 'dell97', resource: 'gpu', gpus: 1, label: 'Run C' });
      assert.equal(j3.granted, false);
      assert.equal(j3.position, 1);

      // Completing j1 frees GPU 0 -> j3 gets GPU 0
      q.complete(j1.job.id, { ok: true });
      const p3 = q.poll(j3.job.id);
      assert.equal(p3.granted, true);
      assert.deepEqual(p3.job.assignedGpus, [0]);
      assert.deepEqual(p3.job.assignedNuma, [0]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('avoids externally busy GPU 0 and allocates free GPU 1 immediately without blocking the machine', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-cq-ext1-'));
    try {
      let curTime = 4000000;
      let gpu0Busy = true;
      const q = createComputeQueue({
        dataDir: tmp,
        now: () => curTime,
        getMachineProbe: (m) => (m === 'dell97' ? makeDell97Probe({ gpu0Busy, gpu1Busy: false, at: curTime }) : null),
      });

      // GPU 0 is externally occupied, GPU 1 is free -> gpus=1 immediately gets GPU 1!
      const j1 = q.enqueue({ machine: 'dell97', resource: 'gpu', gpus: 1, label: 'Single on free card' });
      assert.equal(j1.granted, true);
      assert.deepEqual(j1.job.assignedGpus, [1]);
      assert.deepEqual(j1.job.assignedNuma, [1]);

      // Another gpus=1 waits while GPU 0 is still externally busy
      curTime += 100;
      const j2 = q.enqueue({ machine: 'dell97', resource: 'gpu', gpus: 1, label: 'Wait GPU 0' });
      assert.equal(j2.granted, false);
      assert.match(j2.job.waitReason, /外部进程占用/);

      // External process on GPU 0 finishes -> j2 gets GPU 0
      gpu0Busy = false;
      curTime += 1000;
      const p2 = q.poll(j2.job.id);
      assert.equal(p2.granted, true);
      assert.deepEqual(p2.job.assignedGpus, [0]);
      assert.deepEqual(p2.job.assignedNuma, [0]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('atomically allocates dual-GPU merged jobs (gpus=2 / gpus="all") and prevents starvation via HoL reservation', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-cq-hol-'));
    try {
      let curTime = 5000000;
      const q = createComputeQueue({
        dataDir: tmp,
        now: () => curTime,
        getMachineProbe: (m) => (m === 'dell97' ? makeDell97Probe({ at: curTime }) : null),
      });

      // 1) A single-GPU job starts on GPU 0
      const j1 = q.enqueue({ machine: 'dell97', resource: 'gpu', gpus: 1, label: 'Initial 1-GPU' });
      assert.equal(j1.granted, true);
      assert.deepEqual(j1.job.assignedGpus, [0]);

      // 2) Dual-GPU merged job (gpus='all') arrives -> only GPU 1 is free, so it MUST wait atomically
      curTime += 100;
      const jDual = q.enqueue({ machine: 'dell97', resource: 'gpu', gpus: 'all', label: 'Dual-4090 MoM' });
      assert.equal(jDual.granted, false);
      assert.equal(jDual.job.status, 'queued');

      // 3) A later single-GPU job arrives -> MUST NOT steal GPU 1 and starve jDual (HoL reservation)
      curTime += 100;
      const jLateSingle = q.enqueue({ machine: 'dell97', resource: 'gpu', gpus: 1, label: 'Late 1-GPU' });
      assert.equal(jLateSingle.granted, false);
      assert.match(jLateSingle.job.waitReason, /防饥饿/);

      // 4) Once j1 finishes, BOTH GPUs are free -> jDual atomically acquires [0, 1] and both NUMA nodes
      curTime += 100;
      q.complete(j1.job.id, { ok: true });
      const pDual = q.poll(jDual.job.id);
      assert.equal(pDual.granted, true);
      assert.deepEqual(pDual.job.assignedGpus, [0, 1]);
      assert.deepEqual(pDual.job.assignedNuma, [0, 1]);
      assert.equal(pDual.job.assignedCpus, '0-25,52-77,26-51,78-103');

      // jLateSingle still waits while jDual holds both GPUs
      const pLate1 = q.poll(jLateSingle.job.id);
      assert.equal(pLate1.granted, false);

      // 5) Once jDual completes, jLateSingle runs on GPU 0
      q.complete(jDual.job.id, { ok: true });
      const pLate2 = q.poll(jLateSingle.job.id);
      assert.equal(pLate2.granted, true);
      assert.deepEqual(pLate2.job.assignedGpus, [0]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports dual-socket NUMA CPU concurrency, full-machine merge (numa=2 / "all"), and HoL anti-starvation', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-cq-numa-'));
    try {
      let curTime = 6000000;
      const q = createComputeQueue({
        dataDir: tmp,
        now: () => curTime,
        getMachineProbe: (m) => (m === 'dell97' ? makeDell97Probe({ at: curTime }) : null),
      });

      // Two numa=1 CPU jobs run concurrently on NUMA 0 and NUMA 1
      const c1 = q.enqueue({ machine: 'dell97', resource: 'cpu', numa: 1, label: 'FEKO Socket 0' });
      assert.equal(c1.granted, true);
      assert.deepEqual(c1.job.assignedNuma, [0]);
      assert.equal(c1.job.assignedCpus, '0-25,52-77');
      assert.equal(c1.job.assignedCpuCount, 52);

      curTime += 100;
      const c2 = q.enqueue({ machine: 'dell97', resource: 'cpu', numa: 1, label: 'FEKO Socket 1' });
      assert.equal(c2.granted, true);
      assert.deepEqual(c2.job.assignedNuma, [1]);
      assert.equal(c2.job.assignedCpus, '26-51,78-103');
      assert.equal(c2.job.assignedCpuCount, 52);

      // Full-machine CPU job (numa='all') queues
      curTime += 100;
      const cAll = q.enqueue({ machine: 'dell97', resource: 'cpu', numa: 'all', label: 'Full 104T Solve' });
      assert.equal(cAll.granted, false);

      // Complete c1 -> NUMA 0 is free, but cAll needs both, so a late numa=1 must NOT starve cAll
      curTime += 100;
      q.complete(c1.job.id, { ok: true });
      const cLate = q.enqueue({ machine: 'dell97', resource: 'cpu', numa: 1, label: 'Late Socket Job' });
      assert.equal(cLate.granted, false);
      assert.match(cLate.job.waitReason, /防饥饿/);

      // Complete c2 -> cAll atomically gets [0, 1]
      q.complete(c2.job.id, { ok: true });
      const pAll = q.poll(cAll.job.id);
      assert.equal(pAll.granted, true);
      assert.deepEqual(pAll.job.assignedNuma, [0, 1]);
      assert.equal(pAll.job.assignedCpus, '0-25,52-77,26-51,78-103');
      assert.equal(pAll.job.assignedCpuCount, 104);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('compute-probe parses dell97 multi-GPU nvidia-smi output, PCI NUMA mapping, and Linux NUMA cpulists accurately', () => {
    // 1) Parse real dell97 nvidia-smi format with simulated PCI NUMA lookup
    const smiOut = [
      '0, NVIDIA GeForce RTX 4090, 00000000:73:00.0, 0, 1, 24564',
      '1, NVIDIA GeForce RTX 4090, 00000000:A6:00.0, 42, 5120, 24564',
    ].join('\n');
    assert.equal(normalizePciBusId('00000000:A6:00.0'), '0000:a6:00.0');
    const gpus = parseNvidiaSmiOutput(smiOut, {
      readNumaNode: (bus) => (normalizePciBusId(bus) === '0000:73:00.0' ? 0 : 1),
    });
    assert.equal(gpus.length, 2);
    assert.equal(gpus[0].index, 0);
    assert.equal(gpus[0].name, 'NVIDIA GeForce RTX 4090');
    assert.equal(gpus[0].memUsedMiB, 1);
    assert.equal(gpus[0].memTotalMiB, 24564);
    assert.equal(gpus[0].utilPct, 0);
    assert.equal(gpus[0].busy, false);
    assert.equal(gpus[0].numaNode, 0);

    assert.equal(gpus[1].index, 1);
    assert.equal(gpus[1].memUsedMiB, 5120);
    assert.equal(gpus[1].utilPct, 42);
    assert.equal(gpus[1].busy, true);
    assert.equal(gpus[1].numaNode, 1);

    // 2) Simulated Linux sysfs PCI numa_node (in-memory fsImpl to stay Windows-safe with ':' in PCI bus IDs) & NUMA node cpulists
    const fakePciFiles = {
      '/sys/bus/pci/devices/0000:73:00.0/numa_node': '0\n',
      '/sys/bus/pci/devices/0000:a6:00.0/numa_node': '1\n',
    };
    const fakePciFs = {
      readFileSync(p) {
        const key = String(p).replace(/\\/g, '/');
        if (Object.prototype.hasOwnProperty.call(fakePciFiles, key)) return fakePciFiles[key];
        throw new Error('ENOENT');
      },
    };
    assert.equal(readPciNumaNode('00000000:73:00.0', { pciDevicesDir: '/sys/bus/pci/devices', fsImpl: fakePciFs }), 0);
    assert.equal(readPciNumaNode('00000000:A6:00.0', { pciDevicesDir: '/sys/bus/pci/devices', fsImpl: fakePciFs }), 1);
    assert.equal(readPciNumaNode('00000000:ff:00.0', { pciDevicesDir: '/sys/bus/pci/devices', fsImpl: fakePciFs }), null);

    const tmpSys = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-sysfs-'));
    try {
      const numaDir = path.join(tmpSys, 'node');
      fs.mkdirSync(path.join(numaDir, 'node0'), { recursive: true });
      fs.mkdirSync(path.join(numaDir, 'node1'), { recursive: true });
      fs.writeFileSync(path.join(numaDir, 'node0', 'cpulist'), '0-25,52-77\n');
      fs.writeFileSync(path.join(numaDir, 'node1', 'cpulist'), '26-51,78-103\n');

      assert.equal(parseCpuListCount('0-25,52-77'), 52);
      const nodes = readNumaNodes({ cores: 104, cpuBusy: false, platform: 'linux', numaDir });
      assert.equal(nodes.length, 2);
      assert.deepEqual(nodes[0], { id: 0, cpuList: '0-25,52-77', cpuCount: 52, busy: false });
      assert.deepEqual(nodes[1], { id: 1, cpuList: '26-51,78-103', cpuCount: 52, busy: false });

      // Fallback on Windows -> 1 slot
      const winNodes = readNumaNodes({ cores: 16, cpuBusy: false, platform: 'win32', numaDir });
      assert.equal(winNodes.length, 1);
      assert.deepEqual(winNodes[0], { id: 0, cpuList: '0-15', cpuCount: 16, busy: false });
    } finally {
      fs.rmSync(tmpSys, { recursive: true, force: true });
    }

    // 3) Live local probe runs without throwing and keeps backward-compatible fields
    const cpu = probeCpu();
    assert.ok(cpu.cores >= 1);
    assert.equal(cpu.cpuCount, cpu.cores);
    assert.ok(Array.isArray(cpu.numaNodes) && cpu.numaNodes.length >= 1);
    assert.equal(typeof cpu.cpuBusy, 'boolean');
    const all = probeCompute();
    assert.equal(typeof all.hasGpu, 'boolean');
    assert.equal(typeof all.gpuBusy, 'boolean');
  });

  it('mesh_run schema exposes gpus/numa and buildAssignedEnv injects CUDA/NUMA/CPU/OMP vars without overriding user values', () => {
    const runTool = MCP_TOOLS.find((t) => t.name === 'mesh_run');
    assert.ok(runTool && runTool.inputSchema && runTool.inputSchema.properties);
    assert.ok(runTool.inputSchema.properties.gpus);
    assert.ok(runTool.inputSchema.properties.numa);

    // GPU single-card assignment
    const envGpu1 = buildAssignedEnv({
      resource: 'gpu',
      assignedGpus: [1],
      assignedNuma: [1],
      assignedCpus: '26-51,78-103',
      assignedCpuCount: 52,
    }, {});
    assert.equal(envGpu1.CUDA_VISIBLE_DEVICES, '1');
    assert.equal(envGpu1.AME_ASSIGNED_GPUS, '1');
    assert.equal(envGpu1.AME_ASSIGNED_NUMA, '1');
    assert.equal(envGpu1.AME_ASSIGNED_CPUS, '26-51,78-103');
    assert.equal(envGpu1.OMP_NUM_THREADS, undefined);

    // Dual-GPU merged assignment
    const envGpu2 = buildAssignedEnv({
      resource: 'gpu',
      assignedGpus: [0, 1],
      assignedNuma: [0, 1],
      assignedCpus: '0-25,52-77,26-51,78-103',
      assignedCpuCount: 104,
    }, {});
    assert.equal(envGpu2.CUDA_VISIBLE_DEVICES, '0,1');
    assert.equal(envGpu2.AME_ASSIGNED_GPUS, '0,1');
    assert.equal(envGpu2.AME_ASSIGNED_NUMA, '0,1');

    // Single-NUMA CPU job sets OMP_NUM_THREADS=26 (52/2)
    const envCpu1 = buildAssignedEnv({
      resource: 'cpu',
      assignedGpus: [],
      assignedNuma: [0],
      assignedCpus: '0-25,52-77',
      assignedCpuCount: 52,
    }, {});
    assert.equal(envCpu1.AME_ASSIGNED_NUMA, '0');
    assert.equal(envCpu1.AME_ASSIGNED_CPUS, '0-25,52-77');
    assert.equal(envCpu1.OMP_NUM_THREADS, '26');
    assert.equal(envCpu1.CUDA_VISIBLE_DEVICES, undefined);

    // Explicit user environment variables are NOT overwritten
    const envExplicit = buildAssignedEnv({
      resource: 'cpu',
      assignedGpus: [1],
      assignedNuma: [1],
      assignedCpus: '26-51,78-103',
      assignedCpuCount: 52,
    }, { CUDA_VISIBLE_DEVICES: '0', OMP_NUM_THREADS: '8' });
    assert.equal(envExplicit.CUDA_VISIBLE_DEVICES, '0');
    assert.equal(envExplicit.OMP_NUM_THREADS, '8');
    assert.equal(envExplicit.AME_ASSIGNED_GPUS, '1');
  });

  it('AME_QJOB_ID carries the queue job id on both the mesh_run and the remote compute-exec paths', () => {
    const { buildRemoteComputeEnv } = require('../server/mesh/hpc');

    // mesh_run path: always this job's id, even when the parent env carries another job's id (nested job)
    const nested = buildAssignedEnv({ id: 'qjob_child01', resource: 'gpu', assignedGpus: [0] }, { AME_QJOB_ID: 'qjob_parent0' });
    assert.equal(nested.AME_QJOB_ID, 'qjob_child01');
    assert.equal(buildAssignedEnv({ resource: 'none' }, {}).AME_QJOB_ID, undefined);

    // remote path (hpc_submit providerType=local-agent): id plus the same slot vars as before
    const remote = buildRemoteComputeEnv({
      id: 'qjob_abc123',
      resource: 'gpu',
      assignedGpus: [1],
      assignedNuma: [1],
      assignedCpus: '26-51,78-103',
      assignedCpuCount: 52,
    });
    assert.deepEqual(remote, {
      AME_QJOB_ID: 'qjob_abc123',
      CUDA_DEVICE_ORDER: 'PCI_BUS_ID',
      CUDA_VISIBLE_DEVICES: '1',
      AME_ASSIGNED_GPUS: '1',
      AME_ASSIGNED_NUMA: '1',
      AME_ASSIGNED_CPUS: '26-51,78-103',
    });
    const remoteCpu = buildRemoteComputeEnv({ id: 'qjob_cpu001', resource: 'cpu', assignedNuma: [0], assignedCpus: '0-25,52-77', assignedCpuCount: 52 });
    assert.equal(remoteCpu.AME_QJOB_ID, 'qjob_cpu001');
    assert.equal(remoteCpu.OMP_NUM_THREADS, '26');
    assert.equal(remoteCpu.CUDA_VISIBLE_DEVICES, undefined);
    assert.deepEqual(buildRemoteComputeEnv(null), {});
  });

  it('sugon remote CPU jobs do not lock gateway machine local NUMA slot 0', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-cq-sugon-numa-'));
    try {
      let curTime = 7000000;
      const q = createComputeQueue({
        dataDir: tmp,
        now: () => curTime,
        getMachineProbe: (m) => (m === 'vbuntu' ? {
          hasGpu: false,
          gpus: [],
          cores: 16,
          cpuCount: 16,
          cpuBusy: false,
          numaNodes: [{ id: 0, cpuList: '0-15', cpuCount: 16, busy: false }],
          at: curTime,
        } : null),
      });
      q.registerProvider({
        id: 'sugon',
        name: '曙光超算',
        status: 'active',
        meta: { machine: 'vbuntu', available: true },
      });

      const sugonJob = q.enqueue({
        machine: 'vbuntu',
        providerType: 'sugon',
        mode: 'remote',
        resource: 'cpu',
        ntasks: 64,
        command: 'mpirun -np 64 ./solver',
        label: 'Sugon Slurm CPU',
      });
      assert.equal(sugonJob.granted, true);
      assert.equal(sugonJob.job.status, 'running');
      assert.deepEqual(sugonJob.job.assignedNuma, []);

      curTime += 100;
      const localCpu = q.enqueue({
        machine: 'vbuntu',
        providerType: 'local-agent',
        resource: 'cpu',
        numa: 1,
        label: 'Local Gateway CPU',
      });
      assert.equal(localCpu.granted, true);
      assert.deepEqual(localCpu.job.assignedNuma, [0]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('batch_or_error stays silent on mid-batch exit 0, alerts immediately on non-zero failure, and emits one consolidated summary at batch end', async () => {
    const { createMesh } = require('../server/mesh');
    const { createHpcTools } = require('../server/hpc/mcp');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-cq-batch-'));
    try {
      const ws = { readyState: 1, remoteControlAllowed: true, send() {} };
      const machines = new Map([['dell97', { online: true, control: true, ws, sockets: new Set([ws]), sessions: new Map() }]]);
      const mesh = createMesh({ dataDir: tmp, machines, dispatchControl: async () => ({ ok: true }) });
      const proj = mesh.saveProject({ name: 'sub-data' }).project;
      const hpc = createHpcTools({ mesh });

      // 1) All-pass batch of 3 jobs with batchId -> default notifyMode='batch_or_error'
      const j1 = await hpc.call('hpc_submit', { providerType: 'local-agent', machine: 'dell97', resource: 'gpu', command: 'python run.py 1', label: 'case-1', projectId: proj.id, batchId: 'PILOT_MESH' });
      const j2 = await hpc.call('hpc_submit', { providerType: 'local-agent', machine: 'dell97', resource: 'gpu', command: 'python run.py 2', label: 'case-2', projectId: proj.id, batchId: 'PILOT_MESH' });
      const j3 = await hpc.call('hpc_submit', { providerType: 'local-agent', machine: 'dell97', resource: 'gpu', command: 'python run.py 3', label: 'case-3', projectId: proj.id, batchId: 'PILOT_MESH' });
      assert.equal(j1.job.notifyMode, 'batch_or_error');

      // Filter by batchId works in hpc_jobs
      const listed = await hpc.call('hpc_jobs', { batchId: 'PILOT_MESH' });
      assert.equal(listed.total, 3);

      // First two exit 0 -> zero run events emitted
      await mesh.onComputeDone('dell97', { jobId: j1.job.id, exitCode: 0, durationMs: 1000 });
      await mesh.onComputeDone('dell97', { jobId: j2.job.id, exitCode: 0, durationMs: 1200 });
      assert.equal((mesh.getProject(proj.id).events || []).filter((e) => e.source === 'run').length, 0);

      // Last job exits 0 -> exactly ONE consolidated batch summary event
      await mesh.onComputeDone('dell97', { jobId: j3.job.id, exitCode: 0, durationMs: 1500 });
      const passEvs = (mesh.getProject(proj.id).events || []).filter((e) => e.source === 'run');
      assert.equal(passEvs.length, 1);
      assert.equal(passEvs[0].kind, 'exit_ok');
      assert.match(passEvs[0].summary, /\[批次完成\] PILOT_MESH \(3\/3 成功\)/);

      // 2) Batch with a mid-batch self-check failure (exit 2) -> immediate error alert + final summary
      const b1 = await hpc.call('hpc_submit', { providerType: 'local-agent', machine: 'dell97', resource: 'gpu', command: 'python p0.py 1', label: 'P0-01', projectId: proj.id, batchId: 'P0_BENCH' });
      const b2 = await hpc.call('hpc_submit', { providerType: 'local-agent', machine: 'dell97', resource: 'gpu', command: 'python p0.py 2', label: 'P0-02', projectId: proj.id, batchId: 'P0_BENCH' });
      const b3 = await hpc.call('hpc_submit', { providerType: 'local-agent', machine: 'dell97', resource: 'gpu', command: 'python p0.py 3', label: 'P0-03', projectId: proj.id, batchId: 'P0_BENCH' });

      await mesh.onComputeDone('dell97', { jobId: b1.job.id, exitCode: 0, durationMs: 500 });
      assert.equal((mesh.getProject(proj.id).events || []).filter((e) => e.source === 'run').length, 1);

      // b2 fails with exit 2 -> immediate alert while b3 is still running/queued
      await mesh.onComputeDone('dell97', { jobId: b2.job.id, exitCode: 2, durationMs: 600, tail: 'NaN detected in RCS' });
      const afterFail = (mesh.getProject(proj.id).events || []).filter((e) => e.source === 'run');
      assert.equal(afterFail.length, 2);
      assert.equal(afterFail[1].kind, 'exit_err');
      assert.match(afterFail[1].summary, /批次异常 P0_BENCH · 余 1 在途/);

      // b3 succeeds -> final batch summary reports 2/3 success, 1 failure
      await mesh.onComputeDone('dell97', { jobId: b3.job.id, exitCode: 0, durationMs: 700 });
      const afterEnd = (mesh.getProject(proj.id).events || []).filter((e) => e.source === 'run');
      assert.equal(afterEnd.length, 3);
      assert.equal(afterEnd[2].kind, 'exit_err');
      assert.match(afterEnd[2].summary, /\[批次完成\] P0_BENCH \(2\/3 成功, 1 失败\)/);

      // 3) Single job without batchId keeps default 'each' behavior
      const single = await hpc.call('hpc_submit', { providerType: 'local-agent', machine: 'dell97', resource: 'gpu', command: 'python one.py', label: 'solo-job', projectId: proj.id });
      assert.equal(single.job.notifyMode, 'each');
      await mesh.onComputeDone('dell97', { jobId: single.job.id, exitCode: 0, durationMs: 300 });
      assert.equal((mesh.getProject(proj.id).events || []).filter((e) => e.source === 'run').length, 4);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('detects physical cores (ignoring Hyper-Threading), reserves host cores, injects AME_CPUS/AME_MEM_GIB, and sets worker meshEnv + dynamic contract envelope', async () => {
    const { readLinuxPhysicalCountForCpuList, detectPhysicalCores } = require('../agent/compute-probe');
    const { buildRemoteComputeEnv } = require('../server/mesh/hpc');
    const { createMesh } = require('../server/mesh');

    // 1) Linux sysfs thread_siblings_list dedupes SMT pairs (e.g. 8 logical threads -> 4 physical cores)
    const fakeLinuxCpuFs = {
      readFileSync(p) {
        const norm = String(p).replace(/\\/g, '/');
        const m = /\/cpu(\d+)\/topology\/thread_siblings_list$/.exec(norm);
        if (!m) throw new Error('ENOENT');
        const c = Number(m[1]);
        const base = c % 4;
        return `${base},${base + 4}\n`;
      },
    };
    assert.equal(readLinuxPhysicalCountForCpuList('0-7', { cpuDir: '/sys/devices/system/cpu', fsImpl: fakeLinuxCpuFs }), 4);
    assert.equal(detectPhysicalCores({ cores: 8, platform: 'linux', cpuDir: '/sys/devices/system/cpu', fsImpl: fakeLinuxCpuFs }), 4);

    // 2) Windows Win32_Processor NumberOfCores sum (e.g. 48 physical / 96 logical with HT enabled)
    const winPhys = detectPhysicalCores({
      cores: 96,
      platform: 'win32',
      execFileSync: () => '48\r\n',
    });
    assert.equal(winPhys, 48);

    // 3) Queue schedules strictly on physical cores: 48C/96T reserves 4 cores -> default AME_CPUS=44, OMP_NUM_THREADS=44 (not capped at 32, never 96)
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-cq-phys-'));
    try {
      let curTime = 8000000;
      const win48Probe = {
        at: curTime,
        hasGpu: true,
        gpuBusy: false,
        gpus: [{ index: 0, name: 'RTX 4090', memUsedMiB: 100, memTotalMiB: 24564, utilPct: 0, busy: false, numaNode: 0 }],
        cores: 96,
        cpuCount: 96,
        physicalCores: 48,
        cpuBusy: false,
        memTotalMiB: 131072,
        memAvailMiB: 120000,
        numaNodes: [{ id: 0, cpuList: '0-95', cpuCount: 96, physicalCpuCount: 48, busy: false }],
      };
      const q = createComputeQueue({
        dataDir: tmp,
        now: () => curTime,
        getMachineProbe: (m) => (m === 'dell211' ? win48Probe : (m === 'dell97' ? makeDell97Probe({ at: curTime }) : null)),
      });

      assert.equal(q.defaultCpusFor('dell211'), 44);
      assert.equal(q.defaultCpusFor('dell97'), 24); // 26 physical per socket - 2 reserved per socket = 24

      // Default auto physical allocation on 48C/96T -> 44 physical cores
      const autoJob = q.enqueue({ machine: 'dell211', resource: 'cpu', memGiB: 64, label: 'FEKO auto' });
      assert.equal(autoJob.granted, true);
      assert.equal(autoJob.job.assignedPhysicalCpus, 44);
      const remoteEnv = buildRemoteComputeEnv(autoJob.job);
      assert.equal(remoteEnv.AME_CPUS, '44');
      assert.equal(remoteEnv.OMP_NUM_THREADS, '44');
      assert.equal(remoteEnv.AME_MEM_GIB, '64');
      const localEnv = buildAssignedEnv(autoJob.job, { AME_CPUS: '16' }); // overrides worker window default AME_CPUS
      assert.equal(localEnv.AME_CPUS, '44');
      assert.equal(localEnv.OMP_NUM_THREADS, '44');
      assert.equal(localEnv.AME_MEM_GIB, '64');
      q.complete(autoJob.job.id, { ok: true });

      // Explicit cpus=16 respected; explicit cpus=96 (HT count) clamped down to 48 physical cores
      const c16 = q.enqueue({ machine: 'dell211', resource: 'cpu', cpus: 16, label: 'FEKO 16' });
      assert.equal(c16.job.assignedPhysicalCpus, 16);
      q.complete(c16.job.id, { ok: true });

      const cOver = q.enqueue({ machine: 'dell211', resource: 'cpu', cpus: 96, label: 'FEKO over' });
      assert.equal(cOver.job.assignedPhysicalCpus, 48);
      q.complete(cOver.job.id, { ok: true });

      // Dual-socket dell97: numa=1 -> 24, numa='all' -> 48
      const d1 = q.enqueue({ machine: 'dell97', resource: 'cpu', numa: 1, label: 'Socket 0' });
      assert.equal(d1.job.assignedPhysicalCpus, 24);
      q.complete(d1.job.id, { ok: true });
      const dAll = q.enqueue({ machine: 'dell97', resource: 'cpu', numa: 'all', label: 'Dual socket' });
      assert.equal(dAll.job.assignedPhysicalCpus, 48);
      q.complete(dAll.job.id, { ok: true });

      // 4) mesh_spawn injects default AME_CPUS into worker meshEnv and includes dynamic hyperparameter envelope in prompt
      const launches = [];
      const machines = new Map([['dell211', {
        name: 'dell211',
        online: true,
        control: true,
        computeProbe: { ...win48Probe, at: Date.now() },
        sessions: new Map(),
      }]]);
      const mesh = createMesh({
        dataDir: tmp,
        machines,
        dispatchControl: async (mach, payload) => { launches.push({ mach, payload }); return { ok: true }; },
      });
      try {
        const sp = await mesh.spawnWorker({
          projectName: 'FEKO 动态配额测试',
          machine: 'dell211',
          cwd: 'D:\\feko_work',
          tool: 'claude',
          alias: 'worker-feko',
          goal: '完成 FEKO 扫频',
          prompt: '使用 runfeko model -np $env:AME_CPUS 求解',
        });
        assert.equal(sp.ok, true, sp.msg);
        assert.equal(launches.length, 1);
        assert.equal(launches[0].payload.meshEnv.AME_CPUS, '44');
        assert.match(launches[0].payload.prompt, /AME_CPUS/);
        assert.match(launches[0].payload.prompt, /动态超参包络/);
        assert.doesNotMatch(launches[0].payload.prompt, /严禁擅自 git commit\/push/);
      } finally {
        if (mesh.watchdog) mesh.watchdog.stop();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('preserves long commands (>1000 chars) without silent truncation and rejects oversized command/paths explicitly', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-cq-limits-'));
    try {
      const q = createComputeQueue({ dataDir: tmp, now: () => 8000000 });
      // >1000 chars (e.g. 2500 chars multi-step runfeko command) must be kept verbatim
      const longCmd = 'echo START; ' + 'x=1; '.repeat(480) + 'runfeko model.pre --execute-prefeko -np 64';
      assert.ok(longCmd.length > 2000);
      const okRes = q.enqueue({
        machine: 'dell211',
        resource: 'cpu',
        command: longCmd,
        cwd: '/work/' + 'a'.repeat(400),
      });
      assert.equal(okRes.ok, true, okRes.msg);
      assert.equal(okRes.job.command, longCmd);
      assert.equal(okRes.job.cwd.length, 406);

      // >32768 chars must be rejected explicitly (never silently truncated)
      const tooLongCmd = 'a'.repeat(32769);
      const rejCmd = q.enqueue({ machine: 'dell211', resource: 'cpu', command: tooLongCmd });
      assert.equal(rejCmd.ok, false);
      assert.match(rejCmd.msg, /command 长度超过上限.*32768/);

      // >100 uploadPaths must be rejected explicitly (never silently drop trailing files)
      const tooManyUploads = Array.from({ length: 101 }, (_, i) => `/tmp/file_${i}.nas`);
      const rejUp = q.enqueue({
        machine: 'ubuntu_hpc',
        providerType: 'sugon',
        resource: 'cpu',
        command: 'echo hi',
        uploadPaths: tooManyUploads,
      });
      assert.equal(rejUp.ok, false);
      assert.match(rejUp.msg, /uploadPaths 数量超过上限.*100/);

      // Oversized path (>1000 chars) must be rejected explicitly
      const rejPath = q.enqueue({
        machine: 'ubuntu_hpc',
        providerType: 'sugon',
        resource: 'cpu',
        command: 'echo hi',
        downloadPath: '/' + 'p'.repeat(1001),
      });
      assert.equal(rejPath.ok, false);
      assert.match(rejPath.msg, /downloadPath 长度超过上限.*1000/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('excludes Windows/Linux desktop graphics processes (G / C+G) from GPU busy blocking, enforces 8 GiB free-VRAM floor on Windows, and detects non-ignored pure compute (C) workloads even at 0% SM', () => {
    const queryGpu = (line) => line + '\n';
    const mockExec = (gpuOut, pmonOut, appsOut = '') => (bin, args) => {
      assert.equal(bin, 'nvidia-smi');
      if (args[0] === 'pmon') {
        if (pmonOut instanceof Error) throw pmonOut;
        return pmonOut;
      }
      if (String(args[0] || '').startsWith('--query-compute-apps')) {
        return appsOut;
      }
      return gpuOut;
    };

    // 1) Windows WDDM huatanshaonian: 6548/16303 MiB (free 9755 MiB >= 8 GiB) + desktop C+G apps + idle ignored gsv_tts_local -> NOT busy
    const winDesktopPmon = [
      '# gpu         pid   type     sm    mem    enc    dec    jpg    ofa     fb   ccpm    command',
      '# Idx           #    C/G      %      %      %      %      %      %     MB     MB    name',
      '    0       3016   C+G      -      -      -      -      -      -      0      0    dwm.exe',
      '    0      12744   C+G      -      -      -      -      -      -      0      0    chrome.exe',
      '    0      20368   C+G      -      -      -      -      -      -      0      0    NVIDIA Overlay.',
      '    0      79408   C+G      8      1      -      -      -      -      0      0    webwallpaper64.',
      '    0       9092     C      -      -      -      -      -      -      0      0    pythonw.exe',
    ].join('\n');
    const winTtsApps = '9092, G:\\anaconda\\envs\\gsv_tts_local\\pythonw.exe\n';
    const parsedWin = parseNvidiaSmiPmonOutput(winDesktopPmon);
    assert.ok(parsedWin);
    assert.equal(parsedWin.get(0).computeProcs.length, 1);
    assert.equal(parsedWin.get(0).graphicsProcs.length, 4);
    assert.equal(parsedWin.get(0).graphicsProcs[2].command, 'NVIDIA Overlay.');

    const win5080 = probeGpu({
      platform: 'win32',
      ignoreProcesses: ['gsv_tts_local'],
      readNumaNode: () => null,
      execFileSync: mockExec(
        queryGpu('0, NVIDIA GeForce RTX 5080, 00000000:01:00.0, GPU-11111111-1111-1111-1111-111111111111, 14, 6548, 16303'),
        winDesktopPmon,
        winTtsApps
      ),
    });
    assert.equal(win5080.hasGpu, true);
    assert.equal(win5080.gpuBusy, false);
    assert.equal(win5080.gpus[0].busy, false);
    assert.equal(win5080.gpus[0].memUsedMiB, 6548); // real VRAM still reported for dashboard display
    assert.equal(win5080.gpus[0].computeProcs, 1);
    assert.equal(win5080.gpus[0].graphicsProcs, 4);

    // Queue immediately grants a GPU job on this desktop machine instead of stalling on external busy
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-cq-desktop-'));
    try {
      const curTime = 9000000;
      const q = createComputeQueue({
        dataDir: tmp,
        now: () => curTime,
        getMachineProbe: (m) => (m === 'huatanshaonian' ? { ...win5080, cpuBusy: false, numaNodes: [{ id: 0, cpuList: '0-19', cpuCount: 20, busy: false }], at: curTime } : null),
      });
      const j = q.enqueue({ machine: 'huatanshaonian', resource: 'gpu', gpus: 1, label: 'CEM 5080 test' });
      assert.equal(j.ok, true);
      assert.equal(j.granted, true);
      assert.equal(j.job.status, 'running');
      assert.deepEqual(j.job.assignedGpus, [0]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    // 2) Windows free-VRAM < 8 GiB (8500/16303 -> 7803 MiB free < 8192 MiB): busy even with ONLY desktop apps + ignored TTS
    const winLowFree = probeGpu({
      platform: 'win32',
      ignoreProcesses: ['gsv_tts_local'],
      readNumaNode: () => null,
      execFileSync: mockExec(
        queryGpu('0, NVIDIA GeForce RTX 5080, 00000000:01:00.0, GPU-11111111-1111-1111-1111-111111111111, 10, 8500, 16303'),
        winDesktopPmon,
        winTtsApps
      ),
    });
    assert.equal(winLowFree.gpuBusy, true);
    assert.equal(winLowFree.gpus[0].busy, true);

    // 3) Windows non-ignored pure C proc in CPU phase (0% SM, plenty of free VRAM 9000 MiB >= 8 GiB) -> busy immediately!
    const winStandaloneCpuPhasePmon = [
      '# gpu         pid   type     sm    mem    enc    dec    jpg    ofa     fb   ccpm    command',
      '# Idx           #    C/G      %      %      %      %      %      %     MB     MB    name',
      '    0       3016   C+G      -      -      -      -      -      -      0      0    dwm.exe',
      '    0       9092     C      -      -      -      -      -      -      0      0    pythonw.exe',
      '    0      45678     C      -      -      -      -      -      -      0      0    python.exe',
    ].join('\n');
    const winStandaloneApps = [
      '9092, G:\\anaconda\\envs\\gsv_tts_local\\pythonw.exe',
      '45678, G:\\anaconda\\envs\\cem_occ\\python.exe',
    ].join('\n');
    const winStandaloneCpuPhase = probeGpu({
      platform: 'win32',
      ignoreProcesses: ['gsv_tts_local'],
      readNumaNode: () => null,
      execFileSync: mockExec(
        queryGpu('0, NVIDIA GeForce RTX 5080, 00000000:01:00.0, GPU-11111111-1111-1111-1111-111111111111, 5, 7300, 16303'),
        winStandaloneCpuPhasePmon,
        winStandaloneApps
      ),
    });
    assert.equal(winStandaloneCpuPhase.gpuBusy, true);
    assert.equal(winStandaloneCpuPhase.gpus[0].busy, true);

    // 4) Windows ignored TTS saturating SM (>= 25%) still blocks
    const winTtsActivePmon = [
      '# gpu         pid   type     sm    mem    enc    dec    jpg    ofa     fb   ccpm    command',
      '# Idx           #    C/G      %      %      %      %      %      %     MB     MB    name',
      '    0       9092     C     40      5      -      -      -      -      0      0    pythonw.exe',
    ].join('\n');
    const winTtsActive = probeGpu({
      platform: 'win32',
      ignoreProcesses: ['gsv_tts_local'],
      readNumaNode: () => null,
      execFileSync: mockExec(
        queryGpu('0, NVIDIA GeForce RTX 5080, 00000000:01:00.0, GPU-11111111-1111-1111-1111-111111111111, 40, 6500, 16303'),
        winTtsActivePmon,
        winTtsApps
      ),
    });
    assert.equal(winTtsActive.gpuBusy, true);

    // 5) Windows desktop-only (no C procs, free VRAM >= 8 GiB): even high desktop GPU util (35%) does NOT block
    const winDesktopOnlyPmon = [
      '# gpu         pid   type     sm    mem    enc    dec    jpg    ofa     fb   ccpm    command',
      '# Idx           #    C/G      %      %      %      %      %      %     MB     MB    name',
      '    0       3016   C+G      5      2      -      -      -      -      0      0    dwm.exe',
      '    0      79408   C+G     30      5      -      -      -      -      0      0    webwallpaper64.',
    ].join('\n');
    const winDesktopHigh = probeGpu({
      platform: 'win32',
      readNumaNode: () => null,
      execFileSync: mockExec(
        queryGpu('0, NVIDIA GeForce RTX 5080, 00000000:01:00.0, GPU-11111111-1111-1111-1111-111111111111, 35, 5000, 16303'),
        winDesktopOnlyPmon
      ),
    });
    assert.equal(winDesktopHigh.gpuBusy, false);
    assert.equal(winDesktopHigh.gpus[0].busy, false);

    // Small <= 8 GiB card with desktop-only apps is not locked out by the default 8 GiB free floor
    const winSmall8G = probeGpu({
      platform: 'win32',
      readNumaNode: () => null,
      execFileSync: mockExec(
        queryGpu('0, NVIDIA GeForce RTX 4060, 00000000:01:00.0, GPU-66666666-6666-6666-6666-666666666666, 10, 1800, 8188'),
        winDesktopOnlyPmon
      ),
    });
    assert.equal(winSmall8G.gpuBusy, false);

    // 6) Windows dell211 real external compute job & remote3080 resident llama-server -> busy
    const dell211BusyPmon = [
      '# gpu         pid   type     sm    mem    enc    dec    jpg    ofa     fb   ccpm    command',
      '# Idx           #    C/G      %      %      %      %      %      %     MB     MB    name',
      '    0       2192   C+G      -      -      -      -      -      -      0      0    dwm.exe',
      '    0      23448     C     99      0      -      -      -      -      0      0    python.exe',
    ].join('\n');
    const dell211Busy = probeGpu({
      platform: 'win32',
      readNumaNode: () => null,
      execFileSync: mockExec(
        queryGpu('0, NVIDIA GeForce RTX 4090, 00000000:01:00.0, GPU-22222222-2222-2222-2222-222222222222, 100, 23988, 24564'),
        dell211BusyPmon
      ),
    });
    assert.equal(dell211Busy.gpuBusy, true);

    const winHeavyComputePmon = [
      '# gpu         pid   type     sm    mem    enc    dec    jpg    ofa     fb   ccpm    command',
      '# Idx           #    C/G      %      %      %      %      %      %     MB     MB    name',
      '    0       1592   C+G      -      -      -      -      -      -      0      0    dwm.exe',
      '    0       9088     C      -      -      -      -      -      -      0      0    llama-server.ex',
    ].join('\n');
    const winHeavy = probeGpu({
      platform: 'win32',
      readNumaNode: () => null,
      execFileSync: mockExec(
        queryGpu('0, NVIDIA GeForce RTX 3080, 00000000:01:00.0, GPU-33333333-3333-3333-3333-333333333333, 0, 7197, 10240'),
        winHeavyComputePmon
      ),
    });
    assert.equal(winHeavy.gpuBusy, true);

    // 7) Linux multi-GPU (older pmon header without jpg/ofa/ccpm):
    //    GPU 0 has only desktop G/C+G procs using 4.5 GB -> NOT busy;
    //    GPU 1 has pure C proc using 5.1 GB (20.8%) at 0% SM -> busy via accurate per-process fb.
    const linuxPmon = [
      '# gpu        pid  type    sm   mem   enc   dec    fb   command',
      '# Idx          #   C/G     %     %     %     %    MB   name',
      '    0       1001     G     4     2     -     -  2500   Xorg',
      '    0       1002   C+G     6     3     -     -  2000   chrome',
      '    1       2001     C     -     -     -     -  5120   python3',
    ].join('\n');
    const linuxDual = probeGpu({
      platform: 'linux',
      readNumaNode: () => 0,
      execFileSync: mockExec(
        [
          '0, NVIDIA GeForce RTX 4090, 00000000:73:00.0, GPU-44444444-4444-4444-4444-444444444444, 10, 4500, 24564',
          '1, NVIDIA GeForce RTX 4090, 00000000:A6:00.0, GPU-55555555-5555-5555-5555-555555555555, 0, 5120, 24564',
        ].join('\n'),
        linuxPmon
      ),
    });
    assert.equal(linuxDual.gpus[0].busy, false);
    assert.equal(linuxDual.gpus[1].busy, true);
    assert.equal(linuxDual.gpuBusy, false);

    // 8) Fallback when pmon fails or returns unparseable output -> preserves card-level threshold behavior
    const pmonFailed = probeGpu({
      platform: 'win32',
      readNumaNode: () => null,
      execFileSync: mockExec(
        queryGpu('0, NVIDIA GeForce RTX 5080, 00000000:01:00.0, GPU-11111111-1111-1111-1111-111111111111, 14, 6548, 16303'),
        new Error('pmon unsupported')
      ),
    });
    assert.equal(pmonFailed.gpuBusy, true);
    assert.equal(evaluateGpuBusy({ memUsedMiB: 6548, memTotalMiB: 16303, utilPct: 14 }, null), true);
  });
});

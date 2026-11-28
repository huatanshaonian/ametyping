'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openVault } = require('../server/vault/database');
const { createMemory } = require('../server/vault/memory');
const { createTodos } = require('../server/todos');
const { createResearch } = require('../server/research/service');
const { ASSISTANT_SCHEMA } = require('../server/research/clippy-omni');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ame-clippy-omni-test-'));
}

function readUtf8Body(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function startTestServer(research) {
  const json = (res, status, payload) => {
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(body);
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const handled = await research.handle(req, res, url, { ok: true }, json, readUtf8Body);
    if (!handled) json(res, 404, { ok: false, msg: 'not found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const postJson = async (pathname, payload) => {
    const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return { status: res.status, data: await res.json() };
  };
  return {
    postJson,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test('1. zero-project environment: POST /api/research/assistant succeeds for scope=omni and default scope=project with empty project', async () => {
  const dir = makeTempDir();
  const vault = openVault(dir);
  const calls = [];
  const audits = [];
  const research = createResearch({
    vault,
    control: true,
    listProjects: () => [],
    getProject: () => null,
    audit: (...args) => audits.push(args),
    assistantCall: async ({ prompt, schema }) => {
      calls.push({ prompt, schema });
      return {
        mood: 'explain',
        headline: '零项目全域检索正常',
        answer: '当前尚未登记具体项目，但可以查询全域记忆、文献与日报。',
        key_results: [],
        locations: [],
        evidence_refs: [],
        paper_refs: [],
        item_refs: [],
        actions: [],
        follow_ups: [],
      };
    },
  });
  const srv = await startTestServer(research);
  try {
    // Case A: explicit scope: 'omni'
    const r1 = await srv.postJson('/api/research/assistant', {
      scope: 'omni',
      question: '最近有哪些进展？',
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.data.ok, true);
    assert.equal(r1.data.item.scope, 'omni');
    assert.equal(r1.data.item.headline, '零项目全域检索正常');
    assert.deepEqual(r1.data.item.papers, []);
    assert.deepEqual(r1.data.item.refs, []);
    assert.deepEqual(r1.data.item.actions, []);

    // Case B: default scope: 'project' with empty project -> auto fallback to 'omni', must NOT throw '请选择已登记的项目'
    const r2 = await srv.postJson('/api/research/assistant', {
      scope: 'project',
      project: '',
      question: '帮我看看全局记忆里有什么？',
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.data.ok, true);
    assert.equal(r2.data.item.scope, 'omni');

    // Case C: explicit non-existent project id with scope='project' still validates checkProject
    const r3 = await srv.postJson('/api/research/assistant', {
      scope: 'project',
      project: 'missing-proj',
      question: '这个项目做了什么？',
    });
    assert.equal(r3.status, 200);
    assert.equal(r3.data.ok, false);
    assert.match(r3.data.msg, /请选择已登记的项目/);

    assert.equal(calls.length, 2);
    assert.equal(audits.length, 2);
    assert.equal(audits[0][0], 'research-assistant');
    assert.equal(audits[0][1], 'omni');
  } finally {
    await srv.close();
    research.close();
    vault.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2. scope=lit searches Zotero mirror (items, annotations with page) and kbStruct verified evidence, mapping item.papers accurately', async () => {
  const dir = makeTempDir();
  const vault = openVault(dir);
  let capturedPrompt = '';

  const mirrorItems = [
    {
      key: 'PLASMA01',
      title: 'Hypersonic Plasma Sheath RCS Attenuation at X-Band',
      citekey: 'zhang2025plasma',
      year: 2025,
      venue: 'IEEE TAP',
      abstract: ' investigates electron density profiles and X-band radar cross section.',
      tags: ['等离子体鞘套', 'RCS'],
      added: 1764000000000,
      modified: 1764000100000,
    },
    {
      key: 'STEALTH2',
      title: 'Adjoint Aerodynamic-Stealth Shape Optimization for Flying Wing',
      citekey: 'li2024adjoint',
      year: 2024,
      venue: 'AIAA Journal',
      abstract: 'Discrete PO coupled with RANS solver for flying wing optimization.',
      tags: ['气动隐身', '伴随优化'],
      added: 1763000000000,
      modified: 1763000100000,
    },
    {
      key: 'RECENT03',
      title: 'Fast Multipole Method for Coated Targets',
      citekey: 'wang2026mlfmm',
      year: 2026,
      venue: 'JCP',
      abstract: 'Preconditioned MLFMM for impedance boundary conditions.',
      tags: ['MLFMM'],
      added: 1765000000000,
      modified: 1765000100000,
    },
  ];
  const itemMap = new Map(mirrorItems.map((x) => [x.key, x]));

  const mockLit = {
    mirror: {
      items: () => mirrorItems,
      item: (k) => itemMap.get(k) || null,
      annotationsOf: (k) => {
        if (k === 'STEALTH2') {
          return [{ key: 'ANN1', text: '伴随梯度在阴影边界处存在阶跃偏差', comment: '需光滑过渡处理', page: '14' }];
        }
        if (k === 'PLASMA01') {
          return [{ key: 'ANN2', text: '碰撞频率峰值位于驻点后 12 cm', comment: '关键实验参数', page: '6' }];
        }
        return [];
      },
      childrenOf: (k) => ({
        att: [],
        notes: k === 'STEALTH2' ? [{ key: 'N1', text: '深读笔记：飞翼伴随优化第14页推导了平滑核' }] : [],
      }),
    },
    kbStruct: {
      listEvidence: (schemaId) => {
        if (schemaId === 'plasma_rcs_v1') {
          return [
            {
              zoteroKey: 'PLASMA01',
              schemaId: 'plasma_rcs_v1',
              verifiedRatio: 0.92,
              fields: {
                freq_band: { value: '8-12 GHz (X-Band), RCS 衰减峰值 18.4 dB', page: 9, verified: true },
              },
            },
          ];
        }
        return [];
      },
      listContradictions: () => [
        { schemaId: 'plasma_rcs_v1', topic: '碰撞频率模型差异', verdict: '工况边界不同', summary: '高马赫数下非平衡电离导致差异', status: 'open' },
      ],
      listBenchmarks: () => [],
    },
  };

  const research = createResearch({
    vault,
    control: true,
    listProjects: () => [],
    getLit: () => mockLit,
    assistantCall: async ({ prompt }) => {
      capturedPrompt = prompt;
      return {
        mood: 'explain',
        headline: '找到等离子体鞘套与飞翼伴随优化相关文献',
        answer: 'zhang2025plasma 在第 9 页核验了 X 波段 18.4 dB 衰减，li2024adjoint 在第 14 页批注了伴随梯度阴影边界问题。',
        key_results: ['X波段衰减 18.4 dB (p.9)'],
        locations: [],
        evidence_refs: [],
        paper_refs: [
          { ref: 'P1', page: 0, note: 'X波段等离子体鞘套RCS衰减核验数据' },
          { ref: 'P2', page: 14, note: '伴随梯度阴影边界批注' },
        ],
        item_refs: [],
        actions: [],
        follow_ups: [],
      };
    },
  });
  const srv = await startTestServer(research);
  try {
    const r = await srv.postJson('/api/research/assistant', {
      scope: 'lit',
      question: '等离子体鞘套 RCS 衰减与伴随梯度阴影边界的文献和页码在哪？',
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, true);
    const { item } = r.data;
    assert.equal(item.scope, 'lit');

    // Prompt must include papers, verified page 9, annotation page 14, and recent padding item RECENT03 (since <4 hits)
    assert.match(capturedPrompt, /PLASMA01/);
    assert.match(capturedPrompt, /zhang2025plasma/);
    assert.match(capturedPrompt, /STEALTH2/);
    assert.match(capturedPrompt, /14/);
    assert.match(capturedPrompt, /RECENT03/);

    assert.equal(item.papers.length, 2);
    const pPlasma = item.papers.find((p) => p.zoteroKey === 'PLASMA01');
    const pStealth = item.papers.find((p) => p.zoteroKey === 'STEALTH2');
    assert.ok(pPlasma, 'PLASMA01 should be in item.papers');
    assert.equal(pPlasma.citekey, 'zhang2025plasma');
    // Model passed page: 0 for P1, so pool's kbStruct verified page (9) must be preserved!
    assert.equal(pPlasma.page, 9);
    assert.equal(pPlasma.note, 'X波段等离子体鞘套RCS衰减核验数据');
    assert.equal(pPlasma.verifiedRatio, 0.92);

    assert.ok(pStealth, 'STEALTH2 should be in item.papers');
    assert.equal(pStealth.citekey, 'li2024adjoint');
    assert.equal(pStealth.page, 14);
    assert.equal(pStealth.note, '伴随梯度阴影边界批注');
  } finally {
    await srv.close();
    research.close();
    vault.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. scope=reports searches daily reports, weekly reports (week-YYYY-MM-DD), and mail.store with jumpable refs', async () => {
  const dir = makeTempDir();
  const vault = openVault(dir);
  let capturedPrompt = '';

  const daily28 = {
    date: '2026-11-28',
    headline: '完成 CuPy MoM 矩阵装配核优化与 fleet 探针巡检',
    projects: [{ name: 'CEM_MoM', category: 'research', summary: '单卡耗时从 14.2s 降至 4.8s', done: ['向量化 RWG 奇异积分'] }],
    open: [{ text: '补充双站 RCS 对比曲线', status: 'open' }],
  };
  const week23 = {
    start: '2026-11-23',
    end: '2026-11-29',
    headline: '周报：推进气动隐身耦合求解器与曙光超算队列接入',
    highlights: ['接入 sugon Provider 并跑通首个多节点算例'],
    projects: [{ name: 'AmeTyping', category: 'personal', summary: '完成 Mini-Slurm 面板', progress: ['支持 SSH 与 REST 双模式'] }],
  };
  const mockSummary = {
    reports: {
      get: (id) => {
        if (id === '2026-11-28') return daily28;
        if (id === 'week-2026-11-23') return week23;
        return null;
      },
      list: () => [{ date: '2026-11-28', headline: daily28.headline }],
      listWeeks: () => [{ start: '2026-11-23', end: '2026-11-29', headline: week23.headline }],
      getWeek: (start) => (start === '2026-11-23' ? week23 : null),
    },
  };

  const mockMail = {
    store: {
      list: () => [
        {
          key: 'uni:101:889',
          subject: 'IEEE TAP Manuscript AP26-0412 Minor Revision Decision',
          from: { name: 'IEEE TAP Office', address: 'tap-editor@ieee.org' },
          date: Date.parse('2026-11-27T09:15:00Z'),
          snippet: 'Your manuscript AP26-0412 has received minor revision comments from reviewers.',
        },
      ],
    },
  };

  const mockEmbed = {
    search: {
      queryMemories: async () => ({ ok: true, items: [] }),
      querySessions: async () => ({
        ok: true,
        sessions: [
          {
            machine: 'dell97',
            session: 'claude:sess-mom-01',
            last: Date.parse('2026-11-28T06:00:00Z'),
            hits: [{ t: Date.parse('2026-11-28T06:00:00Z'), score: 0.88, text: '已在 dell97 验证 RWG 奇异积分加速比 2.95x' }],
          },
        ],
      }),
    },
  };

  const research = createResearch({
    vault,
    control: true,
    listProjects: () => [],
    getSummary: () => mockSummary,
    getMail: () => mockMail,
    getEmbed: () => mockEmbed,
    assistantCall: async ({ prompt }) => {
      capturedPrompt = prompt;
      const poolMatch = prompt.match(/输入 5：[^\n]*\n(\[[^\n]+\])/);
      assert.ok(poolMatch, 'prompt should include refPool JSON');
      const pool = JSON.parse(poolMatch[1]);
      const findRef = (id) => pool.find((x) => x.id === id)?.ref || '';
      return {
        mood: 'congratulate',
        headline: '本周完成了 MoM 提速、曙光超算接入，并收到 TAP 小修通知',
        answer: '11月28日日报记录了 CuPy MoM 提速至 4.8s，本周周报汇总了曙光队列接入，邮箱收到 IEEE TAP AP26-0412 小修邮件。',
        key_results: ['CuPy MoM 耗时 4.8s', 'IEEE TAP AP26-0412 小修'],
        locations: [],
        evidence_refs: [],
        paper_refs: [],
        item_refs: [
          { ref: findRef('2026-11-28'), note: '11月28日 MoM 优化日报' },
          { ref: findRef('week-2026-11-23'), note: '11月23日当周工作周报' },
          { ref: findRef('uni:101:889'), note: 'IEEE TAP 审稿结果通知邮件' },
          { ref: findRef('dell97|claude:sess-mom-01'), note: 'dell97 原始提速验证会话' },
        ],
        actions: [],
        follow_ups: [],
      };
    },
  });
  const srv = await startTestServer(research);
  try {
    const r = await srv.postJson('/api/research/assistant', {
      scope: 'reports',
      question: '最近日报、周报和审稿邮件有哪些重要进展？',
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, true);
    const { item } = r.data;
    assert.equal(item.scope, 'reports');
    assert.match(capturedPrompt, /week-2026-11-23/);
    assert.match(capturedPrompt, /uni:101:889/);

    assert.equal(item.refs.length, 4);
    const dayRef = item.refs.find((x) => x.kind === 'report' && x.id === '2026-11-28');
    const weekRef = item.refs.find((x) => x.kind === 'report' && x.id === 'week-2026-11-23');
    const mailRef = item.refs.find((x) => x.kind === 'mail' && x.id === 'uni:101:889');
    const sessRef = item.refs.find((x) => x.kind === 'session' && x.id === 'dell97|claude:sess-mom-01');

    assert.ok(dayRef);
    assert.equal(dayRef.date, '2026-11-28');
    assert.equal(dayRef.note, '11月28日 MoM 优化日报');

    assert.ok(weekRef);
    assert.equal(weekRef.id, 'week-2026-11-23');
    assert.equal(weekRef.date, 'week-2026-11-23');

    assert.ok(mailRef);
    assert.equal(mailRef.date, '2026-11-27');
    assert.match(mailRef.title, /AP26-0412/);

    assert.ok(sessRef);
    assert.equal(sessRef.machine, 'dell97');
    assert.equal(sessRef.session, 'claude:sess-mom-01');
    assert.equal(sessRef.date, '2026-11-28');
  } finally {
    await srv.close();
    research.close();
    vault.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4. actions preview generation, sanitization (kiro->claude, max 3, idle GPU snapshot), and strict zero-write-side-effect guarantee', async () => {
  const dir = makeTempDir();
  const vault = openVault(dir);
  const memory = createMemory(vault);
  const todos = createTodos({ dataDir: dir });

  // Seed 1 todo and 1 memory beforehand to verify zero row/item mutations after assistant call
  todos.add({ text: '已有待办：核对 FEKO 球体基准算例', project: 'CEM_PO', due: '2026-12-01', star: true });
  memory.save({ scope: 'global', owner: '', name: '既有规则', body: '算例结果存为 npz' });

  const todosBefore = todos.list().length;
  const memRowsBefore = vault.db.prepare('SELECT count(*) AS n FROM memory').get().n;
  assert.equal(todosBefore, 1);
  assert.equal(memRowsBefore, 1);

  const machines = new Map([
    [
      'dell97',
      {
        online: true,
        control: true,
        computeProbe: {
          gpus: [{ index: 0, name: 'NVIDIA RTX 4090', memUsedMiB: 22100, memTotalMiB: 24564, busy: true }],
          computeDirs: ['/home/huatan/mom_dev'],
        },
      },
    ],
    [
      'remote3090',
      {
        online: true,
        control: true,
        computeProbe: {
          gpus: [{ index: 0, name: 'NVIDIA RTX 3090', memUsedMiB: 420, memTotalMiB: 24576, busy: false }],
          computeDirs: ['D:/cem_runs'],
        },
      },
    ],
  ]);

  const mockComputeQueue = {
    list: () => ({
      ok: true,
      jobs: [{ id: 'j1', machine: 'dell97', status: 'running', resource: 'gpu' }],
    }),
  };

  let capturedPrompt = '';
  const research = createResearch({
    vault,
    control: true,
    listProjects: () => [],
    getTodos: () => todos,
    getMachines: () => machines,
    getComputeQueue: () => mockComputeQueue,
    assistantCall: async ({ prompt }) => {
      capturedPrompt = prompt;
      return {
        mood: 'writing',
        headline: '已生成待办、记忆与空闲 GPU 算力预览卡',
        answer: 'remote3090 的 RTX 3090 当前空闲，已在下方生成预览卡片，点击确认即可执行。',
        key_results: [],
        locations: [],
        evidence_refs: [],
        paper_refs: [],
        item_refs: [],
        actions: [
          // Invalid empty add_todo -> must be filtered out!
          {
            kind: 'add_todo',
            title: '',
            summary: '',
            text: '   ',
            project: '',
            due: '',
            scope: '',
            owner: '',
            machine: '',
            cwd: '',
            tool: '',
            command: '',
            resource: '',
            gpus: 0,
          },
          // 1) Valid add_todo with malformed due date -> due sanitized to ''
          {
            kind: 'add_todo',
            title: '补跑 10GHz 双站扫描',
            summary: '补充 0~180 度 HH/VV 极化曲线',
            text: '补跑 10GHz 双站扫描并导出 npz',
            project: 'CEM_PO',
            due: 'next-friday',
            scope: '',
            owner: '',
            machine: '',
            cwd: '',
            tool: '',
            command: '',
            resource: '',
            gpus: 0,
          },
          // 2) Valid launch_session with forbidden 'kiro' -> must be sanitized to 'claude'
          {
            kind: 'launch_session',
            title: '在 remote3090 启动调试会话',
            summary: '检查算例输入网格',
            text: '请检查 D:/cem_runs 下的网格文件',
            project: 'CEM_PO',
            due: '2026-12-05',
            scope: '',
            owner: '',
            machine: 'remote3090',
            cwd: 'D:\\cem_runs\\wing_v2\\',
            tool: 'kiro',
            command: '',
            resource: '',
            gpus: 0,
          },
          // 3) Valid submit_compute on idle GPU machine remote3090 (gpus clamped to 0..16)
          {
            kind: 'submit_compute',
            title: '在 remote3090 运行双站 RCS 算例',
            summary: 'RTX 3090 当前空闲（仅占用 420 MiB）',
            text: '',
            project: 'CEM_PO',
            due: '',
            scope: '',
            owner: '',
            machine: 'remote3090',
            cwd: 'D:/cem_runs',
            tool: '',
            command: 'python run_bistatic.py --freq 10e9 --save-npz out.npz',
            resource: 'GPU',
            gpus: 99,
          },
          // 4) 4th valid action (save_memory) -> must be truncated to max 3 valid actions!
          {
            kind: 'save_memory',
            title: '多余的第4条动作',
            summary: '测试最多保留3条',
            text: '这条应当因超出 3 条上限被截断',
            project: '',
            due: '',
            scope: 'invalid_scope',
            owner: '',
            machine: '',
            cwd: '',
            tool: '',
            command: '',
            resource: '',
            gpus: 0,
          },
        ],
        follow_ups: [],
      };
    },
  });

  // Also test save_memory sanitization specifically in a second request
  const srv = await startTestServer(research);
  try {
    const r = await srv.postJson('/api/research/assistant', {
      scope: 'omni',
      question: '帮我把补跑10GHz记入待办，在 remote3090 开个会话并提交算力跑 run_bistatic.py',
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, true);
    const { actions } = r.data.item;

    // Verify prompt received live openTodos & idle GPU snapshot
    assert.match(capturedPrompt, /remote3090/);
    assert.match(capturedPrompt, /NVIDIA RTX 3090/);
    assert.match(capturedPrompt, /已有待办：核对 FEKO 球体基准算例/);

    // Max 3 valid actions after filtering empty add_todo
    assert.equal(actions.length, 3);

    assert.equal(actions[0].kind, 'add_todo');
    assert.equal(actions[0].text, '补跑 10GHz 双站扫描并导出 npz');
    assert.equal(actions[0].due, '');

    assert.equal(actions[1].kind, 'launch_session');
    assert.equal(actions[1].machine, 'remote3090');
    assert.equal(actions[1].cwd, 'D:/cem_runs/wing_v2');
    assert.equal(actions[1].tool, 'claude', 'kiro must be sanitized to claude');
    assert.equal(actions[1].due, '2026-12-05');

    assert.equal(actions[2].kind, 'submit_compute');
    assert.equal(actions[2].machine, 'remote3090');
    assert.equal(actions[2].resource, 'gpu');
    assert.equal(actions[2].gpus, 16, 'gpus must be clamped to 0..16');
    assert.match(actions[2].command, /run_bistatic\.py/);

    // Verify save_memory sanitization directly via sanitizeActions
    const { sanitizeActions } = require('../server/research/clippy-omni');
    const memActions = sanitizeActions(
      [
        {
          kind: 'save_memory',
          title: 'PO 阴影边界适用范围',
          summary: '球体等非多项式曲面限制',
          text: 'AnalyticRibbonIntegrator 适用于双三次曲面，对球面存在阴影边界拟合偏差。',
          project: '',
          due: '2026-11-30',
          scope: 'invalid-scope',
          owner: 'stray-owner-on-global',
          machine: '',
          cwd: '',
          tool: 'kiro',
          command: '',
          resource: 'invalid',
          gpus: -3,
        },
        {
          kind: 'save_memory',
          title: 'CEM_PO 曲线重绘约定',
          summary: '算例产物保存 npz',
          text: '所有验证扫描先存 npz 再画图。',
          project: 'CEM_PO',
          due: '',
          scope: 'project',
          owner: '',
          machine: '',
          cwd: '',
          tool: '',
          command: '',
          resource: '',
          gpus: 0,
        },
        // Missing cwd on launch_session and missing machine on submit_compute must be dropped
        {
          kind: 'launch_session',
          title: '缺目录会话',
          summary: '',
          text: '',
          project: '',
          due: '',
          scope: '',
          owner: '',
          machine: 'dell97',
          cwd: '',
          tool: 'claude',
          command: '',
          resource: '',
          gpus: 0,
        },
        {
          kind: 'submit_compute',
          title: '缺机器作业',
          summary: '',
          text: '',
          project: '',
          due: '',
          scope: '',
          owner: '',
          machine: '',
          cwd: '/tmp',
          tool: '',
          command: 'python a.py',
          resource: 'gpu',
          gpus: 1,
        },
      ],
      { catalog: [{ id: 'proj_cem_po', name: 'CEM_PO' }] }
    );
    assert.equal(memActions.length, 2);
    assert.equal(memActions[0].kind, 'save_memory');
    assert.equal(memActions[0].scope, 'global');
    assert.equal(memActions[0].owner, '', 'global memory must clear owner');
    assert.equal(memActions[0].tool, 'claude');
    assert.equal(memActions[0].resource, 'gpu');
    assert.equal(memActions[0].gpus, 0);
    assert.equal(memActions[1].scope, 'project');
    assert.equal(memActions[1].owner, 'proj_cem_po', 'project memory resolves catalog id');

    // STRICT READ-ONLY GUARANTEE: zero mutations in todos or memory table!
    assert.equal(todos.list().length, todosBefore, 'todos count must remain unchanged');
    assert.equal(
      vault.db.prepare('SELECT count(*) AS n FROM memory').get().n,
      memRowsBefore,
      'memory table row count must remain unchanged'
    );
  } finally {
    await srv.close();
    research.close();
    vault.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('5. ASSISTANT_SCHEMA recursively satisfies strict Gemini responseSchema / OpenAI json_schema invariants', () => {
  let objectCount = 0;

  function assertStrictSchema(node, pathLabel) {
    assert.ok(node && typeof node === 'object', `${pathLabel} must be an object`);
    assert.equal(node.anyOf, undefined, `${pathLabel} must not use anyOf`);
    assert.equal(node.oneOf, undefined, `${pathLabel} must not use oneOf`);
    assert.equal(node.allOf, undefined, `${pathLabel} must not use allOf`);

    if (node.type === 'object') {
      objectCount++;
      assert.ok(
        node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties),
        `${pathLabel} (type=object) must explicitly define properties`
      );
      const propKeys = Object.keys(node.properties);
      assert.ok(propKeys.length > 0, `${pathLabel} must have at least one property`);
      assert.ok(Array.isArray(node.required), `${pathLabel} must declare required array`);
      assert.deepEqual(
        [...node.required].sort(),
        [...propKeys].sort(),
        `${pathLabel}.required must contain every key in properties`
      );
      for (const [k, child] of Object.entries(node.properties)) {
        assertStrictSchema(child, `${pathLabel}.properties.${k}`);
      }
    } else if (node.type === 'array') {
      assert.ok(node.items && typeof node.items === 'object', `${pathLabel} (type=array) must define items`);
      assertStrictSchema(node.items, `${pathLabel}.items`);
    } else {
      assert.ok(
        ['string', 'integer', 'number', 'boolean'].includes(node.type),
        `${pathLabel} has unsupported primitive type: ${node.type}`
      );
    }
  }

  assertStrictSchema(ASSISTANT_SCHEMA, 'ASSISTANT_SCHEMA');
  // Root + locations.items + paper_refs.items + item_refs.items + actions.items = 5 object schemas
  assert.equal(objectCount, 5);
});

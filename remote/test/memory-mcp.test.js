'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { openVault } = require('../server/vault/database');
const { createMemory } = require('../server/vault/memory');
const { createVaultService } = require('../server/vault/service');
const { INSTRUCTIONS, TOOLS, createTools } = require('../server/vault/mcp');
const { mineAndRefreshBrief, retroMeshProject } = require('../server/vault/auto-brief');
const { createMcpHub } = require('../server/mcp-hub');
const { createScheduler } = require('../server/summary/scheduler');

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ame-mem-v2-'));

test('memory.js supports tier, suspect, flag/unflag, setTier, upsertBrief, pruneStaleBriefs and bundle passthrough', () => {
  const dir = temp();
  const vault = openVault(dir);
  try {
    const memory = createMemory(vault);
    const cols = vault.db.prepare("PRAGMA table_info('memory')").all().map((c) => c.name);
    for (const c of ['tier', 'suspect', 'suspect_reason', 'suspect_at']) {
      assert.ok(cols.includes(c), `missing column ${c}`);
    }

    assert.throws(() => memory.save({ scope: 'global', owner: '', name: 'bad', body: 'x', tier: 'invalid' }), /层级/);

    const r1 = memory.save({ scope: 'global', owner: '', name: '核心规则', body: '必须先实测', tier: 'rule' });
    assert.equal(r1.tier, 'rule');
    assert.equal(r1.suspect, 0);

    const flagged = memory.flag(r1.id, { reason: '与源码不符', suggestedFix: '改用 v2 接口', by: 'tester' });
    assert.equal(flagged.suspect, 1);
    assert.equal(flagged.suspect_reason, '与源码不符');
    assert.equal(flagged.suspect_fix, '改用 v2 接口');
    assert.ok(flagged.suspect_at > 0);

    // Editing body clears suspect automatically
    const edited = memory.save({ id: r1.id, scope: 'global', owner: '', name: '核心规则', body: '已按 v2 接口实测更新', revision: flagged.revision });
    assert.equal(edited.suspect, 0);
    assert.equal(edited.suspect_reason, '');
    assert.equal(edited.suspect_at, 0);

    // Explicit suspect=true and unflag
    const reFlagged = memory.save({ id: r1.id, scope: 'global', owner: '', name: '核心规则', body: edited.body, revision: edited.revision, suspect: true, suspect_reason: '手动标疑' });
    assert.equal(reFlagged.suspect, 1);
    const unflagged = memory.unflag(r1.id);
    assert.equal(unflagged.suspect, 0);

    // setTier
    const asWiki = memory.setTier(r1.id, 'wiki');
    assert.equal(asWiki.tier, 'wiki');

    // observe new providers
    memory.observe('mcp', { items: [{ path: 'propose/a/1', scope: 'global', owner: '', provider: 'agent-propose', body: 'p1' }] });
    memory.observe('nas', { items: [{ path: 'nightly/1', scope: 'global', owner: '', provider: 'nightly-mine', body: 'n1' }] });
    memory.observe('nas', { items: [{ path: 'retro/1', scope: 'project', owner: 'proj1', provider: 'mesh-retro', body: 'm1' }] });
    assert.equal(memory.observed().length, 3);

    // upsertBrief overwrites without revision conflict and truncates by lines
    const bigLines = Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 行：最近进展记录 ${'x'.repeat(30)}`).join('\n');
    const b1 = memory.upsertBrief({ scope: 'global', owner: '', name: '近期态势简报', body: bigLines, maxBytes: 400 });
    assert.equal(b1.tier, 'brief');
    assert.ok(Buffer.byteLength(b1.body, 'utf8') <= 400);
    assert.match(b1.body, /第 40 行/);
    const b2 = memory.upsertBrief({ scope: 'global', owner: '', name: '近期态势简报', body: '最新简报内容' });
    assert.equal(b2.id, b1.id);
    assert.equal(b2.revision, b1.revision + 1);

    // bundle passthrough
    const bdl = memory.bundle('nas');
    const globalTarget = bdl.targets.find((t) => t.target === 'global');
    assert.ok(globalTarget);
    const item = globalTarget.items.find((x) => x.id === r1.id);
    assert.equal(item.tier, 'wiki');
    assert.equal(item.suspect, 0);
    assert.equal(item.owner, '');
    assert.ok('updated' in item && 'source' in item);

    // pruneStaleBriefs
    vault.db.prepare('UPDATE memory SET updated=? WHERE id=?').run(Date.now() - 20 * 86400e3, b2.id);
    const pruned = memory.pruneStaleBriefs(14);
    assert.equal(pruned.pruned, 1);
    assert.equal(vault.db.prepare('SELECT enabled FROM memory WHERE id=?').get(b2.id).enabled, 0);
  } finally {
    vault.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('windose-memory MCP 6 tools: brief, search (embed+LIKE+suspect penalty), get, list, propose, flag', async () => {
  const dir = temp();
  const vault = openVault(dir);
  try {
    const memory = createMemory(vault);
    assert.match(INSTRUCTIONS, /记忆仅作历史快照与避坑索引/);
    assert.equal(TOOLS.length, 6);

    const ruleOk = memory.save({ scope: 'global', owner: '', name: '求解器入口', body: '使用 CuPy MoM 求解器进行 RCS 计算', tier: 'rule' });
    const ruleOld = memory.save({ scope: 'global', owner: '', name: '旧版求解器说明', body: 'CuPy MoM 旧版仅支持 CPU', tier: 'rule' });
    memory.flag(ruleOld.id, { reason: '已支持 GPU', suggestedFix: '使用 CuPy MoM GPU 路径' });
    memory.upsertBrief({ scope: 'global', owner: '', name: '近期态势简报', body: '全局 L1 简报' });
    memory.upsertBrief({ scope: 'project', owner: 'cem_po', name: '项目态势简报', body: 'CEM_PO L1 简报' });

    const mockEmbed = {
      search: {
        queryMemories: async () => ({
          ok: true,
          items: [
            { key: ruleOk.id, score: 0.9 },
            { key: ruleOld.id, score: 0.9 },
          ],
        }),
      },
    };
    const api = createTools({ vault, memory, getEmbed: () => mockEmbed });

    const briefRes = await api.call('memory_brief', { project: 'cem_po' });
    assert.equal(briefRes.count, 2);
    assert.ok(briefRes.items.some((x) => x.scope === 'global'));
    assert.ok(briefRes.items.some((x) => x.scope === 'project' && x.owner === 'cem_po'));

    const searchRes = await api.call('memory_search', { query: 'CuPy MoM' });
    assert.equal(searchRes.semantic, true);
    assert.equal(searchRes.items[0].id, ruleOk.id);
    const flaggedHit = searchRes.items.find((x) => x.id === ruleOld.id);
    assert.ok(flaggedHit);
    assert.ok(flaggedHit.score < searchRes.items[0].score);
    assert.match(flaggedHit.warning, /⚠️ 疑似过时\/有误：已支持 GPU/);

    const got = await api.call('memory_get', { id: ruleOk.id });
    assert.equal(got.name, '求解器入口');

    const listed = await api.call('memory_list', { tier: 'rule' });
    assert.equal(listed.count, 2);
    assert.ok(listed.items.every((x) => x.size > 0 && x.tier === 'rule' && !('body' in x)));

    const prop = await api.call('memory_propose', {
      scope: 'project',
      owner: 'cem_po',
      title: '避坑：Windows 用分号',
      body: 'PowerShell 下用 ; 替代 &&',
      reason: '实测报错',
    });
    assert.equal(prop.ok, true);
    assert.equal(prop.provider, 'agent-propose');
    assert.ok(prop.path.startsWith('propose/'));
    // Must not insert into memory table directly
    assert.equal(memory.list().filter((m) => m.name.includes('Windows 用分号')).length, 0);
    assert.ok(memory.observed().some((o) => o.machine === 'mcp' && o.provider === 'agent-propose'));

    const flg = await api.call('memory_flag', { id: ruleOk.id, reason: '测试标黄', suggestedFix: '核对新文档' });
    assert.equal(flg.ok, true);
    assert.equal(flg.item.suspect, 1);
  } finally {
    vault.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('auto-brief mineAndRefreshBrief (ask=null fallback) and retroMeshProject', async () => {
  const dir = temp();
  const vault = openVault(dir);
  try {
    const memory = createMemory(vault);
    const r1 = await mineAndRefreshBrief({
      memory,
      date: '2026-11-30',
      ask: null,
      report: {
        date: '2026-11-30',
        headline: '完成记忆分层架构改造',
        projects: [{ name: 'AmeTyping', summary: '落地 L0/L1/L2 与 windose-memory MCP' }],
        todosDone: ['跑通单元测试'],
        corrections: [{ scope: 'global', title: '实测修正', body: '默认端口为 3456' }],
      },
    });
    assert.equal(r1.brief.tier, 'brief');
    assert.match(r1.brief.body, /完成记忆分层架构改造/);
    assert.equal(r1.observedCount, 1);
    assert.ok(memory.observed().some((o) => o.provider === 'nightly-mine'));

    // Second day refresh should roll-merge without erasing previous day's active progress
    const r1Next = await mineAndRefreshBrief({
      memory,
      date: '2026-12-01',
      ask: null,
      report: { date: '2026-12-01', headline: '次日验证收尾' },
    });
    assert.match(r1Next.brief.body, /次日验证收尾/);
    assert.match(r1Next.brief.body, /完成记忆分层架构改造/);

    // Register a vault project linked to mesh ID `proj_mesh_demo`
    memory.project({ id: 'demo-proj', name: 'Demo 项目', mesh: 'proj_mesh_demo', paths: [] });
    const r2 = await retroMeshProject({
      memory,
      project: { id: 'proj_mesh_demo', name: 'Demo 项目' },
      ask: null,
      boardEntries: [
        { seq: 1, agent: 'master', text: '启动任务' },
        { seq: 2, agent: 'worker', text: '[done] 避坑：不要直接修改 main 分支' },
        { seq: 3, agent: 'verifier', text: '验收通过，结论：全绿' },
      ],
    });
    assert.equal(r2.brief.scope, 'project');
    assert.equal(r2.brief.owner, 'demo-proj');
    assert.equal(r2.brief.tier, 'brief');
    assert.match(r2.brief.body, /避坑/);
    assert.equal(r2.observedCount, 2);
    assert.ok(memory.observed().some((o) => o.provider === 'mesh-retro' && o.owner === 'demo-proj'));

    // Unmapped mesh project safely falls back to global brief instead of creating an orphan project owner
    const r3 = await retroMeshProject({
      memory,
      project: { id: 'proj_unmapped', name: '临时项目' },
      ask: null,
      boardEntries: [{ seq: 1, agent: 'worker', text: '[done] 临时结论' }],
    });
    assert.equal(r3.brief.scope, 'global');
    assert.equal(r3.brief.owner, '');
  } finally {
    vault.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('service.js routes, mcp-hub integration, and scheduler onDailyGenerated', async () => {
  const dir = temp();
  const machines = new Map();
  const svc = createVaultService({ dir, machines, control: true, fresh: () => true, audit: () => {} });
  try {
    const row = svc.memory.save({ scope: 'global', owner: '', name: '路由测试', body: '内容' });

    const callPost = async (pathname, body) => {
      let status = 0, payload = null;
      const req = {
        method: 'POST',
        headers: {},
      };
      const res = {
        headersSent: false,
        setHeader: () => {},
      };
      const json = (_res, s, data) => { status = s; payload = data; };
      const readBody = async () => JSON.stringify(body);
      const handled = await svc.handle(req, res, new URL('http://local' + pathname), {}, json, () => {}, readBody);
      return { handled, status, payload };
    };

    const fRes = await callPost('/api/knowledge/flag', { id: row.id, reason: '过时', suggestedFix: '更新' });
    assert.equal(fRes.handled, true);
    assert.equal(fRes.payload.ok, true);
    assert.equal(fRes.payload.item.suspect, 1);

    const uRes = await callPost('/api/knowledge/unflag', { id: row.id });
    assert.equal(uRes.payload.ok, true);
    assert.equal(uRes.payload.item.suspect, 0);

    const tRes = await callPost('/api/knowledge/tier', { id: row.id, tier: 'wiki' });
    assert.equal(tRes.payload.ok, true);
    assert.equal(tRes.payload.item.tier, 'wiki');

    // mcp-hub integration
    const hub = createMcpHub({ machines, knowledge: svc });
    const cat = hub.catalog();
    const memEntry = cat.find((c) => c.name === 'windose-memory');
    assert.ok(memEntry);
    assert.equal(memEntry.enabled, true);
    assert.equal(memEntry.tools.length, 6);

    const sent = [];
    const fakeWs = { send: (s) => sent.push(JSON.parse(s)) };
    assert.equal(hub.fromAgent({ name: 'win' }, { t: 'mcp-req', rid: 'r1', service: 'memory', op: 'info' }, fakeWs), true);
    assert.equal(hub.fromAgent({ name: 'win' }, { t: 'mcp-req', rid: 'r2', service: 'memory', op: 'call', args: { name: 'memory_list', arguments: {} } }, fakeWs), true);
    await new Promise((r) => setTimeout(r, 30));
    const r1 = sent.find((x) => x.rid === 'r1');
    const r2 = sent.find((x) => x.rid === 'r2');
    assert.equal(r1.ok, true);
    assert.match(r1.instructions, /记忆仅作历史快照与避坑索引/);
    assert.equal(r2.ok, true);
    assert.equal(r2.result.count, 1);

    // scheduler onDailyGenerated callback
    let state = { lastTo: 1 };
    let cbCalled = 0;
    const sched = createScheduler({
      reports: { state: () => state, setState: (s) => { state = { ...state, ...s }; }, has: () => true },
      store: { lastActivity: () => 0 },
      generate: async () => ({ headline: 'ok' }),
      onDailyGenerated: async () => { cbCalled++; throw Error('callback error should not break report'); },
      tickMs: 0,
      now: () => new Date('2026-11-30T06:00:00').getTime(),
    });
    const tickRes = await sched.tick();
    assert.equal(tickRes, 'ran');
    assert.equal(cbCalled, 1);
    sched.stop();
  } finally {
    svc.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createSummary passes onDailyGenerated through and server.js avoids double-trigger via onNote', async () => {
  const { createSummary } = require('../server/summary');
  const dir = temp();
  try {
    let dailyCalls = 0;
    let noteCalls = 0;
    const sum = createSummary({
      store: { lastActivity: () => 0, sessions: () => [] },
      dir: path.join(dir, 'reports'),
      cfg: { at: '04:30', quietMin: 0 },
      onDailyGenerated: () => { dailyCalls++; },
      onNote: () => { noteCalls++; },
    });
    assert.ok(sum && sum.scheduler);
    sum.scheduler.stop();

    // Verify scheduler invokes onDailyGenerated and notify (onNote) independently, once each
    let state = { lastTo: 1 };
    let cbCount = 0;
    let notifyCount = 0;
    const sched = createScheduler({
      reports: { state: () => state, setState: (s) => { state = { ...state, ...s }; }, has: () => true },
      store: { lastActivity: () => 0 },
      generate: async () => ({ headline: 'ok' }),
      notify: () => { notifyCount++; },
      onDailyGenerated: () => { cbCount++; },
      tickMs: 0,
      now: () => new Date('2026-11-30T06:00:00').getTime(),
    });
    const res = await sched.tick();
    assert.equal(res, 'ran');
    assert.equal(cbCount, 1);
    assert.equal(notifyCount, 1);
    sched.stop();

    // Verify summary/index.js forwards onDailyGenerated and server.js only calls mineAndRefreshBrief once
    const idxSrc = fs.readFileSync(path.join(__dirname, '../server/summary/index.js'), 'utf8');
    assert.match(idxSrc, /function createSummary\([\s\S]*?onDailyGenerated\s*=\s*null/);
    assert.match(idxSrc, /createScheduler\(\{[\s\S]*?onDailyGenerated/);
    const srvSrc = fs.readFileSync(path.join(__dirname, '../server/server.js'), 'utf8');
    const matches = srvSrc.match(/mineAndRefreshBrief/g) || [];
    assert.equal(matches.length, 1, 'mineAndRefreshBrief should only be called once in onDailyGenerated');
    assert.equal(dailyCalls, 0);
    assert.equal(noteCalls, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

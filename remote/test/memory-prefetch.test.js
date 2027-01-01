'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { openVault } = require('../server/vault/database');
const { createMemory } = require('../server/vault/memory');
const { createTools } = require('../server/vault/mcp');
const { createMcpHub } = require('../server/mcp-hub');
const { createMemoryPrefetch } = require('../server/vault/prefetch');
const { createMemorySync } = require('../agent/memory-sync');

const ROOT = path.resolve(__dirname, '..', '..');

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function normVec(arr) {
  const n = Math.sqrt(arr.reduce((s, x) => s + x * x, 0)) || 1;
  return arr.map((x) => x / n);
}

// Deterministic semantic vector fixture covering synonym / trigger-tag matching and background noise
function makeMockEmbed(memory, { delayMs = 0, offline = false } = {}) {
  const BASIS = [
    { re: /专利|权利要求|代理机构|审查意见/, v: [1, 0, 0, 0, 0, 0] },
    { re: /ppt|幻灯片|组会|汇报/, v: [0, 1, 0, 0, 0, 0] },
    { re: /按钮|css|样式|前端|无头|截图|视觉/, v: [0, 0, 1, 0, 0, 0] },
    { re: /dell211|smb|hpc_storage/, v: [0, 0, 0, 1, 0, 0] },
    { re: /feko|mom|表面网格|lambda|λ\/5/, v: [0, 0, 0, 0, 1, 0] },
  ];
  function vecOf(text) {
    const s = String(text || '').toLowerCase();
    const acc = [0.05, 0.05, 0.05, 0.05, 0.05, 0.2];
    for (const b of BASIS) {
      const hits = (s.match(new RegExp(b.re.source, 'gi')) || []).length;
      if (hits > 0) b.v.forEach((val, idx) => { acc[idx] += val * Math.min(2, hits); });
    }
    return normVec(acc);
  }
  const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);

  return {
    search: {
      async queryMemories(q) {
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        if (offline) return { ok: false, reason: 'offline', items: [] };
        const qv = vecOf(q);
        const rows = memory.list().filter((m) => m.enabled && (m.tier || 'rule') !== 'brief');
        const items = rows.map((m) => ({
          kind: 'memory',
          key: m.id,
          score: dot(qv, vecOf(m.name + '\n' + m.body)),
        })).sort((a, b) => b.score - a.score);
        return { ok: true, items, ms: 2 };
      },
    },
    similarMemoryPairs(items, { threshold = 0.86 } = {}) {
      const rows = new Map(memory.list().map((m) => [m.id, m]));
      const vecs = items.map((it) => {
        const m = rows.get(it.key);
        return m ? vecOf(m.name + '\n' + m.body) : null;
      });
      const pairs = [];
      for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
          if (!vecs[i] || !vecs[j]) continue;
          const s = dot(vecs[i], vecs[j]);
          if (s >= threshold) pairs.push({ left: items[i].label, right: items[j].label, score: s });
        }
      }
      return pairs;
    },
  };
}

function runHookProcess(scriptName, payload, { args = [], env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, scriptName), ...args], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout: out.trim() }));
    child.stdin.end(JSON.stringify(payload));
  });
}

describe('Topic-triggered UserPromptSubmit Memory Auto-Prefetch', () => {
  it('prefetches specialized wikis (including synonyms & trigger tags), skips already-loaded L0 rules, filters everyday noise, and degrades offline', async () => {
    const dir = mkTmp('ame-pref-unit-');
    const vault = openVault(dir);
    try {
      const memory = createMemory(vault);
      memory.project({ id: 'ametyping', name: 'AmeTyping', paths: [{ machine: 'pc-main', path: 'D:/ametyping' }] });
      memory.project({ id: 'cem', name: 'CEM', paths: [{ machine: 'pc-main', path: 'G:/CEM' }] });

      // Always-on L0 rule on pc-main / global -> MUST NOT be re-injected on pc-main
      const globalRule = memory.save({
        scope: 'global', owner: '', tier: 'rule',
        name: '全局常驻专利关键词测试铁律',
        body: '专利与通用文件保存均不覆盖原文件。',
      });
      // Specialized patent wiki -> MUST be prefetched even via synonym "权利要求书 / 代理机构"
      const patentWiki = memory.save({
        scope: 'global', owner: '', tier: 'wiki',
        name: '专利审校意见只列需专利代理方处理的实质问题',
        body: '触发场景：审校专利初稿、权利要求书、说明书、代理机构意见。\n- 终稿低级错误不列；修订用蓝色不用红色。',
      });
      // Specialized PPT wiki + near-duplicate PPT case wiki -> MUST collapse to 1 item
      const pptWiki = memory.save({
        scope: 'global', owner: '', tier: 'wiki',
        name: '组会 PPT 制作与改版规范',
        body: '触发场景：组会 PPT、幻灯片、例会汇报改版。\n- 不改大纲与封面，先放 3D 算例布置再放结果图。',
      });
      const pptHistWiki = memory.save({
        scope: 'global', owner: '', tier: 'wiki',
        name: '组会 PPT 历史修改记录',
        body: '触发场景：组会 PPT、例会汇报改版。\n- 2026-12-30 VVD 汇报修改记录。',
      });
      // Project-scoped UI screenshot wiki in ametyping
      const uiWiki = memory.save({
        scope: 'project', owner: 'ametyping', tier: 'wiki',
        name: 'AmeTyping 视觉改动须真实渲染截图审阅',
        body: '触发场景：修改看板前端页面、按钮、卡片、CSS 样式。\n- 交付前用无头 Chrome 真实截图审阅。',
      });
      // Cross-machine rule on dell211 (NOT statically loaded on pc-main!)
      const dell211Wiki = memory.save({
        scope: 'machine', owner: 'dell211', tier: 'wiki',
        name: 'dell211 读写 NAS SMB 须走 Agent 会话',
        body: '公钥 SSH 会话无凭据，读写 hpc_storage 须经 hpc_submit 或 mesh_run。',
      });
      // CEM project wiki (should stay isolated when working in D:/ametyping unless mentioned)
      memory.save({
        scope: 'project', owner: 'cem', tier: 'wiki',
        name: 'MoM 表面网格按上限频率最长边判据',
        body: '最长边 > λ/5 一律不可用，推荐 ≤ λ/8。',
      });
      // Seed background unrelated wikis so Z-score distribution >= 15 items is exercised
      for (let i = 0; i < 18; i++) {
        memory.save({
          scope: 'global', owner: '', tier: 'wiki',
          name: `无关环境背景记录 ${i}`,
          body: `某台测试节点端口与磁盘常规巡检日志条目编号 ${i}。`,
        });
      }

      let offline = false;
      const embed = makeMockEmbed(memory, { offline: false });
      const engine = createMemoryPrefetch({
        memory,
        getEmbed: () => (offline ? makeMockEmbed(memory, { offline: true }) : embed),
      });

      // 1) Synonym query ("代理机构 / 权利要求书", no "专利") hits patentWiki and skips already-loaded globalRule!
      const rPatent = await engine.prefetch(
        { query: '<USER_REQUEST>代理机构写的权利要求书问题挺多，帮我挑挑毛病回给他们</USER_REQUEST>' },
        { machine: 'pc-main', cwd: 'D:/ametyping' }
      );
      assert.equal(rPatent.semantic, true);
      assert.equal(rPatent.items.length, 1);
      assert.equal(rPatent.items[0].id, patentWiki.id);
      assert.ok(!rPatent.items.some((x) => x.id === globalRule.id), 'must not duplicate statically loaded global L0 rule');

      // 2) Synonym query ("幻灯片") hits pptWiki and collapses near-duplicate PPT entry
      const rPpt = await engine.prefetch(
        { query: '明天导师例会要讲进展，帮我做十几页幻灯片' },
        { machine: 'pc-main', cwd: 'C:/Users/TOP/Desktop' }
      );
      assert.equal(rPpt.items.length, 1);
      assert.equal(rPpt.items[0].id, pptWiki.id);

      // 3) Action-word CSS UI prompt in D:/ametyping hits uiWiki via trigger tag, isolated from G:/CEM!
      const rUiInAme = await engine.prefetch(
        { query: '给看板记忆卡片加个筛选按钮，调一下 CSS 样式' },
        { machine: 'pc-main', cwd: 'D:/ametyping' }
      );
      assert.ok(rUiInAme.items.some((x) => x.id === uiWiki.id));
      const rUiInCem = await engine.prefetch(
        { query: '给看板记忆卡片加个筛选按钮，调一下 CSS 样式' },
        { machine: 'pc-main', cwd: 'G:/CEM' }
      );
      assert.ok(!rUiInCem.items.some((x) => x.id === uiWiki.id), 'project:ametyping wiki isolated when cwd is G:/CEM');

      // 4) Cross-machine mention ("dell211 ... hpc_storage") prefetches dell211 wiki on pc-main
      const rCross = await engine.prefetch(
        { query: 'ssh 到 dell211 把结果拷进 hpc_storage' },
        { machine: 'pc-main', cwd: 'D:/ametyping' }
      );
      assert.ok(rCross.items.some((x) => x.id === dell211Wiki.id));

      // 5) Trivial / generic coding prompts produce 0 noise
      for (const noisy of ['可以，继续吧', 'git status 看一下', '跑一下单元测试看看过没过', '把变量 count 初值从 1 改成 2']) {
        const rn = await engine.prefetch({ query: noisy }, { machine: 'pc-main', cwd: 'D:/ametyping' });
        assert.equal(rn.items.length, 0, `noise prompt "${noisy}" must inject 0 items`);
      }

      // 6) Offline embedding fallback + 60s circuit breaker + synonym expansion ("幻灯片" -> "组会 PPT" offline!)
      let curClock = 1_000_000;
      let embedAttempts = 0;
      const flakyEngine = createMemoryPrefetch({
        memory,
        now: () => curClock,
        circuitCooldownMs: 60_000,
        getEmbed: () => ({
          search: {
            async queryMemories(q) {
              embedAttempts++;
              if (offline) return { ok: false, reason: 'offline', items: [] };
              return embed.search.queryMemories(q);
            },
          },
          similarMemoryPairs: embed.similarMemoryPairs,
        }),
      });

      offline = true;
      const rOff1 = await flakyEngine.prefetch(
        { query: '帮我审一下这份专利初稿，写审校意见' },
        { machine: 'pc-main', cwd: 'D:/ametyping' }
      );
      assert.equal(rOff1.semantic, false);
      assert.equal(rOff1.circuitOpen, true);
      assert.equal(embedAttempts, 1, 'first failure trips 60s circuit breaker');
      assert.ok(rOff1.items.some((x) => x.id === patentWiki.id));

      // Within 60s cooldown: 0 embedding network attempts, and synonym "幻灯片" STILL hits "组会 PPT" offline!
      curClock += 15_000;
      const rOffSyn = await flakyEngine.prefetch(
        { query: '明天导师例会要汇报进展，帮我做十几页幻灯片' },
        { machine: 'pc-main', cwd: 'C:/Users/TOP/Desktop' }
      );
      assert.equal(embedAttempts, 1, 'circuit breaker skips dead embedding server for 60s');
      assert.equal(rOffSyn.semantic, false);
      assert.ok(rOffSyn.items.some((x) => x.id === pptWiki.id), 'offline synonym expansion maps 幻灯片 -> PPT');

      // After 60s cooldown + server back online: circuit probes once and recovers semantic mode
      curClock += 50_000;
      offline = false;
      const rRecovered = await flakyEngine.prefetch(
        { query: '帮我审一下这份专利初稿' },
        { machine: 'pc-main', cwd: 'D:/ametyping' }
      );
      assert.equal(embedAttempts, 2, 'probes again after 60s cooldown');
      assert.equal(rRecovered.semantic, true);
      assert.equal(rRecovered.circuitOpen, false);
    } finally {
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('end-to-end hooks (agy-hook, codex-hook, hook-relay) auto-prefetch via loopback bridge, deduplicate per session, skip mid-turn loops, and fail open on timeout', async () => {
    const dir = mkTmp('ame-pref-e2e-');
    const fakeHome = mkTmp('ame-pref-home-');
    const vault = openVault(dir);
    let bridgeSrv = null;
    let slowMode = false;
    let prefetchCalls = 0;

    try {
      const memory = createMemory(vault);
      const patentWiki = memory.save({
        scope: 'global', owner: '', tier: 'wiki',
        name: '专利审校意见只列需专利代理方处理的实质问题',
        body: '触发场景：审校专利初稿、权利要求书。\n- 修订标记用蓝色，不用红色。',
      });
      for (let i = 0; i < 16; i++) {
        memory.save({ scope: 'global', owner: '', tier: 'wiki', name: `背景条目 ${i}`, body: `常规节点日志 ${i}` });
      }

      const embed = makeMockEmbed(memory);
      const memMcp = createTools({ vault, memory, getEmbed: () => embed });
      const audits = [];
      const hub = createMcpHub({
        machines: new Map([['pc-main', { name: 'pc-main', online: true }]]),
        memoryMcp: memMcp,
        audit: (...a) => audits.push(a),
      });

      // Local mock mesh-bridge forwarding /mcp/call -> mcp-hub.fromAgent
      bridgeSrv = http.createServer((req, res) => {
        let raw = '';
        req.setEncoding('utf8');
        req.on('data', (c) => { raw += c; });
        req.on('end', async () => {
          if (req.url === '/mcp/call') {
            prefetchCalls++;
            if (slowMode === true) {
              setTimeout(() => { try { res.writeHead(200); res.end('{}'); } catch {} }, 1500);
              return;
            }
            if (typeof slowMode === 'number' && slowMode > 0) {
              await new Promise((r) => setTimeout(r, slowMode));
            }
            const d = JSON.parse(raw || '{}');
            hub.fromAgent({ name: 'pc-main' }, { t: 'mcp-req', rid: 'r1', ...d }, {
              send: (msg) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(msg);
              },
            });
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
        });
      });
      await new Promise((r) => bridgeSrv.listen(0, '127.0.0.1', r));
      const bridgePort = bridgeSrv.address().port;

      fs.mkdirSync(path.join(fakeHome, '.ametyping'), { recursive: true });
      fs.writeFileSync(
        path.join(fakeHome, '.ametyping', `mesh-token-${bridgePort}`),
        JSON.stringify({ port: bridgePort, token: 'tok-test' }),
        'utf8'
      );

      const hookEnv = {
        USERPROFILE: fakeHome,
        HOME: fakeHome,
        AME_PORT: String(bridgePort),
        AME_MESH_PORT: String(bridgePort),
      };

      // 1) Antigravity hook: Turn 1 injects patentWiki; mid-turn PreInvocation (invocationNum=2) makes 0 prefetch calls; Turn 2 deduplicates!
      const agy1 = await runHookProcess('agy-hook.js', {
        conversationId: 'conv-agy-1',
        hook_event_name: 'PreInvocation',
        invocationNum: 1,
        lastUserInput: '<USER_REQUEST>帮我审一下代理机构发来的专利权利要求书</USER_REQUEST>',
        cwd: 'C:/Users/TOP/Desktop',
      }, { args: ['PreInvocation'], env: hookEnv });
      assert.equal(agy1.code, 0);
      const agyJson1 = JSON.parse(agy1.stdout);
      assert.match(agyJson1.additionalContext || '', /专利审校意见只列需专利代理方处理的实质问题/);
      assert.match(agyJson1.additionalContext || '', /修订标记用蓝色/);
      assert.equal(prefetchCalls, 1);
      assert.equal(audits.length, 1, 'audit logged once on real prefetch hit');
      assert.equal(audits[0][4], 'memory_prefetch');

      // Mid-turn tool loop step (invocationNum = 2) -> MUST NOT call prefetch!
      const agyLoop = await runHookProcess('agy-hook.js', {
        conversationId: 'conv-agy-1',
        hook_event_name: 'PreInvocation',
        invocationNum: 2,
        lastUserInput: '<USER_REQUEST>帮我审一下代理机构发来的专利权利要求书</USER_REQUEST>',
        cwd: 'C:/Users/TOP/Desktop',
      }, { args: ['PreInvocation'], env: hookEnv });
      assert.equal(agyLoop.code, 0);
      assert.equal(prefetchCalls, 1, 'mid-turn PreInvocation loop must not re-run prefetch');

      // Second user prompt on same topic in same conversation -> deduplicated via excludeIds (0 duplicate injection, 0 extra audit!)
      const agy2 = await runHookProcess('agy-hook.js', {
        conversationId: 'conv-agy-1',
        hook_event_name: 'UserPromptSubmit',
        prompt: '这份专利说明书第二段也帮我审一下',
        cwd: 'C:/Users/TOP/Desktop',
      }, { args: ['UserPromptSubmit'], env: hookEnv });
      assert.equal(JSON.parse(agy2.stdout || '{}').additionalContext, undefined, 'same memory ID not injected twice in one session');
      assert.equal(audits.length, 1, '0-hit deduplicated turn does not spam audit.log');

      // 2) Codex hook: UserPromptSubmit wraps prefetched memory in hookSpecificOutput
      const cdx = await runHookProcess('codex-hook.js', {
        session_id: 'cdx-sess-1',
        hook_event_name: 'UserPromptSubmit',
        prompt: '帮我审校一下这份专利初稿',
        cwd: 'D:/work',
      }, { env: hookEnv });
      const cdxJson = JSON.parse(cdx.stdout);
      assert.equal(cdxJson.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
      assert.match(cdxJson.hookSpecificOutput.additionalContext, new RegExp(patentWiki.id.slice(0, 8)));

      // 3) Claude Code hook-relay.js: UserPromptSubmit wraps prefetched memory in hookSpecificOutput
      const cld = await runHookProcess('hook-relay.js', {
        session_id: 'cld-sess-1',
        hook_event_name: 'UserPromptSubmit',
        prompt: '帮我审校一下这份专利权利要求书',
        cwd: 'D:/work',
      }, { env: hookEnv });
      const cldJson = JSON.parse(cld.stdout);
      assert.equal(cldJson.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
      assert.match(cldJson.hookSpecificOutput.additionalContext, /修订标记用蓝色/);

      // 4) Tailscale / DERP high-latency link (~750ms RTT, above old 550ms cap, within 1800ms budget) succeeds cleanly
      slowMode = 750;
      const tsRes = await runHookProcess('codex-hook.js', {
        session_id: 'cdx-tailscale-derp',
        hook_event_name: 'UserPromptSubmit',
        prompt: '帮我审校一下这份专利初稿',
        cwd: 'D:/work',
      }, { env: hookEnv });
      const tsJson = JSON.parse(tsRes.stdout);
      assert.match(tsJson.hookSpecificOutput.additionalContext, /修订标记用蓝色/, '750ms Tailscale DERP link succeeds within 1800ms budget');

      // 5) Hung bridge (> timeout) fails open fast; and when local exports mirror exists (airplane mode), falls back to local mirror!
      slowMode = true;
      const tSlow = Date.now();
      const slowRes = await runHookProcess('codex-hook.js', {
        session_id: 'cdx-sess-slow',
        hook_event_name: 'UserPromptSubmit',
        prompt: '帮我审校一下这份专利初稿',
        cwd: 'D:/work',
      }, { env: { ...hookEnv, AME_MEMORY_PREFETCH_TIMEOUT_MS: '300' } });
      const elapsed = Date.now() - tSlow;
      assert.equal(slowRes.code, 0);
      assert.deepEqual(JSON.parse(slowRes.stdout || '{}'), {});
      assert.ok(elapsed < 1200, `fail-open completed in ${elapsed}ms (<1200ms)`);

      // Populate local ~/.ametyping/memory/exports/ mirror via memory-sync, then test pure offline airplane mode (no token / unreachable bridge)!
      const offlineHome = mkTmp('ame-pref-airplane-');
      try {
        const sync = createMemorySync({
          home: offlineHome,
          name: 'laptop-offline',
          send: () => {},
          folder: async (p) => p,
          canWrite: () => true,
          enabled: true,
          autoApply: true,
          worktrees: async () => [],
          gitExclude: async () => {},
        });
        const crypto = require('node:crypto');
        await sync.handle({
          t: 'memory-bundle',
          machine: 'laptop-offline',
          projects: [],
          targets: [{
            target: 'global',
            revision: crypto.createHash('sha256').update('air-1').digest('hex'),
            items: [
              { id: '11111111-aaaa-bbbb-cccc-000000000001', name: '全局常驻规则', scope: 'global', tier: 'rule', body: '已加载的常驻规则不应重复注入。' },
              { id: '89ee70d2-0345-4569-b128-7234cb75f94b', name: '组会 PPT 制作与改版规则', scope: 'global', tier: 'wiki', body: '- 改版不重排大纲、不动封面，另存新编号。' },
              ...Array.from({ length: 16 }, (_, i) => ({
                id: `99999999-aaaa-bbbb-cccc-${String(i).padStart(12, '0')}`,
                name: `本地镜像背景条目 ${i}`,
                scope: 'global',
                tier: 'wiki',
                body: `常规设备存档说明 ${i}`,
              })),
            ],
          }],
        });

        const airRes1 = await runHookProcess('agy-hook.js', {
          conversationId: 'conv-airplane-1',
          hook_event_name: 'UserPromptSubmit',
          prompt: '<USER_REQUEST>明天导师例会要汇报进展，帮我做十几页幻灯片</USER_REQUEST>',
          cwd: 'C:/Users/TOP/Desktop',
        }, {
          args: ['UserPromptSubmit'],
          env: { USERPROFILE: offlineHome, HOME: offlineHome, AME_PORT: '9', AME_MESH_PORT: '9' },
        });
        const airJson1 = JSON.parse(airRes1.stdout);
        assert.match(airJson1.additionalContext || '', /本地离线镜像匹配/);
        assert.match(airJson1.additionalContext || '', /组会 PPT 制作与改版规则/, 'airplane mode local mirror maps 幻灯片 -> 组会 PPT');
        assert.ok(!String(airJson1.additionalContext || '').includes('已加载的常驻规则不应重复注入'));

        // Deduplicated on 2nd offline turn in same session
        const airRes2 = await runHookProcess('agy-hook.js', {
          conversationId: 'conv-airplane-1',
          hook_event_name: 'UserPromptSubmit',
          prompt: '<USER_REQUEST>幻灯片第三页再加一张图</USER_REQUEST>',
          cwd: 'C:/Users/TOP/Desktop',
        }, {
          args: ['UserPromptSubmit'],
          env: { USERPROFILE: offlineHome, HOME: offlineHome, AME_PORT: '9', AME_MESH_PORT: '9' },
        });
        assert.equal(JSON.parse(airRes2.stdout || '{}').additionalContext, undefined);
      } finally {
        fs.rmSync(offlineHome, { recursive: true, force: true });
      }

      // 8) AmeMesh runtime auto-injected envelopes (board notices, watchdog, compute/transfer events, mesh_send)
      //    are completely skipped (zero prefetch & zero bridge HTTP calls!), while initial worker/cowork spawn contracts ARE distilled & prefetched once!
      slowMode = false;
      memory.project({ id: 'ametyping', name: 'AmeTyping', paths: [{ machine: 'pc-main', path: 'D:/ametyping' }] });
      memory.save({
        scope: 'project', owner: 'ametyping', tier: 'wiki',
        name: 'AmeTyping 视觉改动须真实渲染截图审阅',
        body: '触发场景：修改前端页面、按钮、卡片、CSS 样式、布局。\n- 用无头 Chrome 真实渲染截图审阅。',
      });
      memory.save({
        scope: 'global', owner: '', tier: 'wiki',
        name: '组会 PPT 制作与改版规则',
        body: '触发场景：制作或改版组会 PPT、幻灯片。\n- 改版不重排大纲、不动封面，另存新编号。',
      });

      const callsBeforeRuntime = prefetchCalls;
      for (const runtimeEnvelope of [
        '[AmeMesh 黑板通知 #374 | 项目：AmeTyping | 来自：worker-ui | 发给：你=主控会话 (node_1)]\n@主控会话 给看板记忆卡片加个筛选按钮，调一下 CSS 样式，并把专利权利要求书初稿和组会 PPT 幻灯片改完',
        '[AmeMesh Watchdog 提醒] 当前节点已空闲，请把专利权利要求书和组会 PPT 幻灯片的筛选按钮 CSS 样式用 mesh_report 交卷',
        '[AmeMesh 计算进程结束事件 | 项目：VVD | 机器：dell97]\n作业名称：专利权利要求书与组会 PPT 幻灯片\n退出码：0',
        '[AmeMesh 节点汇报 | 项目：AmeTyping | 来自：worker-1 -> master]\n汇报内容：已完成筛选按钮 CSS 样式与组会 PPT 幻灯片',
        '[AmeMesh 主控任务指令 | 项目：AmeTyping | 来自：master]\n具体指令：继续修改筛选按钮 CSS 样式与专利权利要求书',
        '[系统通知 · 独立模式已开启] 父课题「组会 PPT 与专利权利要求书」已切换为独立模式',
      ]) {
        const srvSkip = await memMcp.prefetch({ query: runtimeEnvelope }, { machine: 'pc-main', cwd: 'D:/ametyping' });
        assert.equal(srvSkip.skipped, true);
        assert.equal(srvSkip.reason, 'mesh-envelope');
        assert.equal(srvSkip.items.length, 0);

        const hookSkip = await runHookProcess('codex-hook.js', {
          hook_event_name: 'UserPromptSubmit',
          session_id: 'codex-mesh-runtime-skip',
          cwd: 'D:/ametyping',
          prompt: runtimeEnvelope,
        }, {
          env: hookEnv,
        });
        assert.equal(JSON.parse(hookSkip.stdout || '{}')?.hookSpecificOutput?.additionalContext, undefined, 'runtime AmeMesh envelope must inject zero additionalContext');
      }
      assert.equal(prefetchCalls, callsBeforeRuntime, 'runtime AmeMesh envelopes must make 0 bridge HTTP calls');

      // Initial Worker spawn contract ([AmeMesh 协同任务契约 | ...]) distills task assignment and prefetches once!
      const initialSpawnContract = [
        '[AmeMesh 协同任务契约 | 项目：AmeTyping UI 优化]',
        '- 主控节点：主控会话 (pc-main)',
        '- 节点身份标识（调用 mesh_board_post / mesh_send / mesh_run 时务必携带）：projectId="proj_1", nodeId="node_w1", role="worker"',
        '- 工作目录：D:/ametyping',
        '- 本阶段目标（Goal）：给看板记忆卡片加个筛选按钮，调一下 CSS 样式',
        '- 停机与检视边界：完成指定目标时用 mesh_report 交卷，遇到阻塞时发帖说明',
        '- 允许修改边界（Boundaries，严禁越界修改其他文件）：remote/public/js/apps/knowledge.js',
        '- 交卷协议：必须使用 mesh_report 按顺序回填 doneWhenStatus',
        '',
        '具体执行指令：',
        '请调整卡片顶部筛选按钮间距与悬停颜色。',
      ].join('\n');

      const spawnRes = await runHookProcess('codex-hook.js', {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'codex-mesh-initial-spawn-1',
        cwd: 'D:/ametyping',
        prompt: initialSpawnContract,
      }, {
        env: hookEnv,
      });
      const spawnJson = JSON.parse(spawnRes.stdout);
      assert.match(spawnJson.hookSpecificOutput.additionalContext, /视觉改动须真实渲染截图审阅/, 'initial spawn contract prefetches UI visual wiki');

      // Initial Cowork contract ([AmeMesh 轻量协同会话 (Cowork) | ...]) also prefetches once!
      const coworkContract = [
        '[AmeMesh 轻量协同会话 (Cowork) | 项目：周报协同]',
        '- 发起搭档：主控 (pc-main)',
        '- 协作目标（Goal）：明天导师例会要汇报进展，帮我改一版幻灯片',
        '',
        '具体执行指令：',
        '先列出大纲与新增图片清单。',
      ].join('\n');
      const coworkRes = await runHookProcess('agy-hook.js', {
        conversationId: 'agy-cowork-initial-1',
        hook_event_name: 'PreInvocation',
        invocationNum: 1,
        lastUserInput: `<USER_REQUEST>${coworkContract}</USER_REQUEST>`,
        cwd: 'C:/Users/TOP/Desktop',
      }, {
        args: ['PreInvocation'],
        env: hookEnv,
      });
      assert.match(JSON.parse(coworkRes.stdout).additionalContext || '', /组会 PPT 制作与改版规则/, 'initial Cowork contract prefetches PPT wiki');
    } finally {
      if (bridgeSrv) await new Promise((r) => bridgeSrv.close(r));
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});

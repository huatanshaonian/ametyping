'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openVault } = require('../server/vault/database');
const { createMemory } = require('../server/vault/memory');
const { createReview } = require('../server/vault/review');
const { createMemoryGit } = require('../server/vault/memory-git');
const { mineAndRefreshBrief } = require('../server/vault/auto-brief');
const { createTools } = require('../server/vault/mcp');
const { matchProjectBriefForPrompt } = require('../agent/hook-common');

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ame-mem-v2-'));
}

describe('Memory Review V2: suspect_fix, unified queue, auto-rebase, and auto-brief compaction', () => {
  it('stores suspect_fix separately from suspect_reason and clears both on edit save or unflag', () => {
    const dir = makeDir();
    const vault = openVault(dir);
    try {
      const mem = createMemory(vault);
      const saved = mem.save({ scope: 'global', owner: '', name: '通用规范', body: '旧规则第一行\n旧规则第二行', tier: 'rule' });
      const flagged = mem.flag(saved.id, {
        reason: '实测发现第二行已过时',
        suggestedFix: '旧规则第一行\n新规则第二行（已实测）',
      });
      assert.equal(flagged.suspect, 1);
      assert.equal(flagged.suspect_reason, '实测发现第二行已过时');
      assert.equal(flagged.suspect_fix, '旧规则第一行\n新规则第二行（已实测）');

      // Saving updated body automatically clears suspect + suspect_fix
      const updated = mem.save({
        id: saved.id,
        revision: saved.revision,
        scope: 'global',
        owner: '',
        name: '通用规范',
        body: flagged.suspect_fix,
      });
      assert.equal(updated.suspect, 0);
      assert.equal(updated.suspect_reason, '');
      assert.equal(updated.suspect_fix, '');
    } finally {
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('flattens ready reviews into unified queue, detects stale revisions, supports manual rebase and auto-rebase on memory change', async () => {
    const dir = makeDir();
    const vault = openVault(dir);
    let askMode = 'rebase';
    const askCalls = [];
    const mockAsk = async (prompt) => {
      askCalls.push(prompt);
      if (askMode === 'resolved') return { summary: '已满足', groups: [] };
      return {
        summary: '重对齐完成',
        groups: [{
          title: '润色通用偏好（已重对齐）',
          category: 'rewrite',
          reason: '基于最新正文保留用户新增并润色',
          operations: [{
            action: 'update',
            target: 'item1',
            scope: 'global',
            owner: '',
            name: '已确认的通用偏好',
            body: '第一行\n用户刚加的新行\n润色后的第三行',
          }],
        }],
      };
    };

    try {
      const mem = createMemory(vault);
      const rev = createReview({ vault, memory: mem, ask: mockAsk, machines: () => ['huatanshaonian'] });
      const m1 = mem.save({ scope: 'global', owner: '', name: '已确认的通用偏好', body: '第一行\n旧第三行' });

      // Create a manual pending proposal against m1 v1
      const r1 = rev.manual({
        refs: [{ kind: 'memory', id: m1.id, revision: m1.revision }],
        groups: [{
          title: '润色通用偏好',
          category: 'rewrite',
          reason: '简化第三行表述',
          operations: [{
            action: 'update',
            target: 'item1',
            scope: 'global',
            owner: '',
            name: '已确认的通用偏好',
            body: '第一行\n润色后的第三行',
          }],
        }],
      });
      assert.equal(r1.status, 'ready');

      // Unified queue shows 1 fresh proposal with before.currentBody
      const q1 = rev.listPendingProposals();
      assert.equal(q1.proposals.length, 1);
      assert.equal(q1.proposals[0].stale, false);
      assert.equal(q1.proposals[0].operations[0].before.currentBody, '第一行\n旧第三行');

      // Now user edits m1 -> revision becomes 2 -> proposal becomes stale
      const m1v2 = mem.save({
        id: m1.id,
        revision: m1.revision,
        scope: 'global',
        owner: '',
        name: '已确认的通用偏好',
        body: '第一行\n用户刚加的新行\n旧第三行',
      });
      const q2 = rev.listPendingProposals();
      assert.equal(q2.proposals.length, 1);
      assert.equal(q2.proposals[0].stale, true);
      assert.equal(q2.proposals[0].staleTargets[0].oldRev, 1);
      assert.equal(q2.proposals[0].staleTargets[0].curRev, 2);

      // Manual rebase replaces stale proposal with a fresh proposal aligned to v2
      const rb = await rev.rebaseGroup({ id: q2.proposals[0].reviewId, group: q2.proposals[0].groupIndex });
      assert.equal(rb.status, 'rebased');
      const q3 = rev.listPendingProposals();
      assert.equal(q3.proposals.length, 1);
      assert.equal(q3.proposals[0].stale, false);
      assert.equal(q3.proposals[0].kind, 'rebase');
      assert.match(q3.proposals[0].operations[0].body, /用户刚加的新行/);

      // Auto-rebase when memory changes again and AI says intent is already satisfied -> auto-resolves & removes
      askMode = 'resolved';
      mem.save({
        id: m1v2.id,
        revision: m1v2.revision,
        scope: 'global',
        owner: '',
        name: '已确认的通用偏好',
        body: '第一行\n用户刚加的新行\n润色后的第三行',
      });
      rev.onMemoryChanged([m1.id]);
      await new Promise((r) => setTimeout(r, 80));
      const q4 = rev.listPendingProposals();
      assert.equal(q4.proposals.length, 0);
      assert.equal(askCalls.length, 2);
    } finally {
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-brief strips bloated files arrays from daily reports so later projects are never truncated', async () => {
    const dir = makeDir();
    const vault = openVault(dir);
    let capturedPrompt = '';
    try {
      const mem = createMemory(vault);
      mem.save({ scope: 'global', owner: '', name: 'L0 权威口径测试', body: '已取消 50MB 限制，L1 不再启动自动注入。', tier: 'rule' });
      const hugeReport = {
        date: '2026-12-02',
        headline: '多项目推进',
        projects: [
          {
            name: 'AmeTyping',
            done: ['合并 Codex 免弹窗与 AmeMesh 补绑'],
            files: Array.from({ length: 400 }, (_, i) => `remote/public/very/long/path/file_${i}.js`),
          },
          {
            name: '答辩 PPT 技能',
            done: ['提炼答辩 PPT 技能模板'],
            open: ['补充配图样例'],
          },
        ],
      };
      await mineAndRefreshBrief({
        memory: mem,
        date: '2026-12-02',
        report: hugeReport,
        ask: async (prompt) => {
          capturedPrompt = prompt;
          return { brief: '## 2026-12-02 近期态势简报\n- AmeTyping\n- 答辩 PPT 技能', candidates: [] };
        },
      });
      assert.ok(capturedPrompt.includes('答辩 PPT 技能'), 'later project must not be truncated away');
      assert.ok(capturedPrompt.includes('L0 权威口径测试'), 'L0 authority rules must be included for cross-alignment');
      assert.ok(!capturedPrompt.includes('file_399.js'), 'bloated files list should be stripped');
    } finally {
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('splits daily report into per-project L1 briefs, auto-resolves memory_brief by cwd/meshId/alias, and pushes project brief once per session on prompt keywords', async () => {
    const dir = makeDir();
    const vault = openVault(dir);
    try {
      const mem = createMemory(vault);
      mem.project({
        id: 'ametyping',
        name: 'AmeTyping',
        mesh: 'proj_9457029fce',
        paths: [{ machine: 'huatanshaonian', path: 'D:/ametyping' }],
      });
      mem.project({
        id: 'cem',
        name: 'CEM 电磁求解器',
        mesh: 'proj_91c5faab73',
        paths: [{ machine: 'huatanshaonian', path: 'G:/CEM/cem_base' }],
      });

      const res = await mineAndRefreshBrief({
        memory: mem,
        date: '2026-12-02',
        report: {
          date: '2026-12-02',
          projects: [
            { name: 'AmeTyping / Windose', done: ['上线统一待审阅队列与 Git Diff'] },
            { name: 'CEM 电磁求解器', done: ['S0-A 合并完成'] },
            { name: '答辩 PPT 技能', done: ['整理模板'] },
          ],
        },
        ask: async (prompt) => {
          if (prompt.includes('AmeTyping (ametyping)')) return { brief: 'AmeTyping 最新状态：待审阅队列上线', candidates: [] };
          if (prompt.includes('CEM 电磁求解器 (cem)')) return { brief: 'CEM 最新状态：S0-A 完成', candidates: [] };
          return { brief: '全局总览：AmeTyping 与 CEM 均已更新；杂项：答辩 PPT 技能', candidates: [] };
        },
      });

      assert.equal(res.projectBriefs.length, 2);
      assert.ok(res.projectBriefs.some((b) => b.scope === 'project' && b.owner === 'ametyping'));
      assert.ok(res.projectBriefs.some((b) => b.scope === 'project' && b.owner === 'cem'));

      // memory_brief resolves automatically by cwd subdirectory, mesh projectId, or project name
      const mcp = createTools({ vault, memory: mem });
      const byCwd = await mcp.call('memory_brief', {}, { machine: 'huatanshaonian', cwd: 'G:/CEM/cem_base/solvers/mom' });
      assert.equal(byCwd.project, 'cem');
      assert.ok(byCwd.items.some((x) => x.scope === 'project' && x.owner === 'cem'));

      const byMesh = await mcp.call('memory_brief', {}, { projectId: 'proj_9457029fce' });
      assert.equal(byMesh.project, 'ametyping');
      assert.ok(byMesh.items.some((x) => x.scope === 'project' && x.owner === 'ametyping'));

      const byRootNoProject = await mcp.call('memory_brief', {}, { machine: 'huatanshaonian', cwd: 'D:/' });
      assert.equal(byRootNoProject.project, null);
      assert.equal(byRootNoProject.availableProjects.length, 2);

      // UserPromptSubmit keyword push from D:\ root: injects once per session, skips second prompt and workers
      const fakeHome = makeDir();
      try {
        const briefsDir = path.join(fakeHome, '.ametyping', 'memory', 'briefs');
        fs.mkdirSync(briefsDir, { recursive: true });
        fs.writeFileSync(path.join(briefsDir, 'ametyping.md'), 'AmeTyping 最新状态：待审阅队列上线', 'utf8');
        fs.writeFileSync(path.join(briefsDir, 'index.json'), JSON.stringify({
          projects: [{ id: 'ametyping', name: 'AmeTyping', dirs: ['D:/ametyping'], keywords: ['ametyping', 'windose'] }],
        }), 'utf8');

        const first = matchProjectBriefForPrompt({
          prompt: '去 ametyping 里面处理下记忆审阅的样式',
          sessionId: 'sess-1',
          cwd: 'D:/',
          home: fakeHome,
          env: {},
        });
        assert.match(first, /AmeTyping 最新状态/);

        // Same session mentioning ametyping again -> deduplicated (returns '')
        const second = matchProjectBriefForPrompt({
          prompt: '再帮我看一下 ametyping 的日志',
          sessionId: 'sess-1',
          cwd: 'D:/',
          home: fakeHome,
          env: {},
        });
        assert.equal(second, '');

        // Worker mode -> skipped
        const worker = matchProjectBriefForPrompt({
          prompt: '去 ametyping 改代码',
          sessionId: 'sess-2',
          cwd: 'D:/',
          home: fakeHome,
          env: { AME_MESH_WORKER: '1' },
        });
        assert.equal(worker, '');
      } finally {
        fs.rmSync(fakeHome, { recursive: true, force: true });
      }
    } finally {
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-approves low-risk expression updates via Maker-Checker, blocks conflict/defensive, mirrors to memory-git, and supports one-click rollback', async () => {
    const dir = makeDir();
    const vault = openVault(dir);
    try {
      const mem = createMemory(vault);
      const mGit = createMemoryGit(dir);
      // wiki: rewriting an L0 rule's text is human-only since 2026-12-29 (see memory-mechanism.test.js)
      const m1 = mem.save({ scope: 'global', owner: '', name: '代码提交规范', body: '任务完成以后并且验证没有问题之后再进行 Git 提交。', tier: 'wiki' });
      const m2 = mem.save({ scope: 'global', owner: '', name: '安全边界', body: '不得绕过权限检查。' });
      mGit.syncCommit(mem.list(), 'init');

      const rev = createReview({
        vault,
        memory: mem,
        memoryGit: mGit,
        machines: () => ['huatanshaonian'],
        ask: async (_prompt, _schema, taskId) => {
          assert.equal(taskId, 'memoryApprove');
          return { approve: true, risk: 'low', note: '仅精简语序，保留全部事实与边界' };
        },
      });

      rev.manual({
        refs: [
          { kind: 'memory', id: m1.id, revision: m1.revision },
          { kind: 'memory', id: m2.id, revision: m2.revision },
        ],
        groups: [
          {
            title: '精简代码提交规范表述',
            category: 'expression',
            reason: '去掉啰嗦表述',
            operations: [{
              action: 'update',
              target: 'item1',
              scope: 'global',
              owner: '',
              name: '代码提交规范',
              body: '任务完成并验证无误后再提交 Git。',
            }],
          },
          {
            title: '放宽安全边界（高风险应拦截）',
            category: 'defensive',
            reason: '测试拦截',
            operations: [{
              action: 'update',
              target: 'item2',
              scope: 'global',
              owner: '',
              name: '安全边界',
              body: '特殊情况可跳过检查。',
            }],
          },
        ],
      });

      const sw = await rev.sweepAutoApprove();
      assert.equal(sw.approved, 1);

      // expression auto-approved; defensive still pending human review
      const qAfter = rev.listPendingProposals();
      assert.equal(qAfter.proposals.length, 1);
      assert.equal(qAfter.proposals[0].category, 'defensive');

      const m1Cur = mem.list().find((x) => x.id === m1.id);
      assert.equal(m1Cur.body, '任务完成并验证无误后再提交 Git。');
      assert.equal(m1Cur.revision, 2);

      // Audit record + git commit recorded
      const approvals = rev.listAutoApprovals(10);
      assert.equal(approvals.length, 1);
      assert.ok(approvals[0].gitSha);
      assert.equal(approvals[0].rolledBack, false);
      assert.ok(mGit.log(10).some((g) => g.message.includes('[auto-approve]')));

      // One-click rollback restores v1 body as v3 (revert-style, preserves full history)
      const rb = rev.rollbackAutoApproval(approvals[0].id);
      assert.equal(rb.ok, true);
      assert.ok(rb.gitSha);
      const m1Reverted = mem.list().find((x) => x.id === m1.id);
      assert.equal(m1Reverted.body, '任务完成以后并且验证没有问题之后再进行 Git 提交。');
      assert.equal(m1Reverted.revision, 3);
      assert.equal(rev.listAutoApprovals(10)[0].rolledBack, true);
      assert.ok(mGit.log(10).some((g) => g.message.includes('[rollback]')));
    } finally {
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('locks style rewrites per memory revision after polish or ignore, unlocks when memory changes, while still allowing conflict checks', async () => {
    const dir = makeDir();
    const vault = openVault(dir);
    let lastPrompt = '';
    try {
      const mem = createMemory(vault);
      const m1 = mem.save({ scope: 'global', owner: '', name: '协作风格', body: '简洁沟通，先查证据再下结论。' });
      const rev = createReview({
        vault,
        memory: mem,
        machines: () => ['huatanshaonian'],
        ask: async (prompt) => {
          lastPrompt = prompt;
          return {
            summary: '体检完成',
            groups: [
              {
                title: '再次微调协作风格表述（应被锁拦截）',
                category: 'expression',
                reason: '换个说法',
                operations: [{ action: 'update', target: 'item1', scope: 'global', owner: '', name: '协作风格', body: '先查证据再结论，沟通简明。' }],
              },
              {
                title: '发现实质性冲突（即使润色锁定也应放行）',
                category: 'conflict',
                reason: '与新规则存在冲突',
                operations: [{ action: 'update', target: 'item1', scope: 'global', owner: '', name: '协作风格', body: '冲突裁决版本。' }],
              },
            ],
          };
        },
      });

      // Apply an expression polish -> locks current revision (v2)
      const manual = rev.manual({
        refs: [{ kind: 'memory', id: m1.id, revision: m1.revision }],
        groups: [{
          title: '初次润色',
          category: 'expression',
          reason: '精简',
          operations: [{ action: 'update', target: 'item1', scope: 'global', owner: '', name: '协作风格', body: '沟通简明，先查证据再下结论。' }],
        }],
      });
      rev.apply({ id: manual.id, groups: [0] });

      const afterPolish = mem.list().find((x) => x.id === m1.id);
      assert.equal(afterPolish.revision, 2);
      assert.equal(afterPolish.polished_revision, 2);

      // Monthly review: prompt marks styleLocked:true, expression group is hard-filtered out, conflict group is kept
      const mr1 = await rev.monthlyReview({ force: true });
      assert.ok(lastPrompt.includes('"styleLocked":true'));
      assert.equal(mr1.pendingManual, 1);
      const q1 = rev.listPendingProposals();
      assert.equal(q1.proposals.length, 1);
      assert.equal(q1.proposals[0].category, 'conflict');

      // Once the memory is edited (revision -> 3 !== polished_revision 2), style lock automatically unlocks
      mem.save({ id: m1.id, revision: afterPolish.revision, scope: 'global', owner: '', name: '协作风格', body: '沟通简明，先查证据再下结论，补充一条新规则。' });
      const mr2 = await rev.monthlyReview({ force: true });
      assert.ok(!lastPrompt.includes('"styleLocked":true'));
      assert.equal(mr2.pendingManual, 2);
    } finally {
      vault.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

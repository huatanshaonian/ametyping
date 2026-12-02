'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openVault } = require('../server/vault/database');
const { createMemory } = require('../server/vault/memory');
const { createReview } = require('../server/vault/review');
const { mineAndRefreshBrief } = require('../server/vault/auto-brief');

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
});

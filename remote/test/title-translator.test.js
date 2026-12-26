'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createTitleTranslator, needsTranslation } = require('../server/research/title-translator');
const { createClippyVoice } = require('../server/research/clippy-voice');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ame-title-tr-'));
}

describe('title-translator', () => {
  it('filters which titles need translation accurately', () => {
    assert.equal(needsTranslation('Add desktop pet agent session restore'), true);
    assert.equal(needsTranslation('Check HPC job interruption logs'), true);
    assert.equal(needsTranslation('CST文件数据'), false);
    assert.equal(needsTranslation('桌宠 Agent 会话恢复'), false);
    assert.equal(needsTranslation('0584da2f-2e47-49ef-9ab6-bd090f9c7259'), false);
    assert.equal(needsTranslation('D:\\ametyping\\app'), false);
    assert.equal(needsTranslation('main'), false);
  });

  it('batches, persists cache across reloads, deduplicates concurrent calls, and triggers onUpdate', async () => {
    const dir = tmpDir();
    let aiCalls = 0;
    const updates = [];
    const fakeAi = async ({ prompt }) => {
      aiCalls++;
      const list = JSON.parse(prompt);
      return {
        items: list.map((src) => ({
          src,
          zh: src.includes('HPC') ? '排查 HPC 作业中断日志' : '桌宠 Agent 会话恢复',
        })),
      };
    };

    const tr1 = createTitleTranslator({
      dataDir: dir,
      googleKey: { get: () => 'fake-key' },
      runAi: fakeAi,
      onUpdate: (m) => updates.push(m),
    });

    const input = ['Add desktop pet agent session restore', 'Check HPC job interruption logs', '已是中文标题'];
    const [r1, r2] = await Promise.all([tr1.translateMany(input), tr1.translateMany(input)]);
    assert.equal(aiCalls, 1, 'concurrent requests for same titles must share one AI call');
    assert.equal(r1.map['Add desktop pet agent session restore'], '桌宠 Agent 会话恢复');
    assert.equal(r2.map['Check HPC job interruption logs'], '排查 HPC 作业中断日志');
    assert.equal(r1.map['已是中文标题'], undefined);
    assert.equal(updates.length, 1);

    // Second instance reloads persisted cache from disk -> zero AI calls
    const tr2 = createTitleTranslator({
      dataDir: dir,
      googleKey: { get: () => 'fake-key' },
      runAi: fakeAi,
    });
    assert.equal(tr2.cachedOf('Add desktop pet agent session restore'), '桌宠 Agent 会话恢复');
    const r3 = await tr2.translateMany(['Add desktop pet agent session restore']);
    assert.equal(aiCalls, 1);
    assert.equal(r3.map['Add desktop pet agent session restore'], '桌宠 Agent 会话恢复');
  });

  it('routes clippy-voice op=translate_titles cleanly', async () => {
    const dir = tmpDir();
    const tr = createTitleTranslator({
      dataDir: dir,
      googleKey: { get: () => 'fake-key' },
      runAi: async ({ prompt }) => ({
        items: JSON.parse(prompt).map((src) => ({ src, zh: 'CFIE Alpha 参数分析' })),
      }),
    });
    const voice = createClippyVoice({
      dataDir: dir,
      googleKey: { get: () => 'fake-key' },
      titleTranslator: tr,
    });
    const out = await voice.handleVoice({
      op: 'translate_titles',
      titles: ['CFIE Alpha Parameter Analysis'],
    });
    assert.equal(out.ok, true);
    assert.equal(out.op, 'translate_titles');
    assert.equal(out.map['CFIE Alpha Parameter Analysis'], 'CFIE Alpha 参数分析');
  });
});

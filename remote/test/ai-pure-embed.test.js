'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const { callPureSpec, parsePureModelSpec, describePureSlot } = require('../server/ai/pure-api');
const { createAiSettings } = require('../server/ai/settings');
const { createDeepseekKey } = require('../server/ai/deepseek-api');
const { judgeL3Stall } = require('../server/mesh-auto-judge');
const { diagnoseSugonFailure } = require('../server/mesh-sugon-advisor');
const embedMod = require('../server/embed');

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ame-pure-embed-'));
}

test('1. parsePureModelSpec & createAiSettings persist clippy, l3Judge, hpcDiag and expose DeepSeek models', () => {
  const dir = mkTmp();
  try {
    const ds = createDeepseekKey({ dataDir: dir });
    assert.deepEqual(ds.set({ key: 'sk-ds-testkey123456', model: 'deepseek-chat', base: 'https://api.deepseek.com' }), { ok: true });
    const dsModels = ds.models();
    assert.ok(dsModels.some((m) => m.slug === 'deepseek:deepseek-chat' && m.provider === 'deepseek'));

    const settings = createAiSettings({ dataDir: dir, codexHome: dir, claudeHome: dir, deepseekAi: ds });
    settings.set({
      clippy: { model: 'deepseek:deepseek-chat' },
      l3Judge: { model: 'claude-api:claude-opus-5-5' },
      hpcDiag: { model: 'rule-only' },
    });
    const v = settings.view();
    assert.equal(v.clippy.model, 'deepseek:deepseek-chat');
    assert.equal(v.clippy.resolved, 'DeepSeek API · deepseek-chat');
    assert.equal(v.l3Judge.resolved, 'Claude API · claude-opus-5-5');
    assert.equal(v.hpcDiag.resolved, '仅确定性规则（不调用大模型）');
    assert.equal(parsePureModelSpec('api:nebula:claude-sonnet-5-5').provider, 'claude-alias');
    assert.equal(describePureSlot('l3Judge', ''), '自动快模型（Google Flash → Magpie → 规则兜底）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2. callPureSpec routes deepseek: and claude-api: over pure HTTP JSON without spawning CLIs', async () => {
  const dir = mkTmp();
  const mockSrv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.url === '/chat/completions') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
          id: 'ds-1',
          model: 'deepseek-chat',
          usage: { prompt_tokens: 10, completion_tokens: 8 },
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ verdict: 'CONTINUE', reason: 'DeepSeek 裁决继续', followupPrompt: '继续推进第2步' }) } }],
        }));
        return;
      }
      if (req.url === '/v1/messages') {
        res.setHeader('Content-Type', 'text/event-stream');
        const jsonOut = JSON.stringify({ category: '内存溢出 (OOM)', rootCause: 'Claude API 识别出峰值内存超限', suggestion: '改投 512G 节点' });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 12 } } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: jsonOut } })}\n\n`);
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 15 } })}\n\n`);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${mockSrv.address().port}`;
  try {
    fs.writeFileSync(path.join(dir, 'research-api.json'), JSON.stringify({
      key: 'sk-ds-local-test',
      base: baseUrl,
      model: 'deepseek-chat',
    }));
    fs.writeFileSync(path.join(dir, 'anthropic-api.json'), JSON.stringify({
      key: 'sk-ant-api03-testkey1234567890abcdef',
      setAt: Date.now(),
    }));
    fs.writeFileSync(path.join(dir, 'ai-settings.json'), JSON.stringify({
      l3Judge: { model: 'deepseek:deepseek-chat' },
      hpcDiag: { model: 'rule-only' },
    }));

    // judgeL3Stall honors ai-settings.json l3Judge -> DeepSeek API
    const jRes = await judgeL3Stall({
      project: { name: 'CEM', tasks: [{ id: 't1', title: 'step1', status: 'in_progress' }] },
      masterLastOutput: 'step1 halfway',
      autoJudgeCount: 0,
      maxAutoJudge: 5,
      dataDir: dir,
    });
    assert.equal(jRes.viaLlm, true);
    assert.equal(jRes.provider, 'DeepSeek API');
    assert.equal(jRes.verdict, 'CONTINUE');
    assert.equal(jRes.reason, 'DeepSeek 裁决继续');

    // diagnoseSugonFailure honors rule-only without hitting network
    const dRule = await diagnoseSugonFailure({
      alert: { state: 'OUT_OF_MEMORY', slurmJobId: '991', logTail: 'oom-kill' },
      dataDir: dir,
    });
    assert.equal(dRule.viaLlm, false);
    assert.equal(dRule.provider, 'rule-only');
    assert.match(dRule.category, /OOM/);

    // Direct callPureSpec over Claude API SSE
    const cRes = await callPureSpec({
      spec: 'claude-api:claude-sonnet-5-5',
      dataDir: dir,
      apiBase: baseUrl,
      prompt: 'diagnose',
      schema: {
        type: 'object',
        properties: { category: { type: 'string' }, rootCause: { type: 'string' }, suggestion: { type: 'string' } },
        required: ['category', 'rootCause', 'suggestion'],
      },
    });
    assert.equal(cRes.provider, 'Claude API');
    assert.equal(cRes.data.rootCause, 'Claude API 识别出峰值内存超限');
  } finally {
    mockSrv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. embedMod.openManaged hot-reloads, masks API key, and rebuilds cleanly without restart', async () => {
  const dir = mkTmp();
  const embedSrv = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/health') return res.end(JSON.stringify({ status: 'ok' }));
    if (req.url === '/v1/embeddings') {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        const j = JSON.parse(b || '{}');
        const arr = Array.isArray(j.input) ? j.input : [j.input];
        res.end(JSON.stringify({ data: arr.map((_, index) => ({ index, embedding: new Array(128).fill(0.25) })) }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => embedSrv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${embedSrv.address().port}`;
  let mgr = null;
  try {
    mgr = embedMod.openManaged({ cfg: null, dataDir: dir });
    assert.equal(mgr.enabled, false);
    assert.equal((await mgr.status()).enabled, false);

    const r1 = mgr.configure({ enabled: true, url, model: 'Qwen3-Embedding-4B', dims: 128, every: '5m', key: 'sk-secret-embed-4321' });
    assert.equal(r1.ok, true);
    assert.equal(mgr.enabled, true);

    const view = await mgr.configView({ check: true });
    assert.equal(view.enabled, true);
    assert.equal(view.hasKey, true);
    assert.equal(view.tail, '4321');
    assert.ok(!JSON.stringify(view).includes('sk-secret-embed-4321'));
    assert.equal(view.service.ok, true);

    assert.equal(mgr.configure({ rebuild: true }).ok, true);
    assert.equal(mgr.enabled, true);

    assert.equal(mgr.configure({ remove: true }).ok, true);
    assert.equal(mgr.enabled, false);
  } finally {
    if (mgr) mgr.close();
    embedSrv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

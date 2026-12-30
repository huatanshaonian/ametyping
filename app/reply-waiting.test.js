'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { isWaitingForUserReply } = require('./reply-waiting');
const hookRelay = require('../hook-relay');
const agyHook = require('../agy-hook');
const codexHook = require('../codex-hook');
const { createSessions } = require('../headless/sessions');

describe('reply-waiting multi-paragraph detector & CLI hook integration', () => {
  it('does NOT false-positive on user real-world report with deferred "等你决定" + scheduled 19:38 follow-up', () => {
    const sample = [
      'PPT 停在同步盘的 -3 版，不再改了。ppt-rev 已归档，窗口也关了。',
      '',
      '接下来回到程序开发和算例：',
      '',
      '正在进行',
      '- MoM 网格②还剩 10.5、12、15.5、20 GHz 四个点，在本机跑，约 40 分钟。Colab 上的网格② 9.5 GHz 是交叉核对用的，快算完了。',
      '- 全部算完后，mom-diag-r2 汇总出 2–20 GHz 的 MoM 结果，同时给出和 FEKO 10 个点的对比（≤10 GHz、>10 GHz 分开统计），并更新报告 §5.1。',
      '',
      '等你决定',
      '1. datacat 存档方案：网格②算完后我拿方案来和你讨论。',
      '2. 代码合并：本地分支 mom_aca_pmc 有三个提交（ACA 加对称面、Loop-Star 预条件、GPU 半域稠密组装，外加近场漏项修复），都已验收，还没推送。GPU 半域组装把单点组装时间从约 46 分钟降到约 1 分钟，值得合入主线。合并前需要先在 dell97 上跑完整验收门，dell97 空出来以前先不动。',
      '3. 多卡 FDTD：分支 fdtd_multigpu 逻辑已验证，等 dell97 双卡有空时做实测。合并前还要把 2380 行的 multigpu.py 拆开。',
      '',
      '19:38 我会核对 MoM 结果，然后把存档方案和合并计划一起带过来。',
    ].join('\n');
    assert.equal(isWaitingForUserReply(sample), false);

    // Even without the 19:38 tail, every item under "等你决定" has an explicit future deferral condition
    const withoutTail = sample.replace(/\n\n19:38[\s\S]*$/, '');
    assert.equal(isWaitingForUserReply(withoutTail), false);
  });

  it('does NOT trigger on polite sign-offs, self-driven background waits, or ? inside code/URLs', () => {
    assert.equal(isWaitingForUserReply('已经排查完毕，需要我帮忙排查哪条出口对 Kiro 长连接最稳的话，告诉我即可。'), false);
    assert.equal(isWaitingForUserReply('已登记 2 小时巡检定时器，继续静默等待后续事件唤醒。'), false);
    assert.equal(isWaitingForUserReply('Done! Let me know if you need anything else.'), false);
    assert.equal(isWaitingForUserReply('修改完成，链接见 https://example.com/a?foo=1&bar=2\n```js\nconst x = a ? b : c;\n```\n全部测试通过。'), false);
    assert.equal(isWaitingForUserReply('你看按方案 A 还是方案 B？', { bgWaiting: true }), false);
  });

  it('detects immediate questions, confirmation requests without ?, and mid-reply decision sections', () => {
    assert.equal(isWaitingForUserReply('有两个方案：\n1. 方案 A：保留原样\n2. 方案 B：自动关闭\n你看选哪个？'), true);
    assert.equal(isWaitingForUserReply('以上是根因分析和改动计划，你确认后我再动手修改。'), true);
    assert.equal(isWaitingForUserReply('等你决定\n1. 端口是否改成 3941\n2. 是否同步推送到远端'), true);
    assert.equal(isWaitingForUserReply('是否现在把 mom_aca_pmc 合并进主线？\n\n（另外本地单测已全部跑通）'), true);
    assert.equal(isWaitingForUserReply('I found two options. Should I proceed with option A or option B?'), true);
  });

  it('maps Stop with waiting question to waiting (replyWaiting) across Claude, AGY, and Codex hooks', () => {
    // Claude Code
    assert.equal(hookRelay.mapEvent({
      hook_event_name: 'Stop',
      last_assistant_message: '方案已整理好，你看按方案 A 还是方案 B？',
    }), 'waiting');
    assert.equal(hookRelay.mapEvent({
      hook_event_name: 'Stop',
      last_assistant_message: '代码已改完并全部通过测试。',
    }), 'done');
    assert.equal(hookRelay.mapEvent({
      hook_event_name: 'PreToolUse',
      tool_name: 'AskUserQuestion',
    }), 'waiting');
    assert.deepEqual(hookRelay.classifyNotification({
      notification_type: 'elicitation_dialog',
      message: 'Waiting for answer',
    }), { event: 'waiting', asking: true });

    // AGY
    const agyWait = agyHook.handleEvent({
      conversationId: 'c1',
      finalModelOutput: '以上是改动方案，你确认后我再开工。',
    }, 'Stop');
    assert.equal(agyWait.endpoint, '/event/waiting');
    assert.equal(agyWait.payload.asking, false);
    assert.equal(agyWait.payload.replyWaiting, true);

    const agyDone = agyHook.handleEvent({
      conversationId: 'c1',
      finalModelOutput: '已完成全部单测验证。',
    }, 'Stop');
    assert.equal(agyDone.endpoint, '/event/done');

    // Codex
    const cxAsk = codexHook.mapHook({
      session_id: 's-codex',
      hook_event_name: 'PreToolUse',
      tool_name: 'request_user_input',
    });
    assert.equal(cxAsk.route, '/event/waiting');
    assert.equal(cxAsk.body.asking, true);

    const cxWait = codexHook.mapHook({
      session_id: 's-codex',
      hook_event_name: 'Stop',
      last_assistant_message: '需要你确认是否现在推送到远端？',
    });
    assert.equal(cxWait.route, '/event/waiting');
    assert.equal(cxWait.body.asking, false);
    assert.equal(cxWait.body.replyWaiting, true);
  });

  it('session state preserves replyWaiting across idle_prompt/session.idle and expiry, clears on next user message', () => {
    const sess = createSessions();
    sess.event('waiting', { session: 's1', asking: false, replyWaiting: true, eventAt: 1000, text: '等你回复：选哪个方案？' });
    const s = sess.map.get('s1');
    assert.equal(s.state, 'waiting');
    assert.equal(s.asking, false);
    assert.equal(s.replyWaiting, true);

    // Subsequent Claude idle_prompt Notification or OpenCode session.idle must NOT wipe replyWaiting
    sess.event('idle', { session: 's1', hookEvent: 'Notification', forceIdle: true, eventAt: 2000, text: '在等你回复～' });
    assert.equal(s.state, 'waiting');
    assert.equal(s.replyWaiting, true);

    sess.event('idle', { session: 's1', hookEvent: 'session.idle', forceIdle: true, eventAt: 3000 });
    assert.equal(s.state, 'waiting');
    assert.equal(s.replyWaiting, true);

    // 20 minutes later: expire() must NOT clear replyWaiting
    s.last = Date.now() - 20 * 60e3;
    sess.expire();
    assert.equal(s.state, 'waiting');
    assert.equal(s.replyWaiting, true);

    // Next user prompt clears replyWaiting immediately
    sess.event('message', { session: 's1', eventAt: 4000, text: '收到：选方案 A' });
    assert.equal(s.state, 'message');
    assert.equal(s.replyWaiting, false);
  });
});

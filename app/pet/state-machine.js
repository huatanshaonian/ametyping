(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PetStateMachine = factory();
})(typeof globalThis !== 'undefined' ? globalThis : window, function () {
  'use strict';

  const DRINK_CATALOG = {
    bottle_water: { name: '纯净水', delta: -100, line: '清醒一下…哼，真扫兴呢 Darling。' },
    bottle_hellmouth: { name: '地狱之口', delta: 16, line: '来一杯地狱之口，干杯 Darling♪' },
    bottle_hellquila: { name: '地狱龙舌兰', delta: 20, line: '一口闷掉才够味！' },
    bottle_belphemead: { name: '怠惰蜂蜜酒', delta: 22, line: '甜甜的…让人想赖在你桌面不走呢。' },
    bottle_asmoretto: { name: '色欲杏仁酒', delta: 24, line: 'Darling，今晚可别想早睡哦♥' },
    bottle_mamontreau: { name: '贪婪橙酒', delta: 24, line: '把你的注意力全都交给我吧♪' },
    bottle_leviavit: { name: '嫉妒生命水', delta: 26, line: '你刚才在看别的窗口吗？' },
    bottle_beelzebourbon: { name: '暴食波本', delta: 28, line: '再来一杯！根本不够喝！' },
    bottle_lucifabsinthe: { name: '傲慢苦艾酒', delta: 30, line: '能陪我喝到最后的只有你哦。' },
    bottle_satavodka: { name: '暴怒伏特加', delta: 34, line: '烈到烧喉咙…哈哈，好爽！' },
    bottle_astarquila: { name: '阿斯塔龙舌兰', delta: 36, line: '这一杯可是赌上灵魂的！' },
    bottle_hellspiritus: { name: '地狱生命之水', delta: 45, line: '96度直冲天灵盖——要晕啦！' },
  };

  const SLEEP_IDLE_MS = 20 * 60 * 1000;
  const POKE_WINDOW_MS = 3000;
  const POKE_THRESHOLD = 5;

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function drunkTierOf(drunk) {
    if (drunk >= 80) return 'C';
    if (drunk >= 40) return 'B';
    return 'A';
  }

  function createStateMachine(opts = {}) {
    const rand = typeof opts.random === 'function' ? opts.random : Math.random;
    const onDrunkChange = typeof opts.onDrunkChange === 'function' ? opts.onDrunkChange : () => {};
    let manifest = opts.manifest || null;

    const state = {
      host: 'welcome',          // welcome | idle | thinking | waiting | done | done-partial
      drunk: clamp(Number(opts.drunk) || 0, 0, 100),
      dragging: false,
      sleeping: false,
      panel: { collapsed: false, unread: 0, waiting: false, n: 0 },
      lastActiveAt: opts.now || Date.now(),
      thinkingSince: 0,
      idleVariantIdx: 0,
      nextIdleSwitchAt: (opts.now || Date.now()) + 7000,
      override: null,           // { animId, loop, until, kind, nextQueue, audioEvent }
      overlay: null,            // { animId, until }
      bubble: null,             // { text, until }
      pokes: [],
      pendingPukeReset: false,
      pendingSouls: 0,
      soulsCollected: 0,
    };

    function bindings() {
      return (manifest && manifest.bindings) || {};
    }

    function hasAnim(id) {
      return Boolean(id && manifest && manifest.anims && manifest.anims[id]);
    }

    function pickList(key, fallback = []) {
      const val = bindings()[key];
      const list = Array.isArray(val) ? val : (val ? [val] : fallback);
      const valid = list.filter(hasAnim);
      return valid.length ? valid : list;
    }

    function pickOne(key, idx) {
      const list = pickList(key);
      if (!list.length) return '';
      if (typeof idx === 'number') return list[idx % list.length];
      return list[Math.floor(rand() * list.length)];
    }

    function animDuration(id, fallbackMs = 1500) {
      const a = manifest && manifest.anims && manifest.anims[id];
      return a && a.durationMs > 100 ? a.durationMs : fallbackMs;
    }

    function setBubble(text, now, ms = 3600) {
      if (!text) return;
      state.bubble = { text: String(text), until: now + ms };
    }

    function setOverride(animId, now, { durationMs, loop = false, kind = 'temp', audioEvent = '', queue = [] } = {}) {
      const dur = durationMs || animDuration(animId, 1600);
      state.override = { animId, loop, until: now + dur, kind, audioEvent, queue };
    }

    function setManifest(m) {
      manifest = m || null;
    }

    function setDrunk(v, emit = true) {
      const next = clamp(Math.round(Number(v) || 0), 0, 100);
      if (next !== state.drunk) {
        state.drunk = next;
        if (emit) onDrunkChange(next);
      }
      return state.drunk;
    }

    function startWelcome(now = Date.now()) {
      const welcomeAnim = pickOne('welcome', 0) || 'bow';
      state.host = 'idle';
      state.lastActiveAt = now;
      state.sleeping = false;
      setOverride(welcomeAnim, now, { durationMs: animDuration(welcomeAnim, 1500), kind: 'welcome', audioEvent: 'welcome' });
      setBubble('欢迎回来，Darling♪ 今晚也陪我喝一杯吗？', now, 4000);
      return { audioEvent: 'welcome' };
    }

    function onClaude(event, now = Date.now()) {
      state.lastActiveAt = now;
      state.sleeping = false;
      const ev = String(event || 'idle');

      if (ev === 'thinking' || ev === 'reading' || ev === 'message') {
        const wasThinking = state.host === 'thinking';
        state.host = 'thinking';
        if (!wasThinking) {
          state.thinkingSince = now;
          const opener = pickOne('thinking', 0);
          if (opener === 'shuffle_b') {
            setOverride(opener, now, { durationMs: animDuration(opener, 1000), kind: 'shuffle', audioEvent: 'shuffle' });
            return { audioEvent: 'shuffle' };
          }
        }
        return { audioEvent: '' };
      }

      if (ev === 'waiting') {
        state.host = 'waiting';
        state.override = null;
        setBubble('Darling，轮到你签契约啦！', now, 4200);
        return { audioEvent: 'proposal' };
      }

      if (ev === 'approved') {
        const aid = pickOne('approved');
        setOverride(aid || 'cheers_a', now, { durationMs: Math.max(1400, animDuration(aid, 1400)), kind: 'approved', audioEvent: 'accept' });
        setBubble('好耶，就该这样听话嘛 Darling♥', now, 2800);
        if (state.host === 'waiting') state.host = 'thinking';
        return { audioEvent: 'accept' };
      }

      if (ev === 'denied') {
        const aid = pickOne('denied');
        setOverride(aid || 'standby_a_10', now, { durationMs: 2200, loop: true, kind: 'denied', audioEvent: 'reject' });
        setBubble('诶……居然拒绝我吗，Darling？', now, 3000);
        if (state.host === 'waiting') state.host = 'idle';
        return { audioEvent: 'reject' };
      }

      if (ev === 'done') {
        state.host = 'idle';
        state.thinkingSince = 0;
        const aid = pickOne('done');
        setOverride(aid || 'victory_b', now, { durationMs: 3400, loop: true, kind: 'done', audioEvent: 'victory' });
        setBubble('搞定啦！干杯庆祝一下吧 Darling♪', now, 3800);
        return { audioEvent: 'victory', burst: 'celebrate' };
      }

      if (ev === 'done-partial') {
        state.host = 'idle';
        const aid = pickOne('donePartial');
        setOverride(aid || 'result_a_02', now, { durationMs: 2400, kind: 'done-partial', audioEvent: 'cheers' });
        setBubble('先完成一小段啦，还有别的在忙呢。', now, 3000);
        return { audioEvent: 'cheers' };
      }

      // idle / error / paused fallback
      state.host = 'idle';
      state.thinkingSince = 0;
      return { audioEvent: '' };
    }

    function onPanel(panelState) {
      if (!panelState || typeof panelState !== 'object') return;
      state.panel = {
        collapsed: !!panelState.collapsed,
        unread: Math.max(0, Number(panelState.unread) || 0),
        waiting: !!panelState.waiting,
        n: Math.max(0, Number(panelState.n) || 0),
      };
    }

    function setDragging(isDragging, now = Date.now()) {
      state.dragging = !!isDragging;
      if (isDragging) {
        state.lastActiveAt = now;
        state.sleeping = false;
      }
    }

    function feedDrink(bottleId, now = Date.now()) {
      const drink = DRINK_CATALOG[bottleId] || { name: '地狱特调', delta: 22, line: '干杯，Darling♪' };
      state.lastActiveAt = now;
      state.sleeping = false;

      if (drink.delta < 0) {
        setDrunk(0);
        const aid = pickOne('drinkA', 0) || 'cheers_a';
        setOverride(aid, now, { durationMs: animDuration(aid, 1200), kind: 'water', audioEvent: 'cheers' });
        setBubble(drink.line, now, 3200);
        return { audioEvent: 'cheers', puke: false, drunk: state.drunk };
      }

      const prevTier = drunkTierOf(state.drunk);
      const nextDrunk = setDrunk(state.drunk + drink.delta);
      setBubble(drink.line, now, 3600);

      if (nextDrunk >= 100) {
        const pukeSeq = pickList('puke');
        const first = pukeSeq[0] || 'puke_04';
        const rest = pukeSeq.slice(1).map((id) => ({ animId: id, durationMs: animDuration(id, 1800), kind: 'puke' }));
        state.pendingPukeReset = true;
        state.pendingSouls = 4;
        setOverride(first, now, { durationMs: animDuration(first, 2000), kind: 'puke', audioEvent: 'puke', queue: rest });
        setBubble('呜呃——喝太多了，灵魂要溢出来啦！！', now, 4500);
        return { audioEvent: 'puke', puke: true, burst: 'puke', drunk: state.drunk };
      }

      const tierKey = prevTier === 'C' ? 'drinkC' : prevTier === 'B' ? 'drinkB' : 'drinkA';
      const seq = pickList(tierKey);
      const cheersId = seq[0] || 'cheers_a';
      const drinkId = seq[1] || seq[0] || 'drink_a_01';
      const q = drinkId !== cheersId ? [{ animId: drinkId, durationMs: animDuration(drinkId, 2400), kind: 'drink', audioEvent: 'drink' }] : [];
      setOverride(cheersId, now, { durationMs: animDuration(cheersId, 1300), kind: 'cheers', audioEvent: 'cheers', queue: q });
      return { audioEvent: 'cheers', puke: false, drunk: state.drunk };
    }

    function triggerCoinToss(now = Date.now()) {
      state.lastActiveAt = now;
      state.sleeping = false;
      const yes = rand() >= 0.5;
      const overlayId = pickOne('coinToss', 0) || 'player_coin_toss';
      state.overlay = { animId: overlayId, until: now + Math.max(1300, animDuration(overlayId, 1300)) };
      setBubble(yes ? '硬币结果：YES — 放手去做吧 Darling！' : '硬币结果：NO — 要不再想想看？', now, 4200);
      return { yes, audioEvent: 'coin', overlayAnimId: overlayId };
    }

    function onClick(now = Date.now()) {
      state.lastActiveAt = now;
      state.sleeping = false;
      state.pokes = state.pokes.filter((t) => now - t <= POKE_WINDOW_MS);
      state.pokes.push(now);

      if (state.pokes.length >= POKE_THRESHOLD) {
        state.pokes = [];
        const aid = pickOne('denied', 0) || 'standby_a_10';
        setOverride(aid, now, { durationMs: 2600, loop: true, kind: 'annoyed', audioEvent: 'reject' });
        setBubble('喂……再戳我就要灌醉你咯，Darling。', now, 3200);
        return { audioEvent: 'reject', annoyed: true };
      }

      const tier = drunkTierOf(state.drunk);
      const poolKey = tier === 'C' ? 'idleC' : tier === 'B' ? 'idleB' : 'idleA';
      const aid = pickOne(poolKey);
      setOverride(aid || 'standby_a_15', now, { durationMs: 2000, loop: true, kind: 'poke', audioEvent: 'chat' });
      const lines = [
        '叫我吗，Darling？',
        '今天也要记得喝水哦（或者喝酒）♪',
        '右键托盘可以请我喝一杯哦~',
        '别光顾着写代码，陪我聊两句嘛。',
      ];
      setBubble(lines[Math.floor(rand() * lines.length)], now, 2800);
      return { audioEvent: 'chat', annoyed: false };
    }

    function collectSoul(now = Date.now()) {
      state.soulsCollected += 1;
      setBubble(`收集到 1 团魂火！（累计 ${state.soulsCollected} 团）`, now, 2200);
      return { audioEvent: 'accept', total: state.soulsCollected };
    }

    function tick(now = Date.now(), hourFloat = null) {
      let triggeredAudio = '';
      if (state.bubble && now >= state.bubble.until) state.bubble = null;
      if (state.overlay && now >= state.overlay.until) state.overlay = null;

      if (state.override && now >= state.override.until) {
        const q = state.override.queue || [];
        if (q.length) {
          const next = q[0];
          triggeredAudio = next.audioEvent || '';
          setOverride(next.animId, now, {
            durationMs: next.durationMs,
            loop: !!next.loop,
            kind: next.kind || 'temp',
            audioEvent: next.audioEvent || '',
            queue: q.slice(1),
          });
        } else {
          const wasPuke = state.override.kind === 'puke';
          state.override = null;
          if (wasPuke && state.pendingPukeReset) {
            state.pendingPukeReset = false;
            setDrunk(0);
          }
        }
      }

      // Auto sleep when idle long enough or late night (00:30 ~ 05:00)
      const h = typeof hourFloat === 'number' ? hourFloat : (new Date(now).getHours() + new Date(now).getMinutes() / 60);
      const isLateNight = h >= 0.5 && h < 5.0;
      if (state.host === 'idle' && !state.dragging && !state.override) {
        if (now - state.lastActiveAt >= SLEEP_IDLE_MS || (isLateNight && now - state.lastActiveAt >= 60 * 1000)) {
          state.sleeping = true;
        }
      }

      if (now >= state.nextIdleSwitchAt) {
        const tier = drunkTierOf(state.drunk);
        const key = tier === 'C' ? 'idleC' : tier === 'B' ? 'idleB' : 'idleA';
        const list = pickList(key);
        if (list.length > 1) {
          state.idleVariantIdx = rand() < 0.45 ? 0 : Math.floor(rand() * list.length);
        }
        state.nextIdleSwitchAt = now + 6000 + Math.floor(rand() * 6000);
      }

      return { audioEvent: triggeredAudio };
    }

    function resolveVisual(now = Date.now()) {
      const tier = drunkTierOf(state.drunk);
      let animId = '';
      let loop = true;
      let moodTag = state.host;
      let badgeKind = '';
      let spiritTier = 0;

      if (state.dragging) {
        animId = pickOne('drag', 0) || 'standby_a_14';
        loop = true;
        moodTag = 'drag';
      } else if (state.override) {
        animId = state.override.animId;
        loop = !!state.override.loop;
        moodTag = state.override.kind;
      } else if (state.host === 'waiting') {
        const waitIdx = tier === 'C' ? 2 : tier === 'B' ? 1 : 0;
        animId = pickOne('waiting', waitIdx) || 'proposal_a';
        loop = true;
        moodTag = 'waiting';
        badgeKind = 'waiting';
      } else if (state.host === 'thinking') {
        const elapsedSec = state.thinkingSince ? Math.max(0, (now - state.thinkingSince) / 1000) : 0;
        spiritTier = clamp(1 + Math.floor(elapsedSec / 18), 1, 7);
        const thinkList = pickList('thinking').filter((id) => id !== 'shuffle_b');
        animId = thinkList.length ? thinkList[Math.floor(elapsedSec / 12) % thinkList.length] : 'standby_b_01';
        loop = true;
        moodTag = 'thinking';
      } else if (state.sleeping) {
        animId = pickOne('sleep', 0) || 'standby_c_07';
        loop = true;
        moodTag = 'sleep';
      } else {
        const key = tier === 'C' ? 'idleC' : tier === 'B' ? 'idleB' : 'idleA';
        animId = pickOne(key, state.idleVariantIdx) || 'standby_a_blink';
        loop = true;
        moodTag = `idle_${tier.toLowerCase()}`;
      }

      if (state.panel.waiting) badgeKind = 'waiting';
      else if (state.panel.unread > 0) badgeKind = 'unread';

      const pendingSouls = state.pendingSouls;
      state.pendingSouls = 0;

      return {
        animId,
        loop,
        overlayAnimId: state.overlay ? state.overlay.animId : '',
        moodTag,
        drunk: state.drunk,
        drunkTier: tier,
        spiritTier,
        badgeKind,
        isSleeping: state.sleeping,
        bubbleText: state.bubble ? state.bubble.text : '',
        spawnSouls: pendingSouls,
        panel: state.panel,
      };
    }

    return {
      DRINK_CATALOG,
      state,
      setManifest,
      setDrunk,
      startWelcome,
      onClaude,
      onPanel,
      setDragging,
      feedDrink,
      triggerCoinToss,
      onClick,
      collectSoul,
      tick,
      resolveVisual,
    };
  }

  return { createStateMachine, DRINK_CATALOG, drunkTierOf };
});

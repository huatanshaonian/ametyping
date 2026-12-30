(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PetStateMachine = factory();
})(typeof globalThis !== 'undefined' ? globalThis : window, function () {
  'use strict';

  // Official Simplified-Chinese names from DA_LocalizeTextData_Drink, with balanced drunk deltas.
  // strong: true plays the game's Drink.Strong animation (drink_*_02); false plays Drink.Weak (drink_*_01).
  const DRINK_CATALOG = {
    bottle_water: { name: '水', delta: -100, strong: false, line: '清醒一下…哼，真扫兴呢，Darling。' },
    bottle_hellmouth: { name: '地狱味美思', delta: 14, strong: false, line: '来一杯地狱味美思，干杯♪' },
    bottle_hellquila: { name: '地狱龙舌兰', delta: 18, strong: false, line: '一口闷掉才够味！' },
    bottle_belphemead: { name: '贝尔芬格蜂蜜酒', delta: 20, strong: false, line: '甜甜的…让人想赖在你桌面不走呢。' },
    bottle_asmoretto: { name: '阿斯莫德杏仁酒', delta: 22, strong: false, line: 'Darling，今晚可别想早睡哦♥' },
    bottle_mamontreau: { name: '玛门君度', delta: 22, strong: false, line: '把你的注意力全都交给我吧♪' },
    bottle_leviavit: { name: '利维坦阿夸维特', delta: 24, strong: false, line: '你刚才在看别的窗口吗？' },
    bottle_beelzebourbon: { name: '别西卜波本', delta: 28, strong: true, line: '再来一杯！根本不够喝！' },
    bottle_lucifabsinthe: { name: '路西法苦艾酒', delta: 30, strong: true, line: '能陪我喝到最后的只有你哦。' },
    bottle_satavodka: { name: '撒旦伏特加', delta: 34, strong: true, line: '烈到烧喉咙…哈哈，好爽！' },
    bottle_astarquila: { name: '阿斯塔龙舌兰', delta: 36, strong: true, line: '这一杯可是赌上灵魂的！' },
    bottle_hellspiritus: { name: '地狱生命之水', delta: 45, strong: true, line: '96度直冲天灵盖——要晕啦！' },
  };

  // Balanced shot roulette alcohol gain (1° / 3° / 9°): 4-6 rounds per session instead of 2-shot bust.
  const SHOT_DRUNK_GAIN = { 1: 6, 3: 14, 9: 24 };

  // Three keys map directly to the three tavern persona modes (matching game's Level 1-3 vs Level 4).
  const KEY_TO_PERSONA = { key_silver: 'normal', key_gold: 'auto', key_goddess: 'yami' };
  const PERSONA_TO_KEY = { normal: 'key_silver', auto: 'key_gold', yami: 'key_goddess' };

  const NIGHT_DOZE_MS = 5 * 60 * 1000;           // 5 min late-night idle -> nodding doze (sleep[0])
  const NIGHT_DEEP_SLEEP_MS = 12 * 60 * 1000;    // 12 min late-night idle (or drunk >=50) -> table nap (sleep[1])
  const DAY_NAP_IDLE_MS = 15 * 60 * 1000;        // 15 min daytime idle enables occasional short nap
  const POKE_WINDOW_MS = 3000;
  const POKE_THRESHOLD = 5;
  const WORK_DRUNK_STEP_MS = 3 * 60 * 1000;      // +1 drunk per 3 min continuous work activity
  const LATE_WORK_DRUNK_STEP_MS = 2 * 60 * 1000; // +1 drunk per 2 min after 23:00 or before 05:00
  const REST_SOBER_IDLE_SEC = 300;               // start fast sobering after 5 min away from keyboard
  const REST_SOBER_STEP_MS = 60 * 1000;          // -3 drunk per rest minute
  const RELAX_SOBER_STEP_MS = 2 * 60 * 1000;     // -1 drunk per 2 min relax/game-warmup activity
  const GAME_WARMUP_MS = 40 * 60 * 1000;         // first 40 min gaming de-stresses; >40 min adds fatigue
  const GAME_COOLDOWN_MS = 10 * 60 * 1000;       // 10 min away/relax resets continuous gaming streak

  // Autonomous self-talk cadence profiles (off / low / normal / high)
  const AUTO_VOICE_PROFILES = {
    off:    { minMs: 85_000,  spanMs: 90_000,  murmurW: 0,  musicVoiceProb: 0,    selfDrinkVoice: false },
    low:    { minMs: 160_000, spanMs: 120_000, murmurW: 16, musicVoiceProb: 0.25, selfDrinkVoice: true },
    normal: { minMs: 55_000,  spanMs: 70_000,  murmurW: 22, musicVoiceProb: 0.45, selfDrinkVoice: true },
    high:   { minMs: 25_000,  spanMs: 30_000,  murmurW: 36, musicVoiceProb: 0.70, selfDrinkVoice: true },
  };

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const drunkTierOf = (drunk) => (drunk >= 80 ? 'C' : drunk >= 40 ? 'B' : 'A');

  function createStateMachine(opts = {}) {
    const rand = typeof opts.random === 'function' ? opts.random : Math.random;
    const onDrunkChange = typeof opts.onDrunkChange === 'function' ? opts.onDrunkChange : () => {};
    let manifest = opts.manifest || null;

    const initNow = opts.now || Date.now();
    const initPersona = PERSONA_TO_KEY[opts.personaMode] ? opts.personaMode : 'auto';
    const state = {
      host: 'welcome',          // welcome | idle | thinking | waiting | done | done-partial
      drunk: clamp(Number(opts.drunk) || 0, 0, 100),
      dragging: false,
      sleeping: false,
      panel: { collapsed: false, unread: 0, waiting: false, n: 0, restorable: 0, restorableTotal: 0, slots: [] },
      lastActiveAt: initNow,
      thinkingSince: 0,
      idleVariantIdx: 0,
      nextIdleSwitchAt: initNow + 7000,
      override: null,           // { animId, loop, until, kind, queue, audioEvent }
      overlay: null,            // { animId, until }
      bubble: null,             // { text, until }
      pokes: [],
      pendingPukeReset: false,
      pendingSouls: 0,
      soulsCollected: 0,
      personaMode: initPersona,
      activeKey: PERSONA_TO_KEY[initPersona],
      tempYamiUntil: 0,
      activeAccumMs: 0,
      restAccumMs: 0,
      relaxAccumMs: 0,
      gameContinuousMs: 0,
      gameCooldownMs: 0,
      activityCategory: 'work',
      mediaPlaying: false,
      lastActivityAt: initNow,
      autoVoiceFreq: AUTO_VOICE_PROFILES[opts.autoVoiceFreq] ? opts.autoVoiceFreq : 'normal',
      nextAutoActionAt: initNow + 55_000 + Math.floor(rand() * 55_000),
      shot: null,
    };

    const bindings = () => (manifest && manifest.bindings) || {};
    const hasAnim = (id) => Boolean(id && manifest && manifest.anims && manifest.anims[id]);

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

    function setBubble(text, now, ms = 3800) {
      if (!text) return;
      state.bubble = { text: String(text), until: now + ms };
    }

    // Sync bubble text with the exact official Chinese translation of the voice clip just played.
    function syncVoiceLine(zhText, now = Date.now(), ms = 4200) {
      const clean = String(zhText || '').trim();
      if (!clean) return;
      setBubble(clean, now, ms);
    }

    function setOverride(animId, now, { durationMs, loop = false, kind = 'temp', audioEvent = '', queue = [], cues = [] } = {}) {
      const dur = durationMs || animDuration(animId, 1600);
      state.override = {
        animId,
        loop,
        startedAt: now,
        until: now + dur,
        kind,
        audioEvent,
        queue,
        cues: Array.isArray(cues) ? cues.map((c) => ({ ...c, fired: false })) : [],
      };
    }

    function extendOverrideForAudio(kind, audioDurationMs, now = Date.now()) {
      const ov = state.override;
      if (!ov || ov.kind !== kind || !(audioDurationMs > 0)) return false;
      const base = ov.startedAt || now;
      if (kind === 'cheers') {
        const cap = Math.min(2800, audioDurationMs + 120);
        const target = base + cap;
        if (target > ov.until) { ov.until = target; return true; }
      } else if (kind === 'puke' && ov.animId === 'puke_03') {
        const cap = Math.min(1800, audioDurationMs + 80);
        const target = base + cap;
        if (target > ov.until) { ov.until = target; return true; }
      }
      return false;
    }

    function setManifest(m) { manifest = m || null; }

    function setDrunk(v, emit = true) {
      const next = clamp(Math.round(Number(v) || 0), 0, 100);
      if (next !== state.drunk) {
        state.drunk = next;
        if (emit) onDrunkChange(next);
      }
      return state.drunk;
    }

    function drinkNameOf(bottleId) {
      const loc = manifest && manifest.texts && manifest.texts.drinks && manifest.texts.drinks[bottleId];
      if (loc && loc.zh) return loc.zh;
      const d = DRINK_CATALOG[bottleId];
      return d ? d.name : '地狱特调';
    }

    function keyInfoOf(keyId) {
      const defaults = {
        key_silver: { zh: '白银之钥', modeLabel: '正常形态', descZh: '明亮元气待机 · 常规酒馆氛围' },
        key_gold: { zh: '黄金之钥', modeLabel: '自动形态', descZh: '随深夜、醉意与情绪自动切入 Level 4' },
        key_goddess: { zh: '女神碎片', modeLabel: 'Level 4 暗影', descZh: '黑化病娇待机 · 暗影压光氛围' },
      };
      const loc = manifest && manifest.texts && manifest.texts.keys && manifest.texts.keys[keyId];
      const base = defaults[keyId] || { zh: keyId, modeLabel: '', descZh: '' };
      return {
        zh: (loc && loc.zh) || base.zh,
        modeLabel: base.modeLabel,
        descZh: base.descZh || (loc && loc.descZh) || '',
      };
    }

    function hourOf(now, hourFloat) {
      return typeof hourFloat === 'number'
        ? hourFloat
        : (new Date(now).getHours() + new Date(now).getMinutes() / 60);
    }

    function isYamiActive(now = Date.now(), hourFloat = null) {
      if (state.personaMode === 'yami') return true;
      if (state.personaMode === 'normal') return false;
      const h = hourOf(now, hourFloat);
      const isLate = h >= 22.0 || h < 5.0;
      return now < state.tempYamiUntil || isLate || state.drunk >= 80;
    }

    function setPersonaMode(mode, now = Date.now(), { announce = false } = {}) {
      const m = PERSONA_TO_KEY[mode] ? mode : 'auto';
      state.personaMode = m;
      state.activeKey = PERSONA_TO_KEY[m];
      if (m === 'normal') state.tempYamiUntil = 0;
      if (announce) {
        const info = keyInfoOf(state.activeKey);
        setBubble(`${info.zh} · ${info.modeLabel}（${info.descZh}）`, now, 3800);
      }
      return { personaMode: state.personaMode, activeKey: state.activeKey };
    }

    function autoVoiceProfile() {
      return AUTO_VOICE_PROFILES[state.autoVoiceFreq] || AUTO_VOICE_PROFILES.normal;
    }

    function scheduleNextAutoAction(now, minMs, spanMs) {
      const p = autoVoiceProfile();
      const lo = typeof minMs === 'number' ? minMs : p.minMs;
      const sp = typeof spanMs === 'number' ? spanMs : p.spanMs;
      state.nextAutoActionAt = now + lo + Math.floor(rand() * sp);
    }

    function setAutoVoiceFreq(freq, now = Date.now()) {
      const next = AUTO_VOICE_PROFILES[freq] ? freq : 'normal';
      if (state.autoVoiceFreq !== next) {
        state.autoVoiceFreq = next;
        scheduleNextAutoAction(now);
      }
      return state.autoVoiceFreq;
    }
    function clearSoftAutoOverride() {
      if (state.override && (state.override.kind === 'day-nap' || state.override.kind === 'music-chill')) state.override = null;
    }
    function setMediaPlaying(playing) { state.mediaPlaying = !!playing; return state.mediaPlaying; }
    const isLateNightHour = (h) => h >= 23.5 || h < 5.5;

    function stepWorkDrunk(dt, late) {
      state.restAccumMs = 0;
      state.relaxAccumMs = 0;
      state.activeAccumMs += dt;
      const step = late ? LATE_WORK_DRUNK_STEP_MS : WORK_DRUNK_STEP_MS;
      if (state.activeAccumMs >= step) {
        const ticks = Math.floor(state.activeAccumMs / step);
        state.activeAccumMs -= ticks * step;
        if (state.drunk < 95) setDrunk(Math.min(95, state.drunk + ticks));
      }
    }

    function stepRelaxSober(dt) {
      state.activeAccumMs = 0;
      state.restAccumMs = 0;
      state.relaxAccumMs += dt;
      if (state.relaxAccumMs >= RELAX_SOBER_STEP_MS) {
        const ticks = Math.floor(state.relaxAccumMs / RELAX_SOBER_STEP_MS);
        state.relaxAccumMs -= ticks * RELAX_SOBER_STEP_MS;
        if (state.drunk > 0) setDrunk(Math.max(0, state.drunk - ticks));
      }
    }

    // 4-bucket dynamic alcohol curve: work (+fatigue), relax (slow sober),
    // game (first 40 min de-stress -> >40 min fatigue, 10 min rest cooldown), away (fast sober).
    function onSystemActivity(idleSec, now = Date.now(), hourFloat = null, activity = null) {
      const dt = clamp(now - (state.lastActivityAt || now), 0, 15_000);
      state.lastActivityAt = now;
      const act = activity && typeof activity === 'object' ? activity : null;
      if (act && typeof act.mediaPlaying === 'boolean') state.mediaPlaying = act.mediaPlaying;

      let cat = act && typeof act.category === 'string' && act.category ? act.category : '';
      if (idleSec >= REST_SOBER_IDLE_SEC || cat === 'away') cat = 'away';
      else if (!cat) cat = idleSec < 60 ? 'work' : 'neutral';
      state.activityCategory = cat;

      if (dt <= 0) return { drunk: state.drunk, changed: false, category: cat };
      const prev = state.drunk;
      const h = hourOf(now, hourFloat);
      const late = h >= 23.0 || h < 5.0;

      if (cat === 'away') {
        state.activeAccumMs = 0;
        state.relaxAccumMs = 0;
        state.restAccumMs += dt;
        if (state.restAccumMs >= REST_SOBER_STEP_MS) {
          const ticks = Math.floor(state.restAccumMs / REST_SOBER_STEP_MS);
          state.restAccumMs -= ticks * REST_SOBER_STEP_MS;
          if (state.drunk > 0) setDrunk(Math.max(0, state.drunk - ticks * 3));
          if (state.drunk < 35) state.tempYamiUntil = 0;
        }
        state.gameCooldownMs += dt;
        if (state.gameCooldownMs >= GAME_COOLDOWN_MS) state.gameContinuousMs = 0;
      } else if (idleSec < 60) {
        if (cat === 'relax') {
          stepRelaxSober(dt);
          state.gameCooldownMs += dt;
          if (state.gameCooldownMs >= GAME_COOLDOWN_MS) state.gameContinuousMs = 0;
        } else if (cat === 'game') {
          state.gameCooldownMs = 0;
          state.gameContinuousMs += dt;
          if (state.gameContinuousMs <= GAME_WARMUP_MS) stepRelaxSober(dt);
          else stepWorkDrunk(dt, late);
        } else if (cat !== 'neutral') {
          stepWorkDrunk(dt, late);
        }
      }
      return { drunk: state.drunk, changed: state.drunk !== prev, category: cat };
    }

    function pickDrinkAnim(tier, isStrong) {
      const specific = pickOne(`drink${isStrong ? 'Strong' : 'Weak'}${tier}`, 0);
      if (specific) return specific;
      // Backward compatibility with v1 manifests
      const legacy = pickList(`drink${tier}`);
      if (legacy.length >= 3) return isStrong ? legacy[2] : legacy[1];
      return legacy[1] || legacy[0] || 'drink_a_01';
    }

    function pickCheersAnim(tier) {
      const specific = pickOne(`cheers${tier}`, 0);
      if (specific) return specific;
      const legacy = pickList(`drink${tier}`);
      return legacy[0] || 'cheers_a';
    }

    function triggerPukeSequence(now, bubbleLine) {
      // Only use Level 4 abstract overkill vomit (puke_06) when explicitly in Level 4 (yami / 女神碎片) persona;
      // in normal/auto mode drunk===100 always crosses drunk>=80, so it must NOT hijack standard puke into abstract horror.
      const isLevel4Yami = state.personaMode === 'yami';
      const recoverAnim = pickOne('pukeRecover', 0) || (hasAnim('standby_c_03') ? 'standby_c_03' : 'standby_a_blink');
      const recoverStep = {
        animId: recoverAnim,
        durationMs: 2800,
        loop: true,
        kind: 'puke',
        audioEvent: 'pukeEnd',
        audioPolicy: 'interrupt',
        syncVoice: true,
      };
      state.pendingPukeReset = true;
      state.pendingSouls = 4;
      if (bubbleLine) setBubble(bubbleLine, now, 4500);

      // Level 4 / yami overkill vomit: puke_06 (0-2.5s black abstract morph -> 2.5s black beam vomit + overkill SFX)
      const yamiAnim = pickOne('pukeYami', 0) || (hasAnim('puke_06') ? 'puke_06' : '');
      if (isLevel4Yami && yamiAnim) {
        setOverride(yamiAnim, now, {
          durationMs: animDuration(yamiAnim, 5500),
          loop: false,
          kind: 'puke',
          audioEvent: 'pukeYamiStart',
          cues: [{ atMs: 2500, audioEvent: 'pukeYami', audioPolicy: 'interrupt', syncVoice: true }],
          queue: [recoverStep],
        });
        return 'pukeYamiStart';
      }

      // Occasional full collapse variant: puke_04 (0-3.15s trembling -> 3.15s fall behind bar + collapse SFX/voice)
      const fallAnim = pickOne('pukeFall', 0) || (hasAnim('puke_04') ? 'puke_04' : '');
      if (fallAnim && rand() < 0.30) {
        setOverride(fallAnim, now, {
          durationMs: animDuration(fallAnim, 4959),
          loop: false,
          kind: 'puke',
          audioEvent: 'pukeStart',
          cues: [{ atMs: 3150, audioEvent: 'pukeFall', audioPolicy: 'interrupt', syncVoice: true }],
          queue: [recoverStep],
        });
        return 'pukeStart';
      }

      // Standard puke flow: puke_03 (pre-gag 1.2s) -> puke_05 (waterfall vomit loop 2.45s aligned with 2.33s SFX) -> recover (pukeEnd)
      const preAnim = hasAnim('puke_03') ? 'puke_03' : (pickOne('puke', 0) || 'puke_03');
      const mainAnim = hasAnim('puke_05') ? 'puke_05' : (pickOne('puke', 1) || 'puke_05');
      setOverride(preAnim, now, {
        durationMs: Math.max(1150, animDuration(preAnim, 1000)),
        loop: false,
        kind: 'puke',
        audioEvent: 'pukeStart',
        queue: [
          {
            animId: mainAnim,
            durationMs: 2450,
            loop: true,
            kind: 'puke',
            audioEvent: 'puke',
            audioPolicy: 'interrupt',
            syncVoice: true,
          },
          recoverStep,
        ],
      });
      return 'pukeStart';
    }

    function startWelcome(now = Date.now()) {
      const welcomeAnim = pickOne('welcome', 0) || 'bow';
      state.host = 'idle';
      state.lastActiveAt = now;
      state.sleeping = false;
      scheduleNextAutoAction(now);
      setOverride(welcomeAnim, now, { durationMs: animDuration(welcomeAnim, 1500), kind: 'welcome', audioEvent: 'welcome' });
      setBubble('欢迎回来，Darling♪ 今晚也陪我喝一杯吗？', now, 4000);
      return { audioEvent: 'welcome', syncVoice: true };
    }

    function onClaude(event, now = Date.now()) {
      state.lastActiveAt = now;
      state.sleeping = false;
      scheduleNextAutoAction(now);
      clearSoftAutoOverride();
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
        return { audioEvent: 'proposal', syncVoice: true };
      }

      if (ev === 'reply-waiting') {
        state.host = 'waiting';
        state.override = null;
        setBubble('Darling，它在等你回复呢～', now, 4200);
        return { audioEvent: 'proposal', syncVoice: true };
      }

      if (ev === 'approved') {
        const tier = drunkTierOf(state.drunk);
        const tierIdx = tier === 'C' ? 2 : tier === 'B' ? 1 : 0;
        const aid = pickOne('approved', tierIdx) || pickOne('approved') || 'cheers_a';
        setOverride(aid, now, { durationMs: Math.max(1400, animDuration(aid, 1400)), kind: 'approved', audioEvent: 'accept' });
        setBubble('好耶，就该这样听话嘛♥', now, 2800);
        if (state.host === 'waiting') state.host = 'thinking';
        return { audioEvent: 'accept', syncVoice: true };
      }

      if (ev === 'denied') {
        const aid = pickOne('denied') || 'standby_a_10';
        setOverride(aid, now, { durationMs: 2400, loop: true, kind: 'denied', audioEvent: 'reject' });
        setBubble('诶……居然拒绝我吗，Darling？', now, 3200);
        if (state.drunk < 96) setDrunk(Math.min(96, state.drunk + 8));
        if (state.personaMode === 'auto') state.tempYamiUntil = Math.max(state.tempYamiUntil, now + 120_000);
        if (state.host === 'waiting') state.host = 'idle';
        return { audioEvent: 'reject', syncVoice: true };
      }

      if (ev === 'done') {
        state.host = 'idle';
        state.thinkingSince = 0;
        if (state.drunk < 96) setDrunk(Math.min(96, state.drunk + 6));
        const aid = pickOne('done', 0) || 'victory_b';
        setOverride(aid, now, { durationMs: 3200, loop: true, kind: 'done', audioEvent: 'victory' });
        setBubble('搞定啦！干杯庆祝一下吧♪', now, 3800);
        return { audioEvent: 'victory', burst: 'celebrate', syncVoice: true };
      }

      if (ev === 'done-partial') {
        state.host = 'idle';
        if (state.drunk < 96) setDrunk(Math.min(96, state.drunk + 3));
        const tier = drunkTierOf(state.drunk);
        const tierIdx = tier === 'C' ? 2 : tier === 'B' ? 1 : 0;
        const aid = pickOne('donePartial', tierIdx) || 'result_a_02';
        setOverride(aid, now, { durationMs: 2200, kind: 'done-partial', audioEvent: 'cheers' });
        setBubble('先完成一小段啦，还有别的在忙呢。', now, 3000);
        return { audioEvent: 'cheers', syncVoice: false };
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
        restorable: Math.max(0, Number(panelState.restorable) || 0),
        restorableTotal: Math.max(0, Number(panelState.restorableTotal) || 0),
        slots: Array.isArray(panelState.slots)
          ? panelState.slots.slice(0, 3).map((s) => ({
              id: String(s.id || ''),
              label: String(s.label || '').slice(0, 40),
              state: String(s.state || 'idle'),
              ...(typeof s.asking === 'boolean' ? { asking: s.asking } : {}),
              ...(s.replyWaiting === true ? { replyWaiting: true } : {}),
            }))
          : [],
      };
    }

    function setDragging(isDragging, now = Date.now()) {
      state.dragging = !!isDragging;
      if (isDragging) {
        state.lastActiveAt = now;
        state.sleeping = false;
        clearSoftAutoOverride();
      }
    }

    function feedDrink(bottleId, now = Date.now()) {
      const drink = DRINK_CATALOG[bottleId] || { name: drinkNameOf(bottleId), delta: 22, strong: false, line: '干杯，亲爱的♪' };
      const labelName = drinkNameOf(bottleId);
      state.lastActiveAt = now;
      state.sleeping = false;
      scheduleNextAutoAction(now);

      if (drink.delta < 0) {
        setDrunk(0);
        state.tempYamiUntil = 0;
        state.activeAccumMs = 0;
        const aid = pickDrinkAnim('A', false);
        setOverride(aid, now, { durationMs: animDuration(aid, 1800), kind: 'water', audioEvent: 'drinkWater' });
        setBubble('喝口清水歇好了，久坐与醉酒计时已复位♪', now, 3600);
        return { audioEvent: 'drinkWater', puke: false, drunk: state.drunk, syncVoice: true, drinkEffect: 'rest-reset' };
      }

      const prevTier = drunkTierOf(state.drunk);
      const nextDrunk = setDrunk(state.drunk + drink.delta);
      setBubble(`${labelName} — ${drink.line}`, now, 3800);

      if (nextDrunk >= 100) {
        const startEv = triggerPukeSequence(now, '今天肝太狠啦，连我都撑不住了……起身喝口水歇 5 分钟吧！');
        return { audioEvent: startEv, puke: true, burst: 'puke', drunk: state.drunk, syncVoice: true, drinkEffect: 'force-break' };
      }

      if (drink.strong && nextDrunk >= 60 && state.personaMode === 'auto') {
        state.tempYamiUntil = Math.max(state.tempYamiUntil, now + 180_000);
      }

      // Game behavior: Cheer -> Drink.Weak (d-low voice) or Drink.Strong (d-high voice)
      const cheersId = pickCheersAnim(prevTier);
      const drinkId = pickDrinkAnim(prevTier, !!drink.strong);
      const drinkEv = drink.strong ? 'drinkStrong' : 'drinkWeak';
      const q = drinkId && drinkId !== cheersId
        ? [{ animId: drinkId, durationMs: animDuration(drinkId, 2600), kind: 'drink', audioEvent: drinkEv, audioPolicy: 'interrupt', syncVoice: true }]
        : [];
      setOverride(cheersId, now, { durationMs: animDuration(cheersId, 1100), kind: 'cheers', audioEvent: 'cheers', queue: q });
      return {
        audioEvent: 'cheers',
        puke: false,
        drunk: state.drunk,
        syncVoice: true,
        drinkEffect: drink.strong ? 'sprint' : 'relax',
      };
    }

    // Coin toss: on the bar counter we use silentBubble=true & overlay=false so only the real spinning coin
    // sprite speaks for itself (no text prompt bubble), while Fam reacts with a subtle expression.
    function triggerCoinToss(now = Date.now(), { deferBubble = false, overlay = true, silentBubble = false } = {}) {
      state.lastActiveAt = now;
      state.sleeping = false;
      scheduleNextAutoAction(now);
      clearSoftAutoOverride();
      const yes = rand() >= 0.5;
      const overlayId = pickOne('coinToss', 0) || 'player_coin_toss';
      if (overlay) state.overlay = { animId: overlayId, until: now + Math.max(1300, animDuration(overlayId, 1300)) };
      const line = yes ? '硬币结果：YES — 放手去做吧 Darling！' : '硬币结果：NO — 要不再想想看？';
      if (!deferBubble && !silentBubble) setBubble(line, now, 4200);
      return { yes, line: silentBubble ? '' : line, audioEvent: 'coin', overlayAnimId: overlayId };
    }

    function reactCoinLanded(yes, now = Date.now()) {
      const aid = yes
        ? (pickOne('poke', 1) || 'standby_a_05')
        : (pickOne('poke', 3) || 'standby_a_02');
      if (aid && !state.override) {
        setOverride(aid, now, { durationMs: 1800, loop: true, kind: 'coin-react' });
      }
    }

    function selectKey(keyId, now = Date.now()) {
      const nextKey = KEY_TO_PERSONA[keyId] ? keyId : 'key_silver';
      state.activeKey = nextKey;
      state.personaMode = KEY_TO_PERSONA[nextKey];
      if (state.personaMode === 'normal') state.tempYamiUntil = 0;
      state.lastActiveAt = now;
      state.sleeping = false;
      scheduleNextAutoAction(now);
      const info = keyInfoOf(state.activeKey);
      const keyAnim = pickOne('drinkKey', 0);
      if (keyAnim) {
        setOverride(keyAnim, now, { durationMs: animDuration(keyAnim, 2400), kind: 'key', audioEvent: 'keySwitch' });
      }
      const line = info.modeLabel ? `${info.zh} · ${info.modeLabel}（${info.descZh}）` : info.zh;
      setBubble(line, now, 3800);
      return { keyId: state.activeKey, personaMode: state.personaMode, info, audioEvent: 'keySwitch', syncVoice: false };
    }

    function showBubble(text, now = Date.now(), ms = 3600) { setBubble(text, now, ms); }

    function onClick(now = Date.now()) {
      state.lastActiveAt = now;
      state.sleeping = false;
      scheduleNextAutoAction(now);
      state.pokes = state.pokes.filter((t) => now - t <= POKE_WINDOW_MS);
      state.pokes.push(now);

      if (state.pokes.length >= POKE_THRESHOLD) {
        state.pokes = [];
        const aid = pickOne('annoyed') || pickOne('denied') || 'standby_a_10';
        setOverride(aid, now, { durationMs: 2600, loop: true, kind: 'annoyed', audioEvent: 'reject' });
        if (state.personaMode === 'auto') state.tempYamiUntil = Math.max(state.tempYamiUntil, now + 90_000);
        setBubble('喂……再戳我就要灌醉你咯，Darling。', now, 3200);
        return { audioEvent: 'reject', annoyed: true, syncVoice: true };
      }

      const tier = drunkTierOf(state.drunk);
      const poolKey = tier === 'C' ? 'idleC' : tier === 'B' ? 'idleB' : 'poke';
      const aid = pickOne(poolKey) || pickOne('idleA') || 'standby_a_05';
      setOverride(aid, now, { durationMs: 2200, loop: true, kind: 'poke', audioEvent: 'chat' });
      const lines = [
        '叫我吗，Darling？',
        '今晚也陪我喝两杯吧♪',
        '别光顾着忙，偶尔歇口气嘛。',
      ];
      setBubble(lines[Math.floor(rand() * lines.length)], now, 3200);
      return { audioEvent: 'chat', annoyed: false, syncVoice: true };
    }

    function collectSoul(now = Date.now()) {
      state.soulsCollected += 1;
      setBubble(`收集到 1 团魂火！（累计 ${state.soulsCollected} 团）`, now, 2200);
      return { audioEvent: 'accept', total: state.soulsCollected };
    }

    function runAutonomousAction(now, h) {
      scheduleNextAutoAction(now);
      const prof = autoVoiceProfile();
      const tier = drunkTierOf(state.drunk);
      const idleDur = Math.max(0, now - (state.lastActiveAt || now));
      const items = [];
      if (!isLateNightHour(h) && idleDur >= DAY_NAP_IDLE_MS) {
        items.push({ id: 'day_nap', w: tier === 'C' ? 18 : 12 });
      }
      if (state.mediaPlaying) items.push({ id: 'music_chill', w: 32 });
      const drinkW = tier === 'C'
        ? 14
        : ((state.activityCategory === 'relax' || state.activityCategory === 'game' || state.mediaPlaying) ? 32 : 26);
      items.push({ id: 'self_drink', w: drinkW });
      if (prof.murmurW > 0) items.push({ id: 'self_murmur', w: prof.murmurW });
      items.push({ id: 'self_shuffle', w: 20 });
      items.push({ id: 'self_coin', w: 14 });

      const totalW = items.reduce((s, it) => s + it.w, 0);
      let r = rand() * totalW;
      let chosen = items[items.length - 1].id;
      for (const it of items) {
        r -= it.w;
        if (r < 0) { chosen = it.id; break; }
      }

      if (chosen === 'day_nap') {
        const animId = pickOne('sleep', rand() < 0.7 ? 0 : 1) || pickOne('sleep', 0) || 'doze_nod';
        setOverride(animId, now, { durationMs: 45_000 + Math.floor(rand() * 30_000), loop: true, kind: 'day-nap' });
        return { audioEvent: '', syncVoice: false, autonomousAction: '' };
      }
      if (chosen === 'music_chill') {
        const animId = pickOne('musicChill', 0) || 'standby_a_closed';
        setOverride(animId, now, { durationMs: 12_000 + Math.floor(rand() * 6_000), loop: true, kind: 'music-chill' });
        const speak = prof.musicVoiceProb > 0 && rand() < prof.musicVoiceProb;
        return { audioEvent: speak ? 'musicChill' : '', syncVoice: speak, autonomousAction: '' };
      }
      if (chosen === 'self_murmur') {
        const yami = isYamiActive(now, h);
        const murmurAnim = tier === 'C'
          ? (hasAnim('standby_c_03') ? 'standby_c_03' : (pickOne('idleC', 0) || 'standby_c_03'))
          : yami
            ? (pickOne('idleYami') || 'standby_a_12')
            : tier === 'B'
              ? (pickOne('idleB') || 'standby_b_01')
              : (pickOne('poke') || pickOne('idleA') || 'standby_a_05');
        setOverride(murmurAnim, now, { durationMs: 3200, loop: true, kind: 'self-murmur', audioEvent: 'murmur' });
        return { audioEvent: 'murmur', syncVoice: true, autonomousAction: '' };
      }
      if (chosen === 'self_drink') {
        const selfList = pickList('selfDrink');
        const cheersId = hasAnim('cheers_a_still') ? 'cheers_a_still' : (selfList[0] || pickCheersAnim(tier));
        const drinkId = tier === 'B' && hasAnim('drink_b_01')
          ? 'drink_b_01'
          : (hasAnim('drink_a_01') ? 'drink_a_01' : (selfList[1] || pickDrinkAnim(tier, false)));
        if (state.drunk < 75) setDrunk(Math.min(75, state.drunk + 3));
        const drinkEv = prof.selfDrinkVoice ? 'selfDrink' : '';
        const q = drinkId && drinkId !== cheersId
          ? [{ animId: drinkId, durationMs: 2400, loop: false, kind: 'self-drink', audioEvent: drinkEv, syncVoice: Boolean(drinkEv) }]
          : [];
        setOverride(cheersId, now, { durationMs: 900, loop: true, kind: 'self-drink', audioEvent: q.length ? '' : drinkEv, queue: q });
        return { audioEvent: q.length ? '' : drinkEv, syncVoice: Boolean(drinkEv), autonomousAction: '' };
      }
      if (chosen === 'self_shuffle') {
        const shuffleId = hasAnim('shuffle_b') ? 'shuffle_b' : (pickOne('thinking', 0) || 'shuffle_b');
        const thinkId = pickOne('selfThink', 0) || 'standby_a_09';
        setOverride(shuffleId, now, {
          durationMs: 1200,
          loop: false,
          kind: 'self-shuffle',
          audioEvent: 'shuffle',
          queue: [{ animId: thinkId, durationMs: 2200, loop: true, kind: 'self-think' }],
        });
        return { audioEvent: 'shuffle', syncVoice: false, autonomousAction: '' };
      }
      return { audioEvent: '', syncVoice: false, autonomousAction: 'coin' };
    }

    function tick(now = Date.now(), hourFloat = null) {
      let triggeredAudio = '';
      let triggeredPolicy = 'skipIfBusy';
      let triggeredSyncVoice = false;
      let autonomousAction = '';
      if (state.bubble && now >= state.bubble.until) state.bubble = null;
      if (state.overlay && now >= state.overlay.until) state.overlay = null;

      if (state.override && Array.isArray(state.override.cues) && state.override.cues.length) {
        const elapsed = Math.max(0, now - (state.override.startedAt || now));
        for (const cue of state.override.cues) {
          if (!cue.fired && elapsed >= (cue.atMs || 0)) {
            cue.fired = true;
            if (!triggeredAudio && cue.audioEvent) {
              triggeredAudio = cue.audioEvent;
              triggeredPolicy = cue.audioPolicy || 'interrupt';
              triggeredSyncVoice = Boolean(cue.syncVoice);
            }
          }
        }
      }

      if (state.override && now >= state.override.until) {
        const q = state.override.queue || [];
        if (q.length) {
          const next = q[0];
          triggeredAudio = next.audioEvent || '';
          triggeredPolicy = next.audioPolicy || 'skipIfBusy';
          triggeredSyncVoice = Boolean(next.syncVoice);
          setOverride(next.animId, now, {
            durationMs: next.durationMs,
            loop: !!next.loop,
            kind: next.kind || 'temp',
            audioEvent: next.audioEvent || '',
            queue: q.slice(1),
            cues: next.cues || [],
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

      // Restrained sleep: only auto-sleep during late night (23:30 ~ 05:30) after 5 min idle.
      const h = hourOf(now, hourFloat);
      if (isLateNightHour(h) && state.host === 'idle' && !state.dragging && !state.override) {
        if (now - state.lastActiveAt >= NIGHT_DOZE_MS) state.sleeping = true;
      }

      if (now >= state.nextIdleSwitchAt) {
        const tier = drunkTierOf(state.drunk);
        const yami = isYamiActive(now, hourFloat);
        const key = tier === 'C' ? 'idleC' : (yami && tier === 'A' ? 'idleYami' : (tier === 'B' ? 'idleB' : 'idleA'));
        const list = pickList(key);
        if (list.length > 1) {
          state.idleVariantIdx = rand() < 0.65 ? 0 : Math.floor(rand() * list.length);
        }
        const pickedAnim = list.length ? list[state.idleVariantIdx % list.length] : '';
        if (pickedAnim === 'standby_c_01') {
          // Hold full 10.5s right-to-left head-crawl pass uninterrupted
          state.nextIdleSwitchAt = now + 10_600;
          if (state.nextAutoActionAt < state.nextIdleSwitchAt + 1500) {
            state.nextAutoActionAt = state.nextIdleSwitchAt + 1500;
          }
        } else {
          state.nextIdleSwitchAt = now + 7000 + Math.floor(rand() * 7000);
        }
      }

      if (state.host === 'idle' && !state.dragging && !state.override && !state.sleeping && now >= state.nextAutoActionAt) {
        const actRes = runAutonomousAction(now, h);
        if (!triggeredAudio && actRes.audioEvent) {
          triggeredAudio = actRes.audioEvent;
          triggeredSyncVoice = Boolean(actRes.syncVoice);
        }
        autonomousAction = actRes.autonomousAction || '';
      }

      return { audioEvent: triggeredAudio, audioPolicy: triggeredPolicy, syncVoice: triggeredSyncVoice, autonomousAction };
    }

    function resolveVisual(now = Date.now(), hourFloat = null) {
      const tier = drunkTierOf(state.drunk);
      const yamiMode = isYamiActive(now, hourFloat);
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
        animId = thinkList.length ? thinkList[Math.floor(elapsedSec / 14) % thinkList.length] : 'standby_a_11';
        loop = true;
        moodTag = 'thinking';
      } else if (state.sleeping) {
        const idleDur = Math.max(0, now - (state.lastActiveAt || now));
        const sleepIdx = (idleDur >= NIGHT_DEEP_SLEEP_MS || state.drunk >= 50) ? 1 : 0;
        animId = pickOne('sleep', sleepIdx) || pickOne('sleep', 0) || 'standby_a_closed';
        loop = true;
        moodTag = 'sleep';
      } else if (yamiMode && tier !== 'C') {
        animId = pickOne('idleYami', state.idleVariantIdx) || pickOne('denied', 0) || 'standby_a_12';
        loop = true;
        moodTag = 'idle_yami';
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
        yamiMode,
        personaMode: state.personaMode,
        spiritTier,
        badgeKind,
        isSleeping: state.sleeping || Boolean(state.override && state.override.kind === 'day-nap'),
        bubbleText: state.bubble ? state.bubble.text : '',
        spawnSouls: pendingSouls,
        panel: state.panel,
        activeKey: state.activeKey,
        shot: state.shot && now < state.shot.until ? state.shot : null,
      };
    }

    // Shot roulette (the game's three-glass rule): three hidden strengths (1°/3°/9°), you pick one,
    // Femme drinks one of the other two. Balanced gain + game's Weak/Strong drink animation split.
    function pickShot(idx, now = Date.now()) {
      const values = [1, 3, 9];
      for (let i = values.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [values[i], values[j]] = [values[j], values[i]];
      }
      const others = [0, 1, 2].filter((i) => i !== idx);
      const femmePick = others[rand() < 0.5 ? 0 : 1];
      const mine = values[idx];
      const hers = values[femmePick];
      const gain = SHOT_DRUNK_GAIN[hers] || (hers * 3);
      state.lastActiveAt = now;
      state.sleeping = false;
      scheduleNextAutoAction(now);
      state.shot = { values, picked: idx, femmePick, gain, until: now + 4200 };

      const prevTier = drunkTierOf(state.drunk);
      setDrunk(state.drunk + gain);
      if (state.drunk >= 100) {
        const startEv = triggerPukeSequence(now, `她喝下了 ${hers}° 那杯……灵魂要溢出来啦！`);
        return { mine, hers, gain, puke: true, audioEvent: startEv, syncVoice: true };
      }
      const drinkId = pickDrinkAnim(prevTier, hers >= 9);
      const drinkEv = hers >= 9 ? 'drinkStrong' : 'drinkWeak';
      const resultId = pickOne('donePartial', prevTier === 'C' ? 2 : prevTier === 'B' ? 1 : 0);
      const q = resultId ? [{ animId: resultId, durationMs: animDuration(resultId, 700), kind: 'result' }] : [];
      setOverride(drinkId, now, { durationMs: animDuration(drinkId, 2400), kind: 'drink', audioEvent: drinkEv, queue: q });
      const verdict = mine < hers ? '你赢了这一轮' : mine > hers ? '你喝到烈的了' : '平手';
      setBubble(`你 ${mine}° · 她 ${hers}° —— ${verdict}`, now, 4200);
      return { mine, hers, gain, puke: false, audioEvent: drinkEv, syncVoice: false };
    }

    return {
      DRINK_CATALOG, SHOT_DRUNK_GAIN, state,
      setManifest, setDrunk, drinkNameOf, keyInfoOf,
      startWelcome, onClaude, onPanel, setDragging,
      feedDrink, triggerCoinToss, reactCoinLanded, selectKey,
      setPersonaMode, isYamiActive, onSystemActivity, setMediaPlaying, setAutoVoiceFreq,
      onClick, collectSoul, pickShot, showBubble, syncVoiceLine, extendOverrideForAudio,
      tick, resolveVisual,
    };
  }

  return { createStateMachine, DRINK_CATALOG, SHOT_DRUNK_GAIN, KEY_TO_PERSONA, PERSONA_TO_KEY, AUTO_VOICE_PROFILES, drunkTierOf };
});

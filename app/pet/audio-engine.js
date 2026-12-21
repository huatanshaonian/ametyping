(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(typeof globalThis !== 'undefined' ? globalThis : {});
  else root.PetAudioEngine = factory(root);
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : {}), function (root) {
  'use strict';

  function createAudioEngine(opts = {}) {
    const rand = typeof opts.random === 'function' ? opts.random : Math.random;
    let packId = '';
    let manifest = null;
    let seEnabled = true;      // AI host notification SFX/ME (paired with panel sound; muteable when web dashboard is open)
    let barSfxEnabled = true;  // Interactive bar toy SFX (bell, coin, drink, tarot, click)
    let voiceEnabled = true;
    let muted = false;
    let volume = 0.65;
    let ttsEndpoint = '';
    const lastPlayed = new Map();
    const shuffleBags = new Map(); // bagKey -> { sig, queue, last }
    const active = new Set();
    const activeVoices = new Set(); // strictly single-channel voice elements (native Ogg voices + TTS)
    const activeNodes = new Set(); // Web Audio { src, gain, kind }
    const seBuffers = new Map();   // audioId -> AudioBuffer (pre-decoded in RAM for <10ms latency)
    const seLoading = new Set();   // audioId currently fetching/decoding
    let audioCtx = null;
    let preloadGen = 0;
    let speakGen = 0;
    let voiceGen = 0;
    const activeAbort = new Set(); // resolvers for interrupted speak() clips
    const pendingTimers = new Set(); // short breath-gap timers before new voice starts
    const ttsCache = new Map(); // key -> { url, durationMs } (bounded LRU)
    const TTS_CACHE_MAX = 48;

    function ensureAudioCtx() {
      if (audioCtx) return audioCtx;
      const Ctx = (typeof root !== 'undefined' && (root.AudioContext || root.webkitAudioContext)) || null;
      if (!Ctx) return null;
      try {
        audioCtx = new Ctx({ latencyHint: 'interactive' });
      } catch {
        try { audioCtx = new Ctx(); } catch { audioCtx = null; }
      }
      return audioCtx;
    }

    function decodeIntoCache(audioId, gen) {
      if (!manifest || !manifest.audio || !packId || seBuffers.has(audioId) || seLoading.has(audioId)) return;
      const entry = manifest.audio[audioId];
      if (!entry || !entry.file || entry.kind !== 'se') return;
      const ctx = ensureAudioCtx();
      if (!ctx || typeof fetch !== 'function') return;
      seLoading.add(audioId);
      fetch(`pet-pack://${packId}/${entry.file}`)
        .then((res) => (res && res.ok ? res.arrayBuffer() : null))
        .then((buf) => (buf ? ctx.decodeAudioData(buf) : null))
        .then((decoded) => {
          seLoading.delete(audioId);
          if (decoded && gen === preloadGen) seBuffers.set(audioId, decoded);
        })
        .catch(() => { seLoading.delete(audioId); });
    }

    function preloadBoundSe() {
      if (!manifest || !manifest.audio || !manifest.audioBindings || !packId) return;
      if (!ensureAudioCtx() || typeof fetch !== 'function') return;
      const gen = preloadGen;
      const ids = new Set();
      for (const list of Object.values(manifest.audioBindings)) {
        if (!Array.isArray(list)) continue;
        for (const id of list) {
          const e = manifest.audio[id];
          if (e && e.kind === 'se' && e.file) ids.add(id);
        }
      }
      for (const id of ids) decodeIntoCache(id, gen);
    }

    function configure({ packId: pid, manifest: m, sound, barSfx, voice, vol, ttsUrl, mute } = {}) {
      let packChanged = false;
      if (pid !== undefined && (pid || '') !== packId) { packId = pid || ''; packChanged = true; }
      if (m !== undefined && (m || null) !== manifest) { manifest = m || null; packChanged = true; }
      if (typeof sound === 'boolean') seEnabled = sound;
      if (typeof barSfx === 'boolean') barSfxEnabled = barSfx;
      if (typeof voice === 'boolean') voiceEnabled = voice;
      if (typeof mute === 'boolean') {
        muted = mute;
        if (muted) stopAll();
      }
      if (typeof vol === 'number' && Number.isFinite(vol)) volume = Math.max(0, Math.min(1, vol));
      if (typeof ttsUrl === 'string') ttsEndpoint = ttsUrl.trim();
      if (packChanged) {
        preloadGen += 1;
        seBuffers.clear();
        seLoading.clear();
        shuffleBags.clear();
        preloadBoundSe();
      }
    }

    function setTtsEndpoint(url) {
      ttsEndpoint = typeof url === 'string' ? url.trim() : '';
    }

    function isMuted() {
      return muted;
    }

    function setMuted(v) {
      muted = !!v;
      if (muted) stopAll();
      return muted;
    }

    function toggleMute() {
      return setMuted(!muted);
    }

    function getVolume() {
      return volume;
    }

    function setVolume(v) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        volume = Math.max(0, Math.min(1, v));
        for (const a of active) {
          try { a.volume = volume; } catch {}
        }
        for (const n of activeNodes) {
          try { n.gain.gain.value = n.kind === 'voice' ? volume : Math.min(1, volume * 0.85); } catch {}
        }
      }
      return volume;
    }

    function clearPendingVoiceTimers() {
      for (const tid of [...pendingTimers]) {
        clearTimeout(tid);
      }
      pendingTimers.clear();
    }

    function fadeOutAudio(el, fadeMs = 120) {
      if (!el) return;
      activeVoices.delete(el);
      if (el.__fadeTimer) {
        clearInterval(el.__fadeTimer);
        el.__fadeTimer = null;
      }
      const startVol = Number.isFinite(el.volume) ? el.volume : volume;
      if (fadeMs <= 0 || startVol <= 0.01) {
        active.delete(el);
        try { el.pause(); el.src = ''; } catch {}
        return;
      }
      const t0 = Date.now();
      el.__fadeTimer = setInterval(() => {
        const p = Math.min(1, (Date.now() - t0) / fadeMs);
        const ratio = 1 - p;
        try { el.volume = Math.max(0, startVol * ratio * ratio); } catch {}
        if (p >= 1) {
          clearInterval(el.__fadeTimer);
          el.__fadeTimer = null;
          active.delete(el);
          try { el.pause(); el.src = ''; } catch {}
        }
      }, 16);
      if (el.__fadeTimer && el.__fadeTimer.unref) el.__fadeTimer.unref();
    }

    function stopNativeVoicesOnly(fadeMs = 120) {
      let stoppedAny = false;
      for (const a of [...activeVoices]) {
        if (a && a.__isTts) continue;
        stoppedAny = true;
        fadeOutAudio(a, fadeMs);
      }
      return stoppedAny;
    }

    function stopVoices({ bumpSpeakGen = true, fadeMs = 120 } = {}) {
      let stoppedAny = false;
      voiceGen += 1;
      clearPendingVoiceTimers();
      if (bumpSpeakGen) speakGen += 1;
      for (const fn of [...activeAbort]) {
        stoppedAny = true;
        try { fn(fadeMs); } catch {}
      }
      activeAbort.clear();
      for (const a of [...activeVoices]) {
        stoppedAny = true;
        fadeOutAudio(a, fadeMs);
      }
      return stoppedAny;
    }

    function stopAll() {
      stopVoices({ bumpSpeakGen: true, fadeMs: 0 });
      for (const a of [...active]) {
        if (a && a.__fadeTimer) { clearInterval(a.__fadeTimer); a.__fadeTimer = null; }
        try { a.pause(); a.src = ''; } catch {}
      }
      active.clear();
      for (const n of activeNodes) {
        try { n.src.stop(); } catch {}
        try { n.src.disconnect(); n.gain.disconnect(); } catch {}
      }
      activeNodes.clear();
    }

    // Separate functional AI notification alerts from playful interactive bar SFX
    const NOTIFY_ONLY_EVENTS = new Set(['shuffle', 'proposal', 'victory']);

    function sfxAllowedFor(eventName, kind) {
      if (kind === 'voice') return voiceEnabled;
      if (NOTIFY_ONLY_EVENTS.has(eventName)) return seEnabled;
      return barSfxEnabled;
    }

    function playBufferInstant(buf, entry, offsetSec, volumeScale = 1) {
      const ctx = ensureAudioCtx();
      if (!ctx || !buf) return false;
      const vs = Math.max(0, Math.min(1, Number.isFinite(volumeScale) ? volumeScale : 1));
      if (vs <= 0.001) return false;
      try {
        if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
          ctx.resume().catch(() => {});
        }
        const src = ctx.createBufferSource();
        src.buffer = buf;
        const gain = ctx.createGain();
        gain.gain.value = (entry.kind === 'voice' ? volume : Math.min(1, volume * 0.85)) * vs;
        src.connect(gain);
        gain.connect(ctx.destination);
        const handle = { src, gain, kind: entry.kind, volumeScale: vs };
        activeNodes.add(handle);
        src.onended = () => {
          activeNodes.delete(handle);
          try { src.disconnect(); gain.disconnect(); } catch {}
        };
        const safeOffset = Math.max(0, Math.min(offsetSec, Math.max(0, buf.duration - 0.02)));
        src.start(0, safeOffset);
        return true;
      } catch {
        return false;
      }
    }

    function playById(audioId, eventName = '', { voicePolicy = 'interrupt', fadeMs = 120, breathMs = 70, volumeScale = 1 } = {}) {
      if (muted || !manifest || !manifest.audio || !packId) return null;
      const entry = manifest.audio[audioId];
      if (!entry || !entry.file) return null;
      if (!sfxAllowedFor(eventName || entry.category || '', entry.kind)) return null;
      if (entry.kind === 'voice' && voicePolicy === 'skipIfBusy' && activeVoices.size > 0) {
        return null;
      }

      const vs = Math.max(0, Math.min(1, Number.isFinite(volumeScale) ? volumeScale : 1));
      const trimMs = (typeof entry.trimStartMs === 'number' && entry.trimStartMs > 0) ? entry.trimStartMs : 0;
      const offsetSec = trimMs / 1000;
      const result = {
        played: vs > 0.001,
        silentTextOnly: vs <= 0.001,
        audioId,
        kind: entry.kind,
        category: entry.category || '',
        phase: typeof entry.phase === 'number' ? entry.phase : null,
        durationMs: Math.max(0, (entry.durationMs || 0) - trimMs),
        trimStartMs: trimMs,
        volumeScale: vs,
        ja: entry.ja || '',
        zh: entry.zh || '',
        en: entry.en || '',
      };

      if (vs <= 0.001) {
        return entry.kind === 'voice' ? result : null;
      }

      // Fast path: pre-decoded Web Audio buffer (<10ms instant acoustic response)
      if (entry.kind === 'se') {
        const cached = seBuffers.get(audioId);
        if (cached && playBufferInstant(cached, entry, offsetSec, vs)) {
          return result;
        }
        decodeIntoCache(audioId, preloadGen);
      }

      try {
        let hadActiveVoice = false;
        let myVoiceGen = voiceGen;
        if (entry.kind === 'voice') {
          // Single-channel voice mutex with soft fade-out + natural breath gap
          hadActiveVoice = stopVoices({ bumpSpeakGen: true, fadeMs });
          myVoiceGen = voiceGen;
        }
        const launch = () => {
          if (entry.kind === 'voice' && myVoiceGen !== voiceGen) return;
          if (muted) return;
          const el = new Audio(`pet-pack://${packId}/${entry.file}`);
          el.volume = (entry.kind === 'voice' ? volume : Math.min(1, volume * 0.85)) * vs;
          active.add(el);
          if (entry.kind === 'voice') activeVoices.add(el);
          const cleanup = () => {
            if (el.__fadeTimer) { clearInterval(el.__fadeTimer); el.__fadeTimer = null; }
            active.delete(el);
            activeVoices.delete(el);
          };
          el.addEventListener('ended', cleanup, { once: true });
          el.addEventListener('error', cleanup, { once: true });
          if (offsetSec > 0) {
            let sought = false;
            const applySeek = () => {
              if (sought) return;
              sought = true;
              try { el.currentTime = offsetSec; } catch {}
            };
            applySeek();
            if (typeof el.addEventListener === 'function') {
              el.addEventListener('loadedmetadata', applySeek, { once: true });
            }
          }
          const p = el.play();
          if (p && typeof p.catch === 'function') p.catch(cleanup);
        };
        if (entry.kind === 'voice' && hadActiveVoice && breathMs > 0) {
          const tid = setTimeout(() => {
            pendingTimers.delete(tid);
            launch();
          }, breathMs);
          if (tid && tid.unref) tid.unref();
          pendingTimers.add(tid);
        } else {
          launch();
        }
        return result;
      } catch {
        return null;
      }
    }

    function matchesTierPhase(phase, tier, yamiMode) {
      if (typeof phase !== 'number') return true;
      if (yamiMode) return phase >= 30;
      if (tier === 'C') return phase >= 30;
      if (tier === 'B') return phase >= 10 && phase <= 30;
      return phase <= 10;
    }

    function pickFromBag(bagKey, pool) {
      if (!Array.isArray(pool) || !pool.length) return '';
      if (pool.length === 1) return pool[0];
      const sig = pool.join('\u0001');
      let bag = shuffleBags.get(bagKey);
      if (!bag || bag.sig !== sig) {
        bag = { sig, queue: [], last: bag ? bag.last : '' };
        shuffleBags.set(bagKey, bag);
      }
      if (!bag.queue.length) {
        const next = pool.slice();
        for (let i = next.length - 1; i > 0; i--) {
          const j = Math.floor(rand() * (i + 1));
          [next[i], next[j]] = [next[j], next[i]];
        }
        if (bag.last && next.length > 1 && next[0] === bag.last) {
          const swapIdx = 1 + Math.floor(rand() * (next.length - 1));
          [next[0], next[swapIdx]] = [next[swapIdx], next[0]];
        }
        bag.queue = next;
      }
      const chosen = bag.queue.shift();
      bag.last = chosen;
      return chosen;
    }

    const EVENT_FALLBACK = {
      selfDrink: 'drinkWeak',
      drinkWeak: 'drink',
      drinkStrong: 'drink',
      drinkWater: 'drink',
      pukeStart: 'puke',
      pukeFall: 'puke',
      pukeYamiStart: 'pukeStart',
      pukeYami: 'puke',
      pukeEnd: 'puke',
      musicChill: 'chat',
      murmur: 'chat',
      keySwitch: 'accept',
      bellVoice: 'trick',
    };
    const LAYERED_SFX_EVENTS = new Set([
      'cheers', 'selfDrink', 'drinkWeak', 'drinkStrong', 'drinkWater',
      'puke', 'pukeFall', 'pukeYami', 'victory', 'keySwitch', 'trick',
    ]);

    function playEvent(eventName, { cooldownMs = 900, preferVoice = true, drunkTier = '', yamiMode = false, voicePolicy = 'interrupt', fadeMs = 120, breathMs = 70, volumeScale = 1 } = {}) {
      if (muted || !eventName || !manifest || !manifest.audioBindings) return null;
      if (!seEnabled && !barSfxEnabled && !voiceEnabled) return null;
      const now = Date.now();
      const prev = lastPlayed.get(eventName) || 0;
      if (now - prev < cooldownMs) return null;

      let resolvedEvent = eventName;
      let ids = manifest.audioBindings[resolvedEvent];
      if ((!Array.isArray(ids) || !ids.length) && EVENT_FALLBACK[eventName]) {
        resolvedEvent = EVENT_FALLBACK[eventName];
        ids = manifest.audioBindings[resolvedEvent];
      }
      if (!Array.isArray(ids) || !ids.length) return null;

      const eligible = ids.filter((id) => {
        const e = manifest.audio && manifest.audio[id];
        if (!e) return false;
        return sfxAllowedFor(eventName, e.kind);
      });
      if (!eligible.length) return null;

      let pool = eligible;
      let layeredSeId = '';
      if (preferVoice && voiceEnabled) {
        const voices = eligible.filter((id) => manifest.audio[id].kind === 'voice');
        if (voices.length) {
          pool = voices;
          const withText = pool.filter((id) => manifest.audio[id].zh);
          if (withText.length) pool = withText;
          if (drunkTier || yamiMode) {
            const tierPool = pool.filter((id) => matchesTierPhase(manifest.audio[id].phase, drunkTier, yamiMode));
            if (tierPool.length) pool = tierPool;
          }
          if (LAYERED_SFX_EVENTS.has(eventName)) {
            const nonVoices = eligible.filter((id) => manifest.audio[id].kind !== 'voice');
            if (nonVoices.length) layeredSeId = pickFromBag(`${resolvedEvent}|se`, nonVoices);
          }
        }
      }
      const bagKey = `${resolvedEvent}|${drunkTier || ''}|${yamiMode ? 'y' : 'n'}|${preferVoice ? 'v' : 's'}`;
      const chosen = pickFromBag(bagKey, pool);
      lastPlayed.set(eventName, now);
      if (layeredSeId) playById(layeredSeId, eventName, { voicePolicy: 'interrupt', fadeMs: 0, breathMs: 0, volumeScale });
      return playById(chosen, eventName, { voicePolicy, fadeMs, breathMs, volumeScale });
    }

    /**
     * Pick a clean reference voice clip from the pack for a given emotion/category,
     * for zero-shot or fine-tuned local TTS models (GPT-SoVITS / CosyVoice / Fish-Speech).
     */
    function pickReferenceVoice(emotion = 'chat', drunkTier = '') {
      if (!manifest || !manifest.audio) return null;
      const catMap = {
        welcome: 'welcome',
        proposal: 'proposal',
        waiting: 'proposal',
        accept: 'accept',
        approved: 'accept',
        reject: 'reject',
        denied: 'reject',
        cheers: 'cheers',
        drink: 'drink',
        victory: 'victory',
        done: 'victory',
        chat: 'chat',
      };
      const cat = catMap[emotion] || 'chat';
      const all = Object.entries(manifest.audio).filter(([, e]) => (
        e && e.kind === 'voice' && e.ja && e.durationMs >= 3200 && e.durationMs <= 8000
      ));
      let cands = all.filter(([, e]) => e.category === cat);
      if (drunkTier) {
        const tiered = cands.filter(([, e]) => matchesTierPhase(e.phase, drunkTier));
        if (tiered.length) cands = tiered;
      }
      if (!cands.length) cands = all;
      if (!cands.length) return null;
      const [id, entry] = cands[Math.floor(Math.random() * cands.length)];
      return {
        refAudioId: id,
        refAudioFile: entry.file,
        refTextJa: entry.ja || '',
        refTextZh: entry.zh || '',
        category: entry.category || cat,
        durationMs: entry.durationMs || 0,
      };
    }

    /**
     * Split spoken text into natural short clauses so the RTX 5080 local TTS server
     * can synthesize clause 0 in ~0.8-1.2s while prefetching clause 1+ during playback.
     */
    function splitSpokenSegments(rawText) {
      const text = String(rawText || '').replace(/\s+/g, ' ').trim();
      if (!text) return [];
      if (text.length <= 18) return [text];

      const rawSentences = text.match(/[^。！？!?；;\n]+[。！？!?；;\n]*/g) || [text];
      const pieces = [];
      for (const s of rawSentences) {
        const clean = s.trim();
        if (!clean) continue;
        if (clean.length <= 20) {
          pieces.push(clean);
          continue;
        }
        // Further split long clauses on commas/colons so clause 0 stays snappy
        const sub = clean.match(/[^，,、：:]+[，,、：:]*/g) || [clean];
        let acc = '';
        for (const part of sub) {
          if (!acc) {
            acc = part;
          } else if (acc.length < 7 || (acc.length + part.length <= 18)) {
            acc += part;
          } else {
            pieces.push(acc.trim());
            acc = part;
          }
        }
        if (acc.trim()) pieces.push(acc.trim());
      }

      // Merge any tiny dangling fragment (< 5 chars) into its neighbor for natural prosody
      const merged = [];
      for (const p of pieces) {
        if (!p) continue;
        if (merged.length && p.length < 5) {
          merged[merged.length - 1] += p;
        } else {
          merged.push(p);
        }
      }
      return merged.length ? merged : [text];
    }

    async function fetchTtsClip(segText, { lang, mode, emotion, ref }) {
      const cacheKey = `${mode}|${lang}|${emotion}|${ref ? ref.refAudioId : ''}|${segText}`;
      const cached = ttsCache.get(cacheKey);
      if (cached) return cached;
      try {
        const res = await fetch(ttsEndpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: segText,
            lang,
            mode,
            emotion,
            packId,
            refAudioId: ref ? ref.refAudioId : '',
            refAudioFile: ref ? ref.refAudioFile : '',
            refText: ref ? ref.refTextJa : '',
          }),
        });
        if (!res.ok) return null;
        const durSec = Number(res.headers && res.headers.get ? res.headers.get('x-tts-duration-sec') : 0);
        const durationMs = Number.isFinite(durSec) && durSec > 0 ? Math.round(durSec * 1000) : 0;
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const entry = { url, durationMs };
        if (ttsCache.size >= TTS_CACHE_MAX) {
          const oldestKey = ttsCache.keys().next().value;
          const oldest = ttsCache.get(oldestKey);
          ttsCache.delete(oldestKey);
          try { if (oldest && oldest.url) URL.revokeObjectURL(oldest.url); } catch {}
        }
        ttsCache.set(cacheKey, entry);
        return entry;
      } catch {
        return null;
      }
    }

    function playClipAndWait(clip, myGen, onPlaying) {
      return new Promise((resolve) => {
        if (myGen !== speakGen || muted || !voiceEnabled || !clip || !clip.url) {
          return resolve(false);
        }
        let el;
        try {
          el = new Audio(clip.url);
        } catch {
          return resolve(false);
        }
        el.volume = volume;
        el.__isTts = true;
        active.add(el);
        activeVoices.add(el);
        let settled = false;
        const done = (ok) => {
          if (settled) return;
          settled = true;
          active.delete(el);
          activeVoices.delete(el);
          activeAbort.delete(abortFn);
          resolve(ok);
        };
        const abortFn = (fadeMs = 120) => {
          fadeOutAudio(el, fadeMs);
          done(false);
        };
        activeAbort.add(abortFn);
        el.addEventListener('ended', () => done(true), { once: true });
        el.addEventListener('error', () => done(false), { once: true });
        try {
          const p = el.play();
          const fireStart = () => {
            if (settled || myGen !== speakGen) return;
            const durMs = clip.durationMs || (Number.isFinite(el.duration) && el.duration > 0 ? Math.round(el.duration * 1000) : 0);
            if (typeof onPlaying === 'function') {
              try { onPlaying(durMs); } catch {}
            }
          };
          if (p && typeof p.then === 'function') {
            p.then(fireStart, () => done(false));
          } else {
            fireStart();
          }
        } catch {
          done(false);
        }
      });
    }

    /**
     * Standard local TTS Voice Provider hook (e.g. local GPT-SoVITS / CosyVoice HTTP server).
     * Accepts either speak({ text, emotion, refAudioId, lang, drunkTier, onStart, onSegmentStart }) or legacy speak(text, opts).
     * Splits long replies into short clauses and pipelines clause N+1 synthesis while clause N plays,
     * invoking onStart/onSegmentStart at the exact moment audio playback begins for audio-visual sync.
     */
    async function speak(textOrReq, opts = {}) {
      if (muted || !ttsEndpoint || !voiceEnabled) return false;
      const req = (textOrReq && typeof textOrReq === 'object')
        ? textOrReq
        : { text: String(textOrReq || ''), ...opts };
      const text = String(req.text || '').trim();
      if (!text) return false;

      const myGen = ++speakGen;
      stopVoices({ bumpSpeakGen: false, fadeMs: 120 });
      const emotion = req.emotion || 'chat';
      const mode = req.mode === 'assistant' ? 'assistant' : 'daily';
      const lang = req.lang || (mode === 'assistant' ? 'zh' : 'ja');
      const ref = req.refAudioId && manifest && manifest.audio && manifest.audio[req.refAudioId]
        ? {
            refAudioId: req.refAudioId,
            refAudioFile: manifest.audio[req.refAudioId].file,
            refTextJa: manifest.audio[req.refAudioId].ja || '',
          }
        : pickReferenceVoice(emotion, req.drunkTier || '');

      const segments = req.noSplit ? [text] : splitSpokenSegments(text);
      const fetchOpts = { lang, mode, emotion, ref };
      let nextFetch = fetchTtsClip(segments[0], fetchOpts);
      let playedAny = false;

      for (let i = 0; i < segments.length; i++) {
        const clip = await nextFetch;
        if (myGen !== speakGen) return playedAny;
        if (!clip) {
          if (i === 0) return false;
          break;
        }
        // Prefetch segment i+1 while segment i plays on screen
        nextFetch = (i + 1 < segments.length) ? fetchTtsClip(segments[i + 1], fetchOpts) : null;
        if (i === 0) stopNativeVoicesOnly();
        const ok = await playClipAndWait(clip, myGen, (durationMs) => {
          const info = {
            segmentIndex: i,
            totalSegments: segments.length,
            isLast: i === segments.length - 1,
            text: segments[i],
            durationMs,
          };
          if (i === 0 && typeof req.onStart === 'function') req.onStart(info);
          if (typeof req.onSegmentStart === 'function') req.onSegmentStart(info);
        });
        if (ok) playedAny = true;
        else if (i === 0) return false;
        if (myGen !== speakGen) return playedAny;
      }
      return playedAny;
    }

    return {
      configure,
      setTtsEndpoint,
      isMuted,
      setMuted,
      toggleMute,
      getVolume,
      setVolume,
      playEvent,
      playById,
      pickFromBag,
      pickReferenceVoice,
      splitSpokenSegments,
      speak,
      stopVoices,
      isVoicePlaying: () => activeVoices.size > 0,
      stopAll,
    };
  }

  return { createAudioEngine };
});

(function (root) {
  'use strict';

  function createAudioEngine() {
    let packId = '';
    let manifest = null;
    let seEnabled = true;      // AI host notification SFX/ME (paired with panel sound; muteable when web dashboard is open)
    let barSfxEnabled = true;  // Interactive bar toy SFX (bell, coin, drink, tarot, click)
    let voiceEnabled = true;
    let muted = false;
    let volume = 0.65;
    let ttsEndpoint = '';
    const lastPlayed = new Map();
    const active = new Set();
    const activeNodes = new Set(); // Web Audio { src, gain, kind }
    const seBuffers = new Map();   // audioId -> AudioBuffer (pre-decoded in RAM for <10ms latency)
    const seLoading = new Set();   // audioId currently fetching/decoding
    let audioCtx = null;
    let preloadGen = 0;
    const ttsCache = new Map(); // key -> Blob URL (bounded LRU)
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

    function stopAll() {
      for (const a of active) {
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

    function playBufferInstant(buf, entry, offsetSec) {
      const ctx = ensureAudioCtx();
      if (!ctx || !buf) return false;
      try {
        if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
          ctx.resume().catch(() => {});
        }
        const src = ctx.createBufferSource();
        src.buffer = buf;
        const gain = ctx.createGain();
        gain.gain.value = entry.kind === 'voice' ? volume : Math.min(1, volume * 0.85);
        src.connect(gain);
        gain.connect(ctx.destination);
        const handle = { src, gain, kind: entry.kind };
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

    function playById(audioId, eventName = '') {
      if (muted || !manifest || !manifest.audio || !packId) return null;
      const entry = manifest.audio[audioId];
      if (!entry || !entry.file) return null;
      if (!sfxAllowedFor(eventName || entry.category || '', entry.kind)) return null;

      const trimMs = (typeof entry.trimStartMs === 'number' && entry.trimStartMs > 0) ? entry.trimStartMs : 0;
      const offsetSec = trimMs / 1000;
      const result = {
        played: true,
        audioId,
        kind: entry.kind,
        category: entry.category || '',
        phase: typeof entry.phase === 'number' ? entry.phase : null,
        durationMs: Math.max(0, (entry.durationMs || 0) - trimMs),
        trimStartMs: trimMs,
        ja: entry.ja || '',
        zh: entry.zh || '',
        en: entry.en || '',
      };

      // Fast path: pre-decoded Web Audio buffer (<10ms instant acoustic response)
      if (entry.kind === 'se') {
        const cached = seBuffers.get(audioId);
        if (cached && playBufferInstant(cached, entry, offsetSec)) {
          return result;
        }
        decodeIntoCache(audioId, preloadGen);
      }

      try {
        const el = new Audio(`pet-pack://${packId}/${entry.file}`);
        el.volume = entry.kind === 'voice' ? volume : Math.min(1, volume * 0.85);
        active.add(el);
        const cleanup = () => active.delete(el);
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

    function playEvent(eventName, { cooldownMs = 900, preferVoice = true, drunkTier = '', yamiMode = false } = {}) {
      if (muted || !eventName || !manifest || !manifest.audioBindings) return null;
      if (!seEnabled && !barSfxEnabled && !voiceEnabled) return null;
      const now = Date.now();
      const prev = lastPlayed.get(eventName) || 0;
      if (now - prev < cooldownMs) return null;

      const ids = manifest.audioBindings[eventName];
      if (!Array.isArray(ids) || !ids.length) return null;

      const eligible = ids.filter((id) => {
        const e = manifest.audio && manifest.audio[id];
        if (!e) return false;
        return sfxAllowedFor(eventName, e.kind);
      });
      if (!eligible.length) return null;

      let pool = eligible;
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
        }
      }
      const chosen = pool[Math.floor(Math.random() * pool.length)];
      lastPlayed.set(eventName, now);
      return playById(chosen, eventName);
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
        e && e.kind === 'voice' && e.ja && e.durationMs >= 2000 && e.durationMs <= 8000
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
     * Standard local TTS Voice Provider hook (e.g. local GPT-SoVITS / CosyVoice HTTP server).
     * Accepts either speak({ text, emotion, refAudioId, lang, drunkTier }) or legacy speak(text, opts).
     * Automatically attaches a matching reference voice clip & transcript; silently returns false
     * when ttsEndpoint is unset or unreachable so callers can fall back to the built-in Ogg pool.
     */
    async function speak(textOrReq, opts = {}) {
      if (muted || !ttsEndpoint || !voiceEnabled) return false;
      const req = (textOrReq && typeof textOrReq === 'object')
        ? textOrReq
        : { text: String(textOrReq || ''), ...opts };
      const text = String(req.text || '').trim();
      if (!text) return false;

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

      const cacheKey = `${mode}|${lang}|${emotion}|${ref ? ref.refAudioId : ''}|${text}`;
      let url = ttsCache.get(cacheKey);
      try {
        if (!url) {
          const res = await fetch(ttsEndpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text,
              lang,
              mode,
              emotion,
              packId,
              refAudioId: ref ? ref.refAudioId : '',
              refAudioFile: ref ? ref.refAudioFile : '',
              refText: ref ? ref.refTextJa : '',
            }),
          });
          if (!res.ok) return false;
          const blob = await res.blob();
          url = URL.createObjectURL(blob);
          if (ttsCache.size >= TTS_CACHE_MAX) {
            const oldestKey = ttsCache.keys().next().value;
            const oldestUrl = ttsCache.get(oldestKey);
            ttsCache.delete(oldestKey);
            try { URL.revokeObjectURL(oldestUrl); } catch {}
          }
          ttsCache.set(cacheKey, url);
        }
        const el = new Audio(url);
        el.volume = volume;
        active.add(el);
        const cleanup = () => active.delete(el);
        el.addEventListener('ended', cleanup, { once: true });
        el.addEventListener('error', cleanup, { once: true });
        await el.play();
        return true;
      } catch {
        return false;
      }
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
      pickReferenceVoice,
      speak,
      stopAll,
    };
  }

  root.PetAudioEngine = { createAudioEngine };
})(window);

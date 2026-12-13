(function (root) {
  'use strict';

  function createAudioEngine() {
    let packId = '';
    let manifest = null;
    let seEnabled = true;
    let voiceEnabled = true;
    let volume = 0.65;
    let ttsEndpoint = '';
    const lastPlayed = new Map();
    const active = new Set();

    function configure({ packId: pid, manifest: m, sound, voice, vol, ttsUrl } = {}) {
      if (pid !== undefined) packId = pid || '';
      if (m !== undefined) manifest = m || null;
      if (typeof sound === 'boolean') seEnabled = sound;
      if (typeof voice === 'boolean') voiceEnabled = voice;
      if (typeof vol === 'number' && Number.isFinite(vol)) volume = Math.max(0, Math.min(1, vol));
      if (typeof ttsUrl === 'string') ttsEndpoint = ttsUrl.trim();
    }

    function setTtsEndpoint(url) {
      ttsEndpoint = typeof url === 'string' ? url.trim() : '';
    }

    function stopAll() {
      for (const a of active) {
        try { a.pause(); a.src = ''; } catch {}
      }
      active.clear();
    }

    function playById(audioId) {
      if (!manifest || !manifest.audio || !packId) return false;
      const entry = manifest.audio[audioId];
      if (!entry || !entry.file) return false;
      if (entry.kind === 'voice' && !voiceEnabled) return false;
      if (entry.kind !== 'voice' && !seEnabled) return false;

      try {
        const el = new Audio(`pet-pack://${packId}/${entry.file}`);
        el.volume = entry.kind === 'voice' ? volume : Math.min(1, volume * 0.8);
        active.add(el);
        const cleanup = () => active.delete(el);
        el.addEventListener('ended', cleanup, { once: true });
        el.addEventListener('error', cleanup, { once: true });
        const p = el.play();
        if (p && typeof p.catch === 'function') p.catch(cleanup);
        return true;
      } catch {
        return false;
      }
    }

    function playEvent(eventName, { cooldownMs = 900, preferVoice = true } = {}) {
      if (!eventName || !manifest || !manifest.audioBindings) return false;
      if (!seEnabled && !voiceEnabled) return false;
      const now = Date.now();
      const prev = lastPlayed.get(eventName) || 0;
      if (now - prev < cooldownMs) return false;

      const ids = manifest.audioBindings[eventName];
      if (!Array.isArray(ids) || !ids.length) return false;

      const eligible = ids.filter((id) => {
        const e = manifest.audio && manifest.audio[id];
        if (!e) return false;
        return e.kind === 'voice' ? voiceEnabled : seEnabled;
      });
      if (!eligible.length) return false;

      let pool = eligible;
      if (preferVoice && voiceEnabled) {
        const voices = eligible.filter((id) => manifest.audio[id].kind === 'voice');
        if (voices.length) pool = voices;
      }
      const chosen = pool[Math.floor(Math.random() * pool.length)];
      lastPlayed.set(eventName, now);
      return playById(chosen);
    }

    /**
     * Reserved local TTS hook (e.g. local GPT-SoVITS HTTP server).
     * Disabled by default when ttsEndpoint is empty.
     */
    async function speak(text, opts = {}) {
      if (!ttsEndpoint || !voiceEnabled || !text) return false;
      try {
        const res = await fetch(ttsEndpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: String(text), ...opts }),
        });
        if (!res.ok) return false;
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const el = new Audio(url);
        el.volume = volume;
        active.add(el);
        const cleanup = () => { active.delete(el); URL.revokeObjectURL(url); };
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
      playEvent,
      playById,
      speak,
      stopAll,
    };
  }

  root.PetAudioEngine = { createAudioEngine };
})(window);

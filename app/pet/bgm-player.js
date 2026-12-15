(function (root) {
  'use strict';

  const LOOP_MODES = ['list', 'one', 'shuffle'];

  /**
   * Extensible BGM player engine for Femme Soule's gramophone.
   * Built around pluggable track sources (`game-bgm` today; `local-folder` / `navidrome` later)
   * so adding external music sources only registers a new provider without rewriting UI.
   */
  function createBgmPlayer({ createAudio } = {}) {
    const AudioCtor = createAudio || ((src) => (typeof Audio !== 'undefined' ? new Audio(src) : null));
    const sources = new Map(); // sourceId -> { id, label, tracks: [{ id, title, group, url, durationMs, artist? }] }
    let activeSourceId = '';
    let trackIndex = 0;
    let playing = false;
    let muted = false;
    let volume = 0.35;
    let loopMode = 'list'; // 'list' | 'one' | 'shuffle'
    let duckFactor = 1.0;
    let duckTimer = null;
    let tickTimer = null;
    let el = null;
    let loadedUrl = '';
    const listeners = new Set();

    function currentSource() {
      return sources.get(activeSourceId) || null;
    }

    function tracksOf() {
      const s = currentSource();
      return s ? s.tracks : [];
    }

    function currentTrack() {
      const list = tracksOf();
      if (!list.length) return null;
      if (trackIndex < 0 || trackIndex >= list.length) trackIndex = 0;
      return list[trackIndex] || null;
    }

    function effectiveVolume() {
      if (muted) return 0;
      return Math.max(0, Math.min(1, volume * duckFactor));
    }

    function syncAudioVolume() {
      if (!el) return;
      try {
        el.volume = effectiveVolume();
        el.muted = muted;
      } catch {}
    }

    function snapshot() {
      const list = tracksOf();
      const tr = currentTrack();
      const curSec = (el && Number.isFinite(el.currentTime)) ? el.currentTime : 0;
      const elDur = (el && Number.isFinite(el.duration) && el.duration > 0) ? el.duration : 0;
      const durSec = elDur || (tr && tr.durationMs ? tr.durationMs / 1000 : 0);
      return {
        playing,
        muted,
        volume,
        loopMode,
        sourceId: activeSourceId,
        sources: [...sources.values()].map((s) => ({ id: s.id, label: s.label, count: s.tracks.length })),
        track: tr ? { id: tr.id, title: tr.title, group: tr.group || 'bar', artist: tr.artist || '', durationMs: tr.durationMs || 0 } : null,
        index: list.length ? trackIndex : -1,
        total: list.length,
        currentSec: Math.max(0, curSec),
        durationSec: Math.max(0, durSec),
        tracks: list.map((t) => ({ id: t.id, title: t.title, group: t.group || 'bar', artist: t.artist || '', durationMs: t.durationMs || 0 })),
      };
    }

    function emit() {
      const snap = snapshot();
      for (const fn of listeners) {
        try { fn(snap); } catch {}
      }
    }

    function startTicker() {
      if (tickTimer) return;
      tickTimer = setInterval(() => {
        if (playing) emit();
      }, 500);
    }

    function stopTicker() {
      if (!tickTimer) return;
      clearInterval(tickTimer);
      tickTimer = null;
    }

    function ensureEl() {
      if (el) return el;
      const a = AudioCtor('');
      if (!a) return null;
      el = a;
      el.preload = 'auto';
      if (typeof el.addEventListener === 'function') {
        el.addEventListener('ended', () => {
          if (loopMode === 'one') {
            try { el.currentTime = 0; } catch {}
            playCurrent();
            return;
          }
          next(true);
        });
        el.addEventListener('loadedmetadata', () => emit());
        el.addEventListener('error', () => {
          playing = false;
          stopTicker();
          emit();
        });
      }
      return el;
    }

    function loadTrack(tr) {
      if (!tr || !tr.url) return false;
      const a = ensureEl();
      if (!a) return false;
      if (loadedUrl !== tr.url) {
        loadedUrl = tr.url;
        a.src = tr.url;
        try { a.currentTime = 0; } catch {}
      }
      a.loop = loopMode === 'one';
      syncAudioVolume();
      return true;
    }

    function playCurrent() {
      const tr = currentTrack();
      if (!tr) {
        playing = false;
        stopTicker();
        emit();
        return false;
      }
      const ok = loadTrack(tr);
      playing = true;
      startTicker();
      if (ok && el && typeof el.play === 'function') {
        const p = el.play();
        if (p && typeof p.catch === 'function') {
          p.catch(() => {
            playing = false;
            stopTicker();
            emit();
          });
        }
      }
      emit();
      return true;
    }

    function registerSource({ id, label, tracks = [] } = {}) {
      if (!id) return;
      const clean = tracks
        .filter((t) => t && t.id && t.url)
        .map((t) => ({
          id: String(t.id),
          title: String(t.title || t.id),
          group: String(t.group || 'bar'),
          artist: String(t.artist || ''),
          url: String(t.url),
          durationMs: Number(t.durationMs) || 0,
        }));
      sources.set(id, { id, label: String(label || id), tracks: clean });
      if (!activeSourceId || activeSourceId === id) {
        activeSourceId = id;
        if (trackIndex >= clean.length) trackIndex = 0;
      }
      emit();
    }

    function setSource(id) {
      if (!sources.has(id) || id === activeSourceId) return false;
      const wasPlaying = playing;
      pause();
      activeSourceId = id;
      trackIndex = 0;
      loadedUrl = '';
      if (wasPlaying) playCurrent();
      else emit();
      return true;
    }

    function cycleSource() {
      const ids = [...sources.keys()];
      if (ids.length <= 1) return false;
      const idx = ids.indexOf(activeSourceId);
      return setSource(ids[(idx + 1) % ids.length]);
    }

    function handleCommand(msg) {
      if (!msg || !msg.action) return;
      const p = msg.payload || {};
      if (msg.action === 'toggle') toggle();
      else if (msg.action === 'play') play(p.trackId);
      else if (msg.action === 'pause') pause();
      else if (msg.action === 'next') next();
      else if (msg.action === 'prev') prev();
      else if (msg.action === 'seek') seek(Number(p.sec) || 0);
      else if (msg.action === 'volume') setVolume(Number(p.volume));
      else if (msg.action === 'cycleLoop') cycleLoopMode();
      else if (msg.action === 'setLoop') setLoopMode(p.mode);
      else if (msg.action === 'setSource') setSource(p.sourceId);
      else if (msg.action === 'cycleSource') cycleSource();
    }

    function configure({ packId, manifest, volume: vol, loopMode: lm, trackId, muted: m } = {}) {
      if (typeof vol === 'number' && Number.isFinite(vol)) {
        volume = Math.max(0, Math.min(1, vol));
        syncAudioVolume();
      }
      if (lm && LOOP_MODES.includes(lm)) {
        loopMode = lm;
        if (el) el.loop = loopMode === 'one';
      }
      if (typeof m === 'boolean') {
        muted = m;
        syncAudioVolume();
      }
      if (manifest && packId && Array.isArray(manifest.bgmTracks)) {
        const list = manifest.bgmTracks.map((t) => ({
          id: t.id,
          title: t.title || t.id,
          group: t.group || 'bar',
          artist: 'Drunken Goddess Reflux OST',
          url: `pet-pack://${packId}/${t.file}`,
          durationMs: t.durationMs || 0,
        }));
        registerSource({ id: 'game-bgm', label: '游戏原声', tracks: list });
      }
      if (trackId) {
        const idx = tracksOf().findIndex((t) => t.id === trackId);
        if (idx >= 0) trackIndex = idx;
      }
      emit();
    }

    function play(trackId) {
      if (trackId) {
        const idx = tracksOf().findIndex((t) => t.id === trackId);
        if (idx >= 0) trackIndex = idx;
      }
      return playCurrent();
    }

    function playGroup(group, { onlyIfPlaying = false } = {}) {
      if (onlyIfPlaying && !playing) return false;
      const list = tracksOf();
      const cands = list.map((t, i) => ({ t, i })).filter((x) => x.t.group === group);
      if (!cands.length) return false;
      const pick = cands[Math.floor(Math.random() * cands.length)];
      trackIndex = pick.i;
      return playCurrent();
    }

    function pause() {
      playing = false;
      stopTicker();
      if (el && typeof el.pause === 'function') {
        try { el.pause(); } catch {}
      }
      emit();
    }

    function toggle() {
      if (playing) { pause(); return false; }
      return playCurrent();
    }

    function next(fromAuto = false) {
      const list = tracksOf();
      if (!list.length) return null;
      if (loopMode === 'shuffle' && list.length > 1) {
        let pick = trackIndex;
        for (let i = 0; i < 6 && pick === trackIndex; i++) {
          pick = Math.floor(Math.random() * list.length);
        }
        trackIndex = pick;
      } else {
        trackIndex = (trackIndex + 1) % list.length;
      }
      if (playing || fromAuto) playCurrent();
      else {
        loadedUrl = '';
        emit();
      }
      return currentTrack();
    }

    function prev() {
      const list = tracksOf();
      if (!list.length) return null;
      // If more than 4 seconds into track, restart current track first (standard player UX)
      if (el && Number.isFinite(el.currentTime) && el.currentTime > 4) {
        try { el.currentTime = 0; } catch {}
        emit();
        return currentTrack();
      }
      trackIndex = (trackIndex - 1 + list.length) % list.length;
      if (playing) playCurrent();
      else {
        loadedUrl = '';
        emit();
      }
      return currentTrack();
    }

    function seek(sec) {
      if (!Number.isFinite(sec)) return;
      const tr = currentTrack();
      if (tr) loadTrack(tr);
      if (el) {
        const maxDur = (Number.isFinite(el.duration) && el.duration > 0)
          ? el.duration
          : (tr && tr.durationMs ? tr.durationMs / 1000 : 0);
        const clamped = Math.max(0, maxDur > 0 ? Math.min(maxDur - 0.1, sec) : sec);
        try { el.currentTime = clamped; } catch {}
      }
      emit();
    }

    function setVolume(v) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        volume = Math.max(0, Math.min(1, v));
        syncAudioVolume();
        emit();
      }
      return volume;
    }

    function setLoopMode(mode) {
      if (!LOOP_MODES.includes(mode)) return loopMode;
      loopMode = mode;
      if (el) el.loop = loopMode === 'one';
      emit();
      return loopMode;
    }

    function cycleLoopMode() {
      const nextMode = LOOP_MODES[(LOOP_MODES.indexOf(loopMode) + 1) % LOOP_MODES.length];
      return setLoopMode(nextMode);
    }

    function setMuted(v) {
      muted = !!v;
      syncAudioVolume();
      emit();
      return muted;
    }

    function duck(durationMs = 2400) {
      if (!playing) return;
      duckFactor = 0.32;
      syncAudioVolume();
      if (duckTimer) clearTimeout(duckTimer);
      duckTimer = setTimeout(() => {
        duckTimer = null;
        duckFactor = 1.0;
        syncAudioVolume();
      }, Math.max(600, Math.min(12000, durationMs)));
    }

    function onChange(fn) {
      if (typeof fn !== 'function') return () => {};
      listeners.add(fn);
      return () => listeners.delete(fn);
    }

    function destroy() {
      pause();
      if (duckTimer) clearTimeout(duckTimer);
      duckTimer = null;
      listeners.clear();
    }

    return {
      configure,
      registerSource,
      setSource,
      cycleSource,
      handleCommand,
      play,
      playGroup,
      pause,
      toggle,
      next,
      prev,
      seek,
      setVolume,
      setLoopMode,
      cycleLoopMode,
      setMuted,
      duck,
      isPlaying: () => playing,
      getState: snapshot,
      onChange,
      destroy,
    };
  }

  const api = { createBgmPlayer, LOOP_MODES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.PetBgmPlayer = api;
})(typeof window !== 'undefined' ? window : globalThis);

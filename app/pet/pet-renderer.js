(function () {
  'use strict';

  const canvas = document.getElementById('c');
  const ctx = canvas.getContext('2d');

  const stage = window.PetVideoStage.createVideoStage();
  const bar = window.PetBarStage ? window.PetBarStage.createBarStage() : null;
  const glasses = window.PetBarGlasses ? window.PetBarGlasses.createBarGlasses() : null;
  const props = window.PetBarProps ? window.PetBarProps.createBarProps() : null;
  let propHover = '';
  const fx = window.PetParticlesAndMascot.createParticlesAndMascot();
  const audio = window.PetAudioEngine.createAudioEngine();
  const bgm = window.PetBgmPlayer ? window.PetBgmPlayer.createBgmPlayer() : null;
  let voiceAssistant = null;
  if (bgm) bgm.onChange((st) => window.pet && window.pet.reportBgmState && window.pet.reportBgmState(st));

  let manifest = null;
  let packId = 'femme-soule';
  let loadingPackId = '';
  let cfg = {
    scale: 1.0,
    debug: false,
    touchMode: false,
    petSound: true,
    petBarSfx: true,
    petVoice: true,
    petMuted: false,
    petAutoVoiceVol: 0.65,
    petAutoVoiceFreq: 'normal',
    alwaysOnTop: true,
    personaMode: 'auto',
    packId: 'femme-soule',
    barMode: 'full', // full | counter | none
    aspect: '16:9',
    drunk: 0,
    breakNag: true,
    canvasW: 640,
    canvasH: 360,
  };
  let hoverGlass = -1;

  const sm = window.PetStateMachine.createStateMachine({
    drunk: 0,
    onDrunkChange: (v) => {
      if (window.pet && window.pet.setDrunk) window.pet.setDrunk(v);
    },
  });

  // Spring physics for drag tilt (±8 deg) and subtle cursor parallax (±4px)
  const spring = { tilt: 0, vel: 0, px: 0, py: 0, targetPx: 0, targetPy: 0 };
  let lastPointer = { x: -1, y: -1, inWindow: false };
  let lastHitSent = null;
  let lastShapeAt = 0;
  let dragState = null; // { pointerId, startX, startY, moved, isTouch, isResize }
  let fakeHour = null, demoVoicePhase = '', demoVoiceMode = '', smtcPlaying = false;
  let mediaArt = { isNcm: false, playing: false, title: '', artist: '', coverUrl: '' };
  let lastBreakNagAt = Date.now(), focusUntil = 0;
  let lastFrameAt = performance.now();
  // Radial hypnosis reveal transition when ringing the handbell (1:1 <-> 16:9)
  let stageReveal = null; // { dir: 'in'|'out', t0, dur, finishSent }
  let pendingExpandReveal = false;

  function logicalSize() {
    const h = cfg.canvasH || (manifest && manifest.canvas && manifest.canvas.height) || 360;
    const w = cfg.canvasW || h;
    return { w, h };
  }

  function syncCanvasSize() {
    const { w, h } = logicalSize();
    const s = Math.max(0.5, Number(cfg.scale) || 1.0);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cssW = Math.round(w * s);
    const cssH = Math.round(h * s);
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    const pw = Math.round(cssW * dpr);
    const ph = Math.round(cssH * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    return { w, h, cssW, cssH, dpr, scale: s };
  }

  async function refreshPack(nextPackId) {
    const target = nextPackId || 'builtin';
    if (target === loadingPackId) return;
    loadingPackId = target;
    packId = target;
    let packInfo = null;
    if (packId === 'builtin' || !window.pet || !window.pet.getPackInfo) {
      manifest = null;
    } else {
      try {
        packInfo = await window.pet.getPackInfo(packId);
        manifest = packInfo && packInfo.manifest ? packInfo.manifest : null;
      } catch {
        manifest = null;
      }
    }
    loadingPackId = '';
    sm.setManifest(manifest);
    stage.configure(manifest ? packId : '', manifest);
    if (bar) bar.configure(manifest ? packId : '', manifest);
    if (glasses) glasses.configure(manifest ? packId : '', manifest);
    if (props) props.configure(manifest ? packId : '', manifest);
    fx.configure(manifest ? packId : '', manifest);
    audio.configure({
      packId: manifest ? packId : '',
      manifest,
      sound: cfg.petSound !== false,
      barSfx: cfg.petBarSfx !== false,
      voice: cfg.petVoice !== false,
      mute: !!cfg.petMuted,
      ttsUrl: typeof cfg.ttsEndpoint === 'string' ? cfg.ttsEndpoint : '',
    });
    if (bgm) {
      bgm.configure({
        packId: manifest ? packId : '',
        manifest,
        volume: typeof cfg.bgmVolume === 'number' ? cfg.bgmVolume : 0.35,
        loopMode: cfg.bgmLoopMode || 'list',
        trackId: cfg.bgmTrackId || '',
      });
      if (packInfo && packInfo.soundtrack && Array.isArray(packInfo.soundtrack.tracks) && packInfo.soundtrack.tracks.length) {
        bgm.registerSource(packInfo.soundtrack);
        bgm.setSource(cfg.bgmSourceId || 'steam-ost');
        if (cfg.bgmTrackId) bgm.configure({ trackId: cfg.bgmTrackId });
      }
    }
    syncCanvasSize();
  }

  // Play audio event and, when syncVoice is requested, sync the bubble to the exact official
  // Chinese translation of the voice line being spoken.
  const FAST_COOLDOWN = { click: 100, coin: 220, bell: 300 };
  const AUTO_VOICE_EVENTS = new Set(['murmur', 'selfDrink', 'musicChill']);
  function applyAudio(ev, { syncVoice = false, now = Date.now(), cooldownMs, voicePolicy = 'interrupt', volumeScale } = {}) {
    if (!ev) return null;
    const tier = window.PetStateMachine.drunkTierOf(sm.state.drunk);
    const yamiMode = sm.isYamiActive(now, fakeHour);
    const cd = typeof cooldownMs === 'number' ? cooldownMs : (FAST_COOLDOWN[ev] ?? 900);
    const autoScale = typeof cfg.petAutoVoiceVol === 'number' && Number.isFinite(cfg.petAutoVoiceVol)
      ? Math.max(0, Math.min(1, cfg.petAutoVoiceVol))
      : 0.65;
    const vs = typeof volumeScale === 'number'
      ? volumeScale
      : (AUTO_VOICE_EVENTS.has(ev) ? autoScale : 1);
    const res = audio.playEvent(ev, { cooldownMs: cd, drunkTier: tier, yamiMode, voicePolicy, volumeScale: vs });
    if (res && res.kind === 'voice' && res.played) {
      if (bgm) bgm.duck(Math.max(1600, res.durationMs || 2400));
      if (res.durationMs > 0 && sm.extendOverrideForAudio) {
        if (ev === 'cheers') sm.extendOverrideForAudio('cheers', res.durationMs, now);
        else if (ev === 'pukeStart') sm.extendOverrideForAudio('puke', res.durationMs, now);
      }
    }
    if (res && syncVoice && res.zh) {
      sm.syncVoiceLine(res.zh, now, Math.max(3600, (res.durationMs || 0) + 900));
    }
    return res;
  }

  function endActiveGesture() {
    if (!dragState) return;
    const { isResize } = dragState;
    dragState = null;
    sm.setDragging(false);
    if (window.pet) window.pet.gesture(isResize ? 'resize-end' : 'drag-end');
  }

  // ---- Pointer interaction ----
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.button !== 2) return;
    const { w, h, cssW, cssH } = syncCanvasSize();
    const lx = (e.clientX / cssW) * w;
    const ly = (e.clientY / cssH) * h;

    if (e.button === 2) {
      if (props && props.hit(lx, ly) === 'voice' && voiceAssistant) { voiceAssistant.toggleMode(); applyAudio('click'); return; }
      if (window.pet && window.pet.openContextMenu) window.pet.openContextMenu();
      return;
    }

    // 1. Click floating collectible soul
    if (fx.hitSoul(lx, ly)) {
      const r = sm.collectSoul(Date.now());
      applyAudio(r.audioEvent);
      return;
    }

    // 2. Click collapsed mascot (usagi rabbit) -> expand panel
    if (fx.hitMascot(lx, ly)) {
      applyAudio('click');
      if (window.pet && window.pet.panelExpand) window.pet.panelExpand();
      return;
    }

    // 3. Counter props and invisible corner resize grip
    const ph = props ? props.hit(lx, ly) : '';
    if (ph === 'grip') {
      dragState = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, moved: true, isTouch: e.pointerType === 'touch', isResize: true };
      try { canvas.setPointerCapture(e.pointerId); } catch {}
      if (window.pet) {
        if (dragState.isTouch) window.pet.gesture('resize-start', e.clientX, e.clientY);
        else window.pet.gesture('resize-start');
      }
      return;
    }
    if (ph && onProp(ph)) return;

    // 4. Click a glass: a session's glass opens the panel; an empty glass plays shot roulette
    const gi = glasses && cfg.barMode !== 'none' ? glasses.hit(lx, ly) : -1;
    if (gi >= 0) {
      const slot = glasses.slotAt(gi);
      if (slot && slot.id) {
        glasses.play(gi, 'select');
        applyAudio('click');
        if (window.pet && window.pet.panelExpand) window.pet.panelExpand(slot.id);
      } else {
        glasses.play(gi, 'select');
        const r = sm.pickShot(gi, Date.now());
        applyAudio(r.audioEvent, { syncVoice: !!r.syncVoice });
      }
      return;
    }

    // 5. Otherwise start dragging the window
    const isTouch = e.pointerType === 'touch';
    dragState = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, moved: false, isTouch, isResize: false };
    try { canvas.setPointerCapture(e.pointerId); } catch {}
  });

  function onProp(ph) {
    const now = Date.now();
    if (ph === 'menu-outside') { props.closeMenu(); return true; }
    if (ph === 'key-outside') { props.closeKeyShelf(); return true; }
    if (ph === 'spell-outside') { props.closeSpellFan(); return true; }
    if (ph.startsWith('spell:')) {
      const sp = props.castSpell(ph.slice(6));
      if (sp && window.PetBarDecor) {
        window.PetBarDecor.executeSpell(sp.id, {
          now, sm, props, bgm, cfg, petApi: window.pet,
          getFocusUntil: () => focusUntil, setFocusUntil: (v) => { focusUntil = v; }, resetBreakNag: (t) => { lastBreakNagAt = t; },
        });
      }
      applyAudio('trick', { syncVoice: false, now, cooldownMs: 500 });
      return true;
    }
    if (ph.startsWith('drink:')) {
      const id = ph.slice(6);
      props.closeMenu();
      props.setBottle(id);
      const r = sm.feedDrink(id, now);
      if (r.drinkEffect === 'rest-reset' || r.drinkEffect === 'force-break') lastBreakNagAt = now;
      else if (r.drinkEffect === 'relax' && bgm) bgm.playGroup('bar', { onlyIfPlaying: true });
      else if (r.drinkEffect === 'sprint') { const { w, h } = logicalSize(); fx.spawnCelebrate(w, h); if (bgm && r.drunk >= 60) bgm.playGroup('battle', { onlyIfPlaying: true }); }
      applyAudio(r.audioEvent, { syncVoice: !!r.syncVoice, now });
      return true;
    }
    if (ph === 'bottle') {
      props.openMenu();
      applyAudio('click');
      return true;
    }
    if (ph === 'key') {
      props.openKeyShelf();
      applyAudio('click');
      return true;
    }
    if (ph.startsWith('keypick:')) {
      const kid = ph.slice(8);
      props.closeKeyShelf();
      props.setActiveKey(kid);
      const r = sm.selectKey(kid, now);
      cfg.personaMode = r.personaMode;
      if (window.pet && window.pet.setPersonaMode) window.pet.setPersonaMode(r.personaMode);
      applyAudio(r.audioEvent, { syncVoice: !!r.syncVoice, now, cooldownMs: 400 });
      return true;
    }
    if (ph === 'bell') {
      if (stageReveal) return true;
      props.ringBell();
      applyAudio('bell');
      if (Math.random() < 0.4) applyAudio('bellVoice', { syncVoice: true, now, cooldownMs: 4000 });
      const isFull = cfg.barMode === 'full';
      const isWideCanvas = logicalSize().w / logicalSize().h >= 1.35;
      if (isFull) {
        // Pure in-canvas contraction (zero win.setBounds / zero DWM SwapChain flicker!)
        stageReveal = { dir: 'out', t0: performance.now(), dur: 920, finishSent: false };
      } else if (isWideCanvas) {
        // Already on the fixed 16:9 transparent canvas: start radial expansion immediately with zero resize!
        cfg.barMode = 'full';
        stageReveal = { dir: 'in', t0: performance.now(), dur: 1120, finishSent: false };
        if (window.pet && window.pet.setStagePreset) window.pet.setStagePreset('16:9', 'full');
      } else {
        pendingExpandReveal = true;
        if (window.pet && window.pet.setStagePreset) window.pet.setStagePreset('16:9', 'full');
      }
      return true;
    }
    if (ph === 'coin') {
      const r = sm.triggerCoinToss(now, { overlay: false, silentBubble: true });
      props.flipCoin(r.yes);
      applyAudio('coin');
      return true;
    }
    if (ph === 'voice') {
      if (voiceAssistant) voiceAssistant.toggleRecording();
      else sm.showBubble('语音模块未就绪', now, 2600);
      return true;
    }
    if (ph === 'album_frame') {
      if (mediaArt && mediaArt.isNcm && window.pet && window.pet.ncmAction) { mediaArt.playing = !mediaArt.playing; smtcPlaying = mediaArt.playing; window.pet.ncmAction({ type: 'ncm_toggle_play' }); }
      else if (bgm) bgm.handleCommand({ action: 'toggle' });
      applyAudio('click'); return true;
    }
    if (ph === 'gramophone') { if (window.pet && window.pet.toggleBgmPanel) window.pet.toggleBgmPanel(); applyAudio('click'); return true; }
    if (ph === 'plan_book') { if (window.pet && window.pet.toggleTodoPanel) window.pet.toggleTodoPanel(); applyAudio('click'); return true; }
    if (ph === 'candle' || ph === 'candle_r') {
      const nextTop = cfg.alwaysOnTop === false;
      cfg.alwaysOnTop = nextTop;
      if (!nextTop && props && props.extinguishCandle) props.extinguishCandle();
      if (window.pet && window.pet.setAlwaysOnTop) window.pet.setAlwaysOnTop(nextTop);
      applyAudio('click');
      return true;
    }
    if (ph === 'deck') {
      if (props.isSpellFanOpen && props.isSpellFanOpen()) props.closeSpellFan();
      else if (props.openSpellFan) props.openSpellFan();
      applyAudio('click');
      return true;
    }
    if (ph === 'rose_dome') {
      applyAudio('click');
      if (window.pet && window.pet.requestPowerAction) window.pet.requestPowerAction().catch(() => {});
      return true;
    }
    return false;
  }

  canvas.addEventListener('pointermove', (e) => {
    const { w, h, cssW, cssH } = syncCanvasSize();
    const lx = (e.clientX / cssW) * w;
    const ly = (e.clientY / cssH) * h;
    lastPointer = { x: e.clientX / cssW, y: e.clientY / cssH, inWindow: true };
    fx.setMascotHover(fx.hitMascot(lx, ly));
    propHover = props && !dragState ? props.hit(lx, ly) : '';
    if (propHover === 'menu-outside' || propHover === 'key-outside') propHover = '';
    hoverGlass = glasses && cfg.barMode !== 'none' && !dragState && !propHover ? glasses.hit(lx, ly) : -1;
    canvas.style.cursor = propHover === 'grip' ? 'nwse-resize' : (hoverGlass >= 0 || propHover) ? 'pointer' : '';

    if (!dragState || e.pointerId !== dragState.pointerId) return;
    const dist = Math.hypot(e.clientX - dragState.startX, e.clientY - dragState.startY);
    if (!dragState.moved && dist >= 5) {
      dragState.moved = true;
      sm.setDragging(!dragState.isResize, Date.now());
      if (window.pet) {
        if (dragState.isTouch) window.pet.gesture(dragState.isResize ? 'resize-start' : 'drag-start', e.clientX, e.clientY);
        else window.pet.gesture(dragState.isResize ? 'resize-start' : 'drag-start');
      }
    } else if (dragState.moved && dragState.isTouch && window.pet) {
      window.pet.gestureAt(e.clientX, e.clientY);
    }
  });

  canvas.addEventListener('pointerup', (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    const wasMoved = dragState.moved;
    try { canvas.releasePointerCapture(e.pointerId); } catch {}
    endActiveGesture();
    if (!wasMoved) {
      const now = Date.now();
      const r = sm.onClick(now);
      applyAudio(r.audioEvent, { syncVoice: !!r.syncVoice, now });
    }
  });

  canvas.addEventListener('pointercancel', endActiveGesture);
  canvas.addEventListener('lostpointercapture', endActiveGesture);
  window.addEventListener('blur', endActiveGesture);

  canvas.addEventListener('dblclick', (e) => {
    const { w, h, cssW, cssH } = syncCanvasSize();
    const lx = (e.clientX / cssW) * w;
    const ly = (e.clientY / cssH) * h;
    if (fx.hitMascot(lx, ly)) return;
    if (window.pet && window.pet.openDashboard) window.pet.openDashboard();
  });

  // ---- IPC bindings from main process ----
  if (window.pet) {
    window.pet.onConfig(async (nextCfg) => {
      const nextPack = (nextCfg && nextCfg.packId) || 'femme-soule';
      const packChanged = nextPack !== packId || (!manifest && nextPack !== 'builtin' && loadingPackId !== nextPack);
      const wasWideFull = cfg.aspect === '16:9' && cfg.barMode === 'full';
      cfg = { ...cfg, ...nextCfg };
      const isNowWideFull = cfg.aspect === '16:9' && cfg.barMode === 'full';
      if (pendingExpandReveal && isNowWideFull && !wasWideFull) {
        pendingExpandReveal = false;
        stageReveal = { dir: 'in', t0: performance.now(), dur: 1120, finishSent: false };
      } else if (cfg.barMode !== 'full' && stageReveal && stageReveal.dir === 'out') {
        stageReveal = null;
      }
      if (typeof cfg.drunk === 'number') sm.setDrunk(cfg.drunk, false);
      if (cfg.petAutoVoiceFreq && sm.setAutoVoiceFreq) sm.setAutoVoiceFreq(cfg.petAutoVoiceFreq, Date.now());
      if (cfg.personaMode) {
        const pr = sm.setPersonaMode(cfg.personaMode, Date.now(), { announce: false });
        if (props) props.setActiveKey(pr.activeKey);
      }
      audio.configure({
        sound: cfg.petSound !== false,
        barSfx: cfg.petBarSfx !== false,
        voice: cfg.petVoice !== false,
        mute: !!cfg.petMuted,
        ttsUrl: typeof cfg.ttsEndpoint === 'string' ? cfg.ttsEndpoint : '',
      });
      if (packChanged) await refreshPack(nextPack);
      else {
        syncCanvasSize();
        // Synchronously paint the resized canvas immediately (avoiding a 1-frame blank clear flash!)
        renderOnce(performance.now());
      }
    });

    window.pet.onClaude((ev) => {
      const now = Date.now();
      const wasThinking = sm.state.host === 'thinking';
      const r = sm.onClaude(ev, now);
      if (r.audioEvent) applyAudio(r.audioEvent, { syncVoice: !!r.syncVoice, now });
      if (glasses && !wasThinking && sm.state.host === 'thinking') glasses.shuffle();
      if (r.burst === 'celebrate') {
        const { w, h } = logicalSize();
        fx.spawnCelebrate(w, h);
      }
    });

    window.pet.onPanel((p) => sm.onPanel(p));

    if (window.pet.onIdleSec) window.pet.onIdleSec((sec, act) => { smtcPlaying = !!(act && act.mediaPlaying); if (sm.setMediaPlaying) sm.setMediaPlaying((bgm ? bgm.isPlaying() : false) || smtcPlaying); sm.onSystemActivity(Number(sec) || 0, Date.now(), fakeHour, act || null); });

    window.pet.onWinMove((dx) => {
      const maxRad = (8 * Math.PI) / 180;
      spring.vel += Math.max(-18, Math.min(18, -dx * 0.045));
      spring.tilt = Math.max(-maxRad, Math.min(maxRad, spring.tilt));
    });

    window.pet.onMouse((m) => {
      const { w, h } = logicalSize();
      const nx = Math.max(-1, Math.min(1, ((m.x / w) - 0.5) * 2));
      const ny = Math.max(-1, Math.min(1, ((m.y / h) - 0.5) * 2));
      spring.targetPx = nx * 4;
      spring.targetPy = ny * 2.5;
      const inWin = m.x >= 0 && m.x <= w && m.y >= 0 && m.y <= h;
      lastPointer = { x: m.x / w, y: m.y / h, inWindow: inWin };
      if (!inWin) { fx.setMascotHover(false); hoverGlass = -1; propHover = ''; }
    });

    if (window.pet.onBgmCmd && bgm) window.pet.onBgmCmd((msg) => bgm.handleCommand(msg));
    if (window.PetVoiceAssistant) {
      voiceAssistant = window.PetVoiceAssistant.createPetVoiceAssistant({
        sm, audio, bgm, props, applyAudio,
        getStateSnapshot: () => ({
          petMuted: audio.isMuted ? audio.isMuted() : false,
          volume: audio.getVolume ? audio.getVolume() : 0.65,
          personaMode: sm.state.personaMode || 'auto',
          drunk: sm.state.drunk || 0,
          drunkTier: window.PetStateMachine.drunkTierOf(sm.state.drunk || 0),
          bgmPlaying: Boolean(bgm && bgm.getState && bgm.getState().playing),
          bgmVolume: bgm && bgm.getState ? bgm.getState().volume : 0.35,
        }),
      });
      if (window.pet.onVoiceToggle) window.pet.onVoiceToggle(() => voiceAssistant.toggleRecording());
      if (window.pet.onReminder) window.pet.onReminder((rem) => voiceAssistant.handleReminder(rem));
    }
    if (window.pet.onMediaArt) window.pet.onMediaArt((m) => { if (m && typeof m === 'object') { mediaArt = m; if (m.isNcm) smtcPlaying = !!m.playing; } });

    if (window.pet.onPetAction) {
      window.pet.onPetAction((act) => {
        if (!act || !act.type) return;
        const now = Date.now();
        if (act.type === 'drink') {
          const bid = act.bottleId || 'bottle_hellmouth';
          if (props) props.setBottle(bid);
          const r = sm.feedDrink(bid, now);
          applyAudio(r.audioEvent, { syncVoice: !!r.syncVoice, now });
        } else if (act.type === 'coin-toss') {
          const r = sm.triggerCoinToss(now, { overlay: false, silentBubble: true });
          if (props) props.flipCoin(r.yes);
          applyAudio('coin');
        } else if (act.type === 'sound-test') applyAudio(act.event || 'cheers', { syncVoice: true, now });
        else if (act.type === 'bubble' && act.text) sm.showBubble(act.text, now, act.ms || 4500);
      });
    }
  }

  function drawDebugOverlay(w, h, visual) {
    if (!cfg.debug) return;
    ctx.save(); ctx.fillStyle = 'rgba(17,12,18,0.75)'; ctx.fillRect(6, h - 42, w - 12, 36);
    ctx.fillStyle = '#CE7EAA'; ctx.font = '10px Consolas, monospace';
    ctx.fillText(`anim:${visual.animId} mood:${visual.moodTag} drunk:${visual.drunk}(${visual.drunkTier}) mute:${audio.isMuted()}`, 10, h - 26);
    ctx.fillText(`pack:${stage.isPlaceholder() ? 'builtin' : packId} spirit:${visual.spiritTier} fold:${visual.panel.collapsed}`, 10, h - 12);
    ctx.restore();
  }

  let crawlStartedAt = 0, lastAnimForCrawl = '';
  const computeHeadCrawl = (w, _h, barMode, tNow) => (window.PetBarDecor && window.PetBarDecor.computeHeadCrawl ? window.PetBarDecor.computeHeadCrawl(w, barMode, Math.max(0, (tNow - crawlStartedAt) / 1000)) : { offsetX: 0, offsetY: 0, flipX: false });

  function renderOnce(tNow) {
    const dt = Math.min(0.05, Math.max(0.001, (tNow - lastFrameAt) / 1000));
    lastFrameAt = tNow;
    const nowWall = Date.now();
    const tSec = tNow / 1000;

    if (focusUntil > 0 && nowWall >= focusUntil) {
      focusUntil = 0; lastBreakNagAt = nowWall;
      sm.showBubble('25 分钟静谧结界结束！干得漂亮，起身活动一下吧♪', nowWall, 5200);
      applyAudio('cheers', { syncVoice: false, now: nowWall });
    } else if (focusUntil === 0 && cfg.breakNag !== false && sm.state.host === 'idle' && nowWall - lastBreakNagAt > 55 * 60 * 1000) {
      lastBreakNagAt = nowWall;
      sm.state.bubble = { text: '坐好久啦，Darling，喝口水伸个懒腰吧♪', until: nowWall + 5000 };
    }
    if (propHover && propHover.startsWith('spell:') && window.PetBarDecor) {
      const sp = window.PetBarDecor.SPELL_CARDS.find((c) => c.id === propHover.slice(6));
      if (sp) sm.showBubble(sp.desc, nowWall, 900);
    }
    const tickRes = sm.tick(nowWall, fakeHour);
    if (tickRes.autonomousAction === 'coin') { const cr = sm.triggerCoinToss(nowWall, { overlay: false, silentBubble: true }); if (props) props.flipCoin(cr.yes); applyAudio('coin'); }
    if (tickRes.audioEvent) applyAudio(tickRes.audioEvent, { syncVoice: !!tickRes.syncVoice, now: nowWall, voicePolicy: tickRes.audioPolicy || 'skipIfBusy' });
    const visual = sm.resolveVisual(nowWall, fakeHour);

    const { w, h, cssW, cssH, dpr, scale } = syncCanvasSize();
    if (visual.spawnSouls > 0) fx.spawnSouls(visual.spawnSouls, w, h);

    stage.setAnimation(visual.animId, visual.loop);
    stage.setOverlay(visual.overlayAnimId);

    const k = 110, damp = 14;
    const acc = -k * spring.tilt - damp * spring.vel;
    spring.vel += acc * dt;
    spring.tilt = Math.max(-0.15, Math.min(0.15, spring.tilt + spring.vel * dt));
    spring.px += (spring.targetPx - spring.px) * Math.min(1, dt * 8);
    spring.py += (spring.targetPy - spring.py) * Math.min(1, dt * 8);

    fx.update(dt);

    // Clear the rounded backing store before scaling so fractional DPI leaves no edge pixels.
    ctx.resetTransform();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, 0, 0);

    let barMode = cfg.barMode || 'full';

    // Evaluate radial hypnosis reveal wave radiating from Femme's center
    let revealSpec = null;
    let confuseProg = -1;
    let confuseDir = 'in';
    if (stageReveal) {
      const prog = stageReveal.frozenProg != null
        ? stageReveal.frozenProg
        : Math.max(0, (tNow - stageReveal.t0) / stageReveal.dur);
      const cp = Math.min(1, prog);
      const maxR = Math.hypot(w * 0.54, h * 0.64);
      // Smooth easeInOutSine so the hypnosis wave blooms clearly from Femme's center instead of snapping out
      const easeInOut = 0.5 - 0.5 * Math.cos(cp * Math.PI);
      const radiusFrac = stageReveal.dir === 'in' ? easeInOut : (1 - easeInOut);
      revealSpec = { cx: w * 0.5, cy: h * 0.44, radius: maxR * radiusFrac };
      confuseProg = cp;
      confuseDir = stageReveal.dir;
      if (stageReveal.frozenProg == null && prog >= 1) {
        if (stageReveal.dir === 'in') {
          stageReveal = null;
          revealSpec = null;
        } else if (!stageReveal.finishSent) {
          stageReveal.finishSent = true;
          // Update local barMode synchronously BEFORE drawing this frame so full backdrop never flashes 1 frame!
          cfg.barMode = 'counter';
          barMode = 'counter';
          stageReveal = null;
          revealSpec = null;
          if (window.pet && window.pet.setStagePreset) window.pet.setStagePreset('1:1', 'counter');
        }
      }
    }
    const bm = bar ? bar.counterMetrics(w, h, barMode) : { enabled: false, surfaceY: h, charFloorY: h };

    // 1. Back wall, vignette, scoreboard (clipped radially during bell reveal)
    if (bar) bar.drawBack(ctx, w, h, barMode, visual, tSec, -spring.px, revealSpec, { alwaysOnTop: cfg.alwaysOnTop !== false });
    // 1b. Original 35-frame T_TRICKEFFECT_CONFUSE hypnosis spiral blooming behind Femme
    if (confuseProg >= 0 && confuseProg < 1 && window.PetBarDecor && props) {
      const cf = props.confuseFrameAt(confuseProg, confuseDir);
      window.PetBarDecor.drawConfuseWave(ctx, w, h, cf, confuseProg, confuseDir, revealSpec ? revealSpec.radius : 0);
    }
    // 1.5 Wall painting frame behind Femme (in 16:9 above gramophone; in 1:1 tucked behind her left shoulder)
    if (props && props.drawWall) props.drawWall(ctx, w, h, bm, tSec, propHover, { bgmPlaying: (bgm ? bgm.isPlaying() : false) || smtcPlaying, albumFrame: cfg.albumFrame !== false, mediaArt, barMode, reveal: revealSpec });
    // 2. Spirits on the far half of their orbit
    fx.drawBack(ctx, w, h, visual, tSec);
    // 3. Femme behind the counter (0.665 leaves safe headroom above horns for the gothic dialogue ribbon)
    const isMeltedBlob = visual.animId === 'standby_c_07';
    const isTableDoze = visual.animId === 'doze_table';
    const isHeadCrawl = visual.animId === 'standby_c_01';
    if (isHeadCrawl && lastAnimForCrawl !== 'standby_c_01') crawlStartedAt = tNow;
    lastAnimForCrawl = visual.animId || '';

    const charFloorY = bm.enabled ? bm.charFloorY : h;
    const charScale = bm.enabled ? 0.665 : 0.86;
    if (!isMeltedBlob && !isTableDoze) {
      let extraX = 0, extraY = 0, flipX = false;
      if (isHeadCrawl) {
        const cr = computeHeadCrawl(w, h, barMode, tNow);
        extraX = cr.offsetX;
        extraY = cr.offsetY;
        flipX = cr.flipX;
      }
      stage.drawCharacter(ctx, w, h, visual, tSec, {
        parallaxX: spring.px + extraX,
        parallaxY: spring.py + extraY,
        tiltRad: spring.tilt,
        floorY: isHeadCrawl && bm.enabled ? bm.backY + Math.round(bm.counterH * 0.14) : charFloorY,
        charScale,
        flipX,
        clipRect: barMode === 'full' ? { x: 0.5, y: 0.5, w: w - 1, h: h - 1, r: 7 } : null,
      });
    }
    // 4. Counter wood, contact shadow, mat, shot glasses, bar props
    if (bar) bar.drawFront(ctx, w, h, barMode, visual, tSec, revealSpec, { alwaysOnTop: cfg.alwaysOnTop !== false });
    if (isTableDoze) stage.drawCharacter(ctx, w, h, visual, tSec, { parallaxX: spring.px * 0.25, parallaxY: spring.py * 0.15, tiltRad: 0, floorY: bm.enabled ? bm.backY + Math.round(bm.counterH * 0.22) : h, charScale });
    if (glasses) glasses.draw(ctx, w, h, bm, visual, tSec, hoverGlass);
    if (props) {
      const pxL = lastPointer.inWindow ? lastPointer.x * w : -999;
      const pyL = lastPointer.inWindow ? lastPointer.y * h : -999;
      const visRightX = barMode === 'full' ? w : Math.min(w, Math.round(w / 2 + h * 0.5));
      const pointerNearGrip = lastPointer.inWindow && (visRightX - pxL >= -8) && (visRightX - pxL <= 36) && (h - pyL <= 36);
      const pr = props.draw(ctx, w, h, bm, visual, tSec, propHover, {
        muted: audio.isMuted(), bgmPlaying: (bgm ? bgm.isPlaying() : false) || smtcPlaying,
        voicePhase: demoVoicePhase || (voiceAssistant ? voiceAssistant.getPhase() : 'idle'),
        voiceMode: demoVoiceMode || (voiceAssistant ? voiceAssistant.getMode() : 'single'),
        focusRemainSec: focusUntil > nowWall ? (focusUntil - nowWall) / 1000 : 0, albumFrame: cfg.albumFrame !== false, mediaArt,
        alwaysOnTop: cfg.alwaysOnTop !== false, barMode, reveal: revealSpec, pointerNearGrip,
      });
      if (pr && pr.coinLanded !== null) sm.reactCoinLanded(pr.coinLanded, nowWall);
    }
    if (isMeltedBlob) {
      stage.drawCharacter(ctx, w, h, visual, tSec, {
        parallaxX: spring.px * 0.5,
        parallaxY: spring.py * 0.3,
        tiltRad: spring.tilt * 0.5,
        floorY: bm.enabled ? bm.surfaceY + 6 : h,
        charScale,
      });
    }
    // 5. Front orbiting spirits, state card, collectible souls, rabbit mascot, gothic dialogue ribbon
    fx.drawFront(ctx, w, h, visual, tSec, bm.enabled ? bm.surfaceY : h, barMode);
    if (barMode === 'full' && !revealSpec) {
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(0.5, 0.5, w - 1, h - 1, 7);
      ctx.clip();
      const ov = ctx.createRadialGradient(w * 0.5, h * 0.48, h * 0.36, w * 0.5, h * 0.50, w * 0.62);
      ov.addColorStop(0, 'rgba(0, 0, 0, 0)');
      ov.addColorStop(0.75, 'rgba(6, 2, 10, 0.14)');
      ov.addColorStop(1, 'rgba(4, 1, 8, 0.42)');
      ctx.fillStyle = ov;
      ctx.fillRect(0, 0, w, h);
      ctx.restore();
    }
    drawDebugOverlay(w, h, visual);

    // Pixel-alpha click-through hit testing
    stage.updateHitBuffer(canvas);
    if (window.pet) {
      if (dragState) {
        if (lastHitSent !== true) { lastHitSent = true; window.pet.setHit(true); }
      } else if (lastPointer.inWindow) {
        const hit = stage.hitTestPixel(lastPointer.x, lastPointer.y) || Boolean(props && props.hit(lastPointer.x * w, lastPointer.y * h));
        if (hit !== lastHitSent) { lastHitSent = hit; window.pet.setHit(hit); }
      } else if (lastHitSent !== false) {
        lastHitSent = false;
        window.pet.setHit(false);
      }

      if (cfg.touchMode && tNow - lastShapeAt > 120) {
        lastShapeAt = tNow;
        window.pet.setShape(stage.extractTouchRects(cssW, cssH));
      }
    }
  }

  function frame(tNow) {
    renderOnce(tNow);
    requestAnimationFrame(frame);
  }

  // ---- Debug / Demo harness API for automated real-Electron screenshot QA ----
  window.__petDebug = {
    setMode: async (mode) => {
      const now = Date.now();
      fakeHour = 14;
      sm.state.override = null;
      sm.state.overlay = null;
      sm.state.bubble = null;
      sm.state.sleeping = false;
      sm.state.shot = null;
      audio.setMuted(false);
      stageReveal = null;
      pendingExpandReveal = false;
      if (props) { props.closeMenu(); props.closeKeyShelf(); props.resetBell(); props.resetCoin(); }
      cfg.alwaysOnTop = true;
      sm.setDragging(false);
      sm.onPanel({ collapsed: false, unread: 0, waiting: false, n: 0, slots: [] });
      const { w, h } = logicalSize();
      cfg.barMode = w / h < 1.2 ? 'counter' : 'full';

      if (mode === 'idle') {
        sm.setPersonaMode('normal', now);
        if (props) props.setActiveKey('key_silver');
        sm.setDrunk(10, false);
        sm.onClaude('idle', now);
        sm.state.idleVariantIdx = 0;
      } else if (mode === 'yami') {
        sm.setPersonaMode('yami', now);
        if (props) props.setActiveKey('key_goddess');
        sm.setDrunk(25, false);
        sm.onClaude('idle', now);
        sm.state.idleVariantIdx = 0;
        sm.showBubble('……亲爱的，这么晚还不睡吗？那就永远留在我身边吧……', now, 60000);
      } else if (mode === 'crawl_r' || mode === 'crawl_m' || mode === 'crawl_l') {
        sm.setPersonaMode('yami', now);
        if (props) props.setActiveKey('key_goddess');
        sm.setDrunk(85, false);
        sm.onClaude('idle', now);
        sm.state.override = { animId: 'standby_c_01', loop: true, until: now + 60000, kind: 'crawl', queue: [] };
        lastAnimForCrawl = 'standby_c_01';
        const seekSec = mode === 'crawl_r' ? 2.1 : mode === 'crawl_m' ? 5.25 : 8.4;
        crawlStartedAt = performance.now() - seekSec * 1000;
      } else if (mode === 'unpinned') {
        cfg.alwaysOnTop = false;
        sm.setPersonaMode('normal', now);
        if (props) { props.setActiveKey('key_silver'); props.extinguishCandle(180); }
        sm.setDrunk(10, false);
        sm.onClaude('idle', now);
        sm.state.idleVariantIdx = 0;
      } else if (mode === 'thinking' || mode === 'bar_full') {
        sm.setDrunk(41, false);
        sm.onClaude('thinking', now);
        sm.state.override = null;
        sm.state.thinkingSince = now - 65000;
        sm.onPanel({
          collapsed: false, unread: 2, waiting: true, n: 3,
          slots: [
            { id: 'a', label: 'ame-typing', state: 'thinking' },
            { id: 'b', label: 'femme-pet', state: 'waiting' },
            { id: 'c', label: 'CEM', state: 'done' },
          ],
        });
      } else if (mode === 'waiting') {
        sm.setDrunk(15, false);
        sm.onClaude('waiting', now);
      } else if (mode === 'done') {
        sm.onClaude('done', now);
        fx.spawnCelebrate(w, h);
      } else if (mode === 'denied') {
        sm.setDrunk(20, false);
        sm.onClaude('denied', now);
      } else if (mode === 'sleep') {
        sm.setDrunk(85, false);
        sm.onClaude('idle', now);
        sm.state.sleeping = true;
      } else if (mode === 'collapsed') {
        sm.setDrunk(10, false);
        sm.onClaude('idle', now);
        sm.onPanel({ collapsed: true, unread: 3, waiting: true, n: 2 });
      } else if (mode === 'bell_reveal_30' || mode === 'bell_reveal_65') {
        cfg.barMode = 'full';
        sm.setPersonaMode('normal', now);
        if (props) { props.setActiveKey('key_silver'); props.ringBell(mode === 'bell_reveal_30' ? 160 : 420); }
        sm.setDrunk(15, false);
        sm.onClaude('idle', now);
        sm.state.idleVariantIdx = 0;
        const p = mode === 'bell_reveal_30' ? 0.42 : 0.68;
        stageReveal = { dir: 'in', t0: performance.now(), dur: 1120, finishSent: false, frozenProg: p };
      } else if (mode === 'key_shelf') {
        sm.setDrunk(15, false);
        sm.onClaude('idle', now);
        props.openKeyShelf();
      } else if (mode === 'menu') {
        sm.setDrunk(20, false);
        sm.onClaude('idle', now);
        props.openMenu();
      } else if (mode === 'muted') {
        sm.setDrunk(12, false);
        sm.onClaude('idle', now);
        audio.setMuted(true);
      } else if (mode === 'shot') {
        sm.setDrunk(20, false);
        sm.onClaude('idle', now);
        if (glasses) glasses.play(1, 'select');
        sm.pickShot(1, now);
      } else if (mode === 'bar_transparent') {
        cfg.barMode = 'counter';
        sm.setDrunk(25, false);
        sm.onClaude('waiting', now);
        sm.onPanel({ collapsed: true, unread: 1, waiting: true, n: 1 });
      } else if (mode === 'placeholder') {
        cfg.barMode = 'counter';
        await refreshPack('builtin');
        sm.setDrunk(55, false);
        sm.onClaude('thinking', now);
        sm.state.thinkingSince = now - 40000;
        sm.onPanel({ collapsed: true, unread: 2, waiting: false, n: 1 });
      }
      const v = sm.resolveVisual(Date.now());
      stage.setAnimation(v.animId, v.loop);
      stage.setOverlay(v.overlayAnimId);
      return { mode, animId: v.animId, placeholder: stage.isPlaceholder(), barMode: cfg.barMode };
    },
    isReady: () => stage.isReadyForShot(),
    setVoicePhase: (p, m) => { demoVoicePhase = p || ''; if (m !== undefined) demoVoiceMode = m || ''; },
    setMediaArt: (m) => { if (m) mediaArt = { ...mediaArt, ...m }; },
    getState: () => ({ packId, placeholder: stage.isPlaceholder(), currentAnim: stage.getCurrentAnimId(), host: sm.state.host, drunk: sm.state.drunk, muted: audio.isMuted(), activeKey: props ? props.getActiveKey() : '', mascotRect: fx.getMascotRect() }),
  };

  // Boot
  refreshPack(cfg.packId).then(() => {
    const now = Date.now();
    const r = sm.startWelcome(now);
    applyAudio(r.audioEvent, { syncVoice: !!r.syncVoice, now });
    requestAnimationFrame(frame);
  });
})();

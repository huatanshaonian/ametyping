(function () {
  'use strict';

  const canvas = document.getElementById('c');
  const ctx = canvas.getContext('2d');

  const stage = window.PetVideoStage.createVideoStage();
  const fx = window.PetParticlesAndMascot.createParticlesAndMascot();
  const audio = window.PetAudioEngine.createAudioEngine();

  let manifest = null;
  let packId = 'femme-soule';
  let cfg = {
    scale: 1.0,
    debug: false,
    touchMode: false,
    petSound: true,
    petVoice: true,
    packId: 'femme-soule',
    drunk: 0,
    breakNag: true,
    canvasW: 320,
    canvasH: 320,
  };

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
  let fakeHour = null;
  let lastBreakNagAt = Date.now();
  let lastFrameAt = performance.now();

  function logicalSize() {
    const w = (manifest && manifest.canvas && manifest.canvas.width) || cfg.canvasW || 320;
    const h = (manifest && manifest.canvas && manifest.canvas.height) || cfg.canvasH || 320;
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
    packId = nextPackId || 'builtin';
    if (packId === 'builtin' || !window.pet || !window.pet.getPackInfo) {
      manifest = null;
    } else {
      try {
        const res = await window.pet.getPackInfo(packId);
        manifest = res && res.manifest ? res.manifest : null;
      } catch {
        manifest = null;
      }
    }
    sm.setManifest(manifest);
    stage.configure(manifest ? packId : '', manifest);
    fx.configure(manifest ? packId : '', manifest);
    audio.configure({
      packId: manifest ? packId : '',
      manifest,
      sound: cfg.petSound !== false,
      voice: cfg.petVoice !== false,
    });
    syncCanvasSize();
  }

  function applyAudio(ev) {
    if (ev) audio.playEvent(ev);
  }

  function endActiveGesture() {
    if (!dragState) return;
    const { isResize } = dragState;
    dragState = null;
    sm.setDragging(false);
    if (window.pet) window.pet.gesture(isResize ? 'resize-end' : 'drag-end');
  }

  // ---- Pointer interaction (no uiohook required: uses setPointerCapture + pointerup/cancel/blur) ----
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.button !== 2) return;
    const { w, h, cssW, cssH } = syncCanvasSize();
    const lx = (e.clientX / cssW) * w;
    const ly = (e.clientY / cssH) * h;

    if (e.button === 2) {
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

    // 3. Otherwise start drag (or Shift+drag resize)
    const isResize = !!e.shiftKey;
    const isTouch = e.pointerType === 'touch';
    dragState = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, moved: false, isTouch, isResize };
    try { canvas.setPointerCapture(e.pointerId); } catch {}
  });

  canvas.addEventListener('pointermove', (e) => {
    const { w, h, cssW, cssH } = syncCanvasSize();
    const lx = (e.clientX / cssW) * w;
    const ly = (e.clientY / cssH) * h;
    lastPointer = { x: e.clientX / cssW, y: e.clientY / cssH, inWindow: true };
    fx.setMascotHover(fx.hitMascot(lx, ly));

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
      const r = sm.onClick(Date.now());
      applyAudio(r.audioEvent);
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
      const packChanged = !nextCfg || nextCfg.packId !== cfg.packId || !manifest;
      cfg = { ...cfg, ...nextCfg };
      if (typeof cfg.drunk === 'number') sm.setDrunk(cfg.drunk, false);
      audio.configure({ sound: cfg.petSound !== false, voice: cfg.petVoice !== false });
      if (packChanged) await refreshPack(cfg.packId || 'femme-soule');
      else syncCanvasSize();
    });

    window.pet.onClaude((ev) => {
      const r = sm.onClaude(ev, Date.now());
      if (r.audioEvent) applyAudio(r.audioEvent);
      if (r.burst === 'celebrate') {
        const { w, h } = logicalSize();
        fx.spawnCelebrate(w, h);
      }
    });

    window.pet.onPanel((p) => sm.onPanel(p));

    window.pet.onWinMove((dx) => {
      // Horizontal velocity impulse into damped angular spring (±8 deg)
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
      if (!inWin) fx.setMascotHover(false);
    });

    if (window.pet.onPetAction) {
      window.pet.onPetAction((act) => {
        if (!act || !act.type) return;
        const now = Date.now();
        if (act.type === 'drink') {
          const r = sm.feedDrink(act.bottleId || 'bottle_hellmouth', now);
          applyAudio(r.audioEvent);
        } else if (act.type === 'coin-toss') {
          const r = sm.triggerCoinToss(now);
          applyAudio(r.audioEvent);
        } else if (act.type === 'sound-test') {
          applyAudio(act.event || 'cheers');
        }
      });
    }
  }

  // ---- Main render loop ----
  function drawDebugOverlay(w, h, visual) {
    if (!cfg.debug) return;
    ctx.save();
    ctx.fillStyle = 'rgba(17,12,18,0.75)';
    ctx.fillRect(6, h - 42, w - 12, 36);
    ctx.fillStyle = '#CE7EAA';
    ctx.font = '10px Consolas, monospace';
    ctx.fillText(`anim:${visual.animId} mood:${visual.moodTag} drunk:${visual.drunk}(${visual.drunkTier})`, 10, h - 26);
    ctx.fillText(`pack:${stage.isPlaceholder() ? 'builtin' : packId} spirit:${visual.spiritTier} fold:${visual.panel.collapsed}`, 10, h - 12);
    ctx.restore();
  }

  function frame(tNow) {
    const dt = Math.min(0.05, Math.max(0.001, (tNow - lastFrameAt) / 1000));
    lastFrameAt = tNow;
    const nowWall = Date.now();
    const tSec = tNow / 1000;

    // Periodic gentle break reminder (every 55 min if breakNag enabled and idle)
    if (cfg.breakNag !== false && sm.state.host === 'idle' && nowWall - lastBreakNagAt > 55 * 60 * 1000) {
      lastBreakNagAt = nowWall;
      sm.state.bubble = { text: '坐好久啦 Darling，喝口水伸个懒腰吧♪', until: nowWall + 5000 };
    }

    const tickRes = sm.tick(nowWall, fakeHour);
    if (tickRes.audioEvent) applyAudio(tickRes.audioEvent);
    const visual = sm.resolveVisual(nowWall);

    const { w, h, cssW, cssH, dpr, scale } = syncCanvasSize();
    if (visual.spawnSouls > 0) fx.spawnSouls(visual.spawnSouls, w, h);

    stage.setAnimation(visual.animId, visual.loop);
    stage.setOverlay(visual.overlayAnimId);

    // Update damped spring physics
    const k = 110, damp = 14;
    const acc = -k * spring.tilt - damp * spring.vel;
    spring.vel += acc * dt;
    spring.tilt = Math.max(-0.15, Math.min(0.15, spring.tilt + spring.vel * dt));
    spring.px += (spring.targetPx - spring.px) * Math.min(1, dt * 8);
    spring.py += (spring.targetPy - spring.py) * Math.min(1, dt * 8);

    fx.update(dt);

    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, 0, 0);
    ctx.clearRect(0, 0, w, h);

    stage.drawCharacter(ctx, w, h, visual, tSec, {
      parallaxX: spring.px,
      parallaxY: spring.py,
      tiltRad: spring.tilt,
    });
    fx.draw(ctx, w, h, visual, tSec);
    drawDebugOverlay(w, h, visual);

    // Pixel-alpha click-through hit testing
    stage.updateHitBuffer(canvas);
    if (window.pet) {
      if (dragState) {
        if (lastHitSent !== true) { lastHitSent = true; window.pet.setHit(true); }
      } else if (lastPointer.inWindow) {
        const hit = stage.hitTestPixel(lastPointer.x, lastPointer.y);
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
      sm.setDragging(false);
      if (mode === 'idle') {
        sm.setDrunk(10, false);
        sm.onClaude('idle', now);
        sm.state.idleVariantIdx = 0;
      } else if (mode === 'thinking') {
        sm.setDrunk(20, false);
        sm.onClaude('thinking', now);
        sm.state.override = null;
        sm.state.thinkingSince = now - 60000;
      } else if (mode === 'waiting') {
        sm.setDrunk(15, false);
        sm.onClaude('waiting', now);
      } else if (mode === 'done') {
        sm.onClaude('done', now);
        const { w, h } = logicalSize();
        fx.spawnCelebrate(w, h);
      } else if (mode === 'sleep') {
        sm.setDrunk(85, false);
        sm.onClaude('idle', now);
        sm.state.sleeping = true;
        sm.state.bubble = { text: '夜深了…Darling 一起融化吧…', until: now + 60000 };
      } else if (mode === 'collapsed') {
        sm.setDrunk(10, false);
        sm.onClaude('idle', now);
        sm.onPanel({ collapsed: true, unread: 3, waiting: true, n: 2 });
      } else if (mode === 'puke') {
        sm.setDrunk(85, false);
        sm.feedDrink('bottle_hellspiritus', now);
      } else if (mode === 'coin') {
        sm.onClaude('idle', now);
        sm.triggerCoinToss(now);
      } else if (mode === 'placeholder') {
        await refreshPack('builtin');
        sm.setDrunk(55, false);
        sm.onClaude('thinking', now);
        sm.state.thinkingSince = now - 40000;
        sm.onPanel({ collapsed: true, unread: 2, waiting: false, n: 1 });
      }
      const v = sm.resolveVisual(Date.now());
      stage.setAnimation(v.animId, v.loop);
      stage.setOverlay(v.overlayAnimId);
      return { mode, animId: v.animId, placeholder: stage.isPlaceholder() };
    },
    isReady: () => stage.isReadyForShot(),
    getState: () => ({
      packId,
      placeholder: stage.isPlaceholder(),
      currentAnim: stage.getCurrentAnimId(),
      host: sm.state.host,
      drunk: sm.state.drunk,
      mascotRect: fx.getMascotRect(),
    }),
  };

  // Boot
  refreshPack(cfg.packId).then(() => {
    const r = sm.startWelcome(Date.now());
    applyAudio(r.audioEvent);
    requestAnimationFrame(frame);
  });
})();

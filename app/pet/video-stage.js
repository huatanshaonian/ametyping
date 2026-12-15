(function (root) {
  'use strict';

  const REF_HEIGHT = 480;

  function makeVideoEl() {
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.crossOrigin = 'anonymous';
    v.style.display = 'none';
    document.body.appendChild(v);
    return v;
  }

  function createVideoStage() {
    let packId = '';
    let manifest = null;
    let usePlaceholder = true;

    const slots = [makeVideoEl(), makeVideoEl()];
    let activeIdx = 0;
    let currentAnimId = '';
    let pendingAnimId = '';
    let activeReady = false;
    let loadSeq = 0;

    const overlayEl = makeVideoEl();
    let currentOverlayId = '';
    let overlayReady = false;

    // Low-res offscreen canvas for fast pixel-alpha hit-testing and touch shape extraction
    const hitCanvas = document.createElement('canvas');
    hitCanvas.width = 80;
    hitCanvas.height = 80;
    const hitCtx = hitCanvas.getContext('2d', { willReadFrequently: true });
    let hitData = null;

    // Offscreen snapshot of the last drawn character frame so resizes or brief seek frames never flash placeholder art
    const lastFrameCanvas = document.createElement('canvas');
    const lastFrameCtx = lastFrameCanvas.getContext('2d');
    let hasLastFrame = false;

    function configure(pid, m) {
      packId = pid || '';
      manifest = m || null;
      usePlaceholder = !(packId && manifest && manifest.anims && Object.keys(manifest.anims).length > 0);
      currentAnimId = '';
      pendingAnimId = '';
      activeReady = false;
      currentOverlayId = '';
      overlayReady = false;
      hasLastFrame = false;
      for (const s of slots) {
        try { s.pause(); s.removeAttribute('src'); s.load(); } catch {}
      }
      try { overlayEl.pause(); overlayEl.removeAttribute('src'); overlayEl.load(); } catch {}
    }

    function setAnimation(animId, loop = true) {
      if (usePlaceholder || !animId || !manifest.anims[animId]) return;
      if (animId === currentAnimId || animId === pendingAnimId) {
        slots[activeIdx].loop = !!loop;
        return;
      }
      const entry = manifest.anims[animId];
      const nextIdx = activeIdx === 0 ? 1 : 0;
      const nextEl = slots[nextIdx];
      const seq = ++loadSeq;
      pendingAnimId = animId;

      const src = `pet-pack://${packId}/${entry.file}`;
      const onReady = () => {
        if (seq !== loadSeq) return;
        nextEl.currentTime = 0;
        const p = nextEl.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
        const prevEl = slots[activeIdx];
        activeIdx = nextIdx;
        currentAnimId = animId;
        pendingAnimId = '';
        activeReady = true;
        try { prevEl.pause(); } catch {}
      };
      const onErr = () => {
        if (seq !== loadSeq) return;
        pendingAnimId = '';
      };

      nextEl.loop = !!loop;
      nextEl.onloadeddata = onReady;
      nextEl.onerror = onErr;
      nextEl.src = src;
      nextEl.load();
    }

    function setOverlay(animId) {
      if (usePlaceholder || !animId || !manifest.anims[animId]) {
        if (currentOverlayId) {
          currentOverlayId = '';
          overlayReady = false;
          try { overlayEl.pause(); overlayEl.removeAttribute('src'); overlayEl.load(); } catch {}
        }
        return;
      }
      if (animId === currentOverlayId) return;
      currentOverlayId = animId;
      overlayReady = false;
      const entry = manifest.anims[animId];
      overlayEl.loop = false;
      overlayEl.onloadeddata = () => {
        if (currentOverlayId !== animId) return;
        overlayEl.currentTime = 0;
        overlayReady = true;
        const p = overlayEl.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      };
      overlayEl.src = `pet-pack://${packId}/${entry.file}`;
      overlayEl.load();
    }

    function drawPlaceholder(ctx, w, h, visual, tSec) {
      // Built-in royalty-free vector fallback pet (gothic chalice & neon halo core)
      const sleeping = visual.isSleeping || visual.moodTag === 'sleep';
      const squashY = sleeping ? 0.45 : (1 + Math.sin(tSec * 2.8) * 0.025);
      const cx = w * 0.5;
      const baseY = h - 8;
      const scale = Math.min(w, h) / 320;

      ctx.save();
      ctx.translate(cx, baseY);
      ctx.scale(scale, scale * squashY);

      // Ambient aura
      const auraColor = visual.moodTag === 'waiting'
        ? 'rgba(206, 126, 170, 0.34)'
        : visual.moodTag === 'thinking'
          ? 'rgba(147, 148, 193, 0.32)'
          : 'rgba(156, 70, 111, 0.22)';
      const grad = ctx.createRadialGradient(0, -110, 14, 0, -110, 115);
      grad.addColorStop(0, auraColor);
      grad.addColorStop(1, 'rgba(17, 12, 18, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(0, -110, 115, 0, Math.PI * 2);
      ctx.fill();

      // Chalice pedestal & stem
      ctx.fillStyle = '#1C0C14';
      ctx.strokeStyle = '#C9A25B';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.ellipse(0, -10, 46, 12, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.beginPath();
      ctx.roundRect(-9, -68, 18, 56, 4);
      ctx.fill();
      ctx.stroke();

      // Chalice cup
      ctx.beginPath();
      ctx.moveTo(-64, -172);
      ctx.quadraticCurveTo(-60, -76, 0, -68);
      ctx.quadraticCurveTo(60, -76, 64, -172);
      ctx.closePath();
      ctx.fillStyle = '#291822';
      ctx.fill();
      ctx.stroke();

      // Liquid level reflects drunk level (0..100)
      const fillRatio = 0.28 + (visual.drunk / 100) * 0.62;
      const liqY = -74 - fillRatio * 88;
      ctx.save();
      ctx.clip();
      ctx.fillStyle = visual.drunk >= 80 ? '#CE7EAA' : (visual.drunk >= 40 ? '#9C466F' : '#8F2F58');
      ctx.beginPath();
      ctx.moveTo(-70, -60);
      ctx.lineTo(-70, liqY);
      for (let x = -70; x <= 70; x += 14) {
        ctx.lineTo(x, liqY + Math.sin(tSec * 4 + x * 0.06) * 4);
      }
      ctx.lineTo(70, -60);
      ctx.closePath();
      ctx.fill();
      ctx.restore();

      // Little demon horns on rim
      ctx.fillStyle = '#53263B';
      ctx.strokeStyle = '#CE7EAA';
      ctx.lineWidth = 2.5;
      for (const s of [-1, 1]) {
        ctx.beginPath();
        ctx.moveTo(s * 42, -172);
        ctx.quadraticCurveTo(s * 68, -214, s * 32, -222);
        ctx.quadraticCurveTo(s * 48, -198, s * 28, -172);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }

      // Expressive face on cup
      ctx.fillStyle = '#F5EAF0';
      if (sleeping) {
        ctx.fillRect(-26, -124, 16, 3);
        ctx.fillRect(10, -124, 16, 3);
      } else if (visual.moodTag === 'drag') {
        ctx.beginPath();
        ctx.arc(-18, -124, 8, 0, Math.PI * 2);
        ctx.arc(18, -124, 8, 0, Math.PI * 2);
        ctx.fill();
      } else {
        // Left cross pupil & right glowing eye (minimalist homage)
        ctx.strokeStyle = '#F5EAF0';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.moveTo(-24, -124); ctx.lineTo(-12, -124);
        ctx.moveTo(-18, -130); ctx.lineTo(-18, -118);
        ctx.stroke();
        ctx.fillStyle = '#CE7EAA';
        ctx.beginPath();
        ctx.arc(18, -124, 6.5, 0, Math.PI * 2);
        ctx.fill();
      }

      // Mouth
      ctx.strokeStyle = '#F5EAF0';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      if (visual.moodTag === 'denied' || visual.moodTag === 'annoyed') {
        ctx.moveTo(-10, -100); ctx.quadraticCurveTo(0, -108, 10, -100);
      } else {
        ctx.moveTo(-10, -104); ctx.quadraticCurveTo(0, -94, 10, -104);
      }
      ctx.stroke();

      ctx.restore();
    }

    // heightRatio: how much of the canvas height one full 480 px reference clip covers.
    // Same value for every clip, so her size never changes between actions.
    function drawVideoCenteredBottom(ctx, videoEl, entry, w, h, heightRatio, floorY) {
      if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth) return false;
      const drawScale = (h * heightRatio) / REF_HEIGHT;
      const vw = videoEl.videoWidth;
      const vh = videoEl.videoHeight;
      const dw = vw * drawScale;
      const dh = vh * drawScale;
      const bottomGap = (entry && Number(entry.bottomGapPx)) ? Number(entry.bottomGapPx) * drawScale : 0;
      const dx = (w - dw) / 2;
      const baseBottom = Number.isFinite(floorY) ? floorY : h;
      const dy = baseBottom - dh - bottomGap;
      ctx.drawImage(videoEl, dx, dy, dw, dh);
      // Keep an up-to-date frame snapshot for seamless resize/mode switches
      if (lastFrameCanvas.width !== vw || lastFrameCanvas.height !== vh) {
        lastFrameCanvas.width = vw;
        lastFrameCanvas.height = vh;
      }
      lastFrameCtx.clearRect(0, 0, vw, vh);
      lastFrameCtx.drawImage(videoEl, 0, 0, vw, vh);
      hasLastFrame = true;
      return true;
    }

    function drawCachedFrame(ctx, entry, w, h, heightRatio, floorY) {
      if (!hasLastFrame || !lastFrameCanvas.width || !lastFrameCanvas.height) return false;
      const drawScale = (h * heightRatio) / REF_HEIGHT;
      const dw = lastFrameCanvas.width * drawScale;
      const dh = lastFrameCanvas.height * drawScale;
      const bottomGap = (entry && Number(entry.bottomGapPx)) ? Number(entry.bottomGapPx) * drawScale : 0;
      const dx = (w - dw) / 2;
      const baseBottom = Number.isFinite(floorY) ? floorY : h;
      const dy = baseBottom - dh - bottomGap;
      ctx.drawImage(lastFrameCanvas, dx, dy, dw, dh);
      return true;
    }

    // charScale: share of the canvas height a full-height clip takes. Behind a bar the game frames her
    // from about 15% below the top edge, so her clip bottom sits under the counter and her waist is hidden.
    function drawCharacter(ctx, w, h, visual, tSec, { parallaxX = 0, parallaxY = 0, tiltRad = 0, floorY = h, charScale = 0.88, flipX = false, clipRect = null } = {}) {
      const pivotY = Number.isFinite(floorY) ? floorY : h;

      ctx.save();
      if (clipRect) {
        ctx.beginPath();
        ctx.roundRect(clipRect.x, clipRect.y, clipRect.w, clipRect.h, clipRect.r || 0);
        ctx.clip();
      }
      // Pivot spring tilt around bottom-center anchor
      ctx.translate(w / 2 + parallaxX, pivotY + parallaxY);
      ctx.rotate(tiltRad);
      if (flipX) ctx.scale(-1, 1);
      ctx.translate(-w / 2, -pivotY);

      let drew = false;
      if (!usePlaceholder) {
        if (visual && visual.yamiMode) {
          ctx.filter = 'brightness(0.80) contrast(1.08) saturate(1.06)';
        }
        const entry = currentAnimId && manifest && manifest.anims ? manifest.anims[currentAnimId] : null;
        if (activeReady && currentAnimId) {
          drew = drawVideoCenteredBottom(ctx, slots[activeIdx], entry, w, h, charScale, pivotY);
        }
        if (!drew && hasLastFrame) {
          drew = drawCachedFrame(ctx, entry, w, h, charScale, pivotY);
        }
        ctx.filter = 'none';
      } else {
        // Only draw the built-in vector chalice when truly running without a local pet pack
        drawPlaceholder(ctx, w, pivotY, visual, tSec);
      }
      ctx.restore();

      // First-person transparent overlay animation (e.g. coin toss / bell)
      if (!usePlaceholder && overlayReady && currentOverlayId) {
        const oEntry = manifest.anims[currentOverlayId];
        drawVideoCenteredBottom(ctx, overlayEl, oEntry, w, h, 0.55, h);
      }
    }

    function updateHitBuffer(mainCanvas) {
      if (!mainCanvas || !mainCanvas.width || !mainCanvas.height) return;
      const hw = Math.max(40, Math.round(mainCanvas.width / 4));
      const hh = Math.max(40, Math.round(mainCanvas.height / 4));
      if (hitCanvas.width !== hw || hitCanvas.height !== hh) {
        hitCanvas.width = hw;
        hitCanvas.height = hh;
      }
      hitCtx.clearRect(0, 0, hw, hh);
      hitCtx.drawImage(mainCanvas, 0, 0, hw, hh);
      hitData = hitCtx.getImageData(0, 0, hw, hh);
    }

    function hitTestPixel(normX, normY) {
      if (!hitData) return false;
      const x = Math.floor(normX * hitData.width);
      const y = Math.floor(normY * hitData.height);
      if (x < 0 || y < 0 || x >= hitData.width || y >= hitData.height) return false;
      const a = hitData.data[(y * hitData.width + x) * 4 + 3];
      return a > 20;
    }

    function extractTouchRects(winW, winH) {
      if (!hitData) return [];
      const { width: hw, height: hh, data } = hitData;
      const sx = winW / hw, sy = winH / hh;
      const rects = [];
      for (let y = 0; y < hh; y += 2) {
        let runStart = -1;
        for (let x = 0; x <= hw; x++) {
          const opaque = x < hw && data[(y * hw + x) * 4 + 3] > 20;
          if (opaque && runStart < 0) runStart = x;
          else if (!opaque && runStart >= 0) {
            rects.push([
              Math.floor(runStart * sx),
              Math.floor(y * sy),
              Math.ceil((x - runStart) * sx),
              Math.ceil(2 * sy),
            ]);
            runStart = -1;
          }
        }
      }
      return rects.slice(0, 750);
    }

    function isReadyForShot() {
      return usePlaceholder || (activeReady && slots[activeIdx].readyState >= 2);
    }

    return {
      configure,
      setAnimation,
      setOverlay,
      drawCharacter,
      updateHitBuffer,
      hitTestPixel,
      extractTouchRects,
      isReadyForShot,
      getCurrentAnimId: () => currentAnimId,
      isPlaceholder: () => usePlaceholder,
    };
  }

  root.PetVideoStage = { createVideoStage };
})(window);

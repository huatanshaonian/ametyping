(function (root) {
  'use strict';

  // Pandemonium bar scene in depth layers (far -> near):
  //   far   - artbook P45 liquor cabinet with depth blur + vignette + central magenta backlight (full mode only)
  //   mid   - gothic scoreboard using original hand-drawn N2_0..9 digits (wide/full mode)
  //   near  - perspective-mapped seamless dark walnut/mahogany bar counter, contact AO, table mat
  // Supports both golden presets: 16:9 Full Bar and 1:1 Transparent Counter.

  const FAR_PARALLAX = 0.35;
  const MID_PARALLAX = 0.55;

  function createBarStage() {
    let packId = '';
    let manifest = null;
    const imgCache = new Map();
    let blurredBg = null;
    let blurredKey = '';
    let perspWood = null;
    let perspWoodKey = '';

    function loadImg(rel) {
      if (!packId || !rel) return null;
      const key = `${packId}/${rel}`;
      if (!imgCache.has(key)) {
        const im = new Image();
        im.src = `pet-pack://${packId}/${rel}`;
        imgCache.set(key, im);
      }
      const im = imgCache.get(key);
      return im.complete && im.naturalWidth > 0 ? im : null;
    }

    const stage = () => (manifest && manifest.stage) || {};

    function configure(pid, m) {
      packId = pid || '';
      manifest = m || null;
      blurredBg = null;
      blurredKey = '';
      perspWood = null;
      perspWoodKey = '';
      const s = stage();
      for (const rel of [s.bg, s.mat, s.wood, s.sleepSofa]) loadImg(rel);
      if (s.ui && s.ui.digits) {
        for (const rel of Object.values(s.ui.digits)) loadImg(rel);
      }
    }

    // Counter geometry derived purely from logical height h (independent of width w) so switching
    // between 16:9 Full Bar and 1:1 Transparent Counter keeps Femme, mat, glasses, and core props
    // at identical size and identical screen coordinates.
    function counterMetrics(w, h, barMode) {
      if (barMode === 'none') {
        return {
          enabled: false, wide: w / h >= 1.35, counterH: 0, backY: h, surfaceY: h,
          charFloorY: h, matTop: h, matBot: h, matHalfTop: 0, matHalfBot: 0, glassSpacing: 0,
        };
      }
      const wide = w / h >= 1.35;
      const counterH = Math.round(h * 0.22);
      const backY = h - counterH;
      const matHalfTop = Math.round(h * 0.245);
      return {
        enabled: true,
        wide,
        counterH,
        backY,
        surfaceY: backY + Math.round(counterH * 0.54),
        charFloorY: backY + Math.round(counterH * 0.22),
        matTop: backY + Math.round(counterH * 0.14),
        matBot: h - Math.round(counterH * 0.11),
        matHalfTop,
        matHalfBot: Math.round(matHalfTop * 1.11),
        glassSpacing: Math.round(h * 0.155),
      };
    }

    // Deep-blurred cabinet backdrop anchored to the seated eye-level view above the counter.
    // Slightly shifted upward so the towering arches graze/extend past the top edge (no low ceiling).
    function farLayer(w, h, m) {
      const bg = loadImg(stage().bg);
      if (!bg) return null;
      const visH = m && m.enabled ? m.backY : h;
      const key = `${w}x${h}:${visH}`;
      if (blurredBg && blurredKey === key) return blurredBg;
      const pad = Math.ceil(w * 0.05);
      const c = document.createElement('canvas');
      c.width = w + pad * 2;
      c.height = h + pad * 2;
      const cx = c.getContext('2d');
      // Balanced seated-view zoom: shows gothic carved trim and warm sconces near top while staying tall
      const s = Math.max(c.width / bg.naturalWidth, (visH + pad * 2) / bg.naturalHeight) * 1.01;
      const dw = bg.naturalWidth * s;
      const dh = bg.naturalHeight * s;
      const dx = (c.width - dw) / 2;
      const dy = pad + Math.round((visH - dh) * 0.42);
      cx.filter = 'blur(2.0px) brightness(0.70) saturate(0.92)';
      cx.drawImage(bg, dx, dy, dw, dh);
      cx.filter = 'none';

      // Soft magenta rim-glow behind Femme's silhouette (inspired by Still_CounterFam)
      const glow = cx.createRadialGradient(c.width * 0.5, pad + visH * 0.54, visH * 0.05, c.width * 0.5, pad + visH * 0.54, visH * 0.64);
      glow.addColorStop(0, 'rgba(218, 86, 162, 0.26)');
      glow.addColorStop(0.55, 'rgba(128, 36, 94, 0.10)');
      glow.addColorStop(1, 'rgba(10, 5, 12, 0)');
      cx.fillStyle = glow;
      cx.fillRect(0, 0, c.width, c.height);

      // Theater vignette: darken outer corners so the center stage pops
      const vig = cx.createRadialGradient(c.width * 0.5, pad + visH * 0.54, visH * 0.26, c.width * 0.5, pad + visH * 0.54, Math.max(c.width, c.height) * 0.66);
      vig.addColorStop(0, 'rgba(0, 0, 0, 0)');
      vig.addColorStop(0.7, 'rgba(10, 4, 12, 0.34)');
      vig.addColorStop(1, 'rgba(5, 2, 7, 0.78)');
      cx.fillStyle = vig;
      cx.fillRect(0, 0, c.width, c.height);

      blurredBg = { canvas: c, pad };
      blurredKey = key;
      return blurredBg;
    }

    // Pre-render perspective-mapped seamless wood counter surface so grain flows naturally in depth.
    // coreW: when > 0 and full=false, draws a centered 1:1-width floating bar inside a wider 16:9 canvas
    // so the center counter stays rock-steady while the 16:9 wings expand or collapse around it.
    function woodSurface(w, h, m, full, coreW = 0) {
      const wood = loadImg(stage().wood);
      const key = `${w}x${h}:${m.counterH}:${full ? 1 : 0}:${coreW}:${wood ? 1 : 0}`;
      if (perspWood && perspWoodKey === key) return perspWood;
      const c = document.createElement('canvas');
      c.width = w;
      c.height = m.counterH;
      const cx = c.getContext('2d');
      const effW = (!full && coreW > 0) ? Math.min(w, coreW) : w;
      const xOff = Math.round((w - effW) / 2);
      const inset = full ? 0 : Math.round(effW * 0.035);

      cx.beginPath();
      if (full) {
        cx.moveTo(0, 0);
        cx.lineTo(w, 0);
        cx.lineTo(w, m.counterH);
        cx.lineTo(0, m.counterH);
      } else {
        const r = 6;
        const tl = xOff + inset + effW * 0.025;
        const tr = xOff + effW - inset - effW * 0.025;
        cx.moveTo(tl + r, 0);
        cx.lineTo(tr - r, 0);
        cx.quadraticCurveTo(tr, 0, tr + 2, r);
        cx.lineTo(xOff + effW - 3, m.counterH - 4);
        cx.quadraticCurveTo(xOff + effW - 2, m.counterH, xOff + effW - 7, m.counterH);
        cx.lineTo(xOff + 7, m.counterH);
        cx.quadraticCurveTo(xOff + 2, m.counterH, xOff + 3, m.counterH - 4);
        cx.lineTo(tl - 2, r);
        cx.quadraticCurveTo(tl, 0, tl + r, 0);
      }
      cx.closePath();
      cx.save();
      cx.clip();

      if (wood) {
        // Row-by-row perspective mapping: horizontal grain widens as it approaches the viewer
        const strips = Math.max(16, Math.min(40, Math.round(m.counterH / 2)));
        const sw = wood.naturalWidth;
        const sh = wood.naturalHeight;
        for (let i = 0; i < strips; i++) {
          const t = i / strips;
          const y0 = Math.floor(t * m.counterH);
          const y1 = Math.ceil(((i + 1) / strips) * m.counterH);
          const shRow = Math.max(1, y1 - y0);
          // Perspective compression: near edge shows slightly wider wood planks
          const depthScale = 0.72 + t * 0.44;
          const tileW = Math.max(64, Math.round(sw * 0.55 * depthScale));
          const sy = Math.min(sh - 2, Math.floor(Math.pow(t, 0.85) * (sh - 2)));
          const srcH = Math.max(1, Math.ceil(sh / strips));
          const startX = (w - tileW) / 2;
          // Tile symmetrically from center outward
          for (let tx = startX - Math.ceil(startX / tileW) * tileW; tx < w; tx += tileW) {
            cx.drawImage(wood, 0, sy, sw, Math.min(srcH, sh - sy), tx, y0, tileW + 0.5, shRow);
          }
        }
      } else {
        const g = cx.createLinearGradient(0, 0, 0, m.counterH);
        g.addColorStop(0, '#321820');
        g.addColorStop(1, '#160B10');
        cx.fillStyle = g;
        cx.fillRect(0, 0, w, m.counterH);
      }

      // Matte oiled walnut wood depth shading (rich foreground falloff, zero glossy mirror glare)
      const shade = cx.createLinearGradient(0, 0, 0, m.counterH);
      shade.addColorStop(0, 'rgba(24, 12, 18, 0.22)');
      shade.addColorStop(0.18, 'rgba(12, 5, 10, 0.14)');
      shade.addColorStop(0.62, 'rgba(8, 3, 7, 0.36)');
      shade.addColorStop(1, 'rgba(4, 1, 5, 0.76)');
      cx.fillStyle = shade;
      cx.fillRect(0, 0, w, m.counterH);

      // Subtle side darkening so counter blends with stage vignette
      const side = cx.createLinearGradient(0, 0, w, 0);
      side.addColorStop(0, 'rgba(5, 2, 7, 0.48)');
      side.addColorStop(0.18, 'rgba(5, 2, 7, 0)');
      side.addColorStop(0.82, 'rgba(5, 2, 7, 0)');
      side.addColorStop(1, 'rgba(5, 2, 7, 0.48)');
      cx.fillStyle = side;
      cx.fillRect(0, 0, w, m.counterH);

      cx.restore();

      // Subtle matte wood bevel rim along counter back edge catching dim warm-plum cabinet backlight
      cx.save();
      if (full) {
        const rim = cx.createLinearGradient(0, 0, w, 0);
        rim.addColorStop(0, 'rgba(140, 92, 118, 0.04)');
        rim.addColorStop(0.28, 'rgba(176, 126, 152, 0.18)');
        rim.addColorStop(0.50, 'rgba(218, 152, 188, 0.26)');
        rim.addColorStop(0.72, 'rgba(176, 126, 152, 0.18)');
        rim.addColorStop(1, 'rgba(140, 92, 118, 0.04)');
        cx.fillStyle = rim;
        cx.fillRect(0, 0, w, 2);
      } else {
        cx.strokeStyle = 'rgba(201, 162, 91, 0.36)';
        cx.lineWidth = 1;
        cx.beginPath();
        const rimL = xOff + inset + effW * 0.025 + 5;
        const rimR = xOff + effW - inset - effW * 0.025 - 5;
        cx.moveTo(rimL, 0.75);
        cx.lineTo(rimR, 0.75);
        cx.stroke();
      }
      cx.restore();

      perspWood = c;
      perspWoodKey = key;
      return perspWood;
    }

    // Draw an integer string using the game's hand-drawn N2_0..9_Number_blackborder sprites.
    function drawGameDigits(ctx, text, cx, cy, digitH) {
      const digits = stage().ui && stage().ui.digits;
      const str = String(text);
      if (digits) {
        const imgs = [...str].map((ch) => loadImg(digits[ch]));
        if (imgs.every(Boolean)) {
          const widths = imgs.map((im) => Math.max(4, (digitH * im.naturalWidth) / im.naturalHeight));
          const gap = Math.max(1, digitH * 0.05);
          const totalW = widths.reduce((a, b) => a + b, 0) + gap * (imgs.length - 1);
          let x = cx - totalW / 2;
          const y = cy - digitH / 2;
          for (let i = 0; i < imgs.length; i++) {
            ctx.drawImage(imgs[i], x, y, widths[i], digitH);
            x += widths[i] + gap;
          }
          return true;
        }
      }
      ctx.font = `bold ${Math.round(digitH * 0.92)}px Georgia, serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.strokeStyle = '#12080D';
      ctx.lineWidth = 3;
      ctx.strokeText(str, cx, cy);
      ctx.fillStyle = '#F7F1E6';
      ctx.fillText(str, cx, cy);
      return false;
    }

    // Gothic scoreboard mounted on the cabinet right side (shown in full bar mode).
    function drawScoreboard(ctx, w, h, m, visual, tSec, px) {
      const ph = Math.round(h * (m.wide ? 0.21 : 0.185));
      const pw = Math.round(ph * 1.24);
      const px0 = w - pw - (m.wide ? 12 : 8) + px;
      const py0 = Math.round(h * 0.045);

      ctx.save();
      // Dark velvet-glass plaque with subtle gothic bevel
      const bg = ctx.createLinearGradient(px0, py0, px0, py0 + ph);
      bg.addColorStop(0, 'rgba(20, 11, 18, 0.84)');
      bg.addColorStop(1, 'rgba(11, 7, 12, 0.88)');
      ctx.fillStyle = bg;
      ctx.strokeStyle = 'rgba(201, 162, 91, 0.36)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(px0, py0, pw, ph, 5);
      ctx.fill();
      ctx.stroke();

      // Liquid neon tubes at both flanks: left = Femme alcohol, right = AI work pulse
      const tubeW = Math.max(2.5, pw * 0.042);
      const drunkFrac = Math.max(0.06, (visual.drunk || 0) / 100);
      const aiCol = visual.moodTag === 'waiting' ? '#FF6E9A' : visual.moodTag === 'thinking' ? '#7EE2FF' : '#62E07A';
      const aiFrac = visual.moodTag === 'thinking' ? 0.55 + Math.sin(tSec * 3.5) * 0.22 : (visual.moodTag === 'waiting' ? 0.85 : 0.45);
      for (const [tx, frac, col] of [[px0 + pw * 0.055, drunkFrac, '#E048A0'], [px0 + pw * 0.945 - tubeW, aiFrac, aiCol]]) {
        const ty = py0 + ph * 0.11;
        const th = ph * 0.78;
        ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
        ctx.beginPath();
        ctx.roundRect(tx, ty, tubeW, th, 2);
        ctx.fill();
        ctx.shadowColor = col;
        ctx.shadowBlur = 7;
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.roundRect(tx, ty + th * (1 - frac), tubeW, th * frac, 2);
        ctx.fill();
        ctx.shadowBlur = 0;
      }

      const midX = px0 + pw / 2;
      ctx.strokeStyle = 'rgba(215, 198, 178, 0.22)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(midX, py0 + ph * 0.22);
      ctx.lineTo(midX, py0 + ph * 0.88);
      ctx.stroke();

      const lx = px0 + pw * 0.31;
      const rx = px0 + pw * 0.69;
      const fs = Math.max(8, Math.round(ph * 0.125));
      ctx.font = `700 ${fs}px "Cinzel", Georgia, serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(232, 220, 206, 0.88)';
      ctx.fillText('DRUNK', lx, py0 + ph * 0.17);
      ctx.fillText('AI', rx, py0 + ph * 0.17);

      // Hand-drawn game digits for crisp legibility at any size
      const digitH = Math.max(15, ph * 0.36);
      drawGameDigits(ctx, String(visual.drunk || 0), lx, py0 + ph * 0.52, digitH);
      drawGameDigits(ctx, String((visual.panel && visual.panel.n) || 0), rx, py0 + ph * 0.52, digitH);

      ctx.font = `700 ${Math.max(8, Math.round(fs * 0.92))}px "Cinzel", Georgia, serif`;
      ctx.fillStyle = 'rgba(189, 175, 168, 0.8)';
      ctx.fillText('/ 100', lx, py0 + ph * 0.84);
      const stText = visual.moodTag === 'waiting' ? 'WAIT' : visual.moodTag === 'thinking' ? 'RUN' : 'IDLE';
      ctx.fillStyle = aiCol;
      ctx.fillText(stText, rx, py0 + ph * 0.84);
      ctx.restore();
    }

    function drawWoodLightPool(ctx, cx, cy, rx, ry, rgb, alpha) {
      if (alpha <= 0.004) return;
      ctx.save();
      ctx.globalCompositeOperation = 'screen';
      const g = ctx.createRadialGradient(cx, cy, 1, cx, cy, rx);
      g.addColorStop(0, `rgba(${rgb}, ${alpha.toFixed(3)})`);
      g.addColorStop(0.38, `rgba(${rgb}, ${(alpha * 0.42).toFixed(3)})`);
      g.addColorStop(0.75, `rgba(${rgb}, ${(alpha * 0.11).toFixed(3)})`);
      g.addColorStop(1, `rgba(${rgb}, 0)`);
      ctx.fillStyle = g;
      ctx.translate(cx, cy);
      ctx.scale(1, ry / Math.max(1, rx));
      ctx.beginPath();
      ctx.arc(0, 0, rx, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    function drawBack(ctx, w, h, barMode, visual, tSec, px = 0, reveal = null, opts = {}) {
      if (barMode !== 'full') return;
      if (reveal && reveal.radius <= 1) return;
      const m = counterMetrics(w, h, barMode);
      const candlesLit = opts.alwaysOnTop !== false;
      ctx.save();
      // Subtle rounded frame for full-bar mode
      ctx.beginPath();
      ctx.roundRect(0.5, 0.5, w - 1, h - 1, 7);
      ctx.clip();
      // During bell hypnosis transition, clip the entire backdrop radially from Femme's center
      if (reveal && Number.isFinite(reveal.radius)) {
        ctx.beginPath();
        ctx.arc(reveal.cx, reveal.cy, Math.max(0, reveal.radius), 0, Math.PI * 2);
        ctx.clip();
      }

      const far = farLayer(w, h, m);
      if (far) ctx.drawImage(far.canvas, -far.pad + px * FAR_PARALLAX, -far.pad);
      else {
        const g = ctx.createLinearGradient(0, 0, 0, h);
        g.addColorStop(0, '#2B1024');
        g.addColorStop(1, '#110C12');
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, w, h);
      }

      // Soft atmospheric air glow behind voice spirit and lit candles (screen-blended, zero sharp boxes)
      const cx = w * 0.5;
      const yamiBg = Boolean(visual && visual.yamiMode);
      ctx.save();
      ctx.globalCompositeOperation = 'screen';
      const spX = cx - h * 0.365;
      const spY = m.backY - h * 0.24;
      const spGlow = ctx.createRadialGradient(spX, spY, 2, spX, spY, h * 0.19);
      spGlow.addColorStop(0, 'rgba(92, 162, 245, 0.22)');
      spGlow.addColorStop(0.55, 'rgba(72, 118, 210, 0.06)');
      spGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = spGlow;
      ctx.fillRect(0, 0, w, m.backY);
      if (candlesLit) {
        const flk = 0.92 + 0.08 * Math.sin(tSec * 6.8);
        const leftRgb = yamiBg ? '238, 72, 128' : '86, 178, 255';
        const lights = [[cx - h * 0.325, leftRgb], [cx + h * 0.475, '238, 72, 128']];
        for (const [lx, rgb] of lights) {
          const cg = ctx.createRadialGradient(lx, m.backY - 6, 2, lx, m.backY - 6, h * 0.26);
          cg.addColorStop(0, `rgba(${rgb}, ${(0.16 * flk).toFixed(3)})`);
          cg.addColorStop(0.55, `rgba(${rgb}, ${(0.05 * flk).toFixed(3)})`);
          cg.addColorStop(1, 'rgba(0, 0, 0, 0)');
          ctx.fillStyle = cg;
          ctx.fillRect(0, 0, w, m.backY);
        }
      }
      ctx.restore();

      // Main story Level 4 (Yami) atmosphere: crimson-darkened backdrop tint + deeper vignette pulse
      if (visual && visual.yamiMode) {
        const pulse = 0.5 + Math.sin(tSec * 1.8) * 0.5;
        ctx.fillStyle = `rgba(68, 6, 28, ${(0.28 + pulse * 0.06).toFixed(3)})`;
        ctx.fillRect(0, 0, w, m.backY);
        const yv = ctx.createRadialGradient(w * 0.5, m.backY * 0.52, m.backY * 0.16, w * 0.5, m.backY * 0.52, Math.max(w, h) * 0.62);
        yv.addColorStop(0, 'rgba(190, 20, 72, 0.14)');
        yv.addColorStop(0.65, 'rgba(18, 2, 10, 0.25)');
        yv.addColorStop(1, 'rgba(6, 0, 5, 0.62)');
        ctx.fillStyle = yv;
        ctx.fillRect(0, 0, w, m.backY);
      }

      // Subtle floating tavern dust motes (warm gold/pink in normal mode, rising crimson embers in L4 Yami)
      const yami = Boolean(visual && visual.yamiMode);
      const moteCount = m.wide ? 16 : 8;
      for (let i = 0; i < moteCount; i++) {
        const seed = i * 1.73205 + 0.5;
        const speed = yami ? 0.045 : 0.022;
        const pyNorm = (1 - (((tSec * speed + (seed * 0.37) % 1)) % 1));
        const pxNorm = ((Math.sin(seed * 7.1) * 0.5 + 0.5) + Math.sin(tSec * 0.45 + seed) * 0.025);
        const mx = pxNorm * w + px * 0.45;
        const my = pyNorm * m.backY * 0.94;
        const alpha = Math.sin(pyNorm * Math.PI) * (0.22 + 0.18 * Math.sin(tSec * 1.9 + seed * 3));
        if (alpha <= 0.02) continue;
        const rad = 0.9 + (i % 3) * 0.45;
        ctx.fillStyle = yami
          ? `rgba(255, 110, 145, ${alpha.toFixed(3)})`
          : (i % 2 === 0 ? `rgba(255, 224, 178, ${alpha.toFixed(3)})` : `rgba(235, 154, 212, ${alpha.toFixed(3)})`);
        ctx.beginPath();
        ctx.arc(mx, my, rad, 0, Math.PI * 2);
        ctx.fill();
      }

      drawScoreboard(ctx, w, h, m, visual, tSec, px * MID_PARALLAX);
      ctx.restore();
    }

    // Soft contact shadow clipped strictly onto the counter surface (y >= backY), never spilling onto Femme's waist.
    function drawCharacterContactShadow(ctx, w, h, barMode) {
      if (barMode === 'none') return;
      const m = counterMetrics(w, h, barMode);
      const cx = w * 0.5;
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, m.backY, w, m.counterH);
      ctx.clip();
      const g = ctx.createRadialGradient(cx, m.backY, 4, cx, m.backY, m.matHalfTop * 0.95);
      g.addColorStop(0, 'rgba(6, 2, 8, 0.52)');
      g.addColorStop(0.55, 'rgba(6, 2, 8, 0.18)');
      g.addColorStop(1, 'rgba(6, 2, 8, 0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.ellipse(cx, m.backY, m.matHalfTop * 0.92, Math.max(8, m.counterH * 0.22), 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    function drawFront(ctx, w, h, barMode, visual, tSec, reveal = null, opts = {}) {
      if (barMode === 'none') return;
      const m = counterMetrics(w, h, barMode);
      const full = barMode === 'full';
      const inReveal = full && reveal && Number.isFinite(reveal.radius);
      const candlesLit = opts.alwaysOnTop !== false;
      const yami = Boolean(visual && visual.yamiMode);

      // During radial bell transition, always keep the centered 1:1 floating bar solid underneath
      if (inReveal) {
        const coreSurf = woodSurface(w, h, m, false, h);
        ctx.drawImage(coreSurf, 0, m.backY);
      }

      ctx.save();
      if (full) {
        ctx.beginPath();
        ctx.roundRect(0.5, 0.5, w - 1, h - 1, 7);
        ctx.clip();
      }
      if (inReveal) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(reveal.cx, reveal.cy, Math.max(0, reveal.radius), 0, Math.PI * 2);
        ctx.clip();
        const surfFull = woodSurface(w, h, m, true, 0);
        ctx.drawImage(surfFull, 0, m.backY);
        ctx.restore();
      } else {
        // In transparent counter mode on a 16:9 canvas, keep only the centered 1:1 floating bar opaque
        // so the transparent side wings stay 100% click-through and mode switches never resize the window.
        const surf = woodSurface(w, h, m, full, full ? 0 : h);
        ctx.drawImage(surf, 0, m.backY);
      }

      // Unified matte-wood diffuse light pools (clipped strictly to counter surface, synchronized with candles)
      const cx = w / 2;
      ctx.save();
      if (full) {
        ctx.beginPath();
        ctx.rect(0, m.backY, w, m.counterH);
        ctx.clip();
        if (inReveal) {
          ctx.beginPath();
          ctx.arc(reveal.cx, reveal.cy, Math.max(0, reveal.radius), 0, Math.PI * 2);
          ctx.clip();
        }
        drawWoodLightPool(ctx, cx, m.backY + m.counterH * 0.22, w * 0.34, m.counterH * 0.55, yami ? '196, 56, 108' : '196, 82, 148', 0.16);
      } else {
        const coreW = Math.min(w, h);
        ctx.beginPath();
        ctx.rect(Math.round((w - coreW) / 2), m.backY, coreW, m.counterH);
        ctx.clip();
      }
      if (candlesLit) {
        const flkL = 0.92 + 0.08 * Math.sin(tSec * 7.3 + 0.4);
        const lOuterRgb = yami ? '236, 72, 128' : '88, 184, 255';
        const lCoreRgb = yami ? '255, 148, 186' : '168, 228, 255';
        drawWoodLightPool(ctx, cx - h * 0.325, m.backY + m.counterH * 0.36, h * 0.272, m.counterH * 0.36, lOuterRgb, 0.30 * flkL);
        drawWoodLightPool(ctx, cx - h * 0.325, m.backY + m.counterH * 0.34, h * 0.116, m.counterH * 0.18, lCoreRgb, 0.22 * flkL);
        if (full && m.wide) {
          const flkR = 0.92 + 0.08 * Math.sin(tSec * 7.1 + 2.7);
          drawWoodLightPool(ctx, cx + h * 0.475, m.backY + m.counterH * 0.34, h * 0.30, m.counterH * 0.38, '236, 72, 128', 0.32 * flkR);
          drawWoodLightPool(ctx, cx + h * 0.475, m.backY + m.counterH * 0.32, h * 0.122, m.counterH * 0.18, '255, 148, 186', 0.20 * flkR);
          // Subtle diffused light transmitted through the rose glass dome onto walnut wood (no mirror!)
          drawWoodLightPool(ctx, cx + h * 0.59, m.backY + h * 0.048, h * 0.133, m.counterH * 0.17, '196, 72, 142', 0.14);
        }
      }
      ctx.restore();

      // Soft character contact AO falling onto the back edge of the counter
      drawCharacterContactShadow(ctx, w, h, barMode);

      // Original gothic table mat mapped onto a perspective trapezoid (always unclipped in the core area)
      const mat = loadImg(stage().mat);
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(cx - m.matHalfTop, m.matTop);
      ctx.lineTo(cx + m.matHalfTop, m.matTop);
      ctx.lineTo(cx + m.matHalfBot, m.matBot);
      ctx.lineTo(cx - m.matHalfBot, m.matBot);
      ctx.closePath();
      ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
      ctx.shadowBlur = 5;
      ctx.shadowOffsetY = 2;
      ctx.fillStyle = '#0D0910';
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      ctx.clip();

      if (mat) {
        const rowsN = 24;
        const mh = m.matBot - m.matTop;
        for (let r = 0; r < rowsN; r++) {
          const t0 = r / rowsN;
          const half = m.matHalfTop + (m.matHalfBot - m.matHalfTop) * t0;
          ctx.drawImage(
            mat,
            0, (mat.naturalHeight * r) / rowsN, mat.naturalWidth, mat.naturalHeight / rowsN + 1,
            cx - half, m.matTop + mh * t0, half * 2, mh / rowsN + 1
          );
        }
      }
      ctx.restore();
      ctx.restore();

      // Refined window outer hairline in full-bar mode (clipped by radial reveal while transitioning)
      if (full) {
        ctx.save();
        if (inReveal) {
          ctx.beginPath();
          ctx.arc(reveal.cx, reveal.cy, Math.max(0, reveal.radius), 0, Math.PI * 2);
          ctx.clip();
        }
        ctx.strokeStyle = 'rgba(201, 162, 91, 0.30)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(0.5, 0.5, w - 1, h - 1, 7);
        ctx.stroke();
        ctx.restore();
      }
    }

    return { configure, counterMetrics, drawBack, drawFront };
  }

  root.PetBarStage = { createBarStage };
})(window);

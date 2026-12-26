(function (root) {
  'use strict';

  // Interactive bar counter props crafted as natural tavern furnishings (no harsh popup boxes):
  //   gramophone  mute/unmute toggle in wide/full bar mode
  //   bottle      opens a low velvet liquor display along the counter (never covers Femme's face)
  //   key         1 resting key on the right; click fans out all 3 keys as a soft tabletop display
  //   coin        resting perspective coin; click tosses using original spin frames & clear face reveal
  //   grip        invisible until pointer approaches bottom-right corner

  const DRINKS = [
    'bottle_water', 'bottle_hellmouth', 'bottle_hellquila', 'bottle_belphemead',
    'bottle_asmoretto', 'bottle_mamontreau', 'bottle_leviavit', 'bottle_beelzebourbon',
    'bottle_lucifabsinthe', 'bottle_satavodka', 'bottle_astarquila', 'bottle_hellspiritus',
  ];
  const KEYS = [
    { id: 'key_silver', fallback: '白银之钥', mode: '正常', glow: '198, 210, 232' },
    { id: 'key_gold', fallback: '黄金之钥', mode: '自动', glow: '228, 186, 98' },
    { id: 'key_goddess', fallback: '女神碎片', mode: 'Level 4 暗影', glow: '232, 118, 168' },
  ];

  function createBarProps() {
    let packId = '';
    let manifest = null;
    const imgs = new Map();
    const extImgs = new Map();
    const trimCache = new Map();
    let rects = {};
    let menuOpen = false;
    let menuRects = [];
    let keyShelfOpen = false;
    let keyShelfOpenedAt = 0;
    let keyShelfRects = [];
    let spellFanOpen = false;
    let spellFanOpenedAt = 0;
    let spellFanRects = [];
    let activeKey = 'key_silver';
    let bottleId = 'bottle_lucifabsinthe';
    let bellRingAt = 0; // timestamp of last handbell ring animation
    let candleOutAt = 0; // timestamp when candle was extinguished (plays 12-frame T_FIRE_A_TYPEB_OUT)
    let lastCoinYes = true;
    let coin = null; // { t0, yes, notified } — physical tabletop coin toss
    let drawnCard = null; // { id, t0 }
    const decor = () => root.PetBarDecor || null;

    function img(rel) {
      if (!packId || !rel) return null;
      const key = `${packId}/${rel}`;
      if (!imgs.has(key)) {
        const im = new Image();
        im.src = `pet-pack://${packId}/${rel}`;
        imgs.set(key, im);
      }
      const im = imgs.get(key);
      return im.complete && im.naturalWidth > 0 ? im : null;
    }

    function extImg(url) {
      const clean = String(url || '').trim();
      if (!clean) return null;
      const src = clean.startsWith('data:') ? clean : (clean.includes('?') ? clean : `${clean}?param=240y240`);
      if (!extImgs.has(src)) {
        const im = new Image();
        im.src = src;
        extImgs.set(src, im);
        if (extImgs.size > 24) extImgs.delete(extImgs.keys().next().value);
      }
      const im = extImgs.get(src);
      return im.complete && im.naturalWidth > 0 ? im : null;
    }

    function item(id) {
      const it = manifest && manifest.items && manifest.items[id];
      return it ? img(it.file) : null;
    }

    function trimmed(im) {
      if (trimCache.has(im.src)) return trimCache.get(im.src);
      const c = document.createElement('canvas');
      c.width = im.naturalWidth;
      c.height = im.naturalHeight;
      const cx = c.getContext('2d', { willReadFrequently: true });
      cx.drawImage(im, 0, 0);
      const { data } = cx.getImageData(0, 0, c.width, c.height);
      let x0 = c.width, y0 = c.height, x1 = -1, y1 = -1;
      for (let y = 0; y < c.height; y += 2) {
        for (let x = 0; x < c.width; x += 2) {
          if (data[(y * c.width + x) * 4 + 3] > 16) {
            if (x < x0) x0 = x;
            if (x > x1) x1 = x;
            if (y < y0) y0 = y;
            if (y > y1) y1 = y;
          }
        }
      }
      let out = c;
      if (x1 > x0 && y1 > y0) {
        out = document.createElement('canvas');
        out.width = x1 - x0 + 2;
        out.height = y1 - y0 + 2;
        out.getContext('2d').drawImage(c, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
      }
      trimCache.set(im.src, out);
      return out;
    }

    const stage = () => (manifest && manifest.stage) || {};

    function drinkName(id) {
      const loc = manifest && manifest.texts && manifest.texts.drinks && manifest.texts.drinks[id];
      if (loc && loc.zh) return loc.zh;
      if (window.PetStateMachine && window.PetStateMachine.DRINK_CATALOG[id]) {
        return window.PetStateMachine.DRINK_CATALOG[id].name;
      }
      return id.replace('bottle_', '');
    }

    function keyName(id) {
      const loc = manifest && manifest.texts && manifest.texts.keys && manifest.texts.keys[id];
      if (loc && loc.zh) return loc.zh;
      const k = KEYS.find((e) => e.id === id);
      return k ? k.fallback : id;
    }

    function configure(pid, m) {
      packId = pid || '';
      manifest = m || null;
      const s = stage();
      if (s.props) {
        for (const p of Object.values(s.props)) if (p && p.file) img(p.file);
      }
      if (s.ui && s.ui.cardBack) img(s.ui.cardBack);
      if (s.confuse && Array.isArray(s.confuse.frames)) {
        for (const rel of s.confuse.frames) img(rel);
      }
      if (s.coin) {
        for (const rel of [...(s.coin.spin || []), s.coin.faceYes, s.coin.faceNo]) img(rel);
      }
      if (s.fire) {
        for (const k of ['red', 'blue', 'out']) {
          for (const rel of s.fire[k] || []) img(rel);
        }
      }
      const tarotIds = decor() ? decor().TAROT_CARDS.map((c) => c[0]) : [];
      for (const id of [...DRINKS, ...KEYS.map((k) => k.id), ...tarotIds]) item(id);
    }

    function setBottle(id) {
      if (id) bottleId = id;
    }

    function setActiveKey(id) {
      if (KEYS.some((k) => k.id === id)) activeKey = id;
    }

    // Draw an upright prop (bottle / gramophone / rose dome) standing on the matte walnut counter
    // with shape-accurate silhouette cast shadow + optional directional candle rim light (ZERO mirror reflections!).
    function stand(ctx, im, x, floorY, hPx, {
      alignRight = false,
      hover = false,
      filter = '',
      shadow = null,
      rimGlow = null,
    } = {}) {
      const t = trimmed(im);
      const wPx = (hPx * t.width) / t.height;
      const left = alignRight ? x - wPx : x;
      const lift = hover ? 2 : 0;
      const top = floorY - hPx - lift;
      const dMod = decor();

      if (dMod && dMod.drawSilhouetteStandShadow) {
        dMod.drawSilhouetteStandShadow(ctx, t, left, floorY + 0.5, wPx, hPx, shadow || {});
      }

      ctx.save();
      if (hover) {
        ctx.shadowColor = 'rgba(226, 168, 200, 0.55)';
        ctx.shadowBlur = 10;
      }
      const f = [filter, hover ? 'brightness(1.12)' : ''].filter(Boolean).join(' ');
      if (f) ctx.filter = f;
      ctx.drawImage(t, left, top, wPx, hPx);
      ctx.restore();

      if (rimGlow && dMod && dMod.drawPropRim) {
        dMod.drawPropRim(ctx, t, left, top, wPx, hPx, rimGlow);
      }
      return { x: left, y: top, w: wPx, h: hPx };
    }

    // Draw a single key resting flat/diagonally on the counter top (physically grounded, never upright).
    function drawRestingKey(ctx, im, cx, cy, lenPx, angleRad, hover, glowRgb) {
      const t = trimmed(im);
      const aspect = t.width / t.height;
      const drawH = lenPx;
      const drawW = drawH * aspect;
      const lift = hover ? 3 : 0;

      ctx.save();
      ctx.translate(cx, cy - lift);
      // Perspective foreshortening so the key lies naturally across the tabletop
      ctx.scale(1, 0.62);
      ctx.rotate(angleRad);

      // Soft shadow on wood beneath the resting key
      ctx.save();
      ctx.translate(2, 5 + lift);
      ctx.globalAlpha = 0.48;
      ctx.filter = 'brightness(0) blur(2px)';
      ctx.drawImage(t, -drawW / 2, -drawH / 2, drawW, drawH);
      ctx.restore();

      if (hover) {
        ctx.shadowColor = `rgba(${glowRgb}, 0.85)`;
        ctx.shadowBlur = 12;
        ctx.filter = 'brightness(1.16)';
      }
      ctx.drawImage(t, -drawW / 2, -drawH / 2, drawW, drawH);
      ctx.restore();

      const hitW = Math.max(drawH * 0.82, 34);
      const hitH = Math.max(drawH * 0.48, 24);
      return { x: cx - hitW / 2, y: cy - hitH / 2 - lift, w: hitW, h: hitH };
    }

    // Soft velvet-tabletop fan display of all 3 keys (no boxed popup modal).
    function drawKeyShelf(ctx, w, h, m, anchorX, anchorY, tNow, hover) {
      keyShelfRects = [];
      const prog = Math.min(1, (tNow - keyShelfOpenedAt) / 210);
      const ease = 1 - Math.pow(1 - prog, 3);
      const keyH = Math.round(h * (m.wide ? 0.20 : 0.175));
      const step = Math.max(36, Math.round(keyH * 0.66));
      const centerX = Math.max(step * 1.4, Math.min(w - step * 1.4, anchorX));
      const baseY = Math.max(keyH + 22, anchorY - h * 0.045);

      // Subtle atmospheric velvet halo behind the three displayed keys (no hard border or dialog box)
      ctx.save();
      const haloW = step * 2.4;
      const haloH = keyH * 0.72;
      const hg = ctx.createRadialGradient(centerX, baseY - keyH * 0.45, 6, centerX, baseY - keyH * 0.45, haloW * 0.68);
      hg.addColorStop(0, `rgba(18, 8, 16, ${(0.78 * ease).toFixed(3)})`);
      hg.addColorStop(0.65, `rgba(18, 8, 16, ${(0.42 * ease).toFixed(3)})`);
      hg.addColorStop(1, 'rgba(18, 8, 16, 0)');
      ctx.fillStyle = hg;
      ctx.beginPath();
      ctx.ellipse(centerX, baseY - keyH * 0.45, haloW * 0.68, haloH, 0, 0, Math.PI * 2);
      ctx.fill();

      // Delicate hair-thin gold display line under the keys
      const lg = ctx.createLinearGradient(centerX - haloW * 0.55, baseY, centerX + haloW * 0.55, baseY);
      lg.addColorStop(0, 'rgba(201, 162, 91, 0)');
      lg.addColorStop(0.5, `rgba(201, 162, 91, ${(0.45 * ease).toFixed(3)})`);
      lg.addColorStop(1, 'rgba(201, 162, 91, 0)');
      ctx.strokeStyle = lg;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(centerX - haloW * 0.55, baseY + 3);
      ctx.lineTo(centerX + haloW * 0.55, baseY + 3);
      ctx.stroke();

      KEYS.forEach((k, i) => {
        const im = item(k.id);
        const offset = (i - 1) * step * ease;
        const kx = centerX + offset;
        const archY = Math.abs(i - 1) * 5;
        const isHover = hover === `keypick:${k.id}`;
        const isActive = k.id === activeKey;
        const lift = (isHover ? 9 : isActive ? 3 : 0) * ease;
        const tilt = (i - 1) * 0.14 * ease;
        const scale = isHover ? 1.1 : 1.0;

        ctx.save();
        ctx.globalAlpha = ease;
        ctx.translate(kx, baseY - keyH * 0.48 + archY - lift);
        ctx.rotate(tilt);

        if (isHover || isActive) {
          const rg = ctx.createRadialGradient(0, 0, 2, 0, 0, keyH * 0.46);
          rg.addColorStop(0, `rgba(${k.glow}, ${isHover ? 0.45 : 0.22})`);
          rg.addColorStop(1, `rgba(${k.glow}, 0)`);
          ctx.fillStyle = rg;
          ctx.beginPath();
          ctx.arc(0, 0, keyH * 0.46, 0, Math.PI * 2);
          ctx.fill();
        }

        if (im) {
          const t = trimmed(im);
          const dh = keyH * scale;
          const dw = (dh * t.width) / t.height;
          ctx.shadowColor = isHover ? `rgba(${k.glow}, 0.8)` : 'rgba(4, 1, 6, 0.8)';
          ctx.shadowBlur = isHover ? 12 : 6;
          if (isHover) ctx.filter = 'brightness(1.16)';
          ctx.drawImage(t, -dw / 2, -dh / 2, dw, dh);
        }
        ctx.restore();

        keyShelfRects.push({
          x: kx - step * 0.48,
          y: baseY - keyH - 8,
          w: step * 0.96,
          h: keyH + 16,
          id: k.id,
        });
      });

      ctx.restore();
    }

    // Gothic silver handbell resting on the counter (16:9 Full Bar <-> 1:1 Transparent Counter switch).
    // Rocks briskly with shimmering sound-wave arcs when rung.
    function drawBell(ctx, cx, floorY, hPx, tNow, hover, isFullWide, candlesLit = true) {
      const prop = stage().props && stage().props.bell;
      const bim = prop && img(prop.file);
      const wPx = bim ? (hPx * bim.naturalWidth) / bim.naturalHeight : hPx * 0.56;
      const ringAge = bellRingAt ? (tNow - bellRingAt) / 1000 : 99;
      const ringing = ringAge >= 0 && ringAge < 0.85;
      const sway = ringing ? Math.sin(ringAge * 28) * Math.exp(-ringAge * 3.2) * 0.36 : 0;
      const lift = (hover ? 2 : 0) + (ringing ? Math.sin(Math.min(1, ringAge / 0.85) * Math.PI) * 5 : 0);
      const dMod = decor();

      ctx.save();
      if (bim && dMod && dMod.drawSilhouetteStandShadow) {
        dMod.drawSilhouetteStandShadow(ctx, bim, cx - wPx / 2, floorY + 0.5, wPx, hPx, {
          shearX: -0.58, squashY: 0.22, castAlpha: ringing ? 0.22 : 0.46, castBlur: 2.4, contactAlpha: ringing ? 0.25 : 0.68,
        });
      }

      const pivotY = floorY - hPx * 0.84 - lift;
      ctx.translate(cx, pivotY);
      ctx.rotate(sway);

      if (ringing || hover) {
        ctx.shadowColor = ringing ? 'rgba(238, 118, 188, 0.88)' : 'rgba(220, 212, 232, 0.72)';
        ctx.shadowBlur = ringing ? 13 : 8;
        ctx.filter = 'brightness(1.14)';
      } else {
        ctx.filter = isFullWide ? 'brightness(0.92)' : 'brightness(0.94)';
      }

      if (bim) {
        ctx.drawImage(bim, -wPx / 2, -hPx * 0.16, wPx, hPx);
        if (candlesLit && !ringing && dMod && dMod.drawPropRim) {
          dMod.drawPropRim(ctx, bim, -wPx / 2, -hPx * 0.16, wPx, hPx, {
            from: 'right', rgb: '245, 116, 168', alpha: 0.34, yFrac: 0.45, radius: 0.85,
          });
        }
      } else {
        ctx.fillStyle = '#B8C0CE';
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(-wPx / 2, hPx * 0.82);
        ctx.lineTo(wPx / 2, hPx * 0.82);
        ctx.closePath();
        ctx.fill();
      }

      if (ringing) {
        const wa = Math.sin((ringAge / 0.85) * Math.PI);
        ctx.filter = 'none';
        ctx.shadowBlur = 0;
        ctx.strokeStyle = `rgba(245, 168, 218, ${(wa * 0.85).toFixed(3)})`;
        ctx.lineWidth = 1.4;
        for (const side of [-1, 1]) {
          for (let k = 0; k < 2; k++) {
            const rad = wPx * (0.48 + k * 0.24 + ((ringAge * 1.4 + k * 0.3) % 0.45));
            ctx.beginPath();
            ctx.arc(side * wPx * 0.18, hPx * 0.44, rad, side > 0 ? -0.55 : Math.PI - 0.55, side > 0 ? 0.55 : Math.PI + 0.55);
            ctx.stroke();
          }
        }
      }
      ctx.restore();

      return {
        x: cx - Math.max(wPx * 0.65, 15),
        y: floorY - hPx - 6,
        w: Math.max(wPx * 1.3, 30),
        h: hPx + 8,
      };
    }

    function fireLoopFrame(kind, tSec, offset = 0) {
      const f = stage().fire;
      if (!f || !Array.isArray(f[kind]) || !f[kind].length) return null;
      const frames = f[kind];
      const idx = Math.floor((tSec * (f.fps || 18) + offset) % frames.length);
      return img(frames[idx]);
    }

    function fireOutFrame(tNow) {
      const f = stage().fire;
      if (!candleOutAt || !f || !Array.isArray(f.out) || !f.out.length) return null;
      const idx = Math.floor(((tNow - candleOutAt) / 1000) * (f.fps || 18));
      if (idx < 0 || idx >= f.out.length) {
        if (idx >= f.out.length) candleOutAt = 0;
        return null;
      }
      return img(f.out[idx]);
    }

    function extinguishCandle(seekMs = 0) {
      candleOutAt = performance.now() - seekMs;
    }

    // Physical tabletop coin toss: spins in the air with original T_COINFLIP_A frames,
    // then lands directly flat on the rolled YES (skull) or NO (demon) face — no text popup.
    function drawCoin(ctx, cx, floorY, baseSize, tNow, hover) {
      const spec = stage().coin;
      if (!spec) return null;
      let rel = lastCoinYes ? spec.faceYes : spec.faceNo;
      let lift = 0, scale = 1, squashY = 0.60, glow = 0, justLanded = false;
      if (coin) {
        const frames = spec.spin || [];
        const fps = spec.fps || 24;
        const cycleLen = Math.max(1, frames.length);
        const spinTotal = cycleLen * 2.5;
        const f = ((tNow - coin.t0) / 1000) * fps;
        if (f < spinTotal) {
          rel = frames[Math.floor(f) % cycleLen];
          lift = Math.sin((f / spinTotal) * Math.PI);
          scale = 1.0 + lift * 0.42;
          squashY = 0.94;
          glow = 0.25 + lift * 0.35;
        } else {
          rel = coin.yes ? spec.faceYes : spec.faceNo;
          lastCoinYes = coin.yes;
          if (!coin.notified) {
            coin.notified = true;
            justLanded = true;
          }
          if ((tNow - coin.t0) / 1000 > (spinTotal / fps) + 0.15) coin = null;
        }
      }

      const im = img(rel);
      const liftPx = lift * baseSize * 4.0;
      const drawW = baseSize * scale * (hover && !coin ? 1.12 : 1);
      const aspect = im ? im.naturalHeight / im.naturalWidth : 1;
      const drawH = drawW * aspect * squashY;
      const cy = floorY - drawH * 0.5 - liftPx - (hover && !coin ? 2 : 0);

      ctx.save();
      const dMod = decor();
      if (im && lift < 0.05 && dMod && dMod.drawSilhouetteFlatShadow) {
        dMod.drawSilhouetteFlatShadow(ctx, im, cx - drawW / 2, cy - drawH / 2, drawW, drawH, {
          dx: -1.2, dy: 1.6, blur: 1.4, alpha: 0.52, tightAlpha: 0.62,
        });
      } else {
        const shScale = Math.max(0.35, 1 - lift * 0.65);
        ctx.fillStyle = `rgba(4, 1, 6, ${(0.42 * shScale).toFixed(3)})`;
        ctx.filter = 'blur(2px)';
        ctx.beginPath();
        ctx.ellipse(cx, floorY, baseSize * 0.44 * shScale, baseSize * 0.14 * shScale, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.filter = 'none';
      }

      if (glow > 0.05) {
        const col = (coin ? coin.yes : lastCoinYes) ? '245, 224, 185' : '232, 72, 108';
        const rg = ctx.createRadialGradient(cx, cy, drawW * 0.1, cx, cy, drawW * 0.82);
        rg.addColorStop(0, `rgba(${col}, ${(glow * 0.45).toFixed(3)})`);
        rg.addColorStop(1, `rgba(${col}, 0)`);
        ctx.fillStyle = rg;
        ctx.beginPath();
        ctx.arc(cx, cy, drawW * 0.82, 0, Math.PI * 2);
        ctx.fill();
      }

      if (im) {
        ctx.shadowColor = 'rgba(6, 2, 8, 0.72)';
        ctx.shadowBlur = 4;
        if (hover && !coin) ctx.filter = 'brightness(1.16)';
        ctx.drawImage(im, cx - drawW / 2, cy - drawH / 2, drawW, drawH);
      }
      ctx.restore();
      return justLanded ? lastCoinYes : null;
    }

    function flipCoin(yes, seekMs = 0) {
      lastCoinYes = !!yes;
      coin = { t0: performance.now() - seekMs, yes: !!yes, notified: false };
    }

    function resetCoin() {
      coin = null;
    }

    function confuseFrameAt(prog, dir) {
      const spec = stage().confuse;
      if (!spec || !Array.isArray(spec.frames) || !spec.frames.length) return null;
      const n = spec.frames.length;
      const p = Math.max(0, Math.min(0.9999, dir === 'in' ? prog : (1 - prog)));
      return img(spec.frames[Math.floor(p * n)]);
    }

    // Subtle gothic corner grip that stays completely invisible until pointer approaches bottom-right of visible bar.
    function drawGrip(ctx, rightEdgeX, h, hover, pointerNearGrip) {
      const s = 14;
      rects.grip = { x: rightEdgeX - s - 8, y: h - s - 8, w: s + 8, h: s + 8 };
      if (!hover && !pointerNearGrip) return;
      ctx.save();
      ctx.strokeStyle = hover ? 'rgba(232, 178, 118, 0.92)' : 'rgba(201, 162, 91, 0.45)';
      ctx.lineWidth = 1.4;
      ctx.lineCap = 'round';
      for (const off of [4, 9]) {
        ctx.beginPath();
        ctx.moveTo(rightEdgeX - off, h - 3);
        ctx.lineTo(rightEdgeX - 3, h - off);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Low-profile velvet liquor bar along the counter back edge (keeps Femme's face completely unobstructed).
    function drawMenu(ctx, w, h, m, hover) {
      menuRects = [];
      const n = DRINKS.length;
      const cols = m.wide ? 12 : 6;
      const rowsN = Math.ceil(n / cols);
      const cell = Math.min((w - 24) / cols, h * (m.wide ? 0.145 : 0.11));
      const pw = cell * cols + 16;
      const ph = cell * rowsN + 12;
      const px = (w - pw) / 2;
      // Anchor right on top of the counter back edge so it rests like a bottle shelf
      const py = m.backY - ph + 6;

      ctx.save();
      const bg = ctx.createLinearGradient(px, py, px, py + ph);
      bg.addColorStop(0, 'rgba(18, 8, 16, 0.84)');
      bg.addColorStop(1, 'rgba(10, 4, 10, 0.94)');
      ctx.fillStyle = bg;
      ctx.beginPath();
      ctx.roundRect(px, py, pw, ph, 6);
      ctx.fill();

      // Delicate top & bottom hairline (no bulky box)
      ctx.strokeStyle = 'rgba(201, 162, 91, 0.38)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(px + 10, py + 0.5);
      ctx.lineTo(px + pw - 10, py + 0.5);
      ctx.stroke();

      DRINKS.forEach((id, i) => {
        const r = Math.floor(i / cols);
        const c = i % cols;
        const x = px + 8 + c * cell;
        const y = py + 6 + r * cell;
        const isHover = hover === `drink:${id}`;
        const im = item(id);
        if (im) {
          const t = trimmed(im);
          const scale = isHover ? 1.14 : 1.0;
          const bh = cell * 0.88 * scale;
          const bw = Math.min(cell * 0.92 * scale, (bh * t.width) / t.height);
          const lift = isHover ? 4 : 0;
          ctx.save();
          if (isHover) {
            ctx.shadowColor = 'rgba(232, 162, 204, 0.8)';
            ctx.shadowBlur = 10;
            ctx.filter = 'brightness(1.15)';
          }
          ctx.drawImage(t, x + (cell - bw) / 2, y + cell - bh - 2 - lift, bw, bh);
          ctx.restore();
        }
        menuRects.push({ x, y, w: cell, h: cell, id });
      });

      ctx.restore();
    }

    function drawWall(ctx, w, h, m, tSec, hover, opts = {}) {
      rects.album_frame = null;
      const dMod = decor();
      if (!m.enabled || opts.albumFrame === false || !dMod || !dMod.drawAlbumFrame) return;
      const isFullWide = m.wide && opts.barMode === 'full';
      const reveal = opts.reveal || null;
      const cx = w / 2;
      const afSpec = stage().props && stage().props.album_frame;
      const adSpec = stage().props && stage().props.album_default;
      const ma = opts.mediaArt || null;
      const artImg = (ma && ma.coverUrl ? extImg(ma.coverUrl) : null) || (adSpec && img(adSpec.file));
      const frameSize = isFullWide ? h * 0.285 : h * 0.28;
      const frameCx = isFullWide ? (cx - h * 0.595) : (cx - h * 0.22);
      const frameTopY = isFullWide ? Math.max(14, m.backY - h * 0.575) : Math.max(24, m.backY - h * 0.50);
      ctx.save();
      if (isFullWide && reveal && Number.isFinite(reveal.radius)) {
        if (reveal.radius <= 2) { ctx.restore(); return; }
        ctx.beginPath(); ctx.arc(reveal.cx, reveal.cy, Math.max(0, reveal.radius), 0, Math.PI * 2); ctx.clip();
      }
      const r = dMod.drawAlbumFrame(ctx, afSpec && img(afSpec.file), artImg, afSpec && afSpec.inner, frameCx, frameTopY, frameSize, tSec, { hover: hover === 'album_frame', playing: !!opts.bgmPlaying });
      ctx.restore();
      if (r) {
        const maxRight = isFullWide ? (r.x + r.w) : Math.min(r.x + r.w, cx - h * 0.13);
        rects.album_frame = { x: r.x, y: r.y, w: Math.max(24, maxRight - r.x), h: r.h };
      }
    }

    function draw(ctx, w, h, m, visual, tSec, hover, opts = {}) {
      const savedFrameRect = rects.album_frame || null;
      rects = savedFrameRect ? { album_frame: savedFrameRect } : {};
      const tNow = performance.now();
      const muted = !!opts.muted;
      const bgmPlaying = !!opts.bgmPlaying;
      const alwaysOnTop = opts.alwaysOnTop !== false;
      const pointerNearGrip = !!opts.pointerNearGrip;
      const fullMode = opts.barMode === 'full';
      const reveal = opts.reveal || null;
      const inReveal = Boolean(reveal && Number.isFinite(reveal.radius));

      if (m.enabled) {
        const cx = w / 2;
        const floorY = m.surfaceY + h * 0.035;
        const isFullWide = m.wide && fullMode;
        const dMod = decor();
        const candleProp = stage().props && stage().props.candle;
        const candleImg = candleProp && img(candleProp.file);
        const candleHover = hover === 'candle' || hover === 'candle_r';
        const fireSpec = stage().fire || null;
        const yami = Boolean(visual && visual.yamiMode);
        const leftTint = yami ? 'red' : 'blue';
        const outImg = alwaysOnTop ? null : fireOutFrame(tNow);

        // ---- 16:9 side wings (clipped radially from Femme's center during bell hypnosis transition!) ----
        if (isFullWide && (!inReveal || reveal.radius > 2)) {
          ctx.save();
          if (inReveal) {
            ctx.beginPath();
            ctx.arc(reveal.cx, reveal.cy, Math.max(0, reveal.radius), 0, Math.PI * 2);
            ctx.clip();
          }

          const gram = stage().props && stage().props.gramophone;
          const gim = gram && img(gram.file);
          if (gim) {
            const gH = h * 0.275;
            rects.gramophone = stand(ctx, gim, cx - h * 0.48, m.backY + h * 0.04, gH, {
              alignRight: true,
              hover: hover === 'gramophone',
              filter: bgmPlaying ? 'brightness(1.04) saturate(1.06)' : (muted ? 'saturate(0.32) brightness(0.70)' : 'brightness(0.92)'),
              shadow: { shearX: -0.42, squashY: 0.17, castAlpha: 0.44, castBlur: 3.6, contactAlpha: 0.68 },
              rimGlow: alwaysOnTop ? { from: 'right', rgb: yami ? '238, 86, 142' : '122, 186, 255', alpha: 0.26, yFrac: 0.65, radius: 0.75 } : null,
            });
            if (dMod && dMod.drawGramophoneState) dMod.drawGramophoneState(ctx, rects.gramophone, muted, tSec, bgmPlaying);
          }

          // Left-front: Dark embossed gothic ledger book (opens 重要计划 panel; angled inward toward center, zero badges)
          const planBookProp = stage().props && stage().props.plan_book;
          const pbIm = planBookProp && img(planBookProp.file);
          if (pbIm) {
            const pbX = cx - h * 0.615;
            const pbY = m.surfaceY + m.counterH * 0.25;
            const pbH = h * 0.142;
            const pbW = (pbH * pbIm.naturalWidth) / pbIm.naturalHeight;
            const pbHover = hover === 'plan_book';
            const pbLift = pbHover ? 2.5 : 0;
            const pbLeft = pbX - pbW / 2;
            const pbTop = pbY - pbH * 0.72 - pbLift;
            if (dMod && dMod.drawSilhouetteFlatShadow) {
              dMod.drawSilhouetteFlatShadow(ctx, pbIm, pbLeft, pbTop + pbLift, pbW, pbH, {
                dx: -4.2, dy: 4.0, blur: 3.8, alpha: 0.58, tightAlpha: 0.74,
              });
            }
            ctx.save();
            if (pbHover) {
              ctx.shadowColor = 'rgba(226, 182, 110, 0.75)';
              ctx.shadowBlur = 11;
              ctx.filter = 'brightness(1.16)';
            } else if (yami) {
              ctx.filter = 'brightness(0.88)';
            }
            ctx.drawImage(pbIm, pbLeft, pbTop, pbW, pbH);
            ctx.restore();
            if (alwaysOnTop && dMod && dMod.drawPropRim) {
              dMod.drawPropRim(ctx, pbIm, pbLeft, pbTop, pbW, pbH, {
                from: 'right', rgb: yami ? '238, 86, 142' : '108, 190, 255', alpha: 0.26, yFrac: 0.24, radius: 0.65,
              });
            }
            rects.plan_book = { x: pbLeft - 4, y: pbTop - 4, w: pbW + 8, h: pbH + 8 };
          }

          const rose = stage().props && stage().props.rose_dome;
          const rim = rose && img(rose.file);
          if (rim) {
            const rH = h * 0.255;
            rects.rose_dome = stand(ctx, rim, cx + h * 0.68, m.backY + h * 0.045, rH, {
              alignRight: true,
              hover: hover === 'rose_dome',
              filter: yami ? 'brightness(0.76) saturate(1.06)' : 'brightness(0.88)',
              shadow: { shearX: 0.48, squashY: 0.21, castAlpha: 0.34, castBlur: 4.5, contactAlpha: 0.64, translucent: true },
              rimGlow: alwaysOnTop ? { from: 'left', rgb: '246, 98, 154', alpha: hover === 'rose_dome' ? 0.62 : 0.38, yFrac: 0.58, radius: 0.72 } : null,
            });
          }

          if (dMod) {
            rects.candle_r = dMod.drawCandle(ctx, candleImg, cx + h * 0.475, m.backY + m.counterH * 0.30, h * 0.088, tSec, 2.7, {
              lit: alwaysOnTop,
              hover: candleHover,
              fireImg: fireLoopFrame('red', tSec, 4),
              fireSpec,
              fireTint: 'red',
              outImg,
            });
            const cbRel = stage().ui && stage().ui.cardBack;
            const cbImg = cbRel && img(cbRel);
            // Right-front (swapped with plan book): tarot deck facing inward + 15 deg clockwise
            const deckX = cx + h * 0.595;
            const deckY = m.surfaceY + m.counterH * 0.18;
            const resDeck = dMod.drawCardDeck(ctx, cbImg, drawnCard, item, deckX, deckY, h * 0.082, hover === 'deck', tNow, {
              focusRemainSec: opts.focusRemainSec || 0,
              fanOpen: spellFanOpen,
            });
            rects.deck = resDeck.rect;
            drawnCard = resDeck.drawnCard;
          }
          ctx.restore();
        }

        // ---- Center core props (fixed center-relative offsets -> zero jump between 16:9 & 1:1!) ----
        if (dMod) {
          if (dMod.drawVoiceSpirit) {
            rects.voice = dMod.drawVoiceSpirit(ctx, item, cx - h * 0.365, m.backY - h * 0.24, h * 0.138, tSec, hover === 'voice', opts.voicePhase || 'idle', opts.voiceMode || 'single');
          }
          rects.candle = dMod.drawCandle(ctx, candleImg, cx - h * 0.325, m.backY + m.counterH * 0.32, h * 0.095, tSec, 0.4, {
            lit: alwaysOnTop,
            hover: candleHover,
            fireImg: fireLoopFrame(leftTint, tSec, 0),
            fireSpec,
            fireTint: leftTint,
            outImg,
          });
        }

        const bim = item(bottleId);
        if (bim) {
          const bH = h * 0.165;
          const bLeft = cx - h * 0.455;
          rects.bottle = stand(ctx, bim, bLeft, floorY, bH, {
            hover: hover === 'bottle',
            filter: 'brightness(0.88)',
            shadow: { shearX: -0.78, squashY: 0.22, castAlpha: 0.48, castBlur: 2.6, contactAlpha: 0.70 },
            rimGlow: alwaysOnTop ? { from: 'right', rgb: yami ? '245, 116, 168' : '126, 204, 255', alpha: 0.42, yFrac: 0.35, radius: 0.80 } : null,
          });
        }

        const keyMeta = KEYS.find((k) => k.id === activeKey) || KEYS[0];
        const kim = item(keyMeta.id);
        const keyCenterX = cx + h * 0.408;
        const keyCenterY = m.backY + m.counterH * 0.28;
        if (kim && !keyShelfOpen) {
          rects.key = drawRestingKey(ctx, kim, keyCenterX, keyCenterY, h * 0.118, -0.58, hover === 'key', keyMeta.glow);
        }

        // Silver gothic handbell (16:9 <-> 1:1 hypnosis reveal switch): fixed right mid-back of mat
        rects.bell = drawBell(ctx, cx + h * 0.318, m.backY + m.counterH * 0.46, h * 0.106, tNow, hover === 'bell', isFullWide, alwaysOnTop);

        // Flat tabletop coin (50/50 physical toss): fixed right-front, zero overlap with mat, bell, or 1:1 rabbit
        const coinSize = h * 0.056;
        const coinX = cx + h * 0.325;
        const coinFloorY = h - m.counterH * 0.14;
        const coinResult = drawCoin(ctx, coinX, coinFloorY, coinSize, tNow, hover === 'coin');
        rects.coin = {
          x: coinX - coinSize * 0.78,
          y: coinFloorY - coinSize * 0.95,
          w: coinSize * 1.56,
          h: coinSize * 1.15,
        };

        if (keyShelfOpen) {
          drawKeyShelf(ctx, w, h, m, keyCenterX, keyCenterY, tNow, hover);
        }
        if (menuOpen) {
          drawMenu(ctx, w, h, m, hover);
        }
        if (spellFanOpen && isFullWide && dMod && dMod.drawSpellFan) {
          spellFanRects = dMod.drawSpellFan(ctx, item, cx + h * 0.595, m.surfaceY + m.counterH * 0.18, h * 0.082, spellFanOpenedAt, hover, tNow);
        } else {
          spellFanRects = [];
        }
        const gripRightX = isFullWide ? w : Math.min(w, Math.round(cx + h * 0.5));
        drawGrip(ctx, gripRightX, h, hover === 'grip', pointerNearGrip);
        return { coinLanded: coinResult };
      }

      drawGrip(ctx, w, h, hover === 'grip', pointerNearGrip);
      return { coinLanded: null };
    }

    function hit(x, y) {
      if (menuOpen) {
        const i = menuRects.findIndex((r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h);
        return i >= 0 ? `drink:${menuRects[i].id}` : 'menu-outside';
      }
      if (keyShelfOpen) {
        const i = keyShelfRects.findIndex((r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h);
        return i >= 0 ? `keypick:${keyShelfRects[i].id}` : 'key-outside';
      }
      if (spellFanOpen) {
        const i = spellFanRects.findIndex((r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h);
        return i >= 0 ? `spell:${spellFanRects[i].id}` : 'spell-outside';
      }
      const order = ['grip', 'voice', 'coin', 'bell', 'bottle', 'candle', 'candle_r', 'key', 'plan_book', 'deck', 'rose_dome', 'gramophone', 'album_frame'];
      for (const k of order) {
        const r = rects[k];
        if (r && x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) return k;
      }
      return '';
    }

    function drawRandomTarot() {
      const list = decor() ? decor().TAROT_CARDS : [['card_check', '查验 · 偷看命运的一角']];
      const pick = list[Math.floor(Math.random() * list.length)];
      drawnCard = { id: pick[0], t0: performance.now() };
      return { id: pick[0], line: pick[1] };
    }

    function ringBell(seekMs = 0) {
      bellRingAt = performance.now() - seekMs;
    }

    function resetBell() {
      bellRingAt = 0;
    }

    function castSpell(spellId) {
      const list = decor() ? decor().SPELL_CARDS : [];
      const found = list.find((s) => s.id === spellId) || list[0];
      spellFanOpen = false;
      if (!found) return null;
      drawnCard = { id: found.item, t0: performance.now() };
      return found;
    }

    function openSpellFan() { menuOpen = false; keyShelfOpen = false; spellFanOpen = true; spellFanOpenedAt = performance.now(); }
    function closeSpellFan() { spellFanOpen = false; }

    function openKeyShelf() { menuOpen = false; spellFanOpen = false; keyShelfOpen = true; keyShelfOpenedAt = performance.now(); }
    function closeKeyShelf() { keyShelfOpen = false; }
    function openMenu() { keyShelfOpen = false; spellFanOpen = false; menuOpen = true; }
    function closeMenu() { menuOpen = false; }

    return {
      configure, setBottle, setActiveKey, getActiveKey: () => activeKey, drinkName, keyName,
      draw, drawWall, hit, ringBell, resetBell, flipCoin, resetCoin, extinguishCandle, confuseFrameAt,
      drawRandomTarot, castSpell, openSpellFan, closeSpellFan, isSpellFanOpen: () => spellFanOpen,
      openMenu, closeMenu, isMenuOpen: () => menuOpen,
      openKeyShelf, closeKeyShelf, isKeyShelfOpen: () => keyShelfOpen,
    };
  }

  root.PetBarProps = { createBarProps };
})(window);

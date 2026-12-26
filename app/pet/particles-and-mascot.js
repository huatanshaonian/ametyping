(function (root) {
  'use strict';

  const SPIRIT_TIER_KEYS = [
    'spirit_base',
    'spirit_specialtrick050',
    'spirit_specialtrick060',
    'spirit_specialtrick070',
    'spirit_specialtrick080',
    'spirit_specialtrick090',
    'spirit_specialtrick100',
    'spirit_specialtrick110',
  ];

  // State-mapped original tarot/trick cards shown with a quick flip from card_back
  const STATE_CARDS = {
    waiting: 'card_madnessbell',
    done: 'card_demonblessing',
    denied: 'card_baddrunk',
    annoyed: 'card_baddrunk',
  };

  function createParticlesAndMascot() {
    let packId = '';
    let manifest = null;
    const imgCache = new Map();
    const confetti = [];
    const souls = []; // collectible spirits spawned on puke
    let mascotRect = null;
    let mascotHover = false;
    let lastCardKind = '';
    let cardShownAt = 0;

    function loadImage(relPath) {
      if (!packId || !relPath) return null;
      const key = `${packId}/${relPath}`;
      if (imgCache.has(key)) return imgCache.get(key);
      const im = new Image();
      im.src = `pet-pack://${packId}/${relPath}`;
      imgCache.set(key, im);
      return im;
    }

    function itemImage(itemId) {
      if (!manifest || !manifest.items || !manifest.items[itemId]) return null;
      const im = loadImage(manifest.items[itemId].file);
      return im && im.complete && im.naturalWidth > 0 ? im : null;
    }

    function uiImage(key) {
      const rel = manifest && manifest.stage && manifest.stage.ui && manifest.stage.ui[key];
      if (!rel) return null;
      const im = loadImage(rel);
      return im && im.complete && im.naturalWidth > 0 ? im : null;
    }

    function mascotImage() {
      if (!manifest) return null;
      const rel = manifest.mascot || (manifest.items && manifest.items.usagi && manifest.items.usagi.file);
      if (!rel) return null;
      const im = loadImage(rel);
      return im && im.complete && im.naturalWidth > 0 ? im : null;
    }

    function configure(pid, m) {
      packId = pid || '';
      manifest = m || null;
      if (packId && manifest) {
        if (manifest.mascot) loadImage(manifest.mascot);
        for (const k of [...SPIRIT_TIER_KEYS, 'card_madnessbell', 'card_demonblessing', 'card_baddrunk', 'key_gold', 'spirit_goldkey']) {
          if (manifest.items && manifest.items[k]) loadImage(manifest.items[k].file);
        }
        if (manifest.stage && manifest.stage.ui) {
          for (const k of ['serifWait', 'cardBack']) {
            if (manifest.stage.ui[k]) loadImage(manifest.stage.ui[k]);
          }
        }
      }
    }

    function spawnCelebrate(w, h) {
      const colors = ['#CE7EAA', '#C9A25B', '#DEDFF3', '#9C466F', '#F5EAF0'];
      for (let i = 0; i < 24; i++) {
        const ang = -Math.PI * (0.15 + Math.random() * 0.7);
        const spd = 70 + Math.random() * 140;
        confetti.push({
          x: w * (0.35 + Math.random() * 0.3),
          y: h * (0.35 + Math.random() * 0.2),
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd - 40,
          r: 2.5 + Math.random() * 3,
          color: colors[i % colors.length],
          life: 1.2 + Math.random() * 0.8,
          age: 0,
        });
      }
    }

    function spawnSouls(count, w, h) {
      for (let i = 0; i < count; i++) {
        const key = SPIRIT_TIER_KEYS[Math.floor(Math.random() * SPIRIT_TIER_KEYS.length)];
        souls.push({
          x: w * (0.28 + Math.random() * 0.44),
          y: h * (0.58 + Math.random() * 0.14),
          vx: (Math.random() - 0.5) * 32,
          vy: -(18 + Math.random() * 20),
          phase: Math.random() * Math.PI * 2,
          key,
          r: 20,
          age: 0,
          life: 9.0,
        });
      }
    }

    function update(dt) {
      for (let i = confetti.length - 1; i >= 0; i--) {
        const p = confetti[i];
        p.age += dt;
        if (p.age >= p.life) { confetti.splice(i, 1); continue; }
        p.vy += 210 * dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
      }
      for (let i = souls.length - 1; i >= 0; i--) {
        const s = souls[i];
        s.age += dt;
        if (s.age >= s.life) { souls.splice(i, 1); continue; }
        s.x += (s.vx + Math.sin(s.age * 3.2 + s.phase) * 14) * dt;
        s.y += s.vy * dt;
      }
    }

    function drawVectorSpirit(ctx, x, y, size, color) {
      ctx.save();
      const grad = ctx.createRadialGradient(x, y, size * 0.1, x, y, size * 0.6);
      grad.addColorStop(0, '#F5EAF0');
      grad.addColorStop(0.45, color);
      grad.addColorStop(1, 'rgba(17,12,18,0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(x, y, size * 0.6, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    function drawThinkingSpirits(ctx, w, h, spiritTier, tSec, layer) {
      if (!spiritTier) return;
      const count = spiritTier >= 4 ? 3 : spiritTier >= 2 ? 2 : 1;
      const cx = w * 0.5;
      const cy = h * 0.45;
      const rx = Math.min(w * 0.24, h * 0.30);
      const ry = h * 0.12;
      for (let i = 0; i < count; i++) {
        const ang = tSec * 1.45 + (i * Math.PI * 2) / count;
        const depth = Math.sin(ang);
        if (layer === 'back' && depth >= 0) continue;
        if (layer === 'front' && depth < 0) continue;

        const x = cx + Math.cos(ang) * rx;
        const y = cy + depth * ry - Math.sin(tSec * 2.5 + i) * 5;
        const depthNorm = (depth + 1) * 0.5;
        const size = 22 + depthNorm * 16;
        const key = SPIRIT_TIER_KEYS[Math.min(SPIRIT_TIER_KEYS.length - 1, Math.max(0, spiritTier - 1 + i))];
        const im = itemImage(key) || itemImage('spirit_base');
        ctx.save();
        ctx.globalAlpha = 0.52 + depthNorm * 0.48;
        if (im) ctx.drawImage(im, x - size / 2, y - size / 2, size, size);
        else drawVectorSpirit(ctx, x, y, size, '#9394C1');
        ctx.restore();
      }
    }

    // Floating gothic card with 3D flip-in from original Skillcard_Cardback.
    function drawStateCard(ctx, w, h, visual, tSec) {
      const cardKey = visual.badgeKind === 'waiting'
        ? 'waiting'
        : (STATE_CARDS[visual.moodTag] ? visual.moodTag : '');
      if (!cardKey) {
        lastCardKind = '';
        return;
      }
      const now = performance.now();
      if (cardKey !== lastCardKind) {
        lastCardKind = cardKey;
        cardShownAt = now;
      }
      const elapsed = (now - cardShownAt) / 1000;
      const flipT = Math.min(1, elapsed / 0.32);
      const scaleX = Math.cos((1 - flipT) * Math.PI);
      const showBack = flipT < 0.5;

      const x = w * (w / h >= 1.35 ? 0.25 : 0.16);
      const y = h * 0.29 + Math.sin(tSec * 4.2) * 3.5;
      const rot = cardKey === 'waiting' ? Math.sin(tSec * 7.5) * 0.09 : Math.sin(tSec * 2.5) * 0.04;
      const frontIm = itemImage(STATE_CARDS[cardKey]) || itemImage('card_madnessbell');
      const backIm = uiImage('cardBack');
      const im = showBack && backIm ? backIm : frontIm;

      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(rot);
      ctx.scale(Math.max(0.08, Math.abs(scaleX)), 1);
      ctx.shadowColor = cardKey === 'denied' || cardKey === 'annoyed' ? '#B8345E' : '#CE7EAA';
      ctx.shadowBlur = 11;
      if (im) {
        const bw = Math.round(h * 0.092);
        const bh = Math.round(bw * (im.naturalHeight / im.naturalWidth));
        ctx.drawImage(im, -bw / 2, -bh / 2, bw, bh);
      } else {
        ctx.fillStyle = '#1C0C14';
        ctx.strokeStyle = '#C9A25B';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(0, 0, 14, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#CE7EAA';
        ctx.font = 'bold 15px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('!', 0, 1);
      }
      ctx.restore();
    }

    function drawVectorRabbit(ctx, cx, cy, size, sleeping) {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.fillStyle = '#3B2838';
      ctx.strokeStyle = '#CE7EAA';
      ctx.lineWidth = 2;
      for (const s of [-1, 1]) {
        ctx.beginPath();
        ctx.ellipse(s * size * 0.22, -size * 0.34, size * 0.11, size * 0.24, s * 0.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(0, 0, size * 0.34, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#CE7EAA';
      if (sleeping) {
        ctx.fillRect(-size * 0.17, -2, size * 0.1, 2);
        ctx.fillRect(size * 0.07, -2, size * 0.1, 2);
      } else {
        ctx.beginPath();
        ctx.arc(-size * 0.12, -2, 3, 0, Math.PI * 2);
        ctx.arc(size * 0.12, -2, 3, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    function drawMascot(ctx, w, h, panel, tSec, surfaceY, barMode) {
      if (!panel || !panel.collapsed) {
        mascotRect = null;
        return;
      }
      const wideFull = w / h >= 1.35 && barMode === 'full';
      const alert = panel.waiting || panel.unread > 0;
      const restoreCount = Math.max(0, Number(panel.restorable) || Number(panel.restorableTotal) || 0);
      const hasRestore = restoreCount > 0;
      const idleSleep = !panel.n && !alert && !hasRestore;
      // Anchor to the visible right edge of the active bar (full 16:9 vs centered 1:1 counter)
      const rightEdge = wideFull ? w : Math.min(w, Math.round(w / 2 + h * 0.5));
      const baseSize = Math.round(h * (wideFull ? 0.195 : 0.145));
      const hoverScale = mascotHover ? 1.09 : 1.0;
      const breath = 1 + Math.sin(tSec * (idleSleep ? 1.6 : 3.0)) * 0.032;
      const bounceY = alert ? Math.abs(Math.sin(tSec * 6.2)) * 8
        : hasRestore ? Math.abs(Math.sin(tSec * 3.6)) * 4.5
        : (idleSleep ? 0 : Math.sin(tSec * 2.4) * 2);
      const tilt = alert ? Math.sin(tSec * 6.2) * 0.07
        : hasRestore ? Math.sin(tSec * 3.6) * 0.04
        : (idleSleep ? Math.sin(tSec * 1.4) * 0.04 : 0);

      const drawW = baseSize * hoverScale * breath;
      const drawH = baseSize * hoverScale * (2 - breath);
      const floorY = Number.isFinite(surfaceY) ? Math.min(h - 6, surfaceY + 18) : (h - 6);
      const cx = rightEdge - baseSize * 0.50 - (wideFull ? 8 : 3);
      const cy = floorY - drawH * 0.5 - bounceY;
      mascotRect = { x: cx - drawW * 0.55, y: cy - drawH * 0.85, w: drawW * 1.15, h: drawH * 1.4 };

      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(tilt);

      if (alert || hasRestore) {
        const g = ctx.createRadialGradient(0, 0, drawW * 0.15, 0, 0, drawW * 0.72);
        g.addColorStop(0, alert ? 'rgba(206,126,170,0.45)' : 'rgba(201,162,91,0.34)');
        g.addColorStop(0.65, alert ? 'rgba(147,148,193,0.22)' : 'rgba(156,70,111,0.16)');
        g.addColorStop(1, 'rgba(17,12,18,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(0, 0, drawW * 0.72, 0, Math.PI * 2);
        ctx.fill();
      }

      const im = mascotImage();
      if (im) ctx.drawImage(im, -drawW / 2, -drawH / 2, drawW, drawH);
      else drawVectorRabbit(ctx, 0, 0, drawW, idleSleep);
      ctx.restore();

      if (idleSleep) {
        ctx.save();
        ctx.fillStyle = '#9394C1';
        ctx.font = 'bold 11px "Microsoft YaHei UI", sans-serif';
        ctx.globalAlpha = 0.65 + Math.sin(tSec * 2.2) * 0.3;
        ctx.fillText('zZ', cx + drawW * 0.22, cy - drawH * 0.36 - (tSec % 2) * 4);
        ctx.restore();
      }

      if (hasRestore && !alert) {
        const label = `↺ 恢复 ${restoreCount}`;
        ctx.save();
        ctx.font = '500 11px "Noto Serif SC", "STZhongsong", "Songti SC", serif';
        const tw = ctx.measureText(label).width;
        const pw = Math.ceil(tw + 20);
        const ph = 20;
        const px = Math.round(Math.max(6, Math.min(rightEdge - pw - 6, cx - pw / 2)));
        const floatY = Math.sin(tSec * 2.8) * 1.4;
        const py = Math.round(Math.max(4, cy - drawH * 0.54 - ph - 3 + floatY));

        // Same tapered dark-velvet ribbon + faded antique-gold top/bottom serif lines as Femme's dialogue bubble
        const bg = ctx.createLinearGradient(px, py, px + pw, py);
        bg.addColorStop(0, 'rgba(18, 7, 14, 0.76)');
        bg.addColorStop(0.16, 'rgba(20, 8, 16, 0.93)');
        bg.addColorStop(0.84, 'rgba(20, 8, 16, 0.93)');
        bg.addColorStop(1, 'rgba(18, 7, 14, 0.76)');
        ctx.fillStyle = bg;
        ctx.beginPath();
        ctx.roundRect(px, py, pw, ph, 5);
        ctx.fill();

        for (const ly of [py + 0.75, py + ph - 0.75]) {
          const lg = ctx.createLinearGradient(px, ly, px + pw, ly);
          lg.addColorStop(0, 'rgba(201, 162, 91, 0.10)');
          lg.addColorStop(0.25, 'rgba(201, 162, 91, 0.72)');
          lg.addColorStop(0.75, 'rgba(201, 162, 91, 0.72)');
          lg.addColorStop(1, 'rgba(201, 162, 91, 0.10)');
          ctx.strokeStyle = lg;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(px + 3, ly);
          ctx.lineTo(px + pw - 3, ly);
          ctx.stroke();
        }

        ctx.fillStyle = '#F6ECF1';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, px + pw / 2, py + ph / 2 + 0.5);
        ctx.restore();
      }

      if (alert) {
        const badgeText = panel.waiting ? '!' : String(Math.min(99, panel.unread));
        const bx = cx + drawW * 0.34;
        const by = cy - drawH * 0.34;
        ctx.save();
        ctx.fillStyle = panel.waiting ? '#9C466F' : '#8F2F58';
        ctx.strokeStyle = '#C9A25B';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(bx, by, 9.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#F5EAF0';
        ctx.font = 'bold 10.5px "Microsoft YaHei UI", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(badgeText, bx, by + 0.5);
        ctx.restore();
      }
    }

    // Gothic serif dialogue ribbon inspired by the game's FamLINE bar, with original wait icon.
    // Wraps cleanly to 2 lines and sits high in the top safe margin so it never clips Femme's horns.
    function drawBubble(ctx, w, h, text, tSec) {
      if (!text) return;
      ctx.save();
      const fontSize = 12;
      ctx.font = `500 ${fontSize}px "Noto Serif SC", "STZhongsong", "Songti SC", serif`;
      const maxTextW = Math.max(120, Math.min(w - 44, w * 0.78));

      // Word/char wrap into at most 2 lines
      const lines = [];
      let cur = '';
      for (const ch of String(text)) {
        if (ch === '\n') {
          if (cur) lines.push(cur);
          cur = '';
          if (lines.length === 2) break;
          continue;
        }
        const cand = cur + ch;
        if (ctx.measureText(cand).width > maxTextW && cur) {
          lines.push(cur);
          cur = ch;
          if (lines.length === 2) {
            lines[1] = lines[1].slice(0, -1) + '…';
            cur = '';
            break;
          }
        } else {
          cur = cand;
        }
      }
      if (cur && lines.length < 2) lines.push(cur);
      if (!lines.length) { ctx.restore(); return; }

      const lineH = 15;
      const contentW = Math.max(...lines.map((l) => ctx.measureText(l).width));
      const padX = 18;
      const bw = Math.min(w - 16, contentW + padX * 2 + 10);
      const bh = lines.length * lineH + 10;
      const bx = Math.round((w - bw) / 2);
      const by = 6;

      // Soft tapered dark-velvet ribbon background
      const bg = ctx.createLinearGradient(bx, by, bx + bw, by);
      bg.addColorStop(0, 'rgba(18, 7, 14, 0.76)');
      bg.addColorStop(0.14, 'rgba(20, 8, 16, 0.93)');
      bg.addColorStop(0.86, 'rgba(20, 8, 16, 0.93)');
      bg.addColorStop(1, 'rgba(18, 7, 14, 0.76)');
      ctx.fillStyle = bg;
      ctx.beginPath();
      ctx.roundRect(bx, by, bw, bh, 5);
      ctx.fill();

      // Top & bottom faded antique-gold serif lines
      for (const ly of [by + 0.75, by + bh - 0.75]) {
        const lg = ctx.createLinearGradient(bx, ly, bx + bw, ly);
        lg.addColorStop(0, 'rgba(201, 162, 91, 0.10)');
        lg.addColorStop(0.25, 'rgba(201, 162, 91, 0.72)');
        lg.addColorStop(0.75, 'rgba(201, 162, 91, 0.72)');
        lg.addColorStop(1, 'rgba(201, 162, 91, 0.10)');
        ctx.strokeStyle = lg;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(bx + 4, ly);
        ctx.lineTo(bx + bw - 4, ly);
        ctx.stroke();
      }

      ctx.fillStyle = '#F6ECF1';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const startY = by + 5 + lineH / 2;
      lines.forEach((l, i) => {
        ctx.fillText(l, bx + bw / 2 - 2, startY + i * lineH);
      });

      // Original bobbing fam_serif_Wait_icon at bottom-right of the ribbon
      const waitIm = uiImage('serifWait');
      if (waitIm) {
        const ww = 10;
        const wh = Math.round((ww * waitIm.naturalHeight) / waitIm.naturalWidth);
        const bob = Math.sin(tSec * 5.2) * 1.2;
        ctx.globalAlpha = 0.85;
        ctx.drawImage(waitIm, bx + bw - ww - 6, by + bh - wh - 3 + bob, ww, wh);
      }
      ctx.restore();
    }

    function drawBack(ctx, w, h, visual, tSec) {
      drawThinkingSpirits(ctx, w, h, visual.spiritTier, tSec, 'back');
    }

    function drawFront(ctx, w, h, visual, tSec, surfaceY, barMode = 'full') {
      drawThinkingSpirits(ctx, w, h, visual.spiritTier, tSec, 'front');
      drawStateCard(ctx, w, h, visual, tSec);

      for (const s of souls) {
        const alpha = Math.min(1, (s.life - s.age) / 1.5);
        const im = itemImage(s.key) || itemImage('spirit_base');
        ctx.save();
        ctx.globalAlpha = alpha;
        if (im) ctx.drawImage(im, s.x - s.r, s.y - s.r, s.r * 2, s.r * 2);
        else drawVectorSpirit(ctx, s.x, s.y, s.r * 2, '#CE7EAA');
        ctx.restore();
      }

      for (const p of confetti) {
        ctx.save();
        ctx.globalAlpha = Math.max(0, 1 - p.age / p.life);
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      if (visual && visual.isSleeping) {
        ctx.save();
        const baseY = visual.animId === 'doze_table' ? h * 0.54 : h * 0.28;
        const baseX = w * 0.5 + h * 0.22;
        const glyphs = [
          { ch: 'z', sz: 12, off: 0, phase: 0.0 },
          { ch: 'Z', sz: 15, off: 10, phase: 0.36 },
          { ch: 'z', sz: 18, off: -4, phase: 0.72 },
        ];
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        for (const g of glyphs) {
          const p = (tSec * 0.38 + g.phase) % 1;
          const alpha = Math.sin(p * Math.PI) * 0.85;
          if (alpha <= 0.04) continue;
          const x = baseX + g.off + p * 22 + Math.sin(p * 6) * 4;
          const y = baseY - p * 36;
          ctx.font = `italic 600 ${g.sz}px Georgia, "Times New Roman", serif`;
          ctx.globalAlpha = alpha * 0.75;
          ctx.fillStyle = '#180816';
          ctx.fillText(g.ch, x + 1, y + 1);
          ctx.globalAlpha = alpha;
          ctx.fillStyle = '#F6D6E8';
          ctx.fillText(g.ch, x, y);
        }
        ctx.restore();
      }

      drawMascot(ctx, w, h, visual.panel, tSec, surfaceY, barMode);
      drawBubble(ctx, w, h, visual.bubbleText, tSec);
    }

    function draw(ctx, w, h, visual, tSec) {
      drawBack(ctx, w, h, visual, tSec);
      drawFront(ctx, w, h, visual, tSec);
    }

    function hitMascot(x, y) {
      if (!mascotRect) return false;
      return x >= mascotRect.x && x <= mascotRect.x + mascotRect.w && y >= mascotRect.y && y <= mascotRect.y + mascotRect.h;
    }

    function setMascotHover(v) {
      mascotHover = !!v;
    }

    function hitSoul(x, y) {
      for (let i = souls.length - 1; i >= 0; i--) {
        const s = souls[i];
        const dx = x - s.x, dy = y - s.y;
        if (dx * dx + dy * dy <= (s.r + 8) * (s.r + 8)) {
          souls.splice(i, 1);
          spawnCelebrate(s.x * 2, s.y * 2);
          return true;
        }
      }
      return false;
    }

    function getMascotRect() {
      return mascotRect;
    }

    return {
      configure,
      spawnCelebrate,
      spawnSouls,
      update,
      draw,
      drawBack,
      drawFront,
      hitMascot,
      setMascotHover,
      hitSoul,
      getMascotRect,
    };
  }

  root.PetParticlesAndMascot = { createParticlesAndMascot };
})(window);

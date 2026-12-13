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

  function createParticlesAndMascot() {
    let packId = '';
    let manifest = null;
    const imgCache = new Map();
    const confetti = [];
    const souls = []; // collectible spirits spawned on puke
    let mascotRect = null;
    let mascotHover = false;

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
      // Preload frequently used overlay sprites
      if (packId && manifest) {
        if (manifest.mascot) loadImage(manifest.mascot);
        for (const k of [...SPIRIT_TIER_KEYS, 'card_madnessbell', 'key_gold', 'spirit_goldkey']) {
          if (manifest.items && manifest.items[k]) loadImage(manifest.items[k].file);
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

    function drawThinkingSpirits(ctx, w, h, spiritTier, tSec) {
      if (!spiritTier) return;
      const count = spiritTier >= 4 ? 3 : spiritTier >= 2 ? 2 : 1;
      const cx = w * 0.5;
      const cy = h * 0.46;
      const rx = w * 0.36;
      const ry = h * 0.14;
      for (let i = 0; i < count; i++) {
        const ang = tSec * 1.35 + (i * Math.PI * 2) / count;
        const x = cx + Math.cos(ang) * rx;
        const y = cy + Math.sin(ang) * ry - Math.sin(tSec * 2.4 + i) * 6;
        const size = 34 + (Math.sin(ang) + 1) * 6;
        const key = SPIRIT_TIER_KEYS[Math.min(SPIRIT_TIER_KEYS.length - 1, Math.max(0, spiritTier - 1 + i))];
        const im = itemImage(key) || itemImage('spirit_base');
        ctx.save();
        ctx.globalAlpha = 0.72 + Math.sin(ang) * 0.25;
        if (im) ctx.drawImage(im, x - size / 2, y - size / 2, size, size);
        else drawVectorSpirit(ctx, x, y, size, '#9394C1');
        ctx.restore();
      }
    }

    function drawWaitingBadge(ctx, w, h, badgeKind, tSec) {
      if (badgeKind !== 'waiting') return;
      const x = w * 0.80;
      const y = h * 0.23 + Math.sin(tSec * 5.2) * 4;
      const rot = Math.sin(tSec * 9.0) * 0.14;
      const im = itemImage('card_madnessbell') || itemImage('key_gold');
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(rot);
      ctx.shadowColor = '#CE7EAA';
      ctx.shadowBlur = 12;
      if (im) {
        const bw = 34;
        const bh = Math.round(bw * (im.naturalHeight / im.naturalWidth));
        ctx.drawImage(im, -bw / 2, -bh / 2, bw, bh);
      } else {
        ctx.fillStyle = '#1C0C14';
        ctx.strokeStyle = '#C9A25B';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(0, 0, 15, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#CE7EAA';
        ctx.font = 'bold 16px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('!', 0, 1);
      }
      ctx.restore();
    }

    function drawVectorRabbit(ctx, cx, cy, size, sleeping) {
      ctx.save();
      ctx.translate(cx, cy);
      // Ears
      ctx.fillStyle = '#3B2838';
      ctx.strokeStyle = '#CE7EAA';
      ctx.lineWidth = 2;
      for (const s of [-1, 1]) {
        ctx.beginPath();
        ctx.ellipse(s * size * 0.22, -size * 0.34, size * 0.11, size * 0.24, s * 0.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      // Head
      ctx.beginPath();
      ctx.arc(0, 0, size * 0.34, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      // Eyes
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

    function drawMascot(ctx, w, h, panel, tSec) {
      if (!panel || !panel.collapsed) {
        mascotRect = null;
        return;
      }
      const alert = panel.waiting || panel.unread > 0;
      const idleSleep = !panel.n && !alert;
      const baseSize = Math.round(Math.min(w, h) * 0.26);
      const hoverScale = mascotHover ? 1.09 : 1.0;
      const breath = 1 + Math.sin(tSec * (idleSleep ? 1.6 : 3.0)) * 0.035;
      const bounceY = alert ? Math.abs(Math.sin(tSec * 6.2)) * 12 : (idleSleep ? 0 : Math.sin(tSec * 2.4) * 2);
      const tilt = alert ? Math.sin(tSec * 6.2) * 0.08 : (idleSleep ? Math.sin(tSec * 1.4) * 0.05 : 0);

      const drawW = baseSize * hoverScale * breath;
      const drawH = baseSize * hoverScale * (2 - breath);
      const cx = w - baseSize * 0.56 - 4;
      const cy = h - drawH * 0.5 - bounceY - 2;
      mascotRect = { x: cx - drawW * 0.55, y: cy - drawH * 0.55, w: drawW * 1.1, h: drawH * 1.1 };

      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(tilt);

      if (alert) {
        const g = ctx.createRadialGradient(0, 0, drawW * 0.15, 0, 0, drawW * 0.72);
        g.addColorStop(0, 'rgba(206,126,170,0.45)');
        g.addColorStop(0.65, 'rgba(147,148,193,0.22)');
        g.addColorStop(1, 'rgba(17,12,18,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(0, 0, drawW * 0.72, 0, Math.PI * 2);
        ctx.fill();
      }

      const im = mascotImage();
      if (im) {
        ctx.drawImage(im, -drawW / 2, -drawH / 2, drawW, drawH);
      } else {
        drawVectorRabbit(ctx, 0, 0, drawW, idleSleep);
      }
      ctx.restore();

      if (idleSleep) {
        ctx.save();
        ctx.fillStyle = '#9394C1';
        ctx.font = 'bold 11px "Microsoft YaHei UI", sans-serif';
        ctx.globalAlpha = 0.65 + Math.sin(tSec * 2.2) * 0.3;
        ctx.fillText('zZ', cx + drawW * 0.22, cy - drawH * 0.36 - (tSec % 2) * 4);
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
        ctx.arc(bx, by, 10, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#F5EAF0';
        ctx.font = 'bold 11px "Microsoft YaHei UI", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(badgeText, bx, by + 0.5);
        ctx.restore();
      }
    }

    function drawBubble(ctx, w, text) {
      if (!text) return;
      ctx.save();
      ctx.font = '12px "Microsoft YaHei UI", sans-serif';
      const maxW = Math.max(120, w - 24);
      let line = text;
      while (ctx.measureText(line).width > maxW - 20 && line.length > 4) {
        line = line.slice(0, -2) + '…';
      }
      const tw = ctx.measureText(line).width;
      const bw = Math.min(maxW, tw + 22);
      const bh = 28;
      const bx = Math.round((w - bw) / 2);
      const by = 8;

      ctx.fillStyle = 'rgba(28, 12, 20, 0.92)';
      ctx.strokeStyle = '#C9A25B';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.roundRect(bx, by, bw, bh, 6);
      ctx.fill();
      ctx.stroke();

      ctx.strokeStyle = 'rgba(206, 126, 170, 0.45)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(bx + 2, by + 2, bw - 4, bh - 4, 4);
      ctx.stroke();

      ctx.fillStyle = '#F5EAF0';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(line, bx + bw / 2, by + bh / 2 + 0.5);
      ctx.restore();
    }

    function draw(ctx, w, h, visual, tSec) {
      drawThinkingSpirits(ctx, w, h, visual.spiritTier, tSec);
      drawWaitingBadge(ctx, w, h, visual.badgeKind, tSec);

      // Draw collectible souls
      for (const s of souls) {
        const alpha = Math.min(1, (s.life - s.age) / 1.5);
        const im = itemImage(s.key) || itemImage('spirit_base');
        ctx.save();
        ctx.globalAlpha = alpha;
        if (im) ctx.drawImage(im, s.x - s.r, s.y - s.r, s.r * 2, s.r * 2);
        else drawVectorSpirit(ctx, s.x, s.y, s.r * 2, '#CE7EAA');
        ctx.restore();
      }

      // Draw celebration confetti
      for (const p of confetti) {
        ctx.save();
        ctx.globalAlpha = Math.max(0, 1 - p.age / p.life);
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      drawMascot(ctx, w, h, visual.panel, tSec);
      drawBubble(ctx, w, visual.bubbleText);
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
      hitMascot,
      setMascotHover,
      hitSoul,
      getMascotRect,
    };
  }

  root.PetParticlesAndMascot = { createParticlesAndMascot };
})(window);

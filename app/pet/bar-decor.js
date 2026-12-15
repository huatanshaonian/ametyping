(function (root) {
  'use strict';

  // Atmospheric tabletop decorations for the wide full-bar stage:
  //   - flickering wax candles with warm orange glow on the dark wood
  //   - stacked gothic tarot deck (original Skillcard_Cardback) with random card draw reveal

  const TAROT_CARDS = [
    ['card_check', '查验 · 偷看命运的一角'],
    ['card_demonblessing', '恶魔祝福 · 今晚手气绝佳'],
    ['card_heavenhell', '天堂与地狱 · 赌一把吧，亲爱的'],
    ['card_twohand', '双持 · 再来一杯怎么样？'],
    ['card_cooldown', '冷静 · 先深呼吸歇一口气'],
    ['card_breakthrough', '突破 · 难题马上迎刃而解'],
    ['card_resetshot', '重置 · 换个思路重新洗牌'],
    ['card_demonliver', '恶魔之肝 · 还能再战三百回合'],
    ['card_doping', '兴奋剂 · 灵感爆棚中！'],
    ['card_pukeykiss', '酒神之吻 · 危险又迷人的一抽♥'],
  ];

  function drawCandle(ctx, candleImg, cx, floorY, hPx, tSec, seed = 0, { lit = true, hover = false, fireImg = null, fireSpec = null, fireTint = 'blue', outImg = null } = {}) {
    const wPx = candleImg ? (hPx * candleImg.naturalWidth) / candleImg.naturalHeight : hPx * 0.62;
    const flicker = Math.sin(tSec * 7.3 + seed) * 0.5 + Math.sin(tSec * 13.7 + seed * 2) * 0.5;
    const isRed = fireTint === 'red';
    const glowRgb = isRed ? '236, 68, 134' : '96, 188, 255';
    const coreRgb = isRed ? '255, 165, 206' : '204, 240, 255';
    const wickY = floorY - hPx * 0.94;

    ctx.save();
    if (lit) {
      // Soft colored light pool on the dark bar wood matching the original blue/crimson game flame
      const pool = ctx.createRadialGradient(cx, floorY, 2, cx, floorY, hPx * 1.9);
      pool.addColorStop(0, `rgba(${glowRgb}, ${(0.24 + flicker * 0.04 + (hover ? 0.08 : 0)).toFixed(3)})`);
      pool.addColorStop(0.55, `rgba(${glowRgb}, 0.07)`);
      pool.addColorStop(1, `rgba(${glowRgb}, 0)`);
      ctx.fillStyle = pool;
      ctx.beginPath();
      ctx.ellipse(cx, floorY, hPx * 1.9, hPx * 0.42, 0, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.fillStyle = 'rgba(4, 1, 6, 0.52)';
      ctx.beginPath();
      ctx.ellipse(cx, floorY + 1, wPx * 0.52, Math.max(2, hPx * 0.11), 0, 0, Math.PI * 2);
      ctx.fill();
    }

    // Subtle reflection of the cel-shaded candle on wet dark wood
    if (candleImg) {
      ctx.save();
      ctx.translate(cx, floorY + 1);
      ctx.scale(1, -0.25);
      ctx.globalAlpha = lit ? 0.16 : 0.09;
      ctx.drawImage(candleImg, -wPx / 2, -hPx, wPx, hPx);
      ctx.restore();
    }

    // Original cel-shaded SM_Candle01 body
    ctx.save();
    const filt = [!lit ? 'saturate(0.45) brightness(0.66)' : '', hover ? 'brightness(1.16)' : ''].filter(Boolean).join(' ');
    if (filt) ctx.filter = filt;
    if (hover) {
      ctx.shadowColor = lit ? `rgba(${glowRgb}, 0.82)` : 'rgba(186, 176, 198, 0.65)';
      ctx.shadowBlur = 9;
    }
    if (candleImg) {
      ctx.drawImage(candleImg, cx - wPx / 2, floorY - hPx, wPx, hPx);
    } else {
      ctx.fillStyle = '#C8BDC2';
      ctx.beginPath();
      ctx.roundRect(cx - wPx / 2, floorY - hPx, wPx, hPx, 2);
      ctx.fill();
    }
    ctx.restore();

    // Draw original 2D fire flipbook (T_FIRE_A_TYPEA_LOOP / TYPEB_LOOP) or extinguish smoke (TYPEB_OUT)
    const activeFire = lit ? fireImg : outImg;
    if (lit) {
      const haloR = hPx * (0.92 + flicker * 0.08 + (hover ? 0.14 : 0));
      const halo = ctx.createRadialGradient(cx, wickY - hPx * 0.25, 1, cx, wickY - hPx * 0.25, haloR);
      halo.addColorStop(0, `rgba(${coreRgb}, 0.45)`);
      halo.addColorStop(0.4, `rgba(${glowRgb}, 0.22)`);
      halo.addColorStop(1, `rgba(${glowRgb}, 0)`);
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(cx, wickY - hPx * 0.25, haloR, 0, Math.PI * 2);
      ctx.fill();
    }

    if (activeFire && fireSpec) {
      // Scale fire sprite proportionally to candle height, anchored at fireSpec.baseY on the wick
      const flameTargetH = hPx * 0.78;
      const drawH = flameTargetH / Math.max(0.2, fireSpec.flameHeight || 0.8);
      const drawW = (drawH * (fireSpec.width || activeFire.naturalWidth)) / Math.max(1, fireSpec.height || activeFire.naturalHeight);
      const dy = wickY - drawH * (fireSpec.baseY || 0.95) + 2;
      ctx.save();
      if (lit) {
        ctx.shadowColor = `rgba(${glowRgb}, 0.75)`;
        ctx.shadowBlur = 7;
      }
      ctx.drawImage(activeFire, cx - drawW / 2, dy, drawW, drawH);
      ctx.restore();
    }
    ctx.restore();

    const hitW = Math.max(wPx + 10, 22);
    const hitH = hPx + 22;
    return { x: cx - hitW / 2, y: floorY - hitH + 2, w: hitW, h: hitH };
  }

  function drawCardDeck(ctx, cardBackImg, drawnCard, itemFn, cx, cy, cardW, hover, tNow) {
    const cardH = cardBackImg ? (cardW * cardBackImg.naturalHeight) / cardBackImg.naturalWidth : cardW * 1.32;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(1, 0.56);
    ctx.rotate(-0.26);

    for (let i = 2; i >= 0; i--) {
      const lift = (i === 0 && hover) ? 4 : 0;
      const ox = i * 1.4;
      const oy = i * 2.2 - lift;
      ctx.save();
      if (i === 2) {
        ctx.shadowColor = 'rgba(4, 1, 6, 0.72)';
        ctx.shadowBlur = 6;
        ctx.shadowOffsetY = 3;
      } else if (i === 0 && hover) {
        ctx.shadowColor = 'rgba(206, 126, 170, 0.75)';
        ctx.shadowBlur = 10;
        ctx.filter = 'brightness(1.14)';
      }
      if (cardBackImg) ctx.drawImage(cardBackImg, -cardW / 2 + ox, -cardH / 2 + oy, cardW, cardH);
      else {
        ctx.fillStyle = '#1E111B';
        ctx.strokeStyle = '#C9A25B';
        ctx.lineWidth = 1.2;
        ctx.fillRect(-cardW / 2 + ox, -cardH / 2 + oy, cardW, cardH);
        ctx.strokeRect(-cardW / 2 + ox, -cardH / 2 + oy, cardW, cardH);
      }
      ctx.restore();
    }
    ctx.restore();

    let keepCard = drawnCard;
    if (drawnCard) {
      const age = (tNow - drawnCard.t0) / 1000;
      if (age > 3.2) {
        keepCard = null;
      } else {
        const pop = Math.min(1, age / 0.28);
        const fade = age > 2.6 ? Math.max(0, 1 - (age - 2.6) / 0.6) : 1;
        const im = itemFn(drawnCard.id);
        if (im) {
          const rw = cardW * 1.45;
          const rh = (rw * im.naturalHeight) / im.naturalWidth;
          const ry = cy - rh * 0.95 - pop * 18;
          ctx.save();
          ctx.globalAlpha = pop * fade;
          ctx.translate(cx, ry);
          ctx.scale(Math.max(0.1, Math.cos((1 - pop) * Math.PI * 0.5)), 1);
          ctx.shadowColor = 'rgba(206, 126, 170, 0.75)';
          ctx.shadowBlur = 14;
          ctx.drawImage(im, -rw / 2, -rh / 2, rw, rh);
          ctx.restore();
        }
      }
    }

    return {
      rect: { x: cx - cardW * 0.7, y: cy - cardH * 0.42, w: cardW * 1.4, h: cardH * 0.85 },
      drawnCard: keepCard,
    };
  }

  // Render the original 35-frame T_TRICKEFFECT_CONFUSE gothic hypnosis spiral radiating from Femme
  // tightly synchronized with the radial background reveal wavefront.
  function drawConfuseWave(ctx, w, h, frameImg, prog, dir, revealR) {
    const cx = w * 0.5;
    const cy = h * 0.44;
    const r = Number.isFinite(revealR) ? revealR : 0;
    const alpha = Math.sin(Math.min(1, Math.max(0, prog)) * Math.PI);
    if (alpha <= 0.01 || r <= 4) return;

    ctx.save();
    // Clip to rounded window frame so the spiral stays cleanly inside the stage bounds
    ctx.beginPath();
    ctx.roundRect(0.5, 0.5, w - 1, h - 1, 7);
    ctx.clip();

    // 1. Original gothic magenta thorn spiral growing/shrinking tightly with the reveal radius
    if (frameImg) {
      const spiralSize = Math.max(64, r * 2.12);
      const rot = (dir === 'in' ? 1 : -1) * prog * 1.45;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(rot);
      ctx.globalAlpha = Math.min(0.86, alpha * 0.92);
      ctx.globalCompositeOperation = 'screen';
      ctx.drawImage(frameImg, -spiralSize / 2, -spiralSize / 2, spiralSize, spiralSize);
      ctx.restore();
    }

    // 2. Soft luminous hypnotic wavefront ring right along the expanding/contracting reveal edge
    const band = Math.max(20, h * 0.11);
    const g = ctx.createRadialGradient(cx, cy, Math.max(0, r - band), cx, cy, r + band * 0.5);
    g.addColorStop(0, 'rgba(226, 72, 162, 0)');
    g.addColorStop(0.55, `rgba(238, 92, 178, ${(alpha * 0.52).toFixed(3)})`);
    g.addColorStop(0.82, `rgba(255, 198, 232, ${(alpha * 0.36).toFixed(3)})`);
    g.addColorStop(1, 'rgba(226, 72, 162, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, r + band * 0.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // Vintage gramophone acoustic animation: antique-gold drifting notes when BGM plays,
  // or a subtle mute badge when pet audio is muted & BGM is paused.
  function drawGramophoneState(ctx, r, muted, tSec, bgmPlaying) {
    if (!r) return;
    ctx.save();
    if (bgmPlaying) {
      // Soft antique-gold brass horn resonance glow
      const hx = r.x + r.w * 0.34;
      const hy = r.y + r.h * 0.25;
      const pulse = 0.72 + 0.28 * Math.sin(tSec * 3.8);
      const glow = ctx.createRadialGradient(hx, hy, 2, hx, hy, r.w * 0.42);
      glow.addColorStop(0, `rgba(218, 178, 108, ${(0.24 * pulse).toFixed(3)})`);
      glow.addColorStop(1, 'rgba(218, 178, 108, 0)');
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(hx, hy, r.w * 0.42, 0, Math.PI * 2);
      ctx.fill();

      // Three staggered antique-gold notes rising from the brass horn
      const glyphs = ['♪', '♫', '♪'];
      ctx.fillStyle = '#DFC08A';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (let i = 0; i < 3; i++) {
        const phase = (tSec * 0.42 + i * 0.333) % 1;
        const sway = Math.sin(phase * Math.PI * 2 + i * 1.9) * (r.w * 0.08);
        const nx = r.x + r.w * (0.28 + phase * 0.24) + sway;
        const ny = r.y + r.h * (0.24 - phase * 0.30);
        const sz = Math.round(10 + (i % 2) * 2.5);
        ctx.globalAlpha = Math.sin(phase * Math.PI) * 0.78;
        ctx.font = `${sz}px Georgia, serif`;
        ctx.fillText(glyphs[i], nx, ny);
      }
    } else if (muted) {
      const bx = r.x + r.w * 0.72;
      const by = r.y + r.h * 0.28;
      const rad = Math.max(7, r.w * 0.14);
      ctx.fillStyle = 'rgba(18, 8, 14, 0.82)';
      ctx.strokeStyle = 'rgba(206, 126, 170, 0.75)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(bx, by, rad, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = '#F5EAF0';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(bx - rad * 0.45, by - rad * 0.45);
      ctx.lineTo(bx + rad * 0.45, by + rad * 0.45);
      ctx.stroke();
    }
    ctx.restore();
  }

  root.PetBarDecor = { TAROT_CARDS, drawCandle, drawCardDeck, drawConfuseWave, drawGramophoneState };
})(window);

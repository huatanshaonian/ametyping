(function (root) {
  'use strict';

  // Atmospheric tabletop decorations for the wide full-bar stage:
  //   - flickering wax candles with warm orange glow on the dark wood
  //   - stacked gothic tarot deck (original Skillcard_Cardback) with random card draw reveal

  // 5 practical desktop spell cards (original Skillcard art + real utility effects)
  const SPELL_CARDS = [
    { id: 'focus', item: 'card_cooldown', name: '静谧结界', desc: '静谧结界 · 开启/取消 25 分钟免打扰专注' },
    { id: 'dashboard', item: 'card_check', name: '魂火巡检', desc: '魂火巡检 · 打开网页看板速览全局' },
    { id: 'sober', item: 'card_resetshot', name: '清醒咒', desc: '清醒咒 · 醉酒归零并复位久坐提醒' },
    { id: 'relax', item: 'card_demonblessing', name: '微醺夜曲', desc: '微醺夜曲 · 切换舒缓吧台氛围与原声' },
    { id: 'fever', item: 'card_doping', name: '狂宴冲刺', desc: '狂宴冲刺 · 唤出 Level 4 暗面与对酌乐章' },
  ];
  const TAROT_CARDS = SPELL_CARDS.map((c) => [c.item, c.desc]);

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

  function drawSpellFan(ctx, itemFn, cx, cy, cardW, fanOpenedAt, hoverSpell, tNow) {
    const fanRects = [];
    const age = Math.min(1, Math.max(0, (tNow - fanOpenedAt) / 220));
    const ease = 1 - Math.pow(1 - age, 3);
    const cw = Math.max(28, cardW * 1.04);
    const ch = cw * 1.4;
    const spanX = Math.max(cw * 4.5, 136);
    const baseX = cx + spanX * 0.36;
    const baseY = cy - ch * 0.82 - 16;
    SPELL_CARDS.forEach((sc, idx) => {
      const u = idx - 2;
      const fx = cx + (baseX + u * (cw * 0.96) - cx) * ease;
      const fy = cy + (baseY + Math.abs(u) * 5 - cy) * ease;
      const isH = hoverSpell === `spell:${sc.id}`;
      const liftY = isH ? 8 : 0;
      const rot = u * 0.09 * ease;
      const im = itemFn(sc.item);
      ctx.save();
      ctx.globalAlpha = ease;
      ctx.translate(fx, fy - liftY);
      ctx.rotate(rot);
      ctx.shadowColor = isH ? 'rgba(242, 194, 120, 0.92)' : 'rgba(6, 2, 10, 0.82)';
      ctx.shadowBlur = isH ? 13 : 7;
      if (isH) ctx.filter = 'brightness(1.15)';
      if (im) ctx.drawImage(im, -cw / 2, -ch / 2, cw, ch);
      else {
        ctx.fillStyle = '#241422';
        ctx.strokeStyle = '#E2B668';
        ctx.fillRect(-cw / 2, -ch / 2, cw, ch);
        ctx.strokeRect(-cw / 2, -ch / 2, cw, ch);
      }
      ctx.restore();
      fanRects.push({ x: fx - cw * 0.5, y: fy - ch * 0.5 - liftY, w: cw, h: ch, id: sc.id, spell: sc });
    });
    return fanRects;
  }

  function drawCardDeck(ctx, cardBackImg, drawnCard, itemFn, cx, cy, cardW, hover, tNow, opts = {}) {
    const cardH = cardBackImg ? (cardW * cardBackImg.naturalHeight) / cardBackImg.naturalWidth : cardW * 1.38;
    const focusRemainSec = Number(opts.focusRemainSec) || 0;
    const fanOpen = !!opts.fanOpen;

    // 1. Grounded contact shadow on the dark bar wood
    ctx.save();
    ctx.translate(cx + 2, cy + 4);
    ctx.transform(1, 0, -0.28, 0.44, 0, 0);
    ctx.rotate(1.04); // ~+60 deg clockwise on tabletop aligned with left-wing perspective
    ctx.fillStyle = 'rgba(4, 1, 6, 0.62)';
    ctx.beginPath();
    ctx.roundRect(-cardW * 0.56, -cardH * 0.54, cardW * 1.12, cardH * 1.08, 4);
    ctx.fill();
    ctx.restore();

    // 2. Stacked 5-card tarot deck: stack rises straight UP in screen Y while each card lies flat
    //    on the foreshortened tabletop plane (~+60° clockwise, left-vanishing shear)
    for (let i = 4; i >= 0; i--) {
      const lift = (i === 0 && (hover || fanOpen)) ? 3.5 : 0;
      const sy = cy - (4 - i) * 1.45 - lift;
      ctx.save();
      ctx.translate(cx, sy);
      ctx.transform(1, 0, -0.28, 0.44, 0, 0);
      ctx.rotate(1.04);
      if (i === 0 && (hover || fanOpen)) {
        ctx.shadowColor = 'rgba(232, 166, 206, 0.78)';
        ctx.shadowBlur = 10;
        ctx.filter = 'brightness(1.14)';
      }
      if (i > 0) {
        // Subtle antique-gold gilt edge along stacked card layers
        ctx.fillStyle = i % 2 === 0 ? '#5D4334' : '#9B7C52';
        ctx.fillRect(-cardW / 2 - 0.5, -cardH / 2 - 0.5, cardW + 1, cardH + 1);
      }
      if (cardBackImg) {
        ctx.drawImage(cardBackImg, -cardW / 2, -cardH / 2, cardW, cardH);
      } else {
        ctx.fillStyle = '#1E111B';
        ctx.strokeStyle = '#C9A25B';
        ctx.lineWidth = 1.2;
        ctx.fillRect(-cardW / 2, -cardH / 2, cardW, cardH);
        ctx.strokeRect(-cardW / 2, -cardH / 2, cardW, cardH);
      }
      ctx.restore();
    }

    // 3. Quiet antique-gold focus countdown pill beside deck when 静谧结界 is active
    if (focusRemainSec > 0) {
      const mm = Math.floor(focusRemainSec / 60);
      const ss = Math.floor(focusRemainSec % 60);
      const txt = `✦ ${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
      ctx.save();
      ctx.font = '600 10px "Cascadia Mono", Consolas, monospace';
      const tw = ctx.measureText(txt).width + 10;
      const bx = cx - tw / 2;
      const by = cy - cardH * 0.38 - 17;
      ctx.fillStyle = 'rgba(20, 10, 18, 0.86)';
      ctx.strokeStyle = 'rgba(226, 182, 104, 0.78)';
      ctx.lineWidth = 1;
      ctx.fillRect(bx, by, tw, 15);
      ctx.strokeRect(bx, by, tw, 15);
      ctx.fillStyle = '#F7DBA0';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(txt, cx, by + 7.5);
      ctx.restore();
    }

    // 4. Cast-card reveal pop animation
    let keepCard = drawnCard;
    if (drawnCard) {
      const age = (tNow - drawnCard.t0) / 1000;
      if (age > 2.8) {
        keepCard = null;
      } else {
        const pop = Math.min(1, age / 0.26);
        const fade = age > 2.2 ? Math.max(0, 1 - (age - 2.2) / 0.6) : 1;
        const im = itemFn(drawnCard.id);
        if (im) {
          const rw = cardW * 1.35;
          const rh = (rw * im.naturalHeight) / im.naturalWidth;
          const ry = cy - rh * 0.9 - pop * 18;
          ctx.save();
          ctx.globalAlpha = pop * fade;
          ctx.translate(cx, ry);
          ctx.scale(Math.max(0.1, Math.cos((1 - pop) * Math.PI * 0.5)), 1);
          ctx.shadowColor = 'rgba(232, 168, 204, 0.8)';
          ctx.shadowBlur = 14;
          ctx.drawImage(im, -rw / 2, -rh / 2, rw, rh);
          ctx.restore();
        }
      }
    }

    return {
      rect: { x: cx - cardW * 0.92, y: cy - cardH * 0.36, w: cardW * 1.84, h: cardH * 0.72 },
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

  function executeSpell(spellId, ctx) {
    const { now, sm, props, bgm, cfg, petApi, getFocusUntil, setFocusUntil, resetBreakNag } = ctx;
    if (spellId === 'focus') {
      if (getFocusUntil() > now) {
        setFocusUntil(0);
        sm.showBubble('静谧结界已解除，恢复正常提醒♪', now, 3200);
      } else {
        setFocusUntil(now + 25 * 60_000);
        sm.showBubble('静谧结界展开 · 25 分钟免打扰专注，到点我叫你♪', now, 4000);
      }
    } else if (spellId === 'dashboard') {
      sm.showBubble('为你打开梵梵看板巡检全场♪', now, 2800);
      if (petApi && petApi.openDashboard) petApi.openDashboard();
    } else if (spellId === 'sober') {
      sm.feedDrink('bottle_water', now);
      resetBreakNag(now);
    } else if (spellId === 'relax') {
      const r = sm.selectKey('key_silver', now);
      cfg.personaMode = r.personaMode;
      if (petApi && petApi.setPersonaMode) petApi.setPersonaMode(r.personaMode);
      props.setActiveKey('key_silver');
      if (bgm) bgm.playGroup('bar');
      sm.showBubble('微醺夜曲 · 切换舒缓吧台氛围与原声♪', now, 3400);
    } else if (spellId === 'fever') {
      const r = sm.selectKey('key_goddess', now);
      cfg.personaMode = r.personaMode;
      if (petApi && petApi.setPersonaMode) petApi.setPersonaMode(r.personaMode);
      props.setActiveKey('key_goddess');
      if (bgm) bgm.playGroup('battle');
      sm.showBubble('狂宴冲刺 · Level 4 暗面与对酌乐章已就绪！', now, 3600);
    }
  }

  const HEAD_CRAWL_PERIOD_SEC = 10.5;
  function computeHeadCrawl(w, barMode, elapsedSec) {
    const bobY = -Math.abs(Math.sin(elapsedSec * 9.0)) * 2.5;
    const p = Math.min(1, Math.max(0, (elapsedSec % HEAD_CRAWL_PERIOD_SEC) / HEAD_CRAWL_PERIOD_SEC));
    if (barMode === 'full') {
      // Full right-to-left crawl across the entire 16:9 bar (enters off right edge -> exits off left edge)
      return { offsetX: w * 0.62 * (1 - 2 * p), offsetY: bobY, flipX: false };
    }
    // 1:1 transparent counter hosted on the wide transparent canvas: full right-to-left sweep across the counter
    return { offsetX: w * 0.44 * (1 - 2 * p), offsetY: bobY, flipX: false };
  }

  // Floating gothic Voice Spirit (original Item_Spirits_* art):
  // clickable trigger for Femme <-> NAS Clippy voice input in BOTH 16:9 and 1:1 modes.
  // Modes (right-click toggle):
  //   - single (stateless): violet-blue spirit_base
  //   - chat (multi-turn context): emerald-crowned spirit_specialtrick100 + subtle emerald link ring
  // Phase visuals: recording (crimson 080 + sound waves) | thinking (cyan passivenormal + gold orbit) | speaking (gold 090 + glow)
  function drawVoiceSpirit(ctx, itemFn, cx, cy, sizePx, tSec, hover, phase = 'idle', voiceMode = 'single') {
    const ph = phase || 'idle';
    const isChat = voiceMode === 'chat';
    const spriteId = ph === 'recording' ? 'spirit_specialtrick080'
      : ph === 'thinking' ? 'spirit_passivenormal'
      : ph === 'speaking' ? 'spirit_specialtrick090'
      : (isChat ? 'spirit_specialtrick100' : 'spirit_base');
    const glowRgb = ph === 'recording' ? '238, 62, 114'
      : ph === 'thinking' ? '92, 224, 232'
      : ph === 'speaking' ? '242, 198, 108'
      : (isChat ? '82, 232, 152' : '132, 152, 245');

    const bob = Math.sin(tSec * (ph === 'recording' ? 5.2 : 2.5)) * (ph === 'recording' ? 2.5 : 3.6);
    const y = cy + bob;
    const scale = (hover ? 1.12 : 1.0) * (ph === 'recording' ? (1.03 + 0.05 * Math.sin(tSec * 8)) : 1.0);
    const im = itemFn(spriteId) || itemFn('spirit_base');

    ctx.save();
    // 1. Soft atmospheric spirit halo
    const haloR = sizePx * (ph === 'idle' ? (isChat ? 0.72 : 0.62) : 0.85);
    const halo = ctx.createRadialGradient(cx, y, 2, cx, y, haloR);
    halo.addColorStop(0, `rgba(${glowRgb}, ${ph === 'idle' ? (hover ? 0.46 : (isChat ? 0.34 : 0.24)) : 0.48})`);
    halo.addColorStop(0.6, `rgba(${glowRgb}, ${ph === 'idle' ? (isChat ? 0.14 : 0.08) : 0.16})`);
    halo.addColorStop(1, `rgba(${glowRgb}, 0)`);
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(cx, y, haloR, 0, Math.PI * 2);
    ctx.fill();

    // 2. Phase-specific acoustic / arcane cues (pure soft glows & ripples, no dashed circles)
    if (ph === 'recording') {
      for (let i = 0; i < 2; i++) {
        const p = (tSec * 1.15 + i * 0.5) % 1;
        const r = sizePx * (0.34 + p * 0.58);
        ctx.strokeStyle = `rgba(248, 92, 146, ${((1 - p) * 0.82).toFixed(3)})`;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(cx, y, r, 0, Math.PI * 2);
        ctx.stroke();
      }
    } else if (ph === 'thinking') {
      const pulse = 0.5 + 0.5 * Math.sin(tSec * 4.2);
      const r = sizePx * (0.46 + pulse * 0.16);
      const tg = ctx.createRadialGradient(cx, y, 2, cx, y, r);
      tg.addColorStop(0, `rgba(116, 232, 240, ${(0.22 + pulse * 0.22).toFixed(3)})`);
      tg.addColorStop(1, 'rgba(116, 232, 240, 0)');
      ctx.fillStyle = tg;
      ctx.beginPath();
      ctx.arc(cx, y, r, 0, Math.PI * 2);
      ctx.fill();
    } else if (ph === 'speaking') {
      const pulse = 0.5 + 0.5 * Math.sin(tSec * 7.5);
      ctx.strokeStyle = `rgba(246, 214, 134, ${(0.35 + pulse * 0.45).toFixed(3)})`;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(cx, y, sizePx * (0.44 + pulse * 0.14), 0, Math.PI * 2);
      ctx.stroke();
    }

    // 3. Spirit sprite itself
    const drawH = sizePx * scale;
    const drawW = im ? (drawH * im.naturalWidth) / Math.max(1, im.naturalHeight) : drawH * 0.82;
    if (hover || ph !== 'idle') {
      ctx.shadowColor = `rgba(${glowRgb}, 0.82)`;
      ctx.shadowBlur = hover ? 12 : 8;
      if (hover) ctx.filter = 'brightness(1.14)';
    }
    if (im) {
      ctx.drawImage(im, cx - drawW / 2, y - drawH / 2, drawW, drawH);
    } else {
      ctx.fillStyle = `rgb(${glowRgb})`;
      ctx.beginPath();
      ctx.arc(cx, y, sizePx * 0.28, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    const hitR = Math.max(sizePx * 0.64, 28);
    return { x: cx - hitR, y: y - hitR, w: hitR * 2, h: hitR * 2 };
  }

  // Ornate original-game gothic wall painting frame housing live album cover (or default Manet bar painting).
  // Click toggles Play/Pause; shown above the gramophone in 16:9 and kept on the upper-left wall in 1:1.
  function drawAlbumFrame(ctx, frameImg, artImg, inner, cx, topY, sizePx, tSec, { hover = false, playing = false } = {}) {
    const x = Math.round(cx - sizePx / 2);
    const y = Math.round(topY);
    const w = Math.round(sizePx);
    const h = Math.round(sizePx);
    const lift = hover ? 1.5 : 0;
    const fy = y - lift;

    ctx.save();
    // 1. Delicate brass wall nail + V-cord above frame
    const nailY = fy - Math.max(6, h * 0.085);
    ctx.strokeStyle = hover ? 'rgba(226, 190, 122, 0.8)' : 'rgba(182, 146, 86, 0.48)';
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.moveTo(x + w * 0.24, fy + 2);
    ctx.lineTo(cx, nailY);
    ctx.lineTo(x + w * 0.76, fy + 2);
    ctx.stroke();
    ctx.fillStyle = '#C9A25B';
    ctx.beginPath();
    ctx.arc(cx, nailY, 1.9, 0, Math.PI * 2);
    ctx.fill();

    // 2. Wall drop-shadow + subtle warm aura while playing or hovered
    ctx.save();
    if (hover) {
      ctx.shadowColor = 'rgba(232, 188, 118, 0.72)';
      ctx.shadowBlur = 13;
    } else if (playing) {
      const pulse = 0.5 + 0.5 * Math.sin(tSec * 2.4);
      ctx.shadowColor = `rgba(218, 128, 168, ${(0.34 + pulse * 0.18).toFixed(3)})`;
      ctx.shadowBlur = 10;
    } else {
      ctx.shadowColor = 'rgba(4, 1, 8, 0.78)';
      ctx.shadowBlur = 8;
      ctx.shadowOffsetY = 3;
    }
    ctx.fillStyle = '#120C14';
    ctx.fillRect(x + 2, fy + 2, w - 4, h - 4);
    ctx.restore();

    // 3. Album cover / default bar painting inside frame aperture
    const box = inner || { x: 0.13, y: 0.135, w: 0.74, h: 0.73 };
    const ix = x + Math.floor(w * box.x) - 1;
    const iy = fy + Math.floor(h * box.y) - 1;
    const iw = Math.ceil(w * box.w) + 2;
    const ih = Math.ceil(h * box.h) + 2;
    ctx.save();
    ctx.beginPath();
    ctx.rect(ix, iy, iw, ih);
    ctx.clip();
    if (artImg && artImg.complete && artImg.naturalWidth > 0) {
      const sw = artImg.naturalWidth;
      const sh = artImg.naturalHeight;
      const sc = Math.max(iw / sw, ih / sh);
      const dw = sw * sc;
      const dh = sh * sc;
      ctx.filter = playing ? (hover ? 'brightness(1.08)' : '') : (hover ? 'brightness(0.96)' : 'brightness(0.84) saturate(0.86)');
      ctx.drawImage(artImg, ix + (iw - dw) / 2, iy + (ih - dh) / 2, dw, dh);
    } else {
      ctx.fillStyle = '#1B121D';
      ctx.fillRect(ix, iy, iw, ih);
    }
    ctx.restore();

    // 4. Original game carved gothic frame overlay
    ctx.save();
    if (hover) ctx.filter = 'brightness(1.14)';
    if (frameImg) {
      ctx.drawImage(frameImg, x, fy, w, h);
    } else {
      ctx.strokeStyle = '#C9A25B';
      ctx.lineWidth = 3;
      ctx.strokeRect(x + 1.5, fy + 1.5, w - 3, h - 3);
    }
    ctx.restore();

    // 5. Hover play/pause medallion so click affordance is crystal clear without cluttering idle art
    if (hover) {
      const mr = Math.max(11, Math.round(w * 0.17));
      const mcx = x + w / 2;
      const mcy = fy + h / 2;
      ctx.fillStyle = 'rgba(14, 9, 16, 0.72)';
      ctx.strokeStyle = 'rgba(201, 162, 91, 0.85)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(mcx, mcy, mr, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#F7EFE4';
      if (playing) {
        const bw = Math.max(2.5, mr * 0.24);
        const bh = mr * 0.82;
        ctx.fillRect(mcx - bw * 1.45, mcy - bh / 2, bw, bh);
        ctx.fillRect(mcx + bw * 0.45, mcy - bh / 2, bw, bh);
      } else {
        ctx.beginPath();
        ctx.moveTo(mcx - mr * 0.28, mcy - mr * 0.44);
        ctx.lineTo(mcx + mr * 0.46, mcy);
        ctx.lineTo(mcx - mr * 0.28, mcy + mr * 0.44);
        ctx.closePath();
        ctx.fill();
      }
    }
    ctx.restore();
    return { x, y: fy, w, h };
  }

  root.PetBarDecor = { SPELL_CARDS, TAROT_CARDS, executeSpell, computeHeadCrawl, drawCandle, drawCardDeck, drawSpellFan, drawConfuseWave, drawGramophoneState, drawVoiceSpirit, drawAlbumFrame };
})(window);

(function (root) {
  'use strict';

  // Three refined shot glasses on the gothic mat, using the game's 2D glass sprites
  // and original T_MAT_CIRCLE magic-circle coaster rings underneath each glass.
  // Sized proportionally to match the game bar counter; empty slots stay muted while
  // active AI session slots glow distinctly via their coaster circle and subtle reflection.

  const WORKING = new Set(['message', 'thinking', 'reading', 'error']);

  const SLOT_STYLE = {
    working: { ring: '#6BC5FF', glow: '105, 195, 255', glassFilter: 'hue-rotate(-118deg) saturate(1.05)', alpha: 1.0, label: '进行中' },
    waiting: { ring: '#FF6EA8', glow: '255, 110, 168', glassFilter: 'saturate(1.12) brightness(1.04)', alpha: 1.0, label: '等你确认' },
    reply: { ring: '#52E5B8', glow: '82, 229, 184', glassFilter: 'hue-rotate(-165deg) saturate(1.12) brightness(1.04)', alpha: 1.0, label: '等你回复' },
    done: { ring: '#F0CA72', glow: '240, 202, 114', glassFilter: 'hue-rotate(68deg) saturate(1.12) brightness(1.04)', alpha: 1.0, label: '完成' },
    idle: { ring: '#9A92A8', glow: '154, 146, 168', glassFilter: 'saturate(0.35) brightness(0.84)', alpha: 0.9, label: '空闲' },
    empty: { ring: '#7D5C78', glow: '160, 100, 145', glassFilter: 'saturate(0.42) brightness(0.76)', alpha: 0.72, label: '' },
  };

  function slotKind(slot) {
    if (!slot) return 'empty';
    if (WORKING.has(slot.state)) return 'working';
    if (slot.state === 'waiting') {
      if (slot.replyWaiting === true && !slot.asking) return 'reply';
      if (slot.asking === false) return 'reply';
      return 'waiting';
    }
    if (slot.state === 'done') return 'done';
    return 'idle';
  }

  function createBarGlasses() {
    let packId = '';
    let spec = null; // manifest.stage.glass
    let matCircleRel = '';
    const imgs = new Map();
    const tintedRings = new Map();
    const anim = [0, 1, 2].map(() => ({ seq: 'start', t0: 0 }));
    let rects = [];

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

    function configure(pid, m) {
      packId = pid || '';
      spec = (m && m.stage && m.stage.glass) || null;
      matCircleRel = (m && m.stage && m.stage.ui && m.stage.ui.matCircle) || '';
      tintedRings.clear();
      if (packId && spec) {
        for (const k of ['start', 'loop', 'select', 'shuffle']) {
          for (const rel of spec[k] || []) img(rel);
        }
      }
      if (matCircleRel) img(matCircleRel);
      const t = performance.now();
      anim.forEach((a, i) => { a.seq = 'start'; a.t0 = t + i * 140; });
    }

    function play(idx, seq) {
      if (!anim[idx]) return;
      anim[idx].seq = seq;
      anim[idx].t0 = performance.now();
    }

    function shuffle() {
      const t = performance.now();
      anim.forEach((a, i) => { a.seq = 'shuffle'; a.t0 = t + i * 90; });
    }

    function frameFor(i, tNow) {
      const a = anim[i];
      if (!spec[a.seq] || !spec[a.seq].length) a.seq = 'loop';
      const files = spec[a.seq];
      const nums = spec[`${a.seq}Frames`] || files.map((_, k) => k + 1);
      const step = nums.length > 1 ? nums[1] - nums[0] : 1;
      const span = nums[nums.length - 1] - nums[0] + step;
      let f = Math.max(0, ((tNow - a.t0) / 1000) * (spec.fps || 24));
      if (a.seq === 'loop') {
        f %= span;
      } else if (f >= span) {
        a.seq = 'loop';
        a.t0 = tNow;
        return frameFor(i, tNow);
      }
      let k = 0;
      while (k + 1 < nums.length && nums[k + 1] - nums[0] <= f) k++;
      return files[k];
    }

    // Tint the white T_MAT_CIRCLE sprite into the slot's status color once and cache it.
    function tintedCircle(color) {
      const im = img(matCircleRel);
      if (!im) return null;
      if (tintedRings.has(color)) return tintedRings.get(color);
      const c = document.createElement('canvas');
      c.width = 128;
      c.height = 128;
      const cx = c.getContext('2d');
      cx.drawImage(im, 0, 0, 128, 128);
      cx.globalCompositeOperation = 'source-in';
      cx.fillStyle = color;
      cx.fillRect(0, 0, 128, 128);
      tintedRings.set(color, c);
      return c;
    }

    function drawVectorGlass(ctx, x, baseY, bodyPx, st) {
      const topW = bodyPx * 0.7;
      const botW = bodyPx * 0.5;
      const topY = baseY - bodyPx;
      ctx.beginPath();
      ctx.moveTo(x - topW / 2, topY);
      ctx.lineTo(x - botW / 2, baseY);
      ctx.lineTo(x + botW / 2, baseY);
      ctx.lineTo(x + topW / 2, topY);
      ctx.closePath();
      ctx.fillStyle = `rgba(${st.glow}, 0.72)`;
      ctx.fill();
      ctx.strokeStyle = '#24101A';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    function label(ctx, text, x, y, color, size) {
      ctx.font = `bold ${size}px Georgia, serif`;
      ctx.textAlign = 'center';
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#180B12';
      ctx.strokeText(text, x, y);
      ctx.fillStyle = color;
      ctx.fillText(text, x, y);
    }

    function drawTooltip(ctx, w, r) {
      // Only show a whisper-minimal project name when hovering an occupied AI session glass; no instructional text on empty props
      if (!r.slot) return;
      const st = SLOT_STYLE[r.kind];
      const text = `${r.slot.label} · ${st.label}`;
      ctx.save();
      ctx.font = '11px "Microsoft YaHei UI", sans-serif';
      const tw = Math.min(w - 16, ctx.measureText(text).width + 18);
      const bx = Math.max(8, Math.min(w - tw - 8, r.x + r.w / 2 - tw / 2));
      const by = Math.max(4, r.y - (r.kind === 'waiting' || r.kind === 'reply' ? 38 : 26));
      ctx.fillStyle = 'rgba(20, 9, 16, 0.90)';
      ctx.strokeStyle = 'rgba(201, 162, 91, 0.7)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(bx, by, tw, 20, 4);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#F5EAF0';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, bx + tw / 2, by + 10.5, tw - 12);
      ctx.restore();
    }

    function draw(ctx, w, h, m, visual, tSec, hoverIdx) {
      rects = [];
      if (!m.enabled) return;
      const cx = w / 2;
      const spacing = m.glassSpacing || Math.min(h * 0.165, w * 0.175);
      // Proportionally smaller, refined shot glasses (~30% sleeker than v1)
      const bodyPx = h * 0.098;
      const baseY = m.matTop + (m.matBot - m.matTop) * 0.62;
      const slots = (visual.panel && visual.panel.slots) || [];
      const tNow = performance.now();

      for (let i = 0; i < 3; i++) {
        const x = cx + (i - 1) * spacing;
        const kind = slotKind(slots[i]);
        const st = SLOT_STYLE[kind];
        const isHover = hoverIdx === i;
        const pulse = kind === 'waiting'
          ? 0.55 + Math.sin(tSec * 5.8) * 0.45
          : kind === 'reply'
            ? 0.50 + Math.sin(tSec * 4.2 + i) * 0.35
            : kind === 'working'
              ? 0.45 + Math.sin(tSec * 2.6 + i) * 0.25
              : kind === 'empty' ? 0.16 : 0.35;

        // 1. Original T_MAT_CIRCLE coaster ring in perspective under each glass
        const ring = tintedCircle(st.ring);
        const rw = bodyPx * 1.48;
        const rh = bodyPx * 0.44;
        if (ring) {
          ctx.save();
          ctx.globalAlpha = Math.min(1, (kind === 'empty' ? 0.28 : 0.45 + pulse * 0.42) + (isHover ? 0.25 : 0));
          ctx.drawImage(ring, x - rw / 2, baseY - rh * 0.52, rw, rh);
          ctx.restore();
        }

        // 2. Soft liquid light cast onto the mat
        const g = ctx.createRadialGradient(x, baseY, 1, x, baseY, bodyPx * 0.8);
        g.addColorStop(0, `rgba(${st.glow}, ${(0.14 + pulse * 0.22 + (isHover ? 0.12 : 0)).toFixed(3)})`);
        g.addColorStop(1, `rgba(${st.glow}, 0)`);
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.ellipse(x, baseY, bodyPx * 0.8, bodyPx * 0.24, 0, 0, Math.PI * 2);
        ctx.fill();

        const im = spec ? img(frameFor(i, tNow)) : null;
        const lift = isHover ? 2 : 0;

        // 3. Soft translucent base contact shadow on the velvet mat (no mirror reflection on cloth/wood!)
        if (im) {
          const fh = bodyPx / spec.bodyHeight;
          const fw = (fh * spec.width) / spec.height;
          if (root.PetBarDecor && root.PetBarDecor.drawSilhouetteStandShadow) {
            root.PetBarDecor.drawSilhouetteStandShadow(ctx, im, x - fw / 2, baseY + 1, fw, fh, {
              shearX: (i - 1) * 0.12, squashY: 0.14, castAlpha: 0.24, castBlur: 2.2, contactAlpha: 0.42, translucent: true,
            });
          }

          // 4. Crisp shot glass sprite
          ctx.save();
          ctx.globalAlpha = isHover ? 1.0 : st.alpha;
          const filt = [st.glassFilter, isHover ? 'brightness(1.16)' : ''].filter(Boolean).join(' ');
          if (filt) ctx.filter = filt;
          ctx.drawImage(im, x - fw / 2, baseY - spec.baseY * fh - lift, fw, fh);
          ctx.restore();
        } else {
          ctx.save();
          ctx.globalAlpha = isHover ? 1.0 : st.alpha;
          drawVectorGlass(ctx, x, baseY - lift, bodyPx, st);
          ctx.restore();
        }

        rects.push({
          x: x - bodyPx * 0.52,
          y: baseY - bodyPx * 1.25,
          w: bodyPx * 1.04,
          h: bodyPx * 1.35,
          kind,
          slot: slots[i] || null,
          cx: x,
        });
      }

      // Markers over glasses: shot-roulette results first, else '?' over a waiting slot
      const shot = visual.shot;
      const markY = baseY - bodyPx * 1.35 + Math.sin(tSec * 4.5) * 1.8;
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        if (shot && shot.values) {
          const who = i === shot.picked ? '你' : i === shot.femmePick ? '她' : '';
          const color = i === shot.picked ? '#F4D38A' : i === shot.femmePick ? '#FF8FC8' : '#A99BA6';
          const text = who ? `${who} ${shot.values[i]}°` : `${shot.values[i]}°`;
          ctx.save();
          ctx.font = 'bold 11px "Microsoft YaHei UI", sans-serif';
          const tw = ctx.measureText(text).width + 10;
          ctx.fillStyle = 'rgba(20, 8, 14, 0.88)';
          ctx.strokeStyle = color;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.roundRect(r.cx - tw / 2, markY - 11, tw, 16, 4);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = color;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(text, r.cx, markY - 3);
          ctx.restore();
        } else if (r.kind === 'waiting') {
          label(ctx, '?', r.cx, markY, '#FFF3D4', 15);
        } else if (r.kind === 'reply') {
          label(ctx, '…', r.cx, markY, '#D7FFF2', 15);
        }
      }

      if (hoverIdx >= 0 && rects[hoverIdx]) drawTooltip(ctx, w, rects[hoverIdx]);
    }

    function hit(x, y) {
      return rects.findIndex((r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h);
    }

    function slotAt(idx) {
      return rects[idx] ? rects[idx].slot : null;
    }

    return { configure, play, shuffle, draw, hit, slotAt };
  }

  root.PetBarGlasses = { createBarGlasses, slotKind };
})(window);

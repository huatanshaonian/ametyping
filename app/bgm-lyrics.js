(function (root) {
  'use strict';

  function createBgmLyrics({ elTracks, elTime, fmtTime, ncmInvoke, showToast, getStatus, getLastTrack, isLyricTabActive }) {
    let lyricKey = '';
    let lyricData = null;
    let loading = false;
    let activeIdx = -1;
    let manualUntil = 0;
    const clock = { key: '', baseMs: 0, running: false, startedAt: 0 };

    const clockMsNow = () => Math.max(0, clock.baseMs + (clock.running ? (Date.now() - clock.startedAt) : 0));

    function resetClock(key, running = true, baseMs = 0) {
      clock.key = key || '';
      clock.baseMs = Math.max(0, Math.round(baseMs));
      clock.running = Boolean(running);
      clock.startedAt = Date.now();
    }

    function nudgeClock(deltaMs) {
      clock.baseMs = Math.max(0, clockMsNow() + deltaMs);
      clock.startedAt = Date.now();
      syncHighlight(true);
    }

    function syncFromStatus(st) {
      if (!st || st.backend !== 'win-client') return;
      const tr = st.track;
      const key = tr && tr.title ? `${tr.title}|${tr.artist || ''}` : '';
      const playing = Boolean(st.playing);
      if (key && key !== clock.key) {
        resetClock(key, playing, 0);
        if (isLyricTabActive()) load(tr, false);
      } else if (playing !== clock.running) {
        clock.baseMs = clockMsNow();
        clock.running = playing;
        clock.startedAt = Date.now();
      }
    }

    async function load(track, force = false, onRendered = null) {
      const st = getStatus();
      const tr = track || (st && st.track) || getLastTrack();
      const key = tr ? `${tr.encryptedId || ''}|${tr.title || tr.name || ''}|${tr.artist || ''}` : '';
      if (!tr || (!tr.encryptedId && !tr.title && !tr.name)) {
        lyricKey = '';
        lyricData = null;
        if (typeof onRendered === 'function') onRendered();
        return;
      }
      if (!force && key === lyricKey && lyricData) {
        if (typeof onRendered === 'function') onRendered();
        return;
      }
      lyricKey = key;
      loading = true;
      activeIdx = -1;
      if (typeof onRendered === 'function') onRendered();
      const r = await ncmInvoke({ op: 'lyric', track: tr });
      loading = false;
      lyricData = r && r.ok ? r : { ok: false, lines: [], msg: (r && r.msg) || '暂无歌词' };
      if (typeof onRendered === 'function') onRendered();
    }

    function render() {
      const bar = document.createElement('div');
      bar.className = 'lrc-bar';
      bar.innerHTML = `<span id="lrc-clk" class="lrc-clk">${fmtTime(clockMsNow() / 1000)}</span><button id="lrc-m1" class="qbtn" type="button" title="歌词慢1秒">-1s</button><button id="lrc-p1" class="qbtn" type="button" title="歌词快1秒">+1s</button><button id="lrc-z" class="qbtn" type="button" title="重置计时到 0:00">0:00</button><span class="lrc-hint">点歌词跳转对齐</span>`;
      elTracks.appendChild(bar);
      bar.querySelector('#lrc-m1').addEventListener('click', () => nudgeClock(-1000));
      bar.querySelector('#lrc-p1').addEventListener('click', () => nudgeClock(1000));
      bar.querySelector('#lrc-z').addEventListener('click', () => { resetClock(clock.key, clock.running, 0); syncHighlight(true); });

      if (loading) { elTracks.insertAdjacentHTML('beforeend', '<div class="ncm-empty">正在读取歌词…</div>'); return; }
      if (!lyricData || !lyricData.ok) { elTracks.insertAdjacentHTML('beforeend', `<div class="ncm-empty">${(lyricData && lyricData.msg) || '请先播放一首网易云歌曲'}</div>`); return; }
      if (!lyricData.lines || !lyricData.lines.length) {
        const plainHtml = lyricData.plain ? lyricData.plain.replace(/</g, '&lt;').replace(/\n/g, '<br>') : '纯音乐 / 暂无滚动歌词';
        elTracks.insertAdjacentHTML('beforeend', `<div class="ncm-empty">${plainHtml}</div>`);
        return;
      }
      const list = document.createElement('div');
      list.className = 'lrc-list';
      lyricData.lines.forEach((ln, idx) => {
        const row = document.createElement('div');
        row.className = 'lrc-line';
        row.dataset.idx = String(idx);
        const main = document.createElement('div');
        main.textContent = ln.text;
        row.appendChild(main);
        if (ln.trans) {
          const sub = document.createElement('div');
          sub.className = 'lrc-trans';
          sub.textContent = ln.trans;
          row.appendChild(sub);
        }
        row.addEventListener('click', async () => {
          const sec = Math.max(0, Math.floor(ln.timeMs / 1000));
          resetClock(clock.key, true, ln.timeMs);
          manualUntil = 0;
          syncHighlight(true);
          const r = await ncmInvoke({ op: 'control', cmd: 'seek', value: sec });
          showToast(r.ok ? `已对齐至 ${fmtTime(sec)}` : (r.msg || '跳转失败'));
        });
        list.appendChild(row);
      });
      elTracks.appendChild(list);
      activeIdx = -1;
      syncHighlight(true);
    }

    function syncHighlight(forceScroll = false) {
      const st = getStatus();
      const ms = clockMsNow();
      if (st && st.backend === 'win-client' && clock.key) {
        elTime.textContent = st.playing ? `${fmtTime(ms / 1000)} · 播放中` : `${fmtTime(ms / 1000)} · 已暂停`;
      }
      if (!isLyricTabActive() || !lyricData || !Array.isArray(lyricData.lines) || !lyricData.lines.length) return;
      const clk = document.getElementById('lrc-clk');
      if (clk) clk.textContent = fmtTime(ms / 1000);
      let active = 0;
      for (let i = 0; i < lyricData.lines.length; i++) {
        if (lyricData.lines[i].timeMs <= ms + 250) active = i;
        else break;
      }
      if (active === activeIdx && !forceScroll) return;
      const prev = elTracks.querySelector('.lrc-line.on');
      if (prev) prev.classList.remove('on');
      const cur = elTracks.querySelector(`.lrc-line[data-idx="${active}"]`);
      if (cur) {
        cur.classList.add('on');
        if (forceScroll || Date.now() >= manualUntil) cur.scrollIntoView({ block: 'center', behavior: forceScroll ? 'auto' : 'smooth' });
      }
      activeIdx = active;
    }

    function setDemo(data, clockMs = 22500) {
      lyricData = data;
      lyricKey = 'demo';
      loading = false;
      resetClock('demo', true, clockMs);
    }

    elTracks.addEventListener('wheel', () => { if (isLyricTabActive()) manualUntil = Date.now() + 4500; }, { passive: true });

    return {
      clock,
      clockMsNow,
      resetClock,
      nudgeClock,
      syncFromStatus,
      load,
      render,
      syncHighlight,
      setDemo,
      hasClockKey: () => Boolean(clock.key),
    };
  }

  root.createBgmLyrics = createBgmLyrics;
})(window);

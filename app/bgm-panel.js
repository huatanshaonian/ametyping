(function () {
  'use strict';

  const GROUP_LABEL = {
    bar: '吧台氛围',
    battle: '对酌乐章',
    story: '秘闻终幕',
  };
  const LOOP_LABEL = {
    list: '顺序',
    one: '单曲',
    shuffle: '随机',
  };

  const $ = (id) => document.getElementById(id);
  const elDisc = $('disc');
  const elTitle = $('np-title');
  const elGrp = $('np-grp');
  const elTime = $('np-time');
  const elFill = $('prog-fill');
  const elProgRow = $('prog-row');
  const elLoop = $('btn-loop');
  const elPlay = $('btn-play');
  const elPrev = $('btn-prev');
  const elNext = $('btn-next');
  const elVol = $('vol');
  const elVolLbl = $('vol-lbl');
  const elSrcPill = $('src-pill');
  const elPetMute = $('btn-pet-mute');
  const elClose = $('btn-close');
  const elTracks = $('tracks');
  const elTitlebar = $('title');
  const tabEls = [...document.querySelectorAll('#tabs .tab')];

  let state = null;
  let activeGroup = 'all';
  let lastTrackKey = '';
  let lastRenderedIds = '';

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function renderTrackList() {
    if (!state) return;
    const all = state.tracks || [];
    const curId = state.track ? state.track.id : '';
    const counts = { all: all.length, bar: 0, battle: 0, story: 0 };
    for (const t of all) {
      if (counts[t.group] !== undefined) counts[t.group] += 1;
    }
    for (const tab of tabEls) {
      const g = tab.dataset.g;
      const base = g === 'all' ? '全部' : g === 'bar' ? '吧台' : g === 'battle' ? '对酌' : '秘闻';
      tab.textContent = `${base}(${counts[g] ?? 0})`;
      tab.classList.toggle('on', g === activeGroup);
    }

    const visible = activeGroup === 'all' ? all : all.filter((t) => t.group === activeGroup);
    const sig = `${activeGroup}|${curId}|${state.playing ? 1 : 0}|${visible.length}`;
    if (sig === lastRenderedIds) return;
    lastRenderedIds = sig;

    elTracks.innerHTML = '';
    visible.forEach((t, i) => {
      const row = document.createElement('div');
      const isCur = t.id === curId;
      row.className = 'tr' + (isCur ? ' active' : '');
      const idx = document.createElement('span');
      idx.className = 'tr-idx';
      idx.textContent = isCur && state.playing ? '♪' : String(i + 1).padStart(2, '0');
      const name = document.createElement('span');
      name.className = 'tr-name';
      name.textContent = t.title;
      const dur = document.createElement('span');
      dur.className = 'tr-dur';
      dur.textContent = fmtTime((t.durationMs || 0) / 1000);
      row.append(idx, name, dur);
      row.addEventListener('click', () => {
        if (window.bgmApi) window.bgmApi.cmd('play', { trackId: t.id });
      });
      elTracks.appendChild(row);
    });
  }

  function applyState(s) {
    if (!s) return;
    state = s;
    const tr = s.track;
    elTitle.textContent = tr ? tr.title : '未载入原声唱片';
    elGrp.textContent = tr ? (GROUP_LABEL[tr.group] || '原声') : '离线';
    const PLAY_SVG = '<svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor"><polygon points="3,1.8 10.5,6 3,10.2"/></svg>';
    const PAUSE_SVG = '<svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor"><rect x="2.2" y="2" width="2.6" height="8"/><rect x="7.2" y="2" width="2.6" height="8"/></svg>';
    elDisc.classList.toggle('spin', !!s.playing);
    elPlay.innerHTML = s.playing ? PAUSE_SVG : PLAY_SVG;
    elLoop.textContent = LOOP_LABEL[s.loopMode] || '顺序';

    const srcList = s.sources || [];
    const src = srcList.find((x) => x.id === s.sourceId);
    const arrow = srcList.length > 1 ? ' ▾' : '';
    elSrcPill.textContent = src ? `${src.label}·${src.count}${arrow}` : '游戏原声';
    elSrcPill.title = srcList.length > 1
      ? `点击切换音源（当前：${src ? src.label : ''}，共 ${srcList.length} 个音源）`
      : '当前音源';

    const dur = Math.max(0, Number(s.durationSec) || 0);
    const cur = Math.max(0, Math.min(dur || 1e9, Number(s.currentSec) || 0));
    elTime.textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;
    elFill.style.width = dur > 0 ? `${Math.max(0, Math.min(100, (cur / dur) * 100)).toFixed(2)}%` : '0%';

    const volPct = Math.round(Math.max(0, Math.min(1, Number(s.volume ?? 0.35))) * 100);
    if (document.activeElement !== elVol) elVol.value = String(volPct);
    elVolLbl.textContent = `${volPct}%`;

    const petMuted = !!s.petMuted;
    elPetMute.textContent = petMuted ? '桌宠音:静' : '桌宠音:开';
    elPetMute.classList.toggle('muted', petMuted);

    const tk = tr ? tr.id : '';
    if (tk !== lastTrackKey) {
      lastTrackKey = tk;
      lastRenderedIds = '';
    }
    renderTrackList();
  }

  elPlay.addEventListener('click', () => window.bgmApi && window.bgmApi.cmd('toggle'));
  elPrev.addEventListener('click', () => window.bgmApi && window.bgmApi.cmd('prev'));
  elNext.addEventListener('click', () => window.bgmApi && window.bgmApi.cmd('next'));
  elLoop.addEventListener('click', () => window.bgmApi && window.bgmApi.cmd('cycleLoop'));
  elVol.addEventListener('input', () => {
    const pct = Number(elVol.value) || 0;
    elVolLbl.textContent = `${pct}%`;
    if (window.bgmApi) window.bgmApi.cmd('volume', { volume: pct / 100 });
  });
  elProgRow.addEventListener('click', (e) => {
    if (!state || !state.durationSec) return;
    const rect = elProgRow.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    if (window.bgmApi) window.bgmApi.cmd('seek', { sec: ratio * state.durationSec });
  });
  elPetMute.addEventListener('click', () => window.bgmApi && window.bgmApi.togglePetMute());
  elSrcPill.addEventListener('click', () => window.bgmApi && window.bgmApi.cmd('cycleSource'));
  elClose.addEventListener('click', () => window.bgmApi && window.bgmApi.close());

  for (const tab of tabEls) {
    tab.addEventListener('click', () => {
      activeGroup = tab.dataset.g;
      lastRenderedIds = '';
      renderTrackList();
    });
  }

  // Titlebar drag
  let dragging = false;
  elTitlebar.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button')) return;
    dragging = true;
    elTitlebar.setPointerCapture(e.pointerId);
    if (window.bgmApi) window.bgmApi.dragStart();
  });
  elTitlebar.addEventListener('pointermove', () => {
    if (dragging && window.bgmApi) window.bgmApi.dragMove();
  });
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    if (window.bgmApi) window.bgmApi.dragEnd();
  };
  elTitlebar.addEventListener('pointerup', endDrag);
  elTitlebar.addEventListener('pointercancel', endDrag);

  if (window.bgmApi) {
    window.bgmApi.onState(applyState);
  }
  window.__bgmApplyState = applyState;
})();

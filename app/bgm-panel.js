(function () {
  'use strict';

  const GROUP_LABEL = { bar: '吧台氛围', battle: '对酌乐章', story: '秘闻终幕' };
  const LOOP_LABEL = { list: '顺序', one: '单曲', shuffle: '随机' };
  const NCM_MODES = ['cycle', 'single', 'random', 'order'];
  const NCM_MODE_LABEL = { cycle: '循环', single: '单曲', random: '随机', order: '顺序' };
  const PLAY_SVG = '<svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor"><polygon points="3,1.8 10.5,6 3,10.2"/></svg>';
  const PAUSE_SVG = '<svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor"><rect x="2.2" y="2" width="2.6" height="8"/><rect x="7.2" y="2" width="2.6" height="8"/></svg>';
  const QUEUE_NEXT_SVG = '<svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor"><rect x="1.2" y="2" width="6.2" height="1.3"/><rect x="1.2" y="5.1" width="4.4" height="1.3"/><rect x="1.2" y="8.2" width="4.4" height="1.3"/><polygon points="7.1,5.2 11,7.5 7.1,9.8"/></svg>';
  const HEART_OUTLINE_SVG = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M8 13.7S2 9.8 2 5.6A3.3 3.3 0 0 1 8 3.8a3.3 3.3 0 0 1 6 1.8c0 4.2-6 8.1-6 8.1z"/></svg>';
  const HEART_FILLED_SVG = '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M8 14S1.8 9.9 1.8 5.6A3.4 3.4 0 0 1 8 3.6a3.4 3.4 0 0 1 6.2 2C14.2 9.9 8 14 8 14z"/></svg>';

  function applyHeartBtn(btn, liked) {
    if (!btn) return;
    const on = Boolean(liked);
    btn.innerHTML = on ? HEART_FILLED_SVG : HEART_OUTLINE_SVG;
    btn.classList.toggle('liked', on);
    btn.title = on ? '已红心收藏（点击取消）' : '点击红心收藏';
  }

  const $ = (id) => document.getElementById(id);
  const elDisc = $('disc');
  const elCover = $('np-cover');
  const elTitle = $('np-title');
  const elGrp = $('np-grp');
  const elTime = $('np-time');
  const elFill = $('prog-fill');
  const elProgRow = $('prog-row');
  const elQuickRow = $('ncm-quick-row');
  const elSeekBack = $('btn-seek-back');
  const elSeekFwd = $('btn-seek-fwd');
  const elDailyAll = $('btn-daily-all');
  const elClearQ = $('btn-clear-q');
  const elLoop = $('btn-loop');
  const elPlay = $('btn-play');
  const elPrev = $('btn-prev');
  const elNext = $('btn-next');
  const elLikeNow = $('btn-like-now');
  const elVol = $('vol');
  const elVolLbl = $('vol-lbl');
  const elSrcPill = $('src-pill');
  const elNcmPill = $('ncm-pill');
  const elNcmRefresh = $('ncm-refresh');
  const elAlbumFrame = $('btn-album-frame');
  const elPetMute = $('btn-pet-mute');
  const elClose = $('btn-close');
  const elTracks = $('tracks');
  const elTitlebar = $('title');
  const elTabs = $('tabs');
  const elSearchBar = $('ncm-search-bar');
  const elSearchTypes = $('ncm-search-types');
  const elSearchInp = $('ncm-search-inp');
  const elSearchGo = $('ncm-search-go');
  const elSubbar = $('ncm-subbar');
  const elSubTitle = $('ncm-subbar-title');
  const elBack = $('ncm-back');
  const elPlayPl = $('ncm-play-pl');
  const elDlPl = $('ncm-dl-pl');
  const elToast = $('ncm-toast');
  const elPlPicker = $('pl-picker');
  const elPlPickerList = $('pl-picker-list');
  const elPlPickerClose = $('pl-picker-close');

  let mode = 'ncm'; // 'local' | 'ncm' (default to NetEase Cloud Music)
  let state = null;
  let activeGroup = 'all';
  let lastTrackKey = '';
  let lastRenderedIds = '';

  // NetEase Cloud Music UI state
  let ncmTab = 'daily'; // daily | recPl | myPl | search | lyric
  let ncmSearchType = 'song'; // song | playlist | album
  let ncmAlbums = [];
  let ncmStatus = null;
  let ncmLoading = false;
  let ncmTracks = [];
  let ncmPlaylists = [];
  let ncmMyPlaylists = [];
  let ncmOpenPlaylist = null;
  let ncmPickerTrack = null;
  let ncmLastTrack = null;
  let ncmPlayMode = 'cycle';
  let ncmPollTimer = null;
  let toastTimer = null;
  const lyrics = window.createBgmLyrics({
    elTracks, elTime, fmtTime, ncmInvoke, showToast,
    getStatus: () => ncmStatus,
    getLastTrack: () => ncmLastTrack,
    isLyricTabActive: () => mode === 'ncm' && ncmTab === 'lyric' && !ncmOpenPlaylist,
  });

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }

  function showToast(msg) {
    if (!msg) return;
    elToast.textContent = String(msg);
    elToast.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => elToast.classList.remove('show'), 3200);
  }

  async function ncmInvoke(req) {
    if (!window.bgmApi || !window.bgmApi.ncmCall) {
      return { ok: false, msg: '当前预览环境未连接网易云 CLI' };
    }
    return window.bgmApi.ncmCall(req);
  }

  function renderTabs() {
    elTabs.innerHTML = '';
    const defs = mode === 'local'
      ? [['all', '全部'], ['bar', '吧台'], ['battle', '对酌'], ['story', '秘闻']]
      : [['daily', '日推'], ['recPl', '推荐歌单'], ['myPl', '我的歌单'], ['search', '搜索'], ['lyric', '歌词']];
    const counts = { all: 0, bar: 0, battle: 0, story: 0 };
    if (mode === 'local' && state && Array.isArray(state.tracks)) {
      counts.all = state.tracks.length;
      for (const t of state.tracks) if (counts[t.group] !== undefined) counts[t.group] += 1;
    }
    for (const [key, label] of defs) {
      const b = document.createElement('button');
      b.className = 'tab' + ((mode === 'local' ? activeGroup === key : ncmTab === key) ? ' on' : '');
      b.textContent = mode === 'local' ? `${label}(${counts[key] ?? 0})` : label;
      b.addEventListener('click', () => {
        if (mode === 'local') {
          activeGroup = key;
          lastRenderedIds = '';
          renderLocalTrackList();
        } else {
          elPlPicker.classList.remove('show');
          ncmTab = key;
          ncmOpenPlaylist = null;
          loadNcmTab();
        }
      });
      elTabs.appendChild(b);
    }
  }

  function renderLocalTrackList() {
    if (mode !== 'local' || !state) return;
    renderTabs();
    const all = state.tracks || [];
    const curId = state.track ? state.track.id : '';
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
      row.addEventListener('click', () => window.bgmApi && window.bgmApi.cmd('play', { trackId: t.id }));
      elTracks.appendChild(row);
    });
  }

  function setNowCover(rawUrl) {
    if (!elCover) return;
    const clean = String(rawUrl || '').trim();
    if (!clean) {
      elCover.classList.remove('show');
      if (elCover.dataset.src) { elCover.dataset.src = ''; elCover.removeAttribute('src'); }
      return;
    }
    const thumb = clean.includes('?') ? clean : `${clean}?param=120y120`;
    if (elCover.dataset.src !== thumb) {
      elCover.dataset.src = thumb;
      elCover.src = thumb;
    }
    elCover.classList.add('show');
  }
  if (elCover) {
    elCover.addEventListener('error', () => { elCover.classList.remove('show'); });
  }

  function applyLocalNowPlaying(s) {
    setNowCover('');
    const tr = s.track;
    elTitle.textContent = tr ? tr.title : '未载入原声唱片';
    elGrp.textContent = tr ? (GROUP_LABEL[tr.group] || '原声') : '离线';
    elDisc.classList.toggle('spin', !!s.playing);
    elPlay.innerHTML = s.playing ? PAUSE_SVG : PLAY_SVG;
    elLoop.style.display = '';
    elLikeNow.style.display = 'none';
    elProgRow.style.display = '';
    if (elQuickRow) elQuickRow.classList.remove('show');
    elLoop.textContent = LOOP_LABEL[s.loopMode] || '顺序';
    const dur = Math.max(0, Number(s.durationSec) || 0);
    const cur = Math.max(0, Math.min(dur || 1e9, Number(s.currentSec) || 0));
    elTime.textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;
    elFill.style.width = dur > 0 ? `${Math.max(0, Math.min(100, (cur / dur) * 100)).toFixed(2)}%` : '0%';
    const volPct = Math.round(Math.max(0, Math.min(1, Number(s.volume ?? 0.35))) * 100);
    elVol.disabled = false;
    elVol.title = '音量';
    if (document.activeElement !== elVol) elVol.value = String(volPct);
    elVolLbl.textContent = `${volPct}%`;
  }

  function applyNcmNowPlaying() {
    const st = ncmStatus;
    const tr = st && st.track;
    const isWinClient = Boolean(st && st.backend === 'win-client');
    if (st && st.playMode && NCM_MODE_LABEL[st.playMode]) ncmPlayMode = st.playMode;
    elTitle.textContent = tr && tr.title ? tr.title : (st && st.loggedIn ? '网易云 · 待机中' : '网易云 · 待登录');
    elGrp.textContent = tr && tr.artist ? tr.artist.slice(0, 14) : (st && st.loggedIn ? '网易云音乐' : '未登录');
    elDisc.classList.toggle('spin', Boolean(st && st.playing));
    elPlay.innerHTML = st && st.playing ? PAUSE_SVG : PLAY_SVG;
    elLoop.style.display = isWinClient ? '' : 'none';
    elLoop.textContent = NCM_MODE_LABEL[ncmPlayMode] || '循环';
    elLikeNow.style.display = '';
    const matchedRow = tr ? ncmTracks.find((x) => (
      (tr.originalId && String(x.originalId || '') === String(tr.originalId))
      || (tr.title && String(x.name || x.title || '').trim().toLowerCase() === String(tr.title).trim().toLowerCase())
    )) : null;
    const curLiked = Boolean((tr && tr.liked) || (matchedRow && matchedRow.liked));
    applyHeartBtn(elLikeNow, curLiked);
    setNowCover((tr && tr.coverUrl) || (matchedRow && matchedRow.coverUrl) || '');
    const dur = Math.max(0, Number(st && st.durationSec) || 0);
    const cur = Math.max(0, Math.min(dur || 1e9, Number(st && st.positionSec) || 0));
    if (dur > 0) {
      elProgRow.style.display = '';
      if (elQuickRow) elQuickRow.classList.remove('show');
      elTime.textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;
      elFill.style.width = `${Math.max(0, Math.min(100, (cur / dur) * 100)).toFixed(2)}%`;
    } else if (isWinClient) {
      elProgRow.style.display = 'none';
      if (elQuickRow) elQuickRow.classList.add('show');
      if (elDailyAll) elDailyAll.style.display = (ncmTab === 'daily' && !ncmOpenPlaylist) ? '' : 'none';
      const clkStr = lyrics.hasClockKey() ? `${fmtTime(lyrics.clockMsNow() / 1000)} · ` : '';
      elTime.textContent = st.playing ? `${clkStr}播放中` : (tr && tr.title ? `${clkStr}已暂停` : '等待桌面端');
      elFill.style.width = '0%';
    } else {
      elProgRow.style.display = '';
      if (elQuickRow) elQuickRow.classList.remove('show');
      elTime.textContent = '--:-- / --:--';
      elFill.style.width = '0%';
    }
    elVol.disabled = false;
    elVol.title = isWinClient ? '拖动并在松手后设置网易云客户端音量' : '音量';
    if (st && typeof st.volume === 'number' && document.activeElement !== elVol) {
      elVol.value = String(Math.round(st.volume));
      elVolLbl.textContent = `${Math.round(st.volume)}%`;
    }
  }

  function openPlaylistPicker(track) {
    ncmPickerTrack = track;
    elPlPickerList.innerHTML = '';
    const allPls = ncmMyPlaylists.length ? ncmMyPlaylists : ncmPlaylists;
    const pls = allPls.filter((p) => !p.tag || p.tag === 'favorite' || p.tag === 'created');
    if (!pls.length) {
      const empty = document.createElement('div');
      empty.className = 'pl-picker-item';
      empty.textContent = '暂无可用歌单，请先打开「我的歌单」加载';
      elPlPickerList.appendChild(empty);
    } else {
      for (const pl of pls) {
        const it = document.createElement('div');
        it.className = 'pl-picker-item';
        it.textContent = pl.name || '未命名歌单';
        it.addEventListener('click', async () => {
          elPlPicker.classList.remove('show');
          const pid = pl.encryptedId || pl.id;
          const r = await ncmInvoke({ op: 'addToPlaylist', playlistId: pid, track });
          if (r.ok) {
            if (Array.isArray(r.playlists)) ncmMyPlaylists = r.playlists;
            if (ncmOpenPlaylist && (ncmOpenPlaylist.encryptedId || ncmOpenPlaylist.id) === pid && Array.isArray(r.tracks)) {
              ncmTracks = r.tracks;
              renderNcmList();
            }
          }
          showToast(r.msg || (r.ok ? '已加入歌单' : '加入失败'));
        });
        elPlPickerList.appendChild(it);
      }
    }
    elPlPicker.classList.add('show');
  }

  function renderNcmSetupCard(msg) {
    elTracks.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'ncm-empty';
    box.innerHTML = `
      <div style="color:var(--pd-gold);font-weight:600;margin-bottom:6px">网易云 CLI 尚未完成授权</div>
      <div>${msg || '请在终端依次运行以下命令完成一次绑定与扫码：'}</div>
      <div><span class="ncm-code">ncm-cli configure</span></div>
      <div><span class="ncm-code">ncm-cli login</span></div>
      <div style="margin-top:8px"><button id="ncm-retry" class="cbtn play" type="button">刷新状态</button></div>
    `;
    elTracks.appendChild(box);
    const btn = box.querySelector('#ncm-retry');
    if (btn) btn.addEventListener('click', () => refreshNcmStatus(true));
  }

  function renderNcmList() {
    if (mode !== 'ncm') return;
    renderTabs();
    elSearchBar.classList.toggle('show', ncmTab === 'search' && !ncmOpenPlaylist);
    elSubbar.classList.toggle('show', Boolean(ncmOpenPlaylist));
    if (ncmOpenPlaylist) elSubTitle.textContent = ncmOpenPlaylist.name || '歌单曲目';
    applyNcmNowPlaying();

    if (ncmLoading) {
      elTracks.innerHTML = '<div class="ncm-empty">正在读取网易云曲库…</div>';
      return;
    }
    if (ncmStatus && ncmStatus.needSetup) {
      renderNcmSetupCard(ncmStatus.msg);
      return;
    }

    elTracks.innerHTML = '';
    if (ncmTab === 'lyric' && !ncmOpenPlaylist) { lyrics.render(); return; }
    const showingPlaylists = !ncmOpenPlaylist && (ncmTab === 'recPl' || ncmTab === 'myPl' || (ncmTab === 'search' && ncmSearchType === 'playlist'));
    const showingAlbums = !ncmOpenPlaylist && ncmTab === 'search' && ncmSearchType === 'album';
    if (showingAlbums) {
      if (!ncmAlbums.length) {
        elTracks.innerHTML = '<div class="ncm-empty">输入专辑名或歌手按回车搜索</div>';
        return;
      }
      ncmAlbums.forEach((al, i) => {
        const row = document.createElement('div');
        row.className = 'tr';
        const idx = document.createElement('span');
        idx.className = 'tr-idx';
        idx.textContent = String(i + 1).padStart(2, '0');
        const name = document.createElement('span');
        name.className = 'tr-name';
        name.textContent = al.name || '未命名专辑';
        if (al.artist) {
          const sub = document.createElement('span');
          sub.className = 'tr-sub';
          sub.textContent = `- ${al.artist}`;
          name.appendChild(sub);
        }
        const playBtn = document.createElement('button');
        playBtn.className = 'tr-act';
        playBtn.title = '播放整张专辑';
        playBtn.textContent = '▶';
        const dlBtn = document.createElement('button');
        dlBtn.className = 'tr-act';
        dlBtn.title = '在网易云客户端下载该专辑';
        dlBtn.textContent = '↓';
        const playAlbum = async (e) => {
          if (e) e.stopPropagation();
          const r = await ncmInvoke({ op: 'playPlaylist', album: al, type: 'album' });
          showToast(r.msg || (r.ok ? '已开始播放专辑' : '播放失败'));
          setTimeout(() => refreshNcmStatus(false), 1200);
          setTimeout(() => refreshNcmStatus(false), 3800);
        };
        playBtn.addEventListener('click', playAlbum);
        dlBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const r = await ncmInvoke({ op: 'download', playlist: al, type: 'album' });
          showToast(r.msg || (r.ok ? '已开始下载专辑' : '下载失败'));
        });
        row.append(idx, name, playBtn, dlBtn);
        row.addEventListener('click', playAlbum);
        elTracks.appendChild(row);
      });
      return;
    }
    if (showingPlaylists) {
      if (!ncmPlaylists.length) {
        elTracks.innerHTML = `<div class="ncm-empty">${ncmTab === 'search' ? '输入曲风或歌单名按回车搜索（如 英伦摇滚）' : '暂无歌单数据'}</div>`;
        return;
      }
      ncmPlaylists.forEach((pl, i) => {
        const row = document.createElement('div');
        row.className = 'tr';
        const idx = document.createElement('span');
        idx.className = 'tr-idx';
        idx.textContent = String(i + 1).padStart(2, '0');
        const name = document.createElement('span');
        name.className = 'tr-name';
        name.textContent = pl.name || '未命名歌单';
        if (pl.trackCount) {
          const sub = document.createElement('span');
          sub.className = 'tr-sub';
          sub.textContent = `${pl.trackCount}首`;
          name.appendChild(sub);
        }
        const playBtn = document.createElement('button');
        playBtn.className = 'tr-act';
        playBtn.title = '直接播放该歌单';
        playBtn.textContent = '▶';
        playBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const r = await ncmInvoke({ op: 'playPlaylist', playlist: pl });
          showToast(r.msg || (r.ok ? '已开始播放歌单' : '播放失败'));
          setTimeout(() => refreshNcmStatus(false), 1200);
          setTimeout(() => refreshNcmStatus(false), 3800);
        });
        row.append(idx, name, playBtn);
        row.addEventListener('click', async () => {
          ncmOpenPlaylist = pl;
          ncmLoading = true;
          renderNcmList();
          const r = await ncmInvoke({ op: 'playlistTracks', playlist: pl });
          ncmLoading = false;
          ncmTracks = r.ok ? (r.tracks || []) : [];
          if (!r.ok && r.msg) showToast(r.msg);
          renderNcmList();
        });
        elTracks.appendChild(row);
      });
      return;
    }

    if (!ncmTracks.length) {
      elTracks.innerHTML = `<div class="ncm-empty">${ncmTab === 'search' ? '输入歌名或歌手按回车搜索' : '暂无曲目'}</div>`;
      return;
    }
    const curOrig = ncmStatus && ncmStatus.track ? String(ncmStatus.track.originalId || '') : '';
    const curTitle = ncmStatus && ncmStatus.track ? String(ncmStatus.track.title || '').trim().toLowerCase() : '';
    ncmTracks.forEach((t, i) => {
      const row = document.createElement('div');
      const isCur = (curOrig && String(t.originalId || t.id || '') === curOrig)
        || (!curOrig && curTitle && String(t.name || t.title || '').trim().toLowerCase() === curTitle);
      row.className = 'tr' + (isCur ? ' active' : '');
      const idx = document.createElement('span');
      idx.className = 'tr-idx';
      idx.textContent = isCur && ncmStatus && ncmStatus.playing ? '♪' : String(i + 1).padStart(2, '0');
      const name = document.createElement('span');
      name.className = 'tr-name';
      name.textContent = t.name || t.title || '未知曲目';
      if (t.artist) {
        const sub = document.createElement('span');
        sub.className = 'tr-sub';
        sub.textContent = `- ${t.artist}`;
        name.appendChild(sub);
      }
      const btnQueue = document.createElement('button');
      btnQueue.className = 'tr-act';
      btnQueue.title = '下一首播放';
      btnQueue.innerHTML = QUEUE_NEXT_SVG;
      btnQueue.addEventListener('click', async (e) => {
        e.stopPropagation();
        const r = await ncmInvoke({ op: 'queueNext', track: t });
        showToast(r.msg || (r.ok ? '已加入下一首播放' : '插队失败'));
      });
      const btnHeart = document.createElement('button');
      btnHeart.className = 'tr-act heart';
      applyHeartBtn(btnHeart, t.liked);
      btnHeart.addEventListener('click', async (e) => {
        e.stopPropagation();
        const r = await ncmInvoke({ op: 'likeTrack', track: t, dislike: Boolean(t.liked) });
        if (r.ok) {
          t.liked = Boolean(r.liked);
          applyHeartBtn(btnHeart, t.liked);
          if (ncmStatus && ncmStatus.track && (
            (t.originalId && String(ncmStatus.track.originalId || '') === String(t.originalId))
            || (t.name && String(ncmStatus.track.title || '').trim().toLowerCase() === String(t.name).trim().toLowerCase())
          )) {
            ncmStatus.track.liked = t.liked;
            applyHeartBtn(elLikeNow, t.liked);
          }
          if (Array.isArray(r.playlists)) ncmMyPlaylists = r.playlists;
          if (ncmOpenPlaylist && r.favoritePlaylistId && (ncmOpenPlaylist.encryptedId || ncmOpenPlaylist.id) === r.favoritePlaylistId && Array.isArray(r.favoriteTracks)) {
            ncmTracks = r.favoriteTracks;
            renderNcmList();
          }
        }
        showToast(r.msg || (r.ok ? '已更新红心 ♥' : '收藏失败'));
      });
      const btnAdd = document.createElement('button');
      btnAdd.className = 'tr-act';
      btnAdd.title = '加入歌单';
      btnAdd.textContent = '+';
      btnAdd.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!ncmMyPlaylists.length) {
          const mr = await ncmInvoke({ op: 'myPlaylists' });
          if (mr.ok) ncmMyPlaylists = mr.playlists || [];
        }
        openPlaylistPicker(t);
      });
      const btnDl = document.createElement('button');
      btnDl.className = 'tr-act';
      btnDl.title = '在网易云客户端下载';
      btnDl.textContent = '↓';
      btnDl.addEventListener('click', async (e) => {
        e.stopPropagation();
        const r = await ncmInvoke({ op: 'download', track: t, type: 'song' });
        showToast(r.msg || (r.ok ? '已开始下载' : '下载失败'));
      });
      row.append(idx, name, btnQueue, btnHeart, btnAdd, btnDl);
      row.addEventListener('click', async () => {
        ncmLastTrack = t;
        lyrics.resetClock(`${t.name || t.title || ''}|${t.artist || ''}`, true, 0);
        showToast(`正在载入：${t.name || t.title || '歌曲'}…`);
        const r = await ncmInvoke({ op: 'playTrack', track: t });
        showToast(r.msg || (r.ok ? '已开始播放' : '播放失败'));
        setTimeout(() => refreshNcmStatus(false), 1200);
        setTimeout(() => refreshNcmStatus(false), 3800);
      });
      elTracks.appendChild(row);
    });
  }

  async function loadNcmTab(force = false) {
    if (mode !== 'ncm') return;
    if (ncmStatus && ncmStatus.needSetup) { renderNcmList(); return; }
    if (ncmTab === 'search') { renderNcmList(); elSearchInp.focus(); return; }
    if (ncmTab === 'lyric') { await lyrics.load(null, force, () => { if (ncmTab === 'lyric') renderNcmList(); }); return; }
    if (ncmOpenPlaylist) {
      ncmLoading = true;
      renderNcmList();
      const r = await ncmInvoke({ op: 'playlistTracks', playlist: ncmOpenPlaylist, force });
      ncmLoading = false;
      ncmTracks = r.ok ? (r.tracks || []) : [];
      if (!r.ok && r.msg) showToast(r.msg);
      else if (force) showToast('已刷新歌单曲目');
      renderNcmList();
      return;
    }
    ncmLoading = true;
    renderNcmList();
    let r;
    if (ncmTab === 'daily') r = await ncmInvoke({ op: 'daily', force, allowStale: !force });
    else if (ncmTab === 'recPl') r = await ncmInvoke({ op: 'recommendPlaylists', force });
    else r = await ncmInvoke({ op: 'myPlaylists', force });
    ncmLoading = false;
    if (r.needSetup) {
      ncmStatus = r;
    } else if (!r.ok) {
      showToast(r.msg || '加载失败');
    } else if (ncmTab === 'daily') {
      ncmTracks = r.tracks || [];
      if (force) showToast('已刷新今日推荐');
      else if (r.stale) {
        // Show cached daily tracks immediately, then refresh today's list silently in background
        ncmInvoke({ op: 'daily', force: true }).then((fresh) => {
          if (fresh && fresh.ok && Array.isArray(fresh.tracks) && mode === 'ncm' && ncmTab === 'daily' && !ncmOpenPlaylist) {
            ncmTracks = fresh.tracks;
            renderNcmList();
          }
        }).catch(() => {});
      }
    } else {
      ncmPlaylists = r.playlists || [];
      if (ncmTab === 'myPl') ncmMyPlaylists = ncmPlaylists;
      if (force) showToast('已刷新歌单列表');
    }
    renderNcmList();
  }

  async function refreshNcmStatus(reloadTab, { fast = false } = {}) {
    const r = await ncmInvoke({ op: 'status', fast });
    if (r && (r.ok || r.needSetup)) ncmStatus = r;
    lyrics.syncFromStatus(ncmStatus);
    if (mode === 'ncm') {
      applyNcmNowPlaying();
      if (reloadTab) await loadNcmTab();
      else if (r && r.needSetup) renderNcmList();
    }
  }

  function setMode(next) {
    mode = next === 'ncm' ? 'ncm' : 'local';
    elSrcPill.classList.toggle('on', mode === 'local');
    elNcmPill.classList.toggle('on', mode === 'ncm');
    if (elNcmRefresh) elNcmRefresh.style.display = mode === 'ncm' ? '' : 'none';
    elPlPicker.classList.remove('show');
    if (ncmPollTimer) { clearInterval(ncmPollTimer); ncmPollTimer = null; }
    if (mode === 'local') {
      elSearchBar.classList.remove('show');
      elSubbar.classList.remove('show');
      lastRenderedIds = '';
      if (state) { applyLocalNowPlaying(state); renderLocalTrackList(); }
    } else {
      // Render NCM UI synchronously on frame 0 and fetch cached list + instant status in parallel
      renderNcmList();
      loadNcmTab(false);
      refreshNcmStatus(false, { fast: true }).then(() => refreshNcmStatus(false, { fast: false }));
      ncmPollTimer = setInterval(() => refreshNcmStatus(false), 3000);
    }
  }

  function applyState(s) {
    if (!s) return;
    state = s;
    const srcList = s.sources || [];
    const src = srcList.find((x) => x.id === s.sourceId);
    const arrow = srcList.length > 1 ? ' ▾' : '';
    elSrcPill.textContent = src ? `唱片 · ${src.label}·${src.count}${arrow}` : '唱片 · 游戏原声';
    const petMuted = !!s.petMuted;
    elPetMute.textContent = petMuted ? '桌宠音:静' : '桌宠音:开';
    elPetMute.classList.toggle('muted', petMuted);
    if (elAlbumFrame && typeof s.albumFrame === 'boolean') {
      elAlbumFrame.textContent = s.albumFrame ? '画框:开' : '画框:关';
      elAlbumFrame.classList.toggle('muted', !s.albumFrame);
    }

    if (mode !== 'local') return;
    applyLocalNowPlaying(s);
    const tk = s.track ? s.track.id : '';
    if (tk !== lastTrackKey) { lastTrackKey = tk; lastRenderedIds = ''; }
    renderLocalTrackList();
  }

  // Transport bindings (routed by active mode)
  elPlay.addEventListener('click', async () => {
    if (mode === 'local') return window.bgmApi && window.bgmApi.cmd('toggle');
    const cmd = ncmStatus && ncmStatus.playing ? 'pause' : 'resume';
    const r = await ncmInvoke({ op: 'control', cmd });
    if (!r.ok && r.msg) showToast(r.msg);
    setTimeout(() => refreshNcmStatus(false), 500);
    setTimeout(() => refreshNcmStatus(false), 1500);
  });
  elPrev.addEventListener('click', async () => {
    if (mode === 'local') return window.bgmApi && window.bgmApi.cmd('prev');
    lyrics.resetClock('', true, 0);
    const r = await ncmInvoke({ op: 'control', cmd: 'prev' });
    if (!r.ok && r.msg) showToast(r.msg);
    setTimeout(() => refreshNcmStatus(false), 600);
    setTimeout(() => refreshNcmStatus(false), 1600);
  });
  elNext.addEventListener('click', async () => {
    if (mode === 'local') return window.bgmApi && window.bgmApi.cmd('next');
    lyrics.resetClock('', true, 0);
    const r = await ncmInvoke({ op: 'control', cmd: 'next' });
    if (!r.ok && r.msg) showToast(r.msg);
    setTimeout(() => refreshNcmStatus(false), 600);
    setTimeout(() => refreshNcmStatus(false), 1600);
  });
  elLikeNow.addEventListener('click', async () => {
    const curTr = (ncmStatus && ncmStatus.track && (ncmStatus.track.encryptedId || ncmStatus.track.title))
      ? ncmStatus.track
      : ncmLastTrack;
    if (!curTr) return showToast('当前没有正在播放的歌曲');
    const wasLiked = elLikeNow.classList.contains('liked');
    const r = await ncmInvoke({ op: 'likeTrack', track: curTr, dislike: wasLiked });
    if (r.ok) {
      const nextLiked = Boolean(r.liked);
      if (ncmStatus && ncmStatus.track) ncmStatus.track.liked = nextLiked;
      if (ncmLastTrack && ncmLastTrack === curTr) ncmLastTrack.liked = nextLiked;
      applyHeartBtn(elLikeNow, nextLiked);
      for (const row of ncmTracks) {
        if ((curTr.originalId && String(row.originalId || '') === String(curTr.originalId))
          || (curTr.title && String(row.name || row.title || '').trim().toLowerCase() === String(curTr.title).trim().toLowerCase())) {
          row.liked = nextLiked;
        }
      }
      renderNcmList();
    }
    showToast(r.msg || (r.ok ? (wasLiked ? '已取消红心' : '已红心收藏 ♥') : '收藏失败'));
  });
  elLoop.addEventListener('click', async () => {
    if (mode === 'local') return window.bgmApi && window.bgmApi.cmd('cycleLoop');
    const idx = NCM_MODES.indexOf(ncmPlayMode);
    const nextMode = NCM_MODES[(idx + 1) % NCM_MODES.length];
    ncmPlayMode = nextMode;
    elLoop.textContent = NCM_MODE_LABEL[nextMode] || '循环';
    const r = await ncmInvoke({ op: 'control', cmd: 'mode', value: nextMode });
    showToast(r.msg || (r.ok ? `已切换为${NCM_MODE_LABEL[nextMode]}` : '切换模式失败'));
  });
  elVol.addEventListener('input', () => {
    const pct = Number(elVol.value) || 0;
    elVolLbl.textContent = `${pct}%`;
    if (mode === 'local') { if (window.bgmApi) window.bgmApi.cmd('volume', { volume: pct / 100 }); }
    else if (!(ncmStatus && ncmStatus.backend === 'win-client')) ncmInvoke({ op: 'control', cmd: 'volume', value: pct });
  });
  elVol.addEventListener('change', async () => {
    if (mode !== 'ncm' || !(ncmStatus && ncmStatus.backend === 'win-client')) return;
    const pct = Number(elVol.value) || 0;
    const r = await ncmInvoke({ op: 'control', cmd: 'volume', value: pct });
    if (r.msg) showToast(r.msg);
  });
  if (elSeekBack) elSeekBack.addEventListener('click', async () => {
    lyrics.nudgeClock(-15000);
    const r = await ncmInvoke({ op: 'control', cmd: 'seek', value: '-15' });
    if (r.msg) showToast(r.msg);
  });
  if (elSeekFwd) elSeekFwd.addEventListener('click', async () => {
    lyrics.nudgeClock(15000);
    const r = await ncmInvoke({ op: 'control', cmd: 'seek', value: '+15' });
    if (r.msg) showToast(r.msg);
  });
  if (elDailyAll) elDailyAll.addEventListener('click', async () => {
    showToast('正在载入今日推荐连播队列…');
    const r = await ncmInvoke({ op: 'playDailyAll', tracks: ncmTracks });
    showToast(r.msg || (r.ok ? '已开始连播日推' : '连播失败'));
    setTimeout(() => refreshNcmStatus(false), 1200);
    setTimeout(() => refreshNcmStatus(false), 3200);
  });
  if (elClearQ) elClearQ.addEventListener('click', async () => {
    const r = await ncmInvoke({ op: 'control', cmd: 'clearQueue' });
    showToast(r.msg || (r.ok ? '已清空队列' : '清空失败'));
    setTimeout(() => refreshNcmStatus(false), 800);
  });
  elProgRow.addEventListener('click', (e) => {
    const rect = elProgRow.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    if (mode === 'local') {
      if (state && state.durationSec && window.bgmApi) window.bgmApi.cmd('seek', { sec: ratio * state.durationSec });
    } else if (ncmStatus && ncmStatus.durationSec) {
      ncmInvoke({ op: 'control', cmd: 'seek', value: ratio * ncmStatus.durationSec });
    }
  });
  if (elAlbumFrame) elAlbumFrame.addEventListener('click', () => window.bgmApi && window.bgmApi.toggleAlbumFrame && window.bgmApi.toggleAlbumFrame());
  elPetMute.addEventListener('click', () => window.bgmApi && window.bgmApi.togglePetMute());
  if (elDisc && elDisc.parentElement) elDisc.parentElement.addEventListener('click', () => { if (mode === 'ncm') { ncmTab = 'lyric'; ncmOpenPlaylist = null; loadNcmTab(); } });
  setInterval(() => lyrics.syncHighlight(false), 200);
  elSrcPill.addEventListener('click', () => {
    if (mode === 'ncm') setMode('local');
    else if (window.bgmApi) window.bgmApi.cmd('cycleSource');
  });
  elNcmPill.addEventListener('click', () => setMode('ncm'));
  if (elNcmRefresh) elNcmRefresh.addEventListener('click', () => loadNcmTab(true));
  elClose.addEventListener('click', () => window.bgmApi && window.bgmApi.close());
  elBack.addEventListener('click', () => { ncmOpenPlaylist = null; renderNcmList(); });
  elPlayPl.addEventListener('click', async () => {
    if (!ncmOpenPlaylist) return;
    const r = await ncmInvoke({ op: 'playPlaylist', playlist: ncmOpenPlaylist });
    showToast(r.msg || (r.ok ? '已开始播放歌单' : '播放失败'));
    setTimeout(() => refreshNcmStatus(false), 1200);
    setTimeout(() => refreshNcmStatus(false), 3800);
  });
  if (elDlPl) elDlPl.addEventListener('click', async () => {
    if (!ncmOpenPlaylist) return;
    const r = await ncmInvoke({ op: 'download', playlist: ncmOpenPlaylist, type: 'playlist' });
    showToast(r.msg || (r.ok ? '已开始下载歌单' : '下载失败'));
  });
  elPlPickerClose.addEventListener('click', () => elPlPicker.classList.remove('show'));

  async function doSearch() {
    const kw = elSearchInp.value.trim();
    if (!kw) return;
    ncmLoading = true;
    renderNcmList();
    const r = await ncmInvoke({ op: 'search', keyword: kw, searchType: ncmSearchType });
    ncmLoading = false;
    if (r.needSetup) ncmStatus = r;
    else if (!r.ok) showToast(r.msg || '搜索失败');
    else if (ncmSearchType === 'playlist') ncmPlaylists = r.playlists || [];
    else if (ncmSearchType === 'album') ncmAlbums = r.albums || [];
    else ncmTracks = r.tracks || [];
    renderNcmList();
  }
  if (elSearchTypes) {
    elSearchTypes.querySelectorAll('.s-type').forEach((btn) => {
      btn.addEventListener('click', () => {
        ncmSearchType = btn.dataset.st || 'song';
        elSearchTypes.querySelectorAll('.s-type').forEach((b) => b.classList.toggle('on', b === btn));
        renderNcmList();
        if (elSearchInp.value.trim()) doSearch();
      });
    });
  }
  elSearchGo.addEventListener('click', doSearch);
  elSearchInp.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });

  // Titlebar drag
  let dragging = false;
  elTitlebar.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button')) return;
    dragging = true;
    elTitlebar.setPointerCapture(e.pointerId);
    if (window.bgmApi) window.bgmApi.dragStart();
  });
  elTitlebar.addEventListener('pointermove', () => { if (dragging && window.bgmApi) window.bgmApi.dragMove(); });
  const endDrag = () => { if (!dragging) return; dragging = false; if (window.bgmApi) window.bgmApi.dragEnd(); };
  elTitlebar.addEventListener('pointerup', endDrag);
  elTitlebar.addEventListener('pointercancel', endDrag);

  if (window.bgmApi) {
    window.bgmApi.onState(applyState);
    if (window.bgmApi.onShown) {
      window.bgmApi.onShown(() => {
        if (mode === 'ncm') {
          refreshNcmStatus(false, { fast: true }).then(() => refreshNcmStatus(false, { fast: false }));
        }
      });
    }
  }
  setMode('ncm');
  window.__bgmApplyState = applyState;
  window.__bgmSetMode = setMode;
  window.__bgmDemoNcm = (demo) => {
    mode = 'ncm';
    elSrcPill.classList.remove('on');
    elNcmPill.classList.add('on');
    if (elNcmRefresh) elNcmRefresh.style.display = '';
    if (demo.tab) ncmTab = demo.tab;
    if (demo.status) ncmStatus = demo.status;
    if (demo.tracks) ncmTracks = demo.tracks;
    if (demo.playlists) ncmPlaylists = demo.playlists;
    if (demo.albums) ncmAlbums = demo.albums;
    if (demo.searchType) {
      ncmSearchType = demo.searchType;
      if (elSearchTypes) elSearchTypes.querySelectorAll('.s-type').forEach((b) => b.classList.toggle('on', b.dataset.st === ncmSearchType));
    }
    if (demo.searchKeyword && elSearchInp) elSearchInp.value = demo.searchKeyword;
    if (demo.lyric) lyrics.setDemo(demo.lyric, demo.clockMs || 22500);
    ncmOpenPlaylist = demo.openPlaylist || null;
    ncmLoading = false;
    elPlPicker.classList.remove('show');
    renderNcmList();
    if (demo.openPicker) openPlaylistPicker(demo.openPicker);
  };
})();

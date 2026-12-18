(function (root) {
  'use strict';

  /**
   * Thin Desktop Pet Voice Facade for Femme <-> NAS Clippy Omni.
   * No local ASR, no duplicate chat box, no local reminder DB:
   *   - Captures short microphone audio (WebM/Opus) via MediaRecorder
   *   - Sends audio over local agent bridge -> NAS Clippy Voice Router (Gemini Flash + Clippy Omni)
   *   - Executes whitelisted pet_actions (mute, volume, BGM, persona, unload local TTS VRAM)
   *   - Speaks assistant replies in Chinese via local TTS (gracefully falls back to built-in Ogg)
   *   - Speaks NAS-pushed scheduled reminders in Japanese (daily rule) + Chinese bubble subtitle
   */
  function createPetVoiceAssistant({
    sm,
    audio,
    bgm,
    props,
    applyAudio,
    getStateSnapshot,
  }) {
    let phase = 'idle'; // idle | recording | thinking | speaking
    let mode = 'single'; // single (blue spirit, stateless) | chat (emerald crown spirit, multi-turn context)
    let recorder = null;
    let stream = null;
    let chunks = [];
    let autoStopTimer = null;
    let lastConversationId = '';
    let chatHistory = []; // [{ user, assistant }] (only populated while mode === 'chat')
    let reqGen = 0;

    function toggleMode() {
      reqGen += 1;
      audio.stopAll();
      if (phase === 'recording') stopTracks();
      phase = 'idle';
      chatHistory = [];
      lastConversationId = '';
      if (mode === 'single') {
        mode = 'chat';
        sm.showBubble('🟢 对话模式已开启 · 连续记住上下文（右键切回单句）', Date.now(), 3800);
      } else {
        mode = 'single';
        sm.showBubble('🔵 已切回单句模式 · 独立问答不叠加历史', Date.now(), 3200);
      }
      return mode;
    }

    function stopTracks() {
      if (autoStopTimer) { clearTimeout(autoStopTimer); autoStopTimer = null; }
      if (stream) {
        try { stream.getTracks().forEach((t) => t.stop()); } catch {}
        stream = null;
      }
      recorder = null;
      chunks = [];
    }

    function blobToBase64(blob) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => {
          const s = String(reader.result || '');
          const idx = s.indexOf(',');
          resolve(idx >= 0 ? s.slice(idx + 1) : s);
        };
        reader.onerror = () => reject(new Error('音频读取失败'));
        reader.readAsDataURL(blob);
      });
    }

    async function executePetActions(actions) {
      if (!Array.isArray(actions) || !actions.length) return;
      const now = Date.now();
      for (const act of actions) {
        if (!act || typeof act.type !== 'string') continue;
        const t = act.type;
        if (t === 'mute') {
          if (window.pet && window.pet.setMuted) window.pet.setMuted(true);
          else audio.setMuted(true);
        } else if (t === 'unmute') {
          if (window.pet && window.pet.setMuted) window.pet.setMuted(false);
          else audio.setMuted(false);
        } else if (t === 'set_volume') {
          const cur = audio.getVolume ? audio.getVolume() : 0.65;
          const next = typeof act.value === 'number' ? act.value : (cur + (Number(act.delta) || 0));
          audio.setVolume(Math.max(0.05, Math.min(1, next)));
        } else if (t === 'bgm_play' && bgm) {
          bgm.handleCommand({ action: 'play' });
        } else if (t === 'bgm_pause' && bgm) {
          bgm.handleCommand({ action: 'pause' });
        } else if (t === 'bgm_toggle' && bgm) {
          bgm.handleCommand({ action: 'toggle' });
        } else if (t === 'bgm_next' && bgm) {
          bgm.handleCommand({ action: 'next' });
        } else if (t === 'bgm_prev' && bgm) {
          bgm.handleCommand({ action: 'prev' });
        } else if (t === 'bgm_open') {
          if (window.pet && window.pet.toggleBgmPanel) window.pet.toggleBgmPanel();
        } else if (t === 'bgm_volume' && bgm) {
          const st = typeof getStateSnapshot === 'function' ? getStateSnapshot() : {};
          const cur = typeof st.bgmVolume === 'number' ? st.bgmVolume : 0.35;
          const next = typeof act.value === 'number' ? act.value : (cur + (Number(act.delta) || 0));
          bgm.handleCommand({ action: 'volume', payload: { volume: Math.max(0, Math.min(1, next)) } });
        } else if (t === 'set_persona') {
          if (window.pet && window.pet.setPersonaMode) window.pet.setPersonaMode(act.value);
        } else if (t === 'pour_drink') {
          if (props && props.setBottle) props.setBottle('bottle_hellmouth');
          const r = sm.feedDrink('bottle_hellmouth', now);
          if (r && r.audioEvent) applyAudio(r.audioEvent, { syncVoice: false, now });
        } else if (t === 'unload_tts_vram') {
          if (window.pet && window.pet.unloadLocalTts) {
            try { await window.pet.unloadLocalTts(); } catch {}
          }
        } else if (t === 'open_clippy') {
          if (window.pet && window.pet.openWebHash) window.pet.openWebHash('#research');
        } else if (t === 'open_dashboard') {
          if (window.pet && window.pet.openWebHash) window.pet.openWebHash('#dashboard');
        } else if (t.startsWith('ncm_') && window.pet && window.pet.ncmAction) {
          try {
            const nr = await window.pet.ncmAction(act);
            if (nr && !nr.ok && nr.msg) sm.showBubble(nr.msg, Date.now(), 5500);
          } catch {}
        }
      }
    }

    const THINKING_LINES = [
      '🍸 正在偷喝一口味美思顺便想一想…',
      '🐇 正在悄悄问吧台下的小兔子…',
      '🕯️ 正在借着烛火翻小本本…',
      '🔮 正在摇晃魂火占卜答案…',
      '🃏 正在抽一张塔罗牌看看怎么说…',
      '🍷 正在抿着苦艾酒整理思绪…',
      '✨ 正在把你的话酿成微醺回音…',
      '🔔 正在摇铃问后台的小兔子…',
    ];
    let lastThinkingIdx = -1;
    function pickThinkingLine() {
      let idx = Math.floor(Math.random() * THINKING_LINES.length);
      if (idx === lastThinkingIdx && THINKING_LINES.length > 1) {
        idx = (idx + 1) % THINKING_LINES.length;
      }
      lastThinkingIdx = idx;
      return THINKING_LINES[idx];
    }

    async function submitAudioBlob(blob, mimeType) {
      const myGen = ++reqGen;
      const reqMode = mode;
      phase = 'thinking';
      const now = Date.now();
      sm.showBubble(pickThinkingLine(), now, 60000);
      try {
        const audioBase64 = await blobToBase64(blob);
        if (myGen !== reqGen) return;
        const petState = typeof getStateSnapshot === 'function' ? getStateSnapshot() : {};
        const res = await window.pet.sendVoiceToClippy({
          audioBase64,
          mimeType: (mimeType || 'audio/webm').split(';')[0].trim(),
          conversationId: reqMode === 'chat' ? lastConversationId : '',
          history: reqMode === 'chat' ? chatHistory.slice(-12) : [],
          petState,
        });
        if (myGen !== reqGen) return;

        if (!res || !res.ok) {
          phase = 'idle';
          sm.showBubble(`语音助手暂不可用：${(res && res.msg) || '请检查本机 agent 与 NAS 连接'}`, Date.now(), 6000);
          return;
        }

        if (reqMode === 'chat' && mode === 'chat') {
          if (res.conversation && res.conversation.id) {
            lastConversationId = res.conversation.id;
          }
          const uText = String(res.transcript || '').trim();
          const aText = String(res.spokenZh || res.bubbleText || '').trim();
          if (uText || aText) {
            chatHistory.push({ user: uText, assistant: aText });
            if (chatHistory.length > 12) chatHistory.splice(0, chatHistory.length - 12);
          }
        }

        // Execute whitelisted pet facade actions (unless unload_tts_vram should happen AFTER speaking!)
        const actions = Array.isArray(res.petActions) ? res.petActions : [];
        const preActions = actions.filter((a) => a && a.type !== 'unload_tts_vram');
        const postUnload = actions.some((a) => a && a.type === 'unload_tts_vram');
        await executePetActions(preActions);

        const bubble = String(res.bubbleText || res.spokenZh || '').trim();
        const hint = res.route === 'clippy_omni' && res.conversation ? ' [已同步至 Clippy]' : '';
        const spoken = String(res.spokenZh || '').trim();
        const emotion = res.emotion || 'chat';
        let playedTts = false;
        let bubbleShown = false;

        const showFullBubble = () => {
          if (!bubble || myGen !== reqGen) return;
          bubbleShown = true;
          sm.showBubble(bubble + hint, Date.now(), Math.max(5500, Math.min(14000, bubble.length * 180)));
        };

        if (spoken) {
          const st = typeof getStateSnapshot === 'function' ? getStateSnapshot() : {};
          playedTts = await audio.speak({
            text: spoken,
            lang: 'zh',
            mode: 'assistant',
            emotion,
            drunkTier: st.drunkTier || '',
            onSegmentStart: ({ totalSegments, isLast, text: segText, durationMs }) => {
              if (myGen !== reqGen) return;
              phase = 'speaking';
              if (bgm && typeof bgm.duck === 'function') {
                bgm.duck(Math.max(1800, (durationMs || 2400) + 500));
              }
              if (!bubble) return;
              bubbleShown = true;
              const useClauseSync = totalSegments > 1 && bubble === spoken && segText;
              const display = useClauseSync ? (segText + (isLast ? hint : '')) : (bubble + hint);
              const holdMs = isLast
                ? Math.max(4200, (durationMs || 3000) + 2200)
                : Math.max(2600, (durationMs || 2500) + 1800);
              sm.showBubble(display, Date.now(), holdMs);
            },
          });
          if (myGen !== reqGen) return;
        }

        if (!bubbleShown && bubble) {
          showFullBubble();
        }
        if (postUnload) {
          await executePetActions([{ type: 'unload_tts_vram' }]);
        }
        if (!playedTts) {
          applyAudio(emotion, { syncVoice: false, now: Date.now() });
        }
        if (myGen === reqGen) phase = 'idle';
      } catch (e) {
        if (myGen === reqGen) {
          phase = 'idle';
          sm.showBubble(`语音请求出错：${(e && e.message) || '未知错误'}`, Date.now(), 6000);
        }
      }
    }

    async function startRecording() {
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function' || typeof MediaRecorder === 'undefined') {
        sm.showBubble('当前环境不支持麦克风录音', Date.now(), 4000);
        return;
      }
      audio.stopAll();
      phase = 'recording';
      sm.showBubble('🎙️ 正在打开麦克风…', Date.now(), 6000);
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
        if (phase !== 'recording') { stopTracks(); return; }
        const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
          ? 'audio/webm;codecs=opus'
          : (MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : '');
        recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
        chunks = [];
        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunks.push(ev.data);
        };
        recorder.onstop = () => {
          const blob = new Blob(chunks, { type: (recorder && recorder.mimeType) || mimeType || 'audio/webm' });
          const mt = (recorder && recorder.mimeType) || mimeType || 'audio/webm';
          stopTracks();
          if (blob.size < 400) {
            phase = 'idle';
            sm.showBubble('没听清声音哦，再靠近一点试试？', Date.now(), 3200);
            return;
          }
          submitAudioBlob(blob, mt);
        };
        recorder.start(250);
        sm.showBubble('🎙️ 正在听你说…（再点魂火或按快捷键发送）', Date.now(), 26000);
        autoStopTimer = setTimeout(() => {
          if (phase === 'recording' && recorder && recorder.state === 'recording') {
            try { recorder.stop(); } catch {}
          }
        }, 25000);
      } catch (e) {
        stopTracks();
        phase = 'idle';
        sm.showBubble(`无法打开麦克风：${(e && e.message) || '请检查录音权限'}`, Date.now(), 5000);
      }
    }

    function toggleRecording() {
      if (phase === 'recording') {
        if (recorder && recorder.state === 'recording') {
          try { recorder.stop(); } catch {}
        } else {
          // Cancelled while microphone was still opening
          stopTracks();
          phase = 'idle';
          sm.showBubble('已取消录音。', Date.now(), 2000);
        }
        return;
      }
      if (phase === 'thinking' || phase === 'speaking') {
        // Interrupt current speech / pending turn immediately
        reqGen += 1;
        audio.stopAll();
        phase = 'idle';
        sm.showBubble('好的，先停下啦。', Date.now(), 2000);
        return;
      }
      startRecording();
    }

    async function handleReminder(rem) {
      if (!rem || typeof rem.text !== 'string') return;
      const now = Date.now();
      sm.showBubble(`⏰ 提醒：${rem.text}`, now, 14000);
      // Daily reminders speak Japanese via local v4 TTS (if available), falling back to native Ogg
      let played = false;
      if (rem.jaSpeak) {
        played = await audio.speak({
          text: rem.jaSpeak,
          lang: 'ja',
          mode: 'daily',
          emotion: 'proposal',
        });
      }
      if (!played) {
        applyAudio('proposal', { syncVoice: false, now });
      }
    }

    return {
      toggleRecording,
      toggleMode,
      executePetActions,
      handleReminder,
      getPhase: () => phase,
      getMode: () => mode,
      getTurnCount: () => chatHistory.length,
      getLastConversationId: () => lastConversationId,
    };
  }

  root.PetVoiceAssistant = { createPetVoiceAssistant };
})(window);

// Unified Voice Gateway for Desktop Femme Pet <-> NAS Clippy Omni Brain.
// Uses NAS-hosted Google AI Studio Gemini Flash native audio understanding to:
//   1) Execute whitelisted pet facade actions (mute, volume, BGM, persona, unload local TTS VRAM)
//   2) Schedule/list/cancel persistent NAS-side Clippy reminders
//   3) Forward research/compute/literature/todo/memory questions to Clippy Omni & persist in the shared Clippy conversation
//   4) Handle short in-character companion chat directly
'use strict';
const { runGoogleAi } = require('../ai/google-ai-api');
const { readPureSlot } = require('../ai/pure-api');

const ALLOWED_ACTION_TYPES = new Set([
  'mute',
  'unmute',
  'set_volume',
  'bgm_play',
  'bgm_pause',
  'bgm_toggle',
  'bgm_next',
  'bgm_prev',
  'bgm_open',
  'bgm_volume',
  'set_persona',
  'pour_drink',
  'unload_tts_vram',
  'open_clippy',
  'open_dashboard',
  'ncm_play_query',
  'ncm_daily',
  'ncm_playlist',
  'ncm_like_current',
  'ncm_pause',
  'ncm_resume',
  'ncm_next',
  'ncm_prev',
  'ncm_volume',
  'ncm_mode',
  'ncm_seek',
  'ncm_clear_queue',
]);

const ALLOWED_PERSONAS = new Set(['normal', 'auto', 'yami']);
const ALLOWED_EMOTIONS = new Set(['welcome', 'chat', 'proposal', 'accept', 'reject', 'victory']);
const ALLOWED_ROUTES = new Set(['pet_action', 'reminder', 'clippy_omni', 'chat']);
const ALLOWED_ACTIVITY_CATEGORIES = new Set(['work', 'game', 'relax', 'neutral']);

const CLASSIFY_ACTIVITY_SCHEMA = {
  type: 'object',
  properties: {
    category: {
      type: 'string',
      enum: ['work', 'game', 'relax', 'neutral'],
      description: '进程/窗口活动类别：work=科研/编程/办公/仿真；game=游戏/启动器；relax=影音/聊天/摸鱼；neutral=系统工具/其他',
    },
    label: {
      type: 'string',
      description: '简短中文标签（2-12字）',
    },
  },
  required: ['category', 'label'],
};

const VOICE_ROUTER_SCHEMA = {
  type: 'object',
  properties: {
    transcript: { type: 'string', description: '忠实听写出的用户原话（中文/中英混合）' },
    route: {
      type: 'string',
      enum: ['pet_action', 'reminder', 'clippy_omni', 'chat'],
      description: 'pet_action=控制桌宠自身设置/音乐/显存；reminder=设定/查看/取消定时提醒；clippy_omni=查询科研项目/算力机/作业/文献/记忆/待办/日报或执行系统操作；chat=简短陪聊/常识快问',
    },
    emotion: {
      type: 'string',
      enum: ['welcome', 'chat', 'proposal', 'accept', 'reject', 'victory'],
    },
    spoken_zh: {
      type: 'string',
      description: '以梵熏儿（Femme-Soule，地狱哥特酒吧里的微醺小恶魔看板娘，一律称呼用户为「Darling」）口吻给出的1-2句自然中文口语回复，可自然穿插原作小口癖（如轻笑「嘻嘻」、娇柔语尾「〜」「呢」「哦？」、「全〜部」「好呀〜」「OK！」），适合直接语音朗读，禁止出现Markdown、路径、日文假名或代码符号。route=clippy_omni时可留空或给过渡语。',
    },
    omni_question: {
      type: 'string',
      description: '仅当 route=clippy_omni 时填写整理后的清晰中文问句，供 Clippy Omni 检索作答',
    },
    pet_actions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: [...ALLOWED_ACTION_TYPES],
          },
          value: { type: 'string', description: '可选字符串参数：persona=normal/auto/yami；桌宠音量=0.0-1.0；ncm_volume=0-100整数；ncm_mode=cycle/single/random/order；ncm_seek="+15"/"-15"或秒数' },
          delta: { type: 'number', description: '可选相对音量增减，如 -0.2 或 +0.2' },
          query: { type: 'string', description: '可选网易云关键词（最多100字）：ncm_play_query 填具体歌名或歌手；ncm_playlist 填歌单名或曲风/流派/场景氛围（如“英伦摇滚”“爵士”“我喜欢的音乐”）' },
        },
        required: ['type'],
      },
    },
    reminder: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['none', 'add', 'list', 'cancel'] },
        text: { type: 'string', description: '提醒事项中文内容' },
        ja_speak: { type: 'string', description: '到点提醒时用日语播报的自然台词（称呼ダーリン）' },
        delay_sec: { type: 'integer', description: '距现在多少秒后提醒（例如 25 分钟 = 1500）' },
        cancel_id: { type: 'string', description: '取消提醒时的ID（可留空）' },
      },
      required: ['op'],
    },
  },
  required: ['transcript', 'route', 'emotion', 'spoken_zh'],
};

const VOICE_SYSTEM_PROMPT = [
  '你是「梵熏儿」（Femme-Soule），地狱哥特酒吧里的微醺小恶魔看板娘兼语音前台，与后台全能助手「Clippy 兔子」联动工作。',
  '说话人设与原作口癖：',
  '- 一律称呼用户为「Darling」（不要叫“亲爱的”或“您”）。',
  '- 保持原作慵懒、微醺、满眼都是 Darling 又带点俏皮坏心眼的小恶魔口吻，可自然点缀轻笑「嘻嘻」、拉长波浪音「〜」、娇柔语尾「……呢」「……哦？」「好呀〜」「全〜部」「OK！」等原作小口癖（点到为止、自然流畅，不要生硬堆砌）。',
  '- 你的职责是听懂 Darling 的语音（或文字），并严格输出 JSON 决定路由：',
  '1. 如果用户在控制桌宠自身或网易云音乐：控制桌宠（本地留声机BGM放/停/切歌/开留声机、静音/取消静音、调音量、切黑化或正常模式、倒杯酒、打游戏前释放5080或TTS显存、打开网页看板或Clippy），或者点播/控制网易云音乐（例如“放一首xxx”/“放几首Oasis的歌”/“搜xxx的歌”->ncm_play_query 并把具体歌名或歌手填进 query；“放我的每日推荐”->ncm_daily；“播红心歌单”/“放我喜欢的音乐”/“放xx歌单”以及按曲风/流派/场景氛围点歌如“放点英伦摇滚”/“来点爵士”/“放适合写代码的纯音乐”->ncm_playlist 并把歌单名或曲风/场景关键词填进 query；“收藏这首歌”/“红心这首”->ncm_like_current；“网易云暂停/继续/下一首/上一首”->ncm_pause/ncm_resume/ncm_next/ncm_prev；“网易云音量调到50”->ncm_volume value="50"；“单曲循环/列表循环/随机播放/顺序播放”->ncm_mode value="single"|"cycle"|"random"|"order"；“快进15秒/快退15秒”->ncm_seek value="+15"|"-15"；“清空播放队列”->ncm_clear_queue），一律选 route="pet_action"，在 pet_actions 里填入精准的白名单动作，并给一句简短自然的 spoken_zh。',
  '2. 如果用户在设闹钟/倒计时/定时提醒（例如“25分钟后叫我看仿真结果”“半小时后提醒我睡觉”），选 route="reminder"，reminder.op="add"，算出准确的 delay_sec，并同时给出中文 reminder.text 和一句自然的日语到点播报台词 reminder.ja_speak（日常提醒用日语语音播报，称呼用户为「ダーリン」）。',
  '3. 如果用户在问算力机(dell97/dell211/曙光/Colab)、作业状态、项目进度、论文/Zotero文献、记忆、待办、邮件或日报等需要检索后台数据的问题，选 route="clippy_omni"，在 omni_question 写出清晰问句交给 Clippy Omni 回答。',
  '4. 其余简短陪聊或简单常识问题，选 route="chat"，在 spoken_zh 里以梵熏儿口吻用 1-3 句中文直接回答。',
  '重要：spoken_zh 专门喂给本地中英混合 TTS 朗读，称呼写英文 Darling，绝不能包含日文假名（如ふふ）、Markdown 标记、反引号、URL、文件路径或长列表。',
].join('\n');

function sanitizePetActions(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (out.length >= 6) break;
    if (!item || typeof item !== 'object') continue;
    const type = String(item.type || '').trim();
    if (!ALLOWED_ACTION_TYPES.has(type)) continue;
    const clean = { type };
    if (type === 'set_persona') {
      const p = String(item.value || '').trim().toLowerCase();
      if (!ALLOWED_PERSONAS.has(p)) continue;
      clean.value = p;
    } else if (type === 'set_volume' || type === 'bgm_volume') {
      const v = Number(item.value);
      const d = Number(item.delta);
      if (Number.isFinite(v) && item.value !== '' && item.value !== undefined) {
        clean.value = Math.max(0, Math.min(1, Number(v.toFixed(2))));
      } else if (Number.isFinite(d) && d !== 0) {
        clean.delta = Math.max(-0.5, Math.min(0.5, Number(d.toFixed(2))));
      } else {
        continue;
      }
    } else if (type === 'ncm_play_query') {
      const q = cleanSpokenText(item.query || item.value || '', 100);
      if (!q) continue;
      clean.query = q;
    } else if (type === 'ncm_playlist') {
      const q = cleanSpokenText(item.query || item.value || '', 100);
      if (q) clean.query = q;
    } else if (type === 'ncm_volume') {
      const v = Number(item.value);
      if (!Number.isFinite(v)) continue;
      clean.value = Math.max(0, Math.min(100, Math.round(v)));
    } else if (type === 'ncm_mode') {
      const m = String(item.value || '').trim().toLowerCase();
      if (!['cycle', 'single', 'random', 'order'].includes(m)) continue;
      clean.value = m;
    } else if (type === 'ncm_seek') {
      const rawV = String(item.value || '').trim();
      if (/^[+-]\d+(?:\.\d+)?$/.test(rawV)) clean.value = rawV;
      else if (Number.isFinite(Number(rawV)) && Number(rawV) >= 0) clean.value = Math.round(Number(rawV));
      else continue;
    }
    out.push(clean);
  }
  return out;
}

function cleanSpokenText(text, maxChars = 160) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*#_>~|]+/g, ' ')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

function sanitizeVoiceHistory(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(-12)) {
    if (!item || typeof item !== 'object') continue;
    const user = cleanSpokenText(item.user || '', 180);
    const assistant = cleanSpokenText(item.assistant || '', 180);
    if (user || assistant) out.push({ user, assistant });
  }
  return out;
}

function moodToEmotion(mood) {
  const m = String(mood || '').toLowerCase();
  if (m === 'congratulate') return 'victory';
  if (m === 'alert') return 'proposal';
  if (m === 'thinking' || m === 'writing') return 'chat';
  return 'chat';
}

function pickVoiceGeminiModel(googleKey, dataDir = '') {
  const slot = dataDir ? readPureSlot(dataDir, 'clippyVoice') : { provider: 'auto', model: '' };
  if (slot.provider === 'google' && slot.model) {
    return slot.model;
  }
  const models = googleKey && typeof googleKey.models === 'function' ? googleKey.models() : [];
  const ids = models.map((m) => String((m && m.model) || '')).filter(Boolean);
  const preferred = ids.find((id) => /^gemini-4-neon$/i.test(id))
    || ids.find((id) => /gemini-4-neon/i.test(id))
    || ids.find((id) => /^gemini-3\.8-flash$/i.test(id))
    || ids.find((id) => /^gemini-2\.5-flash$/i.test(id))
    || ids.find((id) => /gemini-2\.5-flash/i.test(id))
    || ids.find((id) => /flash/i.test(id));
  return preferred || 'gemini-4-neon';
}

function createClippyVoice({
  dataDir = '',
  googleKey,
  egress = null,
  directories,
  conversations,
  reminders,
  titleTranslator = null,
  runAi = runGoogleAi,
  now = () => Date.now(),
} = {}) {
  async function handleVoice({
    op = '',
    classify = null,
    titles = null,
    audioBase64 = '',
    mimeType = 'audio/webm',
    text = '',
    conversationId = '',
    history = [],
    machine = '',
    petState = {},
  } = {}) {
    if (String(op || '').trim() === 'translate_titles') {
      if (!titleTranslator) return { ok: true, op: 'translate_titles', map: {} };
      const r = await titleTranslator.translateMany(Array.isArray(titles) ? titles : []);
      return { ok: true, op: 'translate_titles', map: (r && r.map) || {} };
    }
    if (String(op || '').trim() === 'classify_activity') {
      const apiKey = googleKey && typeof googleKey.get === 'function' ? googleKey.get() : '';
      if (!apiKey) {
        throw new Error('NAS 尚未配置 Google AI Studio API Key（请在看板设置中配置后使用语音联动）');
      }
      const spec = classify && typeof classify === 'object' ? classify : {};
      const processName = cleanSpokenText(spec.processName || '', 80);
      const hint = cleanSpokenText(spec.hint || '', 160);
      if (!processName && !hint) {
        return { ok: true, op: 'classify_activity', category: 'neutral', label: '未知活动' };
      }
      const res = await runAi({
        key: apiKey,
        model: 'gemini-2.5-flash',
        effort: 'low',
        system: '你是桌面进程活动分类器。根据进程名和提示快速归类为 work（科研/编程/仿真/办公）、game（游戏/游戏平台）、relax（视频/音乐/聊天/闲逛）或 neutral（系统工具/无法判断），严格输出 JSON。',
        prompt: `processName: ${processName || 'unknown'}\nhint: ${hint || ''}`,
        schema: CLASSIFY_ACTIVITY_SCHEMA,
        egress,
        timeoutMs: 12000,
      });
      const rawCat = String((res && res.category) || '').trim().toLowerCase();
      const category = ALLOWED_ACTIVITY_CATEGORIES.has(rawCat) ? rawCat : 'neutral';
      const label = cleanSpokenText((res && res.label) || '', 24) || processName || '桌面活动';
      return { ok: true, op: 'classify_activity', category, label };
    }

    const cleanAudio = typeof audioBase64 === 'string' ? audioBase64.trim() : '';
    const cleanText = typeof text === 'string' ? text.trim() : '';
    if (!cleanAudio && !cleanText) {
      throw new Error('缺少语音数据或文本输入');
    }
    if (cleanAudio.length > 6 * 1024 * 1024) {
      throw new Error('语音片段过长（上限约 4.5 MB），请分段说话');
    }
    const apiKey = googleKey && typeof googleKey.get === 'function' ? googleKey.get() : '';
    if (!apiKey) {
      throw new Error('NAS 尚未配置 Google AI Studio API Key（请在看板设置中配置后使用语音联动）');
    }

    const nowDate = new Date(now());
    const cleanHistory = sanitizeVoiceHistory(history);
    const stateDesc = petState && typeof petState === 'object'
      ? `当前桌宠状态：静音=${Boolean(petState.petMuted)}，音量=${petState.volume ?? '未知'}，人设=${petState.personaMode || 'auto'}，醉意=${petState.drunk ?? 0}，BGM播放中=${Boolean(petState.bgmPlaying)}。`
      : '';
    const historyBlock = cleanHistory.length
      ? '【连续对话模式 · 近期上下文】（请结合前文理解代词、省略和追问）：\n'
        + cleanHistory.map((h, i) => `第${i + 1}轮 用户：${h.user || '（语音）'}\n第${i + 1}轮 梵梵：${h.assistant || '…'}`).join('\n')
      : '';
    const promptLines = [
      `当前服务器时间：${nowDate.toLocaleString('zh-CN', { hour12: false })}`,
      stateDesc,
      historyBlock,
      cleanText ? `用户说（文本）：${cleanText}` : '请直接听取附带的音频并按要求返回路由 JSON。',
    ].filter(Boolean);

    let model = pickVoiceGeminiModel(googleKey, dataDir);
    let routed;
    try {
      routed = await runAi({
        key: apiKey,
        model,
        effort: 'low',
        system: VOICE_SYSTEM_PROMPT,
        prompt: promptLines.join('\n'),
        schema: VOICE_ROUTER_SCHEMA,
        audio: cleanAudio ? { mimeType, dataBase64: cleanAudio } : null,
        egress,
        timeoutMs: 25000,
      });
    } catch (e) {
      // If selected model rejects audio, times out, or hits 5xx, fall back cleanly to gemini-2.5-flash
      const fallbackModel = 'gemini-2.5-flash';
      const fallbackEligible = e.status === 400
        || e.status === 404
        || (e.status >= 500 && e.status < 600)
        || /timeout|超时|unsupported|not found|audio|mime|ECONNRESET|socket/i.test(String(e.message || ''));
      if (model !== fallbackModel && fallbackEligible) {
        model = fallbackModel;
        routed = await runAi({
          key: apiKey,
          model,
          effort: 'low',
          system: VOICE_SYSTEM_PROMPT,
          prompt: promptLines.join('\n'),
          schema: VOICE_ROUTER_SCHEMA,
          audio: cleanAudio ? { mimeType, dataBase64: cleanAudio } : null,
          egress,
          timeoutMs: 25000,
        });
      } else {
        throw e;
      }
    }

    const transcript = cleanSpokenText(routed.transcript || cleanText, 300);
    const route = ALLOWED_ROUTES.has(routed.route) ? routed.route : 'chat';
    const emotion = ALLOWED_EMOTIONS.has(routed.emotion) ? routed.emotion : 'chat';
    const petActions = sanitizePetActions(routed.pet_actions);

    // 1) Local pet facade actions (mute/volume/BGM/persona/unload VRAM)
    if (route === 'pet_action') {
      const spokenZh = cleanSpokenText(routed.spoken_zh) || '嘻嘻，好呀 Darling，已经按你说的调好啦〜';
      return {
        ok: true,
        model,
        route,
        transcript,
        emotion,
        spokenZh,
        bubbleText: spokenZh,
        petActions,
        conversation: null,
        reminder: null,
      };
    }

    // 2) Persistent NAS Clippy reminders
    if (route === 'reminder' && reminders) {
      const rSpec = routed.reminder && typeof routed.reminder === 'object' ? routed.reminder : {};
      const op = String(rSpec.op || 'add').toLowerCase();
      if (op === 'list') {
        const list = reminders.list({ includeDone: false, limit: 10 });
        const spokenZh = list.length
          ? `Darling，现在有 ${list.length} 条待提醒事项呢，最近一条是：${list[0].text}。`
          : 'Darling，目前没有排期中的定时提醒哦〜';
        return {
          ok: true,
          route,
          transcript,
          emotion: 'chat',
          spokenZh,
          bubbleText: spokenZh,
          petActions,
          reminders: list,
          conversation: null,
          reminder: null,
        };
      }
      if (op === 'cancel') {
        const list = reminders.list({ includeDone: false, limit: 5 });
        const targetId = String(rSpec.cancel_id || '').trim() || (list[0] ? list[0].id : '');
        const cRes = targetId ? reminders.cancel(targetId) : { ok: false, msg: '目前没有待取消的提醒' };
        const spokenZh = cRes.ok
          ? `好啦 Darling，已经帮你取消「${cRes.item.text}」这条提醒了哦。`
          : '现在没有待取消的定时提醒哦，Darling。';
        return {
          ok: true,
          route,
          transcript,
          emotion: cRes.ok ? 'accept' : 'chat',
          spokenZh,
          bubbleText: spokenZh,
          petActions,
          reminder: cRes.item || null,
          conversation: null,
        };
      }
      const delaySec = Number(rSpec.delay_sec) || 0;
      const remText = String(rSpec.text || transcript || '定时提醒').trim();
      if (delaySec >= 5) {
        const created = reminders.add({
          text: remText,
          jaSpeak: String(rSpec.ja_speak || '').trim(),
          delaySec,
          machine,
          source: 'femme-voice',
        });
        const mins = Math.round(delaySec / 60);
        const timeLabel = mins >= 1 ? `${mins} 分钟` : `${delaySec} 秒`;
        const spokenZh = cleanSpokenText(routed.spoken_zh) || `嘻嘻，好呀 Darling，${timeLabel}后我会准时提醒你：${created.text}。`;
        return {
          ok: true,
          route,
          transcript,
          emotion: 'accept',
          spokenZh,
          bubbleText: `${spokenZh}（${new Date(created.dueAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}）`,
          petActions,
          reminder: created,
          conversation: null,
        };
      }
    }

    // 3) Forward business/research/compute questions to Clippy Omni & persist in shared Clippy conversation
    if (route === 'clippy_omni' && directories && typeof directories.askAssistant === 'function') {
      const question = String(routed.omni_question || transcript || cleanText).trim();
      const conv = conversationId && conversations ? conversations.get(conversationId) : null;
      const convHistory = conv ? conversations.historyFor(conv) : [];
      const omniHistory = convHistory.length
        ? convHistory
        : cleanHistory.map((h) => ({ q: h.user, a: h.assistant }));
      const item = await directories.askAssistant({
        question,
        scope: 'omni',
        history: omniHistory,
      });
      const saved = conversations
        ? conversations.appendTurn(conv ? conv.id : '', { q: question, scope: 'omni', project: '', item })
        : null;
      const convSummary = saved && conversations ? conversations.summaryOf(saved) : null;
      const rawHeadline = (item && item.headline) || (item && item.answer) || routed.spoken_zh || '我已经帮你查好了，详细内容在 Clippy 里哦。';
      const spokenZh = cleanSpokenText(rawHeadline, 140) || '已经帮你查好了，点开 Clippy 可以看完整结果哦。';
      return {
        ok: true,
        model,
        route: 'clippy_omni',
        transcript,
        emotion: moodToEmotion(item && item.mood),
        spokenZh,
        bubbleText: spokenZh,
        petActions,
        conversation: convSummary,
        omniHeadline: item && item.headline ? String(item.headline) : '',
        reminder: null,
      };
    }

    // 4) Short companion chat
    const spokenZh = cleanSpokenText(routed.spoken_zh) || '嘻嘻，我在听呢，Darling〜';
    return {
      ok: true,
      model,
      route: 'chat',
      transcript,
      emotion,
      spokenZh,
      bubbleText: spokenZh,
      petActions,
      conversation: null,
      reminder: null,
    };
  }

  return { handleVoice };
}

module.exports = {
  ALLOWED_ACTION_TYPES,
  CLASSIFY_ACTIVITY_SCHEMA,
  VOICE_ROUTER_SCHEMA,
  sanitizePetActions,
  cleanSpokenText,
  createClippyVoice,
};

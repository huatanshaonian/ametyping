// Vector Embedding API in AI 与额度 › 模型路由与能力池 (remote/server/embed/index.js):
// Live hot-reload configuration for hybrid semantic search (conversations, memories, Zotero literature).
import { h } from '../util.js';
import * as net from '../net.js';
import { confirmBox, alertBox } from '../dialog.js';
import { when } from './ai-cli.js';

export function embedApiBox(changed = () => {}) {
  const root = h('div', { class: 'aim-codex aim-cli', dataset: { tool: 'embed-api' } });

  async function send(payload, okNotice = '') {
    const r = await net.post('/api/ai/embed', payload);
    if (!r.ok) return alertBox(r.msg || '没能保存向量检索设置', { title: '向量检索 Embedding API', bad: true });
    show(r.embed || {}, okNotice);
    changed();
  }

  function formatStoreStats(st) {
    if (!st || typeof st !== 'object') return '未挂载索引库';
    const chunks = st.chunks ?? st.vecCount ?? 0;
    const mems = st.memories ?? st.memCount ?? 0;
    const lits = st.literature ?? st.litCount ?? 0;
    return `对话块 ${chunks} · 记忆 ${mems} · 文献 ${lits}`;
  }

  function show(c, noticeText = '') {
    const svc = c.service;
    const enabledChk = h('input', {
      type: 'checkbox',
      checked: c.configured ? c.wantEnabled !== false : true,
    });
    const urlInput = h('input', {
      class: 'field',
      type: 'text',
      value: c.url || '',
      placeholder: '服务地址（如 http://100.x.x.x:8091 或 https://api.openai.com）',
      style: 'width:240px',
    });
    const modelInput = h('input', {
      class: 'field',
      type: 'text',
      value: c.model || 'Qwen3-Embedding-4B',
      placeholder: '模型名称（如 Qwen3-Embedding-4B）',
      style: 'width:170px',
    });
    const dimsInput = h('input', {
      class: 'field',
      type: 'number',
      min: '64',
      max: '8192',
      step: '64',
      value: String(c.dims || 2560),
      placeholder: '维度',
      style: 'width:82px',
      title: '向量维度 dims（修改模型或维度后会自动清空重建 vectors.sqlite）',
    });
    const everyInput = h('input', {
      class: 'field',
      type: 'text',
      value: c.every || '10m',
      placeholder: '10m',
      style: 'width:64px',
      title: '后台增量向量化扫描周期（如 5m、10m、1h）',
    });
    const keyInput = h('input', {
      class: 'field aim-key',
      type: 'password',
      autocomplete: 'off',
      spellcheck: false,
      placeholder: c.hasKey ? '换一个密钥（留空保持原密钥）' : 'API Key（本地免密服务可留空）',
    });

    const save = async () => {
      const nextModel = modelInput.value.trim() || 'Qwen3-Embedding-4B';
      const nextDims = Number(dimsInput.value) || 2560;
      if (c.enabled && (nextModel !== c.model || nextDims !== Number(c.dims))) {
        const ok = await confirmBox(
          `切换 Embedding 模型或维度（${c.model}/${c.dims} → ${nextModel}/${nextDims}）会自动清空并后台重建 vectors.sqlite 派生索引，原对话与记忆库不受影响。确认继续？`,
          { title: '变更向量模型与维度', ok: '保存并重建' }
        );
        if (!ok) return;
      }
      send({
        enabled: enabledChk.checked,
        url: urlInput.value.trim(),
        model: nextModel,
        dims: nextDims,
        every: everyInput.value.trim() || '10m',
        key: keyInput.value.trim(),
      }, '已热重载向量检索配置');
    };
    keyInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });

    const stateLabel = !c.configured
      ? '尚未配置地址（仅关键词检索）'
      : !c.enabled
        ? '已停用（仅关键词检索）'
        : svc
          ? (svc.ok ? '在线可用' : `连接异常：${svc.error || '不可达'}`)
          : '已启用（点击「测试连通」探测健康状态）';

    root.replaceChildren(...[
      h('p', {
        class: 'ghint',
        text: '供全局混合搜索、Clippy 跨项目/文献语义召回与记忆相似度对齐调用（OpenAI 兼容 /v1/embeddings 或本机 llama-server；保存在 NAS embed-settings.json，无需重启立即热重载）。',
      }),
      noticeText ? h('p', { class: 'gnote', text: noticeText }) : null,
      h('div', { class: 'aim-kv' },
        h('b', { text: '运行状态' }),
        h('span', {
          class: (!c.configured || (svc && !svc.ok)) ? 'aim-bad' : '',
          text: stateLabel,
        }),
        c.setAt ? h('small', { text: `  ${when(c.setAt)} 更新` }) : null
      ),
      h('div', { class: 'aim-kv' },
        h('b', { text: '当前索引' }),
        h('span', {
          text: `${c.model || 'Qwen3-Embedding-4B'} (${c.dims || 2560}d · 每 ${c.every || '10m'}) · ${formatStoreStats(c.store)}${c.hasKey ? ` · 密钥 …${c.tail}` : ' · 免密钥'}`,
        })
      ),
      h('div', { class: 'gbtns', style: 'flex-wrap:wrap;gap:6px;align-items:center' },
        h('label', { style: 'display:inline-flex;align-items:center;gap:4px;margin-right:4px' }, enabledChk, h('span', { text: '启用语义向量' })),
        urlInput,
        modelInput,
        dimsInput,
        everyInput,
        keyInput
      ),
      h('div', { class: 'gbtns', style: 'flex-wrap:wrap;gap:6px;margin-top:6px' },
        h('button', { class: 'btn', type: 'button', text: '保存并热重载', onclick: save }),
        c.enabled ? h('button', { class: 'btn', type: 'button', text: '测试连通', onclick: () => load(true) }) : null,
        c.enabled ? h('button', {
          class: 'btn',
          type: 'button',
          text: '立即增量同步',
          onclick: () => send({ syncNow: true }, '已触发后台增量向量化任务'),
        }) : null,
        c.enabled ? h('button', {
          class: 'btn',
          type: 'button',
          text: '清空重建索引',
          onclick: async () => {
            if (await confirmBox('确认清空 vectors.sqlite 派生向量库并在后台重新向量化？原始对话、记忆与文献数据不会丢失。', { title: '清空重建向量索引', ok: '清空重建', danger: true })) {
              send({ rebuild: true }, '已清空向量库并启动后台重建');
            }
          },
        }) : null,
        c.hasKey && c.explicit ? h('button', {
          class: 'btn',
          type: 'button',
          text: '清除密钥',
          onclick: async () => {
            if (await confirmBox('清除已保存的 Embedding API Key（改为免密钥访问）？', { title: '向量检索 Embedding API', ok: '清除' })) {
              send({ clearKey: true }, '已清除 Embedding API Key');
            }
          },
        }) : null,
        c.explicit ? h('button', {
          class: 'btn',
          type: 'button',
          text: '恢复 config.json 默认',
          onclick: async () => {
            if (await confirmBox('移除面板单独保存的 embed-settings.json，恢复跟随服务端 config.json 默认设置？', { title: '向量检索 Embedding API', ok: '恢复默认', danger: true })) {
              send({ remove: true }, '已恢复跟随 config.json 默认设置');
            }
          },
        }) : null
      ),
    ].filter(Boolean));
  }

  async function load(check) {
    root.replaceChildren(h('p', { class: 'ghint', text: check ? '正在探测 Embedding 服务健康状态…' : '读取中…' }));
    let c = {};
    try { c = await (await fetch('/api/ai/embed' + (check ? '?check=1' : ''))).json(); } catch {}
    show(c);
  }

  load(false);
  return { root, load, destroy() {} };
}

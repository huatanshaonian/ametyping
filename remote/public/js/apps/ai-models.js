// NAS 后台任务模型分配、纯 API 实时助手/守护模型与全部官方/自建 API 密钥配置（挂载于「AI 与额度 › 模型路由与能力池」下半区）
// NAS Claude Code / Codex CLI 版本检查与更新已统一迁入「设备与算力 › Agent 与 Harness (Fleet)」。
import { h } from '../util.js';
import * as net from '../net.js';
import { when } from './ai-cli.js';
import { apiBox } from './ai-api.js';
import { googleApiBox } from './ai-google.js';
import { deepseekApiBox } from './ai-deepseek.js';
import { embedApiBox } from './ai-embed.js';

const EFFORT = { low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高', ultra: '极高' };
const GROUP = {
  claude: 'Claude',
  codex: 'OpenAI（Codex）',
  google: 'Google AI Studio',
  deepseek: 'DeepSeek API',
  magpie: 'Magpie',
};

export function panel(opts = {}) {
  const initialSec = typeof opts === 'string' ? opts : (opts && opts.sec) || '';
  const root = h('div', { class: 'aim' });
  const msg = h('p', { class: 'gnote' });
  const down = h('div', { class: 'aim-down' });
  const table = h('div', { class: 'aim-table' });
  const clippyHead = h('h4', { class: 'aim-h', text: '实时助手与纯 API 守护模型（Clippy / L3 裁判 / 超算诊断）' });
  const clippyBox = h('div', { class: 'aim-codex aim-cli', dataset: { tool: 'clippy-model' } });
  const embedHead = h('h4', { class: 'aim-h', text: '向量检索 Embedding API（混合语义搜索）' });
  const cApi = apiBox(() => load());
  const gApi = googleApiBox(() => load());
  const dApi = deepseekApiBox(() => load());
  const eApi = embedApiBox(() => {});
  const boxes = [cApi, gApi, dApi, eApi];

  root.append(
    h('p', { class: 'ghint' },
      'Magpie 模型通过群晖上的网关调用，沿用网关的账号与路由。',
      h('a', { href: '#magpie', text: '查看账号用量', onclick: async (e) => { e.preventDefault(); (await import('./ai-hub.js')).open({ tab: 'quota' }); } }),
      ' · NAS 本机与各电脑的 Claude Code / Codex CLI 版本与升级请前往 ',
      h('a', { href: '#infra?tab=fleet', text: '↗ 设备与算力 › Fleet', onclick: async (e) => { e.preventDefault(); (await import('./infra.js')).open({ tab: 'fleet' }); } }),
      '。'
    ),
    msg,
    h('p', { class: 'ghint', text: '日报、周报、问一问、邮件、文献都由群晖调用模型完成：OpenAI 模型走 Codex；Claude 模型填了 Claude API key 后先走 API（用每月赠金），出错或赠金用完自动改走 Claude Code；填了 Google AI Studio 或 DeepSeek API key 后也可直接选用对应官方直连模型。没单独设置的任务跟随「默认」；首选出错时自动改用「后备模型」。' }),
    down,
    table,
    clippyHead,
    clippyBox,
    h('h4', { class: 'aim-h', text: 'Google AI Studio API' }), gApi.root,
    h('h4', { class: 'aim-h', text: 'DeepSeek API（直连通用与科研证据抽取）' }), dApi.root,
    h('h4', { class: 'aim-h', text: 'Claude API' }), cApi.root,
    embedHead, eApi.root
  );

  let view = null, dirty = false, pendingSec = initialSec;
  const nameOf = (slug, api = '') => {
    const m = view.models.find((x) => x.slug === (api ? `api:${api}:${slug}` : slug))
      || view.models.find((x) => x.slug === slug)
      || view.models.find((x) => (x.provider === 'magpie' || x.provider === 'deepseek') && x.model === slug);
    return (m && m.name) || slug;
  };

  function pair(cur, follow, onChange) {
    const groups = Object.keys(GROUP).map((p) => [p, view.models.filter((m) => m.provider === p)]).filter(([, ms]) => ms.length);
    const model = h('select', { class: 'field' }, h('option', { value: '', text: follow }),
      ...groups.map(([p, ms]) => h('optgroup', { label: GROUP[p] }, ...ms.map((m) => h('option', { value: m.slug, text: m.name, title: m.note })))));
    const effort = h('select', { class: 'field' });
    const fillEffort = () => {
      const m = view.models.find((x) => x.slug === model.value);
      const list = m ? m.efforts : [...new Set(view.models.flatMap((x) => x.efforts))];
      const keep = effort.value || cur.effort;
      effort.replaceChildren(h('option', { value: '', text: m && m.defaultEffort ? `默认（${EFFORT[m.defaultEffort] || m.defaultEffort}）` : m && !m.efforts.length ? '（不分强度）' : '默认' }),
        ...list.map((e) => h('option', { value: e, text: `${EFFORT[e] || e}（${e}）` })));
      effort.value = list.includes(keep) ? keep : '';
      effort.disabled = !!(m && !m.efforts.length);
    };
    model.value = cur.model || '';
    fillEffort();
    model.addEventListener('change', () => { fillEffort(); onChange(); });
    effort.addEventListener('change', onChange);
    return { model, effort, get: () => ({ model: model.value, effort: effort.value }) };
  }

  function buildPureGroups() {
    const out = [];
    const magpieList = view.models.filter((m) => m.provider === 'magpie');
    if (magpieList.length) out.push(['Magpie 网关', magpieList.map((m) => ({ value: m.slug, text: m.name, note: m.note }))]);
    const googleList = view.models.filter((m) => m.provider === 'google');
    if (googleList.length) out.push(['Google AI Studio API', googleList.map((m) => ({ value: m.slug, text: m.name, note: m.note }))]);
    const dsList = view.models.filter((m) => m.provider === 'deepseek');
    if (dsList.length) out.push(['DeepSeek API', dsList.map((m) => ({ value: m.slug, text: m.name, note: m.note }))]);
    if (view.api && view.api.has) {
      const claudeDirect = view.models.filter((m) => m.provider === 'claude' && !m.api);
      if (claudeDirect.length) {
        out.push(['Claude 官方直连 API', claudeDirect.map((m) => ({
          value: `claude-api:${m.slug}`,
          text: `${m.name} · Claude API`,
          note: '使用已填的 Claude API Key 纯 HTTP 直连，不拉起 CLI',
        }))]);
      }
    }
    const aliasList = view.models.filter((m) => m.provider === 'claude' && m.api);
    if (aliasList.length) {
      out.push(['NAS API 别名（cc-environments）', aliasList.map((m) => ({
        value: m.slug,
        text: m.name,
        note: m.note || '纯 HTTP 直连调用该 API 别名',
      }))]);
    }
    return out;
  }

  function makePureRow({ slot, title, note, defaultLabel, allowRuleOnly = false, iconSrc = '', googleOnly = false }) {
    const slotData = (view && view[slot]) || { model: '', resolved: '' };
    const groups = googleOnly
      ? buildPureGroups().filter(([label]) => label.includes('Google AI Studio'))
      : buildPureGroups();
    const knownValues = new Set(['', ...(allowRuleOnly ? ['rule-only'] : []), ...groups.flatMap(([, items]) => items.map((i) => i.value))]);
    const curVal = slotData.model || '';

    const select = h('select', { class: 'field', dataset: { pureSlot: slot }, style: 'grid-column:2 / 4' },
      h('option', { value: '', text: defaultLabel }),
      allowRuleOnly ? h('option', { value: 'rule-only', text: '仅使用确定性规则（不调用大模型）' }) : null,
      !knownValues.has(curVal) && curVal ? h('option', { value: curVal, text: `当前已存：${curVal}` }) : null,
      ...groups.map(([label, items]) => h('optgroup', { label },
        ...items.map((it) => h('option', { value: it.value, text: it.text, title: it.note || '' }))
      ))
    );
    select.value = curVal;
    const resolvedSpan = h('span', { class: 'aim-uses', text: `实际：${slotData.resolved || defaultLabel}` });

    select.addEventListener('change', async () => {
      const r = await net.post('/api/ai/set', { [slot]: { model: select.value } });
      msg.textContent = r.ok ? `已保存「${title}」模型设置` : (r.msg || '没能保存');
      if (r.ok && r[slot]) resolvedSpan.textContent = `实际：${r[slot].resolved || defaultLabel}`;
    });

    const titleBox = h('div', { style: 'display:flex;align-items:flex-start;gap:6px' },
      iconSrc ? h('img', { src: iconSrc, alt: '', style: 'width:32px;height:24px;image-rendering:pixelated;flex:none;margin-top:2px' }) : null,
      h('div', {}, h('b', { text: title }), h('small', { text: note, style: 'display:block' }))
    );

    return h('div', { class: 'aim-row', dataset: { slot } }, titleBox, select, resolvedSpan);
  }

  const one = (u) => `${nameOf(u.model, u.api)} · ${u.effort ? EFFORT[u.effort] || u.effort : '默认强度'}`;
  const uses = (u) => '实际：' + one(u) + (u.backup ? `；出错时改用 ${nameOf(u.backup.model, u.backup.api)}` : '');

  function showDown() {
    const list = (view.down || []).filter((d) => d.until > Date.now());
    const ad = view.api && view.api.down;
    down.replaceChildren(...(ad && ad.until > Date.now() ? [h('p', { class: 'ghint bad', text: `Claude API 在 ${when(ad.at)} 出错（${ad.error.slice(0, 120)}），${when(ad.until).replace(/.* 日 /, '')} 前 Claude 的模型先走 Claude Code（订阅用量）` })] : []), ...list.map((d) => h('p', { class: 'ghint bad', text: `${nameOf(d.model, d.api)} 在 ${when(d.at)} 出错（${d.error.slice(0, 120)}），${when(d.until).replace(/.* 日 /, '')} 前先用另一个模型` })));
  }

  function focusSec(sec) {
    if (!sec) return;
    pendingSec = sec;
    if (sec === 'clippy' || sec === 'clippyVoice' || sec === 'l3Judge' || sec === 'hpcDiag') {
      requestAnimationFrame(() => {
        try { clippyHead.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch {}
        const sel = clippyBox.querySelector(`select[data-pure-slot="${sec}"]`) || clippyBox.querySelector('select');
        if (sel) sel.focus();
      });
    } else if (sec === 'embed') {
      requestAnimationFrame(() => {
        try { embedHead.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch {}
      });
    }
  }

  async function load() {
    try { view = await (await fetch('/api/ai')).json(); } catch { msg.textContent = '读不到设置'; return; }
    const changed = () => { dirty = true; save(); };
    const def = pair(view.default || {}, `跟随配置（${nameOf(view.fallbackModel)}）`, changed);
    const bak = pair(view.backup || {}, '不用后备', changed);
    const rows = view.tasks.map((t) => ({ t, p: pair(t.set, '跟随默认', changed), out: h('span', { class: 'aim-uses', text: uses(t.uses) }) }));
    table.replaceChildren(
      h('div', { class: 'aim-row aim-def' }, h('div', {}, h('b', { text: '默认' }), h('small', { text: '下面没单独设置的任务都用这个' })), def.model, def.effort, h('span')),
      h('div', { class: 'aim-row aim-def aim-bak' }, h('div', {}, h('b', { text: '后备模型' }), h('small', { text: '首选模型出错或用量用完时，自动改用它把任务做完' })), bak.model, bak.effort, h('span')),
      ...rows.map(({ t, p, out }) => h('div', { class: 'aim-row' }, h('div', {}, h('b', { text: t.name }), h('small', { text: t.note })), p.model, p.effort, out)));

    const pureTable = h('div', { class: 'aim-table' },
      makePureRow({
        slot: 'clippy',
        title: 'Clippy 与项目智能总结',
        note: '桌面常驻 Clippy 全域问答、跨机目录自动发现、单目录总结与项目宏观总览生成',
        defaultLabel: '默认（Magpie · antigravity/gemini-4-hydrogen）',
        allowRuleOnly: false,
        iconSrc: '/icons/clippy-rest.webp',
      }),
      makePureRow({
        slot: 'clippyVoice',
        title: '梵梵语音入口（原生音频路由）',
        note: '桌面梵梵按住说话的原生音频理解、桌宠动作与定时提醒路由（需 Google AI Studio 音频模型，不支持时自动回退 gemini-2.5-flash）',
        defaultLabel: '默认（Google AI Studio · gemini-4-neon 低思考）',
        allowRuleOnly: false,
        googleOnly: true,
      }),
      makePureRow({
        slot: 'l3Judge',
        title: 'L3 自动续推独立裁判',
        note: 'AmeMesh L3 全自动门禁空闲时的 CONTINUE / DONE / ESCALATE 裁决（含硬上限防死循环）',
        defaultLabel: '默认自动快模型（Google Flash → Magpie → 规则兜底）',
        allowRuleOnly: true,
      }),
      makePureRow({
        slot: 'hpcDiag',
        title: '曙光超算报错诊断',
        note: 'Slurm 异常结束作业的根因分类与排查建议，报错时自动推送桌面提醒与项目黑板',
        defaultLabel: '默认自动快模型（Google Flash → Magpie → 规则兜底）',
        allowRuleOnly: true,
      })
    );

    clippyBox.replaceChildren(
      h('p', { class: 'ghint', text: '以下四项均走低延迟纯 HTTP 结构化 JSON 接口（不拉起 CLI 进程），支持 Magpie、Google AI Studio、DeepSeek API、Claude 官方 API 及 NAS API 别名；首选配额受限或网络异常时自动回退备用通道或确定性规则。' }),
      pureTable
    );

    showDown();
    if (pendingSec) { const s = pendingSec; pendingSec = ''; focusSec(s); }

    let saveT = null;
    async function save() {
      clearTimeout(saveT);
      saveT = setTimeout(async () => {
        if (!dirty) return;
        dirty = false;
        const r = await net.post('/api/ai/set', { default: def.get(), backup: bak.get(), tasks: Object.fromEntries(rows.map(({ t, p }) => [t.id, p.get()])) });
        msg.textContent = r.ok ? '已保存，下一次调用就用新的设置' : r.msg || '没能保存';
        if (r.ok && r.tasks) { view = r; rows.forEach((row, i) => { row.out.textContent = uses(r.tasks[i].uses); }); showDown(); }
      }, 400);
    }
  }

  load();
  return { root, show: focusSec, load, destroy() { for (const b of boxes) b.destroy(); } };
}

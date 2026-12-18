// "New model found, which pool?" card for the pools tab of the AI hub (ai-hub.js).
// Server side: mesh-model-catalog.js. Routing entries (orchestrator / architect …) never reach `pending`;
// they are listed under `ignored`. For real models a Magpie model may have suggested a pool (`suggest`).
import { h } from '../util.js';
import * as mesh from '../mesh.js';

// box: container element; catalog: GET /api/mesh/pools .modelCatalog; poolNames: current pool keys;
// done(r): called after an answer was saved (r = server reply with pools + modelCatalog).
export function renderCatalogPending(box, catalog, poolNames, { say = () => {}, done = () => {} } = {}) {
  const pending = (catalog && Array.isArray(catalog.pending)) ? catalog.pending : [];
  const ignored = (catalog && Array.isArray(catalog.ignored)) ? catalog.ignored.slice(0, 8) : [];
  if (!pending.length) { box.replaceChildren(); return; }

  const answer = async (p, pool, model, btns) => {
    btns.forEach((b) => { b.disabled = true; });
    const r = await mesh.resolveCatalog(p.harness, p.series, pool, model);
    if (!r || !r.ok) {
      btns.forEach((b) => { b.disabled = false; });
      say((r && r.msg) || '处理新模型失败', true);
      return;
    }
    say(r.added ? `已把 ${r.added.harness}:${r.added.model} 加到 ${r.added.pool} 末尾` : `已忽略 ${p.harness}:${p.model}`);
    done(r);
  };

  const rows = pending.map((p) => {
    const variants = Array.isArray(p.variants) && p.variants.length ? p.variants : [p.model];
    const sug = p.suggest || null;
    const poolSel = h('select', { class: 'field', title: '加入哪个模型池' },
      h('option', { value: '', text: '选择模型池…', selected: !sug }),
      ...poolNames.map((n) => h('option', { value: n, text: n, selected: sug ? sug.pool === n : false })));
    const modelSel = h('select', { class: 'field', title: '加入哪个推理档位' },
      ...variants.map((m) => h('option', { value: m, text: m, selected: m === ((sug && sug.model) || p.model) })));
    const addBtn = h('button', { class: 'btn go fleet-sm', type: 'button', text: '加入' });
    const skipBtn = h('button', { class: 'btn fleet-sm', type: 'button', text: '忽略' });
    addBtn.onclick = () => (poolSel.value ? answer(p, poolSel.value, modelSel.value, [addBtn, skipBtn]) : say('先选要加入的模型池', true));
    skipBtn.onclick = () => answer(p, '', '', [addBtn, skipBtn]);
    const note = p.status === 'classifying'
      ? '正在自动归类…'
      : sug ? `建议 ${sug.pool}${sug.reason ? '：' + sug.reason : ''}` : '没有自动建议，请自己选';
    return h('tr', {},
      h('td', {}, h('code', { text: p.harness })),
      h('td', { style: 'min-width:260px' },
        h('b', { text: p.series }), p.label ? h('span', { class: 'ghint', text: '  ' + p.label }) : null,
        h('div', { class: 'ghint', text: note })),
      h('td', {}, poolSel),
      h('td', {}, modelSel),
      h('td', { style: 'white-space:nowrap' }, addBtn, ' ', skipBtn));
  });

  box.replaceChildren(h('div', { class: 'mcp-card skp-card' },
    h('div', { class: 'mcp-h' },
      h('b', { text: '发现新模型：放进哪个模型池？' }),
      h('span', { class: 'skp-tag', text: `${pending.length} 个待确认` })),
    h('p', { class: 'ghint', text: '各电脑上报的 agy / codex 模型和 Magpie 目录里出现了从没见过的系列。路由组、编排器（orchestrator）、架构师这类入口已自动跳过；下面是具体模型，建议由 Magpie 的 opus-main 根据命名和同家族型号给出，确认后加到所选池的末尾。' }),
    h('table', { class: 'mcp-t skp-pool-t' },
      h('thead', {}, h('tr', {},
        h('th', { text: 'Harness' }), h('th', { text: '系列 / 自动建议' }),
        h('th', { text: '模型池' }), h('th', { text: '变体' }), h('th', { text: '操作' }))),
      h('tbody', {}, ...rows)),
    ignored.length
      ? h('p', { class: 'ghint', text: '已自动跳过：' + ignored.map((x) => `${x.harness}:${x.model}（${x.reason}）`).join('；') })
      : null));
}

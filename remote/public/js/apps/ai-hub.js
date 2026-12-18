// AI 与额度中心 (AI, Quota & Agent Hub — IA 2-A):
// Unified 5-Tab hub (window id 'magpie' for 100% backward compatibility with #magpie, widget & UI tests):
//   1) 额度与顾问 (quota, default): Magpie subscription windows, usage/cost stats & Devin/Fable 5.2 advisor
//   2) 模型路由与能力池 (models): Single authoritative AmeMesh global model pools (inline move/edit, probe, cooldown reset,
//      per-project Claude cap, collapsible JSON) + NAS background task models, Clippy model & official API keys
//   3) Skill 与角色库 (skills): Cross-machine Skill library & AmeMesh role (.md) prompt editor with dirty guard
//   4) MCP 工具中枢 (mcp): Managed MCP server catalog, per-machine client registration matrix & one-click sync
//   5) 客户端配置与入口 (clients): Interactive opencode.json generator + plugin download + collapsible manual guide
//      + restored claude-apis.js multi-environment launcher manager (cc-environments)
import { h, icon } from '../util.js';
import * as wm from '../wm.js';
import * as mesh from '../mesh.js';
import { renderCatalogPending } from './ai-model-catalog.js';
import { askText } from '../dialog.js';
import { panel as magpiePanel } from './magpie.js';
import { panel as aiModelsPanel } from './ai-models.js';
import { panel as skillsPanel } from './skills-panel.js';
import { panel as mcpPanel } from './mcp-panel.js';
import { panel as opencodeGuidePanel } from './opencode-guide.js';
import { panel as claudeApisPanel } from './claude-apis.js';

const TABS = [
  ['quota', '额度与顾问'],
  ['models', '模型路由与能力池'],
  ['skills', 'Skill 与角色库'],
  ['mcp', 'MCP 工具中枢'],
  ['clients', '客户端配置与入口'],
];

const POOL_ORDER = ['flagship', 'heavy-reasoner', 'fast-coder', 'image-gen'];

function normalizeOpts(arg) {
  if (!arg) return { tab: 'quota' };
  if (typeof arg === 'string') {
    if (TABS.some(([id]) => id === arg)) return { tab: arg };
    if (arg === 'roles') return { tab: 'skills', sub: 'roles' };
    if (arg === 'pools') return { tab: 'models', sec: 'pools' };
    if (arg === 'opencode' || arg === 'apis') return { tab: 'clients', sec: arg };
    if (arg === 'clippy' || arg === 'clippyVoice' || arg === 'l3Judge' || arg === 'hpcDiag' || arg === 'embed') return { tab: 'models', sec: arg };
    return { tab: 'quota' };
  }
  if (typeof arg === 'object') return { tab: arg.tab || 'quota', ...arg };
  return { tab: 'quota' };
}

function formatResetAt(ts) {
  if (!ts) return '';
  const ms = typeof ts === 'number' ? ts : Date.parse(ts);
  if (!Number.isFinite(ms)) return String(ts);
  const diffMin = Math.round((ms - Date.now()) / 60000);
  if (diffMin <= 0) return '即将恢复';
  if (diffMin < 60) return `${diffMin}m 后恢复`;
  return `${Math.round((diffMin / 60) * 10) / 10}h 后恢复`;
}

function createGlobalPoolsSection() {
  const root = h('section', { class: 'skp-pools pm-roles-sec', dataset: { sec: 'pools' } });
  const msg = h('p', { class: 'gnote skp-msg', 'aria-live': 'polite' });
  const toolbarBox = h('div', { class: 'skp-toolbar' });
  const cardsBox = h('div', { class: 'skp-pool-cards' });
  const catalogBox = h('div', { class: 'skp-catalog' }); // new models awaiting a pool (ai-model-catalog.js)
  let catalogView = null;
  const jsonArea = h('textarea', { class: 'field skp-editor skp-json', spellcheck: 'false' });
  const jsonDetails = h('details', { style: 'margin:10px 0' });
  const harnessDatalist = h('datalist', { id: 'aihub-harness-list' },
    ...['claude', 'agy', 'codex', 'opencode', 'kiro'].map((hn) => h('option', { value: hn }))
  );

  let poolsMap = {};
  let poolShapes = {};
  let healthMap = {};
  let poolsDirty = false;
  let loading = false;
  let destroyed = false;
  let loadSeq = 0;
  let probeHarness = 'agy';

  const capsBox = h('div', { class: 'skp-caps' });
  let capsList = [];
  let subMasterHarnesses = ['agy'];
  let capsDirty = false;

  const say = (t, isBad = false) => {
    msg.textContent = t || '';
    msg.classList.toggle('bad', !!isBad);
  };

  function serializePools() {
    const out = {};
    for (const [poolName, list] of Object.entries(poolsMap)) {
      const cleanList = (Array.isArray(list) ? list : []).map((c) => {
        const item = {
          harness: String(c.harness || '').trim(),
          model: String(c.model || '').trim(),
        };
        if (String(c.magpieProvider || '').trim()) item.magpieProvider = String(c.magpieProvider).trim();
        if (String(c.quirks || '').trim()) item.quirks = String(c.quirks).trim();
        return item;
      }).filter((c) => c.harness || c.model);

      const shape = poolShapes[poolName];
      if (shape && typeof shape === 'object' && !Array.isArray(shape)) {
        out[poolName] = { ...shape, candidates: cleanList };
      } else {
        out[poolName] = cleanList;
      }
    }
    return out;
  }

  function stripReadOnlyJson(parsed) {
    const out = {};
    for (const [poolName, rawVal] of Object.entries(parsed || {})) {
      const arr = Array.isArray(rawVal)
        ? rawVal
        : (rawVal && typeof rawVal === 'object' && Array.isArray(rawVal.candidates) ? rawVal.candidates : null);
      if (!arr) continue;
      out[poolName] = arr.filter((c) => c && typeof c === 'object').map((c) => {
        const clean = {
          harness: String(c.harness || '').trim(),
          model: String(c.model || '').trim(),
        };
        if (typeof c.magpieProvider === 'string' && c.magpieProvider.trim()) clean.magpieProvider = c.magpieProvider.trim();
        if (typeof c.quirks === 'string' && c.quirks.trim()) clean.quirks = c.quirks.trim();
        return clean;
      });
    }
    return out;
  }

  function syncJsonArea() {
    jsonArea.value = JSON.stringify(stripReadOnlyJson(serializePools()), null, 2);
  }

  function candidateHealth(c) {
    const hObj = (c && typeof c.health === 'object' && c.health)
      || healthMap[`${c.harness}:${c.model}`]
      || healthMap[`${c.harness}/${c.model}`]
      || null;
    const rawStatus = String((hObj && (hObj.status || hObj.state)) || (typeof c.health === 'string' ? c.health : '') || c.status || c.state || (c.healthy === false ? 'cooldown' : 'healthy')).toLowerCase();
    const quotaLevel = String((hObj && hObj.quotaLevel) || c.quotaLevel || '').toLowerCase();
    const rem = (hObj && (hObj.magpieInfo ?? hObj.remaining ?? hObj.magpieRemaining ?? hObj.quotaRemaining ?? hObj.balance))
      ?? c.magpieInfo ?? c.remaining ?? c.magpieRemaining ?? c.quotaRemaining;
    const resetAt = (hObj && (hObj.resetAt ?? hObj.cooldownUntil)) ?? c.resetAt ?? c.cooldownUntil;
    const reason = (hObj && (hObj.reason || hObj.msg)) || c.reason || '';

    if (rawStatus === 'cooldown' || rawStatus === 'cooling') {
      const rs = formatResetAt(resetAt);
      return { tagCls: 'skp-st-cool', label: `冷却中${rs ? ' · ' + rs : ''}`, isCooldown: true, title: reason };
    }
    if (rawStatus === 'exhausted' || rawStatus === 'depleted') {
      const shortRem = (rem != null && rem !== '' && !/耗尽|depleted|exhausted/i.test(String(rem))) ? ` · ${rem}` : '';
      return { tagCls: 'skp-st-bad', label: `耗尽${shortRem}`, isCooldown: true, title: reason || String(rem || '') };
    }
    if (rawStatus === 'low_quota' || rawStatus === 'low' || quotaLevel === 'low') {
      const remStr = rem != null && rem !== '' ? ` · ${rem}` : '';
      return { tagCls: 'skp-st-bad', label: `告急${remStr}`, isCooldown: false, title: reason };
    }
    if (quotaLevel === 'caution' || rawStatus === 'warn') {
      const remStr = rem != null && rem !== '' ? ` · ${rem}` : '';
      return { tagCls: 'skp-st-warn', label: `偏低${remStr}`, isCooldown: false, title: reason };
    }
    if (quotaLevel === 'moderate') {
      const remStr = rem != null && rem !== '' ? ` · ${rem}` : '';
      return { tagCls: 'skp-st-warn', label: `中等${remStr}`, isCooldown: false, title: reason };
    }
    if (rawStatus === 'expiring_priority') {
      const remStr = rem != null && rem !== '' ? ` · ${rem}` : '';
      return { tagCls: 'skp-st-ok', label: `临近优先${remStr}`, isCooldown: false, title: reason };
    }
    const remStr = rem != null && rem !== '' ? ` · ${rem}` : '';
    const prefix = quotaLevel === 'ample' ? '充足' : '健康';
    return { tagCls: 'skp-st-ok', label: `${prefix}${remStr}`, isCooldown: false, title: reason };
  }

  function sortedPoolNames() {
    const keys = Object.keys(poolsMap);
    keys.sort((a, b) => {
      const ia = POOL_ORDER.indexOf(a);
      const ib = POOL_ORDER.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.localeCompare(b);
    });
    return keys;
  }

  // Concurrency caps (mesh-config.json concurrencyCaps) + Sub-Master harness whitelist (subMasterHarnesses)
  function renderCaps() {
    const saveBtn = h('button', {
      class: 'btn go fleet-sm',
      type: 'button',
      text: capsDirty ? '保存约束设置 *' : '保存约束设置',
      onclick: async () => {
        const clean = capsList
          .map((r) => ({
            harness: String(r.harness || '').trim().toLowerCase(),
            model: String(r.model || '').trim(),
            projectMax: Math.max(0, Math.min(100, Math.trunc(Number(r.projectMax) || 0))),
            globalSoft: Math.max(0, Math.min(100, Math.trunc(Number(r.globalSoft) || 0))),
          }))
          .filter((r) => r.harness);
        const keys = clean.map((r) => `${r.harness}|${r.model.toLowerCase()}`);
        const dup = keys.find((k, i) => keys.indexOf(k) !== i);
        if (dup) { say(`并发上限里有重复规则：${dup.replace('|', ':').replace(/:$/, '（全部模型）')}`, true); return; }
        const cleanSubMasters = [...new Set(subMasterHarnesses.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean))];
        say('正在保存并发上限与 Sub-Master 约束…');
        const r = await mesh.saveConfig({ concurrencyCaps: clean, subMasterHarnesses: cleanSubMasters });
        if (destroyed) return;
        if (!r || !r.ok) { say((r && r.msg) || '保存约束设置失败', true); return; }
        capsList = (r.concurrencyCaps || clean).map((x) => ({ ...x }));
        subMasterHarnesses = Array.isArray(r.subMasterHarnesses) ? [...r.subMasterHarnesses] : cleanSubMasters;
        capsDirty = false;
        say(`已保存 ${capsList.length} 条并发上限规则（Sub-Master：${subMasterHarnesses.length ? '仅限 ' + subMasterHarnesses.join('/') : '不限'}）`);
        renderCaps();
      },
    });
    const markDirty = () => {
      if (!capsDirty) { capsDirty = true; saveBtn.textContent = '保存约束设置 *'; }
    };
    const numIn = (r, key, title) => h('input', {
      class: 'field',
      type: 'number',
      min: '0',
      max: '100',
      step: '1',
      value: String(r[key] || 0),
      title,
      style: 'width:64px',
      oninput: (e) => { r[key] = e.target.value; markDirty(); },
    });

    const harnessSet = new Set(['claude', 'agy', 'codex', 'opencode', 'kiro']);
    for (const list of Object.values(poolsMap)) for (const c of list || []) if (c.harness) harnessSet.add(String(c.harness).toLowerCase());
    const modelsOf = (hn) => {
      const set = new Set();
      for (const list of Object.values(poolsMap)) for (const c of list || []) {
        if (c.model && String(c.harness || '').toLowerCase() === hn) set.add(c.model);
      }
      return [...set].sort();
    };
    const CUSTOM = '\u0000custom';

    const rows = capsList.map((r, idx) => {
      const hn = String(r.harness || '').toLowerCase();
      const harnesses = [...harnessSet];
      if (hn && !harnesses.includes(hn)) harnesses.push(hn);
      const harnessSel = h('select', {
        class: 'field',
        style: 'width:100px',
        onchange: (e) => { r.harness = e.target.value; r.model = ''; capsDirty = true; renderCaps(); },
      }, ...harnesses.map((x) => h('option', { value: x, text: x, selected: x === hn })));

      const models = modelsOf(hn);
      if (r.model && !models.includes(r.model)) models.push(r.model);
      const modelSel = h('select', {
        class: 'field',
        style: 'min-width:200px;width:100%',
        onchange: async (e) => {
          if (e.target.value === CUSTOM) {
            const v = await askText({ title: '自定义模型', label: `${hn || 'harness'} 的模型名（与模型池候选里填写的一致）：`, max: 120 });
            if (destroyed) return;
            if (v && v.trim()) { r.model = v.trim(); capsDirty = true; }
            renderCaps();
            return;
          }
          r.model = e.target.value;
          markDirty();
        },
      },
      h('option', { value: '', text: '全部模型', selected: !r.model }),
      ...models.map((m) => h('option', { value: m, text: m, selected: m === r.model })),
      h('option', { value: CUSTOM, text: '自定义…' }));

      return h('tr', {},
      h('td', {}, harnessSel),
      h('td', {}, modelSel),
      h('td', {}, numIn(r, 'projectMax', '单个项目里未完成的节点数达到此值后，不再派给它（0 = 不限）')),
      h('td', {}, numIn(r, 'globalSoft', '所有项目里运行中的节点数达到此值后，排到其他候选后面，其他都不可用时仍会用（0 = 不限）')),
      h('td', {}, h('button', {
        class: 'btn no fleet-sm', type: 'button', text: '删', title: '删除此规则',
        onclick: () => { capsList.splice(idx, 1); capsDirty = true; renderCaps(); },
      }))
      );
    });

    const subMasterBar = h('div', {
      style: 'display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:8px;padding-top:8px;border-top:1px dashed var(--edge)',
    },
      h('b', { style: 'font-size:var(--fs-ui)', text: 'Sub-Master 允许 Harness：' }),
      ...[...harnessSet].map((hn) => {
        const checked = subMasterHarnesses.includes(hn);
        return h('label', { style: 'display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:var(--fs-ui)' },
          h('input', {
            type: 'checkbox',
            checked,
            onchange: (e) => {
              const set = new Set(subMasterHarnesses);
              if (e.target.checked) set.add(hn);
              else set.delete(hn);
              subMasterHarnesses = [...set];
              capsDirty = true;
              renderCaps();
            },
          }),
          hn
        );
      }),
      h('span', {
        class: 'skp-tag ' + (subMasterHarnesses.length ? 'skp-st-ok' : ''),
        text: subMasterHarnesses.length ? `仅限：${subMasterHarnesses.join(' / ')}` : '全部允许（不限）',
      }),
      h('span', { class: 'ghint', style: 'margin:0', text: '（总 Master 派发 asMission 子局时生效；全部取消勾选即不限）' })
    );

    capsBox.replaceChildren(h('div', { class: 'mcp-card skp-card' },
      h('div', { class: 'mcp-h' },
        h('b', { text: '并发上限与角色约束' }),
        h('span', { class: 'skp-tag', text: `${capsList.length} 条并发规则` }),
        h('span', { style: 'margin-left:auto;display:inline-flex;gap:4px' },
          h('button', {
            class: 'btn fleet-sm', type: 'button', text: '＋ 添加规则',
            onclick: () => { capsList.push({ harness: 'codex', model: '', projectMax: 0, globalSoft: 0 }); capsDirty = true; renderCaps(); },
          }),
          saveBtn)
      ),
      h('p', { class: 'ghint', text: '单项目硬上限：按顶层大项目汇总（含下属未结项子局），未完成（含空闲、阻塞）节点数到上限后不再派给它，显式指定 tool 也会被拒。全局软上限：所有项目里运行中的节点数到上限前按模型池顺位优先；到上限后排到其他候选后面，其他都不可用时仍会用。模型留空表示该 harness 全部模型；0 = 不限。' }),
      rows.length
        ? h('table', { class: 'mcp-t skp-pool-t' },
            h('thead', {}, h('tr', {},
              h('th', { text: 'Harness' }),
              h('th', { text: '模型 (Model)' }),
              h('th', { style: 'white-space:nowrap', text: '单项目硬上限' }),
              h('th', { style: 'white-space:nowrap', text: '全局软上限' }),
              h('th', { text: '操作' })
            )),
            h('tbody', {}, ...rows))
        : h('p', { class: 'ghint', text: '暂无并发上限规则：所有候选都按当前负载分摊，不限数量。' }),
      subMasterBar
    ));
  }

  function renderPools() {
    const poolNames = sortedPoolNames();
    const harnessesInPools = new Set(['claude', 'agy', 'codex', 'opencode', 'kiro']);
    for (const list of Object.values(poolsMap)) {
      for (const c of list || []) if (c.harness) harnessesInPools.add(c.harness);
    }
    const harnessOpts = [...harnessesInPools];
    if (!harnessOpts.includes(probeHarness)) probeHarness = harnessOpts[0] || 'agy';

    const probeSel = h('select', {
      class: 'field',
      title: '选择要按需探测可用性与额度的 Harness',
      onchange: (e) => { probeHarness = e.target.value; },
    }, ...harnessOpts.map((hn) => h('option', { value: hn, text: hn, selected: hn === probeHarness })));

    const savePoolsBtn = h('button', {
      class: 'btn go',
      type: 'button',
      text: poolsDirty ? '保存模型池 *' : '保存模型池',
      onclick: async () => {
        say('正在保存全局模型池配置…');
        const r = await mesh.savePools(serializePools());
        if (destroyed) return;
        if (!r || !r.ok) {
          say((r && r.msg) || '保存模型池失败', true);
          return;
        }
        poolsDirty = false;
        say('已保存全局模型能力池配置');
        await load();
      },
    });

    toolbarBox.replaceChildren(
      savePoolsBtn,
      h('button', {
        class: 'btn',
        type: 'button',
        text: '复位全部熔断',
        onclick: async () => {
          say('正在复位全部模型冷却熔断状态…');
          const r = await mesh.resetPoolCooldown();
          if (destroyed) return;
          say(r && r.ok ? '已复位全部熔断状态' : ((r && r.msg) || '复位失败'), !(r && r.ok));
          await load();
        },
      }),
      probeSel,
      h('button', {
        class: 'btn',
        type: 'button',
        text: '按需探测余额',
        onclick: async () => {
          say(`正在探测 ${probeHarness} 可用性与额度…`);
          const r = await mesh.probePool(probeHarness);
          if (destroyed) return;
          say(r && r.ok ? `已完成 ${probeHarness} 余额探测` : ((r && r.msg) || '探测失败'), !(r && r.ok));
          await load();
        },
      }),
      h('button', {
        class: 'btn',
        type: 'button',
        text: '＋ 新建模型池…',
        onclick: async () => {
          const name = await askText({ title: '新建模型能力池', label: '模型池名称（如 fast-coder / flagship / heavy-reasoner）：', max: 40 });
          if (!name || destroyed) return;
          const clean = name.trim();
          if (!clean) return;
          if (poolsMap[clean]) { say(`模型池「${clean}」已存在`, true); return; }
          poolsMap[clean] = [{ harness: 'claude', model: '', magpieProvider: '', quirks: '' }];
          poolShapes[clean] = 'array';
          poolsDirty = true;
          renderPools();
          syncJsonArea();
        },
      }),
      h('button', { class: 'btn', type: 'button', text: '刷新', disabled: loading, onclick: load })
    );
    renderCaps();
    renderCatalogPending(catalogBox, catalogView, poolNames, { say, done: () => load() });

    if (loading && !poolNames.length) {
      cardsBox.replaceChildren(h('p', { class: 'ghint', text: '正在加载全局模型能力池…' }));
      return;
    }

    if (!poolNames.length) {
      cardsBox.replaceChildren(h('p', { class: 'ghint', text: '暂无模型能力池配置，可点击上方「＋ 新建模型池…」添加。' }));
      return;
    }

    const markDirty = () => {
      if (!poolsDirty) {
        poolsDirty = true;
        savePoolsBtn.textContent = '保存模型池 *';
      }
      syncJsonArea();
    };

    const cards = poolNames.map((poolName) => {
      const list = poolsMap[poolName] || [];
      const primaryCand = list.find((c) => c.effectiveRank === 1) || null;
      const rows = list.map((c, idx) => {
        const hp = candidateHealth(c);
        const effRank = Number.isFinite(c.effectiveRank) ? c.effectiveRank : null;
        const rankBadge = effRank !== null
          ? h('span', {
              class: 'skp-tag ' + (effRank === 1 ? 'skp-st-ok' : ''),
              style: 'white-space:nowrap',
              title: '按实时余量档位（充足≥50% > 中等 > 偏低 > 告急）计算的实际选用次序',
              text: `实排 #${effRank}`,
            })
          : h('span', { class: 'skp-tag skp-st-bad', style: 'white-space:nowrap', title: '冷却或额度耗尽，路由将自动跳过', text: '跳过' });
        const harnessIn = h('input', {
          class: 'field',
          type: 'text',
          list: 'aihub-harness-list',
          value: c.harness || '',
          placeholder: 'harness',
          style: 'width:82px',
          oninput: (e) => { c.harness = e.target.value; markDirty(); },
        });
        const modelIn = h('input', {
          class: 'field',
          type: 'text',
          value: c.model || '',
          placeholder: 'model (如 sonnet / 空=默认)',
          style: 'min-width:120px;width:100%',
          oninput: (e) => { c.model = e.target.value; markDirty(); },
        });
        const provIn = h('input', {
          class: 'field',
          type: 'text',
          value: c.magpieProvider || '',
          placeholder: 'provider',
          style: 'width:84px',
          oninput: (e) => { c.magpieProvider = e.target.value; markDirty(); },
        });
        const quirksIn = h('input', {
          class: 'field',
          type: 'text',
          value: c.quirks || '',
          placeholder: 'quirks（可选）',
          style: 'min-width:76px;width:100%',
          oninput: (e) => { c.quirks = e.target.value; markDirty(); },
        });

        const actBtns = [
          (hp.isCooldown || c.status === 'cooldown' || c.healthy === false) ? h('button', {
            class: 'btn fleet-sm',
            type: 'button',
            text: '复位',
            title: '复位该候选模型的冷却熔断状态',
            onclick: async () => {
              const r = await mesh.resetPoolCooldown(c.harness, c.model || '');
              if (destroyed) return;
              say(r && r.ok ? `已复位 ${c.harness}${c.model ? ':' + c.model : ''}` : ((r && r.msg) || '复位失败'), !(r && r.ok));
              await load();
            },
          }) : null,
          h('button', {
            class: 'btn fleet-sm',
            type: 'button',
            text: '↑',
            title: '上移顺位',
            disabled: idx === 0,
            onclick: () => {
              if (idx <= 0) return;
              const tmp = list[idx - 1];
              list[idx - 1] = list[idx];
              list[idx] = tmp;
              poolsDirty = true;
              renderPools();
              syncJsonArea();
            },
          }),
          h('button', {
            class: 'btn fleet-sm',
            type: 'button',
            text: '↓',
            title: '下移顺位',
            disabled: idx >= list.length - 1,
            onclick: () => {
              if (idx >= list.length - 1) return;
              const tmp = list[idx + 1];
              list[idx + 1] = list[idx];
              list[idx] = tmp;
              poolsDirty = true;
              renderPools();
              syncJsonArea();
            },
          }),
          h('button', {
            class: 'btn no fleet-sm',
            type: 'button',
            text: '删',
            title: '删除此候选条目',
            onclick: () => {
              list.splice(idx, 1);
              poolsDirty = true;
              renderPools();
              syncJsonArea();
            },
          }),
        ].filter(Boolean);

        return h('tr', { style: effRank === 1 ? 'background:var(--ok-bg, rgba(30,107,58,0.06))' : '' },
          h('td', { class: 'skp-rank', style: 'white-space:nowrap', text: `#${idx + 1}` }),
          h('td', { style: 'white-space:nowrap' }, rankBadge),
          h('td', { style: 'white-space:nowrap' }, h('span', { class: `skp-tag ${hp.tagCls}`, style: 'white-space:nowrap', title: hp.title || '', text: hp.label })),
          h('td', {}, harnessIn),
          h('td', {}, modelIn),
          h('td', {}, provIn),
          h('td', {}, quirksIn),
          h('td', { style: 'white-space:nowrap' }, ...actBtns)
        );
      });

      return h('div', { class: 'mcp-card skp-card' },
        h('div', { class: 'mcp-h' },
          h('b', { text: poolName }),
          h('span', { class: 'skp-tag', text: `${list.length} 个候选` }),
          primaryCand
            ? h('span', { class: 'skp-tag skp-st-ok', text: `当前首选：${primaryCand.harness}:${primaryCand.model}` })
            : h('span', { class: 'skp-tag skp-st-bad', text: '当前无可用候选' }),
          h('button', {
            class: 'btn fleet-sm',
            type: 'button',
            style: 'margin-left:auto',
            text: '＋ 添加候选',
            onclick: () => {
              list.push({ harness: 'claude', model: '', magpieProvider: '', quirks: '' });
              poolsDirty = true;
              renderPools();
              syncJsonArea();
            },
          })
        ),
        rows.length
          ? h('div', { style: 'overflow-x:auto' }, h('table', { class: 'mcp-t skp-pool-t' },
              h('thead', {}, h('tr', {},
                h('th', { style: 'white-space:nowrap', text: '顺位' }),
                h('th', { style: 'white-space:nowrap', text: '实排' }),
                h('th', { style: 'white-space:nowrap', text: '余量状态' }),
                h('th', { text: 'Harness' }),
                h('th', { text: '模型 (Model)' }),
                h('th', { text: 'Magpie 渠道' }),
                h('th', { text: 'Quirks 备注' }),
                h('th', { text: '操作' })
              )),
              h('tbody', {}, ...rows)))
          : h('p', { class: 'ghint', text: '该模型池暂无候选条目，请点击右上角「＋ 添加候选」。' })
      );
    });

    cardsBox.replaceChildren(...cards);
  }

  const formatJsonBtn = h('button', {
    class: 'btn',
    type: 'button',
    text: '格式化 JSON',
    onclick: () => {
      try {
        const parsed = JSON.parse(jsonArea.value);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          say('JSON 顶层必须是对象 { poolName: [...] }', true);
          return;
        }
        jsonArea.value = JSON.stringify(stripReadOnlyJson(parsed), null, 2);
        say('已格式化并清理只读字段');
      } catch (e) {
        say(`JSON 解析失败：${e.message}`, true);
      }
    },
  });

  const saveJsonBtn = h('button', {
    class: 'btn go',
    type: 'button',
    text: '应用 JSON 并保存',
    onclick: async () => {
      let parsed;
      try {
        parsed = JSON.parse(jsonArea.value);
      } catch (e) {
        say(`JSON 格式错误，无法保存：${e.message}`, true);
        jsonArea.focus();
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        say('模型池配置必须是对象格式 { "fast-coder": [...] }', true);
        return;
      }
      const cleaned = stripReadOnlyJson(parsed);
      for (const [k, list] of Object.entries(cleaned)) {
        if (list.some((c) => !c.harness)) {
          say(`模型池「${k}」存在缺少 harness 字段的条目`, true);
          return;
        }
      }
      say('正在从 JSON 保存全局模型池配置…');
      const r = await mesh.savePools(cleaned);
      if (destroyed) return;
      if (!r || !r.ok) {
        say((r && r.msg) || '保存模型池配置失败', true);
        return;
      }
      poolsDirty = false;
      say('已保存全局模型池配置');
      await load();
    },
  });

  jsonDetails.append(
    h('summary', { style: 'cursor:pointer;font-weight:bold;color:var(--border);padding:2px 0', text: '高级：JSON 批量导入 / 导出编辑器' }),
    h('p', { class: 'ghint', text: '仅保存候选配置字段（harness、model、magpieProvider、quirks）；运行时健康度字段会自动剥离。' }),
    jsonArea,
    h('div', { class: 'skp-actions', style: 'margin-top:6px' }, saveJsonBtn, formatJsonBtn)
  );

  root.append(
    h('h3', { class: 'aim-h', style: 'margin-top:2px', text: '全局模型能力池与熔断路由（AmeMesh 唯一权威入口）' }),
    h('p', { class: 'ghint', text: '决定跨机协同各角色（Master / Worker / Verifier）的候选模型顺位、Magpie 低额度自动降权与熔断冷却恢复。支持行内直接调整顺位或展开底部 JSON 批量导入导出。' }),
    harnessDatalist,
    toolbarBox,
    msg,
    capsBox,
    catalogBox,
    cardsBox,
    jsonDetails
  );

  async function load() {
    if (destroyed) return;
    const seq = ++loadSeq;
    loading = true;
    renderPools();
    const [r, cfgRes] = await Promise.all([
      mesh.getPools(),
      mesh.getConfig(),
    ]);
    if (destroyed || seq !== loadSeq) return;
    loading = false;
    if (cfgRes && cfgRes.ok && !capsDirty) {
      if (Array.isArray(cfgRes.concurrencyCaps)) capsList = cfgRes.concurrencyCaps.map((x) => ({ ...x }));
      if (Array.isArray(cfgRes.subMasterHarnesses)) subMasterHarnesses = [...cfgRes.subMasterHarnesses];
    }
    if (!r || !r.ok || !r.pools) {
      say((r && r.msg) || '读取全局模型池失败', true);
      renderPools();
      return;
    }
    const rawPools = (r.pools && typeof r.pools === 'object') ? r.pools : {};
    healthMap = (r.health && typeof r.health === 'object') ? r.health : {};
    catalogView = r.modelCatalog || null;
    const nextMap = {};
    const nextShapes = {};
    for (const [k, v] of Object.entries(rawPools)) {
      if (Array.isArray(v)) {
        nextMap[k] = v.map((c) => ({ ...c }));
        nextShapes[k] = 'array';
      } else if (v && typeof v === 'object') {
        const arr = Array.isArray(v.candidates) ? v.candidates : (Array.isArray(v.items) ? v.items : []);
        nextMap[k] = arr.map((c) => ({ ...c }));
        const meta = { ...v };
        delete meta.candidates;
        delete meta.items;
        nextShapes[k] = meta;
      }
    }
    poolsMap = nextMap;
    poolShapes = nextShapes;
    poolsDirty = false;
    renderPools();
    syncJsonArea();
  }

  load();
  return { root, load, destroy() { destroyed = true; } };
}

let inst = null;

export function open(arg) {
  const opts = normalizeOpts(arg);
  if (inst) {
    wm.open({ id: 'magpie' });
    inst.applyOpts(opts);
    return;
  }
  inst = mount(opts);
  wm.open({
    id: 'magpie',
    title: 'AI 与额度',
    icon: icon('chip_ramdrive', true),
    width: 1060,
    height: 720,
    content: inst.root,
    onClose: () => {
      inst.destroy();
      inst = null;
    },
  });
}

function mount(initialOpts = { tab: 'quota' }) {
  let activeTab = TABS.some(([id]) => id === initialOpts.tab) ? initialOpts.tab : 'quota';

  const tabBar = h('div', {
    class: 'skp-tabs',
    role: 'tablist',
    'aria-label': 'AI 与额度中心',
    style: 'flex:none;padding:6px 8px;margin:0;background:var(--head-bg);border-bottom:1px solid var(--edge)',
  });

  const quotaWrap = h('div', { dataset: { pane: 'quota' }, style: 'display:none;flex-direction:column;flex:1;min-height:0;overflow:hidden' });
  const modelsWrap = h('div', { dataset: { pane: 'models' }, style: 'display:none;flex:1;min-height:0;overflow:auto;padding:8px 14px 18px' });
  const skillsWrap = h('div', { dataset: { pane: 'skills' }, style: 'display:none;flex:1;min-height:0;overflow:auto' });
  const mcpWrap = h('div', { dataset: { pane: 'mcp' }, style: 'display:none;flex:1;min-height:0;overflow:auto' });
  const clientsWrap = h('div', { dataset: { pane: 'clients' }, style: 'display:none;flex:1;min-height:0;overflow:auto;padding:8px 14px 18px' });

  let quotaView = null;
  let poolsView = null;
  let aiModelsView = null;
  let skillsView = null;
  let mcpView = null;
  let ocGuideView = null;
  let claudeApisView = null;
  let apisHeadEl = null;

  function ensureQuota() {
    if (!quotaView) {
      quotaView = magpiePanel({ onJumpModels: () => switchTab('models', { sec: 'pools' }) });
      quotaWrap.replaceChildren(quotaView.root);
    }
  }

  function ensureModels(sec = '') {
    if (!poolsView || !aiModelsView) {
      poolsView = createGlobalPoolsSection();
      aiModelsView = aiModelsPanel(sec);
      const nasHead = h('h3', {
        class: 'aim-h',
        style: 'margin-top:18px;padding-top:10px;border-top:2px solid var(--edge)',
        text: 'NAS 后台自动任务模型与官方备用 API 密钥',
      });
      modelsWrap.replaceChildren(poolsView.root, nasHead, aiModelsView.root);
    } else {
      poolsView.load();
      if (sec) aiModelsView.show(sec);
    }
    if (sec === 'pools') {
      requestAnimationFrame(() => { try { modelsWrap.scrollTop = 0; } catch {} });
    }
  }

  function ensureSkills(sub = '') {
    if (!skillsView) {
      skillsView = skillsPanel(sub || 'skills');
      skillsWrap.replaceChildren(skillsView.root);
    } else if (sub) {
      skillsView.show(sub);
    }
  }

  function ensureMcp() {
    if (!mcpView) {
      mcpView = mcpPanel();
      mcpWrap.replaceChildren(mcpView.root);
    } else {
      mcpView.show();
    }
  }

  function ensureClients(sec = '') {
    if (!ocGuideView || !claudeApisView) {
      ocGuideView = opencodeGuidePanel();
      claudeApisView = claudeApisPanel();
      apisHeadEl = h('h3', {
        class: 'aim-h',
        style: 'margin-top:18px;padding-top:12px;border-top:2px solid var(--edge)',
        text: '各电脑本地 Claude 多环境启动入口 (cc-environments)',
      });
      clientsWrap.replaceChildren(ocGuideView.root, apisHeadEl, claudeApisView.root);
    } else if (sec === 'apis') {
      claudeApisView.show();
    }
    if (sec === 'apis' && apisHeadEl) {
      requestAnimationFrame(() => { try { apisHeadEl.scrollIntoView({ block: 'start' }); } catch {} });
    } else if (sec === 'opencode') {
      requestAnimationFrame(() => { try { clientsWrap.scrollTop = 0; } catch {} });
    }
  }

  const tabBtns = TABS.map(([id, label]) => h('button', {
    class: 'btn skp-tab',
    type: 'button',
    role: 'tab',
    dataset: { tab: id },
    text: label,
    onclick: () => switchTab(id),
  }));
  tabBar.replaceChildren(...tabBtns);

  function renderTabs() {
    for (const b of tabBtns) {
      const isSel = b.dataset.tab === activeTab;
      b.classList.toggle('sel', isSel);
      b.classList.toggle('go', isSel);
      b.setAttribute('aria-selected', String(isSel));
    }
    quotaWrap.style.display = activeTab === 'quota' ? 'flex' : 'none';
    modelsWrap.style.display = activeTab === 'models' ? 'block' : 'none';
    skillsWrap.style.display = activeTab === 'skills' ? 'block' : 'none';
    mcpWrap.style.display = activeTab === 'mcp' ? 'block' : 'none';
    clientsWrap.style.display = activeTab === 'clients' ? 'block' : 'none';
  }

  function switchTab(tabId, extra = {}) {
    if (TABS.some(([id]) => id === tabId)) activeTab = tabId;
    if (activeTab === 'quota') ensureQuota();
    else if (activeTab === 'models') ensureModels(extra.sec || '');
    else if (activeTab === 'skills') ensureSkills(extra.sub || '');
    else if (activeTab === 'mcp') ensureMcp();
    else if (activeTab === 'clients') ensureClients(extra.sec || '');
    renderTabs();
  }

  const root = h('div', {
    class: 'ai-hub',
    style: 'height:100%;min-height:0;display:flex;flex-direction:column;background:var(--body);color:var(--ink)',
  }, tabBar, quotaWrap, modelsWrap, skillsWrap, mcpWrap, clientsWrap);

  switchTab(activeTab, initialOpts);

  return {
    root,
    applyOpts(opts = {}) {
      switchTab(opts.tab || activeTab, opts);
    },
    destroy() {
      for (const v of [quotaView, poolsView, aiModelsView, skillsView, mcpView, ocGuideView, claudeApisView]) {
        if (v && v.destroy) {
          try { v.destroy(); } catch {}
        }
      }
    },
  };
}

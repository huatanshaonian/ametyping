import { h } from '../util.js';
import { get, post } from './lit-api.js';

const labels = { unknown: '原因未知', timeout: '接口超时', metadata: '核对来源', auth: '等待处理',
  duplicate: '重复条目', storage: '文件不可读', link: '仅有链接', entry: '未找到入口',
  response: '未返回 PDF', queued: '队列中', failed: '其他失败' };
const date = t => t ? new Date(t).toLocaleDateString('zh-CN') : '无记录';
const btn = (text, onclick, cls = '') => h('button', { class: 'btn ' + cls, type: 'button', text, onclick });
const select = name => h('select', { class: 'field', 'aria-label': name });
const opt = (value, text) => h('option', { value, text });
function options(el, base, rows) {
  const old = el.value;
  el.replaceChildren(opt('', base), ...rows.map(([v, t]) => opt(v, t)));
  if ([...el.options].some(o => o.value === old)) el.value = old;
}

export function mount(el, ctx) {
  let data, visible = [], pending = false, timer, generation = 0;
  const selected = new Set();
  const list = h('div', { class: 'lg-list' });
  const counts = h('div', { class: 'lg-count' });
  const message = h('span', { role: 'status', class: 'lg-message' });
  const notes = h('div', { class: 'lg-notes' });
  const query = h('input', { class: 'field', type: 'search', placeholder: '题名、作者或 DOI', 'aria-label': '搜索缺件' });
  const filter = select('范围'), reason = select('原因'), col = select('分类'), project = select('项目'), year = select('发表年份');
  filter.append(opt('', '待补全文'), opt('ready', '可批量补齐'), opt('noid', '无 DOI'), opt('ignored', '永久跳过'));
  const bulk = btn('一键补齐', enqueue, 'go');
  const clear = btn('清空', () => { selected.clear(); render(); });
  const exportBtn = btn('导出简报', exportMd);
  const controls = h('div', { class: 'lit-sub lg-actions' }, bulk, clear, message, exportBtn, btn('刷新', refresh));
  const filters = [query, filter, reason, project, col, year];
  for (const f of filters) f.addEventListener(f === query ? 'input' : 'change', () => {
    selected.clear(); list.scrollTop = 0; render();
  });
  el.append(h('div', { class: 'lit-sub lg-filters' }, ...filters), counts, notes, list, controls);

  function batchable(x) { return x.batchable; }
  function selection() {
    const n = selected.size || visible.filter(batchable).length;
    bulk.textContent = (selected.size ? '补齐所选' : '一键补齐') + '（' + n + '）';
    bulk.title = '只提交当前范围内可补齐的论文，每批最多 20 篇，按现有额度逐篇执行';
    bulk.disabled = pending || !n || !!data?.error;
    clear.hidden = !selected.size;
    clear.disabled = pending;
    exportBtn.disabled = !visible.length && !data?.unmatched?.length;
  }
  function render() {
    if (!data) return;
    const needle = query.value.trim().toLowerCase();
    const folder = new Set([col.value]);
    for (let prev = 0; prev !== folder.size;) {
      prev = folder.size;
      for (const c of data.collections) if (folder.has(c.parent)) folder.add(c.key);
    }
    visible = data.items.filter(x => x.ignored === (filter.value === 'ignored') &&
      (filter.value !== 'ready' || batchable(x)) && (filter.value !== 'noid' || !x.doi) &&
      (!reason.value || x.code === reason.value) && (!year.value || String(x.year) === year.value) &&
      (!project.value || x.projects.includes(project.value)) && (!col.value || x.collections.some(k => folder.has(k))) &&
      (!needle || [x.title, x.doi, ...x.authors].join(' ').toLowerCase().includes(needle)));
    for (const k of selected) if (!visible.some(x => x.key === k && batchable(x))) selected.delete(k);
    const ignored = data.items.filter(x => x.ignored).length;
    counts.replaceChildren(h('strong', { text: '当前 ' + visible.length + ' 条' }),
      '文献 ' + data.total + ' 条 · 可读 ' + (data.total - data.items.length) + ' · 待补 ' + (data.items.length - ignored) + ' · 跳过 ' + ignored,
      h('span', { text: '按入库时间从新到旧' }));
    list.replaceChildren(...visible.map(row));
    if (!visible.length) list.append(h('p', { class: 'lit-empty', text: data.error ? '暂时无法确认附件状态' : '当前范围没有待处理的条目' }));
    selection();
  }
  function row(x) {
    const box = h('input', { type: 'checkbox', 'aria-label': '选择 ' + x.title, disabled: !batchable(x), checked: selected.has(x.key),
      onchange: () => {
        if (box.checked) selected.add(x.key); else selected.delete(x.key);
        selection();
      } });
    const choices = h('div', { class: 'lg-choices' });
    const type = { journalArticle: '期刊', conferencePaper: '会议', report: '报告', preprint: '预印本', thesis: '学位论文' }[x.type];
    const meta = [type, x.authors.slice(0, 2).join('、'), x.year, x.doi || '无 DOI'].filter(Boolean).join(' · ');
    return h('div', { class: 'lg-row', dataset: { key: x.key } }, box,
      h('div', { class: 'lg-paper' },
        h('button', { type: 'button', class: 'lg-title', text: x.title || x.key, onclick: () => ctx.openItem(x.key) }),
        h('div', { class: 'lg-meta', text: meta }),
        h('div', { class: 'lg-why' }, h('b', { text: labels[x.code] }), x.reason + ' · ' + x.action),
        x.ignored ? h('div', { class: 'lg-meta', text: x.skipReason || '已永久跳过' }) :
          x.cooling && x.canRetry ? h('div', { class: 'lg-meta', text: '失败未满一小时，不参与一键补齐' }) : null,
        x.last && x.last !== x.reason ? h('div', { class: 'lg-meta', text: '上次失败 · ' + x.last }) : null, choices),
      h('div', { class: 'lg-ops' },
        h('span', { text: x.at ? '最近记录 ' + date(x.at) : '入库 ' + date(x.added) }),
        x.peer ? btn('查看另一条', () => ctx.openItem(x.peer)) : null,
        x.canRetry && x.doi ? btn(x.peer ? '补到本条' : '补齐', () => act('retry', [x.key])) : null,
        x.canRetry && !x.doi ? btn('查 DOI', () => lookup(x, choices)) : null,
        !x.ignored ? btn(x.canRetry ? '查看 / 上传' : '查看', () => ctx.openItem(x.key)) : null,
        x.busy && !x.ignored ? null : btn(x.ignored ? '恢复' : '永久跳过', () => act(x.ignored ? 'restore' : 'skip', [x.key]))));
  }
  async function lookup(x, target) {
    target.textContent = '正在按题名查询 OpenAlex…';
    const r = await post('/api/lit/gaps/lookup', { key: x.key });
    if (!r?.matches?.length) { target.textContent = r?.msg || '未找到 DOI，请检查原始来源'; return; }
    target.replaceChildren('核对后仅用于这次补齐，保留原条目元数据。', ...r.matches.map(m =>
      h('div', {}, h('a', { href: 'https://doi.org/' + m.doi, text: m.title + ' · ' + m.doi, rel: 'noopener noreferrer', target: '_blank' }),
        ' · ' + [m.year, ...m.authors].filter(Boolean).join(' · '), btn('确认并补齐', () => act('retry', [x.key], m.doi)))));
  }
  async function enqueue() {
    if (pending) return;
    // Snapshot the reviewed scope before live queue updates change the list.
    const rows = visible.filter(x => batchable(x) && (!selected.size || selected.has(x.key)));
    if (!rows.length) return;
    pending = true; selection();
    let queued = 0, skipped = 0, why = '';
    try {
      for (let i = 0; i < rows.length; i += 20) {
        const chunk = rows.slice(i, i + 20);
        message.textContent = '已处理 ' + i + ' / ' + rows.length;
        const r = await post('/api/lit/gaps', { action: 'batch', keys: chunk.map(x => x.key),
          expected: Object.fromEntries(chunk.map(x => [x.key, x.doi])) });
        if (!r?.results) { why = r?.msg || '提交中断，请刷新核对'; break; }
        for (const x of r.results) {
          if (x.ok) { queued++; selected.delete(x.key); }
          else { skipped++; why ||= x.msg; }
        }
      }
    } catch { why = '连接中断，请刷新核对'; }
    finally {
      message.textContent = '已排队 ' + queued + ' / ' + rows.length + (skipped ? ' · 跳过 ' + skipped : '') + (why ? ' · ' + why : '');
      pending = false; selection(); await refresh();
    }
  }
  async function act(action, keys, doi) {
    if (pending || !keys.length) return;
    pending = true; selection(); message.textContent = '处理中…';
    try {
      const r = await post('/api/lit/gaps', { action, keys, doi });
      const ok = r?.results?.filter(x => x.ok) || [], skipped = r?.results?.filter(x => !x.ok) || [];
      for (const item of ok) selected.delete(item.key);
      message.textContent = r?.msg || (r?.results ? (action === 'retry' ? '已排队 ' : action === 'skip' ? '已永久跳过 ' : '已恢复 ') + ok.length + ' 条' +
        (skipped.length ? ' · 跳过 ' + skipped.length + ' 条，' + skipped[0].msg : '') : '请求失败，请刷新核对');
      await refresh();
    } finally { pending = false; selection(); }
  }
  async function refresh() {
    const n = ++generation;
    const res = await get('/api/lit/gaps');
    if (n !== generation) return;
    if (!res) { message.textContent = '读取失败，请重试'; return; }
    data = res;
    const unique = arr => [...new Set(arr)].sort((a,b) => String(b).localeCompare(String(a), 'zh')).map(v => [v,v]);
    options(reason, '全部原因', Object.entries(labels));
    options(project, '全部项目', unique(data.items.flatMap(x => x.projects)));
    options(col, '全部分类', data.collections.map(x => [x.key, x.name]));
    options(year, '全部年份', unique(data.items.map(x => x.year).filter(Boolean)));
    notes.replaceChildren();
    if (data.error) notes.append(h('p', { text: 'Zotero 离线，当前显示上次的文库记录' }));
    if (data.backlog.length) notes.append(h('details', {}, h('summary', { text: '未见 WebDAV 副本 · ' + data.backlog.length + ' 份' }),
      ...data.backlog.map(x => h('div', {}, btn(x.title || x.key, () => ctx.openItem(x.key)), ' · ' + x.attachment + ' · 首次发现 ' + new Date(x.since).toLocaleString('zh-CN')))));
    if (data.unmatched.length) notes.append(h('details', {}, h('summary', { text: '未匹配到文库条目的失败任务 · ' + data.unmatched.length }),
      ...data.unmatched.map(x => h('div', { text: x.doi + ' · ' + x.id + ' · ' + x.reason }))));
    render();
  }
  function exportMd() {
    const safe = v => String(v).replace(/[\r\n]+/g, ' ').replace(/[\\*_[\]<>]/g, c => '\\' + c);
    const lines = ['# 文献全文简报', '', new Date(data.at).toLocaleString('zh-CN') + ' · 当前筛选 ' + visible.length + ' 条'];
    for (const x of visible) lines.push('', '## ' + safe(x.title || x.key), '', '- ' + safe(x.doi || '无 DOI') + ' · ' + x.key,
      '- ' + safe(x.reason) + ' · 最近记录 ' + date(x.at), '- 建议 · ' + safe(x.action), ...(x.ignored ? ['- ' + safe(x.skipReason || '已永久跳过')] : []), ...(x.last && x.last !== x.reason ? ['- 上次失败 · ' + safe(x.last)] : []));
    if (data.unmatched.length) {
      lines.push('', '## 未匹配到文库条目的失败任务（全库）', '');
      for (const x of data.unmatched) lines.push('- ' + safe(x.doi) + ' · ' + safe(x.id) + ' · ' + safe(x.reason) + ' · ' + date(x.at));
    }
    const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' }));
    const a = h('a', { href: url, download: '待补全文-' + new Date(data.at).toISOString().slice(0, 10) + '.md' });
    a.click(); setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
  return { refresh, onLit(what) {
    if (!el.hidden && /^(library|gaps|pdfq|downloads)$/.test(what)) { clearTimeout(timer); timer = setTimeout(refresh, 600); }
  }, destroy() { clearTimeout(timer); generation++; } };
}

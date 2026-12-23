// Protocol-backed picker (model / permissions / agent) and structured command output card for 糖糖看板.
// Used when a protocol command (/model, /permissions, /agent, /usage, /mcp, /diff, /status...) returns
// structured data instead of opening a remote TUI menu.
import { h } from '../util.js';

export function createPicker({ onPick }) {
  const titleEl = h('b');
  const curEl = h('span', { class: 'pp-cur' });
  const closeBtn = h('button', { class: 'btn bx', type: 'button', text: '×', title: '关闭 (Esc)' });
  const searchIn = h('input', { class: 'field pp-search', type: 'search', placeholder: '筛选名称或 ID…', spellcheck: 'false', hidden: true });
  const listEl = h('div', { class: 'pp-list' });
  const el = h('div', { class: 'proto-picker', hidden: true },
    h('div', { class: 'pp-head' }, h('span', { class: 'pp-t' }, titleEl, curEl), closeBtn),
    searchIn,
    listEl);

  let data = null;
  let provider = 'codex';

  function close() {
    el.hidden = true;
    data = null;
    searchIn.value = '';
    listEl.replaceChildren();
  }
  closeBtn.addEventListener('click', close);

  function cmdFor(item, effort = '') {
    const prefix = (data && data.cmdPrefix) || '/model';
    if (!effort) return `${prefix} ${item.id}`;
    if (provider === 'opencode') return `${prefix} ${item.id}#${effort}`;
    return `${prefix} ${item.id} ${effort}`;
  }

  function render() {
    if (!data) return;
    const q = searchIn.value.trim().toLowerCase();
    const items = (data.items || []).filter((it) => {
      if (!q) return true;
      return `${it.id} ${it.name || ''} ${it.desc || ''}`.toLowerCase().includes(q);
    });
    if (!items.length) {
      listEl.replaceChildren(h('div', { class: 'pp-empty', text: q ? `没有匹配「${searchIn.value.trim()}」的选项` : '暂无可选项' }));
      return;
    }
    listEl.replaceChildren(...items.map((it) => {
      const isCur = !!(data.current && (it.id === data.current || it.name === data.current));
      const mainBtn = h('button', { class: 'pp-main', type: 'button', title: it.desc || it.id },
        h('span', { class: 'pp-mark', text: isCur ? '●' : '' }),
        h('b', { text: it.name || it.id }),
        it.name && it.name !== it.id ? h('code', { text: it.id }) : null,
        it.desc ? h('span', { class: 'pp-desc', text: it.desc }) : null);
      mainBtn.addEventListener('click', () => {
        const cmd = cmdFor(it, '');
        close();
        onPick(cmd);
      });
      const efforts = Array.isArray(it.efforts) && it.efforts.length
        ? h('span', { class: 'pp-efforts' }, ...it.efforts.map((ef) => {
          const active = isCur && data.effort && data.effort === ef;
          const b = h('button', { class: 'rchip' + (active ? ' on' : ''), type: 'button', text: ef, title: `选择 ${it.id} (${ef})` });
          b.addEventListener('click', (e) => {
            e.stopPropagation();
            const cmd = cmdFor(it, ef);
            close();
            onPick(cmd);
          });
          return b;
        }))
        : null;
      return h('div', { class: 'pp-row' + (isCur ? ' cur' : '') }, mainBtn, efforts);
    }));
  }

  searchIn.addEventListener('input', render);
  searchIn.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
  });

  function show(picker, prov = 'codex') {
    if (!picker || !Array.isArray(picker.items)) return;
    data = picker;
    provider = prov;
    titleEl.textContent = picker.title || '选择';
    curEl.textContent = picker.current ? `当前：${picker.current}${picker.effort ? ' · ' + picker.effort : ''}` : '';
    searchIn.value = '';
    searchIn.hidden = picker.items.length <= 6;
    el.hidden = false;
    render();
    if (!searchIn.hidden) searchIn.focus();
  }

  return { el, show, close, get open() { return !el.hidden; } };
}

export function createCmdOut({ onNote = () => {} } = {}) {
  const titleEl = h('b');
  const copyBtn = h('button', { class: 'btn bx', type: 'button', text: '复制' });
  const closeBtn = h('button', { class: 'btn bx', type: 'button', text: '关闭' });
  const preEl = h('pre', { class: 'co-body' });
  const el = h('div', { class: 'cmdout', hidden: true },
    h('div', { class: 'co-head' }, titleEl, h('span', { class: 'co-acts' }, copyBtn, closeBtn)),
    preEl);

  let currentText = '';
  closeBtn.addEventListener('click', () => { el.hidden = true; currentText = ''; });
  copyBtn.addEventListener('click', () => {
    if (!currentText) return;
    navigator.clipboard.writeText(currentText).then(() => onNote('已复制命令输出'), () => onNote('复制失败', true));
  });

  return {
    el,
    show(cmd, text) {
      if (!text) return;
      currentText = String(text);
      titleEl.textContent = `命令输出 · ${String(cmd || '').slice(0, 60)}`;
      preEl.textContent = currentText;
      el.hidden = false;
    },
    close() { el.hidden = true; currentText = ''; },
    get open() { return !el.hidden; },
  };
}

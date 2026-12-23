// Slash command suggestions in 糖糖看板's reply box, like Claude Code's own: type "/" and the commands that match show
// above the box -- the built-in ones here, plus the machine's own commands, skills and plugin commands (sent by its
// agent, /api/commands). ↑ ↓ choose, Tab (or Enter, unless the command is already typed out) fills it in, Esc closes;
// on a phone, tap one.
import { h } from '../util.js';

const BUILTIN = [
  ['add-dir', '添加一个工作目录'], ['agents', '管理子代理'], ['btw', '顺带问一句，不打断当前任务'], ['clear', '清空对话，重新开始'],
  ['compact', '压缩上下文（可附要点）'], ['config', '打开设置'], ['context', '查看上下文占用'], ['cost', '本次会话的花费和用时'],
  ['doctor', '检查安装和配置'], ['exit', '退出 Claude Code'], ['export', '导出这段对话'], ['feedback', '反馈问题'],
  ['help', '帮助和命令列表'], ['hooks', '管理 hooks'], ['ide', '连接 IDE'], ['init', '为项目生成 CLAUDE.md'],
  ['login', '登录'], ['logout', '退出登录'], ['mcp', '管理 MCP 服务器'], ['memory', '编辑记忆文件（CLAUDE.md）'],
  ['model', '切换模型'], ['output-style', '切换输出风格'], ['permissions', '权限规则'], ['plugin', '管理插件'],
  ['pr-comments', '读取 PR 评论'], ['release-notes', '更新说明'], ['rename', '重命名这个会话'], ['resume', '恢复以前的会话'],
  ['review', '审查 PR'], ['rewind', '回退到之前的某一步'], ['security-review', '安全审查当前改动'], ['status', '版本、模型、账号等状态'],
  ['statusline', '设置状态栏'], ['terminal-setup', '终端按键设置'], ['theme', '切换配色'], ['todos', '当前待办'],
  ['usage', '用量和限额'], ['vim', 'Vim 编辑模式'],
].map(([name, desc]) => ({ name, desc, src: 'builtin' }));

const MAX = 8, CACHE_MS = 5 * 60e3;

const CODEX_PROTO = new Set([
  'model', 'permissions', 'status', 'pwd', 'goal', 'rename', 'queue', 'compact', 'usage',
  'mcp', 'hooks', 'skills', 'plugins', 'fork', 'archive', 'unarchive', 'delete', 'revert', 'rewind', 'review', '!', 'interrupt',
]);
const CODEX = [
  ['model', '切换模型和推理强度（无参打开选择器）'], ['permissions', '查看或切换权限档位（--menu 开终端菜单）'],
  ['status', '查询模型、目录与会话状态'], ['usage', '查看账户额度与会话用量'], ['review', '代码审查（支持 branch / commit / 指令）'],
  ['compact', '压缩上下文'], ['rename', '重命名当前会话'], ['fork', '从当前会话分支'],
  ['revert', '列出轮次或回退对话（/revert <turnId>）'], ['rewind', '同 /revert，回退对话记录'],
  ['archive', '归档会话'], ['unarchive', '取消归档会话'], ['delete', '删除会话（需带 --confirm）'],
  ['goal', '查看或设置目标，支持 pause、resume 和 clear'], ['queue', '追加消息到队列'],
  ['pwd', '查看工作目录'], ['!', '在会话上下文执行 Shell 命令'], ['interrupt', '中断当前执行轮次'],
  ['mcp', '查看 MCP 服务器状态'], ['hooks', '查看已加载 hooks'], ['skills', '查看可用技能'], ['plugins', '浏览插件清单'],
  ['plan', '切换计划模式'], ['resume', '恢复已有会话'], ['new', '开始新会话'], ['clear', '清屏并开始新会话'],
  ['diff', '查看代码改动'], ['init', '生成 AGENTS.md'], ['cd', '切换工作目录'], ['config', '配置 Codex'],
  ['apps', '管理应用'], ['memories', '管理记忆'], ['experimental', '实验功能'],
  ['agents', '查看代理'], ['subagents', '切换子代理'], ['btw', '开启旁支对话'], ['side', '旁支会话'],
  ['worktree', '在新工作树中继续'], ['app', '在桌面应用继续'], ['copy', '复制回复'], ['export', '导出对话'],
  ['mention', '引用文件'], ['recap', '总结当前会话'], ['presets', '管理预设'], ['ide', '连接编辑器'],
  ['import', '导入配置和会话'], ['voice', '语音设置'], ['keymap', '快捷键设置'], ['vim', '切换 Vim 输入'],
  ['theme', '选择主题'], ['pets', '终端宠物'], ['title', '设置终端标题'], ['statusline', '设置状态行'],
  ['raw', '切换原始输出'], ['tui', '选择终端模式'], ['warnings', '查看警告'], ['daemon', '管理后台服务'],
  ['rc', '管理远程控制'], ['logout', '退出登录'], ['setup-default-sandbox', '配置沙箱'], ['auto-review', '重新审查操作'],
  ['persistent', '持续模式'], ['debug-config', '查看配置来源'], ['rollout', '查看记录路径'],
  ['ps', '查看后台终端'], ['stop', '停止后台终端'], ['exit', '退出当前终端界面'], ['quit', '退出 Codex'], ['feedback', '提交反馈'],
].map(([name, desc]) => ({ name, desc, src: 'builtin', mode: CODEX_PROTO.has(name) ? 'proto' : 'menu' }));

const AGY = [
  ['model', '切换模型'], ['effort', '设置推理强度（Effort Level）'], ['permissions', '查看和设置权限模式'],
  ['plan', '切换计划模式（Plan Mode）'], ['config', '打开 Antigravity 设置'], ['settings', '打开 Antigravity 设置'],
  ['compact', '压缩上下文'], ['resume', '恢复已有对话'], ['diff', '查看代码改动'], ['agents', '管理子代理'],
  ['skills', '查看和管理技能'], ['hooks', '查看和管理 hooks'], ['mcp', '管理 MCP 服务器'], ['plugin', '管理插件'],
  ['artifact', '查看当前会话的 Artifacts'], ['tasks', '查看后台任务'], ['usage', '查看用量'], ['credits', '查看额度'],
  ['goal', '开启长时自动目标模式'], ['schedule', '设置定时或周期任务'], ['browser', '浏览器自动化模式'],
  ['grill-me', '交互式访谈对齐方案'], ['teamwork', '多代理协同工作模式'], ['learn', '沉淀经验到自定义规则'],
  ['boost', '深度思考与多视角验证'], ['btw', '顺带一问'], ['help', '帮助和命令列表'], ['exit', '退出 Antigravity'], ['quit', '退出 Antigravity'],
].map(([name, desc]) => ({ name, desc, src: 'builtin' }));

// OpenCode runs through its server API (no remote TUI menus): list only server-backed commands here.
const OPENCODE = [
  ['model', '切换模型（无参打开选择器，或 provider/id）'], ['agent', '切换 Agent / 模式（无参打开选择器）'],
  ['compact', '压缩上下文'], ['rename', '重命名当前会话'], ['fork', '从当前会话分支'],
  ['undo', '撤销上一轮对话与改动'], ['redo', '清除回退 / 重做'], ['diff', '查看会话代码改动'],
  ['bg', '将当前阻塞工具转入后台'], ['status', '查看当前模型、Agent 与上下文占用'],
  ['mcp', '查看 MCP 服务器状态'], ['usage', '查看用量限额'], ['inbox', '查看排队消息（clear 清空）'],
  ['!', '在会话上下文执行 Shell 命令'], ['reload', '重载配置和插件'], ['interrupt', '中断当前执行'],
  ['init', '初始化项目 AGENTS.md'], ['review', '审查代码改动'], ['goal', '设置或管理长期目标'],
].map(([name, desc]) => ({ name, desc, src: 'builtin', mode: 'proto' }));

export function createSlash({ say, machine, provider = () => 'claude', via = () => 'terminal', onFill }) {
  const el = h('div', { class: 'slash', hidden: true });
  const cache = new Map();                           // machine -> { at, list }
  let items = [], idx = 0, prefix = null;

  async function own(m, p) {
    const key = m + '|' + p, c = cache.get(key);
    if (c && Date.now() - c.at < CACHE_MS) return c.list;
    cache.set(key, { at: Date.now(), list: c ? c.list : [] });
    try { const r = await fetch('/api/commands?machine=' + encodeURIComponent(m) + '&provider=' + p); if (r.ok) cache.set(key, { at: Date.now(), list: (await r.json()).list || [] }); } catch {}
    return cache.get(key).list;
  }
  // the command word being typed: "/" at the very start, the caret still inside the word
  function token() {
    const v = say.value, c = say.selectionStart;
    if (!(v.startsWith('/') || (provider() === 'codex' && v.startsWith('$'))) || say.selectionEnd !== c) return null;
    const word = v.slice(1, c);
    return /\s/.test(word) ? null : word;
  }
  async function refresh() {
    const t = say.disabled ? null : token();
    if (t == null) return close();
    const m = machine();
    const p = provider(), leader = say.value[0];
    const all = [...(m ? await own(m, p) : []), ...(leader === '$' ? [] : p === 'codex' ? CODEX : p === 'agy' ? AGY : p === 'opencode' ? OPENCODE : BUILTIN)];
    if (say.disabled || token() !== t || provider() !== p || machine() !== m || say.value[0] !== leader) return;
    const low = t.toLowerCase();
    const starts = all.filter((c) => c.name.toLowerCase().startsWith(low));
    const inside = low ? all.filter((c) => !c.name.toLowerCase().startsWith(low) && c.name.toLowerCase().includes(low)) : [];
    const seen = new Set();
    items = [...starts, ...inside].filter((c) => !seen.has(c.name) && seen.add(c.name)).slice(0, MAX);
    if (!items.length) return close();
    if (prefix !== t) idx = 0;
    prefix = t;
    render();
  }
  function badgeOf(c) {
    if (c.src !== 'builtin') return c.src === 'skill' ? '技能' : '自定义';
    const p = provider(), v = via();
    if (p === 'codex' && v === 'codex-api') return c.mode === 'proto' ? '直连' : '菜单';
    if (p === 'opencode') return '直连';
    return '';
  }
  function render() {
    el.replaceChildren(...items.map((c, i) => {
      const tag = badgeOf(c);
      return h('div', { class: 'sl' + (i === idx ? ' on' : ''), dataset: { i } },
        h('b', { text: trigger(c) + c.name }), h('span', { text: c.desc || '' }), tag ? h('i', { class: tag === '直连' ? 'proto' : '', text: tag }) : null);
    }));
    el.hidden = false;
  }
  function close() { el.hidden = true; items = []; prefix = null; }
  const trigger = (c) => provider() === 'codex' && c.src === 'skill' ? '$' : '/';
  function fill(i) {
    const c = items[i]; if (!c) return;
    const v = say.value, end = say.selectionStart;
    say.value = trigger(c) + c.name + ' ' + v.slice(end).replace(/^\S*\s?/, '');
    const pos = c.name.length + 2;
    say.setSelectionRange(pos, pos);
    close();
    onFill();
  }
  // (capture: before the box's own keys -- Enter sends, keys go to the terminal when it is empty)
  say.addEventListener('keydown', (e) => {
    if (el.hidden || e.isComposing) return;
    const stop = () => { e.preventDefault(); e.stopImmediatePropagation(); };
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { idx = (idx + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length; render(); stop(); }
    else if (e.key === 'Tab' && !e.shiftKey) { fill(idx); stop(); }
    else if (e.key === 'Enter' && !e.shiftKey && say.value.trim() !== trigger(items[idx]) + items[idx].name) { fill(idx); stop(); }
    else if (e.key === 'Escape') { close(); stop(); }
  }, true);
  say.addEventListener('input', refresh);
  say.addEventListener('click', refresh);
  say.addEventListener('blur', () => setTimeout(close, 150));
  el.addEventListener('pointerdown', (e) => { const r = e.target.closest('.sl'); if (r) { e.preventDefault(); fill(+r.dataset.i); } });
  return { el, close };
}

'use strict';
const cli = require('./codex-cli');
const { sendMultiline } = require('./cli-common');
const { setTimeout: sleep } = require('node:timers/promises');

// UI-only commands belong to a native client, never to the daemon's console.
// Retain the menu for navigation, but detach after commands that change threads.
async function target(bridge, s) {
  const t = s.codexMenu;
  if (!t) return null;
  if (t.thread === s.rawSession && t.identity && await bridge.identity(t.pid) === t.identity) return t.pid;
  delete s.codexMenu;
  return null;
}

async function open(bridge, s, text, command = cli.command) {
  if (s.menuOpening) return { ok: false, msg: '正在打开 Codex 菜单' };
  s.menuOpening = true;
  try {
    if (!/^[a-f0-9-]{36}$/i.test(s.rawSession) || !s.cwd) throw Error('缺少会话 ID 或工作目录');
    let pid = await target(bridge, s);
    if (!pid || s.codexMenu.switching) {
      const c = command();
      if (!c) throw Error('找不到 Codex CLI');
      const root = await bridge.launch(c.exe, [...c.args, '--remote', 'unix://', 'resume', s.rawSession], s.cwd);
      pid = root && await cli.started(bridge, root, 10);
      const identity = pid && await bridge.identity(pid);
      if (!identity || pid === s.claudePid || require('./codex-daemon').isDaemon(pid)) throw Error('未找到独立的 Codex 界面');
      s.codexMenu = { pid, identity, thread: s.rawSession };
    }
    for (let i = 0; i < 20; i++) {
      const screen = await bridge.screen(pid);
      if (screen && /(?:^|\n)\s*›\s+/m.test(screen) && !/enter (?:confirm|select)|esc back|trust this|Hooks need review/i.test(screen)) {
        if (await target(bridge, s) !== pid) break;
        if (/^\/(?:new|resume|fork|clear|agent|agents|side|delete|archive|worktree|quit|exit)\b/.test(text)) s.codexMenu.switching = true;
        const sent = await sendMultiline(bridge, pid, text);
        if (!sent.ok) return { ok: false, msg: sent.err };
        await sleep(300);
        const frame = await bridge.screen(pid);
        return { ok: true, screen: frame || '', msg: '已交给 Codex 界面，请查看菜单或终端画面' };
      }
      await sleep(250);
    }
    return { ok: false, msg: 'Codex 界面尚未就绪，请检查终端提示后重试' };
  } catch (err) { return { ok: false, msg: err.message }; }
  finally { s.menuOpening = false; }
}

module.exports = { open, target };

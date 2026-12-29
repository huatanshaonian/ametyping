// Active adoption of Linux interactive CLI processes into ame-headless's session table:
// 1) Right after tmux `new-session` resumes a conversation (`agy --conversation`, `codex resume`, etc.), register
//    the PID and tmux pane immediately instead of waiting for a hook that may not fire until the first user message.
// 2) Before launching a duplicate tmux session or failing a send, scan /proc for an already-running process serving
//    that conversation and adopt it back into `sessions.map`.
'use strict';
const os = require('os');
const { transcriptOf, projectOf } = require('../app/running-sessions');

const SHELL_COMM_RE = /^(sh|dash|bash|zsh|fish|ash|ksh)$/;

function createLinuxAdopter({
  sessions,
  proc,
  providers = {},
  home = () => os.homedir(),
  pollIntervalMs = 250,
  pollMaxTries = 24,
} = {}) {
  const execWatchers = new Map(); // pid -> timer

  function stopExecWatch(pid) {
    const t = execWatchers.get(pid);
    if (t) {
      clearTimeout(t);
      execWatchers.delete(pid);
    }
  }

  function rememberProvider(s) {
    if (!s || !s.provider) return;
    const spec = providers[s.provider];
    if (spec && spec.registry && typeof spec.registry.remember === 'function') {
      try { spec.registry.remember(s); } catch {}
    }
  }

  function fillMetadata(s, cwd) {
    const useCwd = cwd || s.cwd || '';
    if (useCwd && !s.cwd) s.cwd = useCwd;
    if (s.cwd && !s.project) s.project = projectOf(s.cwd);
    const spec = providers[s.provider];
    if (spec && spec.records) {
      if (!s.title && typeof spec.records.titleOf === 'function') {
        try { s.title = spec.records.titleOf(s.rawSession) || undefined; } catch {}
      }
      if (!s.transcript && typeof spec.records.fileOf === 'function') {
        try { s.transcript = spec.records.fileOf(s.rawSession) || undefined; } catch {}
      }
    } else if (s.provider === 'claude' && s.cwd && !s.transcript) {
      try { s.transcript = transcriptOf(home(), s.cwd, s.rawSession) || undefined; } catch {}
    }
  }

  function watchExecComm(s, pid) {
    stopExecWatch(pid);
    let tries = 0;
    const step = () => {
      execWatchers.delete(pid);
      if (!s || s.claudePid !== pid || s.state === 'ended') return;
      const curComm = proc.comm(pid);
      if (curComm == null) return;
      const tgt = s.target || proc.tmuxPaneOf(pid);
      if (tgt) s.target = tgt;
      if (!SHELL_COMM_RE.test(curComm)) {
        s.claudeComm = curComm;
        s.processIdentity = proc.identity(pid);
        if (!s.env) {
          const env = proc.environ(pid);
          delete env.TMUX; delete env.TMUX_PANE;
          if (env.PATH) s.env = env;
        }
        rememberProvider(s);
        return;
      }
      if (++tries < pollMaxTries) {
        const t = setTimeout(step, pollIntervalMs);
        if (t.unref) t.unref();
        execWatchers.set(pid, t);
      }
    };
    const t = setTimeout(step, pollIntervalMs);
    if (t.unref) t.unref();
    execWatchers.set(pid, t);
  }

  function adoptProcess(id, info, { cwd = '' } = {}) {
    const parsed = proc.parseSessionId(id);
    if (!parsed || !info || !Number.isInteger(info.pid) || info.pid <= 0) return null;
    const s = sessions.ensure(id, { provider: parsed.provider, rawSession: parsed.rawId });
    const now = Date.now();
    const rawComm = info.comm || proc.comm(info.pid) || '';
    const isShell = Boolean(rawComm && SHELL_COMM_RE.test(rawComm));
    const target = info.target || proc.tmuxPaneOf(info.pid) || s.target || null;

    s.provider = parsed.provider;
    s.rawSession = parsed.rawId;
    s.claudePid = info.pid;
    // While the pane's shell has not yet `exec`'d into the CLI binary, keep claudeComm=null so
    // proc.alive(pid, null) does not falsely mark the session ended the moment `exec` replaces `sh`.
    s.claudeComm = isShell ? null : (rawComm || null);
    s.processIdentity = proc.identity(info.pid);
    s.headless = false;
    s.codexDaemon = false;
    s.target = target;
    if (!s.state || s.state === 'ended') s.state = 'idle';
    s.last = now;
    if (info.env && info.env.PATH) {
      const env = { ...info.env };
      delete env.TMUX; delete env.TMUX_PANE;
      s.env = env;
    } else if (!s.env) {
      const env = proc.environ(info.pid);
      delete env.TMUX; delete env.TMUX_PANE;
      if (env.PATH) s.env = env;
    }
    fillMetadata(s, cwd);
    if (isShell || !s.claudeComm || !s.target) {
      watchExecComm(s, info.pid);
    } else {
      rememberProvider(s);
    }
    return s;
  }

  function findOrAdoptRunning(id, { cwd = '' } = {}) {
    if (!id || String(id).startsWith('opencode:')) return null;
    const existing = sessions.map.get(id);
    if (existing && existing.claudePid && proc.alive(existing.claudePid, existing.claudeComm)) {
      if (!existing.target) {
        const tgt = proc.tmuxPaneOf(existing.claudePid);
        if (tgt) existing.target = tgt;
      }
      return { s: existing, adopted: false };
    }
    const found = proc.findRunningBySession(id);
    if (!found) return null;
    const s = adoptProcess(id, found, { cwd });
    return s ? { s, adopted: true } : null;
  }

  function dispose() {
    for (const t of execWatchers.values()) clearTimeout(t);
    execWatchers.clear();
  }

  return { adoptProcess, findOrAdoptRunning, dispose };
}

module.exports = { createLinuxAdopter, SHELL_COMM_RE };

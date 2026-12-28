'use strict';
// One long-lived SSH connection per Sugon center, shared by every ssh/rsync/scp call on the gateway
// (OpenSSH multiplexing), so a busy queue never turns into a burst of fresh logins that the centers' firewalls ban.
//
// The master runs in its own transient systemd user unit (ame-sshmux-<host>, ControlPersist=10m): each Sugon job runs
// in its own unit, and a master started by `ControlMaster auto` inside one would be killed with that job's unit,
// cutting the other jobs' transfers. Clients use ControlMaster=no: with no live master they fall back to a direct
// connection, exactly as before. Off Linux (no systemd, Windows OpenSSH without multiplexing) nothing changes.
const os = require('os');
const fs = require('fs');
const path = require('path');

const CONTROL_PATH = '~/.ssh/cm-%r@%h:%p';
const PERSIST = '10m';
const RECHECK_MS = 30000;

function muxEnabled(platform = process.platform) {
  return platform === 'linux' && process.env.AME_SUGON_SSH_MUX !== '0';
}

const clientOpts = (enabled) => (enabled ? ['-o', 'ControlMaster=no', '-o', `ControlPath=${CONTROL_PATH}`] : []);

function createSshMux({ execFn, platform = process.platform, now = () => Date.now(), home = os.homedir() } = {}) {
  const enabled = muxEnabled(platform);
  const lastOk = new Map(); // host -> ts of the last confirmed live master (per process)
  const starting = new Map(); // host -> in-flight ensure promise

  async function stalePath(host) {
    const g = await execFn('ssh', ['-G', host], { timeoutMs: 5000 });
    if (!g.ok) return '';
    const kv = {};
    for (const line of String(g.stdout || '').split(/\r?\n/)) {
      const m = /^(\S+)\s+(.*)$/.exec(line.trim());
      if (m && !(m[1] in kv)) kv[m[1].toLowerCase()] = m[2].trim();
    }
    if (!kv.user || !kv.hostname || !kv.port) return '';
    return path.join(home, '.ssh', `cm-${kv.user}@${kv.hostname}:${kv.port}`);
  }

  async function ensureOnce(host) {
    const chk = await execFn('ssh', ['-O', 'check', '-o', `ControlPath=${CONTROL_PATH}`, host], { timeoutMs: 5000 });
    if (chk.ok) return true;
    // a socket left by a killed master makes the new master skip multiplexing: remove it first
    try { const p = await stalePath(host); if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch {}
    const unit = 'ame-sshmux-' + String(host).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 60);
    // another process may be starting the same unit at the same time: its "already loaded" failure is harmless
    await execFn('systemd-run', ['--user', `--unit=${unit}`, '--collect', '-p', 'Type=forking', '-p', 'TimeoutStartSec=30',
      'ssh', '-M', '-N', '-f', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=30',
      '-o', `ControlPath=${CONTROL_PATH}`, '-o', `ControlPersist=${PERSIST}`, host], { timeoutMs: 40000 });
    const again = await execFn('ssh', ['-O', 'check', '-o', `ControlPath=${CONTROL_PATH}`, host], { timeoutMs: 5000 });
    return again.ok;
  }

  // Make sure the center's master is up (cheap local socket check; no network when it already is)
  async function ensure(host) {
    if (!enabled || !host) return false;
    const t = lastOk.get(host) || 0;
    if (now() - t < RECHECK_MS) return true;
    if (!starting.has(host)) {
      starting.set(host, ensureOnce(host).catch(() => false).then((ok) => {
        starting.delete(host);
        if (ok) lastOk.set(host, now()); else lastOk.delete(host);
        return ok;
      }));
    }
    return starting.get(host);
  }

  // ssh args for one remote command: [-n, timeouts, BatchMode, mux opts, host, cmd]
  async function ssh(host, cmd, { connectTimeout = 10 } = {}) {
    await ensure(host);
    return ['-n', '-o', `ConnectTimeout=${connectTimeout}`, '-o', 'BatchMode=yes', ...clientOpts(enabled), host, cmd];
  }

  // the `-e` value for rsync, and the extra options for scp
  async function rsyncShell(host) { await ensure(host); return ['ssh', '-o', 'BatchMode=yes', ...clientOpts(enabled)].join(' '); }
  async function scpOpts(host) { await ensure(host); return ['-o', 'BatchMode=yes', ...clientOpts(enabled)]; }

  return { enabled, ensure, ssh, rsyncShell, scpOpts };
}

module.exports = { createSshMux, CONTROL_PATH, muxEnabled };

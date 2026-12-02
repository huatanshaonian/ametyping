// Local Git version mirror for unified memory (dataDir/memory-git).
// Every memory save, auto-approval, or rollback exports clean Markdown files and records an atomic git commit.
// Non-fatal: if git is unavailable on a host, SQLite memory_revisions remains the primary authoritative history.
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function slugify(s) {
  return String(s || 'item')
    .trim()
    .replace(/[\\/:*?"<>|\r\n]+/g, '-')
    .replace(/\s+/g, '_')
    .slice(0, 60) || 'item';
}

function createMemoryGit(dataDir) {
  const repoDir = path.join(dataDir, 'memory-git');
  let gitReady = null; // null = unchecked, true = ready, false = unavailable

  function runGit(args) {
    return execFileSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 10000,
    }).trim();
  }

  function ensureRepo() {
    if (gitReady === false) return false;
    try {
      fs.mkdirSync(repoDir, { recursive: true, mode: 0o700 });
      if (!fs.existsSync(path.join(repoDir, '.git'))) {
        runGit(['init']);
        runGit(['config', 'user.name', 'Windose Memory']);
        runGit(['config', 'user.email', 'memory@windose.local']);
        runGit(['config', 'core.quotepath', 'false']);
      }
      gitReady = true;
      return true;
    } catch {
      gitReady = false;
      return false;
    }
  }

  function relPathFor(m) {
    const scope = ['global', 'machine', 'project'].includes(m.scope) ? m.scope : 'global';
    const sub = scope === 'global' ? 'global' : path.join(scope, slugify(m.owner || 'unknown'));
    const idShort = String(m.id || '').slice(0, 8) || '00000000';
    return path.join(sub, `${slugify(m.name)}-${idShort}.md`);
  }

  function renderFile(m) {
    const meta = [
      '---',
      `id: ${m.id}`,
      `scope: ${m.scope}`,
      ...(m.owner ? [`owner: ${m.owner}`] : []),
      `tier: ${m.tier || 'rule'}`,
      `revision: ${m.revision}`,
      `enabled: ${m.enabled ? 'true' : 'false'}`,
      `source: ${m.source || ''}`,
      '---',
      '',
      `# ${m.name}`,
      '',
      String(m.body || '').trimEnd(),
      '',
    ];
    return meta.join('\n');
  }

  function walkMd(dir, out = []) {
    if (!fs.existsSync(dir)) return out;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkMd(full, out);
      else if (ent.name.endsWith('.md')) out.push(full);
    }
    return out;
  }

  function syncCommit(memories = [], message = 'memory: update') {
    if (!ensureRepo()) return null;
    try {
      const keep = new Set();
      for (const m of memories) {
        if (!m || !m.id) continue;
        const rel = relPathFor(m);
        const abs = path.join(repoDir, rel);
        keep.add(path.resolve(abs));
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        const content = renderFile(m);
        let prev = '';
        try { prev = fs.readFileSync(abs, 'utf8'); } catch {}
        if (prev !== content) fs.writeFileSync(abs, content, 'utf8');
      }
      for (const existing of walkMd(repoDir)) {
        if (!keep.has(path.resolve(existing))) {
          try { fs.unlinkSync(existing); } catch {}
        }
      }
      const st = runGit(['status', '--porcelain']);
      if (!st) return null;
      runGit(['add', '-A']);
      const cleanMsg = String(message || 'memory: update').replace(/[\r\n]+/g, ' ').slice(0, 200);
      runGit(['commit', '-m', cleanMsg]);
      return runGit(['rev-parse', '--short', 'HEAD']);
    } catch {
      return null;
    }
  }

  function log(limit = 30) {
    if (!ensureRepo()) return [];
    try {
      const raw = runGit(['log', `-n`, String(Math.max(1, Math.min(100, limit))), '--format=%h\t%ct\t%s']);
      if (!raw) return [];
      return raw.split(/\r?\n/).filter(Boolean).map((line) => {
        const [sha, ts, ...rest] = line.split('\t');
        return { sha, ts: Number(ts) * 1000, message: rest.join('\t') };
      });
    } catch {
      return [];
    }
  }

  return { repoDir, syncCommit, log };
}

module.exports = { createMemoryGit };

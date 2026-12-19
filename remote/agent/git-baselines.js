// Per-node git HEAD at launch / task claim, kept on the machine the node runs on. collectGitAudit uses it as the
// diff base when the node works in place (no worktree baseline file), so commits made since then are counted as
// the node's changes instead of the clean worktree being reported as "no changes".
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const NODE_ID_RE = /^node_[A-Za-z0-9_-]{4,40}$/;
const SHA_RE = /^[0-9a-f]{40}$/i;
const MAX_ENTRIES = 300;
const MAX_AGE_MS = 30 * 24 * 3600e3;

function createGitBaselines({ file = path.join(os.homedir(), '.ametyping', 'mesh-git-baselines.json'), now = () => Date.now() } = {}) {
  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      return raw && typeof raw === 'object' && raw.nodes && typeof raw.nodes === 'object' ? raw.nodes : {};
    } catch {
      return {};
    }
  }

  function record(nodeId, headSha) {
    if (!NODE_ID_RE.test(String(nodeId || '')) || !SHA_RE.test(String(headSha || ''))) return false;
    const nodes = load();
    const t = now();
    nodes[nodeId] = { headSha: String(headSha).toLowerCase(), at: t };
    const kept = Object.entries(nodes)
      .filter(([, v]) => v && SHA_RE.test(v.headSha) && t - (Number(v.at) || 0) < MAX_AGE_MS)
      .sort((a, b) => (b[1].at || 0) - (a[1].at || 0))
      .slice(0, MAX_ENTRIES);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ nodes: Object.fromEntries(kept) }, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, file);
      return true;
    } catch {
      return false;
    }
  }

  function headOf(nodeId) {
    if (!NODE_ID_RE.test(String(nodeId || ''))) return '';
    const v = load()[nodeId];
    return v && SHA_RE.test(v.headSha) ? v.headSha : '';
  }

  return { record, headOf, file };
}

module.exports = { createGitBaselines };

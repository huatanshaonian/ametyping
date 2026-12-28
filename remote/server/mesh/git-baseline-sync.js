// Per-round git baseline refresh & historical peer-boundary tracking for AmeMesh boundary audits.
'use strict';

const PLATFORM_INTERNAL_GIT_RE = /^\.ame-worktrees(?:\/|$)/;

function isPlatformInternalGitPath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  return PLATFORM_INTERNAL_GIT_RE.test(norm);
}

// Preserve a node's previous boundaries when its contract is narrowed/reassigned so same-cwd peers are not
// falsely flagged for files this node legitimately committed in an earlier round.
function recordHistoricalBoundaries(node, nextBoundaries) {
  if (!node || !Array.isArray(node.boundaries) || !node.boundaries.length) return;
  const nextSet = new Set((Array.isArray(nextBoundaries) ? nextBoundaries : []).map((x) => String(x || '').trim()).filter(Boolean));
  const hist = Array.isArray(node.historicalBoundaries) ? [...node.historicalBoundaries] : [];
  const seen = new Set(hist);
  for (const prev of node.boundaries) {
    const s = String(prev || '').trim();
    if (s && !nextSet.has(s) && !seen.has(s)) {
      seen.add(s);
      hist.push(s);
    }
  }
  if (hist.length) node.historicalBoundaries = hist.slice(-80);
}

// Advance a node's git diff baseline (both on the agent's local mesh-git-baselines.json and on server node.gitBaseline)
// when starting a new round of work after a finished/approved/archived round.
async function refreshNodeBaseline({ sendToAgent, save, node }) {
  if (!node || node.role === 'master' || !node.machine || !node.cwd || typeof sendToAgent !== 'function') return false;
  try {
    const r = await sendToAgent(node.machine, {
      t: 'mesh-git-baseline',
      nodeId: node.id,
      cwd: node.cwd,
    });
    if (!r || !r.ok || !r.gitBaseline || !r.gitBaseline.isGit) return false;
    const files = (Array.isArray(r.gitBaseline.changedFiles) ? r.gitBaseline.changedFiles : [])
      .filter((f) => !isPlatformInternalGitPath(f))
      .slice(0, 200);
    const rawFp = r.gitBaseline.fingerprints && typeof r.gitBaseline.fingerprints === 'object' ? r.gitBaseline.fingerprints : {};
    const fp = {};
    for (const f of files) {
      if (typeof rawFp[f] === 'string' && rawFp[f].length <= 64) fp[f] = rawFp[f];
    }
    node.gitBaseline = {
      files,
      fingerprints: fp,
      headSha: r.gitBaseline.headSha || '',
      capturedAt: Date.now(),
    };
    if (typeof save === 'function') save();
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  isPlatformInternalGitPath,
  recordHistoricalBoundaries,
  refreshNodeBaseline,
};

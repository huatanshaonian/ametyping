'use strict';
// Git worktree lifecycle & zero-token working-tree boundary audit for AmeMesh worker isolation.

const child_process = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const GIT_EXEC_OPTS = { timeout: 10000, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,80}$/;
const NODE_ID_RE = /^node_[a-zA-Z0-9_-]{4,40}$/;
const PLATFORM_INTERNAL_GIT_RE = /^\.ame-worktrees(?:\/|$)/;

function isPlatformInternalGitPath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  return PLATFORM_INTERNAL_GIT_RE.test(norm);
}

function ensureGitInfoExclude(repoRoot, entry = '/.ame-worktrees/') {
  try {
    const rel = execGit(['-C', repoRoot, 'rev-parse', '--git-path', 'info/exclude'], {
      timeout: 1500,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!rel) return;
    const excludeFile = path.resolve(repoRoot, rel);
    fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
    const cur = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
    const lines = cur.split(/\r?\n/).map((l) => l.trim());
    if (lines.includes(entry) || lines.includes('.ame-worktrees') || lines.includes('.ame-worktrees/')) return;
    const prefix = cur.length > 0 && !cur.endsWith('\n') ? '\n' : '';
    fs.writeFileSync(excludeFile, `${cur}${prefix}${entry}\n`, 'utf8');
  } catch {}
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
};
const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function isValidBranchName(name) {
  return Boolean(name && BRANCH_RE.test(name) && !name.includes('..') && !name.startsWith('-'));
}

function execGit(args, opts = GIT_EXEC_OPTS) {
  return child_process.execFileSync('git', args, opts);
}

function resolveWorktreeBase(repoRoot, requestedBase = '') {
  const req = typeof requestedBase === 'string' ? requestedBase.trim() : '';
  const verifyRef = (ref) => {
    try {
      const sha = execGit(['-C', repoRoot, 'rev-parse', '--verify', `${ref}^{commit}`]).trim();
      return /^[0-9a-f]{40}$/i.test(sha) ? sha : '';
    } catch { return ''; }
  };
  if (req) {
    if (!isValidBranchName(req)) return { ok: false, msg: `非法的基线引用 baseRef：${req}` };
    const sha = verifyRef(req);
    if (!sha) return { ok: false, msg: `找不到指定的基线提交或分支 baseRef：${req}` };
    return { ok: true, ref: req, sha };
  }
  // Default (option B): branch from the repository's primary trunk (main / master) latest commit so spawning
  // never accidentally forks off an old checked-out branch; fall back to origin/HEAD or HEAD if neither exists.
  for (const trunk of ['main', 'master']) {
    const sha = verifyRef(`refs/heads/${trunk}`);
    if (sha) return { ok: true, ref: trunk, sha };
  }
  try {
    const sym = execGit(['-C', repoRoot, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).trim();
    if (sym) {
      const sha = verifyRef(sym);
      if (sha) return { ok: true, ref: sym, sha };
    }
  } catch {}
  const headSha = verifyRef('HEAD');
  return { ok: true, ref: 'HEAD', sha: headSha };
}

function createGitWorktree(repoDir, alias = 'worker', requestedBranch = '', requestedBase = '') {
  if (typeof repoDir !== 'string' || !repoDir.trim()) {
    return { ok: false, msg: '目标目录不是 Git 仓库，无法创建 worktree' };
  }
  let repoRoot = '';
  try {
    repoRoot = execGit(['-C', repoDir.trim(), 'rev-parse', '--show-toplevel']).trim();
  } catch {
    return { ok: false, msg: '目标目录不是 Git 仓库，无法创建 worktree' };
  }
  if (!repoRoot) return { ok: false, msg: '目标目录不是 Git 仓库，无法创建 worktree' };
  repoRoot = path.resolve(repoRoot);
  const baseRes = resolveWorktreeBase(repoRoot, requestedBase);
  if (!baseRes.ok) return baseRes;
  const slug = String(alias || 'worker').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'worker';
  const shortId = crypto.randomBytes(3).toString('hex');
  const reqBr = typeof requestedBranch === 'string' ? requestedBranch.trim() : '';
  const branch = isValidBranchName(reqBr) ? reqBr : `mesh/${slug}-${shortId}`;
  const wtBase = path.join(repoRoot, '.ame-worktrees');
  const wtPath = path.join(wtBase, `${slug}-${shortId}`);
  try {
    ensureGitInfoExclude(repoRoot);
    fs.mkdirSync(wtBase, { recursive: true });
    execGit(['-C', repoRoot, 'worktree', 'add', '-b', branch, wtPath, baseRes.ref]);
  } catch (e) {
    const detail = (e && (e.stderr || e.message) ? String(e.stderr || e.message) : '').trim().slice(0, 160);
    return { ok: false, msg: '创建 git worktree 失败' + (detail ? '：' + detail : '') };
  }
  let headSha = '';
  try {
    headSha = execGit(['-C', wtPath, 'rev-parse', 'HEAD']).trim();
    if (/^[0-9a-f]{40}$/i.test(headSha)) {
      const gitMetaRel = execGit(['-C', wtPath, 'rev-parse', '--git-path', 'ame-baseline-head']).trim();
      if (gitMetaRel) {
        fs.writeFileSync(path.resolve(wtPath, gitMetaRel), headSha + '\n', 'utf8');
      }
    } else {
      headSha = '';
    }
  } catch {
    headSha = '';
  }
  // Link top-level and first-level subpackage node_modules into the worktree so CJS/ESM tests run immediately
  const linkNodeModules = (relDir = '') => {
    try {
      const src = relDir ? path.join(repoRoot, relDir, 'node_modules') : path.join(repoRoot, 'node_modules');
      const dstParent = relDir ? path.join(wtPath, relDir) : wtPath;
      const dst = path.join(dstParent, 'node_modules');
      if (fs.existsSync(src) && fs.statSync(src).isDirectory() && fs.existsSync(dstParent) && !fs.existsSync(dst)) {
        fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
      }
    } catch {}
  };
  linkNodeModules('');
  try {
    for (const ent of fs.readdirSync(repoRoot, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === '.ame-worktrees') continue;
      linkNodeModules(ent.name);
    }
  } catch {}
  return {
    ok: true,
    worktreePath: wtPath,
    worktreeBranch: branch,
    worktreeParentRepo: repoRoot,
    worktreeBaseBranch: baseRes.ref,
    worktreeBaseSha: headSha || baseRes.sha || '',
    ...(headSha ? { headSha } : {}),
  };
}

function checkGitWorktree(wtPath, parentRepo = '', branch = '') {
  if (typeof wtPath !== 'string' || !wtPath.trim()) {
    return { ok: false, dirty: false, unmergedCommits: 0, msg: '缺少 worktreePath 参数' };
  }
  const target = path.resolve(wtPath.trim());
  try {
    if (!fs.statSync(target).isDirectory()) {
      return { ok: false, dirty: false, unmergedCommits: 0, msg: 'worktree 目录不存在' };
    }
  } catch {
    return { ok: false, dirty: false, unmergedCommits: 0, msg: 'worktree 目录不存在' };
  }
  let statusOut = '';
  try {
    statusOut = execGit(['-C', target, 'status', '--porcelain']);
  } catch {
    return { ok: false, dirty: false, unmergedCommits: 0, msg: '无法读取 worktree git 状态' };
  }
  const changedCount = String(statusOut || '').split(/\r?\n/).filter((l) => l.trim().length > 0).length;
  const dirty = changedCount > 0;
  let targetBranch = typeof branch === 'string' ? branch.trim() : '';
  if (!targetBranch) {
    try {
      const b = execGit(['-C', target, 'rev-parse', '--abbrev-ref', 'HEAD']).trim();
      if (b && b !== 'HEAD') targetBranch = b;
    } catch {}
  }
  const baseRepo = (typeof parentRepo === 'string' && parentRepo.trim()) ? path.resolve(parentRepo.trim()) : target;
  let unmergedCommits = 0;
  if (isValidBranchName(targetBranch)) {
    try {
      const cnt = execGit(['-C', baseRepo, 'rev-list', '--count', `HEAD..${targetBranch}`]).trim();
      unmergedCommits = Number.parseInt(cnt, 10) || 0;
    } catch {
      unmergedCommits = 0;
    }
  }
  const msg = dirty || unmergedCommits > 0
    ? `存在 ${changedCount} 处未提交改动、${unmergedCommits} 个未合并提交`
    : 'worktree 干净，无未合并提交';
  return { ok: true, dirty, changedCount, unmergedCommits, msg };
}

function removeGitWorktree(wtPath, parentRepo = '', branch = '', force = false) {
  if (typeof wtPath !== 'string' || !wtPath.trim()) {
    return { ok: false, msg: '缺少 worktreePath 参数' };
  }
  const resolvedWt = path.resolve(wtPath.trim());
  const wtParent = path.dirname(resolvedWt);
  const wtName = path.basename(resolvedWt);
  if (path.basename(wtParent) !== '.ame-worktrees' || !wtName || wtName === '.' || wtName === '..') {
    return { ok: false, msg: '安全拦截：只能清理 .ame-worktrees 目录下的 worktree' };
  }
  const repo = (typeof parentRepo === 'string' && parentRepo.trim())
    ? path.resolve(parentRepo.trim())
    : path.dirname(wtParent);
  if (typeof parentRepo === 'string' && parentRepo.trim()) {
    const expectedBase = path.join(repo, '.ame-worktrees');
    const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
    if (norm(wtParent) !== norm(expectedBase)) {
      return { ok: false, msg: '安全拦截：worktree 不属于指定的父仓库 .ame-worktrees 目录' };
    }
  }
  const chk = checkGitWorktree(resolvedWt, repo, branch);
  if (chk.ok && !force && (chk.dirty || chk.unmergedCommits > 0)) {
    return {
      ok: false,
      dirty: chk.dirty,
      unmergedCommits: chk.unmergedCommits,
      msg: '该 worktree 存在未提交改动或未合并提交，请先合并或显式强制删除',
    };
  }
  const args = ['-C', repo, 'worktree', 'remove'];
  if (force) args.push('--force');
  args.push(resolvedWt);
  try {
    execGit(args);
  } catch (e) {
    const detail = (e && (e.stderr || e.message) ? String(e.stderr || e.message) : '').trim().slice(0, 160);
    return { ok: false, msg: '清理 worktree 失败' + (detail ? '：' + detail : '') };
  }
  return { ok: true, msg: '已清理 worktree' };
}

// opts.baseSha: diff base for a node working in place (its HEAD at launch / task claim), used when the
// directory has no worktree baseline file of its own.
function collectGitAudit(cwd, opts = {}) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  const targetDir = cwd.trim();
  try {
    if (!fs.statSync(targetDir).isDirectory()) return null;
  } catch {
    return null;
  }
  let out = '';
  let repoRoot = targetDir;
  try {
    out = execGit(['-C', targetDir, '-c', 'core.quotepath=false', 'status', '--porcelain'], {
      timeout: 2500,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const top = execGit(['-C', targetDir, 'rev-parse', '--show-toplevel'], {
        timeout: 1500,
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      if (top) repoRoot = top;
    } catch {}
  } catch {
    return { checked: true, isGit: false, changedFiles: [], committedFiles: [], fingerprints: {} };
  }

  let headSha = '';
  try {
    const h = execGit(['-C', targetDir, 'rev-parse', 'HEAD'], {
      timeout: 1500,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (/^[0-9a-f]{40}$/i.test(h)) headSha = h;
  } catch {}

  let baseSha = '';
  try {
    const metaRel = execGit(['-C', targetDir, 'rev-parse', '--git-path', 'ame-baseline-head'], {
      timeout: 1500,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (metaRel) {
      const metaAbs = path.resolve(targetDir, metaRel);
      if (fs.existsSync(metaAbs)) {
        const rawBase = fs.readFileSync(metaAbs, 'utf8').trim();
        if (/^[0-9a-f]{40}$/i.test(rawBase)) baseSha = rawBase;
      }
    }
  } catch {}
  if (!baseSha && opts && typeof opts.baseSha === 'string' && /^[0-9a-f]{40}$/i.test(opts.baseSha)) baseSha = opts.baseSha;

  const committedFiles = [];
  if (baseSha && headSha && baseSha !== headSha) {
    try {
      const diffOut = execGit(
        ['-C', targetDir, '-c', 'core.quotepath=false', 'diff', '--name-only', `${baseSha}...HEAD`],
        {
          timeout: 2500,
          encoding: 'utf8',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      const seenCommitted = new Set();
      for (const rawLine of String(diffOut || '').split(/\r?\n/)) {
        let p = rawLine.trim();
        if (!p) continue;
        if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) {
          p = p.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
        }
        p = p.replace(/\\/g, '/');
        if (p && !isPlatformInternalGitPath(p) && !seenCommitted.has(p)) {
          seenCommitted.add(p);
          committedFiles.push(p);
        }
      }
    } catch {}
  }

  const files = [];
  const fingerprints = {};
  for (const line of String(out || '').split(/\r?\n/)) {
    if (!line || line.length < 4) continue;
    let p = line.slice(3).trim();
    if (!p) continue;
    const arrowIdx = p.indexOf(' -> ');
    if (arrowIdx >= 0) p = p.slice(arrowIdx + 4).trim();
    if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) {
      p = p.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    p = p.replace(/\\/g, '/');
    if (p && !isPlatformInternalGitPath(p)) {
      files.push(p);
      if (files.length <= 200) {
        try {
          const st = fs.statSync(path.join(repoRoot, p));
          fingerprints[p] = `${st.size}:${Math.trunc(st.mtimeMs)}`;
        } catch {
          fingerprints[p] = 'deleted';
        }
      }
    }
  }
  return {
    checked: true,
    isGit: true,
    ...(repoRoot ? { repoRoot: String(repoRoot).replace(/\\/g, '/') } : {}),
    ...(headSha ? { headSha } : {}),
    ...(baseSha ? { baseSha } : {}),
    changedFiles: files.slice(0, 200),
    committedFiles: committedFiles.slice(0, 200),
    fingerprints,
  };
}

function commandMatchesNodeId(cmdLine, nodeId) {
  if (typeof cmdLine !== 'string' || !cmdLine || !NODE_ID_RE.test(nodeId)) return false;
  const esc = escapeRegExp(nodeId);
  const assignRe = new RegExp(
    `(?:\\$env:AME_NODE_ID\\s*=\\s*['"]?|\\bset\\s+["']?AME_NODE_ID=|\\bexport\\s+AME_NODE_ID=['"]?|(?:^|[\\s;])AME_NODE_ID=['"]?)${esc}(?=['";\\s]|$)(?![A-Za-z0-9_-])`
  );
  if (assignRe.test(cmdLine)) return true;
  const encRe = /(?:^|\s)-(?:encodedcommand|ec|e)\s+([A-Za-z0-9+/=]{12,})(?=\s|$)/gi;
  let m;
  while ((m = encRe.exec(cmdLine)) !== null) {
    try {
      const decoded = Buffer.from(m[1], 'base64').toString('utf16le');
      if (decoded && assignRe.test(decoded)) return true;
    } catch {}
  }
  return false;
}

function execFileAsync(file, args, opts) {
  return new Promise((resolve) => {
    child_process.execFile(file, args, opts, (err, stdout, stderr) => {
      resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function buildAncestorSet(startPid, byPid) {
  const protectedPids = new Set();
  let cur = startPid;
  while (Number.isInteger(cur) && cur > 0 && !protectedPids.has(cur)) {
    protectedPids.add(cur);
    const info = byPid.get(cur);
    cur = info ? info.ppid : 0;
  }
  return protectedPids;
}

function collectSubtreePids(rootPids, childrenOf, protectedPids) {
  const seen = new Set();
  const ordered = [];
  const queue = [...rootPids];
  while (queue.length > 0) {
    const pid = queue.shift();
    if (!Number.isInteger(pid) || pid <= 0 || seen.has(pid) || protectedPids.has(pid)) continue;
    seen.add(pid);
    ordered.push(pid);
    const kids = childrenOf.get(pid) || [];
    for (const k of kids) {
      if (!seen.has(k) && !protectedPids.has(k)) queue.push(k);
    }
  }
  return ordered;
}

async function closeNodeTerminalWin32(nodeId, { sessionPid = 0, sessionId = '' } = {}) {
  const psCmd = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress';
  const { err, stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psCmd],
    { timeout: 10000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }
  );
  if (err && !stdout.trim()) {
    return { ok: false, closed: false, gone: false, count: 0, detail: '枚举 Windows 进程列表失败' };
  }
  let rows = [];
  try {
    const trimmed = stdout.trim();
    if (trimmed) {
      const parsed = JSON.parse(trimmed);
      rows = Array.isArray(parsed) ? parsed : [parsed];
    }
  } catch {
    return { ok: false, closed: false, gone: false, count: 0, detail: '解析 Windows 进程列表失败' };
  }

  const byPid = new Map();
  const childrenOf = new Map();
  for (const r of rows) {
    const pid = Number(r && r.ProcessId);
    const ppid = Number(r && r.ParentProcessId) || 0;
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const cmd = typeof r.CommandLine === 'string' ? r.CommandLine : '';
    const name = typeof r.Name === 'string' ? r.Name : '';
    byPid.set(pid, { pid, ppid, name, cmd });
    if (ppid > 0 && ppid !== pid) {
      const list = childrenOf.get(ppid) || [];
      list.push(pid);
      childrenOf.set(ppid, list);
    }
  }

  const protectedPids = buildAncestorSet(process.pid, byPid);
  const rootSet = new Set();
  const agyUuidM = /^agy:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(String(sessionId || '').trim());
  const agyConvRe = agyUuidM ? new RegExp(`--conversation(?:=|\\s+["']?)${escapeRegExp(agyUuidM[1])}(?=["'\\s]|$)`, 'i') : null;

  for (const proc of byPid.values()) {
    if (protectedPids.has(proc.pid)) continue;
    if (commandMatchesNodeId(proc.cmd, nodeId)) {
      rootSet.add(proc.pid);
    } else if (agyConvRe && /^agy(?:\.exe)?$/i.test(proc.name) && agyConvRe.test(proc.cmd) && !/(?:^|\s)-p(?:\s|$)/.test(proc.cmd)) {
      rootSet.add(proc.pid);
    }
  }

  if (Number.isInteger(sessionPid) && sessionPid > 0 && byPid.has(sessionPid) && !protectedPids.has(sessionPid)) {
    rootSet.add(sessionPid);
    const sInfo = byPid.get(sessionPid);
    const pInfo = sInfo && sInfo.ppid > 0 ? byPid.get(sInfo.ppid) : null;
    if (pInfo && !protectedPids.has(pInfo.pid) && /^(powershell|pwsh|cmd)\.exe$/i.test(pInfo.name)) {
      const sibs = childrenOf.get(pInfo.pid) || [];
      if (sibs.length <= 2) rootSet.add(pInfo.pid);
    }
  }

  const rootPids = [...rootSet];
  const targetPids = collectSubtreePids(rootPids, childrenOf, protectedPids);
  if (!targetPids.length) {
    return { ok: true, closed: false, gone: false, count: 0, pids: [], detail: '未找到匹配节点或会话的终端进程' };
  }

  const directChildren = [];
  for (const rpid of rootPids) {
    for (const cpid of childrenOf.get(rpid) || []) {
      if (!rootSet.has(cpid) && !protectedPids.has(cpid)) directChildren.push(cpid);
    }
  }

  const killTree = (pid) => execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { timeout: 5000, windowsHide: true });

  // First terminate child CLI processes so non-NoExit PowerShell wrappers exit cleanly with code 0 (closing WT tabs gracefully)
  if (directChildren.length > 0) {
    await Promise.all(directChildren.map((cpid) => killTree(cpid)));
    await sleepMs(180);
  }

  // Terminate any remaining root shell or descendant processes
  for (const rpid of rootPids) {
    if (pidAlive(rpid)) await killTree(rpid);
  }
  for (const pid of [...targetPids].reverse()) {
    if (pidAlive(pid)) {
      try { process.kill(pid); } catch {}
    }
  }

  const deadline = Date.now() + 800;
  while (Date.now() < deadline && targetPids.some((p) => pidAlive(p))) {
    await sleepMs(50);
  }

  const closedCount = targetPids.filter((p) => !pidAlive(p)).length;
  const allDead = closedCount === targetPids.length;
  return {
    ok: true,
    closed: allDead && closedCount > 0,
    gone: allDead && closedCount > 0,
    count: closedCount,
    pids: targetPids,
    detail: allDead && closedCount > 0
      ? `已终止 ${closedCount} 个节点进程`
      : `目标节点仍有 ${targetPids.length - closedCount} 个进程未能终止`,
  };
}

async function closeNodeTerminalUnix(nodeId, { sessionPid = 0, sessionId = '' } = {}) {
  const byPid = new Map();
  const childrenOf = new Map();
  const rootCandidates = [];
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const agyUuidM = /^agy:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(String(sessionId || '').trim());
  const agyConvRe = agyUuidM ? new RegExp(`--conversation(?:=|\\s+["']?)${escapeRegExp(agyUuidM[1])}(?=["'\\s]|$)`, 'i') : null;

  if (fs.existsSync('/proc')) {
    let entries = [];
    try { entries = fs.readdirSync('/proc'); } catch {}
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      const procDir = `/proc/${pid}`;
      if (myUid !== null) {
        try {
          const st = fs.statSync(procDir);
          if (st.uid !== myUid) continue;
        } catch {
          continue;
        }
      }
      let ppid = 0;
      let comm = '';
      try {
        const statusTxt = fs.readFileSync(`${procDir}/status`, 'utf8');
        const pm = /^PPid:\s*(\d+)/m.exec(statusTxt);
        if (pm) ppid = Number(pm[1]) || 0;
        const nm = /^Name:\s*(.+)$/m.exec(statusTxt);
        if (nm) comm = nm[1].trim();
      } catch {
        continue;
      }
      byPid.set(pid, { pid, ppid, comm });
      if (ppid > 0 && ppid !== pid) {
        const list = childrenOf.get(ppid) || [];
        list.push(pid);
        childrenOf.set(ppid, list);
      }
      if (/^tmux(?::|$)/i.test(comm)) continue;
      let matched = false;
      try {
        const envBuf = fs.readFileSync(`${procDir}/environ`);
        const envItems = envBuf.toString('utf8').split('\0');
        if (envItems.includes(`AME_NODE_ID=${nodeId}`)) matched = true;
      } catch {}
      if (!matched) {
        try {
          const cmdBuf = fs.readFileSync(`${procDir}/cmdline`);
          const cmdStr = cmdBuf.toString('utf8').replace(/\0+/g, ' ').trim();
          if (commandMatchesNodeId(cmdStr, nodeId)) matched = true;
          else if (agyConvRe && /^agy$/i.test(comm) && agyConvRe.test(cmdStr) && !/(?:^|\s)(?:-p|--print)(?:\s|$)/.test(cmdStr)) matched = true;
        } catch {}
      }
      if (matched) rootCandidates.push(pid);
    }
  } else {
    const { stdout } = await execFileAsync('ps', ['eww', '-o', 'pid=,ppid=,comm=,command='], {
      timeout: 6000,
      maxBuffer: 16 * 1024 * 1024,
    });
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
      if (!m) continue;
      const pid = Number(m[1]);
      const ppid = Number(m[2]) || 0;
      const comm = m[3];
      const cmd = m[4];
      byPid.set(pid, { pid, ppid, comm });
      if (ppid > 0 && ppid !== pid) {
        const list = childrenOf.get(ppid) || [];
        list.push(pid);
        childrenOf.set(ppid, list);
      }
      if (/^tmux$/i.test(path.basename(comm))) continue;
      if (commandMatchesNodeId(cmd, nodeId)) rootCandidates.push(pid);
      else if (agyConvRe && /^agy$/i.test(path.basename(comm)) && agyConvRe.test(cmd) && !/(?:^|\s)(?:-p|--print)(?:\s|$)/.test(cmd)) rootCandidates.push(pid);
    }
  }

  const protectedPids = buildAncestorSet(process.pid, byPid);
  if (Number.isInteger(sessionPid) && sessionPid > 0 && byPid.has(sessionPid) && !protectedPids.has(sessionPid)) {
    if (!rootCandidates.includes(sessionPid)) rootCandidates.push(sessionPid);
  }
  const rootPids = rootCandidates.filter((p) => !protectedPids.has(p));
  const targetPids = collectSubtreePids(rootPids, childrenOf, protectedPids);
  if (!targetPids.length) {
    return { ok: true, closed: false, gone: false, count: 0, pids: [], detail: '未找到匹配节点或会话的终端进程' };
  }

  for (const pid of [...targetPids].reverse()) {
    try { process.kill(pid, 'SIGTERM'); } catch {}
  }
  const softDeadline = Date.now() + 300;
  while (Date.now() < softDeadline && targetPids.some((p) => pidAlive(p))) {
    await sleepMs(40);
  }
  for (const pid of [...targetPids].reverse()) {
    if (pidAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  }
  const hardDeadline = Date.now() + 250;
  while (Date.now() < hardDeadline && targetPids.some((p) => pidAlive(p))) {
    await sleepMs(40);
  }

  const closedCount = targetPids.filter((p) => !pidAlive(p)).length;
  const allDead = closedCount === targetPids.length;
  return {
    ok: true,
    closed: allDead && closedCount > 0,
    gone: allDead && closedCount > 0,
    count: closedCount,
    pids: targetPids,
    detail: allDead && closedCount > 0 ? `已终止 ${closedCount} 个节点进程` : '未能终止目标节点进程',
  };
}

// Console programs the launcher may have started for a node (the shell wrapper or the CLI itself). A launch PID
// whose current image is anything else has been reused by an unrelated process and is left alone.
const LAUNCH_IMAGES = new Set(['powershell.exe', 'pwsh.exe', 'cmd.exe', 'claude.exe', 'codex.exe', 'opencode.exe', 'agy.exe', 'kiro-cli.exe', 'kiro.exe', 'node.exe']);

function parseTasklistImage(stdout) {
  const line = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('"'));
  if (!line) return '';
  const m = /^"([^"]+)","(\d+)"/.exec(line);
  return m ? m[1].toLowerCase() : '';
}

async function closeByLaunchPidWin32(launchPid, { exec = execFileAsync, alive = pidAlive } = {}) {
  if (!Number.isInteger(launchPid) || launchPid <= 0 || launchPid === process.pid || launchPid === process.ppid) {
    return { ok: false, closed: false, gone: false, count: 0, detail: '无有效的启动窗口 PID' };
  }
  const q = await exec('tasklist.exe', ['/FI', `PID eq ${launchPid}`, '/FO', 'CSV', '/NH'], { timeout: 5000, windowsHide: true });
  const image = parseTasklistImage(q.stdout);
  if (!image) return { ok: true, closed: false, processMissing: true, count: 0, detail: `启动窗口进程 ${launchPid} 已不存在` };
  if (!LAUNCH_IMAGES.has(image)) {
    return { ok: true, closed: false, processReused: true, count: 0, detail: `PID ${launchPid} 现为 ${image}，不是启动的终端，已跳过` };
  }
  await exec('taskkill.exe', ['/PID', String(launchPid), '/T', '/F'], { timeout: 5000, windowsHide: true });
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline && alive(launchPid)) await sleepMs(50);
  const closed = !alive(launchPid);
  return { ok: true, closed, gone: closed, count: closed ? 1 : 0, detail: closed ? `已按启动窗口 PID ${launchPid} 关闭终端` : `未能关闭启动窗口 PID ${launchPid}` };
}

async function closeNodeTerminal({ nodeId, role = '', launchPid = 0, sessionId = '', sessionPid = 0, petUp = false, sessionLiveInPet = false } = {}) {
  if (role === 'master') {
    return { ok: false, closed: false, gone: false, count: 0, detail: '安全保护：禁止关闭主控会话终端' };
  }
  if (typeof nodeId !== 'string' || !NODE_ID_RE.test(nodeId)) {
    return { ok: false, closed: false, gone: false, count: 0, detail: '安全拦截：非法的 nodeId 格式' };
  }
  const verifiedNoLiveSession = Boolean(petUp && !sessionLiveInPet && (sessionId || launchPid > 0));
  if (process.platform === 'win32') {
    const r = await closeNodeTerminalWin32(nodeId, { sessionPid, sessionId });
    if (r.closed) return r;
    if (Array.isArray(r.pids) && r.pids.length > 0) return { ...r, gone: false };
    if (Number.isInteger(launchPid) && launchPid > 0) {
      const byPid = await closeByLaunchPidWin32(launchPid);
      if (byPid.closed) return byPid;
      const confirmedGone = Boolean((byPid.processMissing || byPid.processReused) && (!sessionId || (petUp && !sessionLiveInPet)));
      return { ...r, gone: confirmedGone, detail: `${r.detail}；${byPid.detail}` };
    }
    return { ...r, gone: verifiedNoLiveSession };
  }
  const ru = await closeNodeTerminalUnix(nodeId, { sessionPid, sessionId });
  if (ru.closed) return ru;
  if (Array.isArray(ru.pids) && ru.pids.length > 0) return { ...ru, gone: false };
  return { ...ru, gone: Boolean(sessionId && petUp && !sessionLiveInPet) };
}

module.exports = {
  createGitWorktree,
  checkGitWorktree,
  removeGitWorktree,
  collectGitAudit,
  closeNodeTerminal,
  closeByLaunchPidWin32,
  parseTasklistImage,
  commandMatchesNodeId,
};

// Optional Google Drive high-speed spool transport via rclone (zero-token binary streaming).
// When the gateway has ~/.config/ame-hpc/colab-gdrive.conf (scope=drive.file, remote [colab_gdrive])
// and `rclone` installed:
//   1) Inside the Colab VM, outputs are pushed over Google's internal network (50-200 MB/s) to
//      `colab_gdrive:colab_spool/<jobId>/`, allowing immediate GPU hand-off or `colab stop` stop-loss.
//   2) On the gateway (ubuntu_hpc), `rclone copy` streams files directly to NAS with resume & low RAM,
//      retaining a cloud backup copy on Google Drive unless `deleteRemote: true` is requested.
// Falls back seamlessly to direct `colab download` whenever Drive is unconfigured or push fails.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_GDRIVE_REMOTE = 'colab_gdrive';
const DEFAULT_GDRIVE_SPOOL_DIR = 'colab_spool';

function cleanStr(v, max = 300) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function findRcloneBin({
  env = process.env,
  homedir = os.homedir(),
  existsSync = fs.existsSync,
  platform = process.platform,
} = {}) {
  const names = platform === 'win32' ? ['rclone.exe', 'rclone.cmd', 'rclone'] : ['rclone'];
  const candidates = [];
  if (homedir) {
    for (const n of names) candidates.push(path.join(homedir, '.local', 'bin', n));
  }
  const pathVar = (env && (env.PATH || env.Path || env.path)) || '';
  const sep = platform === 'win32' ? ';' : ':';
  for (const dir of String(pathVar).split(sep)) {
    const trimmed = dir.trim().replace(/^"|"$/g, '');
    if (!trimmed) continue;
    for (const n of names) candidates.push(path.join(trimmed, n));
  }
  const seen = new Set();
  for (const p of candidates) {
    if (seen.has(p)) continue;
    seen.add(p);
    try {
      if (existsSync(p)) return p;
    } catch {}
  }
  return null;
}

function defaultGdriveConfigPath(homedir = os.homedir()) {
  return path.join(homedir || '', '.config', 'ame-hpc', 'colab-gdrive.conf');
}

function resolveGdriveConfig({
  configPath = '',
  remoteName = '',
  spoolDir = '',
  rcloneBin = '',
  env = process.env,
  homedir = os.homedir(),
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
  platform = process.platform,
} = {}) {
  if (env && /^(0|false|off|no)$/i.test(String(env.COLAB_GDRIVE_ENABLED || '').trim())) {
    return { enabled: false, reason: 'disabled-by-env' };
  }
  const cfgPath = cleanStr(configPath || (env && env.COLAB_GDRIVE_CONFIG) || '', 600)
    || defaultGdriveConfigPath(homedir);
  const rem = cleanStr(remoteName || (env && env.COLAB_GDRIVE_REMOTE) || DEFAULT_GDRIVE_REMOTE, 64) || DEFAULT_GDRIVE_REMOTE;
  const spool = cleanStr(spoolDir || (env && env.COLAB_GDRIVE_SPOOL) || DEFAULT_GDRIVE_SPOOL_DIR, 120).replace(/^\/+|\/+$/g, '')
    || DEFAULT_GDRIVE_SPOOL_DIR;
  let hasCfg = false;
  try { hasCfg = Boolean(cfgPath && existsSync(cfgPath)); } catch {}
  if (!hasCfg) return { enabled: false, reason: 'no-config', configPath: cfgPath };
  try {
    const content = String(readFileSync(cfgPath, 'utf8') || '');
    if (!new RegExp(`^\\[${rem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]`, 'm').test(content)) {
      return { enabled: false, reason: 'missing-remote-section', configPath: cfgPath };
    }
  } catch {
    return { enabled: false, reason: 'unreadable-config', configPath: cfgPath };
  }
  const bin = cleanStr(rcloneBin, 600) || findRcloneBin({ env, homedir, existsSync, platform });
  if (!bin) return { enabled: false, reason: 'no-rclone-bin', configPath: cfgPath };
  return {
    enabled: true,
    configPath: cfgPath,
    remoteName: rem,
    spoolDir: spool,
    rcloneBin: bin,
  };
}

function buildRemoteSpoolPath({ remoteName = DEFAULT_GDRIVE_REMOTE, spoolDir = DEFAULT_GDRIVE_SPOOL_DIR, jobId = '', outputDir = '', nonce = '' } = {}) {
  const safeId = String(jobId || nonce || 'job').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64) || 'job';
  const baseRaw = outputDir ? path.basename(String(outputDir).replace(/[\\/]+$/, '')) : '';
  const safeBase = baseRaw.replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
  const folder = (safeBase && safeBase !== safeId && !safeBase.includes(safeId))
    ? `${safeBase}__${safeId}`
    : safeId;
  return `${remoteName}:${spoolDir}/${folder}`;
}

function buildRemoteGdrivePushScript({
  nonce,
  downloadPath,
  remoteTarget,
  rcloneConfText = '',
  pushedSnapshot = {},
  minAgeSec = 0,
}) {
  const markerPrefix = `__AME_COLAB_GDRIVE_${nonce}=`;
  const ageGuard = Number.isFinite(Number(minAgeSec)) && Number(minAgeSec) > 0 ? Number(minAgeSec) : 0;
  const lines = [
    'import json, os, shutil, subprocess, sys, time, urllib.request, zipfile',
    `DL_PATH = ${JSON.stringify(String(downloadPath || '').replace(/\/+$/, ''))}`,
    `REMOTE_TARGET = ${JSON.stringify(String(remoteTarget || ''))}`,
    `RCLONE_CONF_TEXT = ${JSON.stringify(String(rcloneConfText || ''))}`,
    `PREV_SNAP = ${JSON.stringify(pushedSnapshot || {})}`,
    `MIN_AGE_SEC = ${ageGuard}`,
    '',
    'def emit(obj):',
    `    print(${JSON.stringify(markerPrefix)} + json.dumps(obj, separators=(",", ":")), flush=True)`,
    '',
    'def ensure_rclone():',
    '    p = shutil.which("rclone")',
    '    if p: return p',
    '    for cand in ("/usr/local/bin/rclone", "/tmp/rclone"):',
    '        if os.path.isfile(cand) and os.access(cand, os.X_OK): return cand',
    '    zip_path = "/tmp/_ame_rclone.zip"',
    '    ext_dir = "/tmp/_ame_rclone_ext"',
    '    try:',
    '        urllib.request.urlretrieve("https://downloads.rclone.org/rclone-current-linux-amd64.zip", zip_path)',
    '        if os.path.isdir(ext_dir): shutil.rmtree(ext_dir, ignore_errors=True)',
    '        with zipfile.ZipFile(zip_path, "r") as zf: zf.extractall(ext_dir)',
    '        found = ""',
    '        for root, _, files in os.walk(ext_dir):',
    '            if "rclone" in files:',
    '                found = os.path.join(root, "rclone")',
    '                break',
    '        if not found: return ""',
    '        dst = "/usr/local/bin/rclone"',
    '        try:',
    '            shutil.copy2(found, dst)',
    '            os.chmod(dst, 0o755)',
    '            return dst',
    '        except OSError:',
    '            dst = "/tmp/rclone"',
    '            shutil.copy2(found, dst)',
    '            os.chmod(dst, 0o755)',
    '            return dst',
    '    except Exception:',
    '        return ""',
    '    finally:',
    '        try: os.remove(zip_path)',
    '        except OSError: pass',
    '        shutil.rmtree(ext_dir, ignore_errors=True)',
    '',
    'list_file = f"/tmp/_ame_rclone_files_{os.getpid()}.txt"',
    'conf_file = f"/tmp/_ame_rclone_conf_{os.getpid()}.conf"',
    'try:',
    '    if not DL_PATH or not os.path.exists(DL_PATH):',
    '        emit({"ok": False, "missing": True, "error": "missing downloadPath"})',
    '        sys.exit(0)',
    '    if not RCLONE_CONF_TEXT.strip():',
    '        emit({"ok": False, "error": "missing remote rclone conf"})',
    '        sys.exit(0)',
    '    now_t = time.time()',
    '    is_file = os.path.isfile(DL_PATH)',
    '    cur_snap = dict(PREV_SNAP)',
    '    changed = []',
    '    total_bytes = 0',
    '    if is_file:',
    '        st = os.stat(DL_PATH)',
    '        if MIN_AGE_SEC <= 0 or (now_t - st.st_mtime) >= MIN_AGE_SEC:',
    '            sig = f"{st.st_size}:{int(st.st_mtime * 1000)}"',
    '            if PREV_SNAP.get("__file__") != sig:',
    '                changed.append(os.path.basename(DL_PATH))',
    '                cur_snap["__file__"] = sig',
    '                total_bytes += st.st_size',
    '    else:',
    '        for root, _, files in os.walk(DL_PATH):',
    '            for fn in sorted(files):',
    '                if fn.endswith(".tmp") or fn.endswith(".part") or fn.startswith("_ame_"): continue',
    '                full = os.path.join(root, fn)',
    '                rel = os.path.relpath(full, DL_PATH).replace("\\\\", "/")',
    '                try:',
    '                    st = os.stat(full)',
    '                    if MIN_AGE_SEC > 0 and (now_t - st.st_mtime) < MIN_AGE_SEC: continue',
    '                    sig = f"{st.st_size}:{int(st.st_mtime * 1000)}"',
    '                    if PREV_SNAP.get(rel) != sig:',
    '                        changed.append(rel)',
    '                        cur_snap[rel] = sig',
    '                        total_bytes += st.st_size',
    '                except OSError: pass',
    '    if not changed:',
    '        emit({"ok": True, "empty": True, "changedCount": 0, "totalBytes": 0, "isFile": is_file, "snapshot": cur_snap})',
    '        sys.exit(0)',
    '    rbin = ensure_rclone()',
    '    if not rbin:',
    '        emit({"ok": False, "error": "failed to locate or install rclone on Colab VM"})',
    '        sys.exit(0)',
    '    src_root = os.path.dirname(DL_PATH) if is_file else DL_PATH',
    '    with open(list_file, "w", encoding="utf-8") as lf:',
    '        for rel in changed: lf.write(rel + "\\n")',
    '    _cfd = os.open(conf_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)',
    '    with os.fdopen(_cfd, "w", encoding="utf-8") as cf:',
    '        cf.write(RCLONE_CONF_TEXT)',
    '    cmd = [',
    '        rbin, "copy", src_root, REMOTE_TARGET,',
    '        "--config", conf_file,',
    '        "--files-from", list_file,',
    '        "--transfers", "4", "--checkers", "8",',
    '        "--drive-chunk-size", "64M",',
    '        "--retries", "3", "--low-level-retries", "5",',
    '        "--contimeout", "30s", "--timeout", "300s",',
    '    ]',
    '    r = subprocess.run(cmd, capture_output=True, text=True)',
    '    if r.returncode != 0:',
    '        err = (r.stderr or r.stdout or f"rclone exit {r.returncode}").strip()[-300:]',
    '        emit({"ok": False, "error": err})',
    '    else:',
    '        emit({"ok": True, "empty": False, "changedCount": len(changed), "totalBytes": total_bytes, "isFile": is_file, "fileName": os.path.basename(DL_PATH) if is_file else "", "snapshot": cur_snap})',
    'except Exception as e:',
    '    emit({"ok": False, "error": str(e)[:300]})',
    'finally:',
    '    for _tf in (list_file, conf_file):',
    '        try: os.remove(_tf)',
    '        except OSError: pass',
  ];
  return lines.join('\n') + '\n';
}

function parseGdrivePushMarker(stdout, nonce) {
  const esc = String(nonce || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`__AME_COLAB_GDRIVE_${esc}=([^\\r\\n]+)`, 'g');
  let last = null;
  let m;
  while ((m = re.exec(String(stdout || ''))) !== null) {
    try { last = JSON.parse(m[1].trim()); } catch {}
  }
  return last;
}

async function pullFromGdrive({
  rcloneBin,
  configPath,
  remoteTarget,
  localDir,
  isFile = false,
  fileName = '',
  deleteRemote = false,
  env = {},
  signal = null,
  execFn,
  timeoutMs = 30 * 60 * 1000,
} = {}) {
  if (!rcloneBin || !configPath || !remoteTarget || !localDir || typeof execFn !== 'function') {
    return { ok: false, error: 'Google Drive 拉取参数不完整' };
  }
  const dstDir = isFile && path.extname(localDir) && !localDir.endsWith('/') && !localDir.endsWith('\\')
    ? path.dirname(localDir)
    : localDir;
  fs.mkdirSync(dstDir, { recursive: true });
  const subcmd = deleteRemote ? 'move' : 'copy';
  const args = [
    subcmd, remoteTarget, dstDir,
    '--config', configPath,
    '--transfers', '4',
    '--checkers', '8',
    '--retries', '5',
    '--low-level-retries', '10',
    '--contimeout', '30s',
    '--timeout', '300s',
    ...(deleteRemote ? ['--delete-empty-src-dirs'] : []),
  ];
  const res = await execFn(rcloneBin, args, { env, signal, timeoutMs });
  const code = res && typeof res.code === 'number' ? res.code : (res && res.ok ? 0 : 1);
  if (code !== 0) {
    return {
      ok: false,
      error: cleanStr((res && (res.stderr || res.stdout)) || `rclone ${subcmd} exit ${code}`, 240),
    };
  }
  // If user asked for a specific local filename that differs from remote basename, rename into place.
  if (isFile && fileName && dstDir !== localDir) {
    const movedSrc = path.join(dstDir, fileName);
    if (movedSrc !== localDir && fs.existsSync(movedSrc)) {
      try { fs.renameSync(movedSrc, localDir); } catch {}
    }
  }
  if (deleteRemote) {
    await execFn(rcloneBin, ['rmdir', remoteTarget, '--config', configPath], { env, timeoutMs: 30000 }).catch(() => {});
  }
  return { ok: true };
}

module.exports = {
  DEFAULT_GDRIVE_REMOTE,
  DEFAULT_GDRIVE_SPOOL_DIR,
  findRcloneBin,
  defaultGdriveConfigPath,
  resolveGdriveConfig,
  buildRemoteSpoolPath,
  buildRemoteGdrivePushScript,
  parseGdrivePushMarker,
  pullFromGdrive,
};

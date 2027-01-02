// Pure Python script generators and output parsers for detached Google Colab execution.
// Keeps user workloads alive inside the Colab VM across transient WebSocket/proxy disconnects,
// streams incremental logs, tracks host/cgroup RAM + OOM kills, and packages incremental/final outputs.
'use strict';

const DEFAULT_DOWNLOAD_CHUNK_BYTES = 32 * 1024 * 1024;
const DEFAULT_POLL_LOG_CHUNK_BYTES = 16 * 1024;

function cleanStr(v, max = 300) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function normalizeRemotePath(remotePath) {
  const raw = cleanStr(remotePath, 400);
  if (!raw) return '';
  if (raw.startsWith('/')) return raw;
  return `/content/${raw.replace(/^\.\/+/, '')}`;
}

function isOomExitCode(code) {
  const n = Number(code);
  return Number.isFinite(n) && (n === -9 || n === 137 || n === 247);
}

function isSessionGoneError(text) {
  return /session\s+['"]?[^'"\s]+['"]?\s+not\s+found|no\s+such\s+session|session\s+does\s+not\s+exist|no\s+active\s+session|runtime\s+(?:disconnected|terminated|not\s+found|expired)|kernel\s+(?:dead|restarting|terminated)|status\s*(?:code)?\s*[:=]?\s*(?:404|410)\b|\b404\s+client\s+error|\b410\s+client\s+error/i.test(String(text || ''));
}

// Legacy single-shot wrapper builder (preserved for backward compatibility & tests).
function buildExecWrapperScript({
  command,
  nonce,
  chunkedUploads = [],
  dirUploads = [],
  downloadPath = '',
  downloadChunkBytes = DEFAULT_DOWNLOAD_CHUNK_BYTES,
}) {
  const exitPrefix = `__AME_COLAB_EXIT_${nonce}=`;
  const dlFilePrefix = `__AME_COLAB_DL_FILE_${nonce}=`;
  const dlArchivePrefix = `__AME_COLAB_DL_ARCHIVE_${nonce}=`;
  const dlPartsPrefix = `__AME_COLAB_DL_PARTS_${nonce}=`;
  const dlMissingPrefix = `__AME_COLAB_DL_MISSING_${nonce}=`;
  const dlNorm = downloadPath ? normalizeRemotePath(downloadPath) : '';
  const dlArchivePath = `/content/_ame_dl_${nonce}.tar.gz`;
  const dlChunkLimit = Number.isFinite(Number(downloadChunkBytes)) && Number(downloadChunkBytes) > 0
    ? Math.trunc(Number(downloadChunkBytes))
    : DEFAULT_DOWNLOAD_CHUNK_BYTES;

  const lines = [
    'import json, os, sys, tarfile, subprocess, traceback',
    'os.makedirs("/content", exist_ok=True)',
    'os.chdir("/content")',
  ];

  if (Array.isArray(chunkedUploads) && chunkedUploads.length) {
    lines.push(`_ame_chunked_uploads = ${JSON.stringify(chunkedUploads)}`);
    lines.push('for _cu in _ame_chunked_uploads:');
    lines.push('    _target = _cu["remotePath"]');
    lines.push('    os.makedirs(os.path.dirname(_target) or "/content", exist_ok=True)');
    lines.push('    with open(_target, "wb") as _out:');
    lines.push('        for _part in _cu["parts"]:');
    lines.push('            with open(_part, "rb") as _inp:');
    lines.push('                while True:');
    lines.push('                    _buf = _inp.read(1048576)');
    lines.push('                    if not _buf: break');
    lines.push('                    _out.write(_buf)');
    lines.push('            try: os.remove(_part)');
    lines.push('            except OSError: pass');
  }

  if (Array.isArray(dirUploads) && dirUploads.length) {
    lines.push(`_ame_dir_uploads = ${JSON.stringify(dirUploads)}`);
    lines.push('for _item in _ame_dir_uploads:');
    lines.push('    _arc = _item["archiveRemote"]');
    lines.push('    _dst = _item["extractDir"]');
    lines.push('    os.makedirs(_dst, exist_ok=True)');
    lines.push('    with tarfile.open(_arc, "r:gz") as _tf:');
    lines.push('        try: _tf.extractall(_dst, filter="data")');
    lines.push('        except TypeError: _tf.extractall(_dst)');
    lines.push('    try: os.remove(_arc)');
    lines.push('    except OSError: pass');
  }

  lines.push(`_ame_cmd = ${JSON.stringify(String(command || ''))}`);
  lines.push('_ame_rc = 1');
  lines.push('try:');
  lines.push('    _ame_proc = subprocess.Popen(');
  lines.push('        ["bash", "-lc", _ame_cmd],');
  lines.push('        cwd="/content",');
  lines.push('        stdout=subprocess.PIPE,');
  lines.push('        stderr=subprocess.STDOUT,');
  lines.push('        text=True,');
  lines.push('        bufsize=1,');
  lines.push('    )');
  lines.push('    if _ame_proc.stdout is not None:');
  lines.push('        for _ame_line in _ame_proc.stdout:');
  lines.push('            sys.stdout.write(_ame_line)');
  lines.push('            sys.stdout.flush()');
  lines.push('    _ame_rc = _ame_proc.wait()');
  lines.push('except Exception:');
  lines.push('    traceback.print_exc()');
  lines.push('    _ame_rc = 1');

  if (dlNorm) {
    lines.push('if _ame_rc == 0:');
    lines.push(`    _ame_dl = ${JSON.stringify(dlNorm)}.rstrip("/") or "/content"`);
    lines.push(`    _ame_chunk_limit = ${dlChunkLimit}`);
    lines.push('    _ame_src = ""');
    lines.push('    _ame_is_arc = False');
    lines.push('    if os.path.isdir(_ame_dl):');
    lines.push(`        _ame_src = ${JSON.stringify(dlArchivePath)}`);
    lines.push('        _ame_is_arc = True');
    lines.push('        with tarfile.open(_ame_src, "w:gz") as _tf:');
    lines.push('            for _entry in os.listdir(_ame_dl):');
    lines.push('                _tf.add(os.path.join(_ame_dl, _entry), arcname=_entry)');
    lines.push('    elif os.path.isfile(_ame_dl):');
    lines.push('        _ame_src = _ame_dl');
    lines.push('    else:');
    lines.push(`        print(${JSON.stringify(dlMissingPrefix)} + _ame_dl, flush=True)`);
    lines.push('    if _ame_src:');
    lines.push('        _ame_sz = os.path.getsize(_ame_src)');
    lines.push('        if _ame_sz > _ame_chunk_limit:');
    lines.push('            _ame_parts = []');
    lines.push('            with open(_ame_src, "rb") as _rf:');
    lines.push('                _pidx = 0');
    lines.push('                while True:');
    lines.push('                    _chunk = _rf.read(_ame_chunk_limit)');
    lines.push('                    if not _chunk: break');
    lines.push(`                    _ppath = f"/content/_ame_dl_${nonce}.part{_pidx:03d}"`);
    lines.push('                    with open(_ppath, "wb") as _wf: _wf.write(_chunk)');
    lines.push('                    _ame_parts.append(_ppath)');
    lines.push('                    _pidx += 1');
    lines.push('            if _ame_is_arc:');
    lines.push('                try: os.remove(_ame_src)');
    lines.push('                except OSError: pass');
    lines.push(`            print(${JSON.stringify(dlPartsPrefix)} + json.dumps({"parts": _ame_parts, "isArchive": _ame_is_arc, "fileName": os.path.basename(_ame_src), "totalBytes": _ame_sz}), flush=True)`);
    lines.push('        elif _ame_is_arc:');
    lines.push(`            print(${JSON.stringify(dlArchivePrefix)} + _ame_src, flush=True)`);
    lines.push('        else:');
    lines.push(`            print(${JSON.stringify(dlFilePrefix)} + _ame_src, flush=True)`);
  }

  lines.push(`print(${JSON.stringify(exitPrefix)} + str(_ame_rc), flush=True)`);
  return lines.join('\n') + '\n';
}

function parseExecMarkers(stdout, nonce) {
  const text = String(stdout || '');
  const esc = String(nonce || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rcRe = new RegExp(`__AME_COLAB_EXIT_${esc}=(-?\\d+)`, 'g');
  let exitCode = null;
  let m;
  while ((m = rcRe.exec(text)) !== null) {
    const n = Number(m[1]);
    if (Number.isFinite(n)) exitCode = Math.trunc(n);
  }
  const fileMatch = new RegExp(`__AME_COLAB_DL_FILE_${esc}=([^\\r\\n]+)`).exec(text);
  const archiveMatch = new RegExp(`__AME_COLAB_DL_ARCHIVE_${esc}=([^\\r\\n]+)`).exec(text);
  const partsMatch = new RegExp(`__AME_COLAB_DL_PARTS_${esc}=([^\\r\\n]+)`).exec(text);
  const missingMatch = new RegExp(`__AME_COLAB_DL_MISSING_${esc}=([^\\r\\n]+)`).exec(text);
  let downloadParts = null;
  if (partsMatch) {
    try {
      const parsed = JSON.parse(partsMatch[1].trim());
      if (parsed && Array.isArray(parsed.parts) && parsed.parts.length) {
        downloadParts = parsed;
      }
    } catch {}
  }
  return {
    exitCode,
    downloadFile: fileMatch ? fileMatch[1].trim() : '',
    downloadArchive: archiveMatch ? archiveMatch[1].trim() : '',
    downloadParts,
    downloadMissing: missingMatch ? missingMatch[1].trim() : '',
  };
}

function buildDetachedSupervisorSource({ command, nonce }) {
  const prefix = `/content/_ame_job_${nonce}`;
  return [
    'import json, os, signal, subprocess, sys, time, traceback',
    'os.makedirs("/content", exist_ok=True)',
    'os.chdir("/content")',
    `LOG_PATH = ${JSON.stringify(prefix + '.log')}`,
    `PID_PATH = ${JSON.stringify(prefix + '.pid')}`,
    `STAT_PATH = ${JSON.stringify(prefix + '.stat.json')}`,
    `DONE_PATH = ${JSON.stringify(prefix + '.done.json')}`,
    `CMD = ${JSON.stringify(String(command || ''))}`,
    '',
    'def write_json_atomic(path, obj):',
    '    tmp = path + ".tmp"',
    '    with open(tmp, "w", encoding="utf-8") as f:',
    '        json.dump(obj, f)',
    '    os.replace(tmp, path)',
    '',
    'def read_meminfo():',
    '    tot = avail = 0',
    '    try:',
    '        with open("/proc/meminfo", "r", encoding="utf-8") as f:',
    '            for line in f:',
    '                if line.startswith("MemTotal:"): tot = int(line.split()[1]) // 1024',
    '                elif line.startswith("MemAvailable:"): avail = int(line.split()[1]) // 1024',
    '    except Exception: pass',
    '    return tot, avail',
    '',
    'def read_cgroup_mem():',
    '    cur = peak = oom = 0',
    '    for p in ("/sys/fs/cgroup/memory.current", "/sys/fs/cgroup/memory/memory.usage_in_bytes"):',
    '        try:',
    '            with open(p, "r") as f:',
    '                v = int(f.read().strip())',
    '                if 0 < v < (1 << 50): cur = v // (1024 * 1024); break',
    '        except Exception: pass',
    '    for p in ("/sys/fs/cgroup/memory.peak", "/sys/fs/cgroup/memory/memory.max_usage_in_bytes"):',
    '        try:',
    '            with open(p, "r") as f:',
    '                v = int(f.read().strip())',
    '                if 0 < v < (1 << 50): peak = v // (1024 * 1024); break',
    '        except Exception: pass',
    '    try:',
    '        with open("/sys/fs/cgroup/memory.events", "r") as f:',
    '            for line in f:',
    '                if line.startswith("oom_kill "): oom = int(line.split()[1]); break',
    '    except Exception:',
    '        try:',
    '            with open("/sys/fs/cgroup/memory/memory.oom_control", "r") as f:',
    '                for line in f:',
    '                    if line.startswith("oom_kill "): oom = int(line.split()[1]); break',
    '        except Exception: pass',
    '    return cur, peak, oom',
    '',
    'CLK_TCK = max(1, os.sysconf("SC_CLK_TCK")) if hasattr(os, "sysconf") else 100',
    'PAGE_KB = max(4, os.sysconf("SC_PAGE_SIZE") // 1024) if hasattr(os, "sysconf") else 4',
    '',
    'def read_pgid_stats(pgid, leader_pid):',
    '    total_kb = 0',
    '    total_ticks = 0',
    '    try:',
    '        for ent in os.listdir("/proc"):',
    '            if not ent.isdigit(): continue',
    '            pid_i = int(ent)',
    '            try:',
    '                with open(f"/proc/{ent}/stat", "r") as sf:',
    '                    s = sf.read()',
    '                rp = s.rfind(")")',
    '                if rp < 0: continue',
    '                fields = s[rp + 2:].split()',
    '                if len(fields) < 22: continue',
    '                if int(fields[2]) != pgid: continue',
    '                rss_pages = int(fields[21])',
    '                if rss_pages > 0: total_kb += rss_pages * PAGE_KB',
    '                ticks = int(fields[11]) + int(fields[12])',
    '                if pid_i == leader_pid: ticks += int(fields[13]) + int(fields[14])',
    '                total_ticks += max(0, ticks)',
    '            except Exception: pass',
    '    except Exception: pass',
    '    return total_kb // 1024, round(total_ticks / float(CLK_TCK), 2)',
    '',
    'def read_gpu_stats():',
    '    try:',
    '        r = subprocess.run(',
    '            ["nvidia-smi", "--query-gpu=utilization.gpu,memory.used", "--format=csv,noheader,nounits"],',
    '            capture_output=True, text=True, timeout=5,',
    '        )',
    '        if r.returncode != 0 or not r.stdout.strip(): return None, None',
    '        max_u = 0; sum_m = 0; seen = False',
    '        for ln in r.stdout.strip().splitlines():',
    '            parts = [x.strip() for x in ln.split(",")]',
    '            if len(parts) >= 2:',
    '                u = int(float(parts[0])); m = int(float(parts[1]))',
    '                if u > max_u: max_u = u',
    '                sum_m += max(0, m); seen = True',
    '        return (max_u, sum_m) if seen else (None, None)',
    '    except Exception:',
    '        return None, None',
    '',
    't0 = time.time()',
    'mem_total, mem_avail = read_meminfo()',
    'cg_cur0, cg_peak0, oom0 = read_cgroup_mem()',
    'peak_host = max(0, mem_total - mem_avail)',
    'peak_proc = 0',
    'rc = 1',
    'try:',
    '    with open(LOG_PATH, "wb", buffering=0) as logf:',
    '        proc = subprocess.Popen(',
    '            ["bash", "-lc", CMD],',
    '            cwd="/content",',
    '            stdin=subprocess.DEVNULL,',
    '            stdout=logf,',
    '            stderr=subprocess.STDOUT,',
    '            start_new_session=True,',
    '            close_fds=True,',
    '        )',
    '        pgid = proc.pid',
    '        write_json_atomic(PID_PATH, {"pid": proc.pid, "pgid": pgid, "supPid": os.getpid(), "startedAt": int(t0 * 1000)})',
    '        last_gpu_t = 0.0',
    '        gpu_util, gpu_mem = None, None',
    '        while True:',
    '            now_t = time.time()',
    '            cur_rc = proc.poll()',
    '            if cur_rc is None and (last_gpu_t == 0.0 or (now_t - last_gpu_t) >= 60.0):',
    '                gpu_util, gpu_mem = read_gpu_stats()',
    '                last_gpu_t = now_t',
    '            mt, ma = read_meminfo()',
    '            if mt > 0: mem_total = mt',
    '            used_host = max(0, mt - ma) if mt > 0 else 0',
    '            cg_cur, cg_peak, _ = read_cgroup_mem()',
    '            prss, cpu_sec = read_pgid_stats(pgid, proc.pid)',
    '            if used_host > peak_host: peak_host = used_host',
    '            if cg_cur > peak_host: peak_host = cg_cur',
    '            if prss > peak_proc: peak_proc = prss',
    '            try: log_bytes = os.path.getsize(LOG_PATH)',
    '            except OSError: log_bytes = 0',
    '            write_json_atomic(STAT_PATH, {',
    '                "pid": proc.pid, "pgid": pgid, "running": cur_rc is None,',
    '                "elapsedSec": round(now_t - t0, 2),',
    '                "memTotalMiB": mem_total, "memAvailMiB": ma,',
    '                "hostUsedMiB": used_host, "procRssMiB": prss,',
    '                "peakHostMemMiB": peak_host, "peakProcRssMiB": peak_proc,',
    '                "cpuSec": cpu_sec, "gpuUtilPct": gpu_util, "gpuMemMiB": gpu_mem,',
    '                "logBytes": log_bytes,',
    '            })',
    '            if cur_rc is not None:',
    '                rc = int(cur_rc)',
    '                break',
    '            try:',
    '                proc.wait(timeout=15.0)',
    '            except subprocess.TimeoutExpired:',
    '                pass',
    'except Exception:',
    '    try:',
    '        with open(LOG_PATH, "ab") as ef:',
    '            ef.write(traceback.format_exc().encode("utf-8", errors="replace"))',
    '    except Exception: pass',
    '    rc = 1',
    '',
    '_, _, oom1 = read_cgroup_mem()',
    'oom_delta = max(0, oom1 - oom0)',
    'oom_suspected = (oom_delta > 0) or (rc in (-9, 137, 247))',
    'try: log_bytes = os.path.getsize(LOG_PATH)',
    'except OSError: log_bytes = 0',
    'write_json_atomic(DONE_PATH, {',
    '    "exitCode": rc,',
    '    "oomSuspected": oom_suspected,',
    '    "oomKillCount": oom_delta,',
    '    "memTotalMiB": mem_total,',
    '    "peakHostMemMiB": peak_host,',
    '    "peakProcRssMiB": peak_proc,',
    '    "durationSec": round(time.time() - t0, 2),',
    '    "logBytes": log_bytes,',
    '})',
  ].join('\n') + '\n';
}

function buildDetachedLaunchScript({
  command,
  nonce,
  chunkedUploads = [],
  dirUploads = [],
}) {
  const prefix = `/content/_ame_job_${nonce}`;
  const supPath = `/content/_ame_sup_${nonce}.py`;
  const launchPrefix = `__AME_COLAB_LAUNCHED_${nonce}=`;
  const supCode = buildDetachedSupervisorSource({ command, nonce });

  const lines = [
    'import json, os, subprocess, sys, tarfile, time',
    'os.makedirs("/content", exist_ok=True)',
    'os.chdir("/content")',
    `PID_PATH = ${JSON.stringify(prefix + '.pid')}`,
    `DONE_PATH = ${JSON.stringify(prefix + '.done.json')}`,
    `SUP_PATH = ${JSON.stringify(supPath)}`,
  ];

  // Idempotent guard: if launch is retried after a network hiccup and the job already started, never double-launch.
  lines.push('if os.path.isfile(PID_PATH) or os.path.isfile(DONE_PATH):');
  lines.push('    _pid = 0');
  lines.push('    try:');
  lines.push('        with open(PID_PATH, "r", encoding="utf-8") as _f: _pid = int(json.load(_f).get("pid", 0))');
  lines.push('    except Exception: pass');
  lines.push(`    print(${JSON.stringify(launchPrefix)} + str(_pid), flush=True)`);
  lines.push('else:');
  lines.push('    try:');
  lines.push('        _now_clean = time.time()');
  lines.push('        for _fn in os.listdir("/content"):');
  lines.push('            if _fn.startswith("_ame_sync_") and (".part" in _fn or _fn.endswith(".tar") or _fn.endswith(".tar.gz")):');
  lines.push('                _fp = os.path.join("/content", _fn)');
  lines.push('                try:');
  lines.push('                    if (_now_clean - os.path.getmtime(_fp)) > 7200: os.remove(_fp)');
  lines.push('                except OSError: pass');
  lines.push('    except OSError: pass');

  if (Array.isArray(chunkedUploads) && chunkedUploads.length) {
    lines.push(`    _ame_chunked_uploads = ${JSON.stringify(chunkedUploads)}`);
    lines.push('    for _cu in _ame_chunked_uploads:');
    lines.push('        _target = _cu["remotePath"]');
    lines.push('        if not all(os.path.isfile(_p) for _p in _cu["parts"]): continue');
    lines.push('        os.makedirs(os.path.dirname(_target) or "/content", exist_ok=True)');
    lines.push('        with open(_target, "wb") as _out:');
    lines.push('            for _part in _cu["parts"]:');
    lines.push('                with open(_part, "rb") as _inp:');
    lines.push('                    while True:');
    lines.push('                        _buf = _inp.read(1048576)');
    lines.push('                        if not _buf: break');
    lines.push('                        _out.write(_buf)');
    lines.push('                try: os.remove(_part)');
    lines.push('                except OSError: pass');
  }

  if (Array.isArray(dirUploads) && dirUploads.length) {
    lines.push(`    _ame_dir_uploads = ${JSON.stringify(dirUploads)}`);
    lines.push('    for _item in _ame_dir_uploads:');
    lines.push('        _arc = _item["archiveRemote"]');
    lines.push('        _dst = _item["extractDir"]');
    lines.push('        if not os.path.isfile(_arc): continue');
    lines.push('        os.makedirs(_dst, exist_ok=True)');
    lines.push('        with tarfile.open(_arc, "r:gz") as _tf:');
    lines.push('            try: _tf.extractall(_dst, filter="data")');
    lines.push('            except TypeError: _tf.extractall(_dst)');
    lines.push('        try: os.remove(_arc)');
    lines.push('        except OSError: pass');
  }

  lines.push(`    with open(SUP_PATH, "w", encoding="utf-8") as _sf:`);
  lines.push(`        _sf.write(${JSON.stringify(supCode)})`);
  lines.push('    _sup = subprocess.Popen(');
  lines.push('        [sys.executable, SUP_PATH],');
  lines.push('        cwd="/content",');
  lines.push('        stdin=subprocess.DEVNULL,');
  lines.push('        stdout=subprocess.DEVNULL,');
  lines.push('        stderr=subprocess.DEVNULL,');
  lines.push('        start_new_session=True,');
  lines.push('        close_fds=True,');
  lines.push('    )');
  lines.push('    _pid = _sup.pid');
  lines.push('    for _ in range(30):');
  lines.push('        if os.path.isfile(PID_PATH) or os.path.isfile(DONE_PATH):');
  lines.push('            try:');
  lines.push('                with open(PID_PATH, "r", encoding="utf-8") as _pf: _pid = int(json.load(_pf).get("pid", _pid))');
  lines.push('            except Exception: pass');
  lines.push('            break');
  lines.push('        time.sleep(0.1)');
  lines.push(`    print(${JSON.stringify(launchPrefix)} + str(_pid), flush=True)`);
  return lines.join('\n') + '\n';
}

function buildDetachedPollScript({
  nonce,
  logOffset = 0,
  logMaxBytes = DEFAULT_POLL_LOG_CHUNK_BYTES,
  downloadPath = '',
  downloadChunkBytes = DEFAULT_DOWNLOAD_CHUNK_BYTES,
  syncSnapshot = {},
  prepareSync = false,
  cleanupSync = false,
  killJob = false,
}) {
  const prefix = `/content/_ame_job_${nonce}`;
  const pollPrefix = `__AME_COLAB_POLL_${nonce}=`;
  const dlNorm = downloadPath ? normalizeRemotePath(downloadPath) : '';
  const syncArcPath = `/content/_ame_sync_${nonce}.tar`;
  const dlChunkLimit = Number.isFinite(Number(downloadChunkBytes)) && Number(downloadChunkBytes) > 0
    ? Math.trunc(Number(downloadChunkBytes))
    : DEFAULT_DOWNLOAD_CHUNK_BYTES;
  const maxLog = Number.isFinite(Number(logMaxBytes)) && Number(logMaxBytes) > 0
    ? Math.trunc(Number(logMaxBytes))
    : DEFAULT_POLL_LOG_CHUNK_BYTES;
  const startOff = Number.isFinite(Number(logOffset)) && Number(logOffset) >= 0
    ? Math.trunc(Number(logOffset))
    : 0;

  const lines = [
    'import base64, json, os, signal, tarfile, time',
    `LOG_PATH = ${JSON.stringify(prefix + '.log')}`,
    `PID_PATH = ${JSON.stringify(prefix + '.pid')}`,
    `STAT_PATH = ${JSON.stringify(prefix + '.stat.json')}`,
    `DONE_PATH = ${JSON.stringify(prefix + '.done.json')}`,
    `LOG_OFFSET = ${startOff}`,
    `LOG_MAX = ${maxLog}`,
    `KILL_JOB = ${killJob ? 'True' : 'False'}`,
    `PREP_SYNC = ${prepareSync ? 'True' : 'False'}`,
    `CLEANUP_SYNC = ${cleanupSync ? 'True' : 'False'}`,
    `DL_PATH = ${JSON.stringify(dlNorm)}.rstrip("/") if ${JSON.stringify(dlNorm)} else ""`,
    `SYNC_ARC = ${JSON.stringify(syncArcPath)}`,
    `DL_CHUNK = ${dlChunkLimit}`,
    `PREV_SNAP = ${JSON.stringify(syncSnapshot || {})}`,
    '',
    'def clean_remote_sync():',
    '    try:',
    `        _prefix = ${JSON.stringify(`_ame_sync_${nonce}.`)}`,
    '        for fn in os.listdir("/content"):',
    '            if fn.startswith(_prefix) and (".part" in fn or fn.endswith(".tar") or fn.endswith(".tar.gz")):',
    '                try: os.remove(os.path.join("/content", fn))',
    '                except OSError: pass',
    '    except OSError: pass',
    '',
    'if CLEANUP_SYNC:',
    '    clean_remote_sync()',
    '',
    'def read_json_safe(p):',
    '    try:',
    '        with open(p, "r", encoding="utf-8") as f: return json.load(f)',
    '    except Exception: return None',
    '',
    'def pid_alive(pid):',
    '    if not pid or pid <= 0: return False',
    '    try:',
    '        os.kill(pid, 0)',
    '        try:',
    '            with open(f"/proc/{pid}/stat", "r") as sf:',
    '                s = sf.read()',
    '                rp = s.rfind(")")',
    '                if rp >= 0 and s[rp + 2:].split()[0] == "Z": return False',
    '        except Exception: pass',
    '        return True',
    '    except OSError: return False',
    '',
    'pid_info = read_json_safe(PID_PATH) or {}',
    'if KILL_JOB and pid_info.get("pgid"):',
    '    pgid = int(pid_info["pgid"])',
    '    try: os.killpg(pgid, signal.SIGTERM)',
    '    except OSError: pass',
    '    for _ in range(15):',
    '        if os.path.isfile(DONE_PATH) or not pid_alive(int(pid_info.get("pid", 0))): break',
    '        time.sleep(0.2)',
    '    if not os.path.isfile(DONE_PATH) and pid_alive(int(pid_info.get("pid", 0))):',
    '        try: os.killpg(pgid, signal.SIGKILL)',
    '        except OSError: pass',
    '        for _ in range(10):',
    '            if os.path.isfile(DONE_PATH): break',
    '            time.sleep(0.2)',
    '',
    'done = read_json_safe(DONE_PATH)',
    'stat = read_json_safe(STAT_PATH)',
    'if done is not None:',
    '    state = "done"',
    'elif pid_alive(int(pid_info.get("pid", 0))) or pid_alive(int(pid_info.get("supPid", 0))):',
    '    state = "running"',
    'else:',
    '    state = "dead"',
    '',
    'log_total = 0',
    'log_next = LOG_OFFSET',
    'log_b64 = ""',
    'if os.path.isfile(LOG_PATH):',
    '    try:',
    '        log_total = os.path.getsize(LOG_PATH)',
    '        if LOG_OFFSET < log_total:',
    '            with open(LOG_PATH, "rb") as lf:',
    '                lf.seek(LOG_OFFSET)',
    '                chunk = lf.read(LOG_MAX)',
    '                log_next = LOG_OFFSET + len(chunk)',
    '                log_b64 = base64.b64encode(chunk).decode("ascii")',
    '    except Exception: pass',
    '',
    'dl = None',
    'if PREP_SYNC and DL_PATH:',
    '    clean_remote_sync()',
    '    _sync_now = time.time()',
    '    _min_age = 5.0 if state == "running" else 0.0',
    '    if os.path.isdir(DL_PATH):',
    '        cur_snap = dict(PREV_SNAP)',
    '        changed = []',
    '        for root, _, files in os.walk(DL_PATH):',
    '            for fn in sorted(files):',
    '                if fn.endswith(".tmp") or fn.endswith(".part") or fn.startswith("_ame_"): continue',
    '                full = os.path.join(root, fn)',
    '                rel = os.path.relpath(full, DL_PATH).replace("\\\\", "/")',
    '                try:',
    '                    st = os.stat(full)',
    '                    if _min_age > 0.0 and (_sync_now - st.st_mtime) < _min_age: continue',
    '                    sig = f"{st.st_size}:{int(st.st_mtime * 1000)}"',
    '                    cur_snap[rel] = sig',
    '                    if PREV_SNAP.get(rel) != sig:',
    '                        changed.append((full, rel))',
    '                except OSError: pass',
    '                if len(cur_snap) >= 2000: break',
    '            if len(cur_snap) >= 2000: break',
    '        if not changed:',
    '            dl = {"mode": "empty", "isArchive": True, "changedCount": 0, "totalFiles": len(cur_snap), "snapshot": cur_snap}',
    '        else:',
    '            with tarfile.open(SYNC_ARC, "w") as tf:',
    '                for full, rel in changed:',
    '                    try: tf.add(full, arcname=rel)',
    '                    except OSError: pass',
    '            sz = os.path.getsize(SYNC_ARC)',
    '            if sz > DL_CHUNK:',
    '                parts = []',
    '                with open(SYNC_ARC, "rb") as rf:',
    '                    pidx = 0',
    '                    while True:',
    '                        buf = rf.read(DL_CHUNK)',
    '                        if not buf: break',
    `                        pp = f"/content/_ame_sync_${nonce}.part{pidx:03d}"`,
    '                        with open(pp, "wb") as wf: wf.write(buf)',
    '                        parts.append(pp)',
    '                        pidx += 1',
    '                try: os.remove(SYNC_ARC)',
    '                except OSError: pass',
    '                dl = {"mode": "parts", "parts": parts, "isArchive": True, "fileName": os.path.basename(SYNC_ARC), "totalBytes": sz, "changedCount": len(changed), "snapshot": cur_snap}',
    '            else:',
    '                dl = {"mode": "archive", "remotePath": SYNC_ARC, "isArchive": True, "totalBytes": sz, "changedCount": len(changed), "snapshot": cur_snap}',
    '    elif os.path.isfile(DL_PATH):',
    '        st = os.stat(DL_PATH)',
    '        sig = f"{st.st_size}:{int(st.st_mtime * 1000)}"',
    '        cur_snap = {"__file__": sig}',
    '        if PREV_SNAP.get("__file__") == sig:',
    '            dl = {"mode": "empty", "isArchive": False, "changedCount": 0, "totalFiles": 1, "snapshot": cur_snap}',
    '        elif st.st_size > DL_CHUNK:',
    '            parts = []',
    '            with open(DL_PATH, "rb") as rf:',
    '                pidx = 0',
    '                while True:',
    '                    buf = rf.read(DL_CHUNK)',
    '                    if not buf: break',
    `                    pp = f"/content/_ame_sync_${nonce}.part{pidx:03d}"`,
    '                    with open(pp, "wb") as wf: wf.write(buf)',
    '                    parts.append(pp)',
    '                    pidx += 1',
    '            dl = {"mode": "parts", "parts": parts, "isArchive": False, "fileName": os.path.basename(DL_PATH), "totalBytes": st.st_size, "changedCount": 1, "snapshot": cur_snap}',
    '        else:',
    '            dl = {"mode": "file", "remotePath": DL_PATH, "isArchive": False, "fileName": os.path.basename(DL_PATH), "totalBytes": st.st_size, "changedCount": 1, "snapshot": cur_snap}',
    '    else:',
    '        dl = {"mode": "missing", "remotePath": DL_PATH}',
    '',
    'out = {"state": state, "done": done, "stat": stat, "logOffset": LOG_OFFSET, "logNextOffset": log_next, "logTotalBytes": log_total, "logB64": log_b64, "logPath": LOG_PATH, "dl": dl}',
    `print(${JSON.stringify(pollPrefix)} + json.dumps(out, separators=(",", ":")), flush=True)`,
  ];
  return lines.join('\n') + '\n';
}

function parseLaunchMarker(stdout, nonce) {
  const esc = String(nonce || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`__AME_COLAB_LAUNCHED_${esc}=(-?\\d+)`).exec(String(stdout || ''));
  if (!m) return { launched: false, pid: null };
  const pid = Number(m[1]);
  return { launched: true, pid: Number.isFinite(pid) ? Math.trunc(pid) : null };
}

function parsePollMarker(stdout, nonce) {
  const esc = String(nonce || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`__AME_COLAB_POLL_${esc}=([^\\r\\n]+)`, 'g');
  let last = null;
  let m;
  while ((m = re.exec(String(stdout || ''))) !== null) {
    try {
      last = JSON.parse(m[1].trim());
    } catch {}
  }
  return last;
}

module.exports = {
  DEFAULT_DOWNLOAD_CHUNK_BYTES,
  DEFAULT_POLL_LOG_CHUNK_BYTES,
  normalizeRemotePath,
  isOomExitCode,
  isSessionGoneError,
  buildExecWrapperScript,
  parseExecMarkers,
  buildDetachedLaunchScript,
  buildDetachedPollScript,
  parseLaunchMarker,
  parsePollMarker,
};

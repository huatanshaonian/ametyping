// Windows NetEase Cloud Music desktop client (cloudmusic.exe) bridge:
// - Playback, queue (addToNext/clear), volume, loop mode, relative/absolute seek, download via base64 JSON orpheus://
// - Silent background now-playing readout & transport controls (play/pause/next/prev) via Windows WinRT SMTC
'use strict';

const cp = require('child_process');

const SMTC_METHODS = Object.freeze({
  pause: 'TryPauseAsync',
  resume: 'TryPlayAsync',
  play: 'TryPlayAsync',
  toggle: 'TryTogglePlayPauseAsync',
  next: 'TrySkipNextAsync',
  prev: 'TrySkipPreviousAsync',
});

const CONTROL_OK_MSG = Object.freeze({
  pause: '已暂停网易云桌面端播放',
  resume: '已继续网易云桌面端播放',
  play: '已继续网易云桌面端播放',
  toggle: '已切换网易云桌面端播放状态',
  next: '已切到下一首 ♪',
  prev: '已切回上一首 ♪',
});

const VALID_MODES = Object.freeze(['cycle', 'single', 'random', 'order']);
const MODE_LABELS = Object.freeze({
  cycle: '列表循环',
  single: '单曲循环',
  random: '随机播放',
  order: '顺序播放',
});

const APP_MATCH_RE = 'cloudmusic|netease';

function buildOrpheusCmdUrl(payload) {
  if (!payload || typeof payload !== 'object' || !payload.cmd) return '';
  return `orpheus://${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}`;
}

function buildOrpheusUrl(type, originalId, cmd = 'play') {
  const allowedTypes = new Set(['song', 'playlist', 'album', 'program', 'audio']);
  const cleanType = allowedTypes.has(type) ? type : 'song';
  const cleanId = String(originalId || '').trim();
  if (!cleanId) return '';
  return buildOrpheusCmdUrl({ type: cleanType, id: cleanId, cmd: cmd === 'download' ? 'download' : 'play' });
}

function buildOrpheusVolumeUrl(volume) {
  const v = Math.max(0, Math.min(100, Math.round(Number(volume) || 0)));
  return buildOrpheusCmdUrl({ cmd: 'volume', value: v });
}

function buildOrpheusModeUrl(mode) {
  const clean = String(mode || '').trim().toLowerCase();
  if (!VALID_MODES.includes(clean)) return '';
  return buildOrpheusCmdUrl({ cmd: 'mode', value: clean });
}

function buildOrpheusSeekUrl(value) {
  if (typeof value === 'string' && /^[+-]\d+(?:\.\d+)?$/.test(value.trim())) {
    return buildOrpheusCmdUrl({ cmd: 'seek', value: value.trim() });
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '';
  return buildOrpheusCmdUrl({ cmd: 'seek', value: Math.round(n) });
}

function buildOrpheusQueueNextUrl(songIds) {
  const list = (Array.isArray(songIds) ? songIds : [songIds])
    .map((id) => String(id || '').trim())
    .filter(Boolean);
  if (!list.length) return '';
  return buildOrpheusCmdUrl({
    cmd: 'playingList',
    type: 'addToNext',
    value: list.length === 1 ? list[0] : list,
  });
}

function buildOrpheusClearQueueUrl() {
  return buildOrpheusCmdUrl({ cmd: 'playingList', type: 'clear' });
}

function defaultOpenExternal(url) {
  return new Promise((resolve, reject) => {
    if (!url || !/^orpheus:\/\/[A-Za-z0-9+/=_-]+$/i.test(url)) {
      return reject(new Error('invalid orpheus url'));
    }
    if (process.platform !== 'win32') {
      return reject(new Error('orpheus desktop launcher only supported on win32'));
    }
    cp.execFile('cmd.exe', ['/c', 'start', '', url], { windowsHide: true, timeout: 6000 }, (err) => {
      if (err) reject(err);
      else resolve(true);
    });
  });
}

function runPsEncoded(script, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    cp.execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 512 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout || '').trim(),
          stderr: String(stderr || '').trim(),
          err: err ? String(err.message || '') : '',
        });
      }
    );
  });
}

const PS_SMTC_HEADER = [
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  '$OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
  '[void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]',
  '[void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType=WindowsRuntime]',
  '$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq "AsTask" -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq \'IAsyncOperation`1\' })[0]',
  'function Invoke-Aw($op, $t) {',
  '  $n = $asTask.MakeGenericMethod($t).Invoke($null, @($op))',
  '  if ($n.Wait(2000) -and $n.IsCompleted -and -not $n.IsFaulted) { return $n.Result }',
  '  return $null',
  '}',
  '$mgr = Invoke-Aw ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])',
  '$s = $null',
  'if ($mgr) {',
  `  $s = (@($mgr.GetSessions()) | Where-Object { $_.SourceAppUserModelId -match "${APP_MATCH_RE}" } | Select-Object -First 1)`,
  '}',
].join('\n');

const PS_POLL_SCRIPT = [
  PS_SMTC_HEADER,
  '$res = @{ found = $false; playing = $false; paused = $false; app = ""; title = ""; artist = "" }',
  'if ($s) {',
  '  $pb = $s.GetPlaybackInfo()',
  '  $st = if ($pb) { [int]$pb.PlaybackStatus } else { 0 }',
  '  $playing = [bool]($st -eq 4 -or ($pb -and [string]$pb.PlaybackStatus -eq "Playing"))',
  '  $props = Invoke-Aw ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])',
  '  $res = @{',
  '    found = $true',
  '    playing = $playing',
  '    paused = (-not $playing)',
  '    app = if ($s.SourceAppUserModelId) { [string]$s.SourceAppUserModelId } else { "" }',
  '    title = if ($props -and $props.Title) { [string]$props.Title } else { "" }',
  '    artist = if ($props -and $props.Artist) { [string]$props.Artist } else { "" }',
  '  }',
  '}',
  '$res | ConvertTo-Json -Compress -Depth 3',
].join('\n');

async function pollWindowsCloudMusic() {
  if (process.platform !== 'win32') {
    return { found: false, playing: false, paused: false, app: '', title: '', artist: '' };
  }
  const r = await runPsEncoded(PS_POLL_SCRIPT, 5000);
  if (r.stdout) {
    const lines = r.stdout.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const obj = JSON.parse(lines[i]);
        if (obj && typeof obj === 'object') {
          return {
            found: Boolean(obj.found),
            playing: Boolean(obj.playing),
            paused: Boolean(obj.paused),
            app: String(obj.app || ''),
            title: String(obj.title || '').trim(),
            artist: String(obj.artist || '').trim(),
          };
        }
      } catch {}
    }
  }
  return { found: false, playing: false, paused: false, app: '', title: '', artist: '' };
}

async function controlWindowsCloudMusic(cmd) {
  const clean = String(cmd || '').trim().toLowerCase();
  const method = SMTC_METHODS[clean];
  if (!method) {
    return { ok: false, msg: `不支持的桌面端播控指令：${clean || '空'}` };
  }
  if (process.platform !== 'win32') {
    return { ok: false, msg: '仅 Windows 支持 SMTC 桌面端播控' };
  }
  const script = [
    PS_SMTC_HEADER,
    'if (-not $s) { @{ ok = $false; noSession = $true } | ConvertTo-Json -Compress; exit 0 }',
    `$ok = [bool](Invoke-Aw ($s.${method}()) ([bool]))`,
    '@{ ok = $ok; app = [string]$s.SourceAppUserModelId } | ConvertTo-Json -Compress',
  ].join('\n');
  const r = await runPsEncoded(script, 5000);
  if (r.stdout) {
    const lines = r.stdout.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const obj = JSON.parse(lines[i]);
        if (obj && typeof obj === 'object') {
          if (obj.noSession) {
            return { ok: false, noSession: true, msg: '未检测到网易云音乐桌面端会话，请先点击一首歌或歌单启动客户端〜' };
          }
          if (obj.ok) {
            return { ok: true, cmd: clean, app: obj.app || 'cloudmusic.exe', msg: CONTROL_OK_MSG[clean] || '操作成功' };
          }
          return { ok: false, cmd: clean, msg: '网易云桌面端未响应此控制命令（可能已处于目标状态）' };
        }
      } catch {}
    }
  }
  return { ok: false, cmd: clean, msg: 'SMTC 控制执行超时或失败' };
}

module.exports = {
  VALID_MODES,
  MODE_LABELS,
  buildOrpheusCmdUrl,
  buildOrpheusUrl,
  buildOrpheusVolumeUrl,
  buildOrpheusModeUrl,
  buildOrpheusSeekUrl,
  buildOrpheusQueueNextUrl,
  buildOrpheusClearQueueUrl,
  defaultOpenExternal,
  pollWindowsCloudMusic,
  controlWindowsCloudMusic,
};

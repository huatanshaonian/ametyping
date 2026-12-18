'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const VALID_CATEGORIES = new Set(['work', 'game', 'relax', 'neutral']);
const MAX_HINT_LEN = 40;
const DEFAULT_POLL_INTERVAL_MS = 12000;
const DEFAULT_DWELL_MS = 20000;
const DEFAULT_FAILURE_COOLDOWN_MS = 10 * 60 * 1000;
const EMPTY_MEDIA = Object.freeze({ playing: false, app: '', title: '', artist: '' });

const DEFAULT_RULES = Object.freeze({
  privacyBlocked: Object.freeze([
    'wechat', 'weixin', 'qq', 'tim', 'telegram', 'discord',
    'dingtalk', 'feishu', 'lark', 'slack',
    'keepass', '1password', 'bitwarden',
    'explorer', 'searchhost', 'shellexperiencehost', 'lockapp', 'taskmgr',
    'electron', 'ametyping',
  ]),
  work: Object.freeze([
    'code', 'cursor', 'windowsterminal', 'wt', 'powershell', 'pwsh', 'cmd',
    'pycharm64', 'idea64', 'devenv', 'matlab',
    'cadfeko', 'postfeko', 'editfeko', 'feko', 'tec360', 'tecplot',
    'ansys', 'ansysedt', 'cst', 'sldworks',
    'zotero', 'texstudio', 'texworks',
    'winword', 'excel', 'powerpnt',
    'acrobat', 'acrord32', 'foxitpdfreader', 'sumatrapdf',
    'obsidian', 'notion', 'typora',
    'agy', 'opencode', 'codex', 'claude',
  ]),
  game: Object.freeze([
    'genshinimpact', 'yuanshen', 'starrail', 'zenlesszonezero',
    'league of legends', 'valorant', 'cs2', 'dota2',
    'eldenring', 'cyberpunk2077', 'b1-win64-shipping', 'pukey_goddess_shot_trick',
    'factorio', 'rimworld', 'hollow_knight', 'balatro', 'minecraft',
  ]),
  relax: Object.freeze([
    'cloudmusic', 'qqmusic', 'spotify',
    'potplayermini64', 'potplayermini', 'mpv', 'vlc',
    'bilibili', 'iqiyi', 'qqlive',
  ]),
  browsers: Object.freeze([
    'chrome', 'msedge', 'firefox', 'brave', 'arc', 'vivaldi', 'opera', '360chrome',
  ]),
  browserWork: Object.freeze([
    'github', 'gitlab', 'overleaf', 'arxiv', 'scholar', 'ieee', 'sciencedirect',
    'springer', 'nature.com', 'cnki', '知网', 'localhost', '127.0.0.1',
    '梵梵看板', '糖糖看板', 'win98.huatan', 'gitea', 'stackoverflow', 'mdn',
    'huggingface', 'colab', 'kaggle', 'claude', 'chatgpt', 'deepseek',
    'gemini', 'aistudio', 'docs.',
  ]),
  browserRelax: Object.freeze([
    'bilibili', '哔哩哔哩', 'youtube', '抖音', 'douyin', 'twitch',
    '爱奇艺', '腾讯视频', '优酷', '芒果', '知乎', '小红书', '微博', '贴吧',
    'nga', '虎扑', 'pixiv', 'twitter', 'x.com', 'reddit', 'netflix',
    '动漫', '番剧', 'steam 商店', 'steam store', 'store.steampowered', 'steamdb',
  ]),
  browserGame: Object.freeze([
    '4399', 'poki', 'lichess', 'chess.com',
  ]),
  browserNeutral: Object.freeze([
    '新标签页', 'new tab', '空白页', 'about:blank', '起始页', 'start page',
    'edge://newtab', 'chrome://newtab', 'chrome://settings', 'edge://settings',
  ]),
});

const PRIVACY_SET = new Set(DEFAULT_RULES.privacyBlocked);
const WORK_SET = new Set(DEFAULT_RULES.work);
const GAME_SET = new Set(DEFAULT_RULES.game);
const RELAX_SET = new Set(DEFAULT_RULES.relax);
const BROWSER_SET = new Set(DEFAULT_RULES.browsers);
const BROWSER_NEUTRAL_SET = new Set(DEFAULT_RULES.browserNeutral);

const INCOGNITO_RE = /(?:^|[\s\-–—|(\[])(?:inprivate|incognito|private browsing|无痕|隐身|隐私浏览)(?:$|[\s\-–—|)\]])/i;

const BROWSER_SUFFIX_PATTERNS = [
  /\s*(?:和另外\s*\d+\s*个页面|and\s+\d+\s+more\s+pages?)\s*(?:[-–—|·]\s*[^-–—|·]{1,24})?\s*[-–—]\s*microsoft\s*edge$/i,
  /\s*[-–—]\s*microsoft\s*edge(?:\s*(?:dev|beta|canary))?$/i,
  /\s*[-–—]\s*google\s*chrome(?:\s*(?:beta|dev|canary))?$/i,
  /\s*[-–—]\s*mozilla\s*firefox$/i,
  /\s*[-–—]\s*firefox(?:\s*developer\s*edition)?$/i,
  /\s*[-–—]\s*brave$/i,
  /\s*[-–—]\s*arc$/i,
  /\s*[-–—]\s*vivaldi$/i,
  /\s*[-–—]\s*opera(?:\s*gx)?$/i,
  /\s*[-–—]\s*360(?:极速浏览器|安全浏览器|chrome)$/i,
  /\s*[-–—]\s*chromium$/i,
  /\s*[-–—]\s*chrome$/i,
];

const PROFILE_SUFFIX_RE = /\s*[-–—]\s*(?:个人|工作|来宾|personal|work|guest|profile\s*\d+)$/i;
const STEAM_RELAX_RE = /(?:^$|steam|store|商店|社区|community|library|库|news|新闻)/i;
const URL_RE = /\bhttps?:\/\/([^/\s?#]+)(?:[^\s]*)?/gi;
const BARE_HOST_PATH_RE = /\b((?:localhost|\d{1,3}(?:\.\d{1,3}){3}|[a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::\d+)?)(?:\/[^\s]*|\?[^\s]*|#[^\s]*)/gi;
const DOMAIN_LIKE_RE = /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|[a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::\d+)?$/i;

function normalizeProcessName(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\.exe$/i, '');
}

function stripZeroWidth(text) {
  return String(text || '').replace(/[\u200B\u200C\u200D\uFEFF]/g, '');
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileKeywordMatchers(keywords) {
  return keywords.map((kw) => {
    const lower = kw.toLowerCase();
    const isAscii = /^[a-z0-9._\-\s]+$/.test(lower);
    if (!isAscii) {
      return (text) => text.includes(lower);
    }
    const leftBound = /^[a-z0-9]/.test(lower) ? '(?<![a-z0-9])' : '';
    const rightBound = /[a-z0-9]$/.test(lower) ? '(?![a-z0-9])' : '';
    const re = new RegExp(`${leftBound}${escapeRegex(lower)}${rightBound}`, 'i');
    return (text) => re.test(text);
  });
}

const BROWSER_WORK_MATCHERS = compileKeywordMatchers(DEFAULT_RULES.browserWork);
const BROWSER_RELAX_MATCHERS = compileKeywordMatchers(DEFAULT_RULES.browserRelax);
const BROWSER_GAME_MATCHERS = compileKeywordMatchers(DEFAULT_RULES.browserGame);

function matchesAny(text, matchers) {
  if (!text) return false;
  for (let i = 0; i < matchers.length; i += 1) {
    if (matchers[i](text)) return true;
  }
  return false;
}

function stripBrowserSuffix(title) {
  let clean = stripZeroWidth(title).replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < BROWSER_SUFFIX_PATTERNS.length; i += 1) {
      const next = clean.replace(BROWSER_SUFFIX_PATTERNS[i], '').trim();
      if (next !== clean) {
        clean = next;
        changed = true;
      }
    }
    const withoutProfile = clean.replace(PROFILE_SUFFIX_RE, '').trim();
    if (withoutProfile !== clean && withoutProfile.length > 0) {
      clean = withoutProfile;
      changed = true;
    }
  }
  return clean.replace(/^(?:\(\d+\+?\)|\[\d+\+?\])\s*/, '').trim();
}

function sanitizeHintText(raw) {
  let text = stripZeroWidth(raw);
  text = text.replace(URL_RE, '$1');
  text = text.replace(BARE_HOST_PATH_RE, '$1');
  text = text.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '');
  text = text.replace(/[A-Za-z]:\\[^\s]+/g, '');
  text = text.replace(/\/[^\s]{6,}/g, '');
  text = text.replace(/\s+/g, ' ').trim();
  text = text.replace(/^[-–—|·:_\s]+|[-–—|·:_\s]+$/g, '');
  if (text.length > MAX_HINT_LEN) {
    text = text.slice(0, MAX_HINT_LEN).trim();
  }
  return text;
}

function isNeutralBrowserTitle(cleanedTitle) {
  const lower = String(cleanedTitle || '').trim().toLowerCase();
  if (!lower) return true;
  if (BROWSER_NEUTRAL_SET.has(lower)) return true;
  return /^(?:新标签页|new tab|about:blank|edge:\/\/newtab|chrome:\/\/newtab)$/i.test(lower);
}

function extractBrowserHint(title) {
  const cleaned = stripBrowserSuffix(title);
  if (isNeutralBrowserTitle(cleaned)) return '';

  // If the cleaned title directly starts with or contains a URL, prefer the hostname
  const urlMatch = cleaned.match(/\bhttps?:\/\/([^/\s?#]+)/i);
  if (urlMatch && urlMatch[1]) {
    const host = urlMatch[1].replace(/:\d+$/, '').trim();
    if (host) return host.slice(0, MAX_HINT_LEN);
  }

  const parts = cleaned
    .split(/\s+(?:-|—|–|\||·|::)\s+/)
    .map((p) => p.trim())
    .filter(Boolean);

  let chosen = cleaned;
  if (parts.length > 1) {
    // Prefer a clean domain-looking segment from right to left
    let domainPart = '';
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const candidate = sanitizeHintText(parts[i]).replace(/:\d+$/, '');
      if (DOMAIN_LIKE_RE.test(candidate)) {
        domainPart = candidate;
        break;
      }
    }
    if (domainPart) {
      chosen = domainPart;
    } else {
      const last = parts[parts.length - 1];
      const first = parts[0];
      if ((/[\\/]/.test(last) || /^\d+$/.test(last)) && !/[\\/]/.test(first)) {
        chosen = first;
      } else {
        chosen = last;
      }
    }
  }

  const sanitized = sanitizeHintText(chosen).replace(/:(\d+)$/, '');
  if (isNeutralBrowserTitle(sanitized)) return '';
  return sanitized;
}

function isPrivacyBlocked(processName, title) {
  const proc = normalizeProcessName(processName);
  if (!proc) return false;
  if (PRIVACY_SET.has(proc)) return true;
  if (BROWSER_SET.has(proc) && INCOGNITO_RE.test(stripZeroWidth(title))) {
    return true;
  }
  return false;
}

function matchBrowserCategory(text) {
  if (!text) return '';
  const lower = text.toLowerCase();
  if (matchesAny(lower, BROWSER_WORK_MATCHERS)) return 'work';
  if (matchesAny(lower, BROWSER_GAME_MATCHERS)) return 'game';
  if (matchesAny(lower, BROWSER_RELAX_MATCHERS)) return 'relax';
  return '';
}

function classifyBuiltIn(processName, title) {
  const proc = normalizeProcessName(processName);
  const rawTitle = stripZeroWidth(title);
  if (!proc) return 'neutral';
  if (isPrivacyBlocked(proc, rawTitle)) return 'neutral';

  if (WORK_SET.has(proc)) return 'work';
  if (GAME_SET.has(proc)) return 'game';
  if (RELAX_SET.has(proc)) return 'relax';

  if (proc === 'javaw') {
    return /minecraft/i.test(rawTitle) ? 'game' : '';
  }
  if (proc === 'steamwebhelper' || proc === 'steam') {
    return STEAM_RELAX_RE.test(rawTitle.trim()) ? 'relax' : 'game';
  }

  if (BROWSER_SET.has(proc)) {
    const cleaned = stripBrowserSuffix(rawTitle);
    if (isNeutralBrowserTitle(cleaned)) return 'neutral';
    const hint = extractBrowserHint(rawTitle);
    const byHint = matchBrowserCategory(hint);
    if (byHint) return byHint;
    const byCleaned = matchBrowserCategory(cleaned);
    if (byCleaned) return byCleaned;
    return hint ? '' : 'neutral';
  }

  return '';
}

function normalizeMedia(raw) {
  if (!raw || typeof raw !== 'object') {
    return { playing: false, app: '', title: '', artist: '' };
  }
  return {
    playing: Boolean(raw.playing),
    app: String(raw.app || '').trim(),
    title: String(raw.title || '').trim(),
    artist: String(raw.artist || '').trim(),
  };
}

const PS_SNAPSHOT_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  '$OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  "$code = @'",
  'using System;',
  'using System.Text;',
  'using System.Runtime.InteropServices;',
  'public static class AmeSysCtxWin32 {',
  '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
  '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
  '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);',
  '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);',
  '}',
  "'@",
  'if (-not ("AmeSysCtxWin32" -as [type])) { Add-Type -TypeDefinition $code -Language CSharp }',
  '$procName = ""',
  '$winTitle = ""',
  'try {',
  '  $hwnd = [AmeSysCtxWin32]::GetForegroundWindow()',
  '  if ($hwnd -ne [IntPtr]::Zero) {',
  '    $wpid = [uint32]0',
  '    [void][AmeSysCtxWin32]::GetWindowThreadProcessId($hwnd, [ref]$wpid)',
  '    if ($wpid -gt 0) {',
  '      $p = Get-Process -Id $wpid -ErrorAction SilentlyContinue',
  '      if ($p -and $p.ProcessName) { $procName = $p.ProcessName.ToLowerInvariant() }',
  '    }',
  '    $len = [AmeSysCtxWin32]::GetWindowTextLength($hwnd)',
  '    if ($len -gt 0) {',
  '      $sb = New-Object System.Text.StringBuilder ($len + 2)',
  '      [void][AmeSysCtxWin32]::GetWindowText($hwnd, $sb, $sb.Capacity)',
  '      $winTitle = $sb.ToString()',
  '    }',
  '  }',
  '} catch {}',
  '$media = @{ playing = $false; app = ""; title = ""; artist = "" }',
  'try {',
  '  Add-Type -AssemblyName System.Runtime.WindowsRuntime',
  '  [void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]',
  '  [void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType=WindowsRuntime]',
  '  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {',
  '    $_.Name -eq "AsTask" -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq \'IAsyncOperation`1\'',
  '  })[0]',
  '  function Invoke-WinRT($op, $t) {',
  '    $task = $asTaskGeneric.MakeGenericMethod($t).Invoke($null, @($op))',
  '    if ($task.Wait(2000) -and $task.IsCompleted -and -not $task.IsFaulted) { return $task.Result }',
  '    return $null',
  '  }',
  '  $mgr = Invoke-WinRT ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])',
  '  if ($mgr) {',
  '    $sessions = @($mgr.GetSessions())',
  '    $chosen = $null',
  '    foreach ($s in $sessions) {',
  '      try {',
  '        $pb = $s.GetPlaybackInfo()',
  '        $isPlaying = $pb -and (([int]$pb.PlaybackStatus -eq 4) -or ([string]$pb.PlaybackStatus -eq "Playing"))',
  '        if ($isPlaying) { $chosen = $s; break }',
  '        if (-not $chosen) { $chosen = $s }',
  '      } catch {}',
  '    }',
  '    if (-not $chosen) { $chosen = $mgr.GetCurrentSession() }',
  '    if ($chosen) {',
  '      $pb = $chosen.GetPlaybackInfo()',
  '      $chosenPlaying = [bool]($pb -and (([int]$pb.PlaybackStatus -eq 4) -or ([string]$pb.PlaybackStatus -eq "Playing")))',
  '      $props = Invoke-WinRT ($chosen.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])',
  '      $media = @{',
  '        playing = $chosenPlaying',
  '        app = if ($chosen.SourceAppUserModelId) { [string]$chosen.SourceAppUserModelId } else { "" }',
  '        title = if ($props -and $props.Title) { [string]$props.Title } else { "" }',
  '        artist = if ($props -and $props.Artist) { [string]$props.Artist } else { "" }',
  '      }',
  '    }',
  '  }',
  '} catch {}',
  '@{ processName = $procName; title = $winTitle; media = $media } | ConvertTo-Json -Compress -Depth 4',
].join('\n');

function pollWindowsSnapshot() {
  if (process.platform !== 'win32') {
    return Promise.resolve({
      processName: '',
      title: '',
      media: { ...EMPTY_MEDIA },
    });
  }
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', PS_SNAPSHOT_SCRIPT],
      { windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024, encoding: 'utf8' },
      (err, stdout) => {
        if (err || !stdout) {
          return resolve({ processName: '', title: '', media: { ...EMPTY_MEDIA } });
        }
        const lines = String(stdout).replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          try {
            const parsed = JSON.parse(lines[i]);
            if (parsed && typeof parsed === 'object') {
              return resolve({
                processName: normalizeProcessName(parsed.processName),
                title: String(parsed.title || ''),
                media: normalizeMedia(parsed.media),
              });
            }
          } catch (_) {
            // Try previous line if any
          }
        }
        resolve({ processName: '', title: '', media: { ...EMPTY_MEDIA } });
      }
    );
  });
}

function loadCache(cacheFile) {
  const empty = { v: 1, apps: {} };
  if (!cacheFile) return empty;
  try {
    if (!fs.existsSync(cacheFile)) return empty;
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.apps !== 'object' || !parsed.apps) {
      return empty;
    }
    const apps = {};
    for (const [k, v] of Object.entries(parsed.apps)) {
      if (!k || !v || typeof v !== 'object') continue;
      if (!VALID_CATEGORIES.has(v.category)) continue;
      apps[String(k).toLowerCase()] = {
        category: v.category,
        label: String(v.label || ''),
        source: String(v.source || 'cache'),
        updatedAt: Number(v.updatedAt) || 0,
      };
    }
    return { v: 1, apps };
  } catch (_) {
    return empty;
  }
}

function saveCache(cacheFile, cache) {
  if (!cacheFile) return;
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    const payload = JSON.stringify({ v: 1, apps: cache.apps }, null, 2);
    const tmp = `${cacheFile}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, payload, 'utf8');
    try {
      fs.renameSync(tmp, cacheFile);
    } catch (_) {
      fs.writeFileSync(cacheFile, payload, 'utf8');
      try { fs.unlinkSync(tmp); } catch (__) {}
    }
  } catch (_) {
    // Non-fatal: cache remains in memory
  }
}

function normalizeCacheKey(rawKey) {
  const key = String(rawKey || '').trim().toLowerCase();
  if (!key) return '';
  if (key.startsWith('app:') || key.startsWith('web:')) return key;
  return `app:${normalizeProcessName(key)}`;
}

function cloneResult(res) {
  return {
    category: res.category,
    processName: res.processName,
    label: res.label,
    media: { ...res.media },
    unknownPending: res.unknownPending,
  };
}

function createSystemContext({
  cacheFile,
  classifyUnknown,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  dwellMs = DEFAULT_DWELL_MS,
  poller,
  now = () => Date.now(),
  failureCooldownMs = DEFAULT_FAILURE_COOLDOWN_MS,
} = {}) {
  const pollerFn = typeof poller === 'function' ? poller : pollWindowsSnapshot;
  const cache = loadCache(cacheFile);
  const inFlight = new Set();
  const failedAt = new Map();
  let dwell = { key: '', since: 0 };
  let timer = null;
  let running = false;
  let tickBusy = false;
  let updateCallback = null;

  let latest = {
    category: 'neutral',
    processName: '',
    label: '',
    media: { ...EMPTY_MEDIA },
    unknownPending: false,
  };

  function resolveKeyAndLabel(proc, title) {
    if (!proc) return { key: '', label: '', hint: '' };
    if (BROWSER_SET.has(proc)) {
      const siteHint = extractBrowserHint(title);
      return {
        key: siteHint ? `web:${siteHint.toLowerCase()}` : '',
        label: siteHint || proc,
        hint: siteHint,
      };
    }
    return {
      key: `app:${proc}`,
      label: proc,
      hint: sanitizeHintText(title),
    };
  }

  async function pollOnce() {
    let raw;
    try {
      raw = await pollerFn();
    } catch (_) {
      raw = null;
    }

    const proc = normalizeProcessName(raw && raw.processName);
    const title = String((raw && raw.title) || '');
    const media = normalizeMedia(raw && raw.media);

    if (!proc || isPrivacyBlocked(proc, title)) {
      dwell = { key: '', since: 0 };
      latest = {
        category: 'neutral',
        processName: proc,
        label: '',
        media,
        unknownPending: false,
      };
      return cloneResult(latest);
    }

    const { key, label, hint } = resolveKeyAndLabel(proc, title);
    const cached = key ? cache.apps[key] : null;

    // Manual overrides take precedence over built-in rules
    if (cached && cached.source === 'manual' && VALID_CATEGORIES.has(cached.category)) {
      dwell = { key: '', since: 0 };
      latest = {
        category: cached.category,
        processName: proc,
        label: cached.label || label,
        media,
        unknownPending: false,
      };
      return cloneResult(latest);
    }

    const builtIn = classifyBuiltIn(proc, title);
    if (builtIn) {
      dwell = { key: '', since: 0 };
      latest = {
        category: builtIn,
        processName: proc,
        label,
        media,
        unknownPending: false,
      };
      return cloneResult(latest);
    }

    if (cached && VALID_CATEGORIES.has(cached.category)) {
      dwell = { key: '', since: 0 };
      latest = {
        category: cached.category,
        processName: proc,
        label: cached.label || label,
        media,
        unknownPending: false,
      };
      return cloneResult(latest);
    }

    // Unknown app/site (not privacy-blocked, not built-in, not cached)
    if (!key) {
      dwell = { key: '', since: 0 };
      latest = {
        category: 'neutral',
        processName: proc,
        label,
        media,
        unknownPending: false,
      };
      return cloneResult(latest);
    }

    const ts = now();
    if (dwell.key !== key) {
      dwell = { key, since: ts };
    }

    const elapsed = ts - dwell.since;
    const lastFail = failedAt.get(key);
    const inCooldown = lastFail !== undefined && (ts - lastFail) < failureCooldownMs;

    if (
      typeof classifyUnknown === 'function' &&
      elapsed >= dwellMs &&
      !inFlight.has(key) &&
      !inCooldown
    ) {
      inFlight.add(key);
      let llmRes = null;
      try {
        llmRes = await classifyUnknown({ processName: proc, hint });
      } catch (_) {
        llmRes = null;
      } finally {
        inFlight.delete(key);
      }

      if (llmRes && llmRes.ok === true && VALID_CATEGORIES.has(llmRes.category)) {
        failedAt.delete(key);
        const resolvedLabel = String(llmRes.label || label || hint || proc).trim();
        cache.apps[key] = {
          category: llmRes.category,
          label: resolvedLabel,
          source: 'llm',
          updatedAt: now(),
        };
        saveCache(cacheFile, cache);
        dwell = { key: '', since: 0 };
        latest = {
          category: llmRes.category,
          processName: proc,
          label: resolvedLabel,
          media,
          unknownPending: false,
        };
        return cloneResult(latest);
      }

      failedAt.set(key, now());
    }

    latest = {
      category: '',
      processName: proc,
      label,
      media,
      unknownPending: true,
    };
    return cloneResult(latest);
  }

  async function runTick() {
    if (!running || tickBusy) return;
    tickBusy = true;
    try {
      const snap = await pollOnce();
      if (running && typeof updateCallback === 'function') {
        try {
          updateCallback(snap);
        } catch (_) {
          // Listener errors must not stop polling
        }
      }
    } finally {
      tickBusy = false;
    }
  }

  function start(onUpdate) {
    stop();
    running = true;
    updateCallback = typeof onUpdate === 'function' ? onUpdate : null;
    runTick();
    timer = setInterval(runTick, Math.max(250, Number(pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS));
    if (timer && typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  function stop() {
    running = false;
    updateCallback = null;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function getLatest() {
    return cloneResult(latest);
  }

  function setRule(rawKey, category, label) {
    const key = normalizeCacheKey(rawKey);
    if (!key) return false;
    if (category === '' || category === null) {
      delete cache.apps[key];
      saveCache(cacheFile, cache);
      return true;
    }
    if (!VALID_CATEGORIES.has(category)) return false;
    const fallbackLabel = key.replace(/^(?:app|web):/, '');
    cache.apps[key] = {
      category,
      label: String(label || fallbackLabel).trim(),
      source: 'manual',
      updatedAt: now(),
    };
    failedAt.delete(key);
    saveCache(cacheFile, cache);
    return true;
  }

  return {
    pollOnce,
    start,
    stop,
    getLatest,
    setRule,
  };
}

module.exports = {
  createSystemContext,
  classifyBuiltIn,
  extractBrowserHint,
  isPrivacyBlocked,
  DEFAULT_RULES,
  pollWindowsSnapshot,
};

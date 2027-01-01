'use strict';
// Windows PowerShell / Win32 P/Invoke driver for app/mesh-window-layout.js.
// Finds a newly launched terminal HWND via console title beacon, reads monitor/window rects,
// places windows with DWM invisible-border compensation, and raises Z-order without stealing focus.

const { execFile } = require('child_process');

const PS_COMMON_CS = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class AmeWinLayout {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }

  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr GetConsoleWindow();
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern uint GetConsoleTitleW(StringBuilder sb, uint n);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern bool SetConsoleTitleW(string t);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size);

  public static readonly IntPtr HWND_TOP = IntPtr.Zero;
  public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
  public static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
  public const uint SWP_NOSIZE = 0x0001;
  public const uint SWP_NOMOVE = 0x0002;
  public const uint SWP_NOZORDER = 0x0004;
  public const uint SWP_NOACTIVATE = 0x0010;
  public const uint SWP_SHOWWINDOW = 0x0040;

  public static List<IntPtr> VisibleTerminals() {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h) || IsIconic(h)) return true;
      var cls = new StringBuilder(128);
      GetClassName(h, cls, 128);
      string c = cls.ToString();
      if (c == "CASCADIA_HOSTING_WINDOW_CLASS" || c == "ConsoleWindowClass") list.Add(h);
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static string TitleOf(IntPtr h) {
    var sb = new StringBuilder(512);
    GetWindowText(h, sb, 512);
    return sb.ToString();
  }

  public static string ClassOf(IntPtr h) {
    var sb = new StringBuilder(128);
    GetClassName(h, sb, 128);
    return sb.ToString();
  }

  public static bool GetRects(IntPtr h, out RECT wr, out RECT er) {
    wr = new RECT();
    er = new RECT();
    if (!GetWindowRect(h, out wr)) return false;
    if (DwmGetWindowAttribute(h, 9, out er, Marshal.SizeOf(typeof(RECT))) != 0) er = wr;
    return true;
  }

  // Place a window so its visible DWM frame matches (x, y, w, h) without activating or stealing focus.
  public static bool PlaceVisibleFrame(IntPtr h, int x, int y, int w, int hgt) {
    if (h == IntPtr.Zero || !IsWindow(h)) return false;
    if (IsZoomed(h) || IsIconic(h)) {
      ShowWindowAsync(h, 4); // SW_SHOWNOACTIVATE: restores without stealing focus or consulting STARTUPINFO
      System.Threading.Thread.Sleep(60);
    }
    RECT wr, er;
    int padL = 0, padT = 0, padR = 0, padB = 0;
    if (GetRects(h, out wr, out er)) {
      padL = Math.Max(0, er.Left - wr.Left);
      padT = Math.Max(0, er.Top - wr.Top);
      padR = Math.Max(0, wr.Right - er.Right);
      padB = Math.Max(0, wr.Bottom - er.Bottom);
    }
    int tx = x - padL;
    int ty = y - padT;
    int tw = w + padL + padR;
    int th = hgt + padT + padB;
    bool ok = SetWindowPos(h, HWND_TOP, tx, ty, tw, th, SWP_NOACTIVATE | SWP_SHOWWINDOW);
    // Second pass in case a cross-DPI monitor move updated non-client borders
    if (ok && GetRects(h, out wr, out er)) {
      int nL = Math.Max(0, er.Left - wr.Left);
      int nT = Math.Max(0, er.Top - wr.Top);
      int nR = Math.Max(0, wr.Right - er.Right);
      int nB = Math.Max(0, wr.Bottom - er.Bottom);
      if (nL != padL || nT != padT || nR != padR || nB != padB) {
        SetWindowPos(h, HWND_TOP, x - nL, y - nT, w + nL + nR, hgt + nT + nB, SWP_NOACTIVATE | SWP_SHOWWINDOW);
      }
    }
    return ok;
  }

  // Raise window above sibling non-topmost windows without activating or stealing keyboard focus.
  public static bool RaiseNoActivate(IntPtr h) {
    if (h == IntPtr.Zero || !IsWindow(h) || !IsWindowVisible(h) || IsIconic(h)) return false;
    uint flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
    SetWindowPos(h, HWND_TOPMOST, 0, 0, 0, 0, flags);
    return SetWindowPos(h, HWND_NOTOPMOST, 0, 0, 0, 0, flags);
  }
}
`;

const PS_INSPECT_AND_FIND_SCRIPT = `
param([uint32]$TargetPid, [int]$WaitMs)
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @'
${PS_COMMON_CS}
'@
[void][AmeWinLayout]::SetProcessDPIAware()

$tabCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::TabItem)

function Find-WtByBeacon([string]$needle) {
  foreach ($h in [AmeWinLayout]::VisibleTerminals()) {
    if ([AmeWinLayout]::ClassOf($h) -ne 'CASCADIA_HOSTING_WINDOW_CLASS') { continue }
    $wt = [AmeWinLayout]::TitleOf($h)
    if ($wt -and $wt.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
      return $h
    }
  }
  foreach ($h in [AmeWinLayout]::VisibleTerminals()) {
    if ([AmeWinLayout]::ClassOf($h) -ne 'CASCADIA_HOSTING_WINDOW_CLASS') { continue }
    try {
      $el = [System.Windows.Automation.AutomationElement]::FromHandle($h)
      $tabs = $el.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tabCond)
      for ($i = 0; $i -lt $tabs.Count; $i++) {
        $name = $tabs.Item($i).Current.Name
        if ($name -and $name.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
          return $h
        }
      }
    } catch {}
  }
  return [IntPtr]::Zero
}

function Locate-PidHwnd([uint32]$pidVal) {
  if ($pidVal -le 0) { return [IntPtr]::Zero }
  [void][AmeWinLayout]::FreeConsole()
  if (-not [AmeWinLayout]::AttachConsole($pidVal)) { return [IntPtr]::Zero }
  try {
    $cw = [AmeWinLayout]::GetConsoleWindow()
    if ($cw -ne [IntPtr]::Zero -and [AmeWinLayout]::ClassOf($cw) -eq 'ConsoleWindowClass' -and [AmeWinLayout]::IsWindowVisible($cw)) {
      return $cw
    }
    $origSb = New-Object System.Text.StringBuilder 512
    [void][AmeWinLayout]::GetConsoleTitleW($origSb, 512)
    $origTitle = $origSb.ToString()
    $beacon = "__AME_LAY_" + $pidVal + "_" + [Guid]::NewGuid().ToString('N').Substring(0, 6)
    [void][AmeWinLayout]::SetConsoleTitleW($beacon)
    Start-Sleep -Milliseconds 90
    $found = Find-WtByBeacon $beacon
    [void][AmeWinLayout]::SetConsoleTitleW($origTitle)
    return $found
  } finally {
    [void][AmeWinLayout]::FreeConsole()
  }
}

$targetHwnd = [IntPtr]::Zero
$deadline = [DateTime]::UtcNow.AddMilliseconds([Math]::Max(0, $WaitMs))
do {
  $targetHwnd = Locate-PidHwnd $TargetPid
  if ($targetHwnd -ne [IntPtr]::Zero) { break }
  if ([DateTime]::UtcNow -ge $deadline) { break }
  Start-Sleep -Milliseconds 160
} while ($true)

$screens = @()
foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
  $screens += @{
    deviceName = $s.DeviceName
    primary = [bool]$s.Primary
    bounds = @{ x = $s.Bounds.X; y = $s.Bounds.Y; w = $s.Bounds.Width; h = $s.Bounds.Height }
    workArea = @{ x = $s.WorkingArea.X; y = $s.WorkingArea.Y; w = $s.WorkingArea.Width; h = $s.WorkingArea.Height }
  }
}

$wins = @()
foreach ($h in [AmeWinLayout]::VisibleTerminals()) {
  $wr = New-Object AmeWinLayout+RECT
  $er = New-Object AmeWinLayout+RECT
  if ([AmeWinLayout]::GetRects($h, [ref]$wr, [ref]$er)) {
    $wins += @{
      hwnd = $h.ToInt64().ToString()
      cls = [AmeWinLayout]::ClassOf($h)
      rect = @{ x = $wr.Left; y = $wr.Top; w = ($wr.Right - $wr.Left); h = ($wr.Bottom - $wr.Top) }
      dwm = @{ x = $er.Left; y = $er.Top; w = ($er.Right - $er.Left); h = ($er.Bottom - $er.Top) }
    }
  }
}

$out = @{
  hwnd = if ($targetHwnd -ne [IntPtr]::Zero) { $targetHwnd.ToInt64().ToString() } else { '' }
  screens = $screens
  windows = $wins
}
[Console]::Out.WriteLine(($out | ConvertTo-Json -Depth 6 -Compress))
`;

const PS_PLACE_SCRIPT = `
param([int64]$Hwnd, [int]$X, [int]$Y, [int]$W, [int]$H)
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @'
${PS_COMMON_CS}
'@
[void][AmeWinLayout]::SetProcessDPIAware()
$ok = [AmeWinLayout]::PlaceVisibleFrame([IntPtr]$Hwnd, $X, $Y, $W, $H)
[Console]::Out.WriteLine($(if ($ok) { 'OK' } else { 'FAIL' }))
`;

const PS_RAISE_SCRIPT = `
param([int64]$Hwnd, [int]$AreaX, [int]$AreaY, [int]$AreaW, [int]$AreaH, [int]$CheckArea)
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @'
${PS_COMMON_CS}
'@
[void][AmeWinLayout]::SetProcessDPIAware()
$h = [IntPtr]$Hwnd
if (-not [AmeWinLayout]::IsWindow($h) -or -not [AmeWinLayout]::IsWindowVisible($h) -or [AmeWinLayout]::IsIconic($h)) {
  [Console]::Out.WriteLine('GONE')
  exit 0
}
if ($CheckArea -eq 1) {
  $wr = New-Object AmeWinLayout+RECT
  $er = New-Object AmeWinLayout+RECT
  if ([AmeWinLayout]::GetRects($h, [ref]$wr, [ref]$er)) {
    $cx = ($er.Left + $er.Right) / 2
    $cy = ($er.Top + $er.Bottom) / 2
    if ($cx -lt $AreaX -or $cx -ge ($AreaX + $AreaW) -or $cy -lt $AreaY -or $cy -ge ($AreaY + $AreaH)) {
      [Console]::Out.WriteLine('OFFSCREEN')
      exit 0
    }
  }
}
$ok = [AmeWinLayout]::RaiseNoActivate($h)
[Console]::Out.WriteLine($(if ($ok) { 'OK' } else { 'FAIL' }))
`;

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
}

function runPsScript(script, argClause, timeoutMs = 8000) {
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, stdout: '' });
  const cmd = `$s = $env:AME_LAYOUT_PS; $env:AME_LAYOUT_PS = $null; & ([ScriptBlock]::Create($s)) ${argClause}`;
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd],
      { windowsHide: true, timeout: timeoutMs, env: { ...process.env, AME_LAYOUT_PS: script } },
      (err, stdout) => {
        resolve({ ok: !err, stdout: String(stdout || '').trim() });
      }
    );
  });
}

function createWinLayoutDriver() {
  return {
    async inspectAndFind(pid, waitMs = 3500) {
      const cleanPid = Number.isInteger(pid) && pid > 0 ? pid : 0;
      const cleanWait = clampInt(waitMs, 0, 8000, 3500);
      const r = await runPsScript(
        PS_INSPECT_AND_FIND_SCRIPT,
        `-TargetPid ${cleanPid} -WaitMs ${cleanWait}`,
        Math.max(8000, cleanWait + 5000)
      );
      if (!r.ok || !r.stdout) return null;
      try {
        const line = r.stdout.split(/\r?\n/).filter(Boolean).pop() || '';
        const parsed = JSON.parse(line);
        return {
          hwnd: typeof parsed.hwnd === 'string' ? parsed.hwnd : '',
          screens: Array.isArray(parsed.screens) ? parsed.screens : [],
          windows: Array.isArray(parsed.windows) ? parsed.windows : [],
        };
      } catch {
        return null;
      }
    },
    async placeWindow(hwnd, rect) {
      if (!/^\d+$/.test(String(hwnd || ''))) return false;
      const r = await runPsScript(
        PS_PLACE_SCRIPT,
        `-Hwnd ${hwnd} -X ${Math.round(rect.x)} -Y ${Math.round(rect.y)} -W ${Math.round(rect.w)} -H ${Math.round(rect.h)}`,
        6000
      );
      return r.ok && /\bOK\b/.test(r.stdout);
    },
    async raiseWindow(hwnd, workerArea = null) {
      if (!/^\d+$/.test(String(hwnd || ''))) return 'invalid';
      const check = workerArea ? 1 : 0;
      const ax = workerArea ? Math.round(workerArea.x) : 0;
      const ay = workerArea ? Math.round(workerArea.y) : 0;
      const aw = workerArea ? Math.round(workerArea.w) : 0;
      const ah = workerArea ? Math.round(workerArea.h) : 0;
      const r = await runPsScript(
        PS_RAISE_SCRIPT,
        `-Hwnd ${hwnd} -AreaX ${ax} -AreaY ${ay} -AreaW ${aw} -AreaH ${ah} -CheckArea ${check}`,
        5000
      );
      const out = (r.stdout || '').split(/\r?\n/).filter(Boolean).pop() || '';
      if (out === 'OK') return 'ok';
      if (out === 'GONE') return 'gone';
      if (out === 'OFFSCREEN') return 'offscreen';
      return 'fail';
    },
  };
}

module.exports = { createWinLayoutDriver };

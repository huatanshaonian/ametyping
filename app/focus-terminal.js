'use strict';
// Locate and bring to foreground the exact Windows shell/terminal window (and Windows Terminal tab)
// hosting a running AI CLI session PID. Uses a brief SetConsoleTitleW beacon + UI Automation TabItem
// selection so even multiple identical "Windows PowerShell" Windows Terminal windows/tabs resolve accurately.

const { execFile } = require('child_process');

const PS_FOCUS_SCRIPT = `
param([uint32]$TargetPid, [string]$HintB64)
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class AmeFocusWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern uint GetConsoleTitleW(StringBuilder sb, uint n);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern bool SetConsoleTitleW(string t);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr h, bool fAltTab);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);

  public static bool FocusHwnd(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero) return false;
    // IMPORTANT: Never call ShowWindow() in a process launched with windowsHide:true (STARTF_USESHOWWINDOW=SW_HIDE),
    // because Windows replaces the first ShowWindow() call's nCmdShow with SW_HIDE and hides the target window!
    // Use SetWindowPos(SWP_SHOWWINDOW) + ShowWindowAsync(SW_RESTORE) instead, which never consult STARTUPINFO.
    if (!IsWindowVisible(hwnd)) {
      SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0004 | 0x0040);
    }
    if (IsIconic(hwnd)) {
      ShowWindowAsync(hwnd, 9);
    }
    IntPtr fg = GetForegroundWindow();
    uint dummy;
    uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out dummy) : 0;
    uint curTid = GetCurrentThreadId();
    uint tgtTid = GetWindowThreadProcessId(hwnd, out dummy);
    bool a1 = fgTid != 0 && fgTid != curTid && AttachThreadInput(curTid, fgTid, true);
    bool a2 = tgtTid != 0 && tgtTid != curTid && AttachThreadInput(curTid, tgtTid, true);
    BringWindowToTop(hwnd);
    bool ok = SetForegroundWindow(hwnd);
    if (!ok && GetForegroundWindow() != hwnd) {
      SwitchToThisWindow(hwnd, true);
    }
    if (a2) AttachThreadInput(curTid, tgtTid, false);
    if (a1) AttachThreadInput(curTid, fgTid, false);
    if (!IsWindowVisible(hwnd)) {
      SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0004 | 0x0040);
    }
    return IsWindowVisible(hwnd) && (ok || GetForegroundWindow() == hwnd);
  }

  public static List<IntPtr> VisibleByClass(string wantClass) {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => {
      if (IsWindowVisible(h)) {
        if (string.IsNullOrEmpty(wantClass)) { list.Add(h); }
        else {
          var cls = new StringBuilder(128); GetClassName(h, cls, 128);
          if (cls.ToString() == wantClass) list.Add(h);
        }
      }
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static string TitleOf(IntPtr h) {
    var sb = new StringBuilder(512); GetWindowText(h, sb, 512); return sb.ToString();
  }
}
'@

$hint = ''
if ($HintB64) { try { $hint = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($HintB64)).Trim() } catch {} }
$tabCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::TabItem)

function Find-WtByNeedle([string]$needle) {
  if (-not $needle) { return $null }
  foreach ($h in [AmeFocusWin]::VisibleByClass('CASCADIA_HOSTING_WINDOW_CLASS')) {
    $el = [System.Windows.Automation.AutomationElement]::FromHandle($h)
    $tabs = $el.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tabCond)
    for ($i = 0; $i -lt $tabs.Count; $i++) {
      $tab = $tabs.Item($i)
      if ($tab.Current.Name -and $tab.Current.Name.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
        return @{ hwnd = $h; tab = $tab; via = 'wt-tab' }
      }
    }
    $wt = [AmeFocusWin]::TitleOf($h)
    if ($wt -and $wt.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
      return @{ hwnd = $h; tab = $null; via = 'wt-win' }
    }
  }
  return $null
}

$found = $null
if ($TargetPid -gt 0) {
  [void][AmeFocusWin]::FreeConsole()
  if ([AmeFocusWin]::AttachConsole($TargetPid)) {
    try {
      $cw = [AmeFocusWin]::GetConsoleWindow()
      $cwClass = ''
      if ($cw -ne [IntPtr]::Zero) {
        $csb = New-Object System.Text.StringBuilder 128
        [void][AmeFocusWin]::GetClassName($cw, $csb, 128)
        $cwClass = $csb.ToString()
      }
      if ($cw -ne [IntPtr]::Zero -and $cwClass -eq 'ConsoleWindowClass' -and [AmeFocusWin]::IsWindowVisible($cw)) {
        $found = @{ hwnd = $cw; tab = $null; via = 'console' }
      } else {
        $origSb = New-Object System.Text.StringBuilder 512
        [void][AmeFocusWin]::GetConsoleTitleW($origSb, 512)
        $origTitle = $origSb.ToString()
        $beacon = "__AME_LOC_$TargetPid"
        [void][AmeFocusWin]::SetConsoleTitleW($beacon)
        Start-Sleep -Milliseconds 110
        $found = Find-WtByNeedle $beacon
        [void][AmeFocusWin]::SetConsoleTitleW($origTitle)
      }
    } finally {
      [void][AmeFocusWin]::FreeConsole()
    }
  }
}

if (-not $found -and $hint) {
  $found = Find-WtByNeedle $hint
  if (-not $found) {
    foreach ($h in [AmeFocusWin]::VisibleByClass('')) {
      $t = [AmeFocusWin]::TitleOf($h)
      if ($t -and $t.IndexOf($hint, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
        $found = @{ hwnd = $h; tab = $null; via = 'title-win' }
        break
      }
    }
  }
}

if (-not $found) {
  [Console]::Error.WriteLine('NO_MATCH')
  exit 2
}

if ($found.tab) {
  try {
    $pat = $found.tab.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
    if ($pat) { $pat.Select() }
  } catch {}
}
$ok = [AmeFocusWin]::FocusHwnd($found.hwnd)
[Console]::Error.WriteLine(("OK:" + $found.via + ":" + $found.hwnd))
exit $(if ($ok) { 0 } else { 1 })
`;

function focusTerminal(pid, titleHint = '') {
  if (process.platform !== 'win32') {
    return Promise.resolve({ ok: false, msg: '仅 Windows 支持定位本地终端窗口' });
  }
  const cleanPid = Number.isInteger(pid) && pid > 0 ? pid : 0;
  const cleanHint = String(titleHint || '').trim().slice(0, 80);
  if (!cleanPid && !cleanHint) {
    return Promise.resolve({ ok: false, msg: '该会话未绑定本地进程，无法定位终端窗口' });
  }
  const hintB64 = cleanHint ? Buffer.from(cleanHint, 'utf8').toString('base64') : '';
  const cmd = `$s = $env:AME_FOCUS_PS; $env:AME_FOCUS_PS = $null; & ([ScriptBlock]::Create($s)) -TargetPid ${cleanPid} -HintB64 '${hintB64}'`;
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd],
      { windowsHide: true, timeout: 7000, env: { ...process.env, AME_FOCUS_PS: PS_FOCUS_SCRIPT } },
      (err, _out, stderr) => {
        const s = String(stderr || '').trim();
        if (!err && /OK:/.test(s)) {
          const m = /OK:([^:\r\n]+):(\d+)/.exec(s);
          return resolve({ ok: true, via: m ? m[1] : 'win', hwnd: m ? m[2] : '' });
        }
        if (/NO_MATCH/.test(s)) {
          return resolve({ ok: false, msg: '未找到对应的可见终端窗口（可能已关闭、在后台无头运行或位于其他虚拟桌面）' });
        }
        resolve({ ok: false, msg: '无法切到终端窗口（可能是管理员权限窗口限制）' });
      }
    );
  });
}

module.exports = { focusTerminal };

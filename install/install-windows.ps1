# AmeTyping 一键安装（Windows）：糖糖桌宠 + 看板 agent + Claude Code hooks + 开机自启
#
# 运行（任选其一）：
#   irm https://raw.githubusercontent.com/huatanshaonian/ametyping/main/install/install-windows.ps1 | iex
#   在已克隆的仓库里用下面这条（不能用 -File，原因见下面说明）：
#   powershell -ExecutionPolicy Bypass -Command "iex ([IO.File]::ReadAllText((Resolve-Path .\install\install-windows.ps1), (New-Object Text.UTF8Encoding $false)))"
#     （这条下 $PSScriptRoot 为空，不会走「使用当前仓库」分支；要用当前 checkout 就先设 $env:AME_DIR=$PWD）
#
# 需要：Node.js 18+、git（没有会提示用 winget 安装），这台电脑已加入 Tailscale（agent 经它连群晖）。
# 令牌在群晖上生成（脚本会给出命令），粘贴进来时不显示；可以重复运行（已有配置可保留）。
# 无人值守：设了下面这些环境变量就不再提问——AME_KEEP（保留已有 agent.json，y/n）、AME_NAME、AME_TOKEN、
#   AME_CONTROL（y/n）、AME_FILES（all / none / 文件夹逗号分隔）、AME_HOME（保留已有配置时，是否把用户文件夹补进去，y/n）、
#   AME_INSTALL（缺 Node.js/git 时用 winget 装，y/n）、AME_MODE（pet = 糖糖桌宠；headless = 无头：不显示桌宠、
#   不装 Electron，只在后台接 hooks 和看板的回复 / 审批 / 启动，省内存和显卡，见 headless/ame-headless-win.js）。
#   另外 AME_DIR（装到哪）、AME_BRANCH（用哪个分支）、AME_SERVER（看板地址）可以覆盖下面三个默认值。
# 不用 param()：用环境变量覆盖，跟上面 AME_* 那套约定一致（irm | iex 跑法下 param 也没法传参）。
# 本文件是 UTF-8 无 BOM：带 BOM 的话 irm 会把它当普通字符留在字符串里，iex 拿它当命令名，报一行错。
# 代价：PS 5.1 按 ANSI(GBK) 读无 BOM 文件，下面的中文字符串会在「解析」阶段就吃掉引号和括号，
# 所以不能直接 -File 跑本文件；中文注释不受影响（注释吃到行尾为止，吞不过换行符）。
$Dir    = if ($env:AME_DIR)    { $env:AME_DIR }    else { "$env:USERPROFILE\ametyping" }
$Branch = if ($env:AME_BRANCH) { $env:AME_BRANCH } else { 'main' }
$Server = if ($env:AME_SERVER) { $env:AME_SERVER } else { 'ws://100.65.10.90:8788/agent' }
$ErrorActionPreference = 'Stop'
$Repo = 'https://github.com/huatanshaonian/ametyping.git'
function Step($m) { Write-Host "`n== $m" -ForegroundColor Magenta }
function Info($m) { Write-Host "   $m" }
function Warn($m) { Write-Host "   ! $m" -ForegroundColor Yellow }
function Ask($q, $def, $envName) {
  if ($envName -and (Test-Path "env:$envName")) { return (Get-Item "env:$envName").Value }   # unattended
  $a = Read-Host ("   $q" + $(if ($def) { " [$def]" } else { '' }))
  if ([string]::IsNullOrWhiteSpace($a)) { return $def } else { return $a.Trim() }
}
function Yes($q, $def = 'y', $envName) { return (Ask "$q (y/n)" $def $envName) -match '^[yY]' }
function Need($cmd, $winget, $what) {
  if (Get-Command $cmd -ErrorAction SilentlyContinue) { return }
  Warn "没找到 $what"
  if ((Get-Command winget -ErrorAction SilentlyContinue) -and (Yes "用 winget 安装 $what？" 'y' 'AME_INSTALL')) {
    winget install --id $winget -e --accept-source-agreements --accept-package-agreements
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
  }
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) { throw "请先安装 $what 再运行本脚本（装完可能要重开 PowerShell）" }
}
function WriteUtf8($path, $text) { [IO.File]::WriteAllText($path, $text, (New-Object Text.UTF8Encoding $false)) }   # no BOM: node reads these

# ---------------------------------------------------------------------------------------------------------------
Step '检查环境'
Need 'node' 'OpenJS.NodeJS.LTS' 'Node.js'
Need 'git' 'Git.Git' 'git'
$node = (Get-Command node).Source
$ver = [int]((& $node -v).TrimStart('v').Split('.')[0])
if ($ver -lt 18) { throw "Node.js 版本太旧（$(& $node -v)），需要 18 以上" }
Info "Node.js $(& $node -v)：$node"
$ts = Get-Command tailscale -ErrorAction SilentlyContinue
if ($ts) { try { Info ("Tailscale 地址：" + ((& $ts.Source ip -4) -join ' ')) } catch { Warn 'Tailscale 没有登录？' } } else { Warn '没找到 Tailscale：agent 要经 Tailscale 连到群晖，请先安装并登录' }
if (-not (Get-Command claude -ErrorAction SilentlyContinue)) { Warn '没找到 claude（Claude Code）：hooks 照样安装，装好 Claude Code 后即可生效' }

# the repository: this one if the script runs from inside it, otherwise clone / update $Dir
Step '获取代码'
if ($PSScriptRoot -and (Test-Path (Join-Path $PSScriptRoot '..\app\main.js'))) { $Dir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path; Info "使用当前仓库：$Dir" }
elseif (Test-Path (Join-Path $Dir '.git')) { Info "更新 $Dir"; git -C $Dir pull --ff-only }
else { Info "克隆到 $Dir"; git clone -b $Branch $Repo $Dir }

# the pet, or the headless service in its place (one of the two: they share the hooks' port); a reinstall keeps the choice
$defMode = if (Get-ScheduledTask -TaskName 'AmeTyping Headless' -ErrorAction SilentlyContinue) { 'headless' } else { 'pet' }
$mode = (Ask '装哪种：pet = 糖糖桌宠（动画、进度面板）；headless = 无头（不显示桌宠，只在后台跑，省资源，用看板操作）' $defMode 'AME_MODE').ToLower()
if ($mode -notin 'pet', 'headless') { throw "AME_MODE 只能是 pet 或 headless（给的是 $mode）" }
$headless = $mode -eq 'headless'

Step $(if ($headless) { '安装依赖（无头模式：不装糖糖的 Electron）' } else { '安装依赖（糖糖的 Electron 约 100 MB）' })
# a running pet / headless service / agent from an earlier install holds these files: stop them first (node outlives its task)
foreach ($t in 'AmeTyping Pet', 'AmeTyping Headless', 'AmeTyping Agent') { Stop-ScheduledTask $t -ErrorAction SilentlyContinue }
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*agent\agent.js*' -or $_.CommandLine -like '*headless\ame-headless-win.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Confirm:$false -ErrorAction SilentlyContinue }
Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$Dir\app\*" } | Stop-Process -Confirm:$false -ErrorAction SilentlyContinue
Start-Sleep 2
if ($env:HTTPS_PROXY -or $env:HTTP_PROXY) {
  $env:ELECTRON_GET_USE_PROXY = '1'                                   # Electron's downloader ignores the proxy otherwise
  $env:GLOBAL_AGENT_HTTPS_PROXY = $(if ($env:HTTPS_PROXY) { $env:HTTPS_PROXY } else { $env:HTTP_PROXY })
  Info "下载经代理 $env:GLOBAL_AGENT_HTTPS_PROXY"
}
Push-Location (Join-Path $Dir 'remote'); npm ci --omit=dev --no-audit --no-fund; $e1 = $LASTEXITCODE; Pop-Location
if ($e1) { throw 'remote 依赖安装失败' }
if (-not $headless) {                                                 # (the headless service needs nothing from app's npm)
  Push-Location (Join-Path $Dir 'app'); npm ci --no-audit --no-fund; $e2 = $LASTEXITCODE; Pop-Location
  if ($e2) { throw '糖糖（app）依赖安装失败' }
}

# ---------------------------------------------------------------------------------------------------------------
Step '配置 agent'
$agentFile = Join-Path $Dir 'remote\agent\agent.json'
$control = $true
# your own folder (C:\Users\<you>) as a root of the file explorer: "~" is whoever the agent runs as; nothing in it whose
# name starts with "." (tools keep logins and histories there), and not AppData (browsers' passwords, programs' tokens)
$homeRoot = [ordered]@{ path = '~'; hideDot = $true; deny = @('AppData') }
# Claude Code's temporary folder (%TEMP%\claude, inside AppData): the screenshots and scripts it names in its answers;
# read-only, and nothing else of AppData
$tempRoot = [ordered]@{ path = '@claude-temp'; readOnly = $true }
if ((Test-Path $agentFile) -and (Yes '已有 agent.json，保留它？' 'y' 'AME_KEEP')) {
  $old = (Get-Content $agentFile -Raw -Encoding UTF8) | ConvertFrom-Json
  $control = $old.control -eq $true
  # a config from before the home folder could be opened: every drive but C:, and nothing of C: at all
  $roots = @(); if ($old.files -and $old.files.roots) { $roots = @($old.files.roots) }
  $hasHome = @($roots | Where-Object { $_ -isnot [string] -and $_.path }).Count -gt 0
  if (($roots -contains '*') -and -not $hasHome -and (Yes '文件浏览：把你的用户文件夹（桌面、文档、下载…，不含 . 开头的和 AppData）也开放？' 'y' 'AME_HOME')) {
    $old.files.roots = @($roots) + $homeRoot
    WriteUtf8 $agentFile ($old | ConvertTo-Json -Depth 6)
    Info '已把用户文件夹加进 agent.json 的 files.roots'
  }
  # a config from before Claude Code's temporary folder could be opened: offered once
  $roots = @(); if ($old.files -and $old.files.roots) { $roots = @($old.files.roots) }
  $hasTemp = @($roots | Where-Object { $_ -isnot [string] -and $_.path -eq '@claude-temp' }).Count -gt 0
  if ($roots.Count -and -not $hasTemp -and (Yes '文件浏览：把 Claude 的临时文件夹（它放截图、临时脚本的地方，只读）也开放？' 'y' 'AME_CLAUDE_TEMP')) {
    $old.files.roots = @($roots) + $tempRoot
    WriteUtf8 $agentFile ($old | ConvertTo-Json -Depth 6)
    Info '已把 Claude 的临时文件夹（只读）加进 agent.json 的 files.roots'
  }
  # the command from 控制面板 → 电脑 carries a new token (adding a machine again voids its old one): kept config or
  # not, that token is the one that works now
  if ($env:AME_TOKEN) {
    $t = $env:AME_TOKEN.Trim()
    if ($t.Length -lt 30) { throw '令牌不对（太短）' }
    $old = (Get-Content $agentFile -Raw -Encoding UTF8) | ConvertFrom-Json
    if ($old.token -ne $t -or ($env:AME_NAME -and $old.name -ne $env:AME_NAME)) {
      $old.token = $t
      if ($env:AME_NAME) { $old.name = $env:AME_NAME }
      WriteUtf8 $agentFile ($old | ConvertTo-Json -Depth 6)
      Info '已把 agent.json 里的令牌换成这次给的新令牌'
    }
  }
} else {
  $server = Ask '看板服务器（群晖的 agent 入口）' $Server
  $name = Ask '这台电脑在看板上的名字' $env:COMPUTERNAME.ToLower() 'AME_NAME'
  Info '在群晖上生成这台电脑的令牌（ssh 到群晖后运行）：'
  Write-Host "     /var/packages/Node.js_v22/target/usr/local/bin/node /volume2/docker/ame-remote/remote/server/setup.js add-agent $name" -ForegroundColor Cyan
  if ($env:AME_TOKEN) { $token = $env:AME_TOKEN } else {
    $sec = Read-Host '   把打印出来的令牌粘贴到这里（不显示）' -AsSecureString
    $token = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
  }
  if ($token.Trim().Length -lt 30) { throw '令牌不对（太短）' }
  $control = Yes '允许从看板远程控制（回复、审批、在文件夹启动 Claude）？' 'y' 'AME_CONTROL'
  $f = Ask '文件浏览：all=除 C 盘外所有盘 + 你的用户文件夹（不含 . 开头的和 AppData）+ Claude 的临时文件夹（只读），none=不开放，或写文件夹（逗号分隔）' 'all' 'AME_FILES'
  $cfg = [ordered]@{ server = $server; token = $token.Trim(); name = $name; control = $control }
  if ($f -eq 'all') { $cfg.files = [ordered]@{ roots = @('*', $homeRoot, $tempRoot); exclude = @('C:') } }
  elseif ($f -ne 'none') { $cfg.files = [ordered]@{ roots = @($f.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ }) } }
  WriteUtf8 $agentFile ($cfg | ConvertTo-Json -Depth 6)
  Info "已写入 $agentFile"
}

# the pet's own switch for remote control (tray: 允许远程控制) follows the answer above
$petDir = Join-Path $env:APPDATA 'AmeTyping'; $petFile = Join-Path $petDir 'settings.json'
New-Item -ItemType Directory -Force $petDir | Out-Null
$pet = @{}; if (Test-Path $petFile) { try { $o = (Get-Content $petFile -Raw) | ConvertFrom-Json; $o.PSObject.Properties | ForEach-Object { $pet[$_.Name] = $_.Value } } catch {} }
$pet['remoteControl'] = $control
WriteUtf8 $petFile ($pet | ConvertTo-Json -Depth 5 -Compress)

Step '安装 Claude Code hooks（原设置会先备份）'
& $node (Join-Path $Dir 'headless\install-hooks.js')
if ((Get-Command codex -ErrorAction SilentlyContinue) -or (Test-Path (Join-Path $env:USERPROFILE '.codex')) -or ($env:CODEX_HOME -and (Test-Path -LiteralPath $env:CODEX_HOME))) {
  Step '安装 Codex hooks（原设置会先备份）'
  & $node (Join-Path $Dir 'install-codex-hooks.js')
  $codexHooks = $true
}
if ((Get-Command opencode -ErrorAction SilentlyContinue) -or (Test-Path (Join-Path $env:USERPROFILE '.config\opencode')) -or (Test-Path (Join-Path $env:USERPROFILE '.local\bin\opencode.cmd'))) {
  Step '安装 OpenCode 插件（原配置会先备份）'
  & $node (Join-Path $Dir 'install-opencode-plugin.js')
  $opencodePlugin = $true
}
if ((Get-Command agy -ErrorAction SilentlyContinue) -or (Test-Path (Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe')) -or (Test-Path (Join-Path $env:USERPROFILE '.gemini\antigravity-cli')) -or (Test-Path (Join-Path $env:USERPROFILE '.gemini\config'))) {
  Step '安装 Antigravity (agy) hooks（原设置会先备份）'
  & $node (Join-Path $Dir 'install-agy-hooks.js')
  $agyHooks = $true
}

# ---------------------------------------------------------------------------------------------------------------
Step '开机自启（登录后在后台运行）'
# the signed-in account as Windows names it (MACHINE\user): over SSH USERDOMAIN is WORKGROUP, which no account maps to
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$bootHeadless = $headless -and $isAdmin
$interactivePrincipal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$principal = if ($bootHeadless) {
  New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited
} else {
  $interactivePrincipal
}
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
foreach ($t in 'AmeTyping Pet', 'AmeTyping Headless', 'AmeTyping Desktop Bridge', 'AmeTyping Agent') {
  if (Get-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue) { Stop-ScheduledTask $t -ErrorAction SilentlyContinue; Unregister-ScheduledTask $t -Confirm:$false }
}

$t1Logon = New-ScheduledTaskTrigger -AtLogOn -User $user; $t1Logon.Delay = 'PT15S'
$t1 = if ($bootHeadless) {
  $t1Boot = New-ScheduledTaskTrigger -AtStartup; $t1Boot.Delay = 'PT15S'
  @($t1Boot, $t1Logon)
} else { $t1Logon }
# (agent and headless service: started again within a minute when they stop)
$settings2 = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
if ($headless) {
  $front = 'AmeTyping Headless'
  Register-ScheduledTask -TaskName $front -Description 'Ame 无头服务（代替糖糖桌宠接 hooks）' -Principal $principal -Settings $settings2 -Trigger $t1 `
    -Action (New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless `"$node`" `"$(Join-Path $Dir 'headless\ame-headless-win.js')`"" -WorkingDirectory (Join-Path $Dir 'headless')) | Out-Null
  if ($bootHeadless) {
    $tHelper = New-ScheduledTaskTrigger -AtLogOn -User $user; $tHelper.Delay = 'PT10S'
    Register-ScheduledTask -TaskName 'AmeTyping Desktop Bridge' -Description 'Ame 桌面终端桥接助手（跨 Session 转发控制台按键）' -Principal $interactivePrincipal -Settings $settings2 -Trigger $tHelper `
      -Action (New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless `"$node`" `"$(Join-Path $Dir 'headless\ame-headless-win.js')`" --desktop-helper" -WorkingDirectory (Join-Path $Dir 'headless')) | Out-Null
  }
} else {
  $front = 'AmeTyping Pet'
  $petExe = Join-Path $Dir 'app\node_modules\electron\dist\electron.exe'
  Register-ScheduledTask -TaskName $front -Description '糖糖桌宠' -Principal $principal -Settings $settings -Trigger $t1Logon `
    -Action (New-ScheduledTaskAction -Execute $petExe -Argument '.' -WorkingDirectory (Join-Path $Dir 'app')) | Out-Null
}
$t2Logon = New-ScheduledTaskTrigger -AtLogOn -User $user; $t2Logon.Delay = 'PT20S'
$t2 = if ($bootHeadless) {
  $t2Boot = New-ScheduledTaskTrigger -AtStartup; $t2Boot.Delay = 'PT20S'
  @($t2Boot, $t2Logon)
} else { $t2Logon }
Register-ScheduledTask -TaskName 'AmeTyping Agent' -Description 'Ame 看板 agent' -Principal $principal -Settings $settings2 -Trigger $t2 `
  -Action (New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless `"$node`" `"$(Join-Path $Dir 'remote\agent\agent.js')`"" -WorkingDirectory (Join-Path $Dir 'remote')) | Out-Null
Start-ScheduledTask $front
if ($bootHeadless) { Start-ScheduledTask 'AmeTyping Desktop Bridge' -ErrorAction SilentlyContinue }
Start-Sleep 5; Start-ScheduledTask 'AmeTyping Agent'; Start-Sleep 4

$agentUp = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object CommandLine -like '*agent\agent.js*'
Step '完成'
if ($headless) {
  $up = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object CommandLine -like '*headless\ame-headless-win.js*'
  Info ('无头服务：' + $(if ($up) { '已启动（后台，没有窗口；日志在 ~\.ametyping\headless.log）' } else { '没有启动，请看任务计划程序里的 AmeTyping Headless 和 ~\.ametyping\headless.log' }))
} else {
  Info ('糖糖：' + $(if (Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$Dir\app\*" }) { '已启动' } else { '没有启动，请看任务计划程序里的 AmeTyping Pet' }))
}
Info ('agent：' + $(if ($agentUp) { '已启动（后台）' } else { '没有启动，请看任务计划程序里的 AmeTyping Agent' }))
Info '以后每次登录 Windows 都会自动启动；打开 https://win98.huatan.org 应能在「网上邻居」里看到这台电脑。'
Info '已经开着的 Claude Code 会话要重开一次才会用上新 hooks。'
if ($codexHooks) { Info 'Codex：下次打开 Codex 时会问是否信任这几条 hooks，选信任后才生效。' }
if ($opencodePlugin) { Info 'OpenCode：插件已写进 %USERPROFILE%\.config\opencode\opencode.json，重开 OpenCode（或 /reload）后生效。' }
if ($agyHooks) { Info 'Antigravity (agy)：hooks 已写进 %USERPROFILE%\.gemini\config\hooks.json，重开 agy 会话后生效。' }

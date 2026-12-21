# Windose 桌宠（Femme Soule）设计与工程注意点总结

> **基准版本**：`main`（截至 `db9ac4d`，2026-12-22）；素材包：`femme-soule`（`manifest.json` `schemaVersion: 2`）。  
> **依据说明**：本文所有代码行数、参数阈值、音频条数均来自本仓库当前工作树与 `D:/ametyping-pet-packs/femme-soule/manifest.json` 实测；踩坑项均来自真实 Windows 运行与调试记录。

---

## 1. 整体架构与模块边界

桌宠运行在 Electron 进程中，由 **主进程编排（`app/main*.js`）**、**Canvas 舞台渲染与状态机（`app/pet/*.js`）**、**伴生副窗（对话面板 / 留声机）** 和 **NAS 远端能力（Clippy 语音路由 / 素材包增量分发）** 四层构成。

```mermaid
flowchart LR
    subgraph Main["Electron 主进程 (app/)"]
        M1["main.js (配置 / 托盘 / 右键菜单 / 127.0.0.1:3940)"]
        M2["main-sessions.js + focus-terminal.js (多 CLI 会话 / 终端置前)"]
        M3["system-context.js (前台窗口分类 + SMTC 媒体状态)"]
        M4["ncm-bridge.js + ncm-win-client.js + ncm-panel-api.js"]
        M5["pet/pack-loader.js + pack-sync.js (pet-pack:// 协议 + NAS 同步)"]
    end

    subgraph Stage["主窗口渲染层 (app/pet/)"]
        R1["pet-renderer.js (主循环 / 命中 / 弹簧视差)"]
        R2["state-machine.js (优先级状态机 / 醉酒曲线 / 自主行为)"]
        R3["audio-engine.js (洗牌袋 / 单声道互斥 / 分句 TTS)"]
        R4["bar-stage / bar-props / bar-decor / bar-glasses / video-stage"]
        R5["voice-assistant.js (单句/对话双模式录音)"]
    end

    subgraph SubWin["伴生副窗与外部联动"]
        S1["bubble.html/js (小兔子常驻对话面板 + 终端跳转)"]
        S2["bgm-panel.html/js + bgm-lyrics.js (留声机 + 滚动歌词)"]
        S3["本地 GPT-SoVITS / 网易云桌面端 / NAS Clippy"]
    end

    Main <-->|IPC| Stage
    Main <-->|IPC| SubWin
    R5 -->|本地桥接| S3
    M4 -->|orpheus:// + WinRT SMTC| S3
    M5 -->|SHA-256 增量索引| S3
```

### 核心文件清单（代码实现统计）

| 模块 | 文件 | 行数 | 职责 |
|---|---|---:|---|
| 主进程编排 | `app/main.js` | 1063 | 窗口创建、托盘/右键菜单、持久化 `settings.json`、系统空闲与活动轮询 |
| 手势与副窗定位 | `app/main-gestures.js` | 341 | 拖拽/缩放、`pchan` 点击小兔子展开常驻对话窗（`680×460`） |
| 会话监控与路由 | `app/main-sessions.js` | 535 | 接管 Claude/Codex/OpenCode/Agy 会话、OpenCode `metaOf` 存活校验、IPC 转发 |
| 本机终端置前 | `app/focus-terminal.js` | 206 | Win32 + UI Automation 精准切回独立控制台或 Windows Terminal 标签页 |
| 活动与媒体感知 | `app/system-context.js` | 726 | 前台应用 4 类分桶（未知软件经 LLM 分类并本地缓存）+ WinRT SMTC 读取 |
| 网易云联动 | `app/ncm-bridge.js` / `ncm-win-client.js` / `ncm-panel-api.js` | 812 / 234 / 801 | 歌单/日推/红心/搜索 API、Windows `orpheus://` 播控、SMTC 静默读取 |
| 滚动歌词 | `app/bgm-lyrics.js` | 162 | LRC 解析与本地秒表驱动滚动（切歌自动重置计时） |
| 渲染主循环 | `app/pet/pet-renderer.js` | 813 | 分层绘制、像素级 Alpha 点击穿透、弹簧倾斜视差、事件与音效桥接 |
| 行为状态机 | `app/pet/state-machine.js` | 920 | 动画优先级、四分桶醉酒、三把钥匙形态、呕吐时间轴 `cues`、自主行为 |
| 音频引擎 | `app/pet/audio-engine.js` | 702 | WebAudio 低延迟 SE 预解码、洗牌袋去重、语音单声道互斥、分句预取 TTS |
| 舞台与道具 | `app/pet/bar-stage.js` / `bar-props.js` / `bar-decor.js` / `bar-glasses.js` | 518 / 808 / 585 / 289 | 16:9/1:1 吧台绘制、挂画、塔罗牌扇、蜡烛、手摇铃、阴暗爬行轨迹、Shot 轮盘 |
| 语音助手前端 | `app/pet/voice-assistant.js` | 348 | `Ctrl+Shift+Space` / 魂火录音、单句与 12 轮对话双模式、声画同步出字 |
| 素材包加载与同步 | `app/pet/pack-loader.js` / `pack-sync.js` | 249 / 472 | `pet-pack://` 自定义协议与路径穿越拦截、NAS SHA-256 文件级增量同步 |

---

## 2. 舞台视觉与交互设计

![舞台形态总览](img/pet-stage-overview.png)

### 2.1 双画幅无闪烁切换（`16:9 完整酒吧` ↔ `1:1 透明吧台`）
- **固定宽画布策略**（代码实现：`app/main.js:79-86`、`app/pet/pet-renderer.js:270-288`）：1:1 透明吧台模式仍托管在固定 `16:9`（`640×360 × scale`）透明窗口内，通过点击手摇铃触发 `stageReveal` 径向催眠波（原作 35 帧 `T_TRICKEFFECT_CONFUSE`）完成画布内收缩/展开，避免调用 `win.setBounds` 引发 Windows DWM SwapChain 闪烁。
- **像素级点击穿透**（代码实现：`app/pet/pet-renderer.js:637-653`、`app/pet/video-stage.js`）：实时抽样 Canvas Alpha 缓冲，透明区域鼠标穿透到底层桌面窗口，角色、吧台道具和命中热区保持可交互。
- **渲染分层顺序**（代码实现：`app/pet/pet-renderer.js:567-634`）：
  1. 背景酒柜与计分板（16:9 模式）→ 催眠波（转场时）
  2. **哥特挂画相框（`album_frame`）**：16:9 挂在留声机上方墙面，1:1 压低置于梵梵左肩后方；显示当前网易云/BGM 专辑封面，单击直接切换播放/暂停（可在留声机界面开关）
  3. 远端环绕魂火 → **梵梵立绘（`video-stage.js`）**（其中 `standby_c_01` 爬头位于吧台后沿、`doze_table` 趴桌画在吧台木面之上、`standby_c_07` 融化小泥人画在前景最上方）
  4. 吧台木面、杯垫、3 只 Shot 酒杯（空杯玩 1°/3°/9° 轮盘，有会话时点击展开对应会话）、道具（留声机、酒瓶菜单、三把钥匙架、5 张塔罗实用法术卡、手摇铃、硬币、蜡烛置顶开关、语音魂火）
  5. 近端魂火、可收集魂火、小兔子吉祥物（`Item_usagi.png`）、顶部哥特台词飘带

### 2.2 `standby_c_01` 阴暗爬行轨迹优化
![阴暗爬行三连帧](img/pet-crawl-strip.png)

- **轨迹与防打断**（代码实现：`app/pet/bar-decor.js:374-384`、`app/pet/state-machine.js:768-785`）：
  - 单趟周期 `10.5s`：16:9 从 `+0.62w` 匀速爬出 `-0.62w`；1:1 透明吧台从 `+0.44w` 整幅爬穿至 `-0.44w`（不再在中间折返）。
  - 一旦切入 `standby_c_01`，状态机自动将 `nextIdleSwitchAt` 锁定为 `now + 10600ms`，并将 `nextAutoActionAt` 顺延至爬行结束 `+1500ms` 之后，避免待机换姿或自主动作中途截断。

---

## 3. 状态机、四分桶醉酒曲线与自主吧台生活

![语音覆盖与四分桶醉酒速率](img/pet-voice-coverage.png)

### 3.1 动画优先级（代码实现：`app/pet/state-machine.js:700-747`）
1. **拖拽中**（`standby_a_14`）
2. **临时动作队列 `override`**（开场鞠躬、干杯→喝酒、呕吐序列、戳她、AI 审批/完成、钥匙切换、自主动作）
3. **AI 宿主状态**：`waiting`（提案循环 `proposal_a/b/c`）→ `thinking`（首帧 `shuffle_b` + 每 14s 轮换思考待机，随耗时升起 1–7 阶魂火）
4. **深夜打盹**（23:30–05:30 静置 ≥5 min 点头 `doze_nod`；≥12 min 或醉酒 ≥50 趴桌 `doze_table`，见 `state-machine.js:31-32, 675-678`）
5. **常规待机**（每 7–14s 切换，65% 回主待机）：
   - A 档（醉酒 `0–39`）→ `idleA`（5 个）或 `idleYami`（4 个，开启 Level 4 且非 C 档）
   - B 档（醉酒 `40–79`）→ `idleB`（2 个）
   - C 档（醉酒 `80–100`）→ `idleC`（5 个：`standby_c_03/07/01/05/06`，**已移除 Level 4 抽象黑影 `standby_c_04`**）

### 3.2 四分桶动态醉酒曲线（代码实现：`app/pet/state-machine.js:36-42, 218-261`、`app/system-context.js`）
前台窗口每 12s 轮询，驻留 ≥20s 才切换类别；未知软件通过本地桥接请求 LLM 分类后持久化缓存到 `activity-rules.json`：

| 活动桶 | 判定条件 | 醉酒变化速率 | 说明 |
|---|---|---:|---|
| `work`（工作/编码） | 编辑器、终端、文档、科研软件等活跃 | 白天 `+1 / 3 min`；深夜 23:00–05:00 `+1 / 2 min` | 上限自动累到 `95`（不自动触发吐） |
| `relax`（放松娱乐） | 视频、音乐、社交媒体等 | `-1 / 2 min` | 缓慢回落至 `0` |
| `game`（游戏两段式） | 前 40 分钟解压期 → 超过 40 分钟转疲劳 | `≤40m`：`-1 / 2 min`；`>40m`：同 `work` 上升 | 离开/放松满 `10 min` 重置连续游戏计时 |
| `away`（离开键盘） | 系统空闲 `≥5 min`（`300s`） | `-3 / 1 min` | 快速醒酒；降到 `<35` 时清除临时黑化 |
| `neutral`（中性窗口） | 资源管理器、系统设置等 | `0` | 保持当前值 |

### 3.3 人格切换（三把钥匙）与自主吧台行为
- **三把钥匙**（`state-machine.js:28-29, 164-182`）：`白银之钥`（强制正常形态）、`黄金之钥`（自动：22:00–05:00、醉酒 ≥80、拒审/戳烦/高醉烈酒触发临时 Level 4）、`女神碎片`（常驻 Level 4 暗影病娇）。
- **自主吧台行为**（`state-machine.js:560-640`）：空闲时按 **自言自语频率档位** 周期触发 6 类行为：
  - `self_murmur`（轻声自言自语，含 `ふぁむふぁむふぁむふぁむ`、`咚咚咚咚` 等口癖，配 `murmur` 25 条池）
  - `self_drink`（自己举杯偷喝，配独立 `selfDrink` 事件并同步字幕，醉酒上限 `75`）
  - `music_chill`（播放音乐/SMTC 活跃时闭眼听歌 + 概率播 `musicChill`）
  - `self_shuffle`（洗牌发呆）、`self_coin`（自己抛硬币）、`day_nap`（白天静置 ≥15 min 低权重偶发小憩 45–75s）

---

## 4. 语音引擎、减重策略与呕吐时间轴

### 4.1 音频与防复读设计（代码实现：`app/pet/audio-engine.js`、`manifest.json`）
- **实盘素材规模**（本库实测 `manifest.json`）：70 个 `.webm` 动画、724 条角色语音（708 原作 + 16 条 GPT-SoVITS v4 定制 `.ogg`）、144 条音效、31 首游戏 BGM；当前去重已绑定 **258 条语音**（覆盖 27 个音频事件）。
- **洗牌袋去重（`pickFromBag`）**（`audio-engine.js:343-364`）：按 `(event, drunkTier, yamiMode, kind)` 维护无放回洗牌袋，池内每条播完一轮才重新洗牌，且洗牌后保证新一轮首句不等于上一轮末句。
- **单声道语音互斥与自然气口**（`audio-engine.js:135-188, 276-320`）：原生 `.ogg` 语音与本地 TTS 共享单声道队列；新语音到来时旧语音执行 `120ms` 平方曲线淡出 + `70ms` 呼吸气口再启播，同时保留并发短音效（SE）不中断。
- **自主自言自语独立音量与频率**（`app/main.js:735-775`、`app/pet/state-machine.js:44-50`、`app/pet/pet-renderer.js:140-156`）：
  - **音量（`petAutoVoiceVol`）**：右键菜单 → `提醒与音效` 6 档（`100% / 85% / 65%默认 / 40% / 20% / 0% 仅气泡字幕`），仅缩放 `murmur` / `selfDrink` / `musicChill`，不影响主动互动或语音助手音量；选非 0 档即刻试播一句 `murmur`。
  - **频率（`petAutoVoiceFreq`）**：4 档——`off`（关闭自主发声）、`low`（160–280s）、`normal`（55–125s，默认）、`high`（25–55s）。
- **干杯/前摇防截断（`extendOverrideForAudio`）**（`state-machine.js:133-147`、`pet-renderer.js:154-157`）：当 `cheers` 或 `puke_03` 播出的语音长于动画本身（`1000ms`）时，自动把停留上限分别拉宽到最多 `2800ms` / `1800ms`，避免 1 秒硬掐半句台词。

### 4.2 三套呕吐时间轴精确对齐
![呕吐动画与音效时间轴对齐](img/pet-puke-timelines.png)

经逐帧抽查原作 `puke_03~06` 与音频时长后，状态机通过 `override.cues` 在单段连续视频中定点触发音效/语音（不重启视频），分为三套流程（`state-machine.js:304-370`）：

| 分支 | 触发条件 | 动画与音频时序 |
|---|---|---|
| **常规主吐（70%）** | `normal` / `auto` 模式满醉 | `puke_03`（捂嘴强忍 `≥1.15s`，`pukeStart`）→ `puke_05`（豆豆眼喷黑瀑布循环 `2.45s`，`se_t_prerender_pukey 2.33s` + `puke`）→ `standby_c_03`（`2.8s`，`pukeEnd`） |
| **常规翻倒变体（30%）** | `normal` / `auto` 模式满醉 | `puke_04`（`4.96s` 连续播：0s `pukeStart`；**`3.15s` cue** 弯腰翻倒瞬间触发 `pukeFall` + `se_t_prerender_pukey`）→ `standby_c_03`（`2.8s`，`pukeEnd`） |
| **Level 4 超载吐** | 仅显式切换 **女神碎片（`personaMode === 'yami'`）** 满醉 | `puke_06`（`5.50s` 连续播：0s 抽象黑影变形 `pukeYamiStart`；**`2.50s` cue** 张嘴喷黑流瞬间触发 `pukeYami` + `se_level4_overkill_puke_se 2.68s`）→ `standby_c_03`（`2.8s`，`pukeEnd`） |

---

## 5. 语音助手与网易云桌面端联动

### 5.1 语音助手（`app/pet/voice-assistant.js` + `app/pet/audio-engine.js`）
- **双模式魂火**（`voice-assistant.js:22-46`）：点击语音魂火或按全局热键 **`Ctrl+Shift+Space`** 开始/结束录音；右键魂火在 **蓝色单句模式**（无历史）与 **绿色对话模式**（保留最近 `12` 轮 `chatHistory`）间切换，切回再切入自动新开对话。
- **低延迟声画同步**（`audio-engine.js:455-645`）：回复按标点拆成短分句（≤18–20 字），第 `i` 句播放时并发预取第 `i+1` 句 GPT-SoVITS 合成，并在 `onSegmentStart` 音频真正起播瞬间推进字幕显示；默认保留本地 TTS 显存，仅在口头要求清空时卸载。
- **路由与语音点歌**：语音请求经本地桥接发往 NAS Clippy（语音入口用 `gemini-4-neon (LOW)` 控延迟），可识别日常闲聊、桌宠动作指令、以及网易云点歌/搜歌单/曲风推荐（`ncm_*` 动作）。

### 5.2 网易云 Windows 桌面端联动（`app/ncm-win-client.js`、`app/bgm-lyrics.js`）
- **混合通道架构**（本库实测）：
  - **API 层**（`ncm-bridge.js` / `ncm-panel-api.js`）：负责登录态、日推（每日首次自动拉取，红心/加歌单后自动刷新，其余手动刷新）、我的歌单、收藏红心（空心未收藏 / 红色实心已收藏）、单曲/歌单/专辑搜索、专辑封面与 LRC 歌词拉取。
  - **播放控制层**（`ncm-win-client.js`）：调用 `orpheus://<base64 JSON>` 协议实现点播单曲、下一首插播、整批日推、切模式/音量/跳转；通过 Windows WinRT SMTC 实现后台静默读取正在播放曲目与播放/暂停/切歌控制。
  - **滚动歌词**（`bgm-lyrics.js`）：用本地高精度秒表计时配合切歌事件驱动 LRC 高亮滚动。

---

## 6. 小兔子常驻对话面板与终端窗口定位

![小兔子常驻对话面板](img/pet-rabbit-chat.png)

- **常驻完整对话窗**（`app/main-gestures.js`、`app/main-sessions.js`、`app/bubble.js`）：`pchan` 模式下点击小兔子直接展开 `680×460` 完整对话与底部回复面板，取消 25s 自动隐藏，点 `−`/`×` 或再次点击小兔子收起。
- **精准定位本机终端标签页**（`app/focus-terminal.js`）：顶栏在 `↗ 看板`、`↗ 拓扑` 左侧提供 **`>_ 终端`** 按钮：
  1. 独立控制台：通过 `AttachConsole(pid)` + `GetConsoleWindow()` 校验类名为 `ConsoleWindowClass` 后直接置前；
  2. Windows Terminal 多窗口/多标签页（ConPTY）：临时 `SetConsoleTitleW("__AME_LOC_<pid>")`（110ms 信标）+ UI Automation 遍历所有可见 `CASCADIA_HOSTING_WINDOW_CLASS` 窗口及其 `TabItem`，命中后立刻还原原标题、`SelectionItemPattern.Select()` 选中标签页并置前；
  3. 回退匹配：若 `AttachConsole` 失败（如权限隔离或 OpenCode 后台 `serve` 无控制台），按会话标题提示搜索 WT 标签页与可见窗口。

---

## 7. 素材包 NAS 增量同步（`app/pet/pack-sync.js` + `remote/server/pet-pack-serve.js`）

- **冷装 + 增量双策略**：首次无本地 `manifest.json` 时走整包 `.zip` 流式安装；已有本地包时请求 `/api/agent/pet-pack/index?id=femme-soule` 做文件级 SHA-256 差异比对，仅下载变更文件（带下载进度提示与 6 路并发）。
- **本机更新素材后同步到 NAS 命令**（仅 Windows 有头桌面版自动拉取）：

```powershell
scp -O "D:\ametyping-pet-packs\femme-soule\manifest.json" "nas:/volume2/docker/ame-remote/remote/server/data/pet-packs/femme-soule/manifest.json"
ssh nas "sha256sum /volume2/docker/ame-remote/remote/server/data/pet-packs/femme-soule/manifest.json"
```

---

## 8. 实战踩坑与工程注意点（Pitfalls & Invariants）

以下每一条均由本库真实故障复盘得出，后续改桌宠代码时须逐项避坑：

| # | 现象 / 踩坑点 | 根因（本库实测） | 守恒约束 / 修复方案 | 对应位置 |
|---|---|---|---|---|
| 1 | 点击 **`>_ 终端`** 后目标终端窗口反而“消失” | Node `execFile(..., { windowsHide: true })` 会把子进程 `STARTUPINFO.wShowWindow` 设为 `SW_HIDE`；Windows 内核会把该进程**第一次 `ShowWindow(任意句柄, 任何参数)`** 强行替换为 `SW_HIDE`，导致目标终端被隐藏 | 禁止在 `windowsHide: true` 子进程里调用 `ShowWindow()`；改用 `SetWindowPos(..., SWP_SHOWWINDOW)` + `ShowWindowAsync(SW_RESTORE)` + `SwitchToThisWindow`，并在末尾复查 `IsWindowVisible` | `app/focus-terminal.js:38-63` |
| 2 | Windows Terminal 子进程被误判为独立控制台 | ConPTY 下 `GetConsoleWindow()` 返回的是 `PseudoConsoleWindow` 且 `IsWindowVisible` 可能为 `true`，直接置前无效 | 必须检查 `GetClassName(cw) === 'ConsoleWindowClass'`，否则走 `SetConsoleTitleW` 110ms 信标 + UIA `TabItem` 查找 | `app/focus-terminal.js:116-135` |
| 3 | 透明背景底边出现残留金线 | 分数 DPI 缩放下按逻辑尺寸 `clearRect(0, 0, w, h)` 会漏清底部 1 物理像素 | 每帧清屏前必须先 `ctx.resetTransform()`，再按 `canvas.width, canvas.height` 清屏 | `app/pet/pet-renderer.js:542-544` |
| 4 | 摇铃切换 1:1 ↔ 16:9 出现黑闪 | 调用 Electron `win.setBounds` 改变透明窗口大小会触发 DWM SwapChain 重建 | 1:1 透明吧台固定托管在 16:9 透明画布内，纯画布内径向遮罩伸缩 | `app/main.js:79-86`、`pet-renderer.js:275-282` |
| 5 | B 档喂酒仅剩唯一一条“我自己偷喝”；B/C 档提案只剩 2 句循环 | `matchesTierPhase` 对 B 档只保留 `10<=phase<=30` 与无 `phase` 项；当池里缺 B 档语料时会被筛得只剩 1–2 条通用语料 | `selfDrink` 从 `drinkWeak` 独立拆分；给 `chat`/`proposal`/`drinkWeak`/`drinkStrong` 补齐 `phase=10/20/30`；清醒工作台词显式标 `phase: 0` | `app/pet/audio-engine.js:326-332`、`manifest.json` |
| 6 | 默认 `auto` 模式满醉时误播 Level 4 抽象黑影呕吐；高醉酒待机循环抽象黑影 | `isYamiActive()` 包含 `drunk >= 80`，满醉必过 80 导致 `auto` 模式劫持常规呕吐；`standby_c_04` 实为 `puke_06` 起手特效 | `puke_06` 仅在显式 `personaMode === 'yami'`（女神碎片）时触发；`idleC` 移除 `standby_c_04` | `app/pet/state-machine.js:304-322`、`manifest.json` |
| 7 | `standby_c_01` 爬行爬到一半消失；干杯/忍吐语音被 1 秒掐断 | 爬行一趟需 `10.5s`，常规 `nextIdleSwitchAt` 仅 `7–14s`；`cheers_a`/`puke_03` 仅 `1.0s` | 切入 `standby_c_01` 时锁 `nextIdleSwitchAt = now + 10600` 并顺延 `nextAutoActionAt`；`cheers`/`pukeStart` 调 `extendOverrideForAudio` 动态拉宽 | `app/pet/state-machine.js:133-147, 768-785` |
| 8 | OpenCode 关掉窗口后仍在桌宠列表留幽灵会话 | OpenCode v2 多会话共用一个后台 `opencode serve` PID，仅查 `procAlive(pid)` 无法识别已结束会话 | 5 秒巡检改用 `opencode.metaOf(rawSession, home)` 校验真实桥接注册与存活 | `app/main-sessions.js`、`app/opencode.js:25-33` |
| 9 | Windows `ncm-cli play` 超时且客户端无官方控制 API | `ncm-cli 0.1.7` 在 Windows 上通过 `play` 拉起播放易超时 | 弃用 `ncm-cli play`，改走 `orpheus://` base64 JSON 协议点播 + WinRT SMTC 后台播控与读取 | `app/ncm-win-client.js` |
| 10 | Electron 子进程随 shell 退出被回收 / `bubble.html` 内联脚本被拒 | 普通命令结束会清理子进程组；`bubble.html` 配有严格 CSP `default-src 'self'` | Windows 重启桌宠用 WMI `Win32_Process.Create` 脱离拉起，并在独立命令复核 `127.0.0.1:3940`；UI 截图测试 Mock 须通过外部脚本注入 | `app/bubble.html` |
| 11 | `scp` 上传 NAS 报 `subsystem request failed` | OpenSSH 9+ 默认走 SFTP 子系统，群晖 NAS 默认未开启对应子系统 | 传文件到 `nas` 统一加 `-O`（如 `scp -O`） | 本机运维实测 |

---

## 9. 常用验收与运维命令（Windows PowerShell 5.1）

```powershell
# 1. 桌宠核心单测与全仓静态导入导出校验
Set-Location D:\ametyping; node --test app/pet-pack.test.js app/pet-pack-sync.test.js app/opencode.test.js; node remote/test/check-static.js

# 2. Electron 实渲染视觉截图（不干扰 3940 线上实例）
node -e "const {execFileSync}=require('child_process'); execFileSync('D:/ametyping/app/node_modules/electron/dist/electron.exe',['.'],{cwd:'D:/ametyping/app',env:{...process.env,AME_DEMO:'D:/ametyping/docs/img/_qa',AME_DEMO_PET:'1',AME_DEMO_ASPECTS:'16:9',AME_DEMO_MODES:'bar_full,bar_transparent,yami,crawl_r,crawl_m,crawl_l',AME_DEMO_SKIP_DIALOGS:'1',AME_PORT:'3949',AME_PROFILE:'C:/Temp/ame-qa'}})"

# 3. 脱离当前 shell 重启线上桌宠，并在下一条独立命令核验 3940 端口持久在线
$old = (Get-NetTCPConnection -LocalPort 3940 -State Listen -ErrorAction SilentlyContinue).OwningProcess; if ($old) { Stop-Process -Id $old -Force }; Invoke-WmiMethod -Class Win32_Process -Name Create -ArgumentList @('"D:\ametyping\app\node_modules\electron\dist\electron.exe" .', 'D:\ametyping\app')
# （独立命令二次确认）
Get-NetTCPConnection -LocalPort 3940 -State Listen | Select-Object LocalAddress, LocalPort, OwningProcess

# 4. 查询当前存活会话（控制接口需带 x-ame-control 头）
$tok = (Get-Content "$env:USERPROFILE\.ametyping\control-token-3940" -Raw).Trim(); (Invoke-RestMethod -Uri "http://127.0.0.1:3940/control/state" -Headers @{ "x-ame-control" = $tok }).sessions | Select-Object provider, state, label
```

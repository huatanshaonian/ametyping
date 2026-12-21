# AmeTyping · 糖糖敲键盘桌宠 + Windose 跨机科研与协同远程桌面

A Bongo-Cat–style desktop pet for Windows — Ame (糖糖 / 超てんちゃん) from *NEEDY GIRL OVERDOSE* types along with you — paired with a self-hosted, Win98 / Windose-styled web desktop over Tailscale to monitor, orchestrate, archive, and drive **Claude Code / Codex / OpenCode / Antigravity (`agy`) / Kiro CLI (`kiro-cli`)** sessions, GPU HPC queues, Zotero literature deep-reading, and unified 3-tier agent memories across every machine you own.

仓库由两大部分组成（可仅独立运行桌宠，也可连入群晖 NAS 组成完整跨机工作台）：

1. **糖糖桌宠（Windows）与 Linux/Windows 无头服务**：Q 版糖糖坐在 75% 键盘后实时跟随按键敲击，下方折叠面板实时展示本机五大 AI 编程工具进度、双向权限审批卡片与无焦点回复；服务器与算力机使用轻量无头服务（`headless/`）提供同构控制接口。
2. **Windose 远程桌面（群晖 NAS 自托管网页）**：经 Tailscale 私网在电脑或手机浏览器打开经典复古桌面，集成 **Clippy 全域助手、糖糖看板、AmeMesh 多机多 Agent 协同拓扑、Mini-Slurm 算力与云超算调度、Fleet 设备与工具批量升级、Magpie AI 额度与模型池路由、Zotero 文献深读与核验库、三层长期记忆与向量检索、自动研发日报/周报/邮件/日程/重要计划**。

---

## 系统整体架构

```text
电脑 / 手机浏览器 ──(Tailscale HTTPS)──► 群晖 DSM 反向代理 443
                                              │
                                              ▼
                       NAS 主服务 (remote/server, 127.0.0.1:8787 / 8788)
          ┌──────────────────┬──────────────────┬──────────────────┬──────────────────┐
          ▼                  ▼                  ▼                  ▼                  ▼
   AmeMesh 协同黑板    Mini-Slurm 算力队列   Knowledge Vault    Zotero 10 文献库    Magpie 网关监控
  (拓扑/任务/目录围栏)  (本地GPU/Colab/曙光)  (字节存档/三层记忆)  (推送/PDF深读/核验) (额度窗口/模型池路由)
          │                  │                  │
          └──────────────────┴────────┬─────────┘ (Tailscale WSS 持久连接 + Fleet 自动分发)
                                      ▼
     各工作站 / 算力机 Agent (remote/agent) ◄── 127.0.0.1:3940 ──► 糖糖桌宠 (Win) / 无头服务 (Linux/Win)
                                                                          ▲
                                      ┌─────────────────┬─────────────────┼─────────────────┬──────────────┐
                                 Claude Code          Codex           OpenCode         Antigravity      Kiro CLI
                               (hook-relay.js)   (codex-hook.js)  (opencode-plugin)   (agy-hook.js)   (kiro-hook.js)
```

---

## 一、糖糖桌宠与五大编程工具（Harness）接入

到 [Releases](../../releases) 下载便携版 `AmeTyping-portable.exe` 双击运行，或从源码启动 `cd app && npm start`。

- **键位与动作跟随**：全局键盘钩子按指法分区映射至 GravaStar 75% 配列（仅读取物理键码，不记录或上传任何输入文字）；支持摸头、犯困、90 分钟久坐休息提醒、敲 `kangel` 变身超天酱、折叠成 P 酱、透明区域逐像素穿透与触屏轮廓模式，**双击糖糖直接打开 Windose 网页**。
- **本地面板与双向审批**：支持「弹出进度 / 常驻对话 / 关闭」三模式；工具权限请求与交互式提问（`AskUserQuestion` / `ask_question`）在面板与终端同步展示，任意一侧处理即刻生效。
- **智能音效分级**：区分权限提示音、来电提问音（`ringin`）、短回合完成音（`done`）与真正长时多步/多子代理凯旋音效（`tada`）；自动识别 `/compact` 上下文压缩与后台子代理等待态，避免维护指令误触凯旋音效。

### 五大 AI 编程客户端能力对照

| 客户端 | 接入机制与安装命令 | 实时进度 & 完整存档 | 双向权限审批卡 | 远程回复与关闭后续聊方式 | 详细文档 |
| --- | --- | --- | --- | --- | --- |
| **Claude Code** | `node headless/install-hooks.js` | 支持（含子代理与上下文占用） | 支持（含 Always 规则） | 终端无焦点注入 / `claude -p --resume` | 内置默认 |
| **Codex CLI** | `node install-codex-hooks.js`（后执行 `/hooks` 信任） | 支持（含子线程、`/` 与 `$` 提示） | 支持（含转交终端） | 终端注入 / `codex exec resume` | [Codex 支持说明](docs/codex-support.md) |
| **OpenCode** | `node install-opencode-plugin.js` | 支持（含实时厂商徽标切换） | 支持（走插件 HTTP API） | 插件 API 原样直达（无需 tmux）/ `opencode run --auto` | [OpenCode 支持说明](docs/opencode-support.md) |
| **Antigravity (`agy`)** | `node install-agy-hooks.js` | 支持（含 `THINKING` 推理链、`brain/` 产物与子代理） | 支持（含 `ask_question` 多选卡） | 终端注入 / `agy --conversation <id> -p` | [Antigravity 支持说明](docs/agy-support.md) |
| **Kiro CLI (`kiro-cli`)** | `node install-kiro-hooks.js` | 支持（跳过 `subagent` 噪音） | 终端内审批（看板按键辅助） | 终端注入 / `kiro-cli chat --resume-id <id>` | [Kiro 支持说明](docs/kiro-support.md) |

### 桌宠音乐与网易云音乐接入（留声机 · 专辑挂画 · 语音点歌）

桌宠内置哥特留声机面板（支持本地原声唱片与 **网易云音乐** 双音源，默认打开即进入「☁ 网易云」），并配有自动同步专辑封面的墙面挂画（16:9 位于留声机上方、1:1 保留于人物左后方，单击直接播放/暂停，可在留声机顶栏 `画框:开/关` 切换）。

#### 1. 双通道原理（Windows 桌面端优先）
| 能力分类 | 底层通道 | 说明 |
| --- | --- | --- |
| 日推 / 雷达与个人歌单 / 单曲·歌单·专辑搜索 / 歌词与翻译 / 红心与加歌单 | `@music163/ncm-cli`（开放平台 API） | 结果持久化缓存于 `%APPDATA%\AmeTyping\ncm-cache.json`（日推每日首开自动更新、歌单永久缓存并支持 `↻` 手动刷新、红心/加歌单自动回刷） |
| 指定播单曲·歌单·专辑 / 下一首插队 / 连播日推 / 音量 / 循环模式 / 快进快退与点词跳转 / 下载 | `orpheus://<base64-JSON>` 协议 | 直接驱动本机 Windows 网易云客户端（`cloudmusic.exe`），规避 `ncm-cli v0.1.7` Windows 守护进程 3 秒超时问题 |
| 实时歌名读取 / 暂停·继续·上一首·下一首 | Windows WinRT SMTC | 仅匹配 `cloudmusic\|netease` 会话，后台静默执行不抢焦点 |

#### 2. 首次接入步骤（Windows）
1. **准备开放平台凭证**：在网易云音乐开放平台创建应用，获取 `AppID`、`AppSecret` 与 RSA `PrivateKey`，将私钥保存为 `%USERPROFILE%\.config\ncm-cli\private_key.pem`（**切勿提交至 Git**）。
2. **安装本机网易云桌面客户端**（确保已注册 `orpheus://` 协议；非 Windows 环境可改用 `mpv`）。
3. **安装 CLI 并完成一次绑定与扫码**：
   ```powershell
   npm install -g @music163/ncm-cli
   ncm-cli configure                      # 依次填入 AppID、AppSecret 与 private_key.pem 路径；默认播放器选“稍后配置”即可
   ncm-cli login                          # 手机网易云音乐 APP 扫码授权
   ncm-cli login --check --output json    # 返回 {"success":true,...} 即完成接入
   ```
4. **防弹窗小技巧（推荐）**：Windows 版网易云客户端收到 `orpheus://` 时会在自身所在桌面触发 `showWindow`。将网易云主窗口移到**另一个 Windows 虚拟桌面**常驻，即可实现全程零弹窗、零抢焦点的后台无感点歌与播控。

#### 3. 其他电脑复用接入
在新电脑安装网易云桌面端并运行 `npm install -g @music163/ncm-cli` 后，将本机 `%USERPROFILE%\.config\ncm-cli\` 下的 `private_key.pem`、`credentials.enc.json`、`tokens.enc.json`、`config.json` 拷贝到目标电脑同路径即可免重配（若令牌过期，重新执行一次 `ncm-cli login` 扫码即可）。

#### 4. 留声机与语音控制速查
- **留声机面板**：支持日推（含一键 `▶ 连播日推`）、推荐歌单、我的歌单、`单曲 | 歌单 | 专辑` 三模搜索、每曲 `下一首插队 / 空心↔实心红心 / 加入歌单 / 下载`、循环模式与松手生效音量条、以及「歌词」页签（桌面端不向 SMTC 上报精确秒数，歌词通过本地切歌计时器自动滚动，**点击任意一行歌词**即可 `seek` 跳转并瞬间精准对齐，并支持 `-1s / +1s / 0:00` 微调）。
- **梵梵语音指令**（全局热键 `Ctrl+Shift+Space` 或点击小鬼火）：支持「放几首 Oasis 的歌」（歌手多首连播）、「放点英伦摇滚 / 爵士」（曲风歌单点播）、「放我的每日推荐」、「播红心歌单」、「收藏这首歌」、「网易云暂停/继续/上一首/下一首」、「网易云音量调到 50」、「单曲循环/随机播放」、「快进 15 秒」、「清空播放队列」。

---

## 二、Windose 远程桌面全功能模块导览

### 1. 桌面常驻全域助手 Clippy
右下角经典回形针助手（无拖动单击开关气泡，按住拖动松手即固定），详见 **[Clippy 全域助手说明](docs/clippy-assistant.md)**：
- **全域五档联合检索**：支持 `全域自动`、`当前项目`、`跨全部项目`、`文献库`、`日报与邮件`（无项目亦可随时提问），回答直接附带代码目录定位、对话原文证据、**Zotero 文献 PDF 页码直达按钮**以及关联日报/周报/邮件跳转卡。
- **安全确认式代办预览卡**：自然语言生成「加入重要计划 / 存入长期记忆 / 启动远程会话 / 提交算力队列」只读预览卡，核对参数并点击确认钮后才真正执行。
- **Harness 风格 `/` 斜杠二级联想**：键入 `/` 立即上浮补全菜单（支持 `↑/↓` 选行、`Tab` 补全、`Enter` 秒执行、`Esc` 收起），内置 `/gpu`、`/quota`、`/todo`、`/open <名称>`（二级窗口/项目/目录联想）、`/scope <范围>`、`/new`（新聊天）、`/history`（历史会话）、`/help`。多轮会话保存在服务端，刷新或换电脑都能接着聊。
- **脚下安静小胶囊**：仅在存在待验收协同节点、刚完成的算力作业、今日到期/逾期计划或新目录进展时单行静默提醒，绝不强弹大气泡。

![Clippy 斜杠指令浮层联想](docs/img/clippy-slash-menu.png)

### 2. 糖糖看板与我的电脑
- **糖糖看板（`#dashboard`）**：集中展示所有在线机器的活动与历史会话，支持按角色（`Master` / `Worker` / `Verifier` / `独立`）筛选、跨机全文与向量搜索、远程审批、终端画面查看与方向键/快捷键透传、一键复制或执行跨机续聊命令，以及同目录一键新建五大客户端会话。
- **我的电脑（`#explorer`）**：只读安全浏览各机器授权磁盘与目录（单文件上限 100 MB 分块流式读取，支持 UTF-8 / GB18030 代码文本、图片及带相对路径配图的 Markdown 实时渲染，自动屏蔽 `.ssh`/`.env*`/`*.pem` 等敏感路径）。

### 3. 项目管理与 AmeMesh 跨机多 Agent 协同（Swarm）
面向大型多文件或跨机器课题的主控协同中心（`#projects`，配套 `ame-mesh` MCP Server 与 `ame-team` 主控技能），详见 **[Swarm 协同设计](docs/mesh-swarm-plan.md)** 与 **[MCP 接口说明](docs/mcp.md)**：
- **跨机目录安全围栏**：为项目一次性配置各机器 `rw` / `ro` 目录白名单并上锁（`workspacesLocked=true`），越界操作硬拦截。
- **两级双黑板联邦（Root ↔ Sub-Master）**：支持顶层总 Master 经 `mesh_spawn(asMission=true)` 派生独立子协作局，父/子双黑板隔离并支持跨局依赖边、兄弟子局乒乓熔断、总控验收/驳回自动重开闭环，以及工作区与记忆归口继承。
- **SVG 动态拓扑图与黑板回放**：左侧持久化通信黑板（`board.jsonl`，支持 `@节点别名` 定向门铃唤醒与 `#楼层号` 证据引用），右侧实时渲染 `Master / Worker / Verifier` 及子局联邦拓扑与时间轴滑块回放。
- **共享任务板、非阻塞决策队列与标准化交接**：支持 `blockedBy` 依赖自动解锁、无碰撞文件白名单 `boundaries`、`workspaceMode="worktree"` 独立分支工作树与本机零 Token `gitAudit` 改动边界对账；支持 `mesh_decision` 非阻塞人工决策队列（挂起关联任务而不阻断旁路，附黑板/文件锚点跳转与批量批复解锁）；支持看门狗自动回落与 `mesh_review(action="handoff")` 标准化交接（自动继承契约、过户任务与 `verifierNodeId`、注入指定 `boardRefs` 楼层与工作区盘点指令）。
- **L1 / L2 / L3 分级交付门禁与 2.5GbE 全尺寸直传**：默认 L1 在隔离分支/工作树验证通过后可提交再汇报（不自动合入主干、推送或部署），L2 单阶段全绿自动合入，L3 量化红线自治推进；跨机文件传输依托 2.5GbE 局域网全尺寸自动流式分块直传（支持断点续传与 CRC-32 整文件校验），传完自动唤醒下游会话。
- **研究目录工作总结**：自动按机器与目录聚合原生会话（含已删除 worktree 归档与子局汇总），生成可人工审阅确认的课题研究主线、阶段指标与未决问题档案（见 [研究归档说明](docs/research-archive.md)）。

### 4. 设备与算力（Mini-Slurm 调度 + Fleet 设备统筹）
统一基础设施中心（`#infra`），包含四个子面板：
- **拓扑与服务（`tab=topo`）**：监控全网完整 Agent 工作站与轻量 POSIX 服务器探针（`install/ame-probe.sh`，支持 OpenWrt / 云主机 / Docker 容器启停与升级）。
- **算力与作业 Mini-Slurm（`tab=compute`）**：实时采集各算力机逐卡 GPU 显存/利用率、NUMA 拓扑与机器能力画像；支持向本地算力机、**Google Colab**（A100/L4/T4，作业结束强制 `colab stop` 停表防漏扣）及 **曙光超算 / 国家超算互联网（`sugon` Provider，支持 SSH+Slurm 与 OpenAPI v2 双模式，产物自动回传 `/mnt/nas`）** 提交、置顶与中止作业。详见 **[算力队列方案](docs/mesh-compute-queue-plan.md)** 与 **[曙光超算指南](docs/sugon-hpc-guide.md)**。
- **Agent 与 Harness 统筹（`tab=fleet`）**：`deploy.js` 发布后经 Agent 自身连接自动增量更新全网设备（含独立 `update-guard.js` 120 秒断线自动回滚，且**严格跳过本机开发目录与多工作树仓库**），设备上线重连时按内容指纹自动拉齐最新 Skills 与 Hook/MCP；支持单台或全网一键安装/更新四大编程工具、一键配置 Magpie 专属网关密钥，以及每日 `03:40` 自动巡检工具新版本写入次日早报。详见 **[Fleet 设备统筹说明](docs/fleet.md)**。
- **设备接入与令牌（`tab=agents`）**：网页端一键签发新设备令牌并生成带参安装命令，支持随时吊销。

### 5. AI 与额度中心（Magpie 网关 + 模型池确定性路由）
统一模型与配额治理中心（`#ai`）：
- **实时额度与费用监控（`tab=quota`）**：每 5 分钟同步 NAS Magpie 网关各上游账号（AGY、Devin、Kiro、DeepSeek 等）的窗口余量百分比、重置倒计时与 Token 估算花费；桌面右上角提供可折叠微件。内置 **Devin / Fable 5.2 临近到期消化顾问**，当窗口余量充足且临近重置时自动从项目阻塞项与重要计划中筛选高难课题，一键派发只读顾问会话。
- **模型路由与能力池（`tab=models`）**：维护 `fast-coder`、`flagship`、`heavy-reasoner` 等能力池候选顺位，结合 Magpie 上游配额与本地 Codex 重连即报配额实行**四档余量优先动态路由**（充足 ≥50% > 中等 > 偏低 > 告急 <10%，支持临近重置优先消耗、面板实时展示「当前首选」与「实排 #N」），遇到 `429` 或 `error` 态额度耗尽自动冷却并触发标准化交接；内置**可配置并发上限与角色约束**（按顶层大项目汇总的硬上限 `projectMax`、跨项目软上限 `globalSoft`，以及 `Sub-Master` 允许 Harness 白名单，默认仅 `agy`）；统一配置 13 项群晖后台任务、**Clippy / L3 裁判 / 曙光报错诊断**纯 HTTP 接口以及 **向量检索 Embedding API** 在线热重载。

| 模型池实时排位与并发约束 | 纯 API 实时助手与守护模型配置 | 向量检索 Embedding 在线热重载 |
| --- | --- | --- |
| ![模型池实时排位与并发约束](docs/img/ai-model-pools-rank.png) | ![纯 API 助手与守护模型配置](docs/img/ai-pure-models.png) | ![向量检索 Embedding 在线配置](docs/img/ai-embed-box.png) |
- **Skill · 角色 · MCP 一键下发（`tab=skills` / `tab=mcp`）**：仓库集中托管共享 Skill（`remote/server/mesh-skills/`）、Swarm 角色规范与五大 MCP Server（`ame-mesh`、`windose-memory`、`windose-hpc`、`windose-literature`、`windose-research`），支持上线自动拉齐与面板一键同步分发至全网在线电脑的各客户端目录。

### 6. 文献库与深读知识库（Zotero 10 + 结构化证据核验）
构建于群晖 Zotero 容器之上的科研文献工作台（`#lit`），详见 **[文献知识库架构](docs/literature-kb-architecture.md)**：
- **每日文献推送与外部检索**：聚合 OpenAlex、Crossref、arXiv、AIAA、NASA NTRS、DTIC 与中文核心期刊源，按课题画像打分推送，支持 DOI 批量下载入库与图书馆浏览器通道。
- **速读卡片与双栏 PDF 深读**：自动提炼结构化 Markdown 速读卡（可与 Obsidian 共用目录），内置双栏 PDF 阅读器（支持 Zotero 高亮批注同步、页面截图 AI 视觉识图解读公式/曲线、页码笔记一键转重要计划）。
- **结构化证据表与基准复算**：按学科 Schema 自动从全文抽取核心物理参数与误差指标并逐项核验原文页码，构建跨论文方法对比/分歧矩阵及 `.npz` 物理基准复算追踪。

### 7. 知识与记忆 + 混合向量检索
跨工具统一记忆金库（`#knowledge`），详见 **[Knowledge Vault 说明](docs/knowledge-vault.md)** 与 **[向量检索服务说明](docs/embedding-service.md)**：
- **字节级原生会话归档**：实时将五大客户端原始会话文件、子代理记录与产物按原始字节流归档至 NAS SQLite，带整文件 SHA-256 校验与断点续传。
- **三层长期记忆双向同步与按需读取**：统一管理「共享全局 · 机器专属 · 项目专属」三层记忆，保留完整修订历史与智能去重审阅，L0 规则按托管区块安全导出至各机器的 `CLAUDE.md`、`AGENTS.md`、`GEMINI.md`（冲突支持一键带备份重置且不覆盖用户手写规则），L1 态势简报与 L2 长期记忆经 `windose-memory` MCP 按项目按需读取，避免跨项目上下文污染。
- **增量语义向量引擎**：后台对历史会话切片、长期记忆与 Zotero 文献摘要/笔记建立 SQLite 向量索引，支撑看板跨机语义搜索与 Clippy 全域问答。

### 8. 日常研发效率套件与外观定制
- **工作日报与周报（`#reports`）**：每日 `04:30` 自动汇总全网机器对话进展、耗时统计、「编程工具更新」摘要，并自动核销已完成的「重要计划」；支持随时点击「总结到现在」生成实时草稿与每周自动汇总周报。
- **邮件中心（`#mail`）**：群晖本地 IMAP 归档多邮箱收件、跨邮箱重复通知智能合并、AI 重要信件分拣提醒（含截止日期自动建议待办）。见 [邮件模块说明](docs/plan-mail.md)。
- **重要计划（`#todo`）与日程日记（`#calendar`）**：支持星标置顶、多分组清单、多级子步骤、文献页码回跳，以及与 Google Calendar / Tasks 双向议程聚合与晨间桌宠气泡提醒（见 [Google 同步说明](docs/google.md)）。
- **多主题外观与音效矩阵（`#control`）**：内置 Windose 粉白、黄昏（`dusk`）、深夜（`night`）、梅子（`plum`）以及经典 Windows 98 标准灰、沙漠（`desert`）、绿野（`green`）配色，支持逐项试听与开关 12 类系统提示音。

---

## 三、部署与运维

### 1. 群晖 NAS 服务端初始化
程序部署于群晖（如 `/volume2/docker/ame-remote`），使用 Node.js 22：

```bash
node remote/server/setup.js init                        # 初始化管理员账号、scrypt 密码与 TOTP 密钥
node remote/server/setup.js production <域名> 127.0.0.1  # 启用 HTTPS 安全 Cookie，仅监听本机配合 Tailscale
remote/deploy/nas/run.sh start                          # 启动守护进程（可加入 DSM 开机任务计划）
```

- **反向代理与证书**：DSM 反向代理将 `https://<域名>:443` 转发至 `http://127.0.0.1:8787`（开启 WebSocket 标头），域名解析指向群晖 Tailscale IP；[`remote/deploy/nas/renew-cert.sh`](remote/deploy/nas/renew-cert.sh) 通过 Cloudflare DNS 自动续期证书。
- **Docker 容器状态授权**：首次以 root 运行 [`remote/deploy/nas/docker-ps-sudoers.sh`](remote/deploy/nas/docker-ps-sudoers.sh) 配置最小免密权限（详见 [`DOCKER.md`](remote/deploy/nas/DOCKER.md)）。

### 2. 工作站与算力机接入
新设备加入 Tailscale 后，在「设备与算力 › 设备接入与令牌」生成一次性安装命令粘贴执行，或运行安装脚本：

```powershell
# Windows（糖糖桌宠 / 无头模式 + Agent + 各客户端 Hooks + 登录计划任务）
irm https://raw.githubusercontent.com/huatanshaonian/ametyping/main/install/install-windows.ps1 | iex
```

```bash
# Linux（tmux 无头服务 + Agent + Hooks + systemd 用户服务）
curl -fsSL https://raw.githubusercontent.com/huatanshaonian/ametyping/main/install/install-linux.sh | bash
```

### 3. 日常带锁一键发布（`deploy.js`）
日常代码合入 `main` 并推送后，在开发机执行一条命令即可完成静态门禁、NAS 独占锁（`.ame-deploy.lock`）获取、自动备份、服务端热重启与全网 Fleet 更新包构建：

```powershell
node remote/deploy/deploy.js             # 标准发布（先跑 check-static，更新 NAS 与 Fleet 更新包并重启本机 Agent）
node remote/deploy/deploy.js --dry-run   # 仅对比远端文件差异，不执行写入
node remote/deploy/deploy.js --test      # 发布前先运行全套端到端测试
```

---

## 四、安全边界

- **零公网暴露**：Web 与 Agent 端口均仅监听 `127.0.0.1`，纯靠 Tailscale 私网加密可达。
- **双因素与敏感操作重验**：密码经 `scrypt` 加盐存储，登录绑定 TOTP 动态口令；所有写操作/远程控制（回复、审批、启动会话、保存记忆、提交算力、修改配置）均要求 1 小时内通过 TOTP 二次验证（`#gate` 自动弹窗）。
- **路径与凭据沙盒**：文件浏览强制 `realpath` 边界校验，严禁读取 `.ssh`、`.env*`、`*.pem`、`agent.json` 等密钥文件；前端严格单源 CSP + 本地 DOMPurify 净化。
- **开发目录硬保护**：`update-guard.js` 与 `fleet.js` 自动识别多工作树、非 `main` 分支、未提交改动或 `"autoUpdate": false`，保证开发仓库永不被自动覆盖。

---

## 五、开发与测试命令速查

```powershell
# 1. 全仓毫秒级静态语法与前端 ESM import/export 链接门禁（每次提交必跑）
node remote/test/check-static.js

# 2. 核心单元、协议与模块化卫生门禁测试
node --test remote/test/mesh-module-hygiene.test.js remote/test/mesh-model-router.test.js remote/test/mesh-handoff.test.js remote/test/mesh-federation-phase2.test.js
node --test remote/test/clippy-omni.test.js remote/test/knowledge.test.js remote/test/sound-events.test.js
node --test agy-hook.test.js codex-hook.test.js kiro-hook.test.js install-mesh-mcp.test.js
node --test app/agy-support.test.js app/codex-support.test.js app/kiro-support.test.js app/opencode.test.js opencode-plugin/protocol.test.mjs
node --test app/ncm-bridge.test.js app/ncm-panel-api.test.js app/pet-pack.test.js remote/test/pet-pack-sync.test.js

# 3. 隔离环境端到端与无头 Chrome 界面测试
node remote/test/e2e-knowledge.js
node remote/test/e2e-research.js
node remote/test/run.js

# 4. 糖糖桌宠本地开发与打包
cd app ; npm install ; npm start
cd app ; npm run dist
```

---

## 六、专题文档索引（`docs/`）

| 领域 | 文档链接 |
| --- | --- |
| **Clippy 全域桌面助手** | [docs/clippy-assistant.md](docs/clippy-assistant.md) |
| **五大编程工具接入** | [Antigravity (`agy`)](docs/agy-support.md) · [Codex](docs/codex-support.md) · [OpenCode](docs/opencode-support.md) · [Kiro CLI](docs/kiro-support.md) |
| **协同、MCP 与算力调度** | [AmeMesh Swarm 协同](docs/mesh-swarm-plan.md) · [MCP 工具体系](docs/mcp.md) · [Mini-Slurm 算力队列](docs/mesh-compute-queue-plan.md) · [曙光超算接入指南](docs/sugon-hpc-guide.md) · [Fleet 自动更新与一键配置](docs/fleet.md) |
| **知识、文献与日常套件** | [Knowledge Vault 三层记忆与存档](docs/knowledge-vault.md) · [向量嵌入服务](docs/embedding-service.md) · [Zotero 文献知识库架构](docs/literature-kb-architecture.md) · [研究目录档案](docs/research-archive.md) · [邮件中心](docs/plan-mail.md) · [Google 日历与任务同步](docs/google.md) |
| **界面规范与架构演进** | [信息架构整合](docs/overhaul/04-ia-integration-plan.md) · [Windose GUI 与 Token 规范](docs/overhaul/05-gui-style-spec.md) |

---

## 授权与声明

- **代码**：MIT License，见 [LICENSE](LICENSE)。
- **角色与素材**：糖糖（超てんちゃん）及《NEEDY GIRL OVERDOSE》相关角色、世界观、Windose 界面风格版权归 WSS playground / xemono（にゃるら）所有。本项目是非官方、非商业的同人作品；`app/assets/` 下的立绘、手、键帽等为 AI 辅助绘制的二次创作，窗框、对话框底图、音效与 P 酱像素猫头来自或参照原作；超天酱形态为参照同人插画重绘的二次创作；壁纸插画为游戏收录的粉丝投稿，以画师 handle 署名。Windows 98 图标与系统音效版权归 Microsoft。**素材仅限非商业用途**，不适用 MIT 授权。
- **字体**：PixelMplus12（M+ FONT LICENSE）。

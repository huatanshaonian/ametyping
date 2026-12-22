# 设备更新与 Harness：现状、待检查事项、下一步方案

2026-11-25 整理，供讨论用。已实现部分的细节见 [fleet.md](fleet.md)。本文分三块：现在做到了哪里；接下来要盯什么、点什么；agent 和 harness 的分发方式要不要改、怎么改。

## 1. 现在做到了哪里

已部署到 NAS 的版本：`d6a1bf8`（main，2026-11-25）。

| 功能 | 状态 |
|---|---|
| 部署后 agent 自动更新（经 agent 连接，不用 SSH） | 已上线。dell97（文件方式）连续两次自动更新成功 |
| 新版连不回看板时自动回滚 | dell97 实测通过；Windows 的守护进程修好了，但还没有一次真实更新跑通 |
| harness 安装与更新（Claude Code、Codex、OpenCode、Antigravity） | 已上线。面板「控制面板 › Skill 与协同 › 设备与 Harness」，可单个、单台全部、所有电脑一起 |
| 每天 03:40 检查 harness 新版本，落后的自动更新 | 已上线，**还没跑过第一次** |
| 日报「编程工具更新」一节（重大变化放在标题下面） | 已上线，等第一次每日检查之后的日报 |
| 每台电脑自己检测出网代理 | 已上线。面板里为某台填的 > 它自己检测到的 > 面板默认代理 |
| 一键配置（Claude Code / OpenCode 接 Magpie，Codex 只配代理） | 已上线，**还没在真实电脑上点过** |
| NAS `run.sh` 停不掉残留守护进程 | 已修并上线，旧版备份在 NAS 的 `run.sh.bak-20261125` |

### 各电脑当前状态

| 电脑 | 系统 | agent 安装方式 | agent 版本 | 出网代理（检测结果） |
|---|---|---|---|---|
| dell97 | Ubuntu | 文件方式（deploy.js 经 SSH 装的） | `d6a1bf8` | 路由器 `192.168.114.1:7890`（只在交互 bash 里有） |
| panasonic | Fedora | git 克隆 | `d6a1bf8`（手动 pull） | 本机 `127.0.0.1:10808` |
| dell211 | Windows | git 克隆 | `d6a1bf8`（手动 pull） | 路由器 `192.168.114.1:7890`（PowerShell 配置文件 / 系统代理） |
| remote3090 | Windows | git 克隆 | `221d295`，落后一版 | 未核对 |
| dell_laptop | Windows | git 克隆 | 未知（没有 SSH） | 未知 |
| samsung_blue | Windows | git 克隆 | 未知（没有 SSH） | 未知 |
| 本机 huatanshaonian | Windows | 开发目录，永不自动更新 | 工作目录里的代码 | 本机 `127.0.0.1:10808` |

服务器上的轻量探针（aws1、gcp1、cc-ubuntu、openwrt 的 `ame-probe.sh`）不在这套自动更新里，2026-11-24 核对时已是仓库最新版。

### 上线时发现并已修的问题

1. **Windows 自动更新从没成功过。** agent 在计划任务里以 detached 方式启动的 PowerShell 会立刻退出，负责重启 agent 的守护进程根本没起来，每次更新都在「重启中」卡 5 分钟后报失败。在 dell211 上用同样的计划任务复现，改成非 detached 后跑通（`221d295`）。
2. **git 方式的更新连不上 GitHub。** agent 和无头服务的环境里没有代理，`git pull` 走直连失败（panasonic、dell211）。现在 `git pull` 和之后的 `npm install` 走这台电脑检测到的代理（`d6a1bf8`）。
3. **探测请求其实没走代理。** Node 的 `https.request` 配 `agent: false` 时不用传进去的连接，请求实际是直连的。npm 直连本来就通，所以一开始看着正常，到 OpenAI 失败才暴露。
4. **11-24 把 panasonic 的 OpenCode 1.19.6 误报成「已是最新」。** 它在旧的 1.x 线上（npm 包 `opencode-ai`），2.x 是另一个包 `@opencode/cli`。现在更新时会对照服务器知道的最新版本，没跟上就照实说。

## 2. 接下来要做的检查和操作

### 需要在面板上点的（要登录和验证码）

位置：控制面板 › Skill 与协同 › 设备与 Harness。

| 操作 | 目的 |
|---|---|
| panasonic → 「迁移到 2.x」或「全部更新」 | 第一次定向推送 harness 更新。点完后核对：OpenCode 是否到 2.4.1、其他三个没被误动、配置文件哈希、是否走了检测到的代理、OpenCode 2.x 能否读现有的 `opencode.json` |
| remote3090 → 「更新 agent」 | 修好后的 Windows 守护进程第一次实战（自动更新每台每个版本只试一次，这台已经用掉） |
| dell_laptop → 「更新 agent」 | 同上 |
| 任选一台（建议 dell97）→ 「配置 agent」 | 一键配置第一次真实使用；确认 Claude Code 能用新发的 Magpie 密钥正常调用 |

panasonic 的现场已经留好：推送前的代码版本、四个 harness 版本和 7 个配置文件的哈希在 `~/.ametyping/push-test-*`，OpenCode 1.19.6 的程序和配置备份在 `~/.ametyping/backup-opencode-1.19.6`。

### 要观察的

- **第一次每日检查（03:40）**：NAS 能否查到各 harness 的最新版本（会生成 `remote/server/data/fleet/releases.json`）、更新日志有没有被模型概括、落后的电脑是否只更新落后的那几个、Windows 上开着会话的 harness 是否被跳过。注意：如果到那时 panasonic 还没手动点，它会被自动从 OpenCode 1.19.6 迁到 2.x。
- **第一份带「编程工具更新」的日报（04:30 之后）**：内容对不对，重大变化有没有标出来，各电脑做了什么、还落后什么。
- **本机的 harness 也会被每日检查更新。** 「开发目录不更新」只管 agent 代码，不管 harness（读代码得出的结论，没实测）。不想让本机的 Claude Code 等被自动更新，就在面板里关掉本机的「每天自动更新」。

### 还没验证或待处理的

| 事项 | 说明 |
|---|---|
| dell211 上新装的 Codex | 还没登录：`codex login --device-auth` |
| samsung_blue、dell_laptop | 没有 SSH；旧 agent 要在它们托盘里点一次「检查更新」 |
| Windows 上看板启动 Codex 时带代理 | 代码已写（`app/remote-control.js`），没实测 |
| OpenCode 1.x → 2.x 迁移 | 代码支持，没实测（panasonic 是唯一一台 1.x） |
| `e2e-claude-apis.js` 时好时坏 | 测「每台电脑的 Claude 启动入口」（`~/cc-environments/<名字>/settings.json`）：读入口、在网页上改、用某个入口启动会话、换入口接着同一段历史、密钥不落 NAS。失败的 3 项都是启动会话那一步，看板以为「这台机器没开远程控制」，即 agent 那一轮没探测到假桌宠。main 上 4 次有 3 次失败，与本次改动无关；会不会影响面板上实际启动会话没验证 |
| `e2e-mcp.js`、`e2e-lit-download.js` 各 1 项失败 | 文献 MCP 的说明文字加了一段，旧测试还在比对旧文字，main 上同样失败 |

## 3. 待讨论：agent 和 harness 的分发方式

### 3.1 为什么现在有两种 agent 更新方式

| 方式 | 哪些电脑 | 怎么来的 | 更新时新代码从哪来 |
|---|---|---|---|
| 文件方式 | dell97 | `deploy.js` 经 SSH 用 `git archive` 传 agent 需要的文件（不带 `.git`） | NAS 上的 agent 更新包，经 agent 连接下发 |
| git 方式 | 其余电脑 | 「添加电脑」页面给的命令：从 GitHub 下载安装脚本，脚本 `git clone` 整个仓库（`install/install-linux.sh:64`、`install/install-windows.ps1:61`） | 每台自己 `git pull` GitHub |

没有 SSH 的电脑，首次安装目前只能走 git 克隆这条路。

`deploy.js` 同时管服务端和 agent：检查提交 → 经 SSH 部署服务端到 NAS（按 `require()` 依赖算出要哪些文件）→ 把 agent 更新包（约 70 个文件）放到 NAS → 本机 agent 只重启。加 `--ssh-agents` 时才直接用 SSH 更新 `deploy.local.json` 里的电脑。

### 3.2 git 方式的问题

1. **依赖每台电脑自己的网络。** 各台出网方式不同（见 1 节的表），代理一变就拉不下来。今天 panasonic、dell211 就卡在这里。
2. **装的不一定是部署的那个版本。** `git pull --ff-only` 拉的是 GitHub 上 main 的最新提交（`remote/agent/fleet.js:126`），不是部署的提交。部署后如果又有人往 main 推了东西，这些电脑会装上还没部署的代码；看板比对版本对不上，还会在 5 分钟后误报失败。这是读代码得出的，没实测。
3. **每台电脑都放着整个仓库。** 服务端、测试、文档全在上面；只改了服务端的部署也会让这些电脑 pull 并重启。
4. **首次安装依赖 GitHub，Windows 还得先装 git。**

harness 更新目前也是每台各自从官方源下载，问题相同，而且量大：

| harness | 大小（panasonic 实测，Linux） | 安装方式 |
|---|---|---|
| Claude Code | 约 399 MB，每个新版本整包重下 | 原生二进制，自管 `versions/` 目录 |
| Codex | 约 429 MB（npm 目录） | npm 主包加平台二进制子包；dell97 上是独立安装器 |
| Antigravity | 约 275 MB | 官方 manifest（下载地址 + sha512）+ tar 包 |
| OpenCode | 约 216 MB（1.x） | npm 包，内含平台二进制 |

四个全更新一次每台约 1.3 GB。Claude Code 差不多天天发版，按 7 台电脑算每天几个 GB，全走路由器代理（按大小和发版频率估的，没实测）。

### 3.3 方案：统一由 NAS 提供

三件事合成一件做，它们都需要同一个基础：**NAS 提供大文件，agent 从局域网 / Tailscale 走 HTTP 下载，带每台电脑自己的令牌**。现在的 agent 更新包走 websocket、base64、每批 1.5 MB，只适合小文件。

**A. agent 代码由 NAS 下发**

- 文件方式的电脑：不变。
- git 克隆的电脑：部署时生成 **git bundle**（git 自带的打包格式，只含增量）放到 NAS；agent 下载后 `git fetch <bundle>`，再 `git merge --ff-only <部署的提交>`。仓库保持干净（直接往克隆目录里写文件会让 `git status` 有改动，这台就会被判成开发目录、从此不再自动更新），回滚照旧 `git reset --keep`。
- 解决 3.2 的第 1、2 条。

**B. harness 由 NAS 统一下载再下发**

- NAS 每天 03:40 检查时，按平台（linux-x64、windows-x64）各下载一份并校验，保留最近两个版本，约 5 GB。
- agent 从 NAS 下载后在本地安装。每家装法不同，难度从低到高：

| 顺序 | harness | 做法 | 风险 |
|---|---|---|---|
| 1 | Antigravity | manifest 给了 tar 包和 sha512，NAS 下好，agent 解压到原位置 | 低 |
| 2 | OpenCode 2.x | npm tgz，本地安装 | 低 |
| 3 | Codex | npm 主包 + 平台子包，本地 tgz 安装时 npm 会不会再去 registry 拉子包要实测；独立安装器装的另算 | 中 |
| 4 | Claude Code | `claude install [版本]` 自己联网下载，能否指定本地文件没查到；不能的话要模仿它的 `versions/` 目录和链接结构 | 高，上游一改就可能坏 |

- **必须保留后备**：NAS 下发失败，就退回现在的方式（各台按官方命令经代理更新）。
- 低风险的折中：在 NAS 上架 npm 缓存镜像（如 verdaccio）。Codex、OpenCode 原生支持换 registry，几乎不会坏，能省下大约一半流量；Claude Code、agy 仍各自下载。

**C. 首次安装从 NAS 提供**

- 「添加电脑」的命令改成从看板服务器下载安装脚本，脚本凭令牌从 NAS 下载代码包，装成文件方式。不需要 SSH、GitHub，Windows 也不用装 git，只要有 Node。
- 限制：桌宠模式需要完整的 `app/` 和 Electron 等 npm 依赖，首次安装要给完整代码包，`npm install` 仍要连 npm 源；托盘的「检查更新」现在是 `git pull`（`app/update.js`），要改成从 NAS 拉。
- 已经是 git 克隆的电脑：保留 git，改成接收 A 方案的 git bundle，不动现有目录。

### 3.4 要不要拆仓库

不建议。agent 和服务端确实共用一部分代码（例如 `remote/server/vault/local.js` 用到 `app/agy-records.js`），拆开后要么复制两份，要么做成单独的包并管版本对齐，更麻烦。`deploy.js` 已经按依赖把两边分开打包，缺的只是让所有电脑都按包更新而不是拉整个仓库，也就是 3.3 的 A 和 C。做完后，各电脑上的「整个仓库」只剩开发机这一份。

### 3.5 建议的顺序

1. 先观察第一次每日检查和日报的实际表现：下载量多大、各台更新失败多不多。
2. 先做 A（agent 由 NAS 下发），因为 3.2 第 2 条是真漏洞，平时不容易察觉。同时建好「NAS 提供大文件」的通道。
3. 再做 B，按 agy → OpenCode → Codex → Claude Code 的顺序，每一步带后备；或者只上 npm 镜像这个折中。
4. 最后做 C，和「添加电脑」页面一起改。

每一步都在分支上写，先在 dell97（Linux）和 dell211（Windows）上实测，再合并部署。

### 3.6 需要拍板的问题

1. A、B、C 做不做、按什么顺序做？
2. B 是做完整的 NAS 下发，还是只上 npm 镜像这个折中？
3. 已有的 git 克隆电脑是保留 git（接收 bundle），还是统一转成文件方式？
4. 本机的 harness 要不要排除在每日自动更新之外？
5. 服务器上的轻量探针要不要也纳入自动更新？目前它们很少改，都是最新版。

## 参考

| 位置 | 内容 |
|---|---|
| `remote/deploy/deploy.js`、`remote/deploy/deploy-lib.js` | 部署：服务端、agent 更新包、`--ssh-agents` |
| `remote/agent/fleet.js`、`remote/agent/update-guard.js` | agent 自更新、重启守护和回滚 |
| `remote/agent/harness.js` | harness 盘点、安装、更新、出网检测 |
| `remote/agent/agent-config.js` | 一键配置 |
| `remote/server/fleet/index.js`、`remote/server/fleet/releases.js` | 服务端编排、每日检查、最新版本和更新日志 |
| `install/install-linux.sh`、`install/install-windows.ps1`、`remote/public/js/apps/computers.js` | 首次安装（git 克隆） |
| `remote/deploy/nas/run.sh` | NAS 上看板服务器的启停 |
| [fleet.md](fleet.md) | 已实现部分的设计和实测记录 |

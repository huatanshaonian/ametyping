# AmeTyping 会话控制统一架构草案

当前优先完成 Codex 支持。本文记录后续可选设计，不要求本轮改造其他客户端，也不预先确定公共接口。

## 建议的分工

桌宠、远程看板和 AmeMesh 按会话发出操作。各客户端的适配器负责定位会话、选择通信方式，并报告当前能做哪些操作。

```mermaid
flowchart TD
    UI[桌宠 / 远程看板 / AmeMesh] --> S[按机器、客户端和会话 ID 定位]
    S --> C[Codex App Server]
    S --> O[OpenCode 插件]
    S --> A[agy 适配器 · 待验证]
    S --> H[Claude Code 适配器 · 待验证]
```

同一后台进程可以管理多个会话。PID 用于判断进程是否存活，不能单独决定消息发给谁。中断和追加指令还要核对当前轮次，审批要核对请求 ID。

## 现有依据与缺口

| 客户端 | 已有依据 | 仍需验证 / 实测结论 |
|---|---|---|
| Codex | 本机通过官方代理完成握手，列出并读取当前会话。见 [App Server 协议](https://developers.openai.com/codex/app-server/) | 双端收发、轮次变化、审批归属和后台重启；Linux 无头端（`headless/ame-headless.js`）尚未接入 `codex-daemon` |
| OpenCode | [现有插件](../opencode-plugin/index.js) 通过会话 API 回复、中断和审批，[桌宠](../app/opencode.js) 调用本机插件 | 本机真实会话联调、插件断线恢复 |
| agy | [Agent View](https://antigravity.google/docs/cli/agent-view/) 支持共享后台，[ACP](https://antigravity.google/docs/cli/acp/) 支持编辑器接入 | **2026-12-23 本机实测（`agy v1.6.3`）**：`agy server` 仅支持交互式本地会话（默认 `agy` 为独立进程，`--server -p` 报错拒绝）；`agy acp` 与共享 server 隔离且多进程不互通，单进程内可并发多会话与中断，但无法附着已有终端会话 |
| Claude Code | [Agent View](https://code.claude.com/docs/en/agent-view) 支持后台会话和重新连接 | **2026-12-23 本机实测（`v2.1.357`）**：`claude agents --all --json` 可只读列举交互/后台会话；但 `claude --bg` 仍为每会话独立 `--bg-pty-host` + `claude.exe`，无按 ID 发送/中断/审批接口（运行中 `--bg --resume` 会克隆副本，`-p --resume` 直接报错）。`stream-json` Host 模式仅适用于自托管会话 |
| Kiro CLI | **已归档（Archived，2026-12-24）**，见 [kiro-support.md](kiro-support.md) | 后续几乎不再使用 `kiro-cli` harness，不纳入协议迁移与新特性适配，仅保留历史会话读取与存档兼容（Magpie 反代中的 `kiro/*` 模型通道不受影响） |

## 阶段性决策：Claude Code 与 agy 暂不迁移（随 harness 演进动态重评）

结合「减少常驻 agent 进程与内存占用、同时不牺牲日常交互能力」的目标，基于 2026-12-23 本机实测，**当前阶段暂不将 Claude Code 和 agy 迁移到原生后台/协议托管模式**，维持现有终端桥接（Windows ConPTY / Linux tmux）+ Hook 审批方案：

- **Claude Code（实测 `v2.1.357`）**：`claude --bg` 底层为 `claude daemon` 加每会话独立的虚拟 PTY 宿主与 `claude.exe` 进程，不能减少进程数与内存占用，且缺少官方外部写入/中断/审批协议；`stream-json` Host 模式无法与原生终端双向同步。
- **agy（实测 `v1.6.3`）**：`agy server` 暂无类似 `codex app-server proxy` 的公开第三方控制通道；`agy acp` 虽支持单进程多会话并发与 `session/cancel`，但独立于共享 server 运行，无法与用户打开的终端窗口实时同步。

> **注意：上述结论仅对应当前已测版本，不是固定或永久决策。** 各 harness 仍在快速迭代，后续若出现以下任一变化，应重新评估并纳入统一适配器体系：
> 1. Claude Code 开放面向第三方的会话级控制协议（按 `sessionId` 发消息、追加、中断、审批），或后台改为单进程多会话托管；
> 2. Antigravity CLI 为 `agy server` 提供官方第三方代理协议，或 `agy acp` 支持附着共享 server 并与终端双向同步；
> 3. AmeTyping 中出现明确无需原生终端窗口的纯后台工作流（如纯无头 AmeMesh Worker 池），可单独为该路径引入 `agy acp` 或 Claude `stream-json` Host 适配器，而不影响日常交互会话。

## 先用 Codex 验证设计

- **输入与控制**。区分新消息、执行中追加、中断和审批。沿用 Hook 上报，避免两条通道重复处理同一请求。发送后断线且结果未知时，先核对会话，避免自动重发。
- **斜杠命令**。逐项记录原生操作、参数选择和终端菜单的处理方式。例如压缩上下文可以调用协议，打开模型菜单还需要呈现选项并核对切换结果。保留自定义提示词和路径原文。
- **验收**。同目录并开两个会话，核对消息、追加和中断只作用于目标。验证终端与桌宠同步、审批只生效一次，重启后仍能正确区分会话。

等 Codex 验收后，再与 OpenCode 的实际行为对照，决定哪些操作值得共用。界面按会话能力显示操作，分别标明可读、可回复、可审批和可操作终端。

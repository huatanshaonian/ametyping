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

| 客户端 | 已有依据 | 仍需验证 |
|---|---|---|
| Codex | 本机通过官方代理完成握手，列出并读取当前会话。见 [App Server 协议](https://developers.openai.com/codex/app-server/) | 双端收发、轮次变化、审批归属和后台重启 |
| OpenCode | [现有插件](../opencode-plugin/index.js) 通过会话 API 回复、中断和审批，[桌宠](../app/opencode.js) 调用本机插件 | 本机真实会话联调、插件断线恢复 |
| agy | [Agent View](https://antigravity.google/docs/cli/agent-view/) 支持共享后台，[ACP](https://antigravity.google/docs/cli/acp/) 支持编辑器接入 | 第三方能否控制已经打开的共享会话 |
| Claude Code | [Agent View](https://code.claude.com/docs/en/agent-view) 支持后台会话和重新连接 | 第三方能否按会话 ID 操作已有会话，普通终端会话是否适用 |

## 先用 Codex 验证设计

- **输入与控制**。区分新消息、执行中追加、中断和审批。沿用 Hook 上报，避免两条通道重复处理同一请求。发送后断线且结果未知时，先核对会话，避免自动重发。
- **斜杠命令**。逐项记录原生操作、参数选择和终端菜单的处理方式。例如压缩上下文可以调用协议，打开模型菜单还需要呈现选项并核对切换结果。保留自定义提示词和路径原文。
- **验收**。同目录并开两个会话，核对消息、追加和中断只作用于目标。验证终端与桌宠同步、审批只生效一次，重启后仍能正确区分会话。

等 Codex 验收后，再与 OpenCode 的实际行为对照，决定哪些操作值得共用。界面按会话能力显示操作，分别标明可读、可回复、可审批和可操作终端。

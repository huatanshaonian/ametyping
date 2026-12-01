# Clippy 全域桌面助手使用与架构说明

Windose 桌面右下角常驻的经典 Office 97 回形针助手（`Clippy`），集成了**五档全域知识检索**、**Zotero 文献页码直达**、**确认门控代办预览卡**、**主流 Harness 风格 `/` 斜杠指令二级联想**与**脚下安静小胶囊提醒**。

---

## 1. 桌面交互与视觉规范

| 操作 / 元素 | 行为规则 | 设计细节 |
| --- | --- | --- |
| **无拖动单击回形针** | 立即展开 / 收起经典 `#FFFFCC` 浅黄对话气泡 | 默认安静收起，绝不主动弹窗打断工作 |
| **按住回形针或气泡顶栏拖动** | 实时移动位置，**松开鼠标即刻固定** | 自动按屏幕缩放比（`zoom()`）与视口边界限位，防止气泡溢出顶边或左边 |
| **桌面层级（Z-Index）** | 收起态位于桌面插件层（`--z-widget`），展开态升至浮层（`--z-popover`） | 经典浅黄纸面独立配色（`--clippy-*` token），在粉白、深夜、梅子、Win98 主题下均保持高对比度 |
| **右上角 `⚙` 按钮** | 直达 `#ai?tab=models&sec=clippy` | 在「AI 与额度中心 › 模型路由」中单独指定 Clippy 使用的模型 |

---

## 2. 全域五档知识检索与原文跳转

气泡左上角下拉框（或通过 `/scope <范围>` 指令）支持 5 种检索范围切换；当系统尚未登记任何项目时，会自动回退至 `全域自动` 模式，无前置门槛：

| 范围标识 | 界面名称 | 联合检索数据源 | 一键跳转卡片 |
| --- | --- | --- | --- |
| `omni` | **全域自动**（默认） | 项目总览与目录总结 + 三层长期记忆 + Zotero 文献库 + 日报/周报/邮件 + 跨机语义会话 + 实时设备/待办快照 | 代码目录、对话证据、PDF 深读页码、日报/邮件/会话、代办确认卡 |
| `project` | **当前项目** | 当前绑定项目的宏观总览、各机器工作树目录总结、项目记忆与 `research_events` 原文证据 | `定位到拓扑图节点`、`打开目录`、`查看原文` |
| `all` | **跨全部项目** | 全部已登记项目的目录总结、分支代码位置、实验量化指标与跨设备会话片段 | 跨机目录卡片 + 会话原文证据弹窗 |
| `lit` | **文献库** | 群晖 Zotero 条目镜像、深读批注页码、向量语义检索（`queryLit`）与结构化核验证据表（`kbStruct`） | `📖 PDF 深读 (第 N 页)` 直达原书页码、`在文献库查看` 打开条目卡片 |
| `reports` | **日报与邮件** | 每日研发自动日报、周报（`week-YYYY-MM-DD`）、草稿（`draft`）与群晖 IMAP 归档邮件 | `打开日报 →`（`#report=...`）、`打开邮件 →`（`#mail=...`）、`打开会话 →` |

![Clippy 全域检索回答与文献页码定位](img/clippy-omni-answer.png)

---

## 3. 安全确认式快捷代办预览卡（`actions`）

当提问中包含明确的操作意图（如“把遗留项记入重要计划”、“把这条结论存为项目记忆”、“在空闲 4090 上提交扫频算例”）时，后端仅结合实时快照返回**只读预览载荷（零写副作用）**，前端渲染带「需手动确认」标识的预览卡，**仅在用户点击确认按钮后才真正执行**：

| 动作类型（`kind`） | 预览展示字段 | 点击确认后调用的真实接口 | 安全与校验机制 |
| --- | --- | --- | --- |
| `add_todo` | 计划内容、所属项目、截止日期（`YYYY-MM-DD`） | `POST /api/todos/add` | 成功后按钮置灰 `✓ 已执行`，附 `查看待办 →` |
| `save_memory` | 作用域徽章（全局/机器/项目）、归属对象、标题、正文 | 自动注册 `/api/knowledge/project`（项目级）+ `POST /api/knowledge/save` | 严格对齐 `vault/memory.js` 的 `owner` 规则，接入 TOTP 二次验证 |
| `launch_session` | 目标电脑、工作目录、CLI 工具（`claude`/`codex`/`opencode`/`agy`）、首轮指令 | WebSocket 控制通道 `launch` | 自动将禁用的 `kiro` 清洗为 `claude`，防空目录，接入 TOTP 验证 |
| `submit_compute` | 目标算力机、`GPU xN` / `CPU`、工作目录、完整命令预览 | `POST /api/mesh/queue`（`providerType: 'local-agent'`） | 后端参考实时 `compute` 快照优先推荐在线空闲 GPU 节点，防并发连点 |

![Clippy 快捷代办预览确认卡](img/clippy-actions.png)

---

## 4. 主流 Harness 风格 `/` 斜杠指令与二级联想

在输入框键入 `/` 立即在输入框正上方弹出浮动指令补全菜单（不遮挡也不挤压正文排版），交互手势与 Claude Code / Codex / Antigravity 一致：

- **`↑` / `↓`**：循环高亮候选条目；
- **`Tab`**：补全当前高亮的指令或二级参数；
- **`Enter`**：零参数指令立即毫秒级本地执行（不等大模型）；带参数指令（`/open`、`/scope`）未填参时自动补全空格并无缝展开**二级候选列表**，再次按 `Enter` 直接打开目标窗口或切换范围；
- **`Esc`**：仅关闭指令浮层，保持对话气泡展开。

![Clippy 斜杠指令一级浮层菜单](img/clippy-slash-menu.png)

### 4.1 斜杠指令速查表

| 指令 | 参数与别名 | 功能说明 |
| --- | --- | --- |
| `/gpu` | 别名 `/gpus`、`/compute` | 秒查所有在线算力机逐卡 GPU 型号、显存占用进度条、忙闲状态及运行/排队作业列表 |
| `/quota` | 别名 `/magpie`、`/ai` | 秒查 Magpie 今日总调用次数、估算花费，以及 AGY / Devin / Kiro 等各账号剩余额度与重置倒计时 |
| `/todo` | `[新计划文本]`，别名 `/plan` | 列出未完成重要计划（星标置顶、标出今日到期/逾期），支持直接勾选完成或附带文字快速新增 |
| `/open` | `<名称>`，别名 `/go` | 二级模糊联想并直达 15 个桌面窗口/子标签、全部协同项目（`#proj=...`）或跨机工作目录 |
| `/scope` | `<omni\|project\|all\|lit\|reports>` | 二级联想秒切 Clippy 检索范围（支持中英文别名，如 `/scope 文献`、`/scope 日报`） |
| `/new` | 别名 `/clear`、`/reset` | 开始新聊天；当前会话已自动保存，可在 `/history` 找回 |
| `/history` | 别名 `/hist`、`/chats` | 列出历史会话（标题、所属项目或范围、轮数、更新时间），点击恢复，🗑 删除 |
| `/help` | 别名 `/?` | 查看斜杠指令列表与四大全域能力点击体验入口 |

### 4.2 二级参数联想与 `/gpu` 实测视图

输入 `/open ` 后，浮层菜单实时检索桌面窗口、已登记项目与跨机目录；`/gpu` 则直接拉取 `/api/mesh/queue` 渲染紧凑显存条与队列作业：

| `/open` 二级窗口/项目/目录联想 | `/gpu` 深夜主题实时算力秒回 |
| --- | --- |
| ![Clippy /open 二级参数联想](img/clippy-slash-open.png) | ![Clippy /gpu 实时算力视图](img/clippy-gpu.png) |

### 4.3 多轮会话与持久化

会话保存在服务端（NAS），刷新页面或换一台电脑打开都能接着聊。浏览器只在 `localStorage` 的 `ame.clippy.conversation` 里记住当前会话 id。

| 环节 | 做法 | 位置 |
| --- | --- | --- |
| 存储 | 每个会话一个 JSON：`<dataDir>/clippy-conversations/<id>.json`；最多 200 个会话，每个最多 60 轮，超出删最旧的 | `remote/server/research/clippy-conversations.js` |
| 接口 | `POST /api/research/assistant` 带 `conversationId` 时由服务端重建历史；`GET …/assistant/conversations?project=&limit=`；`GET …/assistant/conversation?id=`；`POST …/assistant/conversation/delete` | `remote/server/research/service.js` |
| 进 prompt 的历史 | 最近 4 轮的问题（≤300 字）和回答摘要（headline + answer + 关键结果，≤600 字） | `clippy-omni.js` |
| 追问检索 | 问题 ≤16 字，或带“它/那个/上面/…呢”等指代时判为追问：检索词合并上一轮问题，并把上一轮引用的证据、文献、日报并回 E/P/R 编号池 | `isFollowUpQuestion` / `buildRetrievalQuery` |
| 切换项目 | 接上该项目最近的会话，没有就开新会话 | `clippy.js` `resumeLatestForProject` |
| 历史动作卡 | 从服务端恢复的回合不再显示确认卡，避免重复执行 | `clippy.js` `renderAnswer` |

| 回答上方的本会话轮次（可点回看） | `/history` 历史会话 |
| --- | --- |
| ![Clippy 多轮会话轨迹](img/clippy-chat-trail.png) | ![Clippy 历史会话列表](img/clippy-chat-history.png) |

验收：`node --test remote/test/clippy-conversations.test.js`；界面 `node remote/test/ui-clippy-chat.js`（假 Magpie 网关 + 无头 Chrome，29 项检查，截图在 `remote/test/out/shots/clippy-chat/`）。

---

## 5. 脚下安静小胶囊（`.clippy-mini-pill`）

回形针下方设有单行非侵入式状态胶囊，严格遵循**绝不自动弹开大气泡**原则，按以下优先级静默提示尚未处理的上下文事件：

1. **协同节点待验收**（`mesh` 存在未归档 `waiting_review` 节点）：显示 `📋 N 个节点待验收`，点击直达对应项目拓扑页；
2. **算力作业新近结束**（后台每 45 秒比对队列作业从运行/排队态转为 `done`/`failed`）：显示 `✓ 算力作业已完成` 或 `⚠ 算力作业失败`，点击展开 `/gpu` 视图；
3. **计划今日到期或逾期**（`todos` 存在未完成且 `due <= 今日` 条目）：显示 `⏰ N 项计划到期/逾期`，点击展开 `/todo` 视图；
4. **项目目录有新对话待汇总**（绑定项目 `changedCount > 0`）：显示 `📝 N 个目录有新进展`，点击展开欢迎页一键同步总览。

胶囊右侧附独立 `×` 按钮，点击仅消除当前事件提醒，不触发回形针拖拽或气泡开关。

---

## 6. 代码模块与验证命令

- **前端组件**：`remote/public/js/apps/clippy.js`（气泡主体、拖拽限位、五档问答渲染）、`remote/public/js/apps/clippy-slash.js`（`/` 二级联想菜单、本地秒回视图、代办确认卡执行器、安静小胶囊监控）
- **样式定义**：`remote/public/css/projects.css`（`.clippy-*` 区段，100% 采用 `remote/public/css/tokens.css` 中的 `--clippy-*` 语义变量）
- **后端引擎**：`remote/server/research/clippy-omni.js`（全域检索池、Gemini/OpenAI/Anthropic 严格兼容 `ASSISTANT_SCHEMA`、动作清洗器）、`remote/server/ai/pure-api.js`（统一五通道纯 HTTP 结构化模型调用：Magpie / Google AI Studio / DeepSeek API / Claude 官方 API / NAS API 别名，支持 Clippy、L3 裁判与超算报错诊断独立选型与故障降级）、`remote/server/research/service.js`
- **模型与向量配置面板**：打开 `AI 与额度 › 模型路由与能力池`（或点击 Clippy 气泡右上角设置按钮），可随时切换 Clippy、L3 裁判、超算诊断的模型通道，并在线热重载向量检索 Embedding 服务：

![Clippy 与纯 API 守护模型面板](img/ai-pure-models.png)

- **自动化测试**：
  ```powershell
  node remote/test/check-static.js
  node --test remote/test/clippy-omni.test.js remote/test/ai-pure-embed.test.js
  node remote/test/e2e-research.js
  node remote/test/e2e-ai.js
  ```

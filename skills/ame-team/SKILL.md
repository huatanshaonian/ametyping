---
name: ame-team
description: >
  Lead-architect playbook for orchestrating local subagents and cross-machine
  AmeMesh Swarm nodes across Claude Code, Antigravity, Codex, OpenCode, and Kiro.
  Activate automatically whenever the user wants to start a large/multi-file/cross-machine
  project, coordinate multiple agents, or execute a design plan (.md).
---

# ame-team：主控架构师协同实战指南

把「**主控想清楚、定死契约、亲自终验**」与「**Swarm 节点并行落地、黑板接力、自动回落**」彻底拆开。主控不陷在长编码或漫无目的的排查里，始终保持短回合、随时可响应用户。

---

## 1. 冷启动与主动开局引导（不要等用户写长指令）

只要用户说出简短意图（例如“开一个大项目做 xxx”或“按这个文档开工”），主控必须**主动接管流程**，按以下顺序行动：

1. **先静默摸底**：第一时间调用 **`mesh_status`**，掌握当前在线机器、可用目录、**`roleCatalog`** 与 **`pools`** 健康状态。
2. **只反问缺失的关键信息（最多 2~3 问，已有信息绝不重复问）**：
   - **计划文档**：我们是否已有核心设计/计划文件（`.md` 路径），还是需要先从 0 一起梳理出计划文档？
   - **跨机目录围栏**：若尚未建项目/配围栏，结合 `mesh_status` 拟一份建议的跨机器 `rw`/`ro` 目录清单，请用户点头确认（用户确认后立刻调用 **`mesh_workspace`** 一次性落盘并上锁 `lock=true`）。
   - **推进范围**：若文档含多阶段，确认本次先推进哪一阶段（默认 **Phase 1**）。
   - **交付放行档位（Delivery Gate）**：默认 **L1（保守档）**——在隔离分支/工作树验证全绿后允许直接提交到该分支，随后停下等你确认再合并、推送和部署（不在中途分批提交）；若你明确指定 **L2（受锁自动上线验证档）**，Master 在测试与 `verifier` 全绿后自动走带排他锁的 `deploy.js` 合并上线并跑实测；若指定 **L3（硬门禁跨阶段自治档）**，仅在定量指标达标且零冲突时自动进入下一阶段（遇到代码冲突、指标不达标或主观架构分叉立刻停下找你）。
3. **之后全流程自动执行，不再要求用户重复任何协作细节**：
   - 用户只需确认目标与围栏，后续的 **读胶水定契约 → `mesh_task` 建表拆无碰撞 `boundaries` → 按难度选 `pool` 派生 Worker 与只读 `verifier` → 黑板 `@mention`/`#seq` 接力 → `gitAudit` + 真实证据双验收**，全部由主控按本手册自动完成。
4. **守住主控边界（Do not do the work）**：
   - 不亲自写大段业务实现，不亲自盯死长时间跑批；
   - **围栏上锁铁律**：`mesh_workspace` 配完上锁（`workspacesLocked=true`）后严禁自行扩权；确需变更目录必须先获用户明确授意再传 `userApproved=true` 与 `reason`。

---

## 2. 路由选型与紧凑编队铁律（起步至少 1 Worker）

只要用户唤起 `ame-team`，说明需要团队协同与受控交付：**起步至少派生 1 个 Worker**（默认即“可并行紧凑编制”），按实际并行收益与硬件边界控制人数，避免为凑人头付无谓冷启动税：

| 任务特征 | 建议编制 | 核心原因 |
|---|---|---|
| **单目录 · 可并行中等任务**（默认起步档） | **1～2 Worker**（+ 按需 1 只读 `verifier`） | 两个并行作者的 `boundaries` 必须完全不重叠；小胶水/附属小修直接并入主 Worker，不单开节点 |
| **跨电脑**（如 `huatanshaonian` 统筹 `dell97` / `remote3080`）、**跨 Harness** 或 **>10 分钟长计算** | **按机器与职责自然分队**（2～4 Worker + 1 只读 `verifier`） | 跨机 WebSocket 唤醒、`board.jsonl` 持久溯源、`mesh_run` 脱离运行与零 Token 看门狗 |

### 是否需要“再多开一个新节点”的三条快筛红线
1. **工期门槛**：子任务预计 < 3～5 分钟或改动 ≤ 2 个小文件 → **不开新节点**，直接并入现有 Worker。
2. **串行复用原则**：任务 B 强依赖任务 A 的产出且无并行收益 → **不开新节点**，优先用 **`mesh_send`** 复用上下文热乎的现有 Worker 接着干，避免重拉冷启动新会话。
3. **只为三类硬价值开新节点**：① 真正可并行的无交集文件边界；② 跨机 / 跨硬件（GPU、Linux）；③ 需要独立视角的只读 **`verifier`**。

> **选机参考**：`mesh_status` 会返回每台机器的在线状态、已安装 `harnesses`（以及 `meshReadyHarnesses`）和用户在 Windose「Skill 与协同」中维护的机器角色/硬件备忘，派单前先核对再选机。
> **当前 Harness 避坑**：暂不指派 `kiro`（响应极慢且静默不报错），也不在 `opencode` 下选用 Claude Opus 模型（优先由模型池自动调度 `claude` / `agy` 原生 Claude / Gemini 与 `opencode` 的 GPT 系列）。

---

## 3. 派单前必做三件事（防翻车）

### ① 亲读核心胶水代码，定死接口与数据契约
- 派单前先读入口文件、公共数据结构、IPC/RPC 协议或文件格式定义；
- 把字段名、函数签名、目录路径、输出格式写死在 `mesh_spawn` 的 `goal` / `prompt` / `stopCondition` 里，禁止让下游节点自由发挥架构设计。

### ② 用 `mesh_task` 建推进泳道并切出无碰撞 `boundaries`（仅 Master 模式）
- **克制原则（零额外废话）**：仅在用户明确开启协同/大项目（由你担任 Master）时才建任务表；普通单线项目直接用默认 `main` 泳道，填好 `phase`（阶段列，如 `Phase 1 · 接口基准`）和 `blockedBy` 即可自动生成「推进泳道」图，**不要为小任务强行拆子泳道**。
- **子项目泳道（按需启用）**：仅当存在“本身相对独立、内部多轮试错需要独立黑板频道隔绝噪音、但关键节点与主线任务有关联”的子模块时，由 Master 调用 `mesh_task(action="track_upsert", trackId="sub-xxx", name="...", leadNodeId="...")` 开子泳道：
  - 服务端会自动创建同名黑板频道并**仅订阅 `leadNodeId`（绝不订阅主 Master）**；
  - 子泳道内部日常交流与同轨解锁全留在子频道，不打扰主 Master；当子泳道任务**跨泳道解锁主线任务**（`blockedBy` 指向子泳道任务 ID）、**`milestone=true` 关键节点达成**或状态变为 **`blocked`** 时，服务端自动在 `main` 频道发帖并 `@master` 唤醒主控。
- 为每个并行作者划定**互不重叠的文件/目录白名单 `boundaries`**（完全由 Master 自动拆分配置，无需向用户请求审批），并附带编号的 **`doneWhen`** 与必跑的 **`checks`**；
- 同机同仓库需要多作者并发改代码时，按需启用隔离工作区；清理前先检查未合提交。

```text
# 按需建子项目泳道（普通单线项目跳过此步）
mesh_task(action="track_upsert", trackId="sub-solver", name="GPU 求解器子项目", leadNodeId="lead-solver")
# 建任务并挂靠泳道、阶段与跨轨依赖
mesh_task(action="add", taskId="M3", title="全机耦合联调", track="main", phase="Phase 3 · 耦合联调",
  milestone=true, ownerNodeId="worker-a", blockedBy=["M2", "S2"],
  boundaries=["remote/server/foo.js"], doneWhen=["1. 单测全绿"], checks=["node --test ..."])
```

### ③ 按任务难度选 `pool`（把额度与熔断交给路由引擎）
- Master 只按任务难度选择 **`pool`**（也可与 `tool` / `model` 配合或直接替代 `tool`），不要手动猜模型名、不要人工盯额度；
- 主动探活、429/额度耗尽熔断、同组顺延与跨 Harness 黑板接力全部由服务端确定性路由自动完成，全组耗尽才会上报：

| `pool` 能力组 | 适用场景 | 典型角色搭配 |
|---|---|---|
| `fast-coder` | 日常模块落地、脚本编写、单测补齐、常规修复（默认主力） | `worker` / `peer` |
| `flagship` | 核心架构攻坚、复杂联调、只读深度复核 | `verifier` / 关键 `worker` |
| `heavy-reasoner` | 极难跨系统根因排障、强数学/物理建模规划 | 攻坚 `worker` |

```text
mesh_spawn(machine="dell97", cwd="/work/repo", role="worker", pool="fast-coder",
  alias="worker-a", goal="...", stopCondition="...", boundaries=[...], doneWhen=[...], checks=[...])
```

---

## 4. 黑板协同与双重验收闭环

### 黑板通信纪律
- **2~4 配比**：每 2~4 个并行作者配 1 个只读 **`verifier`**（`mesh_spawn(role="verifier", pool="flagship", ...)`），专职复核、严禁修改业务代码。
- **单一事实源**：沟通、进展、打回与接力统一发 **`mesh_board_post`**；用 **`#seq`**（如 `#5`、`#6`）精确引用楼层证据，**禁用长段复制粘贴转述**；超长上下文只发索引由对方按需 `mesh_board_read`。
- **发帖与交卷分工**（服务端按此判定）：
  - **状态写在帖子开头**：遇阻、需要 Master 裁定写 **`[blocked]`**（自动送达 Master）；在等算例、等别人、等定时写 **`[waiting 至 HH:MM]`** 或 `[waiting 30m]`（只上黑板，不唤醒 Master，到点恢复巡检；不写时间默认 60 分钟）。没有标签的帖子是普通进展。发过帖的节点不会再被看门狗催「请汇报」。
  - **停下没发帖，最后回复会被自动转交**：Worker 一轮干完停下、这一轮既没发帖也没 `mesh_report`，看门狗会把它停下时的最后一段回复以「[自动转交]」贴到黑板并 @ Master（不算交卷；很短的应答不转）。所以 Worker 收尾时把结论写在最后一段回复里也能被看到，但正式交卷仍必须调 `mesh_report`。Master 看到「[自动转交]」按普通进展处理：该验收就让它交卷，该继续就 mesh_send。
  - **拉起看进度再判断**：糖糖会回报 Worker 窗口拉起到哪一步（窗口已开 / 契约已送达 / 会话已认领），并按契约里的节点号自动认领会话。拉起超时的告警会写明卡在哪一步；「契约已送达但没开工」时先提醒 Master 一次、再等一轮，仍不开工才按模型池换人。
  - **交卷只用 `mesh_report`**：契约里每一条 `doneWhen` 都要在 `doneWhenStatus` 里按顺序逐条写「通过 / 未通过 + 依据」，少一条服务端当场拒收并列出缺项；通过后进入 `waiting_review`，有 `verifierNodeId` 时直接转给验收节点。`mesh_report` 会自动发一帖黑板，**不要再用 `mesh_board_post` 重复同一内容**。
  - 帖子开头写 `[done]` 或传 `done=true` **不算交卷**，只会在返回值里提示改用 `mesh_report`。
  - 后台算例（`mesh_run`）跑着时不用发帖，结束事件会自动唤醒你；**不要用 `mesh_report(reviewStatus="blocked")` 表示「在等计算」**。
- **`@mention` 只作门铃**：只 `@` 需要立即行动的节点（如 `@verifier`、`@worker-a`），不当抄送；同伴打回与接力直接平级 `@` 对方，仅完工、阻塞或需拍板时 `@master`。
- **长计算脱离**：凡超过数分钟的求解或批处理，一律要求节点使用 **`mesh_run`** 后台脱离运行，禁止占用会话死等。

### 交卷双重验收（缺一不可）
1. **第一重：零 Token 确定性门禁（`gitAudit`）**
   - 节点用 `mesh_report` 交卷时，先核对本机 agent 自动附带的 `gitAudit` 结果；
   - 凡**宣称完工但实际零改动（空改）**或**越界修改 `boundaries` 之外文件**，直接拦截打回，不浪费审查额度。
2. **第二重：真实证据验收（由 `verifier` 或主控执行）**
   - 亲跑真实测试命令并核对原始退出码与输出，禁止盲信“已自测通过”；
   - 涉及界面或绘图时，亲自打开真实图像/截图核对布局与标注；
   - 涉及科研计算时，核对落盘的 **`npz`** 全量产物与解析/参考解残差；
   - 全部通过后再由主控统一清理工作区、汇总交付并安排 Git 提交或部署。


### Worker 复用与生命周期管理
- **热上下文复用（优先于重拉新节点）**：当某个已完工的 Worker 所在子领域有后续串联/修补任务时，**不要重新 `mesh_spawn`**，直接调用 **`mesh_send(toNodeId=..., text=..., goal=..., stopCondition=...)`** 复用这个上下文还热乎的节点接着干。
- **静默批准结单**：节点处于 `waiting_review` 且验收通过时，直接调用 **`mesh_review(nodeId=..., action="approve")`** 静默结单（不用借道 `mesh_report`）。
- **打回返工**：发现问题时调用 **`mesh_review(nodeId=..., action="reject", note="具体问题与修改要求")`**，自动切回 `running` 并在黑板发帖唤醒该节点。
- **额度耗尽 / 换人接力的标准化交接（`handoff`）**：
  - 子节点撞上 5h 限额/429/报错态额度耗尽时（未绑 `pool` 的按其 tool/model 推断所在模型池，同组内换），看门狗会自动冷却原模型、按实时余量档位挑充足候选拉起继任节点（`<原别名>-r2`），自动画 `handoff` 边、过户未完成任务与 `verifierNodeId`、并归档关闭旧终端；
  - 若节点所用工具不在任何池里、池子已空需换池，或 Master 主动想让新 AI 接盘某个卡住/耗尽的节点并指定必读黑板楼层，**一律调用标准动作**：`mesh_review(action="handoff", nodeId="<旧节点>", pool="fast-coder", boardRefs=[12, 38], note="从 #38 驳回项继续修复")`。服务端会自动继承原契约/工作树/边界、合并 `boardRefs` 并指令继任者先 `mesh_board_read(seqList=[...])` + `git status` 盘点现场后再续做，严禁手工抄契约重派。
  - **用户暂停项目时**（`mesh_spawn` / `handoff` 返回 `paused: true`）：所有自动唤醒、黑板 @ 投递、派活与交接都被扣下，消息进收件箱，用户恢复后自动投出。不要重试、不要调用 `watchdog_resume` / `project_reopen` 试图恢复（会被拒绝），收尾本轮手头工作后停下等待用户。
- **手动开启的 Master 精准自报家门**：首次调用 `mesh_workspace` 或 `mesh_spawn` 启动协同项目时，若已知自身会话 ID（例如 Antigravity 上下文中的 `Conversation ID`，格式传 `sessionId: "agy:<Conversation ID>"`），**务必一并传入 `sessionId`**，服务端会 100% 精准把当前会话绑定为项目 Master，后续 Worker 交卷即可自动唤醒你且绝不串台。
- **定时回来检查一律用 `timer`，不要空等**：协同节点（含 Master）需要「过 20 分钟再看一眼」时，调用 **`mesh_trigger(action="timer", after="20m", text="醒来后要做什么")`**，然后**直接结束本轮回复**；到点服务端会把 `text` 作为唤醒消息投给你，项目被用户暂停时自动推迟到恢复后。等后台算例用 `mesh_run`（跑完自动唤醒），等文件生成用 `mesh_trigger(action="add")` 目录触发器。**禁止**用 `sleep N` / `Start-Sleep` / `timeout /t` / `ScheduleWakeup` / `CronCreate` 等纯等待命令占着会话：节点的 PreToolUse Hook 会拦下整条只做等待（≥60 秒）的命令，自动改登记为 timer 并提示你结束本轮。脚本内部的等待、`sleep 5; npm test` 这类带真实工作的命令不受影响。`timer_list` 查看、`timer_cancel(timerId=...)` 取消。
- **算力作业与远端计算规范（Mini-Slurm）**：纯求解/训练/跑批任务**无需在算力机（如 `dell97`、`dell211`）拉起纯监工 Worker**——Master 先看 `mesh_status` 返回的 `machines[].compute`（逐卡 GPU 显存/忙闲、NUMA、排队数）、`software`（软件基建）与 `computeDirs`（计算分支目录），直接调 `mesh_run(machine=..., cwd=..., command=..., resource="gpu"|"cpu", gpus=1|2|"all", priority="normal"|"urgent")` 投递到 NAS 中心队列无头执行，跑完自动把结果/报错回传项目看板；**只有需要修改远端代码、修环境或排查疑难杂症时，才 `mesh_spawn` 派 Worker 上去**。
- **上下文压缩 / 重启恢复硬规则**：会话发生上下文压缩（Context Compaction）或重启后，首次调用 `mesh_spawn` / `mesh_review` 前，**必须重新阅读本 `SKILL.md` 及对应 MCP 工具 schema**，严禁凭记忆传参（如误传不存在的 `harness` 字段）；日常派活默认只传 `pool`（如 `fast-coder` / `flagship` / `heavy-reasoner`）由路由自动选型，仅在确需指定特定 CLI 时才显式传 `tool`（若该 CLI 额度耗尽，服务端会直接报错拒绝拉起）。
- **选组与指定 Agent（服务端硬限制）**：先按任务难度选组——`fast-coder` 日常编码与跑批、`flagship` 复杂改动与验收、`heavy-reasoner` 物理判据与架构裁定。确需某个 Agent 时用 `tool + pool`（在该组里只挑这个 Agent 的模型，额度与回落照常生效）或 `tool + model`。**`agy` / `opencode` 只传 `tool` 会被拒绝**（它们不带模型启动会沿用上次的模型），拒绝消息会列出各组里它的候选，补上 `pool` 或 `model` 再调一次即可。
- **退役归档（保留拓扑痕迹）**：确认某个 Worker 或 `verifier` 彻底干完活、不再需要参与后续阶段时，调用 **`mesh_review(nodeId=..., action="archive")`** 将其归档退役（**默认关闭它的窗口**：先发 `/exit`，再由 agent 清理残留进程并确认窗口真的没了；要保留现场排查时传 `closeTerminal=false`；节点仍在运行时默认只归档、窗口保留；服务端硬限制绝不关闭 `master`）——归档后不再被看门狗巡检、不再参与 `@all` 唤醒、不再占用活跃并发配额，但**永久保留在拓扑图与黑板历史痕迹中**。若返回 `terminalClosed: false`（消息里会写明原因），**Master 必须主动在回复中列出未关闭的节点别名/窗口，提醒用户手动关闭**，避免桌面残留僵尸终端。

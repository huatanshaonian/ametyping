---
name: ame-team
description: >
  Lead-architect playbook and lightweight Cowork dispatcher for orchestrating local subagents
  and cross-machine AmeMesh Swarm nodes across Claude Code, Antigravity, Codex, and OpenCode.
  Activate automatically whenever the user mentions "cowork" / "轻量协同" / "拉个搭档" to spin up a
  peer collaborator (zero-ceremony auto-worktree path), OR wants to start a large/multi-file/cross-machine
  project, coordinate multiple agents, or execute a design plan (.md).
---

# ame-team：主控架构师协同实战指南

## 0. 快速分流：轻量 Cowork vs 重型 Team（先判轻重，别杀鸡用牛刀）

| 模式 | 触发场景 | 开局方式 | 关键特性 |
|---|---|---|---|
| **轻量 Cowork**（顺手拉搭档） | 用户说「拉个搭档 / cowork / 开个窗口一起查或写 / 帮我并行弄一下 xxx」，不需要正式立项与严格验收（长耗时/多步验证/等算力作业任务请改用下方重型 Team） | **零反问、不锁目录围栏、不建 `mesh_task`、不问 L1–L3**；全员平级 `peer`（无 `master`），本机桌宠与 agent 自动识别发起会话身份，直接调 `mesh_spawn(mode="cowork", role="peer", pool="fast-coder", machine=..., cwd=..., alias=..., goal=..., prompt=...)` | 不设人数、主从与 `boundaries` 限制；Git 仓库自动切独立 **`worktree`** 分支防编辑冲突（非 Git 目录自动回落共用目录）；黑板纯交流（跳过 Team 的 `[blocked]`/`[done]` 状态机与 `mesh_report` 交卷催促）；搭档静默停下时自动把最后回复单向转交给最后对话的搭档（防乒乓）；有发起人时由**发起人统一决定何时调 `project_complete` 结项**（搭档不越权结项），结项自动归档关闭拉起的搭档窗口、**发起主窗口保留不动** |
| **重型 Team**（主控架构编排） | 多阶段大项目、按设计文档开工、多 Worker 严格验收、需任务依赖泳道或跨机目录围栏 | 按下方 **第 1～5 节** 完整主控流程执行 | Master 不亲自干重活、立项锁围栏、拆任务泳道与无碰撞 `boundaries`、只读 `verifier` 双重验收、L1–L3 放行档位 |

> 只要用户要的是轻量 Cowork，**不要进入第 1 节的反问仪式**，直接一次 `mesh_spawn(mode="cowork", ...)` 拉起搭档并告知用户所在工作树分支与看板入口即可；协作中用 `mesh_send` 或共享黑板 `@别名` 互通。

---

把「**主控想清楚、定死契约、亲自终验**」与「**Swarm 节点并行落地、黑板接力、自动回落**」彻底拆开。主控不陷在长编码或漫无目的的排查里，始终保持短回合、随时可响应用户。

---

## 1. 冷启动与主动开局引导（不要等用户写长指令）

只要用户说出简短意图（例如“开一个大项目做 xxx”或“按这个文档开工”），主控必须**主动接管流程**，按以下顺序行动：

1. **先静默摸底**：第一时间调用 **`mesh_status`**，掌握当前在线机器、可用目录、**`roleCatalog`** 与 **`pools`** 健康状态。
2. **只反问缺失的关键信息（最多 2~3 问，已有信息绝不重复问）**：
   - **计划文档**：我们是否已有核心设计/计划文件（`.md` 路径），还是需要先从 0 一起梳理出计划文档？
   - **大课题与子协作局（一件事开一个干净的新局）**：先看 `mesh_status` 返回的 **`suggestedParent`**（服务端已按当前目录自动匹配归属大课题）。**新任务一律在大课题下新建独立子协作局**（调用 `mesh_workspace(projectName="本次任务名", parentId="<suggestedParent.id>", sessionId="...")`，自动继承父课题跨机目录围栏、免重复配目录、记忆与复盘自动归口父课题），干完再单独 `project_complete` 结项——不要把新任务混进大课题本体或已做完的旧局；只有**同一件事尚未收尾、继续推进**时，才复用那个进行中的子协作局。
   - **跨机目录围栏**：若无匹配的大课题（全新课题），结合 `mesh_status` 拟一份建议的跨机器 `rw`/`ro` 目录清单，请用户点头确认（用户确认后立刻调用 **`mesh_workspace`** 传 `parentId=""` 一次性落盘并上锁 `lock=true`）。
   - **推进范围**：若文档含多阶段，确认本次先推进哪一阶段（默认 **Phase 1**）。
   - **交付放行档位（Delivery Gate，开工前必问，全项目通用）**：若用户未明确指定，Master **必须先主动询问本次项目采用哪一档**（在支持交互选择题的工具如 AGY 中直接调用 `ask_question` 弹出三选一卡片，默认推荐 **L1**；其他 CLI 用一句话提问），确认后再开工：
     - **L1（保守档，默认推荐）**：在隔离分支/工作树完成并通过验证后，**允许直接在该隔离分支/工作树提交 commit** 再停下汇报（不在中途分批提交），但不自动合入主干、不自动推送、不自动发布/部署，也不自动覆写正式基线数据；
     - **L2（单阶段闭环档）**：全部测试、定量校验与只读 `verifier` 全绿后，自动完成本阶段的最终生效动作（软件类如合并/推送/上线，科研类如正式归档 `.npz`/出图/更新文档）再汇报；
     - **L3（硬指标跨阶段自治档）**：在存在明确可量化验收红线（如单测全绿、误差达标、零冲突）时，本阶段达标后自动推进下一阶段；一旦遇到冲突、指标不达标或主观架构/方案分叉立刻停下找你。
3. **之后全流程自动执行，不再要求用户重复任何协作细节**：
   - 用户只需确认目标与围栏，后续的 **读胶水定契约 → `mesh_task` 建表拆无碰撞 `boundaries` → 按难度选 `pool` 派生 Worker 与只读 `verifier` → 黑板 `@mention`/`#seq` 接力 → `gitAudit` + 真实证据双验收**，全部由主控按本手册自动完成。
4. **守住主控边界（Do not do the work）**：
   - 不亲自写大段业务实现，不亲自盯死长时间跑批；
   - **工作状态与长期记忆分离**：跨上下文压缩或跨重启的阶段进度快照写到工作区 `.ame/state/<节点别名>.md`（或用黑板与 `mesh_task`），不要写进原生记忆文件；确需沉淀可复用实测结论或用户纠正，调用 `windose-memory` 的 `memory_propose`；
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
3. **只为四类硬价值开新节点**：① 真正可并行的无交集文件边界；② 跨机 / 跨硬件（GPU、Linux）；③ 需要独立视角的只读 **`verifier`**；④ 用户希望单独开窗深度推敲方案/审图、避免撑爆主控上下文的 **`discuss`（人机讨论节点）**（`mesh_spawn(role="discuss", pool="flagship", ...)`：携带项目目录与 `#楼层` 背景弹窗给用户自由聊；看门狗不催交卷、不抓回复自动转交 Master；用户敲原生 `/exit` 或点 `×` 关窗即自动归档，用户在对话里拍板要求同步时由它 `mesh_board_post @master` 转达新想法）。

### 组织模式选择（能确定性流转，就别让 Master 逐轮传话）
- **确定性流水线（Sequential）**：步骤固定、前后依赖明确（如 `网格 → 求解 → 后处理`），在 `mesh_task` 中配好 `blockedBy` 与下游 `ownerNodeId`；前置任务标 `done` 并附 `artifacts` 后，服务端会自动接力唤醒下游节点，无需绕道 Master。
- **生成-验收迭代闭环（Iterative）**：派单 `mesh_spawn` 时传入 `verifierNodeId` 与 `maxRejects`（默认 3）；Worker 交卷直接路由给只读 `verifier`，轮次内打回直接唤醒 Worker 返工，仅在**验收通过**或**超限熔断**时才唤醒 Master 拍板。
- **并行扇出（Parallel）**：互不重叠的子模块用无交集 `boundaries` 并行推进，最后统一汇总验收。
- **层级子泳道（Hierarchical）**：仅在子模块内部多轮试错噪音大、需隔绝主控上下文时，才开 `track_upsert` 子频道。

> **选机参考**：`mesh_status` 会返回每台机器的在线状态、已安装 `harnesses`（以及 `meshReadyHarnesses`）和用户在 Windose「Skill 与协同」中维护的机器角色/硬件备忘，派单前先核对再选机。
> **固定模型（`pinModel`）**：显式传 `tool + model` 且未传 `pool` 时默认 `pinModel=true`（额度耗尽/限流时不自动换模型交接，保留原窗口等待额度恢复后由看门狗自动唤醒续跑）；传 `pool` 时默认 `pinModel=false` 允许自动回落。运行中也随时可由 Master 调 `mesh_review(nodeId=..., action="pin"/"unpin")` 或在看板节点卡片勾选「固定模型」动态切换。

---

## 3. 派单前必做三件事（防翻车）

### ① 亲读核心胶水代码定契约，严分「真安全红线」与「可调性能包络」（防分类器误拦）
- 派单前先读入口文件、公共数据结构、IPC/RPC 协议或文件格式定义，把字段名、函数签名、目录路径、输出格式在 `mesh_spawn` 的 `goal` / `prompt` / `stopCondition` 里定清楚，禁止下游自由发挥架构设计。
- **严分「真安全红线」与「可调性能超参」（Claude Code Auto-Mode 安全分类器铁律）**：
  - 外置安全分类器把开局第 1 条消息（`mesh_spawn` 初始契约）视为不可逾越的权限天花板；后续黑板帖子或 `mesh_send` 属于跨 Agent 消息，**不能用来放宽首条契约里写死的硬限制**（严禁教 Worker 绕过分类器）。
  - **真安全红线才用禁止句式写死**（关乎数据安全、硬件风险、业务隔离）：如“禁写健康告警的 C: 盘”、“严禁触碰同机 GPU 或正在运行的旁路算例目录”、“不改求解器源码”。
  - **性能与算力超参绝不写死武断数字上限**：并行物理核数（`-np`）、线程数、`mpl`、角步长、批大小、内存水位一律按**物理核数**规划（开超线程也不按逻辑线程凑数，防止资源挤兑），命令中优先引用队列注入的环境变量 **`-np $env:AME_CPUS`**（Linux 写 **`-np $AME_CPUS`**，内存读 **`AME_MEM_GIB`**）；若在契约文字中给出初值，必须写成**「默认建议 + 动态上限包络」**（如：*“并行物理核数默认建议 16（优先读 `$env:AME_CPUS`），允许按目标机实测空闲物理核数、Mini-Slurm 配额及主控后续黑板调度在 `1 ～ (物理核数-4)` 与可用物理内存安全水位内动态调整”*）。

### ② 用 `mesh_task` 建推进泳道并切出无碰撞 `boundaries`（仅 Master 模式）
- **克制原则（零额外废话）**：仅在用户明确开启协同/大项目（由你担任 Master）时才建任务表；普通单线项目直接用默认 `main` 泳道，填好 `phase`（阶段列，如 `Phase 1 · 接口基准`）和 `blockedBy` 即可自动生成「推进泳道」图，**不要为小任务强行拆子泳道**。
- **项目画布 / Canvas 分支（原泳道分支，纯可视化，仍归你管）**：用户提到「项目画布」或「Canvas」均指本项目的推进分支图。用户让你「就 xxx 派人展开调研/推进」时，`mesh_spawn` 顺手传 `lane="xxx"`（不存在就从 main 新建，节点挂上去）；用户有灵感暂不排期时用 `mesh_task(action="lane_add", name=..., parent=..., planned=false, seq=<来源楼层>, docs=[...])` 记为**构想**；已有明确计划但暂未开工时传 `planned=true` 记为**待办**；用户说「开始推进 xxx 时留下的构想/待办」时先 `mesh_task(action="lane_find", query="xxx", state="idea"|"todo", scope="family")`。自己（Agent）创建的分支可用 `track_upsert(trackId=..., name=..., desc=..., parent=..., planned=..., done=...)` 编辑；**用户在界面创建的分支（`createdByUser=true`）服务端禁止 Agent 修改内容或删除，仅可改状态（`planned=true/false`、`done=true/false`）或挂节点/任务推进**。名字与已有分支相近时返回 `needsConfirm`/`laneConfirm` 和 `similar`：同一方向改用已有分支名（派人后用 `lane_attach(targetNodeId=..., lane=<已有分支名>)` 补挂），新方向加 `confirmNew=true`。分支一律用名字指代，名字不带「待办」等状态词（构想、待办、推进中、停滞、已收口由服务端推算）。分支不建频道、不设负责人、不改派活和汇报关系；只在用户明确要求时才建构想/待办分支，不自行提构想。修正旧帖时正文写「覆盖/修正 #N」（或传 `supersedes=[N]`），旧楼层会自动带上「后有修正」指针。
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

### ④ 模块化单文件红线（派单时写进 `doneWhen`，防止向大文件堆砌）
- **行数分档**（计数口径同 `wc -l`）：
  - **AmeTyping 服务端模块**（有机械门禁的仓库）：新建或改动**目标 ≤ 600 行，硬线 ≤ 800 行**。已超硬线的存量文件只登记冻结、只减不增，不再往里加新功能。
  - **科研代码**（求解器、算例脚本等，常含 CUDA 核字符串）：**≤ 800 行为推荐值；800–1500 行只要职责单一、不塞无关新功能即可不拆；> 1500 行强制拆分**。不因略超推荐值打回返工；已开工的返工轮次不追加行数要求。
- **模块划分前置**：涉及新增文件或改动大文件的任务，契约里要求 Worker 开工前先交模块划分（新增哪些文件、各自职责、对外接口；改已有大文件时说明新代码放原文件还是新子模块），Master 审过再写代码，避免写完再按行数机械拆分。
- **独立子功能单开子模块**：新增职责独立的子功能单开子模块，不往已有大文件顺手堆砌无关逻辑；经顶层薄 Facade 接线，同一职责的子模块放进同名子目录（如 `mesh/swarm/*.js` 配 `mesh/swarm.js`），子目录内不建 `index.js`。
- **装配约定**：`require` 只用静态字面量相对路径；同层子模块之间通过显式 `deps` 参数传函数，不从 `ctx` 解构同层函数，也不互相 `require`，依赖图保持无环；晚于本工厂创建的 `ctx` 成员（如 `ctx.federation`）在调用时再读；实例状态（`Map` 等）在工厂函数内创建，不提到模块顶层。
- **派单落地**：Master 给涉及大文件的任务写 `doneWhen` 时，附上对应档位的行数条件（服务端 ≤ 800 行、科研代码 ≤ 1500 行）与“无新增循环依赖”；仓库有机械门禁时把它列进 `checks`（AmeTyping 为 `node --test remote/test/mesh-module-hygiene.test.js`，覆盖行数红线、零循环依赖、Facade 导出快照与装配期 `ctx` 严检）。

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
- **非阻塞人工决策队列（`mesh_decision`）**：遇到必须由人拍板的局部方案分叉、需求歧义或高风险取舍时，由 **Master 汇总去重后** 调用 `mesh_decision(action="ask", title="...", question="...", options=[...], taskIds=[...], files=["path:line"], boardRefs=[...], quote="...")` 发起待决策卡片（自动挂起关联 `taskIds` 并绑定糖糖看板会话/黑板/文件锚点），**严禁因此停住其他不依赖该决策的独立任务**——Master 与 L3 裁判会继续推进所有无依赖旁路；待用户在看板批量批复后，系统自动解锁任务并 `@master` 唤醒接续。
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
- **热复用短指令纪律**：`mesh_send` 复用节点派发长契约时，`text` 只写短指令，长内容改为指针——计划 `.md` 的路径与章节（如 `plan.md「Phase 3」`）或黑板楼层 `#seq`，由对方自行 `Read` / `mesh_board_read`。**不要把上千字长文直接注入对方终端**：长多行文本粘进 Codex 等 CLI 输入框容易吞掉回车，服务端对 ≥500 字的直发也会自动降级为指向 `#seq` 的门铃。
- **静默批准结单**：节点处于 `waiting_review` 且验收通过时，直接调用 **`mesh_review(nodeId=..., action="approve")`** 静默结单（不用借道 `mesh_report`）。
- **打回返工**：发现问题时调用 **`mesh_review(nodeId=..., action="reject", note="具体问题与修改要求")`**，自动切回 `running` 并在黑板发帖唤醒该节点。
- **额度耗尽 / 换人接力的标准化交接（`handoff`）**：
  - 子节点撞上 5h 限额/429/报错态额度耗尽时（未绑 `pool` 的按其 tool/model 推断所在模型池，同组内换），看门狗会自动冷却原模型、按实时余量档位挑充足候选拉起继任节点（`<原别名>-r2`），自动画 `handoff` 边、过户未完成任务与 `verifierNodeId`、并归档关闭旧终端；
  - 若节点所用工具不在任何池里、池子已空需换池，或 Master 主动想让新 AI 接盘某个卡住/耗尽的节点并指定必读黑板楼层，**一律调用标准动作**：`mesh_review(action="handoff", nodeId="<旧节点>", pool="fast-coder", boardRefs=[12, 38], note="从 #38 驳回项继续修复")`。服务端会自动继承原契约/工作树/边界、合并 `boardRefs` 并指令继任者先 `mesh_board_read(seqList=[...])` + `git status` 盘点现场后再续做，严禁手工抄契约重派。
- **手动开启的 Master 精准自报家门**：首次调用 `mesh_workspace` 或 `mesh_spawn` 启动协同项目时，若已知自身会话 ID（例如 Antigravity 上下文中的 `Conversation ID`，格式传 `sessionId: "agy:<Conversation ID>"`），**务必一并传入 `sessionId`**，服务端会 100% 精准把当前会话绑定为项目 Master，后续 Worker 交卷即可自动唤醒你且绝不串台。
- **全事件驱动保底（Master 免挂空转轮询 `timer`）**：平台看门狗已对子节点的所有“无声停下”场景（`transport error` 自动续跑/上报、Codex/Gemini 额度断供停写、会话文件连续 15 分钟无新写入 `W3_TRANSCRIPT_STALL`、催醒后零新步假唤醒死循环直升 `W1_IDLE`、`verifier` 直接派活停滞、以及 W2～W6 权限/循环/退出/掉线）提供确定性自动恢复或直接唤醒 Master 保底。**Master 派完活后直接结束本轮等待事件唤醒即可，不要再为“防节点无声卡死”例行挂 30～45 分钟的保底轮询 `timer`**。仅在确有特定墙钟时刻检查任务时才调用 **`mesh_trigger(action="timer", after="20m", text="醒来后要做什么")`** 后结束本轮；等后台算例用 `mesh_run`（跑完自动唤醒），等文件落盘用 `mesh_trigger(action="add")` 目录触发器。**禁止**用 `sleep N` / `Start-Sleep` / `timeout /t` / `ScheduleWakeup` / `CronCreate` 占着会话（≥60 秒纯等待会被 PreToolUse Hook 自动改登记为 timer）。`timer_list` 查看、`timer_cancel(timerId=...)` 取消。
- **算力作业与远端计算规范（Mini-Slurm 物理核配额与环境变量解耦）**：纯求解/训练/跑批任务**无需在算力机（如 `dell97`、`dell211`）拉起纯监工 Worker**——Master 先看 `mesh_status` 返回的 `machines[].compute`（逐卡 GPU 显存/忙闲、`physicalCores` 物理核数、`defaultAmeCpus` 默认扣减预留后的可用物理核、NUMA、排队数）、`software` 与 `computeDirs`，直接调 `mesh_run(machine=..., cwd=..., command=..., resource="gpu"|"cpu", gpus=1|2|"all", numa=1|2|"all", cpus=..., memGiB=..., priority="normal"|"urgent")`（或 `hpc_submit`）投递到 NAS 中心队列无头执行；队列按**物理核数**（自动扣减系统预留核、绝不超线程超发）注入 **`AME_CPUS`** 与 **`AME_MEM_GIB`**，作业命令统一写 `-np $env:AME_CPUS` / `-np $AME_CPUS`，调配核数直接在队列/`cpus` 参数侧改，无需改 Worker 命令字面量。**只有需要修改远端代码、修环境或排查疑难杂症时，才 `mesh_spawn` 派 Worker 上去**。
- **跨机大文件直传（2.5GbE 局域网，禁止人工硬盘摆渡）**：所有本地工作站与算力设备均已在 **2.5GbE 局域网**内互通，跨机传递任意体积文件（含数百 MB 乃至数 GB 的 `.npz`、网格或场数据）统一直接调用 `mesh_transfer` 全尺寸自动流式直传（带断点续传与 CRC-32 校验）或局域网 `scp`，**无 50 MB 上限，严禁向用户提示移动硬盘人工摆渡（Sneakernet）**。
- **上下文压缩 / 重启恢复硬规则**：会话发生上下文压缩（Context Compaction）或重启后，首次调用 `mesh_spawn` / `mesh_review` 前，**必须重新阅读本 `SKILL.md` 及对应 MCP 工具 schema**，严禁凭记忆传参（如误传不存在的 `harness` 字段）；日常派活默认只传 `pool`（如 `fast-coder` / `flagship` / `heavy-reasoner`）由路由自动选型，仅在确需指定特定 CLI 时才显式传 `tool`（若该 CLI 额度耗尽，服务端会直接报错拒绝拉起）。
- **选组与指定 Agent（服务端硬限制）**：先按任务难度选组——`fast-coder` 日常编码与跑批、`flagship` 复杂改动与验收、`heavy-reasoner` 物理判据与架构裁定。确需某个 Agent 时用 `tool + pool`（在该组里只挑这个 Agent 的模型，额度与回落照常生效）或 `tool + model`。**`agy` / `opencode` 只传 `tool` 会被拒绝**（它们不带模型启动会沿用上次的模型），拒绝消息会列出各组里它的候选，补上 `pool` 或 `model` 再调一次即可。
- **退役归档（保留拓扑痕迹）**：确认某个 Worker 或 `verifier` 彻底干完活、不再需要参与后续阶段时，调用 **`mesh_review(nodeId=..., action="archive")`** 将其归档退役（**默认关闭它的窗口**：先发 `/exit`，再由 agent 清理残留进程并确认窗口真的没了；要保留现场排查时传 `closeTerminal=false`；节点仍在运行时默认只归档、窗口保留；服务端硬限制绝不关闭 `master`）——归档后不再被看门狗巡检、不再参与 `@all` 唤醒、不再占用活跃并发配额，但**永久保留在拓扑图与黑板历史痕迹中**。若返回 `terminalClosed: false`（消息里会写明原因），**Master 必须主动在回复中列出未关闭的节点别名/窗口，提醒用户手动关闭**，避免桌面残留僵尸终端。
- **归档关终端硬纪律（禁止盲杀活跃窗口）**：显式发 `mesh_review(action="archive", closeTerminal=true)` **之前必须先调 `mesh_status`**，确认目标节点的实时状态是 `idle / done / error / offline` 等非运行态。目标处于 `thinking / working / reading / message` 时服务端会拒绝关闭并返回 `activeSession: true`、`liveState`、`lastAct`；这时先等它停下或问清楚，**不要反手加 `forceClose: true` 硬关**。`forceClose` 只在用户明确要求、或已确认该窗口卡死无产出时使用，并在回复中说明理由。
- **归档恢复与历史对话找回（禁止后台裸跑 CLI 试图弹窗）**：
  - **恢复已归档节点继续原对话**：若已归档节点（可在 `mesh_status` 的 `project.nodes` 中看到 `archived: true` 与原 `sessionId`）需要找回原上下文续做，调用 **`mesh_review(nodeId="<节点ID或别名>", action="unarchive", note="可选续做指令")`**（或由 Master 直接调 `mesh_send(toNodeId="<节点>", text="...")`，Master 发消息会自动解除归档）；服务端会经目标电脑的糖糖桌宠 / 桌面桥接自动重新弹出该节点的原对话交互终端窗口，并自动继承原模型与环境变量。
  - **接管/恢复尚未在拓扑中（或已被移除）的既有历史对话**：若本机或远端电脑上已有某个现成会话（如 `agy:<UUID>`、`codex:<UUID>` 或 Claude `<UUID>`），禁止新建空白会话重头交代，直接调用 **`mesh_spawn(machine=..., cwd=..., resumeSessionId="agy:<UUID>", alias=..., goal=..., prompt=...)`** 将其挂载进项目拓扑并弹出原对话窗口下发契约。
  - **严禁**在 Agent 自己的后台 Bash/Shell 工具里直接执行 `agy --conversation` / `claude --resume` / `codex resume` 试图恢复前台窗口（Agent 工具子进程处于无窗口后台环境，无法弹出交互式桌面终端）。
- **暂停看门狗与项目结项归档（仅 Master）**：
  - 项目阶段性搁置或需暂停巡检催促时，调用 **`mesh_trigger(action="watchdog_pause", reason="...")`** 暂停看门狗并清除旧告警；暂停期间所有外部事件（后台计算回调、目录触发、定时唤醒）均完整记录暂存、不会自动解除暂停，待调用 `watchdog_resume` 恢复时一次性合并投递。
  - **用户暂停项目**（`mesh_trigger(action="watchdog_status")` 返回 `paused: true`，或 mesh_spawn / handoff 返回 `paused: true`）：用户在项目管理里按了「暂停项目」，所有自动唤醒、黑板 @ 投递、派活与交接都被扣下，消息进收件箱，恢复后自动投出。此时不要重试派活、不要调用 `watchdog_resume` 或 `project_reopen` 试图恢复（都会被拒绝），收尾本轮手头工作后停下等待用户。
  - 全部阶段验收交付后，主动调用 **`mesh_trigger(action="project_complete", summary="核心结论与最终产物")`** 正式结项——彻底停止看门狗、自动折叠进已结项列表，并生成组织画像与项目记忆复盘（后续需要继续时可调用 `project_reopen` 重开）。

---

## 5. 两级联邦：总 Master 统管多个子协作局（双黑板）

### 三种组织方式怎么选（三选一）

| 方式 | 适用场景 | 黑板 | Master | 怎么开 |
|---|---|---|---|---|
| **无总 Master 的独立子局**（默认） | 大课题下一件独立的事，没人需要统筹多个子局 | 只有子局黑板 | 子局自己的 Master | `mesh_workspace(projectName=..., parentId="<suggestedParent.id>")` |
| **同局子泳道** | 同一件事里有一条噪音大、需要隔离的支线，但人员和产出都在本局 | 本局黑板 + 子频道 | 本局 Master（子泳道 `leadNodeId` 带队） | `mesh_task(action="track_upsert", ...)` |
| **有总 Master 的双黑板两级联邦** | 大课题拆成多个各自要多轮迭代、各带团队的子局，且子局之间有接口要对齐、有先后依赖 | 父课题总黑板（总 Master + 各 Sub-Master）+ 各子局内部黑板（Sub-Master + 本局 Workers） | 总 Master 统筹，各子局 Sub-Master 带队 | 总 Master 调 `mesh_spawn(asMission=true, ...)` |

只在第三种情况开联邦。子局之间没有接口和依赖时用第一种；只是一条支线时用第二种。数据层只有两级：子局内部不再开子局，需要细分就用子泳道。

### 总 Master：开子局与绑定父任务
- 只有**顶层父课题的 Master** 能开子局（子局内调用会被拒绝）：
  ```text
  mesh_spawn(asMission=true, missionName="气动网格", mentionAlias="mesh",
    missionWorkspaces=[{machine:"dell97", path:"/work/repo/mesh", mode:"rw"}],
    parentTaskId="T1", machine="dell97", cwd="/work/repo/mesh", pool="flagship",
    goal="...", stopCondition="...", prompt="契约见 plan.md「Phase 2」")
  ```
- `missionWorkspaces` 可为子局独立配置跨机目录围栏（不再受限于父课题目录，可收窄也可扩展）；省略时默认继承父课题围栏。`mentionAlias` 是父黑板上的短别名；与父课题节点或兄弟子局撞名时该别名当次不生效，此时用保底唯一的 `@<mission.id>`（形如 `@proj_xxxxxxxxxx`）。
- **Sub-Master Harness 约束与大项目并发统计**：`asMission=true` 创建的子局 Sub-Master 默认仅允许使用 `agy`（可在 Windose「AI 与额度 › 模型路由与能力池 › 并发上限与角色约束」随时增减或放开）；单项目硬上限（`projectMax`）按顶层大项目及下属全部未结项子局合并计算。
- 传 `parentTaskId` 时，该父任务自动绑定 `missionId` 并置为 `in_progress`。拉起 Sub-Master 失败时，服务端会删掉空壳子局，父任务保持原状态，可直接重试。
- 父任务的依赖照常用 `blockedBy` 表达，例如 `T2(missionId=求解子局) blockedBy=[T1(missionId=网格子局)]`，拓扑图会画出跨局依赖边。

### 双黑板分工
- **父课题总黑板**：管理层群，只有总 Master、父课题自身节点和各子局 Sub-Master 能读写。子局 Workers 读写父黑板会被拒绝；兄弟 Sub-Master 也不能读写对方子局的内部黑板。
- **子局黑板**：部门内部群，Sub-Master + 本局 Workers / Verifier，对外封闭。
- Sub-Master 的 `mesh_board_post` / `mesh_board_read` **默认作用于本子局**。回复或读取父黑板必须显式传 `projectId="parent"`（或父课题 ID）。
- 父黑板上 `@master` 只唤醒总 Master，不会唤醒任何 Sub-Master；要找某个子局，用 `@<mission.id>` 或 `@<mentionAlias>`。

### 兄弟 Sub-Master 对齐接口
- 兄弟子局之间的接口（字段、文件格式、目录约定）在**父课题总黑板**上公开 `@<mission.id>` / `@<mentionAlias>` 对齐，让总 Master 随时能看到和纠偏；不要私下改对方的文件。
- 乒乓熔断：不同 Sub-Master 在父黑板交替发言、互相唤醒累计达到 `maxSiblingRounds`（默认 6 次，约 3 个来回）后，服务端暂停兄弟间的互相唤醒（帖子仍留痕），并发系统帖 `@master`。总 Master 读完争议楼层后发帖拍板，熔断即解除。被熔断时 Sub-Master 停止追发，等总 Master 结论。

### 上报时机（`toParent: true`）
- `mesh_report` 默认只在本子局内交卷。只在以下时刻显式传 `toParent: true` 上报父课题，并 `@master`：
  1. 一个阶段完成，下游子局可以开始依赖你的产出；
  2. 发现需要总 Master 拍板的接口变更、围栏变更或方案分叉；
  3. 本局阻塞，靠本局无法解除。
- 上报只写摘要加指针（`artifacts` 路径、本局 `#seq`），不要贴长日志。本局内部的日常往来不上浮。
- 子局全部完成后照常 `mesh_trigger(action="project_complete", summary=...)`；服务端会在父黑板发短格式结项简报，并引用最近一次阶段上报的 `#seq`。

### 验收与驳回闭环
- 默认（父课题 `autoAcceptMission` 关闭）：子局结项后，绑定它的父任务进入 **`review`（待验收）**，下游 `blockedBy` 任务保持锁定，并 `@master` 唤醒总 Master。
- 总 Master 核实证据（真实测试输出、截图、`npz` 产物）后：
  - 通过：`mesh_task(action="update", taskId=..., status="done")`，下游任务自动解锁；
  - 不通过：`mesh_task(action="update", taskId=..., status="in_progress", rejectNote="具体问题与返工要求")`。服务端会自动重开该子局、在父黑板发驳回帖并唤醒 Sub-Master 返工。
- 父课题开启 `autoAcceptMission` 后，子局结项直接把父任务置为 `done` 并解锁下游。只在流水线的验收标准已经完全由子局内部 verifier 把关时开启。

### 共用仓库串行合入
- 多个子局改同一个仓库时，每个子局只在自己的分支或 worktree 内开发和验收，**不自行合入主干**。
- 合入由总 Master 在父层按依赖顺序串行进行：合一个、跑一次全量回归、再合下一个。出现冲突时回到对应子局解决，不在主干上手工拼接。
- 交付档位（L1/L2/L3）对整个联邦统一生效，子局不得自行升档。

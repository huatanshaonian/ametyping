# HPC 自愈改进：实施计划

- 分支 / 工作树：`feature/hpc-auto-heal` @ `D:/ametyping-wt/hpc-auto-heal`（基于 main `79d2247`）
- 背景与故障证据：[hpc_auto_heal_proposal.md](hpc_auto_heal_proposal.md)
- 基线：`node --test test/mesh-compute-queue.test.js test/fleet.test.js` 42/42 通过（2026-12-19）

## 现状（代码核对结果）

| 位置 | 现状 | 导致的问题 |
|---|---|---|
| `remote/agent/compute-dispatcher.js:175` `runRemoteCompute` | 作业用 `child_process.spawn(shell)` 起为 agent 的子进程；尾部输出只存在内存里（最近 40 行） | agent 一停，作业和输出都没了 |
| dell97 `~/.config/systemd/user/ame-agent.service`（模板 `headless/deploy/ame-agent.service`） | `KillMode=control-group`（默认值），无内存限制 | `systemctl --user restart ame-agent`（自动更新）和 oomd 都会杀掉整个服务，作业一起被杀（12-11 的 7 个作业） |
| `remote/agent/update-guard.js:22` | 更新后直接 `systemctl --user restart` | 同上 |
| `remote/agent/compute-probe.js:118` | 只查 index/name/bus_id/利用率/显存，不查 UUID；没有 Xid 检测和内存余量 | 掉卡后只是“少了一张卡”，服务端无法察觉 |
| `remote/server/mesh-compute-queue.js:104` `topologyFor` | 拓扑完全以最新探针为准；手动设置的 `slots.gpu` 比探针多时，缺的卡会被当作空闲卡补上 | 掉卡后继续往剩下那张卡派单，作业接连失败；补位逻辑还可能把已掉的卡派出去 |
| `remote/server/mesh/hpc.js:10` `buildRemoteComputeEnv` | 设置 `CUDA_VISIBLE_DEVICES=<nvidia-smi 序号>`，没有设置 `CUDA_DEVICE_ORDER` | CUDA 默认的设备顺序和 nvidia-smi 的序号不保证一致 |

## 步骤

### 第 1 步：作业脱离 agent 运行，输出写到文件（解决 12-11 的问题）

1. 新增 `remote/agent/qjob-runner.js`：一个很小的包装程序，负责执行作业命令；stdout/stderr 追加写入 `~/.ametyping/qjobs/<jobId>/out.log`，作业结束时写 `exit.json`（含退出码、耗时）。
2. `compute-dispatcher.js` 改为通过包装程序启动作业：
   - **Linux**：`systemd-run --user --unit ame-qjob-<id> --collect` 起一个独立单元，不再属于 `ame-agent.service`。agent 重启、被 oomd 杀掉都不会影响作业。取消作业用 `systemctl --user stop`，会连同整个进程树一起停掉。
   - **Windows**：用 `detached` 方式启动，`Stop-Process` 停 agent 时作业继续运行。是否真的不受计划任务影响，需要在 dell211 上实测。
   - 机器上没有 `systemd-run` 时，退回原来的子进程方式（行为不变）。
3. 作业状态写入 `~/.ametyping/qjobs/<jobId>/meta.json`。agent 启动时扫描这个目录，**重新接管**还在跑的作业：继续发心跳；作业结束后照常上报 `compute-done`，尾部输出从 `out.log` 读取。
4. 测试：包装程序的退出码和输出落盘；agent 重启后能接管作业并上报完成；取消能停掉整个进程树。

### 第 2 步：内存保护（解决 OOM 连带杀掉 agent）✅ 已实现

1. Linux 上每个作业单元统一设置 `MemoryMax=总内存的 85%`，超限时只杀这一个作业，agent 和另一张卡上的作业不受影响。`memGiB` **不**用来设这个上限，以免估少了把作业误杀。
2. 探针上报 `memTotalMiB` / `memAvailMiB`（Linux 读 `/proc/meminfo` 的 MemAvailable）。
3. `hpc_submit`、`mesh_run` 远程排队和 `/api/mesh/queue` 新增可选参数 `memGiB`（预计内存占用）。服务端派单时，检查正在运行作业的 `memGiB` 之和加上本次请求是否超过总内存的 90%，超过就排队并写明等待原因；如果还没有本队列作业在跑，再检查当前可用内存是否够用（防止被其他程序占着）。不传 `memGiB` 时行为与原来相同。
4. 代码：`remote/server/compute-health.js`（`memoryWait` / `parseMemGiB`）；测试：`remote/test/gpu-health-queue.test.js`。

### 第 3 步：掉卡检测、停派和告警（解决 12-14 掉卡 4 天无人知道）✅ 已实现

1. 探针：
   - nvidia-smi 查询增加 `uuid` 列；读不出数值的卡（掉卡时显示 `[Unknown Error]`）会被剔除；
   - nvidia-smi 非零退出时保留它已经打印出的卡，并上报 `gpuError`；超时单独标记 `gpuTimeout`，不算掉卡；
   - Linux 每分钟在后台执行一次 `journalctl -k -b --grep "NVRM: Xid"`，取本次开机的 Xid 记录随探针上报（dell97 的 `dell` 用户在 `adm` 组，已实测能读到）。
   - 卡数、nvidia-smi 报错或出现新的 Xid 时立即上报，不等 60 秒周期。
2. 服务端（`remote/server/compute-health.js`）：
   - 自动记录每台机器见过的 GPU UUID 作为基线，持久化在队列状态文件的 `gpuBaseline` 中；
   - 少卡或 nvidia-smi 报错**连续两次**探针都出现（避免一次探针慢了就误报），或者出现严重 Xid（48/62/64/74/79/94/95/119/120/154；13、31、43 这类应用级错误不算），就把机器标记为 `degraded`；
   - `degraded` 期间不再派新的 GPU 作业，等待原因写明缺哪张卡；CPU 作业和正在运行的作业不受影响；
   - 状态翻转时经 `notify` 推送一次（异常一次，恢复一次）；重启后卡数恢复、本次开机没有 Xid，自动解除；
   - 换卡、减卡，或看过 Xid 决定不重启时，用 `set_slots` 传 `resetGpuBaseline: true` 重置基线。
   - `hpc_status` 的机器概览增加 `gpuHealth` 和内存字段。
3. `buildRemoteComputeEnv` 增加 `CUDA_DEVICE_ORDER=PCI_BUS_ID`。
4. 原计划的“修正补位逻辑”不需要单独改：机器少卡时已经整体停派 GPU 作业，补位出来的卡不会被派出去。

### 第 4 步：验证与部署

1. 本地测试：`node --test` 跑上面涉及的测试文件，以及全量测试。
2. 在工作树中提交（L1）。**合入 main 和部署需要用户同意**（L2/L3）。
3. 部署时 dell97、dell211 上不能有作业在运行，因为这次部署本身仍由旧代码的 agent 执行重启。
4. 部署后实测：
   - dell97：提交一个 `sleep` 作业，然后 `systemctl --user restart ame-agent`，作业应继续运行并正常上报完成；
   - dell211：同样的测试，验证 Windows 上作业不受 agent 重启影响；
   - 掉卡告警：无法真的拔卡，用单元测试加一次伪造探针验证。

## 不在本分支

- 出门期间的远程断电重启（智能插座、BIOS 来电开机）：需要用户购买硬件并设置 BIOS。
- 看板一键重启、GPU 功耗记录、iTCO 看门狗、dell211 页面文件检查：等以上几步稳定后再做。

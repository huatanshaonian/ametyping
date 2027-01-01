# Mini-Slurm 算力队列：使用与维护说明

- **范围**：本地算力机（`local-agent`：dell97、dell211 等）的排队、执行、准入与告警。曙光超算接入见 [sugon-hpc-guide.md](sugon-hpc-guide.md)；12-11～12-19 的故障复盘见 [hpc_auto_heal_proposal.md](hpc_auto_heal_proposal.md)。
- **版本**：main `18a992d`（2026-12-21 部署到 NAS、dell97、dell211）。
- **定位**：家用场景。机器就在隔壁，出问题由人处理；系统负责“及时知道、不连带误伤、停住等人”，不做 sudo 自愈。
- 文中数字的出处：代码常量注明文件；实测注明机器、日期和作业号。

---

## 1. 组成与数据流

```mermaid
flowchart LR
    subgraph S1["提交方"]
      A1["hpc_submit（MCP）"]
      A2["mesh_run machine=…（ame-mesh）"]
      A3["看板 算力与作业 / POST /api/mesh/queue"]
    end
    subgraph S2["NAS 服务端"]
      Q["mesh-compute-queue.js<br/>排队、分卡、准入"]
      H["compute-health.js<br/>显卡基线、memGiB 准入"]
      P["mesh/stores.js<br/>机器画像 hpcExcluded"]
      N["mesh/hpc.js<br/>下发、环境变量、完成通知"]
    end
    subgraph S3["算力机 agent"]
      PR["compute-probe.js<br/>nvidia-smi、内存、Xid"]
      M["qjob-manager.js<br/>启动、接管、心跳、上报"]
      R["qjob-runner.js<br/>独立单元里跑命令"]
    end
    A1 & A2 & A3 --> Q
    Q <--> H
    Q <--> P
    Q --> N -- "compute-exec" --> M --> R
    PR -- "compute-probe（15 s 检查，变化或 60 s 上报）" --> Q
    M -- "compute-heartbeat（60 s，含实际内存）" --> Q
    M -- "compute-done（退出码、尾部输出、OOM、峰值）" --> N
```

| 文件 | 职责 |
|---|---|
| `remote/agent/compute-probe.js` | 逐卡 `nvidia-smi`（含 UUID）、NUMA 拓扑、主机内存、Linux 内核日志里的 Xid |
| `remote/agent/compute-dispatcher.js` | 探针上报节奏；把 `compute-exec` / `compute-kill` 交给 qjob-manager |
| `remote/agent/qjob-manager.js` | 起作业、写作业目录、agent 重启后接管、心跳（带实际内存）、上报结果 |
| `remote/agent/qjob-runner.js` | 在独立的 systemd 单元（Linux）或独立进程（Windows）里执行命令，输出写文件，结束时写退出码和 OOM 判定 |
| `remote/server/mesh-compute-queue.js` | 持久化队列（`dataDir/mesh-compute-queue.json`）、逐卡/NUMA 分配、HoL 防饥饿、租约回收 |
| `remote/server/compute-health.js` | 显卡基线与异常判定、`memGiB` 准入 |
| `remote/server/mesh/hpc.js` | 下发作业、注入环境变量、`notifyMode` 完成通知、显卡异常推送 |
| `remote/server/mesh/stores.js` | 机器画像（含 `hpcExcluded`）、`hpc_status` 的机器概览 |
| `remote/server/hpc/mcp.js` | `hpc_status` / `hpc_jobs` / `hpc_submit` / `hpc_cancel` / `hpc_prioritize` / `hpc_logs` / `hpc_history` |

## 2. 投作业

### 2.1 `hpc_submit` 常用参数（local-agent）

| 参数 | 说明 |
|---|---|
| `providerType` | 本地算力机填 `local-agent`（不填默认是 `sugon`） |
| `machine` | 必填，如 `dell97` |
| `resource` | `gpu` 或 `cpu`；不填时 `gpus>0` 视为 gpu，否则 cpu |
| `gpus` | GPU 卡数，默认 1；`2` 或 `"all"` 为整机多卡（原子分配） |
| `numa` | CPU 作业的 NUMA 槽位数，默认 1 |
| `memGiB` | 预计主机内存（GiB），用于准入，见 §4。不填则不做内存检查 |
| `cwd` / `command` / `label` | 工作目录、命令、显示名 |
| `priority` | `urgent` / `normal` / `low` |
| `batchId` / `notifyMode` / `nodeId` / `projectId` | 批量通知，见 §2.3 |

`memGiB` 已在服务端的工具定义里。如果某个会话的 `hpc_submit` 参数列表里没有它，是客户端缓存了旧定义，新开会话即可。

批量投产示例（dell97 双卡）：

```text
hpc_submit(providerType="local-agent", machine="dell97", resource="gpu", gpus=2, memGiB=50,
           batchId="CORE_P0_BENCH_DUAL", notifyMode="batch_or_error", nodeId="<跑批 Worker 的 nodeId>",
           label="datacat:CORE_P0_BENCH:P0-080",
           command="cd ~/datacat && ~/miniconda3/envs/cem_occ/bin/python -m datacat drive CORE_P0_BENCH P0-080")
```

### 2.2 作业里能拿到的环境变量（`mesh/hpc.js` `buildRemoteComputeEnv`）

| 变量 | 例 | 说明 |
|---|---|---|
| `AME_QJOB_ID` | `qjob_d24b0efc7c` | 队列作业号，脚本可写进产物元数据 |
| `CUDA_DEVICE_ORDER` | `PCI_BUS_ID` | 让 CUDA 的卡号与 nvidia-smi 一致 |
| `CUDA_VISIBLE_DEVICES` / `AME_ASSIGNED_GPUS` | `1` 或 `0,1` | 分到的卡 |
| `AME_ASSIGNED_NUMA` / `AME_ASSIGNED_CPUS` | `1` / `26-51,78-103` | 分到的 NUMA 节点与 CPU 列表（只是告知，进程**没有**被绑核，见 §8） |
| `OMP_NUM_THREADS` | `26` | 仅单 NUMA 的 CPU 作业，按物理核数设置 |

这些变量覆盖在 agent 自己的环境之上。

### 2.3 完成通知（`notifyMode`）

| 模式 | 行为 |
|---|---|
| `each`（不传 `batchId` 时默认） | 每个作业结束都唤醒 |
| `batch_or_error`（传 `batchId` 时默认） | 成功静默；任一作业失败立即唤醒 `nodeId`；同批最后一个结束时发一次汇总 |
| `error_only` | 只在失败时唤醒 |

驱动脚本应在异常时返回非 0，否则失败会被当作成功静默记账。

## 3. 作业在算力机上怎么跑

### 3.1 和 agent 分离

- **dell97（Linux）**：每个作业是一个 systemd 用户单元 `ame-qjob-<作业号>`，带 `MemoryMax=总内存×0.85`、`OOMPolicy=continue`（`qjob-manager.js`）。它不属于 `ame-agent.service`，agent 重启、更新或被 oomd 处理都不影响作业。
- **dell211（Windows）**：作业以独立进程（detached）运行，结束 agent 的 node 进程不影响它。**没有内存上限**，内存不够就由系统 OOM（按用户决定，128 GB 能跑就跑）。
- 没有 systemd 用户管理器的 Linux 机器自动退回独立进程方式。

实测：2026-12-19 在 dell97、dell211 上各跑 75 秒测试作业，中途重启 agent，作业完成、退出码 0（`qjob_39c8e408da`、`qjob_017c257d31`）。2026-12-21 部署 `18a992d` 时 dell97 正在跑 `qjob_d24b0efc7c`（P0-095，双卡），agent PID 128393→450124，作业单元和 python 进程不变。

### 3.2 作业目录 `~/.ametyping/qjobs/<作业号>/`

| 文件 | 写入方 | 内容 |
|---|---|---|
| `spec.json` | agent | 命令、cwd、环境；runner 读完即删（含 agent 全部环境变量） |
| `meta.json` | agent | 启动方式（`systemd` / `detached`）、单元名、启动时间 |
| `runner.json` | runner | runner 与命令的 PID |
| `out.log` | runner | **完整** stdout + stderr |
| `exit.json` | runner | 退出码、耗时、`signal`、`oomKilled` |
| `cancel.json` | agent | 队列发过取消（agent 重启后仍能识别为“已取消”） |
| `reported.json` | agent | 结果已上报；之后目录保留 14 天自动清理 |

服务端只存尾部 2000 字符（`hpc_logs jobId=…` 看到的就是它）；完整日志看 `out.log`。

### 3.3 常用命令

```bash
# dell97
systemctl --user list-units 'ame-qjob-*'                         # 在跑的作业
systemctl --user status ame-qjob-<作业号>
systemctl --user show ame-qjob-<作业号> -p MemoryCurrent -p MemoryPeak
journalctl --user -u ame-qjob-<作业号> --no-pager | tail          # 单元结束原因（如 oom-kill）
grep -avE 'RuntimeWarning|INV4PI' ~/.ametyping/qjobs/<作业号>/out.log | tail -20
```

```powershell
# dell211
Get-Content "$HOME\.ametyping\qjobs\<作业号>\runner.json"        # 取 runnerPid
Get-Process -Id <runnerPid>
Get-Content "$HOME\.ametyping\qjobs\<作业号>\out.log" -Tail 20
```

取消一律走队列（`hpc_cancel` 或看板），不要直接 kill：直接 kill 会被上报为“被 SIGTERM 终止（不是队列取消）”。

## 4. 调度与准入规则

### 4.1 分卡与忙闲

- 某卡显存占用 ≥ 15% 或利用率 ≥ 25%，且不是队列作业在用，判为外部程序占用，调度时跳过（`compute-probe.js`）。
- 多卡作业要等所需卡同时空闲才原子分配；队头多卡作业在等时，后面的单卡作业不能插队（HoL 预约）。CPU 作业的 NUMA 槽位同理。
- GPU 槽位和 CPU 槽位分开计。双卡作业占满两张卡时，CPU 作业仍可派到同一台机器。
- 探针超过 5 分钟没更新视为离线信息作废；作业 10 分钟没有心跳会被判为“心跳超时自动回收槽位”（`mesh-compute-queue.js`）。

### 4.2 内存

| 规则 | dell97 的数值 | 出处 |
|---|---|---|
| 单个作业单元上限 `MemoryMax` = 总内存 × 0.85 | 106.7 GiB（`os.totalmem` 125.5 GiB） | `qjob-manager.js` |
| 准入上限 = 探针 `memTotalMiB` × 0.9 | 113.0 GiB | `compute-health.js` |
| 在跑作业按 **max(申报 `memGiB`, 实测 `memUsedGiB`)** 计 | — | `mesh-compute-queue.js` `memHeldGiB` |
| 机器上还没有本队列作业时，另检查当前可用内存 ≥ 申报值 | — | `compute-health.js` `memoryWait` |

- 只有填了 `memGiB` 的作业才做准入检查；不填的直接放行。
- 实测内存来自 agent 心跳（systemd 单元的 `MemoryCurrent`，包含锁页内存），所以只有 Linux 有；作业刚启动、内存还没涨起来时只能靠申报值。
- 作业记录里的 `memPeakGiB` 是实测峰值，可用来校准下次的 `memGiB`。

![dell97 大 MoM 作业内存：单卡 vs 双卡](figures/hpc/hpc_mem_single_vs_dual.png)

*图 1：dell97 上两次实测（算例不同，仅作量级参考）。单卡 P0-063（`qjob_f266631435`，12-19）主机内存峰值 85.8 GiB，显存 22.8 GiB 用满；双卡 P0-095（`qjob_d24b0efc7c`，12-21）主机峰值 36.3 GiB，两卡合计 36.1 GiB。单卡时 H 矩阵装不下显存，被 `hmatrix_gpu.py` 的 `place()` 移到主机锁页内存。数据：`figures/hpc/hpc_mem_single_vs_dual.npz`；重画：`python tools/hpc-mem-plot.py`。*

由此的建议：dell97 双卡大算例申报 `memGiB` ≈ 50 足够；申报 95 会让同机只能再进申报 ≤ 18 GiB 的作业。

### 4.3 显卡异常（`gpuHealth`）

- 服务端自动记下每台机器见过的显卡 UUID（持久化在队列文件 `gpuBaseline`）。
- 判为异常（`gpuHealth.degraded = true`，原因在 `gpuHealth.reasons`）的条件：
  - 少卡或 nvidia-smi 报错，**连续两次**探针都出现；nvidia-smi 只是超时不算；
  - 本次开机的内核日志里出现严重 Xid：48、62、64、74、79、94、95、119、120、154（13、31、43 等应用级错误不算）。Xid 只在 Linux 上读，每分钟一次。
- 异常期间：不再派新的 **GPU** 作业，等待原因写明缺哪张卡；CPU 作业和在跑的作业不动。异常和恢复各推送一次通知。
- 解除：重启后卡都回来、本次开机无 Xid，自动解除。换卡/减卡，或看过 Xid 决定不重启时，调 `set_slots` 带 `resetGpuBaseline: true`（`/api/mesh/queue` 需要看板 TOTP 二次验证）。

### 4.4 不用于 HPC 的机器（`hpcExcluded`）

- 在看板“设备与算力 › 算力与作业 › 画像”里勾选“不用于 HPC”，或给 `/api/mesh/machine-profiles` 传 `hpcExcluded: true`。
- 效果：新提交的本地作业直接被拒；勾选前已排队的作业不派出；不推送显卡告警；卡片显示“不用于 HPC”标签并隐藏“投作业”。
- 当前：**remote3080** 已勾选（显卡跑 embedding 模型）。

## 5. 失败原因怎么读

| `reason` / 现象 | 含义 | 处理 |
|---|---|---|
| `被 OOM killer 杀掉（内存不足，内存峰值约 X GiB）` | 单元的 `MemoryMax` 或全局 OOM 杀掉了作业 | 看同时段同机还跑了什么；调大 `memGiB` 或改双卡 |
| `已取消` | 队列发过取消 | — |
| `作业被 SIGTERM 终止（不是队列取消…）` | 有人手动 kill，或关机 | 查 `journalctl --user -u ame-qjob-<id>` |
| `作业进程意外退出，没有留下退出码` | runner 本身被杀（如整机重启） | 查机器开机记录 |
| `心跳超时自动回收槽位` | 10 分钟没有心跳：agent 离线或整机卡死 | 作业可能还在跑，先上机看 `systemctl --user list-units 'ame-qjob-*'` |
| `exit 2` 等 | 驱动脚本自己的退出码 | 看 `out.log` |
| 等待原因“显卡异常，暂停派发新的 GPU 作业” | 见 §4.3 | 排空后重启，或确认后重置基线 |
| 等待原因“内存不足：运行中作业已占用/申报 …” | 见 §4.2 | 等前一个结束，或调低过高的申报 |

注：`18a992d` 之前启动的作业，OOM 会显示为 `exit 143`，记录里带 `cancelled: true`，这是旧版 runner 的误判（如 12-19 的 `qjob_18afab6311`、`qjob_2eef35be32`，单元日志均为 `Failed with result 'oom-kill'`）。

## 6. 部署与维护

- **agent 可以随时更新**：作业不随 agent 重启而中断，有作业在跑也不必加 `--no-agents`。部署：`node remote/deploy/deploy.js`（细节见脚本头注释）。
- 已在跑的作业沿用启动时载入的 runner 和单元参数；新 runner 的改动只对更新后启动的作业生效，agent 侧的改动（如心跳上报内存）立即生效。
- NAS 服务端重启时队列和基线都持久化在磁盘上，在跑作业不受影响（心跳在 10 分钟租约内恢复即可）。
- 整机重启或关机一定会中断作业。dell97 掉卡后重启曾在关机阶段卡住约 18 分钟（12-19，原因未证实，见复盘文档）。

## 7. dell97 硬件拓扑（2026-11-24 只读实测）

```mermaid
flowchart TB
    subgraph N0["NUMA 0 · CPU 0-25,52-77 · 64 GB"]
      G0["GPU 0 RTX 4090 24 GiB<br/>PCI 73:00.0<br/>UUID GPU-0ccdbd25…"]
    end
    subgraph N1["NUMA 1 · CPU 26-51,78-103 · 64 GB"]
      G1["GPU 1 RTX 4090 24 GiB<br/>PCI A6:00.0<br/>UUID GPU-da5bd5e6…"]
    end
    N0 <-- "UPI（NUMA 距离 21）" --> N1
    G0 -. "无 NVLink（nvidia-smi topo: SYS）" .- G1
```

- 2 × Xeon Gold 6230R（每路 26 核 52 线程，合计 104 线程）；PCIe 3.0（主板上限 Gen3 x16）。
- nvidia-smi 的总线地址是 8 位域（`00000000:73:00.0`），sysfs 是 4 位域小写（`0000:73:00.0`），探针已自动换算。
- 12-14 掉线的是 GPU 0（`73:00`，Xid 79）。内核日志里驱动把它叫 “GPU1”，和 nvidia-smi 的序号不同，以 UUID / 总线地址为准。
- 主板 PCIe AER 由固件接管（启动日志 `_OSC: platform does not support [... AER ...]`），系统看不到 PCIe 链路错误；没有 vPro、没有加载硬件看门狗（`iTCO_wdt` 模块存在未加载）。

## 8. Google Colab 执行器（`providerType="colab"`）

网关机 `ubuntu_hpc` 通过 `google-colab-cli` 执行 Colab 作业（`remote/agent/colab-runner.js` + `colab-scripts.js`）。

### 8.1 机型与主机内存红线

| 机型 | 显存 | 主机内存（参考） | 建议 |
|---|---|---|---|
| T4（标准，`colabHighMem: false`） | 15 GiB | **约 12.7 GiB** | 仅适合轻量验证或单次短测；大网格/场监视器/后处理容易触发 OOM（`-9` / `137` / `247`） |
| T4（高内存，`colabHighMem: true`） | 15 GiB | **约 51 GiB** | **大作业（FDTD / 远场 / 后处理）默认开启 `colabHighMem: true`** |
| L4 / A100 / H100 | 22–80 GiB | 默认高内存档 | 后端只提供单一高内存档；高峰时段易遇 503/无库存，可在 `hpc_status` 的 `colab.meta.acquireStats` 查看近 7 天分时段分配成功率 |

作业运行期间，VM 内的后台守护脚本每 2 秒采样 `/proc/meminfo`、cgroup 与进程树 RSS，结束时写入峰值内存；若发生 `-9` / `137` / `247` 或 cgroup `oom_kill > 0`，结果与报错会明确标注「疑似主机内存溢出」及峰值内存。

### 8.2 断连免疫、日志落盘与增量/无条件回传

- **VM 后台脱离执行与降频退避轮询**：启动时由短 `colab exec` 在 VM 中以 `start_new_session=True` 后台拉起守护进程与目标命令；VM 本地守护采用 `proc.wait(timeout=15)`（进程结束 0 延迟响应，运行期每 15 s 采一次 `/proc` 内存与进程组 CPU 时间、每 60 s 调一次 `nvidia-smi` 采 GPU 利用率与显存）。网关机前 2 分钟每 45 s 轮询一次（快速发现启动错误），进入稳定期后自动退避为 **每 120 s（2 分钟）** 短连接轮询一次，将跨网连接频次降低 2/3。代理抖动或 `Connection was lost` 不会杀掉 VM 内正在算的程序（默认允许连续失联 **15 分钟**）。
- **两段式零 Token 空跑检测与思考感知停表**：当连续 **5 分钟**满足 `GPU 利用率 = 0%` + `进程组 CPU 时间无增量` + `日志/产物无新增` 时，触发第一段空跑预警唤醒提交节点；若节点确认需继续等待，可在 **10 分钟**内发保留信号（黑板/回复写 `[HPC保留 qjob_...]` 或调 `hpc_logs(jobId, keepAlive=true)`）取消关机，远端恢复计算也会自动解除；若提交节点正在思考/执行工具（`working`/`thinking`）或消息仍在繁忙收件箱排队，倒计时会自动顺延不抢先关机；满 10 分钟未响应且仍全零空跑则自动下发 `colab stop` 停表止损。
- **全阶段心跳与回收止损**：从额度探测、抢卡循环到运行/下载全程周期发心跳；若仍因断网触发队列超时回收，服务端立即下发 `colab-kill`（重连时心跳也会补发），抢卡中途取消与 agent `SIGTERM` 退出同样触发 `colab stop`（含 3 次瞬态重试）。
- **完整日志落盘与实时尾部**：只要指定了 `outputDir`，轮询期间实时增量写入 `<outputDir>/job.log`（不再只留尾部 40 行）；同时心跳持续回传最新日志尾部，运行期间调 `hpc_logs(jobId)` 即可查看当前进度。
- **预计时长软巡检提醒（`maxDurationMin`，默认 120 分钟，无上限）**：到达设定时长后**不会中断或掐死正在算的作业**，而是向提交节点（或未绑定会话时的桌面通知）发送超时巡检提醒并附带实时日志尾部；由节点核查步进是否在推进，仅确认卡死/空跑时再显式调 `hpc_cancel` 执行 `colab stop` 停表止损。
- **增量同步与失败抢救下载**：长作业默认每 10 分钟增量同步 `downloadPath` 中的新增/变更文件到 `outputDir`；作业结束时**不论退出码是否为 0（含 OOM 与异常断连）**都会尝试拉回最新产物，并在非 0 退出时写入 `<outputDir>/_INCOMPLETE.json` 标记为不完整。
- **Colab 作业结束后保卡**。按实际分配的 GPU 计时，A100/H100/G4 默认 15 分钟，其他卡需显式设置 `reuseSession: true` 才保留 45 秒。显式 false 关闭。脚本非零退出仍报失败，保留可用会话。取消、超时、VM 失联不保留。新作业须同项目、同网关、同 batchId、同 colabHighMem 且主备 GPU 包含原卡。无批次时限同节点。不兼容作业派发会释放原卡。
- **管理闲置卡**。用 `hpc_colab_hold(jobId, action)` 查询 status 或主动 release。原提交节点用 request 加 minutes（1–60）和 reason 申请，独立的同项目 Master 用申请的 requestId 执行 approve 或 reject。申请不暂停计费或到期倒计时。申请中及获批后，申请节点转为空闲会收到询问，须用询问提供的 requestId 执行 confirm。两分钟或原期限内（取较早者）未回复即退卡。审批和确认都通过、网关确认后才续期。调用需 MCP 携带绑定的 Mesh 会话身份。运行中的空跑保护仍使用原有机制。
- **专用代理与控制面兜底切换**：Colab 主通道可通过 `COLAB_PROXY` 单独指定（`ubuntu_hpc` 现已指向 OpenWrt 日本出口 `http://192.168.114.1:7891`）；另配 `COLAB_CONTROL_FALLBACK_PROXIES`（`7890,7892,7896`）。当 `usage` / 后台启动 / 轮询 / `colab stop` 在主通道断连时**立即依次切换兜底通道查询/停表**；**上传和下载大产物严格只走主通道，绝不走收费兜底代理（GCP `7896`）**。
- **防风控限流**：`colab new` 固定传入 `COLAB_CLI_ASSIGN_RETRIES=0`（避免 CLI 内层再放大 4 倍 `POST /tun/m/assign`），且遇到 `429`、配额冷却或 `outcome: 5` / `denylist` / `suspected abusive` 时立刻停止重试并提示到网页端核查。

## 9. 改动记录与未做事项

| 提交 | 内容 |
|---|---|
| `2dc051c` | 作业脱离 agent：独立 systemd 单元 / 独立进程，输出落盘，agent 重启后接管 |
| `3c954dc` | 显卡基线与掉卡停派告警、Xid 检测、`memGiB` 准入、`CUDA_DEVICE_ORDER` |
| `03d21c1` / `78a4b18` | 机器画像 `hpcExcluded` 及看板开关 |
| `35ad392` | 准入按实测内存取大；`OOMPolicy=continue`、读 cgroup `oom_kill` 如实上报 OOM；取消标记落盘 |

未做（按需再做）：
- Windows 上的 Xid 检测（读系统事件日志 `nvlddmkm`）；dell211 目前只能靠“少卡”发现掉卡。
- 进程真正绑 NUMA（`numactl --cpunodebind --preferred`）；现在只传环境变量。
- 本地作业的墙钟上限（可选 `maxDurationMin`）。
- 出门期间的远程恢复：智能插座 + BIOS 来电开机，看板一键重启；无人确认的自动重启默认不做。
- 显卡功耗/温度的周期记录，用于下次掉卡分析。

---
name: datacat
description: >
  电磁散射算例数据账本（datacat）的操作规程：盘点存量、写计划、按缺口生成作业并经 windose-hpc
  hpc_submit 下发到 dell97/dell211、验收入库、出报告、按条件取数据与 CAD。凡是涉及 neural_em / CEM
  算例批量计算、"算例/数据集/训练数据/盲测集/S8/Batch D0–D3/CAD 模型/外形参数"的登记、查询、
  补算、验收，或修改 data_catalog/ 下任何文件，先读本 Skill。
---

# datacat：算例数据账本操作规程

仓库：本机 `G:/neural_em/datacat`（主写入机，唯一能改计划/划分/验收/代码的地方）；
dell97 `~/datacat`、dell211 `C:\Users\dell\datacat`、NAS `~/datacat`（只能推 `data_catalog/batches/**`，服务端分支保护强制）。
网页：https://git.huatan.org/huatanshaonian/datacat 。汇总：仓库内 `docs/inventory.md`（使用说明见 `docs/datacat_guide.md`）。

本机命令统一写作 `DC = G:/anaconda/python.exe -X utf8 -m datacat`，在仓库根目录执行；先 `git pull --rebase`。
`datacat` 是多机同步的数据索引仓库：凡计划/登记/验收/报告/文档改动经 `$DC check` 通过并本地 commit 后，**默认直接 `git push` 到 Gitea，无需等待用户批准**（严禁 `git push -f`）。

## 你的角色

你是**指挥**：写计划草稿、生成作业单、提交排队、盯进度、验收、出报告。
**你不写求解代码、不拼作业命令、不起文件名、不手改账本。** 这些由计划文件、驱动脚本和 datacat 命令决定。
算力机上没有大模型：AmeTyping agent 收到作业后原样执行命令，算完自动登记推送。

## 标准流程（新批次或补算）

| 步 | 做什么 | 命令 / 工具 |
|---|---|---|
| 1 | 起草 `data_catalog/plans/<批>.toml`（格式见 `plans/README.md`），`$DC check` 通过 | **停下请示（见下节），计划获批后提交并 `git push`** |
| 2 | 查缺口 | `$DC status <批> --missing` |
| 3 | 生成作业单 | `$DC jobs <批> --machine dell97 --chunk 4`（重算不通过的加 `--include missing,rejected`，会自动带 `--force`；旧条目被判 `rejected`/`void` 或计划更新后允许换机重算） |
| 4 | 查重 | `hpc_jobs`：标签以 `datacat:<批>:` 开头、仍 queued/running 的不要重复提交 |
| 5 | 排队 | 把作业单里每个对象**原样**作为 `hpc_submit` 参数提交，不改 command/label（`drive` 会带锁 `pull`、先写本地盘再自动完整镜像到 NAS `hpc_storage/cem_runs/`、按本次 `case_ids` 定向登记；NAS 离线时稍后在算力机补跑 `$DC mirror <批> --verify`） |
| 6 | 盯进度 | `hpc_jobs` / `hpc_logs`；`git pull` 后 `$DC status <批>` |
| 7 | 验收 | `git pull --rebase` → `$DC accept <批>` → `git push` |
| 8 | 报告 | `$DC report` → 提交 `docs/` 并 `git push`（钩子会先跑 check） |

## 必须停下来请示的情况

**请示对象是 Master，不是用户。** 由 Master 拍板，或由 Master 去和用户沟通。

- 你在 AmeMesh 项目里当 Worker：`mesh_board_post` 发帖，开头写 `[blocked]`（会自动送达 Master），写清问题、证据（`#seq` 引用楼层、日志路径、数值）、你提议的做法；然后停下等回帖，不自行决定，也不直接去问用户。
- 你就是 Master：能依据计划、总纲和已有裁定判断的自己定，并在黑板留痕；超出这些范围的（改科研判据、改划分、作废已验收结果）由你去问用户。
- 没有 AmeMesh 项目、直接和用户对话的单会话：你就是 Master，按上一条办。

需要请示的事：

- 计划定稿或改动（含加算例、改网格密度、改验收阈值）。改阈值去迁就结果是禁止的。
- 验收不通过：先查原因（`hpc_logs`、输出目录 `<case>.log`、`<case>.failed.json`），**报告原因和你提议的改法**，等批复再改计划重算。
- 改 `splits.toml`（划分与防泄漏规则）或执行 `$DC splits lock`。
- 作废已验收的算例：`$DC accept <批> --case <ID> --verdict void --note "<理由>"`，理由必须具体。
- 作业失败且原因不在计划层面（求解器报错、显存不足、机器离线）：不盲目重投，收集证据汇报。

## 禁止

- 手改 `data_catalog/batches/`、`acceptance/`、`splits.*`；`git commit --no-verify`；`git push -f`。
  （钩子、`jobs/accept/drive` 前置检查和服务端保护会拦下，但不要去试。）
- 在计划外算算例。临时补算也先写一个小计划。
- 用别的求解器版本或未提交改动代算：计划 `source.ref` 指定的检出不符或求解器工作树脏（有未提交修改）时 `drive` 会拒绝，正确做法是在算力机上准备干净的对应检出并登记到 `site.toml solvers`。
- 遍历 `G:/feko_data`、`C:/Users/TOP/Desktop/SynologyDrive`（按需同步盘）。
- 移动、重命名、覆盖历史 FEKO 与 CAD 原始文件。
- 对 `nas` 调用 `mesh_transfer`，或在 `dell211` 的 SSH 会话里测试/操作 NAS SMB（NAS 未开启文件服务，Windows 公钥 SSH 会话不加载 SMB 凭据；算力机文件上 NAS 统一走 `hpcstore` SMB，`dell211` 须经 `hpc_submit` / `mesh_run` 在 Agent 会话内直接读写）。

## 取数据（写探针、加载器、画图脚本时）

```python
import sys; sys.path.insert(0, "G:/neural_em/datacat")     # 或 pip install -e
from datacat import Catalog
cat = Catalog.load()
rows = cat.query(source_kind="CEM_PO", pol_all={"HH", "VV"}, split="train")               # 默认只取 accepted
feko = cat.query(batch="NPZ-LEG-FEKO-CW3G", quantity="rcs_mono", state="usable")          # 新批 accepted + 历史批 registered，自动排除 void/rejected/stale
p = cat.path(rows[0])                       # 优先本机本地副本，其次 NAS 共享副本（可用 prefer="shared"）；均不可达时明确报错
g = cat.geometry("waverider:001")           # CAD + 生成参数（geom.params：kw, phi, yita, lam, Lf, Ht, Nc, Theta, R, Beta）
step = cat.cad("waverider:001", "cad_step") # 也可 cad_igs / cad_sldprt / preview / cad_step_watertight
rev = cat.revision                          # 产出结果时把账本提交号写进 npz/报告
```

> 训练与评测脚本请用 `state="accepted"` 或 `state="usable"`（也支持集合如 `state={"accepted", "registered"}`）；避免直接传 `state=None`/`"all"` 以免混入 `void`/`rejected`/`stale` 样本。补同步 NAS 镜像（`$DC mirror <批>`）不改变 `record_digest`，不会让已验收条目变 `stale`。

FEKO 历史数据读统一 npz：批次 `NPZ-<源批次>`（如 `NPZ-LEG-FEKO-CW3G`），文件在 NAS `hpc_storage/feko_npz/`（逻辑根 `hpcstore`）；
极化 XY = X 入射、Y 接收，复数为 FEKO 原值（e^{+jωt}），`I_*` 标定前不要直接与 CEM 复散射量比相位。

几何以 CAD 文件为准（网络输入是实际几何）；`geom.params` 是设计参数，只作参考。
`Ht` 是生成器输入（inp 第 6 列），名字里的 Ht 另记为 `Ht_name`。157、162 号的 inp 录错，已按生成器复现的结果更正，见 `data_catalog/inventory/geom_param_check.json`。

条目状态：missing / registered / accepted / rejected / void / stale（验收后又重登记，需重验）。
外形键 `family:shape_id`：`waverider:001`–`200`（FEKO 历史库外形）与 `waverider_lf:0001`–`1000`（纯 CAD 库）是两套编号，互不相干。

## 存量盘点（只读）

- 本机或 dell97 上的 npz：`$DC scan-npz <LEG-批> --root cemfiles --dir <子目录> --prefix <前缀.>`（计划须 `legacy = true`）。
- NAS 上的 FEKO 与 CAD：`ssh nas python3 - --base /volume1/feko-data ... < datacat/legacy/feko_cwdown.py`（或 `cad_waverider.py`）输出 JSONL，再在本机 `$DC ingest <批> --file <jsonl>`。

## 新驱动脚本

放 `datacat/drivers/<名>.py`，接口 `run(case, out_npz, ctx) -> dict`：把**全部**产物写进 `out_npz`
（输入参数、各极化复数结果、迭代数、残差、耗时、未知量数、参照解），返回 `n_unknowns / residual / tol /
formulation / metrics / quantity / elec_size_lambda / quality / extra`。验收只看返回的 `metrics` 与 `residual`，
所以对照指标（如与 Mie/FEKO 的偏差）要在驱动里算好。改求解器或驱动属于科研代码改动，先征得用户同意。

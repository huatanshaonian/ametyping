---
name: feko-mlfmm
description: >
  FEKO 2021.1 纯文本 MLFMM 工作流规程：STEP CAD → Gmsh OCC 曲率/折棱可控剖分 → 双精度 NASTRAN .nas →
  手写 PREFEKO .pre（闭合 PEC CFIE + MLFMM + 显式容差 + V/H 双极化单站）→ dell211 纯 CPU 或曙光 Slurm 运行 →
  .ffe/.os/.out 解析与 CEM 换算。凡是要写或改 .pre 卡片、给 FEKO 准备外部网格、在 dell211/曙光跑 FEKO、
  解析 FEKO 输出并与 CEM/Mie 对拍，先读本 Skill。不依赖 CADFEKO 生成的 .cfx/.cfm。
---

# feko-mlfmm：FEKO 2021.1 外部网格 + 纯文本 .pre 工作流

工具脚本：`G:/neural_em/main/scripts/feko_cw_workflow.py`（≤600 行，自检 `--verify-only`）。
报告与实测数据：`G:/neural_em/main/docs/sub_data_feko_cw_workflow.md`、`G:/neural_em/main/results/feko_cw_pilot/cw001_feko_workflow_bench.npz`。
以下每条结论标注依据：**[实测]** = 2026-12-22 在 dell211 FEKO 2021.1-5769 上用 prefeko/runfeko 跑过并核对 `.out` 回显；
**[库内]** = 引自 `docs/sub_data_feko_qa_report.md`；**[待验]** = 尚未实跑。

```
PY  = G:/anaconda/python.exe -X utf8 scripts/feko_cw_workflow.py            # 纯 numpy 子命令: pre/sub/stl2nas/mie/collect/plot
OCC = G:/anaconda/Scripts/conda.exe run -n cem_occ python scripts/feko_cw_workflow.py   # 需要 gmsh 的子命令: cad/cadcmp/mesh
```
cem_occ 解释器不能直接调用（import numpy 崩溃 0xC06D007F），必须经 `conda run`。

## 1 标准流程

| 步 | 做什么 | 命令 |
|---|---|---|
| 1 | CAD 核查：实体数、体积、面积、包围盒、折棱条数/总长 | `$OCC cad a.STEP b.STEP --json cad.json` |
| 2 | 历史 STL 与 CAD 贴合距离、各面最小曲率半径（判断是不是倒圆版） | `$OCC cadcmp --stl old.stl --steps a.STEP b.STEP --json cmp.json` |
| 3 | 剖分 + 水密/朝向/最小角检查 → `.nas` + 同名 `.json` 质量指标 | `$OCC mesh --src a.STEP --out m.nas --freq 1.5e9 --scale 1e-3 --mpl 11 --n-curv 12 --edge-refine 2` |
| 3' | 已有 STL 转 `.nas`（同样做水密/朝向检查） | `$PY stl2nas --src old.stl --out m.nas --scale 1e-3` |
| 4 | 生成 `.pre`（默认 CW 角集，V/H 双极化，`--alpha 0.5`） | `$PY pre --nas m.nas --out r.pre --freq 1.5e9 --scale 1e-3 --alpha 0.5 [--ie efie --tol 3e-3] [--cuts JSON] [--write-os]` |
| 5 | 先跑小探针（1~3 个角）读内存与单角耗时，再排整轮 | 见 §5 |
| 6 | 取回 `.out/.ffe/.os`（含 `name(k).*`），汇总 npz → 出图 → 自检 | `$PY collect`；`$PY plot`；`$PY --verify-only` |
| 7 | 曙光批量：生成 Slurm 脚本，与 `.pre`+`.nas` 一起上传 | `$PY sub --job r --out sub_r.sh --np 64` |

新几何或新卡片组合，第一次一定先跑 §4 的 Mie 门。

## 2 网格规范（Gmsh OCC → NASTRAN）

- **单位**：STEP 按原单位（CW001 为 mm）剖分并写入 `.nas`，缩放放到 `.pre` 的 `SF` 卡（`--scale 1e-3`）。`--freq` 加 `--scale` 换算出模型单位下的波长，目标边长 h = λ/mpl。
- **几何清理**：`importShapes` → `healShapes` → `removeAllDuplicates` → `synchronize`。
- **尺寸控制**：
  - `MeshSizeMax=h`；`MeshSizeFromCurvature=n_curv`，即每 2π 曲率弧的单元数，CW001 取 12。取 24 时 λ/10 档就有 20.4 万面，曲率项压过了 mpl。
  - 折棱：二面角 <150° 的边，按两邻面在边中点处的面内指向夹角判定，不用法向点积。在这些边上加 Distance(Sampling 4000) + Threshold 场：SizeMin=h/edge_refine，DistMax=3h。
- **2D 算法用 5（Delaunay）[实测]**：
  - 默认 6（Frontal-Delaunay）在 CW001 细长面上生成针状单元：λ/11 档最小角 1.35°，最长边约 2.5h。
  - 同参数下算法 1、5 的最小角为 19.6–19.9°，没有超长边。
- **镜像对称网格 `--mirror-y` [实测]**：
  - 做法：y≥0 半盒与实体求交，只剖半边，丢弃 y=0 切面，再关于 y=0 镜像拼接并翻转绕向。
  - 结果：CW001 λ/8 档 10.8 万面，镜像节点距离 0.0 mm，水密。
  - 对比：普通 Gmsh 网格的镜像节点距离中位 0.2–3.3 mm、p90 6–14 mm，PW 1g5 中位 5.0 mm。网格本身的不对称会混进 Δ_sym，因此量化求解器的对称残差时用镜像网格。
  - 求解实测 [`raw/c5_m8`，α=0.5，1e-4，θ=90° 方位 45 角 × V/H]：Δ_sym 均值 VV 0.24 / HH 0.18 dB，同密度非镜像 g8 为 0.41 / 0.41 dB。按电平分档，峰值以下 20 dB 内同极化 ≤0.07 dB，20–30 dB 为 0.14–0.19 dB，30 dB 以下约 0.4 dB。剩余部分推断来自 1e-4 迭代残差和 MLFMM 分组相对 y=0 不对称，未单独验证。交叉极化在镜像零点附近（比峰值低 30 dB 以上）是噪声，不作判据。
  - 同密度两种网格（m8 对 g8）的 RMS 差为 VV 0.45 / HH 0.36 dB，可作为“网格剖分本身”带来的差异量级。
- **拓扑与朝向检查**（`orient_outward` / `finalize_mesh`，不通过就抛异常，不写文件）：
  1. 每条边恰好 2 个面（闭合），非流形边为 0；
  2. 沿相邻面 BFS 统一绕向：共享边同向即翻转邻面；
  3. 每个连通块有向体积 Σ a·(b×c)/6 > 0，否则整块翻转，法向朝外。CFIE 要求法向朝外，指向场区。
- **.nas 格式**（大字段、双精度；读写回环误差 <1e-6 在 `--verify-only` 中检查）：
  ```
  GRID*   {id:16d}{'':16s}{x:16.9E}{y:16.9E}*
  *       {z:16.9E}
  CTRIA3  {eid:8d}{pid=1:8d}{n1:8d}{n2:8d}{n3:8d}
  ```
  前面写 `BEGIN BULK`，结尾写 `ENDDATA`，编号从 1 起。

## 3 PREFEKO 2021.1 卡片速查 [实测]

用法提示：HTML 手册只给对话框说明，不给列位，以下列位全部靠 prefeko/runfeko 回显确认。冒号自由格式与固定列格式（卡名 1–2 列，整数字段每 5 列从第 6 列起，实数字段每 10 列从第 31 列起）可以混用。

| 卡 | 写法 | 要点 / 坑 |
|---|---|---|
| SF | `SF: 1 :  :  :  :  : 0.001` | 模型单位 → m |
| IN | `IN   3    2    "m.nas"` | MODE=3 是 NASTRAN，SELECT=2 只导三角形。用固定格式且文件名带引号：冒号格式报 30364，无引号报 30366。7 也能导，但三角形数会翻倍（1076 vs 534），不要用 |
| FM | `FM: 1 :  :  : c` | 开 MLFMM。**是几何卡，必须放在 EG 之前**，放在 EG 后报 `ERROR 45: Unknown control card`。I4=c 是平面波循环压缩：空/0=auto，1=开，2=关。I2=1/2 是 MLFMM 稳定化（对 CFIE 面不生效，`.out` 打 NOTE 49030），不要误填 |
| EG | `EG   1    0    0` | 几何结束 |
| CF | `CF:  : 2 :  :  :  : 0.5` | **金属面方程类型在 I2**：0=EFIE，1=MFIE，2=CFIE。`.out` 印出 `CFIE  0 / CFIE  1 … factor 0.200`。I1 是介质方程类型，写成 `CF: 2` 会报 WARNING 33383（superuser mode）且不生效。**R1（第 6 个字段）是 CFIE 因子 α** [实测：写 0.5 时 `.out` 印 `factor of 0.500`；写在第 5、7 个字段不生效]。按帮助页 “Modifying the CFIE Factor”，α=1 为纯 EFIE，α=0 为纯 MFIE，默认 0.2（偏 MFIE）。脚本用 `--alpha` 设置 |
| CG | `CG: -1 : 3000 :  :  :  : 1e-4` | 第 1 列 -1 = 默认求解器（MLFMM 下为 RBi-CGSTAB），第 2 列 maxit，第 6 列容差。`.out` 印 `Stopping criterion (vector norm): 1.00000E-04`。`CG: -1 :  : -1` 是旧库默认，容差约 3e-3 [库内] |
| FR | `FR:  :  :  :  :  : 1.5e9` | 单频 Hz |
| DA | `DA:  :  : 1 : 1` | I3=1 导出 `.ffe`，**I4=1 导出 `.os`** [实测]。只写 `DA:  :  : 1` 时，OS 卡的电流只打印进 `.out`：os5_g8 的 `.out` 有 187 MB，电流以幅度（4 位有效数字）加相位（0.01°）给出。`os_blocks()` 能读这种 `.out`，与同次求解的 `.os` 相比电流相对差 1.3e-4。旧库 `001.pre` 用的是 `DA:  :  :  : 3` |
| A0 | `A0: 0 :  : Nθ : Nφ :  : 1 : 0 : θ0 : φ0 : η : Δθ : Δφ` | 平面波入射角循环。**第 5 列留空**，填 1 会要求续行，报 `ERROR 30960 Wrong number of continuation lines`。第 7 列为幅度 1，第 8 列为相位 0 |
| A0 续行 | `A0: … : 1 : 1 : 0 : θ0 : φ0 : η : Δθ : Δφ : 0` 下一行 `  : 1 :  :  :  :  :  :  : 0 : 0 : 0 : 0 : 0 : 0` | I5=1 时读续行；**续行 I1=1 即“Calculate orthogonal polarisations”**（0=只算 η）。续行 I2=1 无效果；主行 I5=2/3 报 ERROR 30961 |
| FF | `FF   2` | 跟在每个 A0 后面：单站 RCS |
| FF | `FF: 1 : Nθ : Nφ : 0 :  : θ0 : φ0 : Δθ : Δφ` | 双站（Mie 门用 `FF: 1 : 181 : 2 : 0 :  : 0 : 0 : 1 : 90`） |
| OS | `OS: 1 :  : 1` | 导出 `.os` 三角形电流 |
| EN | `EN` | 文件结束 |

**正交极化与循环压缩的实测（2026-12-22，`raw/orth_pol/`）**：
- 测试：PEC 球 a=1 m、ka=8、11,060 面（16.6k 未知量），CFIE+MLFMM 1e-4，θ=60–69° 步 1°、φ=0 共 10 角 × V/H，-np 2。
  | 方案 | 求解次数 | 迭代总步数 | 求解 CPU s | 墙钟 s | 与 B 的差 |
  |---|---|---|---|---|---|
  | A 单条 A0 + 正交极化（压缩关） | 20 | 143 | 24.0 | 104.6 | 逐位相同 |
  | B 两条 A0（η=0、η=90，压缩关） | 20 | 143 | 23.4 | 107.3 | — |
  | C 正交极化 + 压缩开 | 11（ACA 20→11） | 143 | 22.3 | 104.4 | max\|ΔE\|/max\|E\| 6.7e-4，同极化 ≤0.005 dB |
  | D 两条 A0 + 压缩开 | 12（每条 10→6） | 156 | 23.6 | 105.4 | 6.8e-4，≤0.005 dB |
  | E 正交极化 + 压缩 auto | 20（auto 未启用） | 143 | 22.9 | 102.1 | 逐位相同 |
- 正交极化**不省时间**：它就是在同一循环里按 η=0 全部角、再 η=90 全部角各做一次独立迭代，`.out`、`.ffe` 与两条 A0 逐位相同。好处只是一条卡片、一个 `.ffe`。
- 省时的真正来源是**循环内热启动**：同一 A0 循环里首个角 13 步，其后每角 6–7 步（以上一角解为初值）；换极化时重新从 13 步开始。因此角步越细、单条 A0 覆盖的角越多越省，拆成很多短循环会丢掉热启动。
- 压缩把右端数从 20 减到 11，但每次求解变成 12–15 步，总步数不变，求解 CPU 只少约 5%，并引入约 7e-4 的相对误差。本例矩阵填充（约 76 s）占墙钟约 3/4，求解占比小。
- 对 CW001 的推断 [推断，未实测]：k·L≈188（L=6 m，1.5 GHz），2° 角步对应相邻入射的相位差约 kLΔθ≈6.6 rad，右端几乎满秩，压缩预计收效更小；入库算例保持压缩关（`FM: 1 :  :  : 2`）以免引入近似。
- CW001 已跑算例核对 [实测]：c_g6、c_pw 的 `.out` 都没有压缩提示，auto 未启用。c_g6 每条 A0 循环首角 26–38 步，全体中位 26 步，2° 角步下热启动几乎不起作用。

**多请求文件名**：同一 `.pre` 中第 k 个（k≥2）FF 请求导出为 `name(k-1).ffe` [实测]；`.os` 的多请求命名尚未实测（os5_g8 因未开 DA I4，没有生成 `.os`）。`req_files()` 按请求顺序合并这些文件，取回时用通配 `name*.ffe` / `name*.os`。

**`.out` 解析注意**：
- 合计内存一行的单位会在 `MByte` / `GByte` 之间切换（`Sum of the peak memory of all processes: 5.047 GByte`），解析时统一换成 MB。
- 进程数从 `Number of parallel processes:` 读取。
- 每次求解一行 `Stopping after N iterations with a minimum residuum of R`。

## 4 极化、时谐与验收门

- **入射方向**：A0 的 (θ, φ) 是来波方向，传播方向 β̂ = −r̂(θ, φ)。FF 2 单站即在 (θ, φ) 接收。
- **极化** [实测，`.out` 的 E0X/E0Y/E0Z 回显]：
  - η=0 时 **E0 = −θ̂**：θ=30°、φ=40° 处 E0 = (−0.663, −0.557, +0.500)；θ=90° 处 E0 = +ẑ。
  - η=90 时 **E0 = +φ̂**：θ=90°、φ=−30° 处 E0 = (0.5, 0.866, 0)。
  - 与 +θ̂ 发射约定对拍时，V 发射的两列要乘 −1。
- **四分量排列**（`load_run`，收发顺序）：`S[:,0..3] = VV, HV, VH, HH` = (η0 Eθ, η0 Eφ, η90 Eθ, η90 Eφ)。
- **`.ffe` 列**：θ, φ, Re/Im Eθ, Re/Im Eφ, RCSθ, RCSφ, RCS 总。E 不含 e^{−jkR}/R，|E0|=1 时 σ = 4π|E|²（逐点核对与 RCS 列一致）。
- **时谐**：FEKO 用 exp(+jωt)，CEM 用 exp(−iωt)。换算 `S_CEM = conj(E_FEKO)`，`J_CEM = conj(J_FEKO)`，`I_CEM = −i(2π/k0)·conj(E_FEKO)` [库内]。
- **`.os` 格式**：
  - 每行一个三角形，顺序与 CTRIA3 一致（质心最大差 5e-10）；列为 Num, X, Y, Z, Re/Im Jx, Jy, Jz。
  - 用质心单点求积重积分（FEKO 约定）：E = −jkη/(4π) · Σ A_i J_i e^{+jk r_i·r̂}，取 θ̂/φ̂ 分量。在 534 面粗球上与 `.ffe` 的复比为 0.997–1.014 [实测]。
- **`.os`/`.ffe` 一致性** [实测，`raw/os5_g8/os_check.npz`]：
  - 设置：g8，α=0.5，1e-4，θ=90°、φ=−60…60° 步 30° 共 5 角 × V/H。电流与远场来自同一次求解，电流取自 `.out`。
  - 结果：质心单点重积分与 `.ffe` 的同极化差 0.00–0.22 dB，复矢量相对差 0.1–8.8%；低电平角（约 −25 dBsm）上差得较大。φ=0 交叉极化处在镜像零点（−55 dBsm），差 2–6 dB，不能用作判据。
  - 对照旧库：两次独立求解的设置下，`.os` 与 `.ffe` 相差 1.39 dB [库内]。
- **Mie 门（新卡片组合或新机器上必跑）**：
  - 设置：PEC 球 a=1 m、ka=8（f=381.971863 MHz），λ/15 剖分 11,060 面，CFIE+MLFMM，容差 1e-4。
  - 入射：来波 θ=180（波沿 +z 传播，E0=+x̂），双站取 φ=0（E 面，对 S2）和 φ=90（H 面，对 S1）。散射角就是 FEKO 的 θ，不是 180−θ。
  - PEC 的 BH 系数：a_n = ψ′/ξ′，b_n = ψ/ξ。σ_E = 4π|S2|²/k²，σ_H = 4π|S1|²/k²。
  - 门限：RMS < 0.10 dB。实测 E 面 0.051 dB、H 面 0.053 dB，13 步收敛，8 进程合计 142.5 CPU·s。
  - 命令：`$PY pre --bistatic-sphere …` → runfeko → `$PY mie --ffe x.ffe --out-file x.out --radius 1 --freq 381971863.4 --npz …`。
  - 两类已踩过的错误：散射角写成 180−θ 时 RMS 8 dB；a/b 互换时 E/H 两面互换、RMS 2.9 dB，但后向点仍然吻合，单看后向点发现不了。

## 5 运行红线与资源

**dell211**（双路 Xeon 5220R 48 物理核，未开超线程，126 GB 内存，单卡 RTX 4090）：
- 只用 CPU：设 `$env:CUDA_VISIBLE_DEVICES='-1'`。并行核数优先引用队列环境变量 `-np $env:AME_CPUS`：同机有 GPU/OCC 批产作业共跑时建议 `-np 16`（为旁路预留约 32 核）；整机 CPU 空闲时可在 `1 ～ 44` 物理核及可用物理内存安全水位内动态调整。
- 运行文件一律放在 `E:/cem_runs/feko_cw_pilot/runs/<子目录>/`。**C: 盘禁止写入**（SSD 寿命告警 146%）。
- **核数与许可证** [实测]：许可证支持 `-np 44`（2026-12-22，qjob_0fb9aa0a6b）。Mie 球（16.6k 未知量）上 `-np 8` 墙钟 17.8 s、合计 142.5 CPU·s；`-np 44` 墙钟 5.17 s、合计 227.5 CPU·s，加速比 3.45 倍，并行效率约 63%。
- 程序路径：`C:/Program Files/Altair/2021.1/feko/bin/{prefeko,runfeko}.exe`。
- **传文件**：用 scp 或 mesh_transfer，不要用 ssh 管道把内容喂给 PowerShell。
  - scp 源路径含空格会失败：先在 dell211 上 `Copy-Item` 到 E:，再 scp。
  - sshd 默认 shell 是 PowerShell 5.1：命令里不能有裸 `&`，用 `Select-String` 代替 grep。
- **超过 3 分钟的 runfeko**：
  - 交给 `mesh_run(machine='dell211', cwd=…, resource='cpu', cpus=…, memGiB=…)`（或 `hpc_submit`）在后台跑，结束会自动唤醒。
  - CPU 槽位只有 1 个，所有作业依次执行，排队前先估算总时长。
- **探针实测**：

  | 网格 | 未知量 | 矩阵填充 | 每次求解 | 迭代步（1e-4） | 合计峰值内存 |
  |---|---|---|---|---|---|
  | CW001 1.5 GHz λ/15（34.2 万面） | 513,591 | 357 s | 约 27 s | 23–33 | 5.05 GB |
  | CW001 1.5 GHz λ/6（6.5 万面） | 98,007 | 37 s | 平均 17.1 s（9–17 s） | 18–38，中位 26 | 0.71 GB |
  | CW001 3 GHz λ/10（59.6 万面） | 893,844 | 348 s | 69–82 s | 25–27 | 6.1 GB |

  - 1.5 GHz λ/15 档的 CPU 时间合计 2.51 CPU·h，-np 16。
  - λ/6 档整轮 384 次求解：墙钟 1.85 h，合计 29.7 CPU·h（-np 16）。
  - 单次求解耗时不随未知量线性变化：λ/6 档 17 s，λ/15 档约 32 s，未知量相差 5.2 倍。排整轮时按每次求解 15–35 s 估算，不能只按矩阵填充时间外推。

**曙光**（`$PY sub` 生成，沿用旧 `sub.sh` 的队列与 hostfile 约定）：
```bash
#SBATCH -p hebhcnormal01  -N 1  --ntasks-per-node=64  --exclusive  -t 24:00:00
EXEC=/public/share/acc143g266/software/feko/altair/feko/bin/runfeko
srun hostname | sort | uniq -c | awk '{printf "%s:%d\n", $2, $1}' > hostfile_$SLURM_JOB_ID
$EXEC <job>.pre --execute-prefeko --priority 4 -np $SLURM_NPROCS --machines-file hostfile_$SLURM_JOB_ID
grep -cE "^ *CFIE +[0-9]" <job>.out      # 非 0 才说明 CFIE 生效
```
- 上传 `<job>.pre`、`.pre` 中 `IN` 引用的 `.nas`、`sub_<job>.sh` 三个文件，不需要 `.cfx/.cfm`。
- 曙光侧尚未实跑 [待验]。首个作业先用小网格验证 EXEC 路径和 hostfile，再批量投；批量提交按 windose-hpc 规则共用 batchId。

## 5b CFIE 因子与尖前缘精度 [实测，2026-12-22]

- **结论：CW001 这类尖前缘外形用 `CF:  : 2 :  :  :  : 0.5`（α=0.5），不用默认 α=0.2。**
- 探针设置：g6 网格（98,007 未知量），φ=0，θ=60–120° 步 12°，V/H，容差 1e-4，-np 44。原始文件在 `raw/k_a5`、`raw/k_a8`、`raw/k_a9`。
- 参照解：
  - VV 对 e_pw（PW 网格，EFIE 3e-3）；
  - HH 对历史 FEKO（PW 网格，EFIE 3e-3）和自研 CFIE α=0.9（`results/feko_qa_audit/cw001_phase_calib.npz`）。
  - 这几组参照的网格都与 g6 不同，约 1 dB 的残差里含有网格差异。

  | α | VV RMS（对 EFIE） | HH RMS（对历史 / 自研） | 12 次求解总步数 | 每次中位步数 |
  |---|---|---|---|---|
  | 0.2（c_g6 同角） | 5.65 | 4.13 / 4.89 | 325 | 27 |
  | 0.5 | 0.85 | 1.08 / 1.21 | 708 | 63 |
  | 0.8 | 0.89 | 1.57 / 2.14 | 1355 | 127 |
  | 0.9 | 0.80 | 1.05 / 1.72 | 2171 | 169 |

- 典型点：
  - θ=72° VV：α=0.2 为 −0.68 dBsm，α=0.5/0.8/0.9 为 −7.84/−7.94/−7.65 dBsm，EFIE 为 −8.04 dBsm。
  - θ=120° HH：α=0.2 为 −15.87 dBsm，α=0.5 为 −24.99 dBsm，历史为 −25.26 dBsm，自研为 −27.06 dBsm。
- α=0.2 的偏差出现在比峰值低 20–30 dB 的角上，强散射角上各种 α 一致。推断这是 MFIE 占主导时在尖前缘上的误差，原因未单独验证。
- 纯 EFIE 1e-4（k_e4）在首个角上 10 多分钟没有收敛，主控已撤单。`.out` 里没有迭代记录，未收敛的原因未核实。
- α=0.5 的代价是每次求解步数约为 α=0.2 的 2.2 倍。排程时按每次求解约 60 步估算。
- **-np 44 在 g6 上提速很少** [实测]：每步迭代 0.59 s，-np 16 为 0.65 s；矩阵填充 18 s，-np 16 为 37 s。按每步迭代折算的核时约为 -np 16 的 2.6 倍。k_a8、k_a9 每步 0.88–0.99 s，期间机器上有其他负载（无本节点作业时 CPU 负载 67%）。曙光核时预算要按实测并行效率估算，不能按核数线性缩放。

## 6 旧库问题（CW001 `001.pre` + `sub.sh`）与本流程的对应改动 [库内 + 主控定位]

| 旧做法 | 后果 | 本流程 |
|---|---|---|
| `FP: 0 : 0`，未设 CF → EFIE | 闭合体条件数差，迭代多 | `CF:  : 2` CFIE |
| `CG: -1 :  : -1` 默认容差约 3e-3 | 低散射区残差大 | `CG` 第 6 列显式 1e-4 |
| 45 个电流角与 8281 个 RCS 角分两次独立迭代 | `.os` 与 `.ffe` 自相矛盾 1.39 dB | 同一 A0 循环里同时写 FF 和 OS |
| 只算 η=90（H） | 缺 VV/VH | η=0/90 两组 A0 |
| 绑定二进制 `.cfx/.cfm` | 网格不可控、不能脱离 CADFEKO 迁移 | Gmsh `.nas` + 纯文本 `.pre` |

## 7 CW001 网格推荐表 [实测，α=0.5，1e-4，-np 16，角步 4° 共 202 次求解]

| 档 | mpl / n_curv / edge_refine | 面数 | 最小角 | 同极化 VV/HH RMS（对 λ/15） | 主瓣 | Δ_sym 均值 VV/HH | CPU·h | 推荐用途 |
|---|---|---|---|---|---|---|---|---|
| g6 | 6 / 12 / 2 | 65,338 | 17.4° | 2.42 / 2.45 | ≤0.03 | 0.43 / 0.41 | 41.0 | 只看主瓣 |
| g8 | 8 / 12 / 2 | 108,154 | 18.3° | 0.75 / 0.92 | ≤0.02 | 0.41 / 0.41 | 40.2 | 快速筛查 |
| g11 | 11 / 12 / 2 | 192,012 | 19.1° | 0.33 / 0.46 | ≤0.01 | 0.29 / 0.17 | 43.6 | **入库推荐** |
| g15 | 15 / 12 / 2 | 342,394 | 19.9° | 参考 | 参考 | 0.18 / 0.13 | 55.7 | 收敛参考 |
| PW 1g5 | — | 84,592 | 12.5° | 0.95 / 0.56 | ≤0.03 | 0.87 / 0.44 | 69.7 | 历史对照 |

- g11 对 g15 的差与“同密度换一种剖分”的差（镜像 g8 对 g8：VV 0.45 / HH 0.36 dB）同量级。
- 交叉极化全切面 RMS 受 φ=0 对称面零点影响，主瓣内 g11 为 0.54 / 0.43 dB。
- 详表与读法见 `docs/sub_data_feko_cw_workflow.md` §5。

## 8 禁止

- 在 dell211 上让 FEKO 占 GPU、写健康告警的 C: 盘、直接在 `C:/Program Files` 下运行，或超过可用物理核与内存水位盲投。
- 不跑探针就排整轮大网格；内存估算逼近机器可用水位时，先降档或拆角集，再请示 Master。
- 把 `CF: 2`（介质方程）当成 CFIE；把 `FM` 卡放到 EG 之后。
- 只读 `name.ffe`，漏掉 `name(1).ffe` 等后续请求文件。
- 跳过 Mie 门就把新卡片组合用于数据库算例。
- 遍历 `G:/feko_data` 等按需同步盘；移动或覆盖历史 FEKO 与 CAD 原始文件。

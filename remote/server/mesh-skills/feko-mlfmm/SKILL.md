---
name: feko-mlfmm
description: >
  FEKO 2021.1 纯文本 MLFMM 工作流规程：STEP CAD → Gmsh OCC 曲率/折棱可控同源剖分 → 双精度 NASTRAN .nas →
  手写 PREFEKO .pre（闭合 PEC CFIE α=0.5 + MLFMM + 显式容差 1e-4 + V/H 双极化单站与同次表面电流）→
  dell211 纯 CPU 或曙光三中心 Slurm 批产 → .ffe/.os/.out 硬自检、共轭换算与 .npz 归档。不依赖二进制 .cfx/.cfm。
---

# FEKO 2021.1 外部同源网格与纯文本 MLFMM 规程 (`feko-mlfmm`)

脚本入口：`scripts/feko_cw_workflow.py`（单算例/探针/Mie 门）与 `scripts/sugon_feko_cw_batch.py`（曙光多中心批产与 `--verify-only`）；需要 `gmsh`/OCC 的子命令统一经 `conda run -n cem_occ python ...` 调用。作业名、目录与文件名只用 ASCII 英文。

## 1. 运行入口、独立许可证池与投递红线

| 节点 / 中心 | 分区 / 单作业核数 | `FEKO_BIN` 与许可证环境变量 | 并发与资源约束 |
|---|---|---|---|
| `dell211` (Windows 48C) | 本地 CPU (`-np $env:AME_CPUS`) | `C:/Program Files/Altair/2021.1/feko/bin` | 设 `CUDA_VISIBLE_DEVICES=-1`；共跑默认 `-np 16`（空闲 `≤44`）；只写 `E:/cem_runs/`，禁写 `C:` 盘 |
| 合肥 (`hf-acc`) | `hfacnormal04` (`ntasks=64`) | `FEKO_BIN=/public/home/acc143g266/software/FEKO2021.1/altair/feko/bin`；`ALTAIR_LICENSE_PATH=.../altair_lic.dat:6200@login01:6200@login02` | 独立 `lmx-serv`；支持 `rayfile-c` 高速拉回 `/mnt/nas/sugon-out/` |
| 雄衡 (`xh5-acc`) | `xhhctdnormal` (`ntasks=64`) | `FEKO_BIN=/work/home/acc143g266/2021.1/altair/feko/bin`；`ALTAIR_LICENSE_PATH=6200@login04` | 独立 `lmx-serv`；单节点申请 `ntasks=64`（勿填 `96`） |
| 哈尔滨 (`hrb-acc`) | `hebhcnormal01` (`ntasks=64`) | `FEKO_BIN=/public/share/acc143g266/software/feko/altair/feko/bin`；显式 `export ALTAIR_LICENSE_PATH=6200@login01` | **严禁 `source initfeko`**（会覆写为旧 `.dat` 致许可证报错） |

- **许可证并发红线**：三中心许可证服务器互相独立，可同时分流；**单中心同时活动（`running+queued`）FEKO 作业控制在 `≤8`（上限 `≤10`）**，严防触及单池 16-license 上限。
- **不设硬超时强杀**：经 `windose-hpc` `hpc_submit(providerType="sugon")` 投递时，网关默认不写 `#SBATCH -t`（走超算分区默认 333 天时限）；`walltime` / `maxDurationMin` 仅作 `RUNNING` 起算的巡检软提醒，到点核查 `job.out` 仍在推进即放行，仅确认死锁空跑才 `hpc_cancel`。
- **保留中间文件与增量续算**：在全部激励验收打包 `.npz` 前，严禁清理远端工作目录或删除 `.fek/.bof/.str/job*.ffe/job*.os`；作业每完成一个请求块均实时刷盘 `job(k).ffe/.os`，若中途中断，保留既有文件仅对剩余未完结 `A0` 角度块增量续算拼接，严禁从零重跑。

## 2. 标准流程与 Gmsh 1:1 同源网格规范

1. **同源剖分与 CAD 特征**：STEP 导入 Gmsh OCC（UG 裁剪面勿调破坏边界的 `healShapes`），**2D 算法固定选 `5`（Delaunay）**；对称几何开启 `--mirror-y`（`y≥0` 半模求交剖分后镜像拼接并翻转绕向）。典型参数：`h = λ/mpl`（`mpl = 10~11`），`MeshSizeFromCurvature = 12`（取 24 在细圆角处会过度加密），折棱 `<150°` 设 `Distance + Threshold` 加密 `h/2`（过渡带 `3h`）。
2. **网格硬门禁**：① 全部边恰好邻接 2 面（水密，非流形边为 0）；② BFS 统一绕向且连通块有向体积 `>0`（CFIE 要求法向严格朝外）；③ `min_angle >= 15°`（零星钝头单元用 `flip_slivers` 消除）；④ 频段上限处实剖全局最长边推荐 `≤ λ/8`（硬红线 `< λ/5`）。
3. **1:1 `.nas` 导出**：在 Gmsh 会话内同步提取精确 CAD 特征（`n_cad, t1/t2_cad, k1/k2_cad, d_crease`），按 `mesh_F` 的 `1..N_tri` 原始顺序写出 `BEGIN BULK` + 16 列双精度 `GRID*` + `CTRIA3` + `ENDDATA`，确保 `.os` 三角形序号与 `CEM_PO`/`datacat`/`cemviz` 逐面 1:1 对齐（质心差 `< 1e-6 m`）。
4. **Mie 门与小探针前置**：新中心或新卡片组合首次投产前，必跑 `ka=8` PEC 球双站 Mie 门（E/H 面 RMS `< 0.10 dB`）及目标网格 1~3 角探针，实测峰值内存与单角耗时后再批量排程。

## 3. PREFEKO 2021.1 核心卡片模板与 CEM 换算

| 卡 | 标准写法（占位符） | 关键规则 |
|---|---|---|
| `SF` | `SF: 1 :  :  :  :  : <scale_to_m>` | 模型单位转米（如 mm 填 `0.001`；若 `.nas` 已为米制则填 `1.0`） |
| `IN` | `IN   3    2    "<mesh>.nas"` | 固定列格式且文件名带双引号；`3`=NASTRAN，`2`=仅导三角形（填 `7` 会翻倍） |
| `FM` | `FM: 1 :  :  : 2` | 开启 MLFMM 且关闭右端循环近似压缩（`I4=2`）；**属几何卡，必须在 `EG` 之前** |
| `EG` | `EG   1    0    0` | 几何段结束 |
| `CF` | `CF:  : 2 :  :  :  : 0.5` | **金属面方程在 `I2=2`（CFIE）**，`R1`（第 6 字段）填 `0.5`（尖前缘外形必用 `0.5`，禁用默认 `0.2`） |
| `CG` | `CG: -1 : 3000 :  :  :  : 1e-4` | `I1=-1` 默认 RBi-CGSTAB，`I2` 最大迭代步，`R1`（第 6 字段）显式容差 `1e-4` |
| `FR` / `DA` | `FR:  :  :  :  :  : <freq_hz>` / `DA:  :  : 1 : 1` | `DA` 的 `I3=1` 写 `.ffe`，`I4=1` 写独立 `.os`（漏填 `I4=1` 会把巨量电流打进 `.out`） |
| `A0` + `FF` | `A0: 0 :  : <Nt> : <Np> :  : 1 : 0 : <t0> : <p0> : <eta> : <dt> : <dp>` 后接 `FF   2` | `I5` 留空；`eta=0`/`90` 分写两条长 `A0` 循环以利用相邻角热启动（正交极化续行不省迭代次数） |
| 精选角 `OS` | 同次 `.pre` 末尾对精选角 `A0` 同时挂 `FF   2` 与 `OS: 1 :  : 1` | 单次 MLFMM 填充内同时出密采样 `.ffe` 与精选角 `.os`，杜绝分次求解残差不一致 |
| `EN` | `EN` | 文件结束；多请求依次产出 `<job>.ffe`、`<job>(1).ffe`…，收集时按请求序通配合并 |

**曙光作业启动与硬自检模板**：
```bash
grep -q "CTRIA3" <mesh>.nas                                   # 拦截空文件/零字节缓存
srun hostname | sort | uniq -c | awk '{printf "%s:%d\n", $2, $1}' > hostfile_$SLURM_JOB_ID
"$FEKO_BIN/runfeko" <job>.pre --execute-prefeko --priority 4 -np $SLURM_NPROCS --machines-file hostfile_$SLURM_JOB_ID
! grep -qE "Number of metallic triangles:[[:space:]]+0$" <job>.out
grep -qE "factor of[[:space:]]+0\.500" <job>.out && grep -q "DATA FOR THE MLFMM" <job>.out
```

- **极化与时谐换算（FEKO `exp(+jωt)` → CEM `exp(-iωt)`）**：FEKO 来波 `(θ, φ)` 下 `η=0` 入射场为 `E0 = -θ̂`，`η=90` 为 `E0 = +φ̂`；统一封装为 `pol_order = ["VV", "VH", "HV", "HH"]`：`VV = conj(-Eθ_0)`，`VH = conj(-Eφ_0)`，`HV = conj(+Eθ_90)`，`HH = conj(+Eφ_90)`，表面电流 `J_V = conj(-J_0)`，`J_H = conj(+J_90)`。入库前核验精选角 `.os` 质心单点重积分与同次 `.ffe` 有效电平角（`≥ 峰值-20 dB`）差 `< 0.25 dB`，通过后删除中转大文本 `.os`。

## 4. 经验规模与性能量级（64 核 MLFMM，CFIE 0.5，容差 `1e-4`，~430 次求解）

| 电尺寸档位 | 三角形数 `N_tri` | RWG 未知量 `N` | 64 进程合计峰值内存 | 单例墙钟耗时 |
|---|---:|---:|---:|---:|
| `30λ`（`λ/11` 同源网格） | `13.6 万 ~ 36.8 万` | `20.4 万 ~ 55.2 万` | `2.2 ~ 7.3 GB` | `3.1 ~ 19.3 h`（中位 `~7.4 h`） |
| `60λ`（`λ/10` 同源网格） | `39.4 万 ~ 117.2 万` | `59.1 万 ~ 175.8 万` | `7.8 ~ 21.6 GB` | `9.5 ~ 47.3 h`（中位 `~18.3 h`） |

## 5. 踩坑清单（现象 → 原因 → 做法）

1. **哈尔滨报 `ERROR 9161`（`FEKOCheck 21.0` 许可证拒绝）** → `source initfeko` 把环境里的 `6200@login01` 覆盖成了安装目录过期的 `21.0` `.dat` 文件 → 不调 `initfeko`，直接 `export ALTAIR_LICENSE_PATH=6200@login01` 调 `$FEKO_BIN/runfeko`。
2. **作业几分钟 `exit=0` 但无有效散射数据** → 远端 `.nas` 因缓存异常写入全 `\0`，`prefeko` 生成 0 三角形空模型正常退出 → 投跑脚本强制前置 `grep -q "CTRIA3" <mesh>.nas` 并在跑后校验 `job.out` 非 `0` 三角形。
3. **尖前缘外形低散射区（峰值下 20~30 dB）假抬升 6~9 dB** → `CF` 卡未设 `R1` 时默认 `α=0.2`（MFIE 权重 0.8 在锐棱上误差大），或误写 `CF: 2`（`I1` 是介质方程，金属面未生效） → 固定写 `CF:  : 2 :  :  :  : 0.5` 并用 `grep "factor of  0.500"` 核验 `.out`。
4. **报 `ERROR 45` / `30364` / `30960`** → `FM` 卡放在了 `EG` 之后；`IN` 卡用了冒号格式或漏引号；`A0` 第 5 列误填 `1` 却无续行 → `FM` 置 `EG` 前、`IN` 用固定列带双引号、`A0` 第 5 列留空。
5. **细长裁剪面出现 `<2°` 针状单元或破坏对称性** → Gmsh 默认 2D 算法 `6`（Frontal-Delaunay）在窄条面上退化，且整模自由剖分左右不对称 → 改用算法 `5` + `--mirror-y` 半模镜像剖分。
6. **`.os` 重积分与 `.ffe` 相差 `>1 dB` 或 `.out` 暴涨至数百 MB** → 电流与 RCS 分两次独立迭代求解，或 `DA` 卡漏填 `I4=1` 导致电流只按 4 位有效数字打印进 `.out` → 同一 `A0` 请求下同时挂 `FF 2` 与 `OS`，且必写 `DA:  :  : 1 : 1`。
7. **Mie 球对拍出现 `~3~8 dB` 假偏差** → 散射角误取 `180°-θ`，或 Mie 级数 `a_n, b_n` 对应极化面写反（后向单点仍相等，易漏检） → 来波 `θ=180°` 时双站散射角直接等于 FEKO `θ`，同时核对 E/H 全切面。
8. **雄衡排队卡在 `Requested node configuration is not available`** → `xhhctdnormal` 单节点为 64 核，申请 `ntasks=96` 超出单节点规格 → 单节点固定传 `nodes=1, ntasks=64`。

"""dell97: host / GPU memory of one big MoM job, single card vs dual card (docs/hpc-guide.md §5.2).

    python tools/hpc-mem-plot.py          # writes the npz (if missing) and redraws the png from it

Numbers measured on dell97 (systemctl --user show ame-qjob-<id> -p MemoryPeak; nvidia-smi memory.used):
  qjob_f266631435  P0-063  single card  2026-12-19 18:22  MemoryPeak 92102004736 B, GPU0 23310 MiB
  qjob_d24b0efc7c  P0-095  dual card    2026-12-21 10:42  MemoryPeak 38948470784 B, GPU0+GPU1 21550+15460 MiB
Caps: job unit MemoryMax = 0.85 x os.totalmem() (131602168 kB) ; admission = 0.9 x probe memTotalMiB (128518 MiB).
"""
import os
import numpy as np
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, '..', 'docs', 'figures', 'hpc')
NPZ = os.path.join(OUT, 'hpc_mem_single_vs_dual.npz')
PNG = os.path.join(OUT, 'hpc_mem_single_vs_dual.png')
GIB = 1024 ** 3


def write_npz():
    os.makedirs(OUT, exist_ok=True)
    np.savez(
        NPZ,
        job=np.array(['qjob_f266631435', 'qjob_d24b0efc7c']),
        case=np.array(['P0-063', 'P0-095']),
        gpus=np.array([1, 2]),
        n_unknowns=np.array([491913, 405762]),  # P0-063: datacat early-stop log qjob_16d82d21a5; P0-095: job log
        host_peak_bytes=np.array([92102004736, 38948470784]),
        gpu_used_mib=np.array([23310, 21550 + 15460]),
        unit_cap_bytes=np.array(0.85 * 131602168 * 1024),
        admit_cap_mib=np.array(0.9 * 128518),
    )


def plot():
    d = np.load(NPZ)
    host = d['host_peak_bytes'] / GIB
    gpu = d['gpu_used_mib'] / 1024
    unit_cap = float(d['unit_cap_bytes']) / GIB
    admit_cap = float(d['admit_cap_mib']) / 1024
    labels = [f"单卡  {c}\nN={n:,}" for c, n in zip(d['case'], d['n_unknowns'])]
    labels[1] = f"双卡  {d['case'][1]}\nN={d['n_unknowns'][1]:,}"

    plt.rcParams['font.sans-serif'] = ['Microsoft YaHei', 'PingFang SC', 'Noto Sans CJK SC', 'DejaVu Sans']
    plt.rcParams['axes.unicode_minus'] = False
    ink, ink2, c1, c2 = '#191919', '#666666', '#257de0', '#f47230'
    fig, ax = plt.subplots(figsize=(8.2, 3.4), dpi=150)
    y = np.arange(len(labels))
    h = 0.34
    b1 = ax.barh(y - h / 2 - 0.01, host, height=h, color=c1, label='主机内存峰值（作业单元 MemoryPeak）')
    b2 = ax.barh(y + h / 2 + 0.01, gpu, height=h, color=c2, label='显存占用（各卡合计）')
    for bars, vals in ((b1, host), (b2, gpu)):
        for r, v in zip(bars, vals):
            ax.text(v + 1.5, r.get_y() + r.get_height() / 2, f'{v:.1f}', va='center', fontsize=9, color=ink)
    for x, txt, ha in ((unit_cap, f'单作业上限 {unit_cap:.1f} ', 'right'), (admit_cap, f' 准入上限 {admit_cap:.1f}', 'left')):
        ax.axvline(x, color=ink2, lw=1, ls='--')
        ax.text(x, -0.62, txt, ha=ha, va='center', fontsize=8, color=ink2)
    ax.set_yticks(y, labels, fontsize=9, color=ink)
    ax.set_ylim(len(labels) - 0.5, -0.8)  # top row reserved for the cap labels
    ax.set_xlim(0, 135)
    ax.set_xlabel('GiB', color=ink2, fontsize=9)
    ax.tick_params(colors=ink2, labelsize=8)
    for s in ('top', 'right'):
        ax.spines[s].set_visible(False)
    for s in ('left', 'bottom'):
        ax.spines[s].set_color('#cccccc')
    ax.grid(axis='x', color='#eeeeee', lw=0.8)
    ax.set_axisbelow(True)
    ax.legend(loc='lower right', fontsize=8, frameon=False)
    ax.set_title('dell97 大 MoM 作业内存：单卡 vs 双卡（两次实测，算例不同）', fontsize=10, color=ink, loc='left')
    fig.tight_layout()
    fig.savefig(PNG)
    print('wrote', os.path.normpath(PNG))


if __name__ == '__main__':
    if not os.path.exists(NPZ):
        write_npz()
    plot()

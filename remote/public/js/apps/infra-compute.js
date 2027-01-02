// Mini-Slurm 算力与作业监控子视图（挂载于「网络与设备」应用内）
// 展示各算力机逐卡 GPU 显存/利用率、NUMA/CPU 负载、软件基建能力画像、
// 云算力预留接口（Colab / 云服务器）、运行中/排队中/历史作业列表，支持远程提交、紧急置顶与中止。
// 作业按「本地算力 / 云端算力」分开看；点左侧一台机器（或一个云平台）右侧只列它的作业；
// 历史作业是一张表，点一行展开完整记录（命令、退出码、结果说明、日志尾部、产物目录）。
// #infra?tab=compute&job=<qjob id>（作业失败通知的链接）直接打开那条作业的记录。
import { h, ago, mdhm } from '../util.js';
import * as net from '../net.js';
import { confirmBox } from '../dialog.js';

function fmtDur(ms) {
  if (!ms || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

const STATUS_TXT = { running: '运行中', queued: '排队中', done: '完成', failed: '失败', cancelled: '已取消' };
const PROVIDER_TXT = { colab: 'Google Colab', sugon: '曙光超算', 'local-agent': '本地算力机' };
const HIST_FILTERS = [['all', '全部'], ['failed', '失败'], ['done', '完成'], ['cancelled', '已取消']];
const isCloudJob = (j) => j.providerType === 'colab' || j.providerType === 'sugon';
const isActive = (j) => j.status === 'running' || j.status === 'queued';
const pad2 = (n) => String(n).padStart(2, '0');
const shortTime = (t) => { if (!t) return '—'; const d = new Date(t); return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };

function jobDur(j) {
  if (j.status === 'running' && j.startedAt) return fmtDur(Date.now() - j.startedAt);
  if (j.durationMs) return fmtDur(j.durationMs);
  if (j.endedAt && j.startedAt) return fmtDur(j.endedAt - j.startedAt);
  return '—';
}

function slotText(j) {
  if (j.providerType === 'colab') {
    const gpu = j.colabGpuActive || j.reuseGpu || j.colabGpu || 'A100';
    const phase = j.status === 'running' && j.colabPhase === 'acquiring' ? '抢卡 ' : '';
    const fb = !j.colabGpuActive && Array.isArray(j.fallbackGpus) && j.fallbackGpus.length ? `→${j.fallbackGpus.join('/')}` : '';
    const tag = j.reuseSessionId ? ' · 复接' : '';
    return `Colab ${phase}${gpu}${fb}${tag}`;
  }
  if (j.providerType === 'sugon') return `曙光 ${j.sugonProfile ? j.sugonProfile + ' ' : ''}${j.partition || '默认分区'} (${j.nodes || 1}N/${j.ntasks || 1}T${j.gpus ? `/${j.gpus}G` : ''})`;
  return j.resource === 'gpu'
    ? `GPU[${(j.assignedGpus || []).length ? j.assignedGpus.join(',') : (j.gpus || 1)}]`
    : `NUMA[${(j.assignedNuma || []).length ? j.assignedNuma.join(',') : (j.numa || 1)}]`;
}

// a click on a card / row that is not a click on one of its buttons, and not the end of a text selection
function pickCard(e, fn) {
  if (e.target.closest('button, a, input, select, textarea, .inf-comp-detail')) return;
  if (String(window.getSelection ? window.getSelection() : '')) return;
  fn();
}

function gpuPct(g) {
  if (!g || !g.memTotalMiB) return g && g.utilPct ? Math.round(g.utilPct) : 0;
  return Math.min(100, Math.max(0, Math.round((g.memUsedMiB / g.memTotalMiB) * 100)));
}

export function createComputeView({ say = () => {} } = {}) {
  let data = { jobs: [], machines: [], providers: [] };
  let profiles = [];
  let projects = [];
  let filterProject = '';
  let focusedMachine = '';
  let focusedProvider = '';
  let scope = (() => { try { return localStorage.getItem('ame.hpc.scope') === 'cloud' ? 'cloud' : 'local'; } catch { return 'local'; } })();
  let histFilter = 'all';
  let selectedJobId = '';
  let pendingJobFocus = false;
  let scrollToJob = false;
  let missingJob = '';
  let loaded = false;
  let loading = false;
  let destroyed = false;
  let refreshSeq = 0;

  const root = h('div', { class: 'inf-comp' });
  const headBar = h('div', { class: 'inf-comp-head' });
  const leftCol = h('div', { class: 'inf-comp-left' });
  const rightCol = h('div', { class: 'inf-comp-right' });
  const grid = h('div', { class: 'inf-comp-grid' }, leftCol, rightCol);
  root.append(headBar, grid);

  async function refresh() {
    if (loading || destroyed) return;
    loading = true;
    const seq = ++refreshSeq;
    try {
      const [qRes, pRes, profRes] = await Promise.all([
        net.getJson('/api/mesh/queue'),
        net.getJson('/api/mesh/projects'),
        net.getJson('/api/mesh/machine-profiles'),
      ]);
      if (destroyed || seq !== refreshSeq) return;
      if (qRes && qRes.ok) { data = qRes; loaded = true; }
      if (pRes && pRes.ok && Array.isArray(pRes.projects)) projects = pRes.projects;
      if (profRes && profRes.ok && Array.isArray(profRes.machines)) profiles = profRes.machines;
      applyJobFocus();
      render();
    } finally {
      loading = false;
    }
  }

  async function postQueue(payload, okMsg) {
    if (payload && (!payload.op || payload.op === 'submit')) import('../sound.js').then((s) => s.play('ringout')).catch(() => {});
    const r = await net.post('/api/mesh/queue', payload);
    if (!r || !r.ok) {
      say((r && r.msg) || '操作失败');
      return false;
    }
    if (okMsg) say(okMsg);
    await refresh();
    return true;
  }

  function openProfileDialog(m) {
    const roleIn = h('input', { class: 'field', type: 'text', value: m.role || '', placeholder: '如：双卡 4090 主力求解站' });
    const hwIn = h('input', { class: 'field', type: 'text', value: m.hardware || '', placeholder: '如：2x RTX 4090 24GB, 2x Xeon 6230R, 125GB RAM' });
    const swIn = h('input', { class: 'field', type: 'text', value: m.software || '', placeholder: '如：Linux, Conda cem_occ, CuPy, PyTorch, numactl（或 Windows, FEKO）' });
    const noteIn = h('textarea', { class: 'field', rows: 3, placeholder: '能力边界、数据目录约定、使用注意事项（自动喂给 Master 决策）' });
    noteIn.value = m.note || '';
    const exclIn = h('input', { type: 'checkbox' });
    exclIn.checked = m.hpcExcluded === true;

    const done = () => wrap.remove();
    const form = h('form', { class: 'dlgbox xnote-dlg', autocomplete: 'off' },
      h('div', { class: 'dlgt' }, h('span', { text: `编辑算力机能力画像 — ${m.machine}` }), h('button', { class: 'dlgx', type: 'button', text: '×', onclick: done })),
      h('div', { class: 'dlgb' },
        h('label', { class: 'xnote-lbl', text: '机器定位（Role）：' }), roleIn,
        h('label', { class: 'xnote-lbl', text: '硬件配置（Hardware）：' }), hwIn,
        h('label', { class: 'xnote-lbl', text: '软件基建与求解环境（Software）：' }), swIn,
        h('label', { class: 'xnote-lbl', text: '能力边界与备注（Note）：' }), noteIn,
        h('label', { class: 'xnote-lbl', style: 'display:flex;align-items:center;gap:6px;cursor:pointer' }, exclIn,
          h('span', { text: '不用于 HPC（显卡另有用途，队列不再向这台机器派发作业）' })),
        h('div', { class: 'dlga' },
          h('button', { class: 'btn', type: 'button', text: '取消', onclick: done }),
          h('button', { class: 'btn go', type: 'submit', text: '保存画像' })
        )
      )
    );
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      done();
      const r = await net.post('/api/mesh/machine-profiles', {
        machine: m.machine,
        role: roleIn.value.trim(),
        hardware: hwIn.value.trim(),
        software: swIn.value.trim(),
        note: noteIn.value.trim(),
        hpcExcluded: exclIn.checked,
      });
      if (r && r.ok) {
        say(`已保存 ${m.machine} 能力画像`);
        await refresh();
      } else {
        say((r && r.msg) || '保存失败');
      }
    });
    const wrap = h('div', { class: 'dlg' }, form);
    document.body.append(wrap);
  }

  function openSubmitDialog(defaultMachine = '', opts = {}) {
    const onlineMachines = (data.machines || []).filter((m) => m.online && m.control);
    const machList = onlineMachines.length ? onlineMachines : (data.machines || []);
    const colabProv = (data.providers || []).find((p) => p.id === 'colab') || null;
    const colabMeta = (colabProv && colabProv.meta) || {};
    const colabBalTxt = colabProv && colabProv.status === 'active' && colabMeta.balanceCcu != null
      ? ` [余 ${Number(colabMeta.balanceCcu).toFixed(1)} CCU]`
      : '';
    const sugonProv = (data.providers || []).find((p) => p.id === 'sugon') || null;
    const sugonMeta = (sugonProv && sugonProv.meta) || {};
    const sugonModeTxt = sugonProv && sugonProv.status === 'active'
      ? ` [${sugonMeta.mode === 'openapi' ? 'OpenAPI' : 'SSH+Slurm'}${sugonMeta.defaultPartition ? `/${sugonMeta.defaultPartition}` : ''}]`
      : '';

    const provSel = h('select', { class: 'field' },
      h('option', { value: 'local-agent', text: '本地算力机 (Agent)' }),
      h('option', { value: 'colab', text: `Google Colab (H100/A100/G4/L4/T4)${colabBalTxt}` }),
      h('option', { value: 'sugon', text: `曙光超算 / SCNet${sugonModeTxt}` })
    );
    if (opts && (opts.providerType === 'colab' || opts.providerType === 'sugon')) provSel.value = opts.providerType;

    const machSel = h('select', { class: 'field' },
      ...machList.map((m) => h('option', { value: m.machine, text: `${m.machine}${m.online ? '' : ' (离线)'}` }))
    );
    if (defaultMachine) machSel.value = defaultMachine;

    const projSel = h('select', { class: 'field' },
      h('option', { value: '', text: '（不绑定项目，仅在算力面板查看）' }),
      ...projects.map((p) => h('option', { value: p.id, text: `${p.name} (${p.id})` }))
    );
    const initProj = (opts && opts.projectId) || filterProject || '';
    if (initProj && projects.some((p) => p.id === initProj)) projSel.value = initProj;
    const resSel = h('select', { class: 'field' },
      h('option', { value: 'gpu', text: 'GPU 算力' }),
      h('option', { value: 'cpu', text: 'CPU / NUMA 算力' })
    );
    const countIn = h('input', { class: 'field', type: 'text', value: '1', placeholder: '1 / 2 / all' });
    const prioSel = h('select', { class: 'field' },
      h('option', { value: 'normal', text: '普通 (normal)' }),
      h('option', { value: 'urgent', text: '紧急插队 (urgent)' }),
      h('option', { value: 'low', text: '低优 (low)' })
    );

    const colabGpuSel = h('select', { class: 'field' },
      h('option', { value: 'H100', text: 'H100 (80GB)' }),
      h('option', { value: 'A100', text: 'A100 (40GB)' }),
      h('option', { value: 'G4', text: 'G4 (96GB)' }),
      h('option', { value: 'L4', text: 'L4 (24GB)' }),
      h('option', { value: 'T4', text: 'T4 (16GB)' })
    );
    colabGpuSel.value = 'A100';
    const colabFallbackIn = h('input', {
      class: 'field', type: 'text', value: '',
      placeholder: '逗号分隔如 A100, G4（留空仅抢首选卡）',
      title: '按优先级依次降级；留空表示严格只抢首选型号，便于与其他型号并行开多卡',
    });
    const colabRetriesIn = h('input', {
      class: 'field', type: 'number', min: '0', max: '3000', value: '0', placeholder: '0',
      title: '遇无库存时的重试轮数（上限 3000，按 30s/轮可覆盖 24 小时；遇 429 自动停手）',
    });
    const colabWaitIn = h('input', {
      class: 'field', type: 'number', min: '5', max: '300', value: '30', placeholder: '30',
      title: '恒定轮询步长（秒，±15% 随机抖动，不做指数退避放大）',
    });
    const colabReuseSel = h('select', { class: 'field' },
      h('option', { value: 'auto', text: '自动（A100/H100/G4 保活 15m）' }),
      h('option', { value: 'true', text: '开启（跑完留卡供接手）' }),
      h('option', { value: 'false', text: '关闭（强制新卡且跑完即停）' })
    );
    const colabHighMemIn = h('input', { type: 'checkbox' });
    const maxDurIn = h('input', { class: 'field', type: 'number', min: '1', value: '120', placeholder: '120', title: '可选，默认 120 分钟，无上限；到点不杀作业，仅提醒发起节点或看板核查是否空跑' });
    const minCcuIn = h('input', { class: 'field', type: 'number', min: '0', step: '1', value: '15', placeholder: '15' });
    const dlPathIn = h('input', { class: 'field', type: 'text', placeholder: '远端产物路径（留空则不下载）' });
    const outDirIn = h('input', { class: 'field', type: 'text', placeholder: '网关机本地保存目录，如：/mnt/nas/colab-out' });

    const sugonProfiles = Array.isArray(sugonMeta.profiles) ? sugonMeta.profiles : [];
    const sugonProfSel = h('select', { class: 'field' },
      ...(sugonProfiles.length
        ? sugonProfiles.map((pf) => h('option', {
            value: pf.id,
            text: `${pf.label || pf.id}${pf.hasRayfile ? ' [快传]' : ''}${pf.available ? '' : ' (离线)'}`,
          }))
        : [h('option', { value: '', text: '默认配置档' })])
    );
    if (sugonMeta.defaultProfile && sugonProfiles.some((pf) => pf.id === sugonMeta.defaultProfile)) {
      sugonProfSel.value = sugonMeta.defaultProfile;
    }
    const sugonPartIn = h('input', { class: 'field', type: 'text', value: sugonMeta.defaultPartition || '', placeholder: '分区名，如：hfacnormal04 / ksagnormal01' });
    const sugonNodesIn = h('input', { class: 'field', type: 'number', min: '1', max: '128', value: '1', placeholder: '1' });
    const sugonTasksIn = h('input', { class: 'field', type: 'number', min: '1', max: '4096', value: '1', placeholder: '1' });
    const sugonGpusIn = h('input', { class: 'field', type: 'number', min: '0', max: '16', value: '0', placeholder: '0' });
    const sugonWallIn = h('input', { class: 'field', type: 'text', placeholder: 'HH:MM:SS' });
    const sugonWorkIn = h('input', { class: 'field', type: 'text', value: sugonMeta.remoteWorkDir || '', placeholder: '超算远端工作目录（留空用配置默认）' });
    const sugonDlIn = h('input', { class: 'field', type: 'text', placeholder: '超算远端产物路径（留空则不回传）' });
    const sugonOutIn = h('input', { class: 'field', type: 'text', value: '/mnt/nas/sugon-out', placeholder: '网关机保存目录，如：/mnt/nas/sugon-out' });

    const syncSugonProfileDefaults = () => {
      const pf = sugonProfiles.find((x) => x.id === sugonProfSel.value);
      if (!pf) return;
      if (pf.defaultPartition) sugonPartIn.value = pf.defaultPartition;
      if (pf.remoteWorkDir) sugonWorkIn.value = pf.remoteWorkDir;
    };
    sugonProfSel.addEventListener('change', syncSugonProfileDefaults);
    syncSugonProfileDefaults();

    const labelIn = h('input', { class: 'field', type: 'text', placeholder: '作业名称，如：CEM 扫频验证' });
    const cwdIn = h('input', { class: 'field', type: 'text', placeholder: '工作目录绝对路径（留空则用目标机主目录）' });
    const cmdIn = h('textarea', { class: 'field', rows: 3, placeholder: '要执行的完整命令，如：python3 solve.py --freq 10e9' });

    const localMachWrap = h('div', {}, h('label', { class: 'xnote-lbl', text: '目标算力机：' }), machSel);
    const localResRow = h('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:8px' },
      h('div', {}, h('label', { class: 'xnote-lbl', text: '资源类型：' }), resSel),
      h('div', {}, h('label', { class: 'xnote-lbl', text: '卡数 / NUMA 路数：' }), countIn)
    );
    const colabMaxConc = Number(colabMeta.maxConcurrent) >= 1 ? Number(colabMeta.maxConcurrent) : 4;
    const colabSection = h('div', {},
      h('div', { style: 'display:grid;grid-template-columns:1fr 2fr;gap:8px;align-items:end' },
        h('div', {}, h('label', { class: 'xnote-lbl', text: '首选 GPU：' }), colabGpuSel),
        h('div', {}, h('label', { class: 'xnote-lbl', text: '备选降级 GPU（留空单抢）：' }), colabFallbackIn)
      ),
      h('div', { style: 'display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;align-items:end' },
        h('div', {}, h('label', { class: 'xnote-lbl', text: '抢卡轮数 (0~3000)：' }), colabRetriesIn),
        h('div', {}, h('label', { class: 'xnote-lbl', text: '轮询步长 (秒)：' }), colabWaitIn),
        h('div', {}, h('label', { class: 'xnote-lbl', text: '余额红线 (CCU)：' }), minCcuIn)
      ),
      h('div', { style: 'display:grid;grid-template-columns:1fr 2fr;gap:8px;align-items:end' },
        h('div', {}, h('label', { class: 'xnote-lbl', text: '巡检提醒 (分钟)：', title: '到点不中断作业，仅唤醒节点或通知看板核查是否空跑' }), maxDurIn),
        h('div', {}, h('label', { class: 'xnote-lbl', text: '保活与同卡交接：' }), colabReuseSel)
      ),
      h('label', { style: 'display:flex;align-items:center;gap:6px;margin:4px 0;font-size:11px;cursor:pointer' },
        colabHighMemIn,
        h('span', { text: '高内存机型 (--high-mem，仅 T4 推荐；H100/A100/G4 勿勾)' })
      ),
      h('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:8px;align-items:end' },
        h('div', {}, h('label', { class: 'xnote-lbl', text: '远端下载路径 (可选)：' }), dlPathIn),
        h('div', {}, h('label', { class: 'xnote-lbl', text: '网关保存目录 (/mnt/nas/...)：' }), outDirIn)
      ),
      h('div', {
        class: 'inf-comp-muted',
        style: 'margin:4px 0',
        text: colabMeta.machine
          ? `Colab 网关机：${colabMeta.machine}（最多 ${colabMaxConc} 路不同型号并行 · 恒定步长轮询 · 同型号空闲卡直接交接）`
          : '提示：尚未检测到上报 colab-status 的网关机，提交后需等待网关机上线。',
      })
    );
    const sugonSection = h('div', {},
      h('div', { style: 'margin-bottom:4px' },
        h('label', { class: 'xnote-lbl', text: '超算中心与账号 (Profile)：' }), sugonProfSel
      ),
      h('div', { style: 'display:grid;grid-template-columns:2fr 1fr 1fr 1fr;gap:8px' },
        h('div', {}, h('label', { class: 'xnote-lbl', text: '队列分区 (Partition)：' }), sugonPartIn),
        h('div', {}, h('label', { class: 'xnote-lbl', text: '节点数：' }), sugonNodesIn),
        h('div', {}, h('label', { class: 'xnote-lbl', text: '核数 (ntasks)：' }), sugonTasksIn),
        h('div', {}, h('label', { class: 'xnote-lbl', text: 'GPU/DCU 卡数：' }), sugonGpusIn)
      ),
      h('div', { style: 'display:grid;grid-template-columns:1fr 2fr;gap:8px' },
        h('div', {}, h('label', { class: 'xnote-lbl', text: '巡检间隔' }), sugonWallIn),
        h('div', {}, h('label', { class: 'xnote-lbl', text: '超算远端工作目录 (可选)：' }), sugonWorkIn)
      ),
      h('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:8px' },
        h('div', {}, h('label', { class: 'xnote-lbl', text: '远端回传路径 (可选)：' }), sugonDlIn),
        h('div', {}, h('label', { class: 'xnote-lbl', text: 'NAS 保存目录 (如 /mnt/nas/...)：' }), sugonOutIn)
      ),
      h('div', { class: 'inf-comp-muted', text: '留空沿用网关配置。到时只提醒，不中断作业。' }),
      h('div', {
        class: 'inf-comp-muted',
        style: 'margin:4px 0',
        text: sugonMeta.machine
          ? `曙光网关机：${sugonMeta.machine}（模式：${sugonMeta.mode === 'openapi' ? 'OpenAPI v2' : 'SSH + Slurm'}）`
          : '提示：尚未检测到配置 ~/.config/ame-hpc/sugon.json 的网关机，详见 docs/sugon-hpc-guide.md。',
      })
    );

    const syncProviderMode = () => {
      const mode = provSel.value;
      const isLocal = mode === 'local-agent';
      localMachWrap.style.display = isLocal ? '' : 'none';
      localResRow.style.display = isLocal ? 'grid' : 'none';
      colabSection.style.display = mode === 'colab' ? '' : 'none';
      sugonSection.style.display = mode === 'sugon' ? '' : 'none';
    };
    provSel.addEventListener('change', syncProviderMode);
    syncProviderMode();

    const done = () => wrap.remove();
    const form = h('form', { class: 'dlgbox xnote-dlg', style: 'width:min(520px,92vw);max-height:88vh;display:flex;flex-direction:column', autocomplete: 'off' },
      h('div', { class: 'dlgt' }, h('span', { text: '远程提交计算作业（零 AI 监工）' }), h('button', { class: 'dlgx', type: 'button', text: '×', onclick: done })),
      h('div', { class: 'dlgb', style: 'overflow-y:auto' },
        h('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:8px;align-items:end' },
          h('div', {}, h('label', { class: 'xnote-lbl', text: '算力提供方 (Provider)：' }), provSel),
          h('div', {}, h('label', { class: 'xnote-lbl', text: '关联项目（结果自动回传）：' }), projSel)
        ),
        h('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:8px;align-items:end' },
          localMachWrap,
          h('div', {}, h('label', { class: 'xnote-lbl', text: '优先级：' }), prioSel)
        ),
        localResRow,
        colabSection,
        sugonSection,
        h('label', { class: 'xnote-lbl', text: '作业名称（Label）：' }), labelIn,
        h('label', { class: 'xnote-lbl', text: '工作目录（cwd）：' }), cwdIn,
        h('label', { class: 'xnote-lbl', text: '执行命令（Command）：' }), cmdIn,
        h('div', { class: 'dlga' },
          h('button', { class: 'btn', type: 'button', text: '取消', onclick: done }),
          h('button', { class: 'btn go', type: 'submit', text: '入队执行' })
        )
      )
    );
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const command = cmdIn.value.trim();
      const mode = provSel.value;
      if (!command) return;
      if (mode === 'local-agent' && !machSel.value) return;
      done();
      if (mode === 'colab') {
        const gpu = colabGpuSel.value || 'A100';
        const allowedGpus = new Set(['H100', 'A100', 'G4', 'L4', 'T4']);
        const fallbackGpus = colabFallbackIn.value
          .split(/[\s,;/]+/)
          .map((s) => s.trim().toUpperCase())
          .filter((g) => g && g !== gpu && allowedGpus.has(g));
        const reuseVal = colabReuseSel.value;
        await postQueue({
          op: 'submit',
          providerType: 'colab',
          machine: colabMeta.machine || '',
          projectId: projSel.value,
          resource: 'gpu',
          colabGpu: gpu,
          fallbackGpus,
          colabHighMem: Boolean(colabHighMemIn.checked),
          ...(reuseVal === 'true' ? { reuseSession: true } : reuseVal === 'false' ? { reuseSession: false } : {}),
          acquireRetries: Math.max(0, Math.min(3000, Math.trunc(Number(colabRetriesIn.value) || 0))),
          acquireWaitSec: Math.max(5, Math.min(300, Math.trunc(Number(colabWaitIn.value) || 30))),
          maxDurationMin: Number(maxDurIn.value) || 120,
          minBalanceCcu: minCcuIn.value !== '' ? Number(minCcuIn.value) : 15,
          downloadPath: dlPathIn.value.trim(),
          outputDir: outDirIn.value.trim(),
          priority: prioSel.value,
          label: labelIn.value.trim() || command.slice(0, 50),
          cwd: cwdIn.value.trim(),
          command,
        }, `已提交 Google Colab (${[gpu, ...fallbackGpus].join('→')}) 作业`);
      } else if (mode === 'sugon') {
        const gpus = Math.max(0, Number(sugonGpusIn.value) || 0);
        await postQueue({
          op: 'submit',
          providerType: 'sugon',
          sugonProfile: sugonProfSel.value || '',
          machine: sugonMeta.machine || '',
          projectId: projSel.value,
          resource: gpus > 0 ? 'gpu' : 'cpu',
          gpus,
          partition: sugonPartIn.value.trim(),
          nodes: Math.max(1, Number(sugonNodesIn.value) || 1),
          ntasks: Math.max(1, Number(sugonTasksIn.value) || 1),
          walltime: sugonWallIn.value.trim(),
          remoteWorkDir: sugonWorkIn.value.trim(),
          downloadPath: sugonDlIn.value.trim(),
          outputDir: sugonOutIn.value.trim(),
          priority: prioSel.value,
          label: labelIn.value.trim() || command.slice(0, 50),
          cwd: cwdIn.value.trim(),
          command,
        }, `已提交曙光超算作业 (${sugonPartIn.value.trim() || '默认分区'})`);
      } else {
        const rawCnt = countIn.value.trim();
        const cntVal = rawCnt.toLowerCase() === 'all' ? 'all' : (Number(rawCnt) || 1);
        await postQueue({
          op: 'submit',
          providerType: 'local-agent',
          machine: machSel.value,
          projectId: projSel.value,
          resource: resSel.value,
          ...(resSel.value === 'gpu' ? { gpus: cntVal } : { numa: cntVal }),
          priority: prioSel.value,
          label: labelIn.value.trim() || command.slice(0, 50),
          cwd: cwdIn.value.trim(),
          command,
        }, `已提交作业至 ${machSel.value}`);
      }
    });
    const wrap = h('div', { class: 'dlg' }, form);
    document.body.append(wrap);
  }

  function renderMachineCard(m) {
    const comp = m.compute || {};
    const gpus = Array.isArray(comp.gpus) ? comp.gpus : [];
    const gpuRows = gpus.length
      ? gpus.map((g) => {
          const pct = gpuPct(g);
          const statusTxt = g.managedBy ? `作业 ${g.managedBy}` : g.busy ? '外部占用' : '空闲';
          const cls = g.managedBy ? 'warn' : g.busy ? 'err' : '';
          const memTxt = g.memTotalMiB ? `${Math.round(g.memUsedMiB)}/${Math.round(g.memTotalMiB)} MiB` : `${g.utilPct || 0}%`;
          return h('div', { class: 'inf-comp-gpu' },
            h('span', { class: 'inf-comp-glbl', text: `GPU${g.index}${g.numaNode != null ? ` (N${g.numaNode})` : ''}` }),
            h('div', { class: 'inf-meter' }, h('i', { class: cls, style: `width:${pct}%` })),
            h('span', { class: 'inf-comp-gval', text: `${memTxt} · ${statusTxt}` })
          );
        })
      : [h('div', { class: 'inf-comp-muted', text: '无独立 NVIDIA GPU（仅 CPU 槽位）' })];

    const dirs = Array.isArray(m.computeDirs) ? m.computeDirs.slice(0, 4) : [];
    const isFocused = focusedMachine && m.machine === focusedMachine;
    return h('div', {
      class: `inf-comp-card pick${m.online ? '' : ' off'}${isFocused ? ' sel' : ''}`,
      dataset: { machine: m.machine },
      title: isFocused ? '再点一次显示全部机器的作业' : '点击只看这台机器上的作业',
      onclick: (e) => pickCard(e, () => { focusedMachine = isFocused ? '' : m.machine; selectedJobId = ''; missingJob = ''; render(); }),
    },
      h('div', { class: 'inf-comp-card-hd' },
        h('span', { class: `inf-dot ${m.online ? 'on' : ''}` }),
        h('b', { text: m.machine }),
        h('span', { class: 'inf-comp-tag', text: m.role || (comp.hasGpu ? 'GPU 算力机' : '计算节点') }),
        m.hpcExcluded ? h('span', { class: 'inf-comp-tag excl', text: '不用于 HPC' }) : null,
        h('span', { style: 'margin-left:auto;font-size:10px;color:var(--muted)', text: `运行 ${comp.runningCount || 0} / 排队 ${comp.queuedCount || 0}` }),
        h('button', { class: 'btn', type: 'button', style: 'padding:1px 6px;font-size:10px', text: '画像', onclick: () => openProfileDialog(m) }),
        m.online && m.control && !m.hpcExcluded
          ? h('button', { class: 'btn', type: 'button', style: 'padding:1px 6px;font-size:10px', text: '投作业', onclick: () => openSubmitDialog(m.machine) })
          : null
      ),
      ...gpuRows,
      h('div', { class: 'inf-comp-meta' },
        h('span', { text: `CPU: ${comp.cpuCount || '—'} 核 / ${comp.numaCount || 1} NUMA${comp.cpuBusy ? ' (忙)' : ''}` }),
        m.hardware ? h('span', { text: `硬件配置: ${m.hardware}` }) : null,
        m.software ? h('span', { class: 'inf-comp-sw', text: `软件基建: ${m.software}` }) : null,
        m.note ? h('span', { class: 'inf-comp-muted', text: m.note }) : null
      ),
      dirs.length
        ? h('div', { class: 'inf-comp-dirs' },
            ...dirs.map((d) => h('span', { class: 'inf-comp-dir', text: `${d.path}${d.gitBranch ? ` [${d.gitBranch}]` : ''}` }))
          )
        : null
    );
  }

  function copyText(txt, what) {
    const done = () => say(`已复制${what}`);
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(txt).then(done, () => say('复制失败，请直接选中文字复制'));
    else say('这个页面不能直接写剪贴板，请直接选中文字复制');
  }

  function toggleJob(id) {
    selectedJobId = selectedJobId === id ? '' : id;
    missingJob = '';
    render();
  }

  // everything the queue kept about one job (the tail is the last 2000 characters the runner reported)
  function jobDetail(j) {
    const kv = (k, v, mono) => (v === undefined || v === null || v === '' ? null : [h('dt', { text: k }), h('dd', { class: mono ? 'mono' : '', text: String(v) })]);
    const alloc = j.resource === 'gpu' ? (j.assignedGpus || []).join(',') : (j.assignedNuma || []).join(',');
    const proj = j.projectId ? projects.find((p) => p.id === j.projectId) : null;
    const rows = [
      kv('作业 ID', j.id, true),
      kv('状态', `${STATUS_TXT[j.status] || j.status}${j.exitCode != null ? ` · 退出码 ${j.exitCode}` : ''}${j.heartbeatLost ? ' · 心跳丢失' : ''}`),
      kv('结果说明', j.reason),
      kv('等待原因', isActive(j) ? j.waitReason : ''),
      kv('算力', `${PROVIDER_TXT[j.providerType] || j.providerType || '本地算力机'} · ${slotText(j)}`),
      kv(isCloudJob(j) ? '网关机' : '机器', j.machine),
      kv('批次', j.batchId),
      kv('关联项目', j.projectId ? `${proj ? proj.name + ' ' : ''}(${j.projectId})${j.nodeId ? ' · 节点 ' + j.nodeId : ''}` : ''),
      kv('提交时间', j.createdAt ? mdhm(j.createdAt) : ''),
      kv('开始时间', j.startedAt ? mdhm(j.startedAt) : ''),
      kv('结束时间', j.endedAt ? mdhm(j.endedAt) : ''),
      kv('耗时', jobDur(j)),
      kv('Slurm 作业号', j.slurmJobId ? `${j.slurmJobId}${j.sugonProfile ? ' @ ' + j.sugonProfile : ''}` : '', true),
      kv('资源分配', alloc ? `${j.resource === 'gpu' ? 'GPU' : 'NUMA'} ${alloc}${j.assignedPhysicalCpus ? ` · ${j.assignedPhysicalCpus} 物理核` : ''}` : ''),
      kv('内存', j.memGiB || j.memPeakGiB ? `申报 ${j.memGiB || '—'} GiB · 峰值 ${j.memPeakGiB || '—'} GiB` : ''),
      kv('工作目录', j.cwd, true),
      kv('远端目录', j.remoteWorkDir, true),
      kv('回传路径', j.downloadPath, true),
      kv('产物目录', j.outputDir, true),
      kv('命令', j.command, true),
    ].filter(Boolean).flat();
    const btn = (text, onclick, title) => h('button', { class: 'btn', type: 'button', text, title, onclick });
    return h('div', { class: 'inf-comp-detail' },
      h('dl', {}, ...rows),
      h('div', { class: 'inf-comp-detail-hd' },
        h('b', { text: j.tail ? '日志尾部（队列只保存最后 2000 字）' : '没有记录到日志输出' }),
        h('span', { class: 'inf-comp-detail-acts' },
          btn('复制作业 ID', () => copyText(j.id, '作业 ID')),
          j.tail ? btn('复制日志', () => copyText(j.tail, '日志尾部')) : null,
          j.projectId ? btn('↗ 项目', () => { location.hash = '#proj=' + encodeURIComponent(j.projectId); }, `打开关联项目 ${j.projectId}（黑板上有负责节点的处置记录）`) : null)),
      j.tail ? h('pre', { class: 'inf-comp-tail full', text: j.tail }) : null,
      j.status === 'failed'
        ? h('div', { class: 'inf-comp-muted', text: j.providerType === 'sugon'
          ? '更完整的日志：用 hpc_logs（入口 + Slurm 作业号）读取 stdout/stderr。'
          : j.providerType === 'colab' ? '更完整的日志：产物目录下的 job.log（失败时也会抢救下载并写 _INCOMPLETE.json）。'
            : '更完整的日志：作业自己写在工作目录下的日志文件。' })
        : null
    );
  }

  function historyTable(list) {
    if (!list.length) return h('div', { class: 'inf-comp-muted', text: '没有符合条件的历史作业' });
    const rows = [];
    for (const j of list) {
      const sel = j.id === selectedJobId;
      const where = isCloudJob(j) ? slotText(j) : `${j.machine} · ${slotText(j)}`;
      rows.push(h('tr', { class: `${j.status}${sel ? ' sel' : ''}`, dataset: { job: j.id }, title: sel ? '再点一次收起' : '点击展开完整记录',
        onclick: (e) => pickCard(e, () => toggleJob(j.id)) },
        h('td', { class: 'mono', text: shortTime(j.endedAt || j.createdAt), title: mdhm(j.endedAt || j.createdAt) }),
        h('td', {}, h('span', { class: `inf-comp-badge ${j.status}`, text: STATUS_TXT[j.status] || j.status })),
        h('td', { class: 'name', text: j.label || j.id, title: j.label || j.id }),
        h('td', { class: 'where', text: where, title: where }),
        h('td', { class: 'mono', text: j.exitCode != null ? String(j.exitCode) : '—' }),
        h('td', { class: 'mono', text: jobDur(j) }),
        h('td', { class: 'why', text: j.reason || '', title: j.reason || '' })));
      if (sel) rows.push(h('tr', { class: 'detail' }, h('td', { colspan: '7' }, jobDetail(j))));
    }
    return h('table', { class: 'inf-comp-hist' },
      h('thead', {}, h('tr', {}, ...['结束时间', '状态', '作业', '机器 / 平台', '退出码', '耗时', '结果说明'].map((t) => h('th', { text: t })))),
      h('tbody', {}, ...rows));
  }

  function renderJobRow(j, isActive) {
    const slotTxt = slotText(j);
    const prioCls = j.priority === 'urgent' ? ' err' : '';
    const dur = jobDur(j);
    const sel = j.id === selectedJobId;
    return h('div', { class: `inf-comp-job ${j.status}${sel ? ' sel' : ''}`, dataset: { job: j.id }, title: sel ? '再点一次收起' : '点击展开完整记录',
      onclick: (e) => pickCard(e, () => toggleJob(j.id)) },
      h('div', { class: 'inf-comp-job-hd' },
        h('span', { class: `inf-comp-badge ${j.status}`, text: j.status.toUpperCase() }),
        h('span', { class: `inf-comp-badge${prioCls}`, text: j.priority || 'normal' }),
        h('b', { text: j.label || j.id }),
        h('span', { class: 'inf-comp-muted', text: `${j.machine} · ${slotTxt} · ${dur}` }),
        h('div', { style: 'margin-left:auto;display:flex;gap:4px' },
          j.projectId
            ? h('button', {
                class: 'btn',
                type: 'button',
                style: 'padding:1px 6px;font-size:10px',
                title: `跳转到关联协同项目 ${j.projectId}`,
                text: '↗ 项目',
                onclick: () => { location.hash = '#proj=' + encodeURIComponent(j.projectId); },
              })
            : null,
          j.status === 'queued' && j.priority !== 'urgent'
            ? h('button', { class: 'btn', type: 'button', style: 'padding:1px 6px;font-size:10px', text: '置顶', onclick: () => postQueue({ op: 'prioritize', jobId: j.id, priority: 'urgent' }, `已置顶 ${j.label}`) })
            : null,
          isActive
            ? h('button', {
                class: 'btn',
                type: 'button',
                style: 'padding:1px 6px;font-size:10px',
                text: j.status === 'running' ? '中止' : '取消',
                onclick: async () => {
                  if (await confirmBox(`确定${j.status === 'running' ? '中止' : '取消'}作业「${j.label}」吗？`)) {
                    await postQueue({ op: 'cancel', jobId: j.id }, `已取消作业 ${j.label}`);
                  }
                },
              })
            : null
        )
      ),
      j.command && !sel ? h('div', { class: 'inf-comp-cmd', text: `${j.cwd ? `[${j.cwd}] ` : ''}${j.command}` }) : null,
      j.waitReason ? h('div', { class: 'inf-comp-muted', text: `等待原因: ${j.waitReason}` }) : null,
      j.reason && !sel ? h('div', { class: 'inf-comp-muted', text: `结果说明: ${j.reason}${j.exitCode != null ? ` (exit ${j.exitCode})` : ''}` }) : null,
      j.tail && !sel ? h('pre', { class: 'inf-comp-tail', text: j.tail.slice(-400) }) : null,
      sel ? jobDetail(j) : null
    );
  }

  const KNOWN_SCNET_HOSTS = {
    'hfeshell.nscc-hf.cn': { port: 65062, region: '合肥', code: 'hf' },
    'harbin01.hpccube.com': { port: 65081, region: '哈尔滨', code: 'hrb' },
    'eshell111.hpccube.com': { port: 65082, region: '西安', code: 'xa' },
    'cancon.hpccube.com': { port: 65023, region: '昆山', code: 'ks' },
    'wuzh02.hpccube.com': { port: 65091, region: '乌镇', code: 'wuzh' },
    'xh5.hpccube.com': { port: 65061, region: '雄衡', code: 'xh5' },
    'tycs2.hpccube.com': { port: 65141, region: '太原', code: 'ty' },
  };

  function calcKeyDaysLeft(pf) {
    if (!pf) return null;
    if (pf.keyDaysLeft != null && Number.isFinite(Number(pf.keyDaysLeft))) return Number(pf.keyDaysLeft);
    if (!pf.keyExpireAt) return null;
    const ms = Date.parse(String(pf.keyExpireAt).replace(' ', 'T'));
    if (!Number.isFinite(ms)) return null;
    return Math.round(((ms - Date.now()) / 86400e3) * 10) / 10;
  }

  function isSugonKeyExpired(pf) {
    if (!pf) return false;
    if (pf.keyExpired === true) return true;
    const days = calcKeyDaysLeft(pf);
    return days !== null && days <= 0;
  }

  function isSugonAuthFailed(pf) {
    if (!pf) return false;
    if (pf.keyAuthFailed === true) return true;
    return pf.available === false && /Permission denied|publickey|Authentication failed/i.test(String(pf.error || ''));
  }

  function formatSugonProfileOpt(pf) {
    const base = pf.label || pf.id || '未命名入口';
    const dateShort = pf.keyExpireAt ? String(pf.keyExpireAt).slice(0, 10) : '';
    const days = calcKeyDaysLeft(pf);
    if (isSugonKeyExpired(pf)) {
      return `${base} [已过期${dateShort ? ` · ${dateShort}` : ''}]`;
    }
    if (isSugonAuthFailed(pf)) {
      return `${base} [已过期/认证失败${dateShort ? ` · ${dateShort}` : ''}]`;
    }
    if (pf.keyExpiringSoon || (days !== null && days <= 7)) {
      return `${base} [剩 ${days != null ? days : '?'} 天]`;
    }
    const offTag = pf.available === false ? ' [离线]' : '';
    return `${base}${dateShort ? ` (${dateShort})` : ''}${offTag}`;
  }

  function openSugonKeyDialog(sugonMeta = {}, initialMode = 'update') {
    const profs = Array.isArray(sugonMeta.profiles) ? sugonMeta.profiles : [];
    let mode = initialMode === 'add' || !profs.length ? 'add' : 'update';

    const tabUpdateBtn = h('button', { class: 'btn', type: 'button', text: '更新已有密钥' });
    const tabAddBtn = h('button', { class: 'btn', type: 'button', text: '+ 添加新密钥' });
    const titleSpan = h('span', { text: '曙光超算 SSH 密钥管理' });

    // --- Update existing profile section ---
    const profSel = h('select', { class: 'field' },
      ...(profs.length
        ? profs.map((pf) => h('option', { value: pf.id, text: formatSugonProfileOpt(pf) }))
        : [h('option', { value: '', text: '暂无已配置入口，请切换到「+ 添加新密钥」' })])
    );
    const priorityPick = profs.find(isSugonKeyExpired)
      || profs.find(isSugonAuthFailed)
      || profs.find((x) => x.keyExpiringSoon)
      || profs.find((x) => x.available === false);
    if (priorityPick) profSel.value = priorityPick.id;

    const selStatus = h('div', { class: 'inf-comp-muted', style: 'margin:4px 0 6px' });
    function updateSelStatus() {
      const pf = profs.find((x) => x.id === profSel.value);
      if (!pf) {
        selStatus.style.color = '';
        selStatus.textContent = '当前尚未配置超算入口，请点击上方「+ 添加新密钥」。';
        return;
      }
      const days = calcKeyDaysLeft(pf);
      if (isSugonKeyExpired(pf)) {
        selStatus.style.color = '#b91c1c';
        selStatus.textContent = `状态：已过期（到期时间：${pf.keyExpireAt || '未知'}），请上传新私钥替换。`;
      } else if (isSugonAuthFailed(pf)) {
        selStatus.style.color = '#b91c1c';
        selStatus.textContent = `状态：SSH 密钥认证失败（疑似已过期或被吊销）${pf.error ? ` — ${pf.error}` : ''}`;
      } else if (pf.keyExpiringSoon || (days !== null && days <= 7)) {
        selStatus.style.color = '#b45309';
        selStatus.textContent = `状态：密钥即将到期（剩 ${days != null ? days : '?'} 天，到期时间：${pf.keyExpireAt || '未知'}）。`;
      } else if (pf.available === false) {
        selStatus.style.color = '#b45309';
        selStatus.textContent = `状态：探测离线（到期时间：${pf.keyExpireAt || '未记录'}）${pf.error ? ` — ${pf.error}` : ''}`;
      } else {
        selStatus.style.color = '';
        selStatus.textContent = `状态：在线 · 密钥到期时间：${pf.keyExpireAt || '未记录'}${days !== null ? `（剩 ${days} 天）` : ''}`;
      }
    }
    profSel.addEventListener('change', updateSelStatus);
    updateSelStatus();

    let updKeyText = '';
    let updKeyName = '';
    const updFileIn = h('input', { class: 'field', type: 'file', accept: '.txt,.pem,.key,*/*' });
    const updExpireIn = h('input', { class: 'field', type: 'text', placeholder: '自动从文件名解析，如 2027-02-24 20:35:21' });
    const rfTokIn = h('input', { class: 'field', type: 'text', placeholder: '可选：更新 rayfile-c 的 -w 快传令牌（留空不变）' });
    const updFileHint = h('div', { class: 'inf-comp-muted', style: 'margin:4px 0', text: '请选择从 SCNet 控制台 E-Shell 下载的 *_rsa.txt 私钥文件（直传网关机 0600 落盘并自动实测连通性）。' });

    updFileIn.addEventListener('change', async () => {
      const f = updFileIn.files && updFileIn.files[0];
      if (!f) { updKeyText = ''; updKeyName = ''; return; }
      updKeyName = f.name || '';
      try {
        updKeyText = await f.text();
        const m = /RsaKeyExpireTime_(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})/i.exec(updKeyName);
        if (m) updExpireIn.value = `${m[1]} ${m[2]}:${m[3]}:${m[4]}`;
        updFileHint.textContent = `已载入：${updKeyName}（${updKeyText.length} 字节）`;
      } catch {
        updKeyText = '';
        updFileHint.textContent = '读取文件失败，请重试';
      }
    });

    const updateSection = h('div', {},
      h('label', { class: 'xnote-lbl', text: '目标超算入口 (Profile)：' }), profSel,
      selStatus,
      h('label', { class: 'xnote-lbl', text: '选择新的 *_rsa.txt 私钥文件：' }), updFileIn,
      updFileHint,
      h('label', { class: 'xnote-lbl', text: '密钥到期时间（自动解析，可手改）：' }), updExpireIn,
      h('label', { class: 'xnote-lbl', text: '更新快传 -w 令牌（可选）：' }), rfTokIn
    );

    // --- Add new profile section ---
    let addKeyText = '';
    let addKeyName = '';
    const addFileIn = h('input', { class: 'field', type: 'file', accept: '.txt,.pem,.key,*/*' });
    const addFileHint = h('div', { class: 'inf-comp-muted', style: 'margin:4px 0', text: '选择 SCNet 下载的 *_rsa.txt 私钥后，会自动从文件名解析账号、主机、端口、区域与到期时间。' });
    const addLabelIn = h('input', { class: 'field', type: 'text', placeholder: '如：合肥 · huatan' });
    const addRegionIn = h('input', { class: 'field', type: 'text', placeholder: '如：合肥 / 西安 / 昆山' });
    const addAccountIn = h('input', { class: 'field', type: 'text', placeholder: 'SSH 用户名，如 huatan / acc143g266' });
    const addHostIn = h('input', { class: 'field', type: 'text', placeholder: '如 hfeshell.nscc-hf.cn' });
    const addPortIn = h('input', { class: 'field', type: 'number', value: '22', min: '1', max: '65535', placeholder: '如 65062' });
    const addExpireIn = h('input', { class: 'field', type: 'text', placeholder: '自动解析，如 2027-02-24 20:35:21' });
    const addIdIn = h('input', { class: 'field', type: 'text', placeholder: '唯一英文 ID，如 hf-huatan' });
    const addSshHostIn = h('input', { class: 'field', type: 'text', placeholder: 'SSH 别名，如 scnet-huatan-hf' });
    const addPartIn = h('input', { class: 'field', type: 'text', placeholder: '留空则在验证连通时自动探测' });
    const addWorkDirIn = h('input', { class: 'field', type: 'text', value: '~/ame-jobs', placeholder: '如 ~/ame-jobs' });

    function uniqueValue(base, existingSet) {
      if (!existingSet.has(base)) return base;
      for (let i = 2; i < 100; i++) {
        const cand = `${base}-${i}`;
        if (!existingSet.has(cand)) return cand;
      }
      return `${base}-${Date.now().toString().slice(-4)}`;
    }

    addFileIn.addEventListener('change', async () => {
      const f = addFileIn.files && addFileIn.files[0];
      if (!f) { addKeyText = ''; addKeyName = ''; return; }
      addKeyName = f.name || '';
      try {
        addKeyText = await f.text();
        const mExp = /RsaKeyExpireTime_(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})/i.exec(addKeyName);
        if (mExp) addExpireIn.value = `${mExp[1]} ${mExp[2]}:${mExp[3]}:${mExp[4]}`;
        const mFull = /^([A-Za-z0-9._-]+)_([A-Za-z0-9.-]+\.[A-Za-z]{2,})_RsaKeyExpireTime_/i.exec(addKeyName);
        let hintExtra = '';
        if (mFull) {
          const acc = mFull[1];
          const hName = mFull[2];
          const known = KNOWN_SCNET_HOSTS[hName.toLowerCase()];
          const existingIds = new Set(profs.map((x) => x.id));
          const existingHosts = new Set(profs.map((x) => x.host));
          if (!addAccountIn.value.trim()) addAccountIn.value = acc;
          if (!addHostIn.value.trim()) addHostIn.value = hName;
          const code = known ? known.code : hName.split('.')[0].toLowerCase().replace(/[^a-z0-9]+/g, '');
          const reg = known ? known.region : '';
          if (known) {
            addPortIn.value = String(known.port);
            if (!addRegionIn.value.trim()) addRegionIn.value = reg;
          }
          if (!addLabelIn.value.trim()) addLabelIn.value = reg ? `${reg} · ${acc}` : `${code} · ${acc}`;
          const accShort = acc === 'acc143g266' ? 'acc' : acc.toLowerCase().replace(/[^a-z0-9]+/g, '');
          if (!addIdIn.value.trim()) addIdIn.value = uniqueValue(`${code}-${accShort}`, existingIds);
          if (!addSshHostIn.value.trim()) addSshHostIn.value = uniqueValue(`scnet-${accShort}-${code}`, existingHosts);
          hintExtra = known
            ? `（已识别 ${known.region} 中心，端口 ${known.port}）`
            : '（已解析用户名与主机，请核对 SSH 端口）';
        }
        addFileHint.textContent = `已载入：${addKeyName}（${addKeyText.length} 字节）${hintExtra}`;
      } catch {
        addKeyText = '';
        addFileHint.textContent = '读取文件失败，请重试';
      }
    });

    const twoCol = (l1, el1, l2, el2) => h('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:6px' },
      h('div', {}, h('label', { class: 'xnote-lbl', text: l1 }), el1),
      h('div', {}, h('label', { class: 'xnote-lbl', text: l2 }), el2)
    );

    const addSection = h('div', {},
      h('label', { class: 'xnote-lbl', text: '选择新的 *_rsa.txt 私钥文件（必填）：' }), addFileIn,
      addFileHint,
      twoCol('SSH 用户名（必填）：', addAccountIn, 'SSH 主机地址（必填）：', addHostIn),
      twoCol('SSH 端口：', addPortIn, '密钥到期时间：', addExpireIn),
      twoCol('显示名称：', addLabelIn, '所属区域：', addRegionIn),
      twoCol('入口 ID（英文唯一）：', addIdIn, 'SSH Host 别名：', addSshHostIn),
      twoCol('默认分区（可选）：', addPartIn, '远端工作目录：', addWorkDirIn)
    );

    const submitBtn = h('button', { class: 'btn go', type: 'submit', text: '上传并验证连通' });

    function applyMode(nextMode) {
      mode = nextMode;
      const isAdd = mode === 'add';
      updateSection.style.display = isAdd ? 'none' : '';
      addSection.style.display = isAdd ? '' : 'none';
      tabUpdateBtn.className = isAdd ? 'btn' : 'btn go';
      tabAddBtn.className = isAdd ? 'btn go' : 'btn';
      titleSpan.textContent = isAdd ? '添加新的曙光超算 SSH 密钥 / 入口' : '更新曙光超算 SSH 私钥 / 快传令牌';
      submitBtn.textContent = isAdd ? '添加并验证连通' : '上传并验证连通';
    }
    tabUpdateBtn.onclick = () => applyMode('update');
    tabAddBtn.onclick = () => applyMode('add');

    const done = () => wrap.remove();
    const form = h('form', { class: 'dlgbox xnote-dlg', style: 'max-width:520px', autocomplete: 'off' },
      h('div', { class: 'dlgt' }, titleSpan, h('button', { class: 'dlgx', type: 'button', text: '×', onclick: done })),
      h('div', { class: 'dlgb' },
        h('div', { style: 'display:flex;gap:6px;margin-bottom:8px' }, tabUpdateBtn, tabAddBtn),
        updateSection,
        addSection,
        h('div', { class: 'dlga' },
          h('button', { class: 'btn', type: 'button', text: '取消', onclick: done }),
          submitBtn
        )
      )
    );
    applyMode(mode);

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (mode === 'update') {
        if (!profSel.value) {
          say('当前无已有入口可更新，请切到「+ 添加新密钥」');
          return;
        }
        if (!updKeyText.trim() && !rfTokIn.value.trim()) {
          say('请先选择私钥文件或填写新的快传令牌');
          return;
        }
        submitBtn.disabled = true;
        submitBtn.textContent = '上传并验证中...';
        const r = await net.post('/api/mesh/sugon/update-key', {
          profileId: profSel.value,
          keyContent: updKeyText,
          keyFileName: updKeyName,
          keyExpireAt: updExpireIn.value.trim(),
          rayfileToken: rfTokIn.value.trim(),
        });
        if (r && r.ok) {
          done();
          say(r.msg || '已更新并验证通过');
          await refresh();
        } else {
          submitBtn.disabled = false;
          submitBtn.textContent = '上传并验证连通';
          say((r && r.msg) || '更新密钥失败');
        }
        return;
      }

      if (!addKeyText.trim()) {
        say('请先选择新的 PEM 私钥文件');
        return;
      }
      if (!addAccountIn.value.trim() || !addHostIn.value.trim()) {
        say('请填写 SSH 用户名和主机地址');
        return;
      }
      submitBtn.disabled = true;
      submitBtn.textContent = '添加并验证中...';
      const r = await net.post('/api/mesh/sugon/add-profile', {
        id: addIdIn.value.trim(),
        label: addLabelIn.value.trim(),
        region: addRegionIn.value.trim(),
        account: addAccountIn.value.trim(),
        hostName: addHostIn.value.trim(),
        port: Number(addPortIn.value) || 22,
        sshHost: addSshHostIn.value.trim(),
        defaultPartition: addPartIn.value.trim(),
        remoteWorkDir: addWorkDirIn.value.trim() || '~/ame-jobs',
        keyContent: addKeyText,
        keyFileName: addKeyName,
        keyExpireAt: addExpireIn.value.trim(),
      });
      if (r && r.ok) {
        done();
        say(r.msg || '已添加超算入口并验证通过');
        await refresh();
      } else {
        submitBtn.disabled = false;
        submitBtn.textContent = '添加并验证连通';
        say((r && r.msg) || '添加密钥失败');
        if (r && r.added) await refresh();
      }
    });
    const wrap = h('div', { class: 'dlg' }, form);
    document.body.append(wrap);
  }

  function formatRayfileOpt(pf) {
    const base = pf.label || pf.id || '未命名入口';
    const rf = pf.rayfileSummary;
    if (pf.hasRayfile && rf) {
      const exp = rf.expireAt ? ` · 至 ${String(rf.expireAt).slice(0, 10)}` : '';
      return `${base} [已配快传 · ${rf.shareRoot}${exp}]`;
    }
    if (pf.hasRayfile) return `${base} [已配快传]`;
    return `${base} [未配置]`;
  }

  function openSugonRayfileDialog(sugonMeta = {}) {
    const profs = Array.isArray(sugonMeta.profiles) ? sugonMeta.profiles : [];
    const profSel = h('select', { class: 'field' },
      ...(profs.length
        ? profs.map((pf) => h('option', { value: pf.id, text: formatRayfileOpt(pf) }))
        : [h('option', { value: '', text: '暂无超算入口' })])
    );
    const unconfFirst = profs.find((x) => !x.hasRayfile);
    if (unconfFirst) profSel.value = unconfFirst.id;

    let mode = 'share';
    const tabShareBtn = h('button', { class: 'btn go', type: 'button', text: '粘贴分享链接（推荐）' });
    const tabManualBtn = h('button', { class: 'btn', type: 'button', text: '手动填写参数' });
    const curStatus = h('div', { class: 'inf-comp-muted', style: 'margin:4px 0 6px' });

    const shareRawIn = h('textarea', {
      class: 'field',
      rows: 3,
      placeholder: '直接粘贴 SCNet 文件管理复制的整段分享文字，如：\nhttps://xh4.hpccube.com:65014/efile/s/w/YWNjMTQzZzI2Ng==_xxx&（密码：RsvU）',
    });
    const shareCodeIn = h('input', { class: 'field', type: 'text', placeholder: '自动从链接提取，也可手动填写 4 位提取码' });
    const shareHint = h('div', { class: 'inf-comp-muted', style: 'margin:4px 0', text: '保存时会自动校验提取码、换取快传令牌并实测 rayfile-c 连通性；令牌过期后会自动用分享链接续签。' });

    shareRawIn.addEventListener('input', () => {
      const txt = shareRawIn.value.trim();
      if (!txt) return;
      const mPwd = /[?&](?:pwd|code|shareCode)=([A-Za-z0-9]+)/i.exec(txt)
        || /(?:密码|提取码)[：:\s]*([A-Za-z0-9]{2,16})/.exec(txt);
      if (mPwd && !shareCodeIn.value.trim()) shareCodeIn.value = mPwd[1];
      const mUrl = /https?:\/\/([A-Za-z0-9.-]+(?::\d+)?)\/efile\/(?:s\/w\/|#\/share\/)([A-Za-z0-9=_%+-]+)/i.exec(txt);
      shareHint.textContent = mUrl
        ? `已识别分享主机：${mUrl[1]}${shareCodeIn.value.trim() ? ` · 提取码：${shareCodeIn.value.trim()}` : '（如设置了密码请填写提取码）'}`
        : '未识别到标准 E-File 分享链接（格式应含 /efile/s/w/ 或 /efile/#/share/）';
    });

    const hostIn = h('input', { class: 'field', type: 'text', placeholder: '如 harbin02.hpccube.com' });
    const portIn = h('input', { class: 'field', type: 'number', value: '65012', min: '1', max: '65535' });
    const userIn = h('input', { class: 'field', type: 'text', placeholder: '如 acc143g266' });
    const tokIn = h('input', { class: 'field', type: 'text', placeholder: '快传 -w 令牌（已有配置留空则保持不变）' });
    const shareRootIn = h('input', { class: 'field', type: 'text', placeholder: '如 /TangYC 或 /TYC' });
    const remoteRootIn = h('input', { class: 'field', type: 'text', placeholder: '如 /public/home/acc143g266/TangYC' });
    const expIn = h('input', { class: 'field', type: 'text', placeholder: '可选，如 2028-05-10 21:43:10' });

    const twoCol = (l1, el1, l2, el2) => h('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:6px' },
      h('div', {}, h('label', { class: 'xnote-lbl', text: l1 }), el1),
      h('div', {}, h('label', { class: 'xnote-lbl', text: l2 }), el2)
    );

    const shareSection = h('div', {},
      h('label', { class: 'xnote-lbl', text: 'SCNet E-File 分享链接（支持粘贴整段文字）：' }), shareRawIn,
      h('label', { class: 'xnote-lbl', text: '提取码 / 密码（自动识别，可手改）：' }), shareCodeIn,
      shareHint
    );

    const manualSection = h('div', {},
      twoCol('快传主机 (-a)：', hostIn, 'UDP 端口 (-P)：', portIn),
      twoCol('用户名 (-u)：', userIn, '到期时间（可选）：', expIn),
      h('label', { class: 'xnote-lbl', text: '快传令牌 (-w)：' }), tokIn,
      twoCol('共享根路径 (-s)：', shareRootIn, '超算绝对路径：', remoteRootIn)
    );

    const clearBtn = h('button', { class: 'btn', type: 'button', text: '清空快传' });
    const submitBtn = h('button', { class: 'btn go', type: 'submit', text: '解析并保存验证' });

    function syncSelected() {
      const pf = profs.find((x) => x.id === profSel.value);
      const rf = pf && pf.rayfileSummary;
      if (!pf) {
        curStatus.textContent = '当前没有可配置的超算入口。';
        clearBtn.style.display = 'none';
        return;
      }
      if (pf.hasRayfile && rf) {
        curStatus.style.color = '#15803d';
        curStatus.textContent = `当前快传：${rf.host}:${rf.port} · ${rf.shareRoot} → ${rf.remoteRoot}${rf.expireAt ? ` · 有效期至 ${rf.expireAt}` : ''}${rf.shareUrl ? '（支持分享链接自动续签）' : ''}`;
        hostIn.value = rf.host || '';
        portIn.value = String(rf.port || 65012);
        userIn.value = rf.user || pf.account || '';
        shareRootIn.value = rf.shareRoot || '';
        remoteRootIn.value = rf.remoteRoot || '';
        expIn.value = rf.expireAt || '';
        if (rf.shareUrl) shareRawIn.value = rf.shareUrl;
        else shareRawIn.value = '';
        clearBtn.style.display = '';
      } else if (pf.hasRayfile) {
        curStatus.style.color = '#15803d';
        curStatus.textContent = '当前状态：已配置快传（网关机刷新后可显示完整路径摘要）。';
        clearBtn.style.display = '';
      } else {
        curStatus.style.color = '';
        curStatus.textContent = '当前状态：未配置快传（大文件回传默认走 SSH rsync）。';
        hostIn.value = '';
        portIn.value = '65012';
        userIn.value = pf.account || '';
        shareRootIn.value = '';
        remoteRootIn.value = '';
        expIn.value = '';
        shareRawIn.value = '';
        clearBtn.style.display = 'none';
      }
      shareCodeIn.value = '';
      tokIn.value = '';
    }
    profSel.addEventListener('change', syncSelected);
    syncSelected();

    function applyMode(next) {
      mode = next;
      const isShare = mode === 'share';
      shareSection.style.display = isShare ? '' : 'none';
      manualSection.style.display = isShare ? 'none' : '';
      tabShareBtn.className = isShare ? 'btn go' : 'btn';
      tabManualBtn.className = isShare ? 'btn' : 'btn go';
      submitBtn.textContent = isShare ? '解析并保存验证' : '保存并验证快传';
    }
    tabShareBtn.onclick = () => applyMode('share');
    tabManualBtn.onclick = () => applyMode('manual');

    const done = () => wrap.remove();
    clearBtn.onclick = async () => {
      if (!profSel.value) return;
      if (!await confirmBox(`确定清空「${profSel.value}」的快传配置吗？清空后将退回 SSH 传输。`)) return;
      clearBtn.disabled = true;
      const r = await net.post('/api/mesh/sugon/update-rayfile', { profileId: profSel.value, action: 'clear' });
      if (r && r.ok) {
        done();
        say(r.msg || '已清空快传配置');
        await refresh();
      } else {
        clearBtn.disabled = false;
        say((r && r.msg) || '清空快传失败');
      }
    };

    const form = h('form', { class: 'dlgbox xnote-dlg', style: 'max-width:540px', autocomplete: 'off' },
      h('div', { class: 'dlgt' }, h('span', { text: '曙光超算高速回传 (rayfile-c) 管理' }), h('button', { class: 'dlgx', type: 'button', text: '×', onclick: done })),
      h('div', { class: 'dlgb' },
        h('label', { class: 'xnote-lbl', text: '目标超算入口 (Profile)：' }), profSel,
        curStatus,
        h('div', { style: 'display:flex;gap:6px;margin:6px 0 8px' }, tabShareBtn, tabManualBtn),
        shareSection,
        manualSection,
        h('div', { class: 'dlga' },
          clearBtn,
          h('button', { class: 'btn', type: 'button', text: '取消', onclick: done }),
          submitBtn
        )
      )
    );
    applyMode('share');

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!profSel.value) { say('请先选择超算入口'); return; }
      let payload = { profileId: profSel.value, action: 'save' };
      if (mode === 'share') {
        if (!shareRawIn.value.trim()) { say('请粘贴 SCNet E-File 分享链接'); return; }
        payload.shareUrl = shareRawIn.value.trim();
        payload.shareCode = shareCodeIn.value.trim();
      } else {
        if (!hostIn.value.trim() || !shareRootIn.value.trim() || !remoteRootIn.value.trim()) {
          say('请填写快传主机、共享根路径和超算绝对路径');
          return;
        }
        payload = {
          ...payload,
          host: hostIn.value.trim(),
          port: Number(portIn.value) || 65012,
          user: userIn.value.trim(),
          token: tokIn.value.trim(),
          shareRoot: shareRootIn.value.trim(),
          remoteRoot: remoteRootIn.value.trim(),
          expireAt: expIn.value.trim(),
        };
      }
      submitBtn.disabled = true;
      submitBtn.textContent = '校验并保存中...';
      const r = await net.post('/api/mesh/sugon/update-rayfile', payload);
      if (r && r.ok) {
        done();
        say(r.msg || '已更新快传配置并验证通过');
        await refresh();
      } else {
        submitBtn.disabled = false;
        submitBtn.textContent = mode === 'share' ? '解析并保存验证' : '保存并验证快传';
        say((r && r.msg) || '更新快传配置失败');
      }
    });
    const wrap = h('div', { class: 'dlg' }, form);
    document.body.append(wrap);
  }

  // Mini-Slurm slot caps per Sugon center (written to sugon.json on the gateway; empty = fall back)
  function openSugonConcurrencyDialog(sugonMeta = {}) {
    const profs = Array.isArray(sugonMeta.profiles) ? sugonMeta.profiles : [];
    const builtin = Number(sugonMeta.builtinMaxConcurrent) || 8;
    const keyOf = (j) => j.sugonProfile || sugonMeta.defaultProfile || 'default';
    const running = (id) => (Array.isArray(data.jobs) ? data.jobs : [])
      .filter((j) => j.providerType === 'sugon' && j.status === 'running' && keyOf(j) === id).length;
    const numIn = (val, ph) => h('input', { class: 'field', type: 'number', min: '1', max: '256', step: '1', value: val != null ? String(val) : '', placeholder: ph, style: 'width:90px' });
    const defIn = numIn(sugonMeta.maxConcurrent, `内置 ${builtin}`);
    const rows = profs.map((pf) => ({ pf, input: numIn(pf.maxConcurrent, '跟随默认'), eff: h('span', { class: 'inf-comp-muted' }) }));
    const effOf = (r) => Number(r.input.value) || Number(defIn.value) || builtin;
    const sync = () => { for (const r of rows) r.eff.textContent = `运行中 ${running(r.pf.id)} / 生效 ${effOf(r)}`; };
    defIn.addEventListener('input', sync);
    for (const r of rows) r.input.addEventListener('input', sync);
    sync();
    const grid = 'display:grid;grid-template-columns:150px 100px 150px;gap:8px;align-items:center;margin:4px 0;white-space:nowrap';
    const submitBtn = h('button', { class: 'btn go', type: 'submit', text: '保存' });
    const done = () => wrap.remove();
    const form = h('form', { class: 'dlgbox xnote-dlg', style: 'width:460px;max-width:95vw', autocomplete: 'off' },
      h('div', { class: 'dlgt' }, h('span', { text: '曙光超算并发上限（按中心计数）' }), h('button', { class: 'dlgx', type: 'button', text: '×', onclick: done })),
      h('div', { class: 'dlgb' },
        h('div', { class: 'inf-comp-muted', style: 'margin-bottom:6px', text: `每个中心单独计数。中心自己的值优先，留空跟随「全部中心默认」，默认也留空则用内置 ${builtin}。写入网关机 sugon.json，已在跑的作业不受影响。` }),
        h('div', { style: grid }, h('b', { text: '全部中心默认' }), defIn, h('span')),
        ...rows.map((r) => h('div', { style: grid }, h('span', { text: r.pf.label || r.pf.id, title: r.pf.id }), r.input, r.eff)),
        h('div', { class: 'dlga' },
          h('button', { class: 'btn', type: 'button', text: '取消', onclick: done }),
          submitBtn
        )
      )
    );
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const bad = [defIn, ...rows.map((r) => r.input)].find((el) => el.value.trim() && !/^\d+$/.test(el.value.trim()));
      if (bad) { say('上限须为 1–256 的整数，留空表示不单独设置'); return; }
      const perProfile = {};
      for (const r of rows) perProfile[r.pf.id] = r.input.value.trim() || null;
      submitBtn.disabled = true;
      const r = await net.post('/api/mesh/sugon/update-concurrency', { defaultMax: defIn.value.trim() || null, perProfile });
      if (r && r.ok) { done(); say(r.msg || '已更新并发上限'); await refresh(); } else { submitBtn.disabled = false; say((r && r.msg) || '更新并发上限失败'); }
    });
    const wrap = h('div', { class: 'dlg' }, form);
    document.body.append(wrap);
  }

  // a job asked for by link (#infra?tab=compute&job=...): show its side (local / cloud), its machine or platform, and open it
  function applyJobFocus() {
    if (!pendingJobFocus || !loaded) return;
    pendingJobFocus = false;
    const j = (data.jobs || []).find((x) => x.id === selectedJobId);
    if (!j) { missingJob = selectedJobId; selectedJobId = ''; return; }
    missingJob = '';
    scope = isCloudJob(j) ? 'cloud' : 'local';
    if (scope === 'cloud') { focusedProvider = j.providerType; focusedMachine = ''; } else { focusedMachine = j.machine; focusedProvider = ''; }
    if (filterProject && j.projectId !== filterProject) filterProject = '';
    if (!isActive(j) && histFilter !== 'all' && histFilter !== j.status) histFilter = 'all';
    scrollToJob = true;
  }

  function setScope(next) {
    if (scope === next) return;
    scope = next;
    try { localStorage.setItem('ame.hpc.scope', scope); } catch {}
    selectedJobId = '';
    missingJob = '';
    render();
  }

  function render() {
    const allJobs = Array.isArray(data.jobs) ? data.jobs : [];
    const projJobs = filterProject ? allJobs.filter((j) => j.projectId === filterProject) : allJobs;
    const scopeJobs = projJobs.filter((j) => (scope === 'cloud') === isCloudJob(j));
    const focusLabel = scope === 'local' ? focusedMachine : (focusedProvider ? (PROVIDER_TXT[focusedProvider] || focusedProvider) : '');
    const jobs = scope === 'local'
      ? (focusedMachine ? scopeJobs.filter((j) => j.machine === focusedMachine) : scopeJobs)
      : (focusedProvider ? scopeJobs.filter((j) => j.providerType === focusedProvider) : scopeJobs);
    const running = jobs.filter((j) => j.status === 'running');
    const queued = jobs.filter((j) => j.status === 'queued');
    const historyAll = jobs.filter((j) => !isActive(j))
      .sort((a, b) => (b.endedAt || b.createdAt || 0) - (a.endedAt || a.createdAt || 0));
    const history = histFilter === 'all' ? historyAll : historyAll.filter((j) => j.status === histFilter);

    // Merge /api/mesh/queue machines with /api/mesh/machine-profiles so this is the single authoritative profile hub
    const profMap = new Map(profiles.map((p) => [p.machine, p]));
    const machMap = new Map();
    for (const m of Array.isArray(data.machines) ? data.machines : []) {
      const pf = profMap.get(m.machine) || {};
      machMap.set(m.machine, {
        ...pf,
        ...m,
        role: m.role || pf.role || '',
        hardware: m.hardware || pf.hardware || '',
        software: m.software || pf.software || '',
        note: m.note || pf.note || '',
        hpcExcluded: pf.hpcExcluded === true || m.hpcExcluded === true,
      });
    }
    for (const pf of profiles) {
      if (pf && pf.machine && !machMap.has(pf.machine)) machMap.set(pf.machine, { ...pf });
    }
    const machs = [...machMap.values()];
    const providers = Array.isArray(data.providers) ? data.providers : [];

    const totalGpus = machs.reduce((s, m) => s + ((m.compute && m.compute.gpus && m.compute.gpus.length) || 0), 0);
    const freeGpus = machs.reduce((s, m) => s + ((m.compute && m.compute.gpus) || []).filter((g) => !g.busy && !g.managedBy).length, 0);
    const filterProjObj = filterProject ? projects.find((p) => p.id === filterProject) : null;

    const scopeCount = (cloud) => {
      const js = projJobs.filter((j) => isCloudJob(j) === cloud);
      return { run: js.filter((j) => j.status === 'running').length, q: js.filter((j) => j.status === 'queued').length };
    };
    headBar.replaceChildren(...[
      h('span', { class: 'inf-comp-scope', role: 'tablist' },
        ...[['local', '本地算力'], ['cloud', '云端算力']].map(([id, lbl]) => {
          const c = scopeCount(id === 'cloud');
          return h('button', {
            class: `btn${scope === id ? ' go' : ''}`, type: 'button', role: 'tab', 'aria-selected': String(scope === id),
            dataset: { scope: id }, text: `${lbl} · 运行 ${c.run} / 排队 ${c.q}`, onclick: () => setScope(id),
          });
        })),
      scope === 'local' ? h('span', { class: 'inf-stat-pill ok', text: `空闲 GPU ${freeGpus} / ${totalGpus}` }) : null,
      filterProject ? h('span', { class: 'inf-stat-pill' },
        `筛选项目：${(filterProjObj && filterProjObj.name) || filterProject} `,
        h('button', { class: 'btn', type: 'button', style: 'padding:0 5px;font-size:10px', text: '显示全部', onclick: () => { filterProject = ''; render(); } })
      ) : null,
      h('div', { class: 'inf-bar-right' },
        h('button', { class: 'btn go', type: 'button', text: '+ 远程提交算例', onclick: () => openSubmitDialog(scope === 'local' ? focusedMachine : '', { projectId: filterProject, providerType: scope === 'cloud' ? (focusedProvider || 'colab') : '' }) }),
        h('button', { class: 'btn', type: 'button', text: '清空历史', onclick: async () => { if (await confirmBox('确定清空全部已结束作业的记录吗？（本地和云端都会清掉，失败作业的日志尾部也会一起删除）')) postQueue({ op: 'clear_done' }, '已清空已完成作业历史'); } }),
        h('button', { class: 'btn', type: 'button', text: '刷新队列', onclick: refresh })
      ),
    ].filter(Boolean));

    const sortedMachines = [...machs].sort((a, b) =>
      ((b.online ? 1 : 0) - (a.online ? 1 : 0)) ||
      (((b.compute && b.compute.hasGpu) ? 1 : 0) - ((a.compute && a.compute.hasGpu) ? 1 : 0)) ||
      String(a.machine).localeCompare(String(b.machine))
    );

    function renderProvider(p) {
        const meta = (p && p.meta && typeof p.meta === 'object') ? p.meta : null;
        const statusTxt = p.status === 'active' ? '已接入' : p.status === 'offline' ? '暂不可用' : '已预留接口';
        if (p.id === 'colab' && meta) {
          const balTxt = meta.balanceCcu != null ? `${Number(meta.balanceCcu).toFixed(2)} CCU` : '—';
          const rateTxt = meta.burnRatePerHour != null ? `${Number(meta.burnRatePerHour).toFixed(2)} CCU/h` : '0.00 CCU/h';
          const actTxt = String(meta.activeRuntimes != null ? meta.activeRuntimes : 0);
          const maxConc = Number(meta.maxConcurrent) >= 1 ? Number(meta.maxConcurrent) : 4;
          const activeJobs = Array.isArray(meta.activeJobs) ? meta.activeJobs : [];
          const heldSessions = Array.isArray(meta.heldSessions) ? meta.heldSessions : [];
          const runCnt = Number.isFinite(Number(meta.runningCount)) ? Number(meta.runningCount) : activeJobs.length;
          const fmtLeft = (until) => {
            const sec = Math.max(0, Math.round((Number(until || 0) - Date.now()) / 1000));
            return sec >= 60 ? `${Math.ceil(sec / 60)}m` : `${sec}s`;
          };
          return h('div', { class: 'inf-comp-provider' },
            h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap' },
              h('span', { class: `inf-dot ${p.status === 'active' ? 'on' : ''}` }),
              h('b', { text: p.name }),
              h('span', { class: 'inf-comp-tag', text: statusTxt }),
              h('span', { class: 'inf-comp-tag', text: `并发 ${runCnt}/${maxConc}` }),
              heldSessions.length
                ? h('span', { class: 'inf-comp-tag excl', text: `保活 ${heldSessions.length} 张` })
                : null,
              p.status === 'active'
                ? h('button', {
                    class: 'btn',
                    type: 'button',
                    style: 'margin-left:auto;padding:1px 6px;font-size:10px',
                    text: '投 Colab',
                    onclick: () => openSubmitDialog('', { providerType: 'colab' }),
                  })
                : null
            ),
            h('div', { class: 'inf-comp-meta', style: 'margin-top:4px' },
              h('span', { text: `网关机: ${meta.machine || '—'} · 剩余 ${balTxt} · 消耗 ${rateTxt} · 运行时 ${actTxt}` }),
              meta.at ? h('span', { class: 'inf-comp-muted', text: `更新于 ${ago(meta.at)}` }) : null
            ),
            activeJobs.length
              ? h('div', { class: 'inf-comp-dirs', style: 'margin-top:4px' },
                  ...activeJobs.map((aj) => h('span', {
                    class: 'inf-comp-dir',
                    title: `${aj.label || aj.jobId} (${aj.jobId})`,
                    text: `${aj.phase === 'acquiring' ? '⏳' : '▶'} ${aj.gpu} ${aj.phase === 'acquiring' ? '抢卡中' : '运行中'}${aj.reused ? '·复接' : ''}`,
                  }))
                )
              : null,
            heldSessions.length
              ? h('div', { class: 'inf-comp-dirs', style: 'margin-top:4px' },
                  ...heldSessions.map((hs) => h('span', {
                    class: 'inf-comp-tag excl',
                    style: 'display:inline-flex;align-items:center;gap:4px',
                    title: `会话 ${hs.sessionId} · 原作业 ${hs.jobId}`,
                  },
                    h('span', { text: `保活 ${hs.gpu}${hs.highMem ? '(高内存)' : ''} 剩 ${fmtLeft(hs.until)}${hs.extended ? '·已续期' : hs.hasRequest ? '·待批' : ''}` }),
                    h('button', {
                      class: 'btn',
                      type: 'button',
                      style: 'padding:0 4px;font-size:10px;line-height:1.3',
                      text: '退卡',
                      onclick: async (e) => {
                        e.stopPropagation();
                        await postQueue({ op: 'release_colab_hold', sessionId: hs.sessionId, jobId: hs.jobId }, `已请求释放保活卡 ${hs.gpu}`);
                      },
                    })
                  ))
                )
              : null,
            meta.error ? h('div', { class: 'inf-comp-muted', text: `状态异常: ${meta.error}` }) : null
          );
        }
        if (p.id === 'sugon' && meta) {
          const modeLabel = meta.mode === 'openapi' ? 'OpenAPI v2' : 'SSH + Slurm';
          const profs = Array.isArray(meta.profiles) ? meta.profiles : [];
          const onlineCnt = meta.onlineCount != null ? meta.onlineCount : profs.filter((x) => x.available).length;
          const totalCnt = meta.totalCount != null ? meta.totalCount : profs.length;
          const rfCnt = profs.filter((x) => x.hasRayfile).length;
          const expiredProfs = profs.filter((x) => isSugonKeyExpired(x) || isSugonAuthFailed(x));
          const soonProfs = profs.filter((x) => !isSugonKeyExpired(x) && !isSugonAuthFailed(x) && (x.keyExpiringSoon || (calcKeyDaysLeft(x) !== null && calcKeyDaysLeft(x) <= 7)));
          const offlineProfs = profs.filter((x) => x.available === false && !isSugonKeyExpired(x) && !isSugonAuthFailed(x));
          const parts = Array.isArray(meta.partitions) ? meta.partitions : [];
          const partTxt = parts.length
            ? parts.slice(0, 4).map((pt) => (typeof pt === 'string' ? pt : `${pt.name}(${pt.idleNodes || 0}/${pt.totalNodes || 0})`)).join(', ')
            : (meta.defaultPartition || '—');
          return h('div', { class: 'inf-comp-provider' },
            h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap' },
              h('span', { class: `inf-dot ${p.status === 'active' ? 'on' : ''}` }),
              h('b', { text: p.name }),
              h('span', { class: 'inf-comp-tag', text: `${statusTxt} · ${modeLabel}${totalCnt > 1 ? ` · ${onlineCnt}/${totalCnt} 入口` : ''}` }),
              rfCnt > 0 ? h('span', { class: 'inf-comp-tag', text: `快传 ${rfCnt}` }) : null,
              expiredProfs.length ? h('span', { class: 'inf-comp-tag', style: 'color:#b91c1c;border-color:#fca5a5', text: `已过期 ${expiredProfs.length}` }) : null,
              h('div', { class: 'inf-sugon-btns', style: 'margin-left:auto;display:flex;flex-wrap:wrap;gap:4px' },
                h('button', {
                  class: 'btn',
                  type: 'button',
                  style: 'padding:1px 6px;font-size:10px',
                  text: '更新密钥',
                  onclick: () => openSugonKeyDialog(meta, 'update'),
                }),
                h('button', {
                  class: 'btn',
                  type: 'button',
                  style: 'padding:1px 6px;font-size:10px',
                  text: '+ 添加密钥',
                  onclick: () => openSugonKeyDialog(meta, 'add'),
                }),
                h('button', {
                  class: 'btn',
                  type: 'button',
                  style: 'padding:1px 6px;font-size:10px',
                  text: '快传管理',
                  onclick: () => openSugonRayfileDialog(meta),
                }),
                h('button', {
                  class: 'btn',
                  type: 'button',
                  style: 'padding:1px 6px;font-size:10px',
                  text: '并发上限',
                  onclick: () => openSugonConcurrencyDialog(meta),
                }),
                p.status === 'active'
                  ? h('button', {
                      class: 'btn',
                      type: 'button',
                      style: 'padding:1px 6px;font-size:10px',
                      text: '投曙光',
                      onclick: () => openSubmitDialog('', { providerType: 'sugon' }),
                    })
                  : null
              )
            ),
            h('div', { class: 'inf-comp-meta', style: 'margin-top:4px' },
              h('span', { text: `网关机: ${meta.machine || '—'}` }),
              h('span', { text: `默认分区: ${partTxt}` }),
              h('span', { text: `在途作业: ${meta.runningJobs || 0} 运行 / ${meta.queuedJobs || 0} 排队` }),
              meta.at ? h('span', { class: 'inf-comp-muted', text: `更新于 ${ago(meta.at)}` }) : null
            ),
            expiredProfs.length
              ? h('div', {
                  class: 'inf-comp-muted',
                  style: 'color:#b91c1c;margin-top:3px',
                  text: `密钥已过期: ${expiredProfs.map((k) => `${k.label || k.id}${k.keyExpireAt ? ` (${k.keyExpireAt.slice(0, 10)})` : ''}`).join(', ')}`,
                })
              : null,
            soonProfs.length
              ? h('div', {
                  class: 'inf-comp-muted',
                  style: 'color:#b45309;margin-top:3px',
                  text: `密钥临近到期: ${soonProfs.map((k) => `${k.label || k.id} (剩 ${calcKeyDaysLeft(k)} 天)`).join(', ')}`,
                })
              : null,
            offlineProfs.length
              ? h('div', {
                  class: 'inf-comp-muted',
                  style: 'margin-top:3px',
                  text: `暂离线入口: ${offlineProfs.map((k) => k.label || k.id).join(', ')}`,
                })
              : null,
            meta.error ? h('div', { class: 'inf-comp-muted', text: `状态异常: ${meta.error}` }) : null
          );
        }
        return h('div', { class: 'inf-comp-provider' },
          h('b', { text: p.name }),
          h('span', { class: 'inf-comp-tag', text: statusTxt }),
          h('div', { class: 'inf-comp-muted', text: p.note || '' })
        );
    }

    const machineCards = sortedMachines.length ? sortedMachines.map(renderMachineCard) : [h('div', { class: 'inf-comp-muted', text: '暂无在线算力机' })];
    const providerCards = providers.filter((p) => p.id !== 'local-agent').map((p) => {
      const card = renderProvider(p);
      if (p.id !== 'colab' && p.id !== 'sugon') return card; // planned slots: no jobs to show
      const isFocused = focusedProvider === p.id;
      card.classList.add('pick');
      if (isFocused) card.classList.add('sel');
      card.dataset.provider = p.id;
      card.title = isFocused ? '再点一次显示全部云端作业' : '点击只看这个平台的作业';
      card.addEventListener('click', (e) => pickCard(e, () => { focusedProvider = isFocused ? '' : p.id; selectedJobId = ''; missingJob = ''; render(); }));
      return card;
    });
    leftCol.replaceChildren(...(scope === 'local'
      ? [h('div', { class: 'inf-comp-sec-hd', text: '本地算力机（点一台只看它的作业；画像供 Master 决策）' }), ...machineCards]
      : [h('div', { class: 'inf-comp-sec-hd', text: '云端算力与外部超算（点一个平台只看它的作业）' }), ...providerCards]));

    const histCount = (f) => (f === 'all' ? historyAll.length : historyAll.filter((j) => j.status === f).length);
    const emptyActive = (what) => h('div', { class: 'inf-comp-muted', text: `${focusLabel || (scope === 'local' ? '本地算力' : '云端算力')} 当前没有${what}作业` });
    rightCol.replaceChildren(...[
      h('div', { class: 'inf-comp-filter' },
        h('b', { text: focusLabel ? `${focusLabel} 的作业` : (scope === 'local' ? '全部本地算力机的作业' : '全部云端算力的作业') }),
        focusLabel ? h('button', { class: 'btn', type: 'button', text: '显示全部', onclick: () => { focusedMachine = ''; focusedProvider = ''; selectedJobId = ''; render(); } }) : null),
      missingJob ? h('div', { class: 'inf-comp-missing' },
        h('span', { text: `找不到作业 ${missingJob} 的记录：队列只保留最近 120 条已结束的作业，或历史已被清空。有关联项目时，项目黑板上仍有这次失败的事件。` }),
        h('button', { class: 'btn', type: 'button', text: '知道了', onclick: () => { missingJob = ''; render(); } })) : null,
      h('div', { class: 'inf-comp-sec-hd', text: `运行中 (${running.length})` }),
      ...(running.length ? running.map((j) => renderJobRow(j, true)) : [emptyActive('运行中的')]),
      h('div', { class: 'inf-comp-sec-hd', style: 'margin-top:10px', text: `排队中 (${queued.length})` }),
      ...(queued.length ? queued.map((j) => renderJobRow(j, true)) : [emptyActive('排队的')]),
      h('div', { class: 'inf-comp-sec-hd inf-comp-hist-hd', style: 'margin-top:10px' },
        h('span', { text: `历史作业 (${historyAll.length})` }),
        h('span', { class: 'inf-comp-hfilters' }, ...HIST_FILTERS.map(([id, lbl]) => h('button', {
          class: `inf-comp-hf${histFilter === id ? ' on' : ''}${id === 'failed' && histCount('failed') ? ' bad' : ''}`, type: 'button', dataset: { hf: id },
          text: `${lbl} ${histCount(id)}`, onclick: () => { histFilter = id; render(); },
        })))),
      historyTable(history),
    ].filter(Boolean));

    if (scrollToJob && selectedJobId) {
      scrollToJob = false;
      requestAnimationFrame(() => {
        const el = rightCol.querySelector(`[data-job="${CSS.escape(selectedJobId)}"]`);
        if (el) el.scrollIntoView({ block: 'nearest' });
        const card = leftCol.querySelector('.pick.sel');
        if (card) card.scrollIntoView({ block: 'nearest' });
      });
    }
  }

  return {
    root,
    refresh,
    setProject(projectId) {
      filterProject = String(projectId || '').trim();
      render();
    },
    focusMachine(machineId) {
      focusedMachine = String(machineId || '').trim();
      if (focusedMachine) { scope = 'local'; selectedJobId = ''; missingJob = ''; }
      render();
      if (focusedMachine) {
        requestAnimationFrame(() => {
          const card = leftCol.querySelector(`[data-machine="${CSS.escape(focusedMachine)}"]`);
          if (card) card.scrollIntoView({ block: 'nearest' });
        });
      }
    },
    focusJob(jobId) {
      selectedJobId = String(jobId || '').trim();
      if (!selectedJobId) return;
      pendingJobFocus = true;
      applyJobFocus();
      render();
    },
    destroy() { destroyed = true; },
  };
}

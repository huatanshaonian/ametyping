'use strict';
const $ = (id) => document.getElementById(id);

let busy = false;
let dragging = false;

function provClass(p) {
  if (p === 'codex') return 'prov';
  if (p === 'opencode') return 'prov opn';
  if (p === 'agy') return 'prov agy';
  if (p === 'kiro') return 'prov kiro';
  return 'prov cla';
}

function setStatus(text, kind = '') {
  const el = $('status');
  el.textContent = text || '';
  el.className = kind;
}

function setBusy(v) {
  busy = !!v;
  $('btn-cancel').disabled = busy;
  $('btn-reboot').disabled = busy;
  $('btn-shutdown').disabled = busy;
}

function render(d) {
  if (!d || typeof d !== 'object') return;
  if (['dusk', 'night', 'plum', 'desert', 'green'].includes(d.shade)) document.documentElement.dataset.shade = d.shade;
  else delete document.documentElement.dataset.shade;

  const primary = Array.isArray(d.primary) ? d.primary : [];
  const workers = Math.max(0, Number(d.workerCount) || 0);
  $('lead').textContent = primary.length
    ? `确认锁定当前 ${primary.length} 个 Agent 对话，并执行关机或重启？`
    : '当前没有活跃的主控或独立会话，确认直接关机或重启？';

  const wrap = $('list-wrap');
  wrap.innerHTML = '';
  if (primary.length) {
    for (const item of primary) {
      const row = document.createElement('div');
      row.className = 'item';
      const icon = document.createElement('span');
      icon.className = provClass(item.provider);
      const nm = document.createElement('span');
      nm.className = 'nm';
      nm.textContent = item.label || item.title || item.project || item.id;
      nm.title = item.cwd || nm.textContent;
      row.append(icon, nm);
      if (item.roleCategory === 'master') {
        const tag = document.createElement('span');
        tag.className = 'rtag';
        tag.textContent = 'Master';
        row.append(tag);
      }
      if (item.project) {
        const sub = document.createElement('span');
        sub.className = 'sub';
        sub.textContent = item.project;
        row.append(sub);
      }
      wrap.append(row);
    }
  } else {
    const emp = document.createElement('div');
    emp.className = 'empty';
    emp.textContent = workers > 0
      ? '暂无独立或 Master 会话，当前 Worker 仍会随快照一并封存。'
      : '当前没有运行中的终端 Agent 会话。';
    wrap.append(emp);
  }

  const wn = $('worker-note');
  if (workers > 0) {
    wn.hidden = false;
    wn.textContent = `✦ 另有 ${workers} 个 AmeMesh Worker 会话（下次开机由 Master 派活时自动拉起）`;
  } else {
    wn.hidden = true;
  }

  setBusy(false);
  setStatus('');
  $('btn-cancel').focus();
}

async function runAction(action) {
  if (busy || !window.powerDlg) return;
  setBusy(true);
  setStatus(action === 'reboot' ? '正在封存对话快照并触发重启…' : '正在封存对话快照并触发关机…');
  try {
    const r = await window.powerDlg.execute(action);
    if (r && r.ok) {
      setStatus(action === 'reboot' ? '已锁定快照，系统将在 3 秒后重启…' : '已锁定快照，系统将在 3 秒后关机…', 'ok');
    } else {
      setBusy(false);
      setStatus((r && r.msg) || '执行失败，已解除快照锁定', 'err');
    }
  } catch (e) {
    setBusy(false);
    setStatus('执行出错：' + String((e && e.message) || e), 'err');
  }
}

$('btn-cancel').addEventListener('click', () => { if (!busy && window.powerDlg) window.powerDlg.close(); });
$('close').addEventListener('click', () => { if (!busy && window.powerDlg) window.powerDlg.close(); });
$('btn-reboot').addEventListener('click', () => runAction('reboot'));
$('btn-shutdown').addEventListener('click', () => runAction('shutdown'));

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !busy && window.powerDlg) {
    e.preventDefault();
    window.powerDlg.close();
  }
});

$('title').addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || (e.target && e.target.id === 'close')) return;
  dragging = true;
  $('title').setPointerCapture(e.pointerId);
  if (window.powerDlg) window.powerDlg.dragStart();
});
$('title').addEventListener('pointermove', () => {
  if (dragging && window.powerDlg) window.powerDlg.dragMove();
});
const endDrag = () => {
  if (!dragging) return;
  dragging = false;
  if (window.powerDlg) window.powerDlg.dragEnd();
};
$('title').addEventListener('pointerup', endDrag);
$('title').addEventListener('lostpointercapture', endDrag);

if (window.powerDlg) window.powerDlg.onData(render);

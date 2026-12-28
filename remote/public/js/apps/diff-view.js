// Compact Git-style line-by-line diff renderer shared by Knowledge Editor and Unified Review Queue.
import { h } from '../util.js';

function splitLines(text) {
  const s = String(text ?? '');
  if (!s) return [];
  return s.replace(/\r\n/g, '\n').split('\n');
}

// Compute line-level diff operations: [{ kind: 'eq' | 'del' | 'add', line, oldNo, newNo }]
export function computeLineDiff(beforeText, afterText) {
  const a = splitLines(beforeText);
  const b = splitLines(afterText);
  const n = a.length;
  const m = b.length;

  // Trim common prefix & suffix first to keep LCS fast even for long documents
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const ops = [];
  for (let i = 0; i < prefix; i++) ops.push({ kind: 'eq', line: a[i], oldNo: i + 1, newNo: i + 1 });

  const midA = a.slice(prefix, n - suffix);
  const midB = b.slice(prefix, m - suffix);
  const ma = midA.length;
  const mb = midB.length;

  if (ma === 0 && mb === 0) {
    // identical
  } else if (ma * mb > 250000) {
    // Fallback for very large diffs: emit all deletions then all additions
    for (let i = 0; i < ma; i++) ops.push({ kind: 'del', line: midA[i], oldNo: prefix + i + 1, newNo: null });
    for (let j = 0; j < mb; j++) ops.push({ kind: 'add', line: midB[j], oldNo: null, newNo: prefix + j + 1 });
  } else {
    const dp = Array.from({ length: ma + 1 }, () => new Uint32Array(mb + 1));
    for (let i = ma - 1; i >= 0; i--) {
      const row = dp[i];
      const next = dp[i + 1];
      for (let j = mb - 1; j >= 0; j--) {
        row[j] = midA[i] === midB[j] ? next[j + 1] + 1 : (next[j] >= row[j + 1] ? next[j] : row[j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < ma && j < mb) {
      if (midA[i] === midB[j]) {
        ops.push({ kind: 'eq', line: midA[i], oldNo: prefix + i + 1, newNo: prefix + j + 1 });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ kind: 'del', line: midA[i], oldNo: prefix + i + 1, newNo: null });
        i++;
      } else {
        ops.push({ kind: 'add', line: midB[j], oldNo: null, newNo: prefix + j + 1 });
        j++;
      }
    }
    while (i < ma) { ops.push({ kind: 'del', line: midA[i], oldNo: prefix + i + 1, newNo: null }); i++; }
    while (j < mb) { ops.push({ kind: 'add', line: midB[j], oldNo: null, newNo: prefix + j + 1 }); j++; }
  }

  for (let k = 0; k < suffix; k++) {
    const oldIdx = n - suffix + k;
    const newIdx = m - suffix + k;
    ops.push({ kind: 'eq', line: a[oldIdx], oldNo: oldIdx + 1, newNo: newIdx + 1 });
  }
  return ops;
}

// Render a compact Git-style diff box with +/- badges and collapsed unchanged context.
export function renderGitDiff(beforeText, afterText, { mode = 'update', context = 3, title = '' } = {}) {
  let ops;
  if (mode === 'create') {
    ops = splitLines(afterText).map((line, i) => ({ kind: 'add', line, oldNo: null, newNo: i + 1 }));
  } else if (mode === 'disable') {
    ops = splitLines(beforeText).map((line, i) => ({ kind: 'del', line, oldNo: i + 1, newNo: null }));
  } else {
    ops = computeLineDiff(beforeText, afterText);
  }

  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.kind === 'add') added++;
    else if (op.kind === 'del') removed++;
  }

  const header = h('div', { class: 'git-diff-head' },
    h('span', { class: 'git-diff-title', text: title || (mode === 'create' ? '新增内容预览' : mode === 'disable' ? '停用移除预览' : '改动对比（改前 → 改后）') }),
    h('span', { class: 'git-diff-stats' },
      added || removed
        ? [
          h('span', { class: 'git-diff-stat-add', text: `+${added}` }),
          ' / ',
          h('span', { class: 'git-diff-stat-del', text: `-${removed}` }),
        ]
        : h('span', { class: 'git-diff-stat-eq', text: '正文无改动' })
    )
  );

  if (!added && !removed) {
    // Text unchanged (e.g. a tier-only change): still show the full text so the reviewer sees what is being moved.
    const full = h('div', { class: 'git-diff-body' },
      ...ops.map((op) => h('div', { class: 'git-diff-line is-eq' },
        h('span', { class: 'git-diff-ln', text: op.oldNo != null ? String(op.oldNo) : '' }),
        h('span', { class: 'git-diff-ln', text: op.newNo != null ? String(op.newNo) : '' }),
        h('span', { class: 'git-diff-sign', text: ' ' }),
        h('span', { class: 'git-diff-code', text: op.line || ' ' }))));
    return h('div', { class: 'git-diff-box is-empty' },
      header,
      h('div', { class: 'git-diff-empty', text: '正文与原文一致，下面是完整正文（修改正文可实时查看 +/- 变化）' }),
      full
    );
  }

  // Mark lines within `context` of any changed line
  const keep = new Uint8Array(ops.length);
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].kind !== 'eq') {
      const lo = Math.max(0, i - context);
      const hi = Math.min(ops.length - 1, i + context);
      for (let k = lo; k <= hi; k++) keep[k] = 1;
    }
  }

  const body = h('div', { class: 'git-diff-body' });
  let hiddenRun = 0;
  const flushHidden = () => {
    if (hiddenRun > 0) {
      body.append(h('div', { class: 'git-diff-skip', text: `··· 省略 ${hiddenRun} 行未变更 ···` }));
      hiddenRun = 0;
    }
  };
  for (let i = 0; i < ops.length; i++) {
    if (!keep[i]) {
      hiddenRun++;
      continue;
    }
    flushHidden();
    const op = ops[i];
    const sign = op.kind === 'add' ? '+' : op.kind === 'del' ? '-' : ' ';
    body.append(
      h('div', { class: `git-diff-line is-${op.kind}` },
        h('span', { class: 'git-diff-ln', text: op.oldNo != null ? String(op.oldNo) : '' }),
        h('span', { class: 'git-diff-ln', text: op.newNo != null ? String(op.newNo) : '' }),
        h('span', { class: 'git-diff-sign', text: sign }),
        h('span', { class: 'git-diff-code', text: op.line || ' ' })
      )
    );
  }
  flushHidden();

  return h('div', { class: 'git-diff-box' }, header, body);
}

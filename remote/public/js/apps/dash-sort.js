// Pure session & bucket sorting helpers for 糖糖看板 (dash-list.js), testable in plain Node.
// Keeps live & actionable sessions strictly above ended/history ones (even old pinned history),
// and sorts project/folder buckets dynamically by live heat + most recent activity.

const WORKING_STATES = new Set(['message', 'thinking', 'reading', 'error', 'working']);

export function isLiveSession(it) {
  if (!it || !it.s || !it.m) return false;
  return Boolean(it.m.online && it.s.state !== 'history' && it.s.state !== 'ended');
}

// Lower number = higher priority in the list.
//   0: live + 待确认 (permission card or asking)
//   1: live + 等你回复 (waiting, non-asking)
//   2: live + 进行中 (working/thinking/reading/message/error)
//   3: live + pinned (done/idle/paused)
//   4: live + normal (done/idle/paused)
//   5: history/ended/offline + pinned
//   6: history/ended/offline + normal
export function sessionRank(it) {
  if (!it || !it.s) return 9;
  const s = it.s;
  const pinned = Boolean(it.mk && it.mk.pinned);
  if (isLiveSession(it)) {
    if ((s.perms && s.perms.length > 0) || s.asking === true) return 0;
    if (s.state === 'waiting') return 1;
    if (WORKING_STATES.has(s.state)) return 2;
    return pinned ? 3 : 4;
  }
  return pinned ? 5 : 6;
}

export function compareSessions(a, b) {
  const ra = sessionRank(a);
  const rb = sessionRank(b);
  if (ra !== rb) return ra - rb;
  return ((b && b.s && b.s.last) || 0) - ((a && a.s && a.s.last) || 0);
}

export function bucketMetrics(items) {
  let topRank = 9;
  let hasLive = false;
  let liveMaxLast = 0;
  let maxLast = 0;
  for (const it of items || []) {
    const r = sessionRank(it);
    if (r < topRank) topRank = r;
    const last = (it && it.s && it.s.last) || 0;
    if (last > maxLast) maxLast = last;
    if (isLiveSession(it)) {
      hasLive = true;
      if (last > liveMaxLast) liveMaxLast = last;
    }
  }
  // 0: has 待确认/等你回复, 1: has 进行中, 2: has live idle/done, 3: history/offline only
  const heatTier = topRank <= 1 ? 0 : topRank === 2 ? 1 : hasLive ? 2 : 3;
  return { topRank, hasLive, liveMaxLast, maxLast, heatTier };
}

export function compareBuckets(a, b) {
  if (a.heatTier !== b.heatTier) return a.heatTier - b.heatTier;
  if (a.heatTier <= 2) {
    if (a.topRank !== b.topRank) return a.topRank - b.topRank;
    if (b.liveMaxLast !== a.liveMaxLast) return b.liveMaxLast - a.liveMaxLast;
  }
  return (b.maxLast || 0) - (a.maxLast || 0);
}

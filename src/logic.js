// 純計票邏輯：不碰 I/O，方便測試。

export const PHASES = ['waiting', 'revival', 'revival_result', 'reading', 'final', 'final_result'];

export const PHASE_LABEL = {
  waiting: '準備中',
  revival: '敗部復活投票中',
  revival_result: '敗部復活結果公布',
  reading: '閱讀作品',
  final: '複審投票中',
  final_result: '複審開票',
};

/** 敗部復活：與會人數與門檻。 */
export function revivalTally(state) {
  const ballots = Object.values(state.revival.ballots);
  const attendees = state.settings.attendees ?? ballots.length;
  // 中央法規標準法第 63 條：「以上」連本數計算 → 預設「達二分之一」即可復活。
  const need = state.settings.threshold === 'gt'
    ? Math.floor(attendees / 2) + 1
    : Math.ceil(attendees / 2);
  const rows = state.works.revival.map((w) => {
    const votes = ballots.filter((b) => b.ids.includes(w.id)).length;
    return { id: w.id, title: w.title, votes, revived: attendees > 0 && votes >= need };
  });
  return { attendees, ballots: ballots.length, need, rows };
}

/** 複審作品 = 原本進入複審 + 已復活作品。只有敗部復活結束後才算入復活作品。 */
export function finalWorks(state) {
  const base = state.works.finalist.map((w) => ({ ...w, revived: false }));
  if (PHASES.indexOf(state.phase) < PHASES.indexOf('revival_result')) return base;
  const revived = revivalTally(state).rows.filter((r) => r.revived)
    .map((r) => ({ id: r.id, title: r.title, revived: true }));
  return [...base, ...revived];
}

/** 驗證複審選票：每部作品各一個分數，恰好是 1..N 各出現一次。 */
export function validateScores(scores, works) {
  const n = works.length;
  if (!scores || typeof scores !== 'object') return '選票格式錯誤';
  const ids = new Set(works.map((w) => w.id));
  const keys = Object.keys(scores);
  if (keys.length !== n || keys.some((k) => !ids.has(k))) return `請替全部 ${n} 部作品評分`;
  const vals = keys.map((k) => scores[k]);
  if (vals.some((v) => !Number.isInteger(v) || v < 1 || v > n)) return `分數必須是 1 到 ${n} 的整數`;
  if (new Set(vals).size !== n) return '每個分數只能使用一次';
  return null;
}

/**
 * 複審計分：總分高者在前。
 * 同分時依序比較「拿到最高分 N 的次數」、「拿到 N-1 的次數」……；全部相同才並列。
 */
export function finalTally(state, ballotList = Object.values(state.final.ballots)) {
  const works = finalWorks(state);
  const n = works.length;
  const rows = works.map((w) => {
    const counts = Array(n + 1).fill(0);
    let total = 0;
    for (const b of ballotList) {
      const s = b.scores[w.id];
      if (s) { total += s; counts[s] += 1; }
    }
    return { id: w.id, title: w.title, revived: w.revived, total, counts };
  });
  const cmp = (a, b) => {
    if (b.total !== a.total) return b.total - a.total;
    for (let s = n; s >= 1; s--) if (b.counts[s] !== a.counts[s]) return b.counts[s] - a.counts[s];
    return 0;
  };
  rows.sort((a, b) => cmp(a, b) || a.title.localeCompare(b.title, 'zh-Hant'));
  let rank = 0;
  rows.forEach((r, i) => {
    if (i === 0 || cmp(rows[i - 1], r) !== 0) rank = i + 1;
    r.rank = rank;
    const sameTotal = rows.filter((x) => x.total === r.total).length > 1;
    r.tiebreak = sameTotal && rows.filter((x) => cmp(x, r) === 0).length === 1;
    r.tied = rows.filter((x) => cmp(x, r) === 0).length > 1;
  });
  return { works: n, ballots: ballotList.length, max: ballotList.length * n, rows };
}

// 純計票邏輯：不碰 I/O，方便測試。

export const PHASES = ['waiting', 'revival', 'revival_result', 'reading', 'final', 'final_result', 'popular', 'claim'];

export const PHASE_LABEL = {
  waiting: '準備中',
  revival: '敗部復活投票中',
  revival_result: '敗部復活結果公布',
  reading: '閱讀作品',
  final: '複審投票中',
  final_result: '複審開票',
  popular: '人氣遺珠獎',
  claim: '作者認領',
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
 * 驟死賽：只算已截止的那一輪，每位評審在同分作品中選一部，得票多者名次在前。
 * 回傳同一組作品最後一輪已截止的驟死賽（沒有就回傳 null）。
 */
const groupKey = (ids) => [...ids].sort().join('|');
function closedRunoff(runoffs, ids) {
  const key = groupKey(ids);
  return [...runoffs].reverse().find((r) => r.status === 'closed' && groupKey(r.ids) === key) ?? null;
}
export function runoffVotes(r) {
  const votes = Object.fromEntries(r.ids.map((id) => [id, 0]));
  for (const v of Object.values(r.ballots)) if (Object.hasOwn(votes, v)) votes[v] += 1;
  return votes;
}

/** 依總分排序；總分相同的作品依驟死賽結果決定先後，仍然相同就並列（需要再一輪驟死賽）。 */
function resolveTiers(rows, runoffs, byTotal = true) {
  // 先依總分（或驟死賽票數）分組
  const value = byTotal ? (r) => r.total : null;
  const groups = [];
  for (const r of rows) {
    const last = groups[groups.length - 1];
    if (last && value(last[0]) === value(r)) last.push(r); else groups.push([r]);
  }
  const tiers = [];
  for (const g of groups) tiers.push(...resolveGroup(g, runoffs));
  return tiers;
}
function resolveGroup(group, runoffs) {
  if (group.length < 2) return [group];
  const ro = closedRunoff(runoffs, group.map((r) => r.id));
  if (!ro) return [group];
  const votes = runoffVotes(ro);
  const sorted = [...group].sort((a, b) => votes[b.id] - votes[a.id] || a.title.localeCompare(b.title, 'zh-Hant'));
  const sub = [];
  for (const r of sorted) {
    r.runoffVotes = [...(r.runoffVotes ?? []), votes[r.id]];
    const last = sub[sub.length - 1];
    if (last && votes[last[0].id] === votes[r.id]) last.push(r); else sub.push([r]);
  }
  // 驟死賽之後還是同票的，再看有沒有針對這幾部的下一輪
  return sub.flatMap((g) => (g.length > 1 && g.length < group.length ? resolveGroup(g, runoffs) : [g]));
}

/**
 * 複審計分：總分高者在前。
 * 總分相同時不再比較其他數字，而是把同分作品拿出來進行「驟死賽」，由評審再投一次決定先後；
 * 驟死賽仍同票就並列，可再進行下一輪。
 */
export function finalTally(state, ballotList = Object.values(state.final.ballots)) {
  const works = finalWorks(state);
  const n = works.length;
  const runoffs = state.final.runoffs ?? [];
  const rows = works.map((w) => {
    const counts = Array(n + 1).fill(0);
    let total = 0;
    for (const b of ballotList) {
      const s = b.scores[w.id];
      if (s) { total += s; counts[s] += 1; }
    }
    return { id: w.id, title: w.title, revived: w.revived, total, counts };
  });
  rows.sort((a, b) => b.total - a.total || a.title.localeCompare(b.title, 'zh-Hant'));
  const tiers = resolveTiers(rows, runoffs);
  const ordered = [];
  const ties = [];
  for (const tier of tiers) {
    const rank = ordered.length + 1;
    for (const r of tier) {
      r.rank = rank;
      r.tied = tier.length > 1;
      r.byRunoff = Boolean(r.runoffVotes);
      ordered.push(r);
    }
    if (tier.length > 1) ties.push({ rank, ids: tier.map((r) => r.id), total: tier[0].total });
  }
  return { works: n, ballots: ballotList.length, max: ballotList.length * n, rows: ordered, ties };
}

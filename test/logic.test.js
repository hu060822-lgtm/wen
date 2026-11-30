import test from 'node:test';
import assert from 'node:assert/strict';
import { revivalTally, finalWorks, validateScores, finalTally } from '../src/logic.js';

function base(phase = 'revival') {
  return {
    phase,
    settings: { threshold: 'gte', attendees: null },
    works: {
      finalist: [{ id: 'f1', title: '甲' }, { id: 'f2', title: '乙' }],
      revival: [{ id: 'r1', title: '丙' }, { id: 'r2', title: '丁' }, { id: 'r3', title: '戊' }],
    },
    revival: { ballots: {} },
    final: { ballots: {} },
  };
}

test('敗部復活：達二分之一（含本數）即復活', () => {
  const s = base();
  s.revival.ballots = { a: { ids: ['r1', 'r2'] }, b: { ids: ['r1'] }, c: { ids: [] }, d: { ids: ['r1', 'r3'] } };
  const t = revivalTally(s);
  assert.equal(t.attendees, 4);
  assert.equal(t.need, 2);
  assert.deepEqual(t.rows.map((r) => [r.id, r.votes, r.revived]), [['r1', 3, true], ['r2', 1, false], ['r3', 1, false]]);
});

test('敗部復活：可改為超過二分之一，並可手動指定與會人數', () => {
  const s = base();
  s.revival.ballots = { a: { ids: ['r1', 'r2'] }, b: { ids: ['r2'] }, c: { ids: ['r1'] }, d: { ids: [] } };
  s.settings.threshold = 'gt';
  assert.equal(revivalTally(s).need, 3);
  assert.equal(revivalTally(s).rows.filter((r) => r.revived).length, 0);
  s.settings.threshold = 'gte';
  s.settings.attendees = 5; // 有人到場但沒投票
  assert.equal(revivalTally(s).need, 3);
});

test('復活作品在結果公布後才加入複審名單', () => {
  const s = base('revival');
  s.revival.ballots = { a: { ids: ['r2'] }, b: { ids: ['r2'] } };
  assert.deepEqual(finalWorks(s).map((w) => w.id), ['f1', 'f2']);
  s.phase = 'revival_result';
  assert.deepEqual(finalWorks(s).map((w) => w.id), ['f1', 'f2', 'r2']);
});

test('複審選票必須是 1..N 不重複', () => {
  const works = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.equal(validateScores({ a: 3, b: 2, c: 1 }, works), null);
  assert.match(validateScores({ a: 3, b: 3, c: 1 }, works), /只能使用一次/);
  assert.match(validateScores({ a: 3, b: 2 }, works), /全部 3 部/);
  assert.match(validateScores({ a: 4, b: 2, c: 1 }, works), /1 到 3/);
  assert.match(validateScores({ a: 3, b: 2, x: 1 }, works), /全部 3 部/);
});

test('複審加總排序', () => {
  const s = base('final');
  s.works.finalist.push({ id: 'f3', title: '己' });
  s.final.ballots = {
    a: { scores: { f1: 3, f2: 1, f3: 2 } },
    b: { scores: { f1: 1, f2: 3, f3: 2 } },
    c: { scores: { f1: 2, f2: 3, f3: 1 } },
  };
  const t = finalTally(s);
  assert.deepEqual(t.rows.map((r) => [r.id, r.total, r.rank]), [['f2', 7, 1], ['f1', 6, 2], ['f3', 5, 3]]);
  assert.deepEqual(t.ties, []);
});

test('總分相同就並列，交給驟死賽決定；驟死賽同票可再一輪', () => {
  const s = base('final');
  s.works.finalist.push({ id: 'f3', title: '己' });
  s.final.ballots = {
    a: { scores: { f1: 3, f2: 1, f3: 2 } },
    b: { scores: { f1: 1, f2: 3, f3: 2 } },
  };
  // f1=4, f2=4, f3=4 → 三部同分並列第一（不再比最高分次數）
  let t = finalTally(s);
  assert.deepEqual(t.rows.map((r) => [r.rank, r.tied]), [[1, true], [1, true], [1, true]]);
  assert.deepEqual(t.ties.map((x) => [x.rank, [...x.ids].sort()]), [[1, ['f1', 'f2', 'f3']]]);

  // 驟死賽第一輪：f2 2 票、f1 1 票、f3 1 票 → f2 第一，f1 與 f3 仍並列第二
  s.final.runoffs = [{ ids: ['f1', 'f2', 'f3'], status: 'closed', ballots: { a: 'f2', b: 'f2', c: 'f1', d: 'f3' } }];
  t = finalTally(s);
  assert.deepEqual(Object.fromEntries(t.rows.map((r) => [r.id, [r.rank, r.tied]])), { f2: [1, false], f1: [2, true], f3: [2, true] });
  assert.deepEqual(t.ties.map((x) => [x.rank, [...x.ids].sort()]), [[2, ['f1', 'f3']]]);

  // 進行中的驟死賽不影響結果
  s.final.runoffs.push({ ids: ['f3', 'f1'], status: 'open', ballots: { a: 'f3' } });
  assert.deepEqual(finalTally(s).ties.length, 1);

  // 第二輪截止：f3 勝出
  s.final.runoffs[1].status = 'closed';
  t = finalTally(s);
  assert.deepEqual(t.rows.map((r) => [r.id, r.rank]), [['f2', 1], ['f3', 2], ['f1', 3]]);
  assert.deepEqual(t.ties, []);
});

test('閱讀作品階段：複審作品自動包含入圍與復活作品', () => {
  const s = base('reading');
  s.revival.ballots = { a: { ids: ['r3'] }, b: { ids: ['r3'] } };
  assert.deepEqual(finalWorks(s).map((w) => [w.id, w.revived]), [['f1', false], ['f2', false], ['r3', true]]);
  s.phase = 'final';
  assert.deepEqual(finalWorks(s).map((w) => w.id), ['f1', 'f2', 'r3']);
});

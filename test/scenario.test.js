// 情境模擬：真的啟動伺服器（暫存資料夾），從頭到尾跑一次活動，加上各種邊界與攻擊情境。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PASSWORD = 'scenario-test-password';
const TEXTS = {
  海森堡的心事: { body: '那時的我並不清楚', notes: ['註1'] },
  改名字: { body: '算命仙告訴我', notes: [] },
};

let dataDir;
let server;
let port = 0;

async function start() {
  port = 20000 + Math.floor(Math.random() * 20000);
  server = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), DATA_DIR: dataDir, ADMIN_PASSWORD: PASSWORD, DATABASE_URL: '', RENDER: '', NODE_ENV: 'test', TRUST_PROXY: '1',
      WORK_TEXTS: zlib.gzipSync(JSON.stringify(TEXTS)).toString('base64'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  server.stdout.on('data', (d) => { out += d; });
  server.stderr.on('data', (d) => { out += d; });
  for (let i = 0; i < 100; i++) {
    if (out.includes('[server]')) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`server did not start:\n${out}`);
}
async function stop() {
  if (!server) return;
  const done = new Promise((r) => server.once('exit', r));
  server.kill();
  await done;
  server = null;
}

async function call(p, { body, voter, admin, raw, headers = {} } = {}) {
  const h = { 'content-type': 'application/json', ...headers };
  if (voter) h['x-voter-token'] = voter;
  if (admin) h['x-admin-token'] = admin;
  const res = await fetch(`http://127.0.0.1:${port}${p}`, {
    method: body !== undefined || raw !== undefined ? 'POST' : 'GET', headers: h,
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

let ADMIN;
const A = (p, body) => call(p, { body, admin: ADMIN });
const phase = async (p) => { const r = await A('/api/admin/phase', { phase: p }); assert.equal(r.status, 200, `phase ${p}: ${JSON.stringify(r.data)}`); return r.data; };
const adminState = async () => (await call('/api/admin/state', { admin: ADMIN })).data;
async function join(name) {
  const r = await call('/api/join', { body: { name } });
  assert.equal(r.status, 200, `join ${name}: ${JSON.stringify(r.data)}`);
  return r.data.token;
}
async function judges(names) {
  const tokens = {};
  for (const n of names) tokens[n] = await join(n);
  assert.equal((await A('/api/admin/approve', { all: true })).status, 200);
  return tokens;
}
const scoresFor = (works, perm) => Object.fromEntries(works.map((w, i) => [w.id, perm[i]]));

test.before(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wen-scenario-'));
  await start();
  ADMIN = (await call('/api/admin/login', { body: { password: PASSWORD } })).data.token;
  assert.ok(ADMIN);
});
test.after(async () => {
  await stop();
  await fs.rm(dataDir, { recursive: true, force: true });
});

test('完整流程：加入核准、敗部復活、閱讀、複審、逐部開票、驟死賽', async () => {
  await A('/api/admin/reset', { scope: 'all' });
  const t = await judges(['小明', '小華', '阿美', '老王']);

  // 待核准的人不能投票、不能讀全文
  const pending = await join('路人甲');
  await phase('revival');
  assert.equal((await call('/api/revival', { body: { ids: ['r1'] }, voter: pending })).status, 403);
  // 敗部復活投票中不能新加入
  assert.equal((await call('/api/join', { body: { name: '遲到的人' } })).status, 409);

  // 主持人也加入投票（不用核准）
  const host = (await A('/api/admin/self-join', { name: 'luz' })).data.token;
  assert.ok(host);
  t.luz = host;

  const rv = { 小明: ['r1', 'r6'], 小華: ['r1'], 阿美: ['r6', 'r3'], 老王: ['r1', 'r6'], luz: [] };
  for (const [n, ids] of Object.entries(rv)) assert.equal((await call('/api/revival', { body: { ids }, voter: t[n] })).status, 200);
  // 修改選票：以最後一次為準
  await call('/api/revival', { body: { ids: ['r1', 'r6'] }, voter: t.luz });

  await phase('revival_result');
  // 揭曉前，一般人看不到票數
  let pub = (await call('/api/state')).data;
  assert.ok(pub.revival.rows.every((r) => r.votes === null));
  await A('/api/admin/reveal', { stage: 'revival', action: 'all' });
  pub = (await call('/api/state')).data;
  assert.deepEqual(pub.revival.rows.filter((r) => r.revived).map((r) => r.id).sort(), ['r1', 'r6']);

  // 閱讀作品：開放加入、核准後才能讀全文
  await phase('reading');
  const late = await join('遲到的人');
  assert.equal((await call('/api/texts', { voter: late })).status, 403);
  // 主持人拒絕不認識的人，核准遲到的評審
  const pend = (await adminState()).pending;
  assert.equal((await A('/api/admin/reject', { id: pend.find((p) => p.name === '路人甲').id })).status, 200);
  assert.equal((await call('/api/texts', { voter: pending })).status, 401);
  await A('/api/admin/approve', { id: pend.find((p) => p.name === '遲到的人').id });
  t.遲到的人 = late;
  const tx = await call('/api/texts', { voter: late });
  assert.equal(tx.status, 200);
  assert.deepEqual(tx.data.works.map((w) => w.id), ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'r1', 'r6']);
  assert.equal(tx.data.works[0].body, TEXTS.海森堡的心事.body);
  assert.equal(tx.data.works.find((w) => w.id === 'r1').body, TEXTS.改名字.body);
  assert.equal((await call('/api/texts')).status, 401);

  // 複審：分數驗證
  await phase('final');
  const works = (await call('/api/state')).data.final.works;
  assert.equal(works.length, 8);
  assert.equal((await call('/api/join', { body: { name: '又遲到' } })).status, 409);
  const bad = [
    {},
    { scores: scoresFor(works, [1, 1, 2, 3, 4, 5, 6, 7]) },
    { scores: scoresFor(works.slice(0, 7), [1, 2, 3, 4, 5, 6, 7]) },
    { scores: { ...scoresFor(works, [1, 2, 3, 4, 5, 6, 7, 8]), r2: 3 } },
    { scores: scoresFor(works, [0, 2, 3, 4, 5, 6, 7, 8]) },
    { scores: scoresFor(works, [1.5, 2, 3, 4, 5, 6, 7, 8]) },
    { scores: scoresFor(works, ['8', 2, 3, 4, 5, 6, 7, 1]) },
  ];
  for (const b of bad) assert.equal((await call('/api/final', { body: b, voter: t.小明 })).status, 400, JSON.stringify(b));
  // f1 與 f2 同分 30（四人）＋遲到的人與主持人也投
  const perms = {
    小明: [8, 7, 6, 5, 4, 3, 2, 1], 小華: [7, 8, 6, 5, 4, 3, 2, 1],
    阿美: [8, 7, 1, 2, 3, 4, 5, 6], 老王: [7, 8, 1, 2, 3, 4, 5, 6],
    luz: [1, 2, 8, 7, 6, 5, 4, 3], 遲到的人: [2, 1, 8, 7, 6, 5, 4, 3],
  };
  for (const [n, p] of Object.entries(perms)) assert.equal((await call('/api/final', { body: { scores: scoresFor(works, p) }, voter: t[n] })).status, 200, n);
  // 投票中預設不公開分數
  assert.equal((await call('/api/state')).data.final.tally, null);

  await phase('final_result');
  pub = (await call('/api/state')).data;
  assert.equal(pub.final.revealed, 0);
  assert.deepEqual(pub.final.tally.rows, []);
  assert.ok(pub.final.detail.every((d) => Object.keys(d.scores).length === 0), '還沒開的作品分數不能送出去');
  // 驟死賽要等全部開完
  assert.equal((await A('/api/admin/runoff', { action: 'start', ids: ['f1', 'f2'] })).status, 409);

  const order = (await adminState()).final.order;
  for (let k = 1; k <= order.length; k++) {
    await A('/api/admin/reveal', { stage: 'final', action: 'next' });
    pub = (await call('/api/state')).data;
    assert.equal(pub.final.revealed, k);
    assert.deepEqual(pub.final.order, order.slice(0, k));
    assert.deepEqual(new Set(pub.final.tally.rows.map((r) => r.id)), new Set(order.slice(0, k)));
    for (const d of pub.final.detail) assert.deepEqual(Object.keys(d.scores).sort(), order.slice(0, k).sort());
    assert.ok(!/\d+ 分/.test(pub.log[0].message), '動態不能爆雷');
  }
  // 收回一部又開回來
  await A('/api/admin/reveal', { stage: 'final', action: 'prev' });
  assert.equal((await call('/api/state')).data.final.revealed, order.length - 1);
  await A('/api/admin/reveal', { stage: 'final', action: 'next' });

  pub = (await call('/api/state')).data;
  const totals = Object.fromEntries(pub.final.tally.rows.map((r) => [r.id, r.total]));
  assert.equal(totals.f1, 33);
  assert.equal(totals.f2, 33);
  const tie = pub.final.tally.ties.find((x) => x.rank === 1);
  assert.deepEqual([...tie.ids].sort(), ['f1', 'f2']);

  // 驟死賽
  assert.equal((await A('/api/admin/runoff', { action: 'start', ids: ['f1', 'f3'] })).status, 400);
  assert.equal((await A('/api/admin/runoff', { action: 'start', ids: ['f2', 'f1'] })).status, 200);
  assert.equal((await A('/api/admin/runoff', { action: 'start', ids: ['f2', 'f1'] })).status, 409);
  assert.equal((await call('/api/runoff', { body: { pick: 'f3' }, voter: t.小明 })).status, 400);
  assert.equal((await call('/api/runoff', { body: { pick: 'f1' }, voter: pending })).status, 401);
  assert.equal((await call('/api/runoff', { body: { pick: 'f1' } })).status, 401);
  for (const [n, p] of [['小明', 'f1'], ['小華', 'f2'], ['阿美', 'f1'], ['老王', 'f2']]) {
    assert.equal((await call('/api/runoff', { body: { pick: p }, voter: t[n] })).status, 200);
  }
  pub = (await call('/api/state', { voter: t.小明 })).data;
  assert.equal(pub.final.runoff.ballots, 4);
  assert.equal(pub.final.runoff.mine, 'f1');
  assert.equal(pub.final.runoff.votes, undefined, '進行中不公開票數');
  await A('/api/admin/runoff', { action: 'close' });
  pub = (await call('/api/state')).data;
  assert.ok(pub.final.tally.ties.some((x) => x.rank === 1), '2:2 仍同分');
  // 第二輪：f2 勝
  await A('/api/admin/runoff', { action: 'start', ids: ['f1', 'f2'] });
  for (const [n, p] of [['小明', 'f2'], ['小華', 'f2'], ['阿美', 'f1']]) await call('/api/runoff', { body: { pick: p }, voter: t[n] });
  await A('/api/admin/runoff', { action: 'close' });
  pub = (await call('/api/state')).data;
  assert.deepEqual(pub.final.tally.rows.slice(0, 2).map((r) => [r.id, r.rank]), [['f2', 1], ['f1', 2]]);
  // 收回上一輪 → 回到同分
  await A('/api/admin/runoff', { action: 'undo' });
  assert.ok((await call('/api/state')).data.final.tally.ties.some((x) => x.rank === 1));

  const csv = await fetch(`http://127.0.0.1:${port}/api/admin/export.csv`, { headers: { 'x-admin-token': ADMIN } }).then((r) => r.text());
  assert.match(csv, /驟死賽 第 1 輪/);
  assert.match(csv, /luz/);
});

test('敗部復活結果鎖定：移除評審、改門檻都不影響；退回階段保留揭曉進度', async () => {
  await A('/api/admin/reset', { scope: 'all' });
  const t = await judges(['甲', '乙', '丙', '丁']);
  await phase('revival');
  for (const [n, ids] of Object.entries({ 甲: ['r1'], 乙: ['r1'], 丙: ['r2'], 丁: [] })) await call('/api/revival', { body: { ids }, voter: t[n] });
  await phase('revival_result');
  let a = await adminState();
  assert.equal(a.revival.attendees, 4);
  assert.equal(a.revival.need, 2);
  assert.deepEqual(a.revival.rows.filter((r) => r.revived).map((r) => r.id), ['r1']);

  // 開始揭曉後鎖定
  await A('/api/admin/reveal', { stage: 'revival', action: 'next' });
  assert.equal((await A('/api/admin/settings', { threshold: 'gt' })).status, 409);
  assert.equal((await A('/api/admin/settings', { attendees: 10 })).status, 409);
  assert.equal((await A('/api/admin/settings', { showVoted: false })).status, 200);

  // 移除已投票的評審 → 結果不變
  const gone = a.voters.find((v) => v.name === '乙');
  await A('/api/admin/voter/delete', { id: gone.id });
  a = await adminState();
  assert.equal(a.revival.attendees, 4);
  assert.deepEqual(a.revival.rows.filter((r) => r.revived).map((r) => r.id), ['r1']);
  assert.equal(a.revival.rows.find((r) => r.id === 'r1').votes, 2);

  // 往後到閱讀，再退回結果公布：已揭曉的不會被收回
  await A('/api/admin/reveal', { stage: 'revival', action: 'all' });
  await phase('reading');
  await phase('revival_result');
  a = await adminState();
  assert.equal(a.reveal.revival, a.revival.rows.length);
  assert.equal((await call('/api/state')).data.revival.rows.filter((r) => r.revealed).length, a.revival.rows.length);

  // 重新開放敗部復活投票＝重投：離開者的票不再保留
  await phase('revival');
  a = await adminState();
  assert.equal(a.revival.ballots, 3);
});

test('換手機：同名申請要核准，核准後舊裝置失效、選票接回', async () => {
  await A('/api/admin/reset', { scope: 'all' });
  const t = await judges(['小明']);
  await phase('revival');
  await call('/api/revival', { body: { ids: ['r2'] }, voter: t.小明 });
  // 投票中也能申請換裝置
  const r = await call('/api/join', { body: { name: '小明' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.state.me.rebind, true);
  const pid = (await adminState()).pending[0].id;
  await A('/api/admin/approve', { id: pid });
  assert.equal((await call('/api/state', { voter: t.小明 })).data.me, null, '舊裝置登出');
  const me = (await call('/api/state', { voter: r.data.token })).data.me;
  assert.equal(me.name, '小明');
  assert.deepEqual(me.revival, ['r2']);
  // 舊裝置不能再投
  assert.equal((await call('/api/revival', { body: { ids: [] }, voter: t.小明 })).status, 401);
});

test('安全：權限、竄改請求、暴力登入、超大請求、名字清理', async () => {
  await A('/api/admin/reset', { scope: 'all' });
  // 沒有登入不能用後台
  for (const p of ['/api/admin/state', '/api/admin/export.csv']) assert.equal((await call(p)).status, 401);
  for (const p of ['phase', 'reveal', 'settings', 'works', 'approve', 'reject', 'restore', 'backup', 'voter/delete', 'reset', 'runoff', 'self-join']) {
    assert.equal((await call(`/api/admin/${p}`, { body: {}, admin: 'forged.token' })).status, 401, p);
  }
  // 名字：控制字元、雙向文字、過長
  const tok = await join('‮abc​\u0007  評審\n名字很長很長很長很長很長很長很長很長很長');
  await A('/api/admin/approve', { all: true });
  const me = (await call('/api/state', { voter: tok })).data.me;
  assert.ok(!/[\u0000-\u001f​‮]/.test(me.name));
  assert.ok(me.name.length <= 20);
  // 空白名字
  assert.equal((await call('/api/join', { body: { name: '   ​ ' } })).status, 400);
  // 不在投票階段
  assert.equal((await call('/api/revival', { body: { ids: [] }, voter: tok })).status, 409);
  assert.equal((await call('/api/final', { body: { scores: {} }, voter: tok })).status, 409);
  // 竄改敗部復活選票
  await phase('revival');
  for (const ids of [['f1'], 'r1', [{}], Array(50).fill('r1'), null]) {
    assert.equal((await call('/api/revival', { body: { ids }, voter: tok })).status, 400, JSON.stringify(ids));
  }
  // 重複作品只算一次
  await call('/api/revival', { body: { ids: ['r1', 'r1'] }, voter: tok });
  assert.equal((await adminState()).revival.rows.find((r) => r.id === 'r1').votes, 1);
  // 壞掉的 JSON、超大請求
  assert.equal((await call('/api/revival', { raw: '{bad', voter: tok })).status, 400);
  assert.equal((await call('/api/join', { raw: JSON.stringify({ name: 'x'.repeat(70000) }) })).status, 413);
  // 超長憑證
  assert.equal((await call('/api/revival', { body: { ids: [] }, voter: 'x'.repeat(500) })).status, 401);
  // 不存在的 API、路徑穿越
  assert.equal((await call('/api/nope')).status, 404);
  const trav = await fetch(`http://127.0.0.1:${port}/..%2f..%2fpackage.json`);
  assert.notEqual(trav.status, 200, 'path traversal');
  // 安全標頭
  const res = await fetch(`http://127.0.0.1:${port}/`);
  assert.match(res.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
});

test('多人同時投票：40 位評審同時送出，全部計入', async () => {
  await A('/api/admin/reset', { scope: 'all' });
  const names = Array.from({ length: 40 }, (_, i) => `評審${i + 1}`);
  const t = {};
  await Promise.all(names.map(async (n) => { t[n] = await join(n); }));
  await A('/api/admin/approve', { all: true });
  assert.equal((await adminState()).voters.length, 40);
  await phase('revival');
  await Promise.all(names.map((n, i) => call('/api/revival', { body: { ids: i % 2 ? ['r1'] : ['r2', 'r3'] }, voter: t[n] })));
  await phase('revival_result');
  const a = await adminState();
  assert.equal(a.revival.ballots, 40);
  assert.equal(a.revival.rows.find((r) => r.id === 'r1').votes, 20);
  await phase('reading');
  await phase('final');
  const works = (await call('/api/state')).data.final.works;
  const n = works.length;
  const results = await Promise.all(names.map((nm, i) => call('/api/final', {
    body: { scores: scoresFor(works, works.map((_, k) => ((k + i) % n) + 1)) }, voter: t[nm],
  })));
  assert.ok(results.every((r) => r.status === 200));
  assert.equal((await adminState()).final.ballots, 40);
});

test('還原備份與重新啟動：資料不遺失，舊格式備份也能還原', async () => {
  await A('/api/admin/reset', { scope: 'all' });
  const t = await judges(['甲', '乙']);
  await phase('revival');
  await call('/api/revival', { body: { ids: ['r1'] }, voter: t.甲 });
  await A('/api/admin/backup', {});

  // 模擬舊版本留下的備份（沒有 runoffs、reveal、pending 等欄位）
  const file = path.join(dataDir, 'backups');
  const list = (await adminState()).backups;
  const latest = list[0];
  const bfile = (await fs.readdir(file)).find((f) => f.startsWith(String(latest.id)));
  if (bfile) {
    const raw = JSON.parse(await fs.readFile(path.join(file, bfile), 'utf8'));
    const data = raw.data ?? raw;
    delete data.final.runoffs; delete data.reveal; delete data.pending;
    if (raw.data) raw.data = data;
    await fs.writeFile(path.join(file, bfile), JSON.stringify(raw));
  }
  await call('/api/revival', { body: { ids: ['r2'] }, voter: t.乙 });
  const r = await A('/api/admin/restore', { id: latest.id });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  let a = await adminState();
  assert.equal(a.revival.ballots, 1);
  // 還原後的流程仍然正常（含驟死賽需要的欄位）
  await phase('revival_result');
  await phase('reading');
  await phase('final');
  await phase('final_result');
  assert.equal((await A('/api/admin/reveal', { stage: 'final', action: 'all' })).status, 200);

  // 重新啟動伺服器：資料還在，舊的登入憑證仍有效（同一個密碼）
  await stop();
  await start();
  a = await adminState();
  assert.ok(a, '重啟後主持人憑證仍有效');
  assert.equal(a.phase, 'final_result');
  assert.equal(a.voters.length, 2);
  assert.equal((await call('/api/state', { voter: t.甲 })).data.me.name, '甲');
});

test('暴力猜密碼會被暫時鎖住，鎖住期間連正確密碼也不接受', async () => {
  let locked = false;
  for (let i = 0; i < 12; i++) {
    const r = await call('/api/admin/login', { body: { password: `wrong-${i}` } });
    if (r.status === 429) { locked = true; break; }
    assert.equal(r.status, 401);
  }
  assert.ok(locked);
  assert.equal((await call('/api/admin/login', { body: { password: PASSWORD } })).status, 429);
});

// 送出很慢的請求（手機訊號差）：先送標頭與一半內容，等主持人操作後才送完
function slowPost(p, body, headers) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': data.length, ...headers } }, (res) => {
      let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve({ status: res.statusCode, data: t }));
    });
    req.on('error', reject);
    req.write(data.subarray(0, 5));
    resolve.finish = () => req.end(data.subarray(5));
    slowPost.finish = () => req.end(data.subarray(5));
  });
}

test('訊號差：投票送到一半主持人就截止，這張票不能算', async () => {
  await A('/api/admin/reset', { scope: 'all' });
  const t = await judges(['慢', '快']);
  await phase('revival');
  const pending = slowPost('/api/revival', { ids: ['r1', 'r2', 'r3'] }, { 'x-voter-token': t.慢 });
  await new Promise((r) => setTimeout(r, 100));
  await call('/api/revival', { body: { ids: [] }, voter: t.快 });
  await phase('revival_result');
  await A('/api/admin/reveal', { stage: 'revival', action: 'all' });
  slowPost.finish();
  const r = await pending;
  assert.equal(r.status, 409, r.data);
  assert.equal((await adminState()).revival.ballots, 1);

  // 複審也一樣
  await phase('reading');
  await phase('final');
  const works = (await call('/api/state')).data.final.works;
  const p2 = slowPost('/api/final', { scores: scoresFor(works, works.map((_, i) => i + 1)) }, { 'x-voter-token': t.慢 });
  await new Promise((r) => setTimeout(r, 100));
  await phase('final_result');
  slowPost.finish();
  assert.equal((await p2).status, 409);
  assert.equal((await adminState()).final.ballots, 0);
});

test('訊號差：投票送到一半被移除，伺服器不能壞掉、票不能算', async () => {
  await A('/api/admin/reset', { scope: 'all' });
  const t = await judges(['甲', '乙']);
  await phase('revival');
  const pending = slowPost('/api/revival', { ids: ['r1'] }, { 'x-voter-token': t.甲 });
  await new Promise((r) => setTimeout(r, 100));
  const id = (await adminState()).voters.find((v) => v.name === '甲').id;
  await A('/api/admin/voter/delete', { id });
  slowPost.finish();
  const r = await pending;
  assert.equal(r.status, 401, r.data);
  assert.equal((await adminState()).revival.ballots, 0);
  assert.equal((await call('/api/state')).status, 200);
});

test('複審截止後移除評審：複審與驟死賽結果不變；重新開放複審則重投', async () => {
  await A('/api/admin/reset', { scope: 'all' });
  const t = await judges(['甲', '乙', '丙']);
  await phase('revival'); await phase('revival_result'); await phase('reading'); await phase('final');
  const works = (await call('/api/state')).data.final.works;
  await call('/api/final', { body: { scores: scoresFor(works, [6, 5, 4, 3, 2, 1]) }, voter: t.甲 });
  await call('/api/final', { body: { scores: scoresFor(works, [5, 6, 4, 3, 2, 1]) }, voter: t.乙 });
  await call('/api/final', { body: { scores: scoresFor(works, [1, 2, 3, 4, 5, 6]) }, voter: t.丙 });
  await phase('final_result');
  await A('/api/admin/reveal', { stage: 'final', action: 'all' });
  const before = (await call('/api/state')).data.final.tally.rows.map((r) => [r.id, r.total, r.rank]);
  const id = (await adminState()).voters.find((v) => v.name === '丙').id;
  const del = await A('/api/admin/voter/delete', { id });
  assert.match(del.data.log[0].message, /保留/);
  const pub = (await call('/api/state')).data;
  assert.deepEqual(pub.final.tally.rows.map((r) => [r.id, r.total, r.rank]), before);
  assert.equal(pub.final.ballots, 3);
  assert.ok(pub.final.detail.some((d) => d.label === '丙'), '明細保留離開者名字');
  // 重新開放複審投票：離開者的票不保留
  await phase('final');
  assert.equal((await adminState()).final.ballots, 2);
});

test('核准：同名申請不會讓人消失、人數上限前先檢查', async () => {
  await A('/api/admin/reset', { scope: 'all' });
  await A('/api/admin/settings', { requireApproval: true });
  const a = await join('同名');
  // 主持人在核准前自己用了同一個名字
  await A('/api/admin/self-join', { name: '同名' });
  const pid = (await adminState()).pending.find((p) => p.name === '同名').id;
  const r = await A('/api/admin/approve', { id: pid });
  assert.equal(r.status, 409);
  assert.ok((await adminState()).pending.some((p) => p.id === pid), '申請還在，主持人可以拒絕或請對方換名字');
  assert.equal((await call('/api/state', { voter: a })).data.me.pending, true);
  // 全部拒絕
  await join('垃圾1'); await join('垃圾2');
  assert.equal((await A('/api/admin/reject', { all: true })).status, 200);
  assert.equal((await adminState()).pending.length, 0);
});

test('主持人兩台裝置同時按「揭曉下一個」：只揭曉一個', async () => {
  await A('/api/admin/reset', { scope: 'all' });
  const t = await judges(['甲']);
  await phase('revival');
  await call('/api/revival', { body: { ids: ['r1'] }, voter: t.甲 });
  await phase('revival_result');
  const rs = await Promise.all([1, 2, 3].map(() => A('/api/admin/reveal', { stage: 'revival', action: 'next', at: 0 })));
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409, 409]);
  assert.equal((await adminState()).reveal.revival, 1);
});

test('壞掉的資料檔：伺服器仍能啟動並從空白開始，不會整站掛掉', async () => {
  await stop();
  await fs.writeFile(path.join(dataDir, 'state.json'), '{"phase": "revi');
  await start();
  assert.equal((await call('/api/state')).status, 200);
  await stop();
  await fs.writeFile(path.join(dataDir, 'state.json'), JSON.stringify({ phase: 'nonsense', voters: null, final: {}, settings: {} }));
  await start();
  const s = (await call('/api/state')).data;
  assert.equal(s.phase, 'waiting');
  assert.equal((await call('/api/admin/state', { admin: ADMIN })).status, 200);
});

test('奇怪的網址與竄改的請求內容：只回錯誤，伺服器不會當掉', async () => {
  // 壞掉的網址編碼以前會讓整個伺服器停掉
  const bad = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port, path: '/%E0%A4%A' }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', () => resolve('ERR'));
  });
  assert.equal(bad, 400);
  assert.equal((await call('/healthz')).status, 200);
  for (const p of ['/api/join', '/api/revival', '/api/final', '/api/runoff', '/api/admin/phase', '/api/admin/settings', '/api/admin/reveal', '/api/admin/approve']) {
    for (const raw of ['null', '[]', '123', '"x"']) {
      const r = await call(p, { raw, admin: ADMIN });
      assert.ok(r.status < 500, `${p} ${raw} -> ${r.status}`);
    }
  }
  // 名字送物件不會變成「[object Object]」
  assert.equal((await call('/api/join', { body: { name: { a: 1 } } })).status, 400);
  assert.equal((await call('/healthz')).status, 200);
});

test('驟死賽進行中不能收回作品；投票結束後不能再核准新評審', async () => {
  await A('/api/admin/reset', { scope: 'all' });
  await A('/api/admin/settings', { requireApproval: true });
  const t = await judges(['甲', '乙']);
  await phase('revival'); await phase('revival_result'); await phase('reading');
  await join('遲到的人');  // 申請放著沒核准
  await phase('final');
  const works = (await call('/api/state')).data.final.works;
  await call('/api/final', { body: { scores: scoresFor(works, [6, 5, 4, 3, 2, 1]) }, voter: t.甲 });
  await call('/api/final', { body: { scores: scoresFor(works, [1, 2, 3, 4, 5, 6]) }, voter: t.乙 });
  await phase('final_result');
  await A('/api/admin/reveal', { stage: 'final', action: 'all' });
  const pid = (await adminState()).pending.find((p) => p.name === '遲到的人').id;
  assert.equal((await A('/api/admin/approve', { id: pid })).status, 409, '投票結束後新加入的人不能在驟死賽投票');
  const tie = (await adminState()).final.tally.ties[0];
  assert.equal((await A('/api/admin/runoff', { action: 'start', ids: tie.ids })).status, 200);
  assert.equal((await A('/api/admin/reveal', { stage: 'final', action: 'prev' })).status, 409);
  assert.equal((await A('/api/admin/reveal', { stage: 'final', action: 'reset' })).status, 409);
  assert.equal((await A('/api/admin/runoff', { action: 'cancel' })).status, 200);
  assert.equal((await A('/api/admin/reveal', { stage: 'final', action: 'prev' })).status, 200);
});

test('暴力猜密碼時每次換假 IP（偽造 X-Forwarded-For）也會被擋下', async () => {
  await stop(); await start();  // 重新開始計次
  let locked = 0;
  for (let i = 0; i < 40; i++) {
    const r = await call('/api/admin/login', { body: { password: `wrong-${i}` }, headers: { 'x-forwarded-for': `10.9.${i}.1` } });
    if (r.status === 429) { locked = i; break; }
    assert.equal(r.status, 401);
  }
  assert.ok(locked > 0 && locked <= 31, `第 ${locked} 次才擋下`);
  // 已經登入的主持人不受影響
  assert.equal((await call('/api/admin/state', { admin: ADMIN })).status, 200);
});

test('「全部核准」不會順便核准冒名的換裝置申請', async () => {
  await A('/api/admin/reset', { scope: 'all' });
  await A('/api/admin/settings', { requireApproval: true });
  const t = await judges(['本人']);
  const fake = await join('本人');   // 有人冒用「本人」的名字
  await join('新評審');
  assert.equal((await A('/api/admin/approve', { all: true })).status, 200);
  const s = await adminState();
  assert.deepEqual(s.pending.map((p) => p.name), ['本人'], '換裝置申請還在等逐筆確認');
  assert.equal((await call('/api/state', { voter: t.本人 })).data.me.name, '本人', '原本的裝置沒有被登出');
  assert.equal((await call('/api/state', { voter: fake })).data.me.pending, true);
  assert.equal((await A('/api/admin/approve', { all: true })).status, 409);
});

test('大螢幕投放文本：只有主持人能操作，翻頁不會超出範圍，公開狀態不含全文', async () => {
  await A('/api/admin/reset', { scope: 'all' });
  assert.equal((await call('/api/admin/screen', { body: { id: 'f1' } })).status, 401);
  assert.equal((await A('/api/admin/screen', { id: 'r1' })).status, 400, '還沒復活的作品不能投放');
  assert.equal((await A('/api/admin/screen', { id: 'f1' })).status, 200);
  await A('/api/admin/screen', { pages: 3, for: 'f2' });  // 舊畫面的回報不算
  assert.equal((await call('/api/state')).data.screen.pages, 1);
  await A('/api/admin/screen', { pages: 3, for: 'f1' });
  for (let i = 0; i < 5; i++) await A('/api/admin/screen', { step: 1 });
  let pub = (await call('/api/state')).data;
  assert.deepEqual(pub.screen, { id: 'f1', page: 2, pages: 3, size: 2 });
  assert.ok(!JSON.stringify(pub).includes('那時的我並不清楚'), '公開狀態不能有全文');
  await A('/api/admin/screen', { pages: 2, for: 'f1' });  // 字變大頁數變少：頁碼跟著收回
  assert.equal((await call('/api/state')).data.screen.page, 1);
  assert.equal((await A('/api/admin/screen', { step: 5 })).status, 400);
  assert.equal((await A('/api/admin/screen', { size: 9 })).status, 400);
  await A('/api/admin/screen', { id: null });
  pub = (await call('/api/state')).data;
  assert.equal(pub.screen.id, null);
  assert.match(pub.log[0].message, /停止投放/);
});

test('投影模式：獨立密碼，只能看全文與翻頁，沒有後台權限；改密碼後舊登入失效', async () => {
  await stop(); await start();  // 前面的測試故意輸錯密碼，重新開始計次
  await A('/api/admin/reset', { scope: 'all' });
  assert.equal((await call('/api/screen/login', { body: { password: 'whatever' } })).status, 401, '還沒設定投影密碼');
  assert.equal((await call('/api/admin/screen-password', { body: { password: 'projector1' } })).status, 401, '只有主持人能設定');
  assert.equal((await A('/api/admin/screen-password', { password: '123' })).status, 400);
  assert.equal((await A('/api/admin/screen-password', { password: PASSWORD })).status, 400, '不能跟主持人密碼一樣');
  const set = await A('/api/admin/screen-password', { password: 'projector1' });
  assert.equal(set.status, 200);
  assert.equal(set.data.screenPwSet, true);
  assert.ok(!JSON.stringify((await call('/api/state')).data).includes('screenAuth'), '公開狀態不能有密碼雜湊');
  assert.equal((await call('/api/screen/login', { body: { password: 'wrong-pass' } })).status, 401);
  const tok = (await call('/api/screen/login', { body: { password: 'projector1' } })).data.token;
  assert.ok(tok);
  const H = { 'x-screen-token': tok };
  // 可以讀全文（即使還沒到閱讀階段）
  const tx = await call('/api/texts', { headers: H });
  assert.equal(tx.status, 200);
  assert.ok(tx.data.works.some((w) => w.body?.includes('那時的我並不清楚')));
  // 沒有任何後台權限
  for (const [p, body] of [['/api/admin/state'], ['/api/admin/phase', { phase: 'revival' }], ['/api/admin/screen', { id: 'f1' }], ['/api/admin/screen-password', { password: 'hijacked1' }]]) {
    assert.equal((await call(p, { body, headers: { ...H, 'x-admin-token': tok } })).status, 401, p);
  }
  // 投放中可以翻頁、回報頁數，但不能換作品
  assert.equal((await call('/api/screen', { body: { step: 1 }, headers: H })).status, 409, '沒有投放時不能翻頁');
  await A('/api/admin/screen', { id: 'f1' });
  await call('/api/screen', { body: { pages: 3, for: 'f1' }, headers: H });
  await call('/api/screen', { body: { step: 1, id: 'f2' }, headers: H });
  assert.deepEqual((await call('/api/state')).data.screen, { id: 'f1', page: 1, pages: 3, size: 2 });
  // 更換密碼：舊的投影登入立刻失效
  await A('/api/admin/screen-password', { password: 'projector2' });
  assert.equal((await call('/api/texts', { headers: H })).status, 401);
  assert.equal((await call('/api/screen', { body: { step: 1 }, headers: H })).status, 401);
  // 停用
  await A('/api/admin/screen-password', { password: null });
  assert.equal((await call('/api/screen/login', { body: { password: 'projector2' } })).status, 401);
});

test('人氣遺珠獎：排除前三名、截止前不公開、截止後不能再投', async () => {
  await A('/api/admin/reset', { scope: 'all' });
  const t = await judges(['甲', '乙', '丙', '丁']);
  await phase('final');
  const works = (await call('/api/state')).data.final.works;
  assert.equal(works.length, 6);
  // 名次：f1 > f2 > f3 > f4 > f5 > f6
  for (const n of Object.keys(t)) assert.equal((await call('/api/final', { body: { scores: scoresFor(works, [6, 5, 4, 3, 2, 1]) }, voter: t[n] })).status, 200);
  assert.equal((await call('/api/popular', { body: { pick: 'f4' }, voter: t.甲 })).status, 409, '還沒到人氣遺珠獎');
  await phase('final_result');
  await A('/api/admin/reveal', { stage: 'final', action: 'all' });
  await phase('popular');
  let pub = (await call('/api/state', { voter: t.甲 })).data;
  assert.deepEqual(pub.popular.eligible.map((w) => w.id), ['f4', 'f5', 'f6']);
  assert.equal((await call('/api/popular', { body: { pick: 'f1' }, voter: t.甲 })).status, 400, '前三名不能投');
  assert.equal((await call('/api/popular', { body: { pick: 'zzz' }, voter: t.甲 })).status, 400);
  assert.equal((await call('/api/popular', { body: { pick: 'f5' } })).status, 401, '沒加入不能投');
  assert.equal((await A('/api/popular', { pick: 'f5' })).status, 401, '主持人憑證不能當選票');
  for (const [n, p] of [['甲', 'f5'], ['乙', 'f5'], ['丙', 'f6'], ['丁', 'f4']]) assert.equal((await call('/api/popular', { body: { pick: p }, voter: t[n] })).status, 200);
  await call('/api/popular', { body: { pick: 'f6' }, voter: t.丁 });  // 改票
  pub = (await call('/api/state')).data;
  assert.equal(pub.popular.results, null, '截止前不公開票數');
  assert.equal(pub.popular.ballots, 4);
  assert.equal((await call('/api/admin/popular', { body: { action: 'close' } })).status, 401, '只有主持人能截止');
  assert.equal((await A('/api/admin/popular', { action: 'close' })).status, 200);
  pub = (await call('/api/state')).data;
  assert.deepEqual(pub.popular.results.filter((r) => r.winner).map((r) => r.id).sort(), ['f5', 'f6'], '同票並列');
  assert.equal((await call('/api/popular', { body: { pick: 'f4' }, voter: t.甲 })).status, 409, '截止後不能投');
  assert.match(pub.log[0].message, /人氣遺珠獎揭曉/);
  // 公布後移除評審：他的票仍然算數，結果不變
  const before = pub.popular.results.map((r) => [r.id, r.votes]);
  const who = (await adminState()).voters.find((v) => v.name === '甲').id;
  assert.equal((await A('/api/admin/voter/delete', { id: who })).status, 200);
  assert.deepEqual((await call('/api/state')).data.popular.results.map((r) => [r.id, r.votes]), before);
});

test('作者認領：不能指認自己、指認截止前不公開、逐步揭曉與獎項、防亂按', async () => {
  // 延續上一個測試的名次：認領順序是 f6 → f1
  const st = await adminState();
  const ids = Object.fromEntries(st.voters.map((v) => [v.name, v.id]));
  const toks = {};
  await A('/api/admin/reset', { scope: 'all' });
  Object.assign(toks, await judges(['甲', '乙', '丙', '丁']));
  const vs = (await adminState()).voters;
  for (const v of vs) ids[v.name] = v.id;
  await phase('final');
  const works = (await call('/api/state')).data.final.works;
  for (const n of Object.keys(toks)) await call('/api/final', { body: { scores: scoresFor(works, [6, 5, 4, 3, 2, 1]) }, voter: toks[n] });
  await phase('final_result');
  await A('/api/admin/reveal', { stage: 'final', action: 'all' });
  assert.equal((await A('/api/admin/claim', { action: 'open', work: 'f6' })).status, 409, '要先切到作者認領');
  assert.equal((await call('/api/state')).data.claim, null, '認領前不公開評審名單');
  await phase('claim');
  let pub = (await call('/api/state', { voter: toks.甲 })).data;
  assert.deepEqual(pub.claim.list.map((w) => w.id), ['f6', 'f5', 'f4', 'f3', 'f2', 'f1'], '從最後一名開始');
  assert.equal((await call('/api/admin/claim', { body: { action: 'open', work: 'f6' } })).status, 401);
  assert.equal((await A('/api/admin/claim', { action: 'open', work: 'f6' })).status, 200);
  const G = (n, target, work = 'f6') => call('/api/claim/guess', { body: { work, target: ids[target] }, voter: toks[n] });
  assert.equal((await G('甲', '甲')).status, 400, '不能指認自己');
  assert.equal((await call('/api/claim/guess', { body: { work: 'f6', target: 'nobody' }, voter: toks.甲 })).status, 400);
  for (const target of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    assert.equal((await call('/api/claim/guess', { body: { work: 'f6', target }, voter: toks.甲 })).status, 400, target);
  }
  assert.equal((await G('甲', '乙', 'f5')).status, 409, '不是目前這部');
  assert.equal((await call('/api/claim/guess', { body: { work: 'f6', target: ids.乙 } })).status, 401);
  for (const [n, x] of [['甲', '乙'], ['乙', '丙'], ['丙', '乙'], ['丁', '乙']]) assert.equal((await G(n, x)).status, 200);
  pub = (await call('/api/state', { voter: toks.甲 })).data;
  assert.equal(pub.claim.current.tally, null, '指認中不公開票數');
  assert.equal(pub.claim.current.mine.guess, ids.乙);
  assert.equal((await call('/api/claim/mine', { body: { work: 'f6' }, voter: toks.乙 })).status, 409, '還沒開放認領');
  assert.equal((await A('/api/admin/claim', { action: 'open', work: 'f5' })).status, 409, '這部還沒完成不能換');
  assert.equal((await A('/api/admin/claim', { action: 'confirm', author: ids.乙 })).status, 409, '要照順序');
  await A('/api/admin/claim', { action: 'close_guess' });
  assert.equal((await G('甲', '丙')).status, 409, '截止後不能再指認');
  pub = (await call('/api/state')).data;
  assert.deepEqual(pub.claim.current.tally.map((x) => [x.name, x.count]), [['乙', 3], ['丙', 1]]);
  await A('/api/admin/claim', { action: 'open_claim' });
  assert.equal((await call('/api/claim/mine', { body: { work: 'f6' }, voter: toks.乙 })).status, 200);
  pub = (await call('/api/state')).data;
  assert.equal(pub.claim.current.claims, 1, '公開只看到人數');
  assert.equal(pub.claim.current.author, undefined);
  assert.equal((await A('/api/admin/claim', { action: 'confirm', author: 'bogus' })).status, 400);
  assert.equal((await A('/api/admin/claim', { action: 'confirm', author: 'constructor' })).status, 400);
  await A('/api/admin/claim', { action: 'confirm', author: ids.乙 });
  pub = (await call('/api/state')).data;
  assert.equal(pub.claim.current.author, '乙');
  assert.deepEqual(pub.claim.current.correct.sort(), ['丁', '丙', '甲'].sort());
  assert.equal(pub.claim.awards, null, '全部揭曉前不公布獎項');
  // 收回後重新確認
  await A('/api/admin/claim', { action: 'undo' });
  assert.equal((await call('/api/state')).data.claim.current.stage, 'claim');
  await A('/api/admin/claim', { action: 'confirm', author: ids.乙 });

  // 其他五部：f5 丙寫的、沒人猜中；其餘作者未到場
  await A('/api/admin/claim', { action: 'open', work: 'f5' });
  for (const [n, x] of [['甲', '乙'], ['乙', '甲'], ['丙', '甲'], ['丁', '乙']]) await G(n, x, 'f5');
  await A('/api/admin/claim', { action: 'close_guess' });
  await A('/api/admin/claim', { action: 'open_claim' });
  await A('/api/admin/claim', { action: 'confirm', author: ids.丙 });
  for (const w of ['f4', 'f3', 'f2', 'f1']) {
    await A('/api/admin/claim', { action: 'open', work: w });
    await A('/api/admin/claim', { action: 'close_guess' });
    await A('/api/admin/claim', { action: 'open_claim' });
    assert.equal((await A('/api/admin/claim', { action: 'confirm', author: 'absent' })).status, 200);
  }
  pub = (await call('/api/state')).data;
  assert.equal(pub.claim.finished, true);
  assert.deepEqual(pub.claim.awards.detective.map((x) => [x.name, x.hits]).sort(), [['丁', 1], ['丙', 1], ['甲', 1]].sort());
  assert.deepEqual(pub.claim.awards.disguise[0], { name: '丙', right: 0, total: 4 });
  // 人氣遺珠獎：已確認的作者不能投自己的作品
  await phase('popular');
  assert.equal((await call('/api/popular', { body: { pick: 'f5' }, voter: toks.丙 })).status, 400);
  assert.equal((await call('/api/popular', { body: { pick: 'f4' }, voter: toks.丙 })).status, 200);
  // CSV 匯出含人氣遺珠獎與作者認領
  const csv = await (await fetch(`http://127.0.0.1:${port}/api/admin/export.csv`, { headers: { 'x-admin-token': ADMIN } })).text();
  assert.match(csv, /人氣遺珠獎/);
  assert.match(csv, /作者認領/);
  assert.match(csv, /未到場/);
  // 移除評審：認領結果與名字不變
  await phase('claim');
  await A('/api/admin/voter/delete', { id: ids.乙 });
  pub = (await call('/api/state')).data;
  assert.equal(pub.claim.list.find((w) => w.id === 'f6').author, '乙');
  await A('/api/admin/voter/delete', { id: ids.甲 });
  pub = (await call('/api/state')).data;
  assert.ok(pub.claim.awards.detective.some((x) => x.name === '甲'), '猜中的人離開後名字仍保留');
  assert.ok(pub.claim.awards.detective.every((x) => x.name !== '（已離開）'));
  // 清除複審選票時，人氣遺珠獎與作者認領一起清除
  await A('/api/admin/reset', { scope: 'final' });
  pub = (await call('/api/state', { voter: toks.丙 })).data;
  assert.equal(pub.claim.done, 0);
  assert.equal(pub.popular.ballots, 0);
});

test('投影密碼猜錯很多次，不會連主持人後台都被鎖住', async () => {
  await stop(); await start();
  ADMIN = (await call('/api/admin/login', { body: { password: PASSWORD } })).data.token;
  await A('/api/admin/screen-password', { password: 'projector1' });
  let last;
  for (let i = 0; i < 40; i++) {
    last = await call('/api/screen/login', { body: { password: `wrong-${i}` }, headers: { 'x-forwarded-for': `10.0.${i}.1` } });
  }
  assert.equal(last.status, 429, '投影密碼一樣有暴力破解限制');
  assert.equal((await call('/api/screen/login', { body: { password: 'projector1' } })).status, 429, '被鎖住期間正確密碼也不檢查');
  const r = await call('/api/admin/login', { body: { password: PASSWORD } });
  assert.equal(r.status, 200, '主持人仍然可以登入');
  ADMIN = r.data.token;
});

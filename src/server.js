import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createStore } from './store.js';
import QRCode from 'qrcode';
import { FINALISTS, REVIVAL } from './works.js';
import { PHASES, PHASE_LABEL, revivalTally, finalWorks, validateScores, finalTally, runoffVotes } from './logic.js';
import { createAdminAuth, createRateLimiter, cleanText, csvCell, shuffledOrder, clientIp } from './security.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT ?? 8080);
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');

let ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? '';
if (!ADMIN_PASSWORD) {
  ADMIN_PASSWORD = crypto.randomBytes(6).toString('base64url');
  console.log(`[admin] 未設定 ADMIN_PASSWORD，本次啟動的管理密碼：${ADMIN_PASSWORD}`);
} else if (ADMIN_PASSWORD.length < 10) {
  console.warn('[admin] ADMIN_PASSWORD 太短，建議至少 10 個字元');
}
const auth = createAdminAuth(ADMIN_PASSWORD);
// 在 Render 等反向代理後面時，從 X-Forwarded-For 取來源 IP（只用於流量限制）
const TRUST_PROXY = Boolean(process.env.RENDER || process.env.TRUST_PROXY);
const IS_PROD = Boolean(process.env.RENDER || process.env.NODE_ENV === 'production');

// 流量限制：現場評審常共用同一個 Wi-Fi 對外 IP，所以一般操作的限制很寬鬆；密碼錯誤則嚴格限制。
const limits = {
  login: createRateLimiter({ limit: 10, windowMs: 10 * 60 * 1000 }),
  // 不分來源的總量上限：X-Forwarded-For 可以被偽造，換假 IP 也繞不過這一關（主持人已登入的憑證不受影響）
  loginAll: createRateLimiter({ limit: 30, windowMs: 10 * 60 * 1000 }),
  // 投影密碼另外計次：投影電腦打錯密碼（或有人亂試投影密碼）不會連主持人都被鎖在後台外面
  screen: createRateLimiter({ limit: 10, windowMs: 10 * 60 * 1000 }),
  screenAll: createRateLimiter({ limit: 30, windowMs: 10 * 60 * 1000 }),
  join: createRateLimiter({ limit: 60, windowMs: 60 * 1000 }),
  vote: createRateLimiter({ limit: 300, windowMs: 60 * 1000 }),
};
function rateLimit(name, req) {
  const wait = limits[name].hit(clientIp(req, TRUST_PROXY));
  if (wait) fail(429, `嘗試太多次了，請 ${wait} 秒後再試`);
}
const MAX_VOTERS = 300;
const MAX_PENDING = 100;
const MAX_STREAMS = 1000;

// 前端版本：部署新版時改變，已開著的頁面會自動重新載入（熱更新）
async function buildId() {
  const h = crypto.createHash('sha256');
  for (const f of (await fs.readdir(PUBLIC)).sort()) {
    try { h.update(f).update(await fs.readFile(path.join(PUBLIC, f))); } catch { /* 子資料夾 */ }
  }
  return h.digest('hex').slice(0, 12);
}
const BUILD = await buildId();

// ---- 作品全文 ----
// 程式碼庫是公開的，所以全文不放在原始碼裡：從環境變數 WORK_TEXTS（JSON 經 gzip 後 base64）
// 或伺服器上的 data/texts.json 讀取。格式：{ "作品標題": { "body": "...", "notes": ["..."] } }
const normTitle = (t) => String(t ?? '').normalize('NFKC').replace(/[〈〉《》<>\s]/g, '').toLowerCase();
async function loadTexts() {
  try {
    const raw = process.env.WORK_TEXTS
      ? zlib.gunzipSync(Buffer.from(process.env.WORK_TEXTS, 'base64')).toString('utf8')
      : await fs.readFile(path.join(DATA_DIR, 'texts.json'), 'utf8');
    const data = JSON.parse(raw);
    return new Map(Object.entries(data).map(([t, v]) => [normTitle(t), {
      body: String(v?.body ?? ''),
      notes: Array.isArray(v?.notes) ? v.notes.map(String) : [],
    }]));
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('[texts] 讀取作品全文失敗', e.message);
    return new Map();
  }
}
const TEXTS = await loadTexts();
console.log(`[texts] 已載入 ${TEXTS.size} 篇作品全文`);

const store = await createStore({
  databaseUrl: process.env.DATABASE_URL,
  file: path.join(DATA_DIR, 'state.json'),
});

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const now = () => new Date().toISOString();

function freshState() {
  return {
    version: 1,
    title: '第七屆模擬文學獎・複審',
    phase: 'waiting',
    settings: { threshold: 'gte', attendees: null, publicNames: true, showVoted: true, liveFinal: false, requireApproval: true, namedDefault: true },
    works: {
      finalist: FINALISTS.map((title, i) => ({ id: `f${i + 1}`, title })),
      revival: REVIVAL.map((title, i) => ({ id: `r${i + 1}`, title })),
    },
    voters: {},
    pending: {},   // 等待主持人核准的加入／換裝置申請
    revival: { ballots: {} },
    final: { ballots: {}, runoffs: [] },   // runoffs：同分作品的驟死賽
    reveal: { revival: 0, final: 0 },
    // 大螢幕投放文本：主持人選一部作品，投影電腦（已登入主持人）大字顯示，主持人用手機翻頁
    screen: { id: null, page: 0, pages: 1, size: 2 },
    // 作者認領：一次一部作品。guess＝評審指認作者 → shown＝公布指認票數 → claim＝開放認領 → done＝主持人確認作者
    claim: { cur: null, rounds: {} },
    // 人氣遺珠獎：前三名以外的作品，每位評審投一票給最喜歡的（不能投自己認領的作品）
    popular: { status: 'open', ballots: {} },
    log: [],
    secret: crypto.randomBytes(16).toString('hex'),
  };
}

// 舊版資料或舊備份可能少了新欄位：讀進來時補齊，避免還原舊備份後出錯
function normalize(s) {
  const base = freshState();
  s.settings = { ...base.settings, ...s.settings, namedDefault: true };
  s.works ??= base.works;
  s.voters ??= {};
  s.pending ??= {};
  s.revival = { ...base.revival, ...s.revival };
  s.final = { ...base.final, ...s.final };
  s.final.runoffs ??= [];
  s.reveal = { ...base.reveal, ...s.reveal };
  s.screen = { ...base.screen, ...s.screen };
  s.claim = { ...base.claim, ...s.claim };
  s.claim.rounds ??= {};
  s.popular = { ...base.popular, ...s.popular };
  s.log ??= [];
  s.secret ??= base.secret;
  s.version ??= 1;
  if (!PHASES.includes(s.phase)) s.phase = 'waiting';
  return s;
}
const loaded = await store.load();
// 評審改為預設實名：舊資料只在第一次升級時套用一次，之後依主持人設定
const needNamed = loaded && !loaded.settings?.namedDefault;
let state = loaded ? normalize(loaded) : freshState();
if (needNamed) { state.settings.publicNames = true; state.settings.showVoted = true; }
console.log(`[store] ${store.kind}`);

// ---- 寫入：一次一筆，依序存檔 ----
let saving = Promise.resolve();
const listeners = new Set();
function commit(message) {
  state.version += 1;
  if (message) {
    state.log.unshift({ at: now(), message });
    state.log = state.log.slice(0, 60);
  }
  const snapshot = structuredClone(state);
  saving = saving.then(() => store.save(snapshot)).catch((e) => console.error('[store] save failed', e));
  broadcast();
  return saving;
}

// ---- 自動備份：換階段、清除資料、移除評審、還原之前各存一份 ----
let backupList = [];
async function refreshBackups() { try { backupList = await store.listBackups(); } catch (e) { console.error('[backup] list failed', e); } }
async function backup(label) {
  try {
    await saving; // 先等目前的存檔完成
    await store.saveBackup(label, structuredClone(state));
    await refreshBackups();
  } catch (e) { console.error('[backup] failed', e); }
}
await refreshBackups();

function streamMessage() { return `event: update\ndata: ${JSON.stringify({ v: state.version, build: BUILD })}\n\n`; }
function broadcast() { const m = streamMessage(); for (const res of listeners) res.write(m); }

// ---- 作者認領 ----
const voterName = (id) => state.voters[id]?.name ?? null;
// 依最終名次由後往前（第一名留到最後）
function claimOrder() {
  const rows = finalTally(state).rows;
  return [...rows].reverse().map((r) => r.id);
}
function claimRound(work) { return state.claim.rounds[work] ?? null; }
function guessTally(r) {
  const n = {};
  for (const t of Object.values(r.guesses)) n[t] = (n[t] ?? 0) + 1;
  return Object.entries(n).map(([id, count]) => ({ name: voterName(id) ?? r.names?.[id] ?? '（已離開）', count, id }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hant'));
}
// 慧眼獎：猜中最多；偽裝獎：被最少人猜中的作者（只算有人指認的作品）
function claimAwards() {
  const done = Object.entries(state.claim.rounds).filter(([, r]) => r.stage === 'done' && r.author && r.author !== 'absent');
  const hits = {};
  const names = {};
  const disguise = [];
  for (const [, r] of done) {
    const total = Object.keys(r.guesses).length;
    const right = Object.entries(r.guesses).filter(([, t]) => t === r.author).map(([g]) => g);
    for (const g of right) { hits[g] = (hits[g] ?? 0) + 1; names[g] ??= r.names?.[g]; }
    if (total) disguise.push({ name: r.authorName, right: right.length, total });
  }
  const detective = Object.entries(hits).map(([id, n]) => ({ name: voterName(id) ?? names[id] ?? '（已離開）', hits: n }))
    .sort((a, b) => b.hits - a.hits || a.name.localeCompare(b.name, 'zh-Hant'));
  disguise.sort((a, b) => a.right / a.total - b.right / b.total || a.name.localeCompare(b.name, 'zh-Hant'));
  return { detective, disguise, rounds: done.length };
}
function claimView(voterId, isAdmin) {
  if (!phaseAtLeast('claim') && !isAdmin) return null;
  const works = finalWorks(state);
  const title = (id) => works.find((w) => w.id === id)?.title ?? id;
  const order = phaseAtLeast('final_result') ? claimOrder() : works.map((w) => w.id);
  const list = order.map((id) => {
    const r = claimRound(id);
    return { id, title: title(id), stage: r?.stage ?? null, author: r?.stage === 'done' ? (r.author === 'absent' ? null : r.authorName) : undefined, absent: r?.stage === 'done' && r.author === 'absent' };
  });
  const cur = state.claim.cur;
  const r = cur && claimRound(cur);
  let current = null;
  if (r) {
    const showGuess = isAdmin || r.stage !== 'guess';
    current = {
      id: cur, title: title(cur), stage: r.stage,
      guessed: Object.keys(r.guesses).length,
      eligible: Object.keys(state.voters).length,
      guessedNames: isAdmin || state.settings.showVoted ? Object.keys(r.guesses).map(voterName).filter(Boolean) : null,
      tally: showGuess ? guessTally(r) : null,
      claims: isAdmin ? Object.keys(r.claims).map((id) => ({ id, name: voterName(id) ?? '（已離開）' })) : Object.keys(r.claims).length,
      author: r.stage === 'done' ? (r.author === 'absent' ? null : r.authorName) : undefined,
      absent: r.stage === 'done' && r.author === 'absent',
      correct: r.stage === 'done' && r.author !== 'absent'
        ? Object.entries(r.guesses).filter(([, t]) => t === r.author).map(([g]) => voterName(g) ?? r.names?.[g] ?? '（已離開）') : null,
      mine: voterId ? { guess: r.guesses[voterId] ?? null, claimed: Boolean(r.claims[voterId]) } : null,
    };
  }
  const all = list.length > 0 && list.every((x) => x.stage === 'done');
  return {
    cur, current, list, done: list.filter((x) => x.stage === 'done').length, total: list.length,
    // 評審名單（指認用）
    candidates: Object.entries(state.voters).sort((a, b) => a[1].joinedAt.localeCompare(b[1].joinedAt)).map(([id, v]) => ({ id, name: v.name })),
    awards: all || isAdmin ? claimAwards() : null,
    finished: all,
  };
}

// ---- 人氣遺珠獎 ----
function popularEligible() {
  return finalTally(state).rows.filter((r) => r.rank > 3).map((r) => ({ id: r.id, title: r.title, rank: r.rank }));
}
// 這位評審已認領（主持人確認過）的作品
function ownWorks(voterId) {
  return Object.entries(state.claim.rounds).filter(([, r]) => r.stage === 'done' && r.author === voterId).map(([w]) => w);
}
const popPick = (b) => (typeof b === 'string' ? b : b?.work);
function popularResults() {
  const el = popularEligible();
  const votes = Object.fromEntries(el.map((w) => [w.id, 0]));
  for (const b of Object.values(state.popular.ballots)) if (Object.hasOwn(votes, popPick(b))) votes[popPick(b)] += 1;
  const rows = el.map((w) => ({ ...w, votes: votes[w.id] })).sort((a, b) => b.votes - a.votes || a.rank - b.rank);
  const top = rows[0]?.votes ?? 0;
  for (const r of rows) r.winner = top > 0 && r.votes === top;
  return rows;
}
function popularView(voterId, isAdmin) {
  if (!phaseAtLeast('popular') && !isAdmin) return null;
  if (!phaseAtLeast('final_result')) return null;
  const closed = state.popular.status === 'closed';
  const voted = Object.keys(state.popular.ballots);
  return {
    status: state.popular.status,
    eligible: popularEligible(),
    ballots: voted.length,
    eligibleVoters: Object.keys(state.voters).length,
    voted: isAdmin || state.settings.showVoted ? voted.map((id) => state.voters[id]?.name).filter(Boolean) : null,
    results: closed || isAdmin ? popularResults() : null,
    mine: voterId ? popPick(state.popular.ballots[voterId]) ?? null : null,
    own: voterId ? ownWorks(voterId) : [],
  };
}

// ---- 對外狀態 ----
function phaseAtLeast(p) { return PHASES.indexOf(state.phase) >= PHASES.indexOf(p); }
// 敗部復活結果開始揭曉後就鎖定：門檻、與會人數不能再改
function revivalLocked() { return phaseAtLeast('reading') || (state.phase === 'revival_result' && state.reveal.revival > 0); }

function voterLabel(id, i) {
  return state.settings.publicNames ? state.voters[id]?.name ?? state.final.ballots[id]?.name ?? '（已移除）' : `評審 ${String.fromCharCode(65 + (i % 26))}${i >= 26 ? Math.floor(i / 26) : ''}`;
}

function publicState(voterId, isAdmin = false, pendingId = null) {
  const voters = Object.entries(state.voters)
    .sort((a, b) => a[1].joinedAt.localeCompare(b[1].joinedAt))
    .map(([id, v]) => ({
      ...(isAdmin ? { id } : {}), name: v.name,
      // 「公開誰已投票」關閉時，只有主持人看得到每個人的投票狀態
      revivalVoted: isAdmin || state.settings.showVoted ? Boolean(state.revival.ballots[id]) : null,
      finalVoted: isAdmin || state.settings.showVoted ? Boolean(state.final.ballots[id]) : null,
    }));
  const rt = revivalTally(state);
  const showRevival = isAdmin || phaseAtLeast('revival_result');
  // 敗部復活逐部揭曉：結果公布階段只給已揭曉的作品
  const revivalTotal = rt.rows.length;
  const revivalShown = state.phase === 'revival_result' && !isAdmin ? Math.min(state.reveal.revival, revivalTotal) : revivalTotal;
  const revivalRows = rt.rows.map((r, i) => (i < revivalShown ? { ...r, revealed: true } : { id: r.id, title: r.title, votes: null, revived: null, revealed: false }));
  let fw = finalWorks(state);
  if (state.phase === 'revival_result' && !isAdmin) {
    const hidden = new Set(revivalRows.filter((r) => !r.revealed).map((r) => r.id));
    fw = fw.filter((w) => !hidden.has(w.id));
  }
  const showFinal = isAdmin || phaseAtLeast('final_result') || (state.phase === 'final' && state.settings.liveFinal);
  const sorted = finalOrder();
  const finalTotal = sorted.length;
  // 複審逐部開票：開票順序由伺服器打散；開票階段只給已開出的作品分數，還沒開的作品連分數都不送出去。
  const order = workOrder(fw);
  const worksShown = state.phase === 'final_result' ? Math.min(state.reveal.final, order.length) : order.length;
  const visible = new Set(isAdmin ? order : order.slice(0, worksShown));
  const pick = (scores) => Object.fromEntries(Object.entries(scores).filter(([w]) => visible.has(w)));
  const shownBallots = sorted.map(([, b]) => ({ ...b, scores: pick(b.scores) }));
  const finalBallots = sorted.map(([id, b], i) => ({ label: voterLabel(id, i), scores: pick(b.scores) }));
  const tally = showFinal ? finalTally(state, shownBallots) : null;
  if (tally && !isAdmin) {
    tally.rows = tally.rows.filter((r) => visible.has(r.id));
    tally.ties = tally.ties.filter((t) => t.ids.every((x) => visible.has(x)));
  }
  // 驟死賽：進行中的只公開「哪幾部、幾人已投、我投了誰」，得票等主持人截止才公開
  const openRunoff = state.final.runoffs.find((r) => r.status === 'open');
  const runoff = openRunoff ? {
    round: openRunoff.round, ids: openRunoff.ids, rank: openRunoff.rank, total: openRunoff.total,
    ballots: Object.keys(openRunoff.ballots).length,
    voted: isAdmin || state.settings.showVoted ? Object.keys(openRunoff.ballots).map((v) => state.voters[v]?.name).filter(Boolean) : null,
    mine: voterId ? openRunoff.ballots[voterId] ?? null : null,
  } : null;
  const runoffs = state.final.runoffs.filter((r) => r.status === 'closed')
    .map((r) => ({ round: r.round, ids: r.ids, rank: r.rank, total: r.total, votes: runoffVotes(r), ballots: Object.keys(r.ballots).length }));
  const pend = pendingId && state.pending[pendingId];
  const me = voterId && state.voters[voterId]
    ? {
      id: voterId, name: state.voters[voterId].name,
      revival: state.revival.ballots[voterId]?.ids ?? null,
      final: state.final.ballots[voterId]?.scores ?? null,
    }
    : pend ? { id: `p-${pendingId}`, name: pend.name, pending: true, rebind: Boolean(pend.target) } : null;
  return {
    version: state.version,
    build: BUILD,
    serverTime: now(),
    title: state.title,
    phase: state.phase,
    phaseLabel: PHASE_LABEL[state.phase],
    phases: PHASES.map((id) => ({ id, label: PHASE_LABEL[id] })),
    settings: state.settings,
    works: state.works,
    voters,
    revival: {
      ballots: rt.ballots,
      attendees: rt.attendees,
      need: rt.need,
      rows: showRevival ? revivalRows : null,
      total: revivalTotal,
      revealed: state.phase === 'revival_result' ? Math.min(state.reveal.revival, revivalTotal) : revivalTotal,
    },
    final: {
      works: fw,
      ballots: finalTotal,
      tally,
      detail: showFinal ? finalBallots : null,
      revealed: worksShown,
      total: order.length,
      order: isAdmin ? order : order.slice(0, worksShown),
      runoff,
      runoffs,
    },
    log: state.log.slice(0, 20),
    reveal: isAdmin ? state.reveal : undefined,
    revivalLocked: revivalLocked(),
    ...(isAdmin ? { screenPwSet: Boolean(state.screenAuth?.hash) } : {}),
    screenGen: state.screenGen ?? 0,
    // 只有作品編號與頁碼；全文仍然只從 /api/texts 給主持人與評審
    screen: { ...state.screen, id: finalWorks(state).some((w) => w.id === state.screen.id) ? state.screen.id : null },
    claim: claimView(voterId, isAdmin),
    popular: popularView(voterId, isAdmin),
    pending: isAdmin ? Object.entries(state.pending).sort((a, b) => a[1].at.localeCompare(b[1].at))
      .map(([id, p]) => ({ id, name: p.name, at: p.at, rebind: Boolean(p.target) })) : undefined,
    backups: isAdmin ? backupList : undefined,
    joinOpen: !JOIN_CLOSED[state.phase],
    texts: [...state.works.finalist, ...state.works.revival].filter((w) => TEXTS.has(normTitle(w.title))).length,
    me,
  };
}

// 複審作品開票順序：以伺服器端亂數打散，大家事先猜不到下一部是哪一部。
function workOrder(works = finalWorks(state)) {
  return shuffledOrder(works.map((w) => w.id), `${state.secret}:works`);
}

// 開票順序：以伺服器端亂數打散，開票明細的「評審 A、B、C」不會對應到投票先後。
function finalOrder() {
  return shuffledOrder(Object.keys(state.final.ballots), state.secret).map((id) => [id, state.final.ballots[id]]);
}

// ---- HTTP 小工具 ----
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = (status, msg) => { throw new HttpError(status, msg); };

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) fail(413, '資料太大');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail(400, 'JSON 格式錯誤'); }
  // 一律回傳物件：送來 null、陣列、數字等竄改過的內容時，當成空的請求處理，不讓伺服器出錯
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
}

function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(data);
}

function tokenHashOf(req) {
  const token = req.headers['x-voter-token'];
  return typeof token === 'string' && token && token.length < 200 ? sha(token) : null;
}
function voterFrom(req) {
  const h = tokenHashOf(req);
  if (!h) return null;
  return Object.keys(state.voters).find((id) => state.voters[id].tokenHash === h) ?? null;
}
function pendingFrom(req) {
  const h = tokenHashOf(req);
  if (!h) return null;
  return Object.keys(state.pending).find((id) => state.pending[id].tokenHash === h) ?? null;
}
const notApproved = (req) => (pendingFrom(req) ? fail(403, '還在等主持人核准，核准後就能投票') : null);
const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();

function requireAdmin(req) {
  if (!auth.verify(req.headers['x-admin-token'])) fail(401, '請重新登入主持人後台');
}

// ---- 投影模式：給投影電腦的獨立密碼。只能看作品藝廊與大螢幕文本、翻頁，沒有任何後台權限 ----
// 簽章金鑰由投影密碼衍生：主持人改密碼或停用後，所有投影電腦的登入立刻失效
function screenAuth() {
  const h = state.screenAuth?.hash;
  return h ? createAdminAuth(`wen-screen:${state.secret}:${h}`) : null;
}
const screenHash = (salt, pw) => crypto.createHash('sha256').update(`${salt}:${pw}`).digest('hex');
function isScreen(req) { return Boolean(screenAuth()?.verify(req.headers['x-screen-token'])); }
function requireScreen(req) {
  if (!isScreen(req) && !auth.verify(req.headers['x-admin-token'])) fail(401, '請重新輸入投影密碼');
}

const cleanTitle = (s) => cleanText(s, 80);

const JOIN_CLOSED = {
  revival: '敗部復活投票已經開始，現在不能加入。敗部復活結果公布後、閱讀作品期間（複審投票開始前）可以加入。',
  final: '複審投票已經開始，現在不能加入評審。',
  final_result: '投票已經結束，現在不能加入評審。',
  claim: '投票已經結束，現在不能加入評審。',
  popular: '投票已經結束，現在不能加入評審。',
};

// ---- 路由 ----
const routes = {
  'GET /api/state': (req) => { const v = voterFrom(req); return publicState(v, false, v ? null : pendingFrom(req)); },

  // 大螢幕用的 QR Code：掃描後直接開啟「我要投票」
  'GET /api/qr.svg': async (req) => {
    const proto = TRUST_PROXY ? String(req.headers['x-forwarded-proto'] ?? 'https').split(',')[0] : 'http';
    const host = String(req.headers.host ?? '').replace(/[^\w.:-]/g, '');
    const url = `${proto}://${host}/#/vote`;
    const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#060B16', light: '#FFFFFF' } });
    return { __raw: svg, type: 'image/svg+xml', cache: 'public, max-age=3600' };
  },

  'POST /api/join': async (req) => {
    rateLimit('join', req);
    const { name } = await readJson(req);
    const n = cleanText(name, 20);
    if (!n) fail(400, '請輸入名字');
    if (Object.values(state.pending).some((p) => sameName(p.name, n))) {
      fail(409, '這個名字已經送出申請，正在等主持人核准。如果不是你本人，請換一個名字。');
    }
    if (Object.keys(state.pending).length >= MAX_PENDING) fail(429, '等待核准的人太多了，請主持人先處理後再試');
    const token = crypto.randomBytes(24).toString('base64url');
    const existing = Object.keys(state.voters).find((id) => sameName(state.voters[id].name, n));
    if (existing) {
      // 同名＝本人換了裝置：一律要主持人核准，核准後接回原本的身分與選票，舊裝置自動登出
      const pid = crypto.randomUUID();
      state.pending[pid] = { name: state.voters[existing].name, tokenHash: sha(token), at: now(), target: existing };
      await commit(`${state.voters[existing].name} 申請在新裝置登入（等待主持人核准）`);
      return { token, state: publicState(null, false, pid) };
    }
    // 投票開放後就不能再加入；在兩輪投票之間（例如敗部復活結果公布時）可以中途加入，只參與複審。
    if (JOIN_CLOSED[state.phase]) fail(409, JOIN_CLOSED[state.phase]);
    if (Object.keys(state.voters).length >= MAX_VOTERS) fail(409, `評審人數已達上限 ${MAX_VOTERS} 人`);
    if (state.settings.requireApproval) {
      const pid = crypto.randomUUID();
      state.pending[pid] = { name: n, tokenHash: sha(token), at: now(), target: null };
      await commit(`${n} 申請加入評審（等待主持人核准）`);
      return { token, state: publicState(null, false, pid) };
    }
    const id = crypto.randomUUID();
    state.voters[id] = { name: n, tokenHash: sha(token), joinedAt: now() };
    await commit(`${n} 加入評審`);
    return { token, state: publicState(id) };
  },

  // 作品全文：只給已核准的評審（「閱讀作品」階段開始後）與主持人；未加入、等待核准的人拿不到。
  'GET /api/texts': (req) => {
    const isAdmin = auth.verify(req.headers['x-admin-token']) || isScreen(req);
    if (!isAdmin) {
      rateLimit('vote', req);
      voterFrom(req) ?? notApproved(req) ?? fail(401, '請先加入評審，主持人核准後就能閱讀作品');
      if (!phaseAtLeast('reading')) fail(409, '主持人開放「閱讀作品」之後才能閱讀全文');
    }
    const works = finalWorks(state);
    return {
      phase: state.phase,
      works: works.map((w) => {
        const t = TEXTS.get(normTitle(w.title));
        return { id: w.id, title: w.title, revived: w.revived, body: t?.body ?? null, notes: t?.notes ?? [] };
      }),
    };
  },

  'POST /api/revival': async (req) => {
    rateLimit('vote', req);
    // 先收完整個請求再檢查身分與階段：訊號差時，送到一半主持人可能已經截止或移除這位評審
    const { ids } = await readJson(req);
    const id = voterFrom(req) ?? notApproved(req) ?? fail(401, '請先輸入名字加入投票');
    if (state.phase !== 'revival') fail(409, '敗部復活投票已經截止，這張選票沒有被計入');
    const valid = new Set(state.works.revival.map((w) => w.id));
    if (!Array.isArray(ids) || ids.length > valid.size * 2 || ids.some((x) => !valid.has(x))) fail(400, '選票內容錯誤');
    const again = Boolean(state.revival.ballots[id]);
    state.revival.ballots[id] = { ids: [...new Set(ids)], at: now() };
    await commit(`${state.settings.showVoted ? state.voters[id].name : '一位評審'} ${again ? '修改了' : '投出'}敗部復活選票`);
    return publicState(id);
  },

  'POST /api/final': async (req) => {
    rateLimit('vote', req);
    const { scores } = await readJson(req);
    const id = voterFrom(req) ?? notApproved(req) ?? fail(401, '請先輸入名字加入投票');
    if (state.phase !== 'final') fail(409, '複審投票已經截止或尚未開放，這張選票沒有被計入');
    const err = validateScores(scores, finalWorks(state));
    if (err) fail(400, err);
    const again = Boolean(state.final.ballots[id]);
    state.final.ballots[id] = { scores, at: again ? state.final.ballots[id].at : now() };
    await commit(`${state.settings.showVoted ? state.voters[id].name : '一位評審'} ${again ? '修改了' : '投出'}複審選票`);
    return publicState(id);
  },

  // 驟死賽：在同分作品中選一部
  'POST /api/runoff': async (req) => {
    rateLimit('vote', req);
    const { pick } = await readJson(req);
    const id = voterFrom(req) ?? notApproved(req) ?? fail(401, '請先輸入名字加入投票');
    const r = state.final.runoffs.find((x) => x.status === 'open');
    if (!r || state.phase !== 'final_result') fail(409, '驟死賽已經截止，這張選票沒有被計入');
    if (typeof pick !== 'string' || !r.ids.includes(pick)) fail(400, '請在同分作品中選一部');
    const again = Object.hasOwn(r.ballots, id);
    r.ballots[id] = pick;
    await commit(`${state.settings.showVoted ? state.voters[id].name : '一位評審'} ${again ? '修改了' : '投出'}驟死賽選票`);
    return publicState(id);
  },

  // ---- 管理 ----
  'POST /api/admin/login': async (req) => {
    const ip = clientIp(req, TRUST_PROXY);
    // 被擋住期間連正確密碼也不檢查，避免暴力猜測
    const locked = limits.login.blocked(ip) || limits.loginAll.blocked('all');
    if (locked) fail(429, `密碼錯誤太多次，請 ${locked} 秒後再試`);
    const { password } = await readJson(req);
    if (!auth.checkPassword(password)) {
      const wait = Math.max(limits.login.hit(ip), limits.loginAll.hit('all'));
      if (wait) fail(429, `密碼錯誤太多次，請 ${wait} 秒後再試`);
      fail(401, '管理密碼錯誤');
    }
    limits.login.clear(ip);
    return { token: auth.issue(), state: publicState(null, true) };
  },
  'GET /api/admin/state': (req) => { requireAdmin(req); return publicState(null, true); },

  'POST /api/admin/phase': async (req) => {
    requireAdmin(req);
    const { phase } = await readJson(req);
    if (!PHASES.includes(phase)) fail(400, '未知的階段');
    if (phase !== state.phase) await backup(`切換到「${PHASE_LABEL[phase]}」之前`);
    const before = finalWorks(state).map((w) => w.id).join();
    const prev = state.phase;
    state.phase = phase;
    // 從前面的階段進來才重新揭曉；從後面的階段退回來時保留已揭曉的進度（避免結果被「收回」）
    const from = PHASES.indexOf(prev);
    if (phase === 'revival_result' && from < PHASES.indexOf('revival_result')) state.reveal.revival = 0;
    if (phase === 'final_result' && from < PHASES.indexOf('final_result')) state.reveal.final = 0;
    // 重新開放敗部復活投票＝重投：已離開評審留下的復活票不再保留，避免本人重新加入後重複計票
    if (PHASES.indexOf(phase) <= PHASES.indexOf('revival')) {
      for (const id of Object.keys(state.revival.ballots)) if (!state.voters[id]) delete state.revival.ballots[id];
    }
    // 驟死賽只在複審開票階段進行；離開就取消進行中的那一輪，重新開放複審投票則全部作廢
    if (phase !== 'final_result') state.final.runoffs = state.final.runoffs.filter((r) => r.status === 'closed');
    if (PHASES.indexOf(phase) <= PHASES.indexOf('final')) {
      state.final.runoffs = [];
      // 重新開放複審投票＝重投：已離開評審留下的複審票不再保留
      for (const id of Object.keys(state.final.ballots)) if (!state.voters[id]) delete state.final.ballots[id];
    }
    const after = finalWorks(state).map((w) => w.id).join();
    let note = '';
    if (before !== after && Object.keys(state.final.ballots).length) {
      state.final.ballots = {};
      note = '（複審作品名單改變，已清除複審選票）';
    }
    await commit(`主持人將階段由「${PHASE_LABEL[prev]}」切換為「${PHASE_LABEL[phase]}」${note}`);
    return publicState(null, true);
  },

  'POST /api/admin/reveal': async (req) => {
    requireAdmin(req);
    const { stage, action, at } = await readJson(req);
    // 主持人兩台裝置同時按、或連按兩下：用「按下時揭曉到第幾個」確認，避免一次揭曉兩個
    if (Number.isInteger(at) && ['next', 'prev'].includes(action) && state.reveal[stage] !== at) {
      fail(409, '畫面已經更新過了（可能是另一台裝置剛按過），請看一下目前進度再按');
    }
    if (stage === 'revival') {
      if (state.phase !== 'revival_result') fail(409, '請先切換到「敗部復活結果公布」');
      const rows = revivalTally(state).rows;
      const before = state.reveal.revival;
      if (action === 'next') state.reveal.revival = Math.min(before + 1, rows.length);
      else if (action === 'prev') state.reveal.revival = Math.max(before - 1, 0);
      else if (action === 'all') state.reveal.revival = rows.length;
      else if (action === 'reset') state.reveal.revival = 0;
      else fail(400, '未知的動作');
      const r = rows[state.reveal.revival - 1];
      const msg = action === 'reset' ? '主持人重新開始揭曉敗部復活結果'
        : action === 'prev' ? (before ? '主持人收回上一部揭曉' : null)
        : action === 'all' ? '敗部復活結果全部揭曉'
          : r && state.reveal.revival !== before ? `敗部復活揭曉〈${r.title}〉：${r.votes} 票，${r.revived ? '復活' : '淘汰'}` : null;
      await commit(msg);
    } else if (stage === 'final') {
      if (state.phase !== 'final_result') fail(409, '請先切換到「複審開票」');
      // 驟死賽進行中收回作品，評審手機上的驟死賽選項會對不上大螢幕；先結束或取消那一輪
      if (['prev', 'reset'].includes(action) && state.final.runoffs.some((r) => r.status === 'open')) {
        fail(409, '驟死賽進行中，不能收回作品。請先截止或取消這一輪驟死賽。');
      }
      const order = workOrder();
      const total = order.length;
      const before = state.reveal.final;
      if (action === 'next') state.reveal.final = Math.min(before + 1, total);
      else if (action === 'prev') state.reveal.final = Math.max(before - 1, 0);
      else if (action === 'all') state.reveal.final = total;
      else if (action === 'reset') state.reveal.final = 0;
      else fail(400, '未知的動作');
      const w = finalWorks(state).find((x) => x.id === order[state.reveal.final - 1]);
      // 動態不寫分數，避免跑馬燈比開票動畫先爆雷
      const msg = action === 'reset' ? '主持人重新開始複審開票'
        : action === 'prev' ? (before ? '主持人收回上一部作品' : null)
        : action === 'all' ? `複審 ${total} 部作品全部開出`
          : state.reveal.final !== before && w ? `複審開票：開出〈${w.title}〉` : null;
      await commit(msg);
    } else fail(400, '未知的揭曉階段');
    return publicState(null, true);
  },

  'POST /api/admin/settings': async (req) => {
    requireAdmin(req);
    const body = await readJson(req);
    const before = finalWorks(state).map((w) => w.id).join();
    const prevSettings = { ...state.settings };
    const touchesRevival = ('threshold' in body && (body.threshold === 'gt' ? 'gt' : 'gte') !== state.settings.threshold)
      || ('attendees' in body && body.attendees !== state.settings.attendees);
    if (touchesRevival && revivalLocked()) fail(409, '敗部復活結果已經開始公布，門檻與與會人數已鎖定，結果不會再變動。');
    if ('threshold' in body) state.settings.threshold = body.threshold === 'gt' ? 'gt' : 'gte';
    if ('attendees' in body) {
      const a = body.attendees;
      state.settings.attendees = a === null || a === '' ? null : Math.max(1, Math.min(999, Math.floor(Number(a)) || 1));
    }
    if ('publicNames' in body) state.settings.publicNames = Boolean(body.publicNames);
    if ('showVoted' in body) state.settings.showVoted = Boolean(body.showVoted);
    if ('liveFinal' in body) state.settings.liveFinal = Boolean(body.liveFinal);
    if ('requireApproval' in body) state.settings.requireApproval = Boolean(body.requireApproval);
    if ('title' in body) state.title = cleanTitle(body.title) || state.title;
    const after = finalWorks(state).map((w) => w.id).join();
    if (before !== after && Object.keys(state.final.ballots).length) {
      state.settings = prevSettings;
      fail(409, '已經有人投了複審票，這個變更會改變復活作品名單。請先清除複審選票。');
    }
    await commit('主持人更新了設定');
    return publicState(null, true);
  },

  'POST /api/admin/works': async (req) => {
    requireAdmin(req);
    const body = await readJson(req);
    const anyBallots = Object.keys(state.revival.ballots).length || Object.keys(state.final.ballots).length;
    if (anyBallots) fail(409, '已經有選票，不能再改作品名單。請先清除選票。');
    const toList = (arr, prefix) => (Array.isArray(arr) ? arr : [])
      .map(cleanTitle).filter(Boolean).slice(0, 60)
      .map((title, i) => ({ id: `${prefix}${i + 1}`, title }));
    const finalist = toList(body.finalist, 'f');
    const revival = toList(body.revival, 'r');
    if (finalist.length < 1) fail(400, '至少要有一部進入複審的作品');
    state.works = { finalist, revival };
    await commit('主持人更新了作品名單');
    return publicState(null, true);
  },

  'POST /api/admin/approve': async (req) => {
    requireAdmin(req);
    const { id, all } = await readJson(req);
    // 「全部核准」只核准新加入：換裝置會把別人的選票交給這台裝置，必須一筆一筆當面確認，避免有人冒名混在裡面
    const ids = all ? Object.keys(state.pending).filter((x) => !(state.pending[x].target && state.voters[state.pending[x].target])) : [id];
    if (all && !ids.length) fail(409, '沒有新加入的申請。換裝置的申請請逐筆當面確認後核准。');
    if (!ids.length || ids.some((x) => typeof x !== 'string' || !Object.hasOwn(state.pending, x))) fail(404, '找不到這筆申請');
    // 先檢查完再一次改動：中途失敗時不會留下改了一半的資料
    const plan = [];
    const skipped = [];
    let room = MAX_VOTERS - Object.keys(state.voters).length;
    const taken = new Set(Object.values(state.voters).map((v) => v.name.toLowerCase()));
    for (const pid of ids) {
      const p = state.pending[pid];
      if (p.target && state.voters[p.target]) { plan.push([pid, p]); continue; }
      // 複審已截止：不再加入新評審（否則新人可以在驟死賽投票），只能核准換裝置
      if (phaseAtLeast('final_result')) { skipped.push(p.name); continue; }
      // 新加入：名字被別人用走了（例如主持人自己用了同一個名字），保留申請讓主持人處理
      if (taken.has(p.name.toLowerCase())) { skipped.push(p.name); continue; }
      if (room <= 0) { skipped.push(p.name); continue; }
      room -= 1;
      taken.add(p.name.toLowerCase());
      plan.push([pid, p]);
    }
    if (!plan.length) fail(409, skipped.length ? `無法核准「${skipped.join('、')}」：已經有同名評審、人數已達上限 ${MAX_VOTERS} 人，或投票已經結束。` : '找不到這筆申請');
    const names = [];
    for (const [pid, p] of plan) {
      delete state.pending[pid];
      if (p.target && state.voters[p.target]) {
        state.voters[p.target].tokenHash = p.tokenHash; // 舊裝置的憑證失效
        names.push(`${p.name}（換裝置）`);
      } else {
        state.voters[crypto.randomUUID()] = { name: p.name, tokenHash: p.tokenHash, joinedAt: now() };
        names.push(p.name);
      }
    }
    await commit(`主持人核准：${names.join('、')}${skipped.length ? `（未核准：${skipped.join('、')}）` : ''}`);
    return publicState(null, true);
  },

  // 驟死賽：全部作品開完、有同分時，主持人把同分作品拿出來讓評審再投一次
  'POST /api/admin/runoff': async (req) => {
    requireAdmin(req);
    const { action, ids } = await readJson(req);
    const open = state.final.runoffs.find((r) => r.status === 'open');
    if (state.phase !== 'final_result') fail(409, '驟死賽只能在「複審開票」階段進行');
    const titles = (list) => list.map((w) => `〈${finalWorks(state).find((x) => x.id === w)?.title ?? w}〉`).join('、');
    if (action === 'start') {
      if (open) fail(409, '已經有一輪驟死賽在進行中');
      if (state.reveal.final < workOrder().length) fail(409, '請先開完所有作品');
      const tie = finalTally(state).ties.find((t) => Array.isArray(ids) && t.ids.length === ids.length && t.ids.every((x) => ids.includes(x)));
      if (!tie) fail(400, '這幾部作品目前沒有同分');
      const round = state.final.runoffs.length + 1;
      state.final.runoffs.push({ round, ids: tie.ids, rank: tie.rank, total: tie.total, status: 'open', ballots: {}, at: now() });
      await commit(`驟死賽第 ${round} 輪開始：${titles(tie.ids)}（第 ${tie.rank} 名同分 ${tie.total} 分）`);
    } else if (action === 'close') {
      if (!open) fail(409, '目前沒有進行中的驟死賽');
      open.status = 'closed';
      open.closedAt = now();
      const v = runoffVotes(open);
      await commit(`驟死賽第 ${open.round} 輪結果：${open.ids.map((x) => `${titles([x])} ${v[x]} 票`).join('、')}`);
    } else if (action === 'cancel') {
      if (!open) fail(409, '目前沒有進行中的驟死賽');
      state.final.runoffs = state.final.runoffs.filter((r) => r !== open);
      await commit(`主持人取消了驟死賽第 ${open.round} 輪`);
    } else if (action === 'undo') {
      // 收回最後一輪已公布的驟死賽（按錯時用）
      const last = [...state.final.runoffs].reverse().find((r) => r.status === 'closed');
      if (open || !last) fail(409, '沒有可以收回的驟死賽');
      state.final.runoffs = state.final.runoffs.filter((r) => r !== last);
      await commit(`主持人收回了驟死賽第 ${last.round} 輪的結果`);
    } else fail(400, '未知的動作');
    return publicState(null, true);
  },

  // 大螢幕投放文本：選作品、翻頁、調字級、關閉；投影畫面排版後回報總頁數
  'POST /api/admin/screen': async (req) => {
    requireAdmin(req);
    const body = await readJson(req);
    const sc = state.screen;
    const before = sc.id;
    const int = (v, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : null);
    if ('id' in body) {
      if (body.id !== null && !finalWorks(state).some((w) => w.id === body.id)) fail(400, '找不到這部作品');
      if (body.id !== sc.id) { sc.id = body.id; sc.page = 0; sc.pages = 1; }
    }
    if ('size' in body) { const v = int(body.size, 0, 4); if (v === null) fail(400, '字級錯誤'); if (v !== sc.size) { sc.size = v; sc.page = 0; } }
    // 只接受目前這部作品的頁數回報，避免換作品時舊畫面的回報蓋掉新的
    if ('pages' in body && body.for === sc.id) { const v = int(body.pages, 1, 500); if (v === null) fail(400, '頁數錯誤'); sc.pages = v; }
    if ('page' in body) { const v = int(body.page, 0, 499); if (v === null) fail(400, '頁碼錯誤'); sc.page = v; }
    if ('step' in body) { if (![-1, 1].includes(body.step)) fail(400, '翻頁錯誤'); sc.page += body.step; }
    sc.page = Math.max(0, Math.min(sc.page, sc.pages - 1));
    const w = finalWorks(state).find((x) => x.id === sc.id);
    await commit(sc.id === before ? null : w ? `大螢幕投放〈${w.title}〉` : '大螢幕停止投放文本');
    return publicState(null, true);
  },

  // 主持人設定（或停用）投影密碼
  'POST /api/admin/screen-password': async (req) => {
    requireAdmin(req);
    const { password } = await readJson(req);
    state.screenGen = (state.screenGen ?? 0) + 1;  // 讓已登入的投影電腦重新檢查
    if (password === null || password === '') {
      state.screenAuth = null;
      await commit('主持人停用了投影模式');
      return publicState(null, true);
    }
    if (typeof password !== 'string' || password.length < 6 || password.length > 64) fail(400, '投影密碼要 6 到 64 個字');
    if (auth.checkPassword(password)) fail(400, '投影密碼不能跟主持人密碼一樣');
    const salt = crypto.randomBytes(12).toString('hex');
    state.screenAuth = { salt, hash: screenHash(salt, password) };
    await commit('主持人設定了新的投影密碼（之前登入的投影電腦需要重新輸入）');
    return publicState(null, true);
  },

  // 投影電腦登入：獨立的暴力破解限制
  'POST /api/screen/login': async (req) => {
    const ip = clientIp(req, TRUST_PROXY);
    const locked = limits.screen.blocked(ip) || limits.screenAll.blocked('all');
    if (locked) fail(429, `密碼錯誤太多次，請 ${locked} 秒後再試`);
    const { password } = await readJson(req);
    const sa = state.screenAuth;
    const ok = sa && typeof password === 'string' && password.length <= 64
      && crypto.timingSafeEqual(Buffer.from(screenHash(sa.salt, password), 'hex'), Buffer.from(sa.hash, 'hex'));
    if (!ok) {
      const wait = Math.max(limits.screen.hit(ip), limits.screenAll.hit('all'));
      if (wait) fail(429, `密碼錯誤太多次，請 ${wait} 秒後再試`);
      fail(401, sa ? '投影密碼錯誤' : '主持人還沒有設定投影密碼');
    }
    limits.screen.clear(ip);
    return { token: screenAuth().issue() };
  },

  // 投影電腦只能翻頁與回報頁數，不能換作品、不能碰其他設定
  'POST /api/screen': async (req) => {
    requireScreen(req);
    const body = await readJson(req);
    const sc = state.screen;
    if (!sc.id) fail(409, '目前沒有投放作品');
    if ('pages' in body && body.for === sc.id) {
      if (!Number.isInteger(body.pages) || body.pages < 1 || body.pages > 500) fail(400, '頁數錯誤');
      sc.pages = body.pages;
    }
    if ('step' in body) { if (![-1, 1].includes(body.step)) fail(400, '翻頁錯誤'); sc.page += body.step; }
    sc.page = Math.max(0, Math.min(sc.page, sc.pages - 1));
    await commit(null);
    return { screen: sc };
  },
  'GET /api/screen/check': (req) => { requireScreen(req); return { ok: true }; },

  'POST /api/popular': async (req) => {
    rateLimit('vote', req);
    const { pick } = await readJson(req);
    const id = voterFrom(req) ?? notApproved(req) ?? fail(401, '請先輸入名字加入投票');
    if (state.phase !== 'popular' || state.popular.status !== 'open') fail(409, '人氣遺珠獎投票已經截止，這張票沒有被計入');
    if (typeof pick !== 'string' || !popularEligible().some((w) => w.id === pick)) fail(400, '請在可投的作品中選一部（前三名不列入）');
    if (ownWorks(id).includes(pick)) fail(400, '不能投給自己的作品');
    const again = Object.hasOwn(state.popular.ballots, id);
    state.popular.ballots[id] = pick;
    await commit(state.settings.showVoted ? `${state.voters[id].name} ${again ? '修改了' : '投出'}人氣遺珠獎選票` : null);
    return publicState(id);
  },
  'POST /api/admin/popular': async (req) => {
    requireAdmin(req);
    const { action } = await readJson(req);
    if (state.phase !== 'popular') fail(409, '請先切換到「人氣遺珠獎」階段');
    if (action === 'close') {
      if (state.popular.status === 'closed') fail(409, '已經截止了');
      await backup('人氣遺珠獎截止之前');
      state.popular.status = 'closed';
      const win = popularResults().filter((r) => r.winner);
      await commit(win.length ? `人氣遺珠獎揭曉：${win.map((w) => `〈${w.title}〉`).join('、')}（${win[0].votes} 票）` : '人氣遺珠獎截止（沒有人投票）');
    } else if (action === 'reopen') {
      if (state.popular.status === 'open') fail(409, '投票還在進行中');
      state.popular.status = 'open';
      await commit('主持人重新開放人氣遺珠獎投票');
    } else fail(400, '未知的動作');
    return publicState(null, true);
  },

  // 作者認領：評審指認作者（不能指自己）、作者按「這是我的作品」
  'POST /api/claim/guess': async (req) => {
    rateLimit('vote', req);
    const { work, target } = await readJson(req);
    const id = voterFrom(req) ?? notApproved(req) ?? fail(401, '請先輸入名字加入投票');
    const r = state.phase === 'claim' && state.claim.cur === work ? claimRound(work) : null;
    if (!r || r.stage !== 'guess') fail(409, '指認已經截止，這張票沒有被計入');
    if (typeof target !== 'string' || !Object.hasOwn(state.voters, target)) fail(400, '請選一位評審');
    if (target === id) fail(400, '不能指認自己');
    const again = Object.hasOwn(r.guesses, id);
    r.guesses[id] = target;
    await commit(state.settings.showVoted ? `${state.voters[id].name} ${again ? '修改了' : '送出'}指認` : null);
    return publicState(id);
  },
  'POST /api/claim/mine': async (req) => {
    rateLimit('vote', req);
    const { work, cancel } = await readJson(req);
    const id = voterFrom(req) ?? notApproved(req) ?? fail(401, '請先輸入名字加入投票');
    const r = state.phase === 'claim' && state.claim.cur === work ? claimRound(work) : null;
    if (!r || r.stage !== 'claim') fail(409, '現在不是認領時間');
    if (cancel) delete r.claims[id]; else r.claims[id] = now();
    await commit(null);
    return publicState(id);
  },
  'POST /api/admin/claim': async (req) => {
    requireAdmin(req);
    const { action, work, author } = await readJson(req);
    if (state.phase !== 'claim') fail(409, '請先切換到「作者認領」階段');
    const works = finalWorks(state);
    const title = (w) => works.find((x) => x.id === w)?.title ?? w;
    const cur = state.claim.cur;
    const r = cur && claimRound(cur);
    if (action === 'open') {
      if (!works.some((w) => w.id === work)) fail(400, '找不到這部作品');
      if (r && r.stage !== 'done' && cur !== work && (Object.keys(r.guesses).length || r.stage !== 'guess')) {
        fail(409, `〈${title(cur)}〉還沒確認作者，請先完成或收回那一部`);
      }
      state.claim.rounds[work] ??= { stage: 'guess', guesses: {}, claims: {}, author: null, at: now() };
      state.claim.cur = work;
      await commit(claimRound(work).stage === 'done' ? null : `作者認領：〈${title(work)}〉開始指認作者`);
    } else if (action === 'close_guess') {
      if (!r || r.stage !== 'guess') fail(409, '目前沒有進行中的指認');
      r.stage = 'shown';
      await commit(`〈${title(cur)}〉指認截止（${Object.keys(r.guesses).length} 人指認）`);
    } else if (action === 'open_claim') {
      if (!r || r.stage !== 'shown') fail(409, '請先截止指認');
      r.stage = 'claim';
      await commit(`〈${title(cur)}〉開放作者認領`);
    } else if (action === 'confirm') {
      if (!r || r.stage !== 'claim') fail(409, '請先開放認領');
      if (author === 'absent') { r.author = 'absent'; r.authorName = null; }
      else {
        if (typeof author !== 'string' || !Object.hasOwn(state.voters, author)) fail(400, '請選擇作者');
        r.author = author; r.authorName = state.voters[author].name;
      }
      // 名字快照：之後有人離開，揭曉結果也不變
      r.names = Object.fromEntries([...Object.keys(r.guesses), ...Object.values(r.guesses)].map((x) => [x, voterName(x)]));
      r.stage = 'done';
      r.doneAt = now();
      const right = r.author === 'absent' ? 0 : Object.values(r.guesses).filter((t) => t === r.author).length;
      await commit(r.author === 'absent' ? `〈${title(cur)}〉作者未到場` : `〈${title(cur)}〉的作者是 ${r.authorName}！${right} 人猜中`);
    } else if (action === 'undo') {
      if (!r) fail(409, '目前沒有作品');
      const back = { done: 'claim', claim: 'shown', shown: 'guess' }[r.stage];
      if (!back) fail(409, '已經是第一步了');
      if (r.stage === 'done') { r.author = null; r.authorName = null; }
      r.stage = back;
      await commit(`主持人收回〈${title(cur)}〉的上一步`);
    } else if (action === 'restart') {
      if (!works.some((w) => w.id === work)) fail(400, '找不到這部作品');
      delete state.claim.rounds[work];
      if (state.claim.cur === work) state.claim.cur = null;
      await commit(`主持人重來〈${title(work)}〉的作者認領`);
    } else if (action === 'clear') {
      state.claim.cur = null;
      await commit(null);
    } else fail(400, '未知的動作');
    return publicState(null, true);
  },

  // 主持人自己也是評審：在後台直接加入（已登入主持人，不需要再核准），這台裝置之後就能到「我要投票」投票。
  'POST /api/admin/self-join': async (req) => {
    requireAdmin(req);
    const current = voterFrom(req);
    if (current) return { token: null, name: state.voters[current].name, state: publicState(null, true) };
    const stalePending = pendingFrom(req);
    if (stalePending) delete state.pending[stalePending];  // 這台裝置之前送出的申請不再需要
    if (phaseAtLeast('final_result')) fail(409, '投票已經結束，不能再加入評審');
    const { name } = await readJson(req);
    const n = cleanText(name, 20) || '主持人';
    if (Object.values(state.voters).some((v) => sameName(v.name, n))) fail(409, `已經有評審叫「${n}」，請換一個名字`);
    if (Object.keys(state.voters).length >= MAX_VOTERS) fail(409, `評審人數已達上限 ${MAX_VOTERS} 人`);
    const token = crypto.randomBytes(24).toString('base64url');
    state.voters[crypto.randomUUID()] = { name: n, tokenHash: sha(token), joinedAt: now(), host: true };
    await commit(`主持人以「${n}」的身分加入評審`);
    return { token, name: n, state: publicState(null, true) };
  },

  'POST /api/admin/reject': async (req) => {
    requireAdmin(req);
    const { id, all } = await readJson(req);
    if (all) {
      const n = Object.keys(state.pending).length;
      if (!n) fail(404, '目前沒有申請');
      state.pending = {};
      await commit(`主持人拒絕了全部 ${n} 筆申請`);
      return publicState(null, true);
    }
    if (typeof id !== 'string' || !Object.hasOwn(state.pending, id)) fail(404, '找不到這筆申請');
    const p = state.pending[id];
    delete state.pending[id];
    await commit(`主持人拒絕了「${p.name}」的${p.target ? '換裝置' : '加入'}申請`);
    return publicState(null, true);
  },

  'POST /api/admin/restore': async (req) => {
    requireAdmin(req);
    const { id } = await readJson(req);
    const snap = await store.loadBackup(Number(id));
    if (!snap?.data?.works || !snap.data.voters) fail(404, '找不到這份備份');
    await backup('還原備份之前');
    const version = state.version;
    state = normalize({ ...structuredClone(snap.data), version });
    await commit(`主持人還原了 ${new Date(snap.at).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false })} 的備份（${snap.label}）`);
    return publicState(null, true);
  },

  'POST /api/admin/backup': async (req) => {
    requireAdmin(req);
    await backup('手動備份');
    await commit('主持人建立了一份備份');
    return publicState(null, true);
  },

  'POST /api/admin/voter/delete': async (req) => {
    requireAdmin(req);
    const { id } = await readJson(req);
    if (typeof id !== 'string' || !Object.hasOwn(state.voters, id)) fail(404, '找不到這位評審');
    const v = state.voters[id];
    await backup(`移除 ${v.name} 之前`);
    for (const [pid, p] of Object.entries(state.pending)) if (p.target === id) delete state.pending[pid];
    delete state.voters[id];
    // 敗部復活結果公布後，已投的復活票保留（結果不因有人離開或被移除而改變）；投票進行中移除則一併刪除（防冒名）
    const keepRevival = phaseAtLeast('revival_result') && state.revival.ballots[id];
    if (keepRevival) state.revival.ballots[id].name = v.name;
    else delete state.revival.ballots[id];
    // 複審截止後也一樣：已投的複審票保留，開票結果不變；投票進行中移除才刪除
    const keepFinal = phaseAtLeast('final_result') && state.final.ballots[id];
    if (keepFinal) state.final.ballots[id].name = v.name;
    else delete state.final.ballots[id];
    for (const r of state.final.runoffs) if (r.status === 'open') delete r.ballots[id];
    if (state.popular.status === 'open') delete state.popular.ballots[id];
    else if (Object.hasOwn(state.popular.ballots, id)) state.popular.ballots[id] = { work: popPick(state.popular.ballots[id]), name: v.name };
    for (const r of Object.values(state.claim.rounds)) {
      if (r.stage === 'done') continue;
      delete r.guesses[id]; delete r.claims[id];
      for (const [g, t] of Object.entries(r.guesses)) if (t === id) delete r.guesses[g];  // 被指認的人不在了
    }
    const kept = [keepRevival && '敗部復活票', keepFinal && '複審票'].filter(Boolean);
    await commit(`主持人移除了 ${v.name}${kept.length ? `（已投的${kept.join('與')}保留，結果不變）` : ' 與其選票'}`);
    return publicState(null, true);
  },

  'POST /api/admin/reset': async (req) => {
    requireAdmin(req);
    const { scope } = await readJson(req);
    if (['final', 'revival', 'all'].includes(scope)) await backup(`清除資料（${{ final: '複審選票', revival: '所有選票', all: '全部重設' }[scope]}）之前`);
    if (scope === 'final') {
      state.final.ballots = {};
      state.final.runoffs = [];
      state.reveal.final = 0;
      state.popular = { status: 'open', ballots: {} };
      state.claim = { cur: null, rounds: {} };
      await commit('主持人清除了複審選票');
    } else if (scope === 'revival') {
      state.revival.ballots = {};
      state.final.ballots = {};
      state.final.runoffs = [];
      state.reveal = { revival: 0, final: 0 };
      state.popular = { status: 'open', ballots: {} };
      state.claim = { cur: null, rounds: {} };
      await commit('主持人清除了敗部復活與複審選票');
    } else if (scope === 'all') {
      const keep = { title: state.title, works: state.works, version: state.version };
      state = { ...freshState(), ...keep };
      await commit('主持人重設了整個投票（保留作品名單）');
    } else fail(400, '未知的清除範圍');
    return publicState(null, true);
  },

  'GET /api/admin/export.csv': (req) => {
    requireAdmin(req);
    const fw = finalWorks(state);
    const q = csvCell;
    const lines = [];
    lines.push(['敗部復活', '評審', ...state.works.revival.map((w) => w.title)].map(q).join(','));
    for (const [id, b] of Object.entries(state.revival.ballots)) {
      lines.push([q(''), q(state.voters[id]?.name ?? (b.name ? `${b.name}（已離開）` : id)), ...state.works.revival.map((w) => (b.ids.includes(w.id) ? 1 : 0))].join(','));
    }
    lines.push('');
    lines.push(['複審', '評審', ...fw.map((w) => w.title)].map(q).join(','));
    for (const [id, b] of Object.entries(state.final.ballots)) {
      lines.push([q(''), q(state.voters[id]?.name ?? (b.name ? `${b.name}（已離開）` : id)), ...fw.map((w) => b.scores[w.id] ?? '')].join(','));
    }
    const t = finalTally(state);
    lines.push([q(''), q('總分'), ...fw.map((w) => t.rows.find((r) => r.id === w.id)?.total ?? 0)].join(','));
    lines.push([q(''), q('名次'), ...fw.map((w) => t.rows.find((r) => r.id === w.id)?.rank ?? '')].join(','));
    state.final.runoffs.filter((r) => r.status === 'closed').forEach((r, i) => {
      const v = runoffVotes(r);
      lines.push('');
      lines.push([q(`驟死賽 第 ${i + 1} 輪`), q('評審'), ...r.ids.map((id) => q(fw.find((w) => w.id === id)?.title ?? id))].join(','));
      for (const [vid, pick] of Object.entries(r.ballots)) lines.push([q(''), q(state.voters[vid]?.name ?? (state.final.ballots[vid]?.name ? `${state.final.ballots[vid].name}（已離開）` : vid)), ...r.ids.map((id) => (pick === id ? 1 : 0))].join(','));
      lines.push([q(''), q('得票'), ...r.ids.map((id) => v[id])].join(','));
    });
    const pb = Object.entries(state.popular.ballots);
    if (pb.length) {
      const el = popularResults();
      lines.push('');
      lines.push([q('人氣遺珠獎'), q('評審'), ...el.map((w) => q(w.title))].join(','));
      for (const [vid, b] of pb) lines.push([q(''), q(state.voters[vid]?.name ?? (b?.name ? `${b.name}（已離開）` : vid)), ...el.map((w) => (popPick(b) === w.id ? 1 : 0))].join(','));
      lines.push([q(''), q('得票'), ...el.map((w) => w.votes)].join(','));
    }
    const cr = claimOrder().map((w) => [w, claimRound(w)]).filter(([, r]) => r?.stage === 'done');
    if (cr.length) {
      lines.push('');
      lines.push(['作者認領', '作品', '作者', '猜中', '指認人數'].map(q).join(','));
      for (const [w, r] of cr) {
        const right = r.author === 'absent' ? [] : Object.entries(r.guesses).filter(([, t]) => t === r.author).map(([g]) => voterName(g) ?? r.names?.[g] ?? g);
        lines.push([q(''), q(fw.find((x) => x.id === w)?.title ?? w), q(r.author === 'absent' ? '未到場' : r.authorName), q(right.join('、')), Object.keys(r.guesses).length].join(','));
      }
    }
    return { __raw: '﻿' + lines.join('\r\n'), type: 'text/csv; charset=utf-8', filename: 'literary-award-votes.csv' };
  },
};

// ---- 靜態檔 ----
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
async function serveStatic(res, pathname) {
  let rel;
  // 網址編碼壞掉（例如 /%E0%A4%A）時 decodeURIComponent 會丟錯；以前這會讓整個伺服器當掉
  try { rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, ''); } catch { return send(res, 400, 'Bad request'); }
  const file = path.resolve(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 404, 'Not found');
  try {
    const data = await fs.readFile(file);
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(data);
  } catch {
    const data = await fs.readFile(path.join(PUBLIC, 'index.html'));
    res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-cache' });
    res.end(data);
  }
}

// ---- 安全標頭 ----
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');
function setSecurityHeaders(res) {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('cross-origin-opener-policy', 'same-origin');
  res.setHeader('content-security-policy', CSP);
  if (IS_PROD) res.setHeader('strict-transport-security', 'max-age=31536000');
}

// 可選：前端放在 GitHub Pages 時，用 ALLOWED_ORIGINS 允許跨網域呼叫 API
const ALLOWED = (process.env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);

const server = http.createServer((req, res) => {
  // 任何一個請求出錯都只影響那個請求，不能讓整個網站停掉
  handle(req, res).catch((e) => {
    console.error('[request]', e);
    try { if (!res.headersSent) send(res, 500, { error: '伺服器發生錯誤，請稍後再試' }); else res.end(); } catch { /* 連線已斷 */ }
  });
});
async function handle(req, res) {
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { return send(res, 400, 'Bad request'); }
  const origin = req.headers.origin;
  if (origin && ALLOWED.includes(origin)) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('access-control-allow-headers', 'content-type, x-voter-token, x-admin-token, x-screen-token');
    res.setHeader('vary', 'origin');
  }
  setSecurityHeaders(res);
  if (req.method === 'OPTIONS') return send(res, 204, '');

  if (url.pathname === '/api/stream') {
    if (listeners.size >= MAX_STREAMS) return send(res, 503, { error: '連線人數太多，請稍後再試' }, { 'retry-after': '10' });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write(`retry: 3000\n${streamMessage()}`);
    listeners.add(res);
    // 心跳：讓代理伺服器不要切斷連線，也讓前端知道連線還活著
    const ping = setInterval(() => res.write('event: ping\ndata: {}\n\n'), 15000);
    req.on('close', () => { clearInterval(ping); listeners.delete(res); });
    return;
  }
  if (url.pathname === '/healthz') return send(res, 200, 'ok');

  const handler = routes[`${req.method} ${url.pathname}`];
  if (!handler) {
    if (url.pathname.startsWith('/api/')) return send(res, 404, { error: '找不到這個 API' });
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    return serveStatic(res, url.pathname);
  }
  try {
    const out = await handler(req, url);
    if (out?.__raw) return send(res, 200, out.__raw, { 'content-type': out.type, ...(out.filename ? { 'content-disposition': `attachment; filename="${out.filename}"` } : {}), ...(out.cache ? { 'cache-control': out.cache } : {}) });
    send(res, 200, out);
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.message });
    console.error(e);
    send(res, 500, { error: '伺服器發生錯誤，請稍後再試' });
  }
}

// 最後一道防線：漏接的錯誤只記錄下來，網站繼續運作（活動進行中當掉的代價太高）
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));

server.on('error', (e) => { console.error('[server]', e); process.exit(1); });
server.listen(PORT, () => console.log(`[server] http://localhost:${PORT}`));

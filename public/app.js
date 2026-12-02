// 模擬文學獎・複審投票前端（無框架、無建置步驟）
const API = window.API_BASE || '';
const main = document.getElementById('main');
const LS_VOTER = 'wen.voterToken';
const SS_ADMIN = 'wen.adminToken';  // 只存登入憑證，不存密碼
const LS_DRAFT = 'wen.draft';
const LS_SCREEN = 'wen.screenToken';  // 投影模式（投影電腦用，只能看作品與大螢幕文本）
const SS_UPDATED = 'wen.updated';

const store = {
  get(k, s = localStorage) { try { return s.getItem(k); } catch { return null; } },
  set(k, v, s = localStorage) { try { v == null ? s.removeItem(k) : s.setItem(k, v); } catch { /* 無痕模式 */ } },
};

let S = null;            // 公開狀態
let A = null;            // 管理員狀態
let token = store.get(LS_VOTER);
// 主持人手機關掉分頁或瀏覽器被系統回收後不用重新登入（憑證 12 小時後失效，按「登出後台」立即清除）
let adminKey = store.get(SS_ADMIN) ?? store.get(SS_ADMIN, sessionStorage);
store.set(SS_ADMIN, null, sessionStorage);
if (adminKey) store.set(SS_ADMIN, adminKey);
let screenKey = store.get(LS_SCREEN);
let lastScreenId = null;
let screenBack = null;  // 主持人登入憑證（有效 12 小時）
store.set('wen.adminKey', null, sessionStorage);       // 舊版存的是密碼，清掉
let lastSig = '';
let pendingRender = false;
const draft = { revival: null, final: null, finalKey: '', popular: null, claim: null };

// 未送出的選票草稿存在這台裝置：重新整理、切換頁面、網站更新後都不會不見。
function draftKey() { return S?.me ? `${LS_DRAFT}.${S.me.id}` : null; }
function saveDraft() {
  const k = draftKey();
  if (!k) return;
  store.set(k, JSON.stringify({ revival: draft.revival ? [...draft.revival] : null, final: draft.final, finalKey: draft.finalKey }));
}
function loadDraft() {
  const k = draftKey();
  if (!k) return null;
  try { return JSON.parse(store.get(k) ?? 'null'); } catch { return null; }
}

// ---------- 工具 ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const q = (t) => `<span class="title-q">${esc(t)}</span>`;
const hhmm = (iso) => new Date(iso).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });
const route = () => (location.hash.replace(/^#/, '') || '/').split('?')[0];

async function api(path, { method = 'GET', body, admin = false } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers['x-voter-token'] = token;
  if (admin) headers['x-admin-token'] = adminKey ?? '';
  if (screenKey) headers['x-screen-token'] = screenKey;
  let res;
  try {
    res = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  } catch {
    throw new Error('連不上伺服器。請確認網路後再試一次（免費主機閒置後第一次開啟約需 30 秒喚醒）。');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `發生錯誤（${res.status}），請再試一次`), { status: res.status });
  return data;
}

function toast(msg, bad = false) {
  document.querySelector('.toast')?.remove();
  const el = document.createElement('div');
  el.className = `toast${bad ? ' bad' : ''}`;
  el.setAttribute('role', 'status');
  el.textContent = msg;
  document.body.append(el);
  setTimeout(() => el.remove(), 3200);
}

function confirmDialog({ title, body, ok = '確認', danger = false }) {
  return new Promise((resolve) => {
    const prev = document.activeElement;
    const bg = document.createElement('div');
    bg.className = 'modal-bg';
    bg.innerHTML = `<div class="panel modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="panel-head"><h2 class="panel-title ${danger ? 'red' : ''}">${esc(title)}</h2></div>
      <div class="panel-body"><div class="modal-text">${body}</div>
        <div class="row" style="justify-content:flex-end;margin-top:16px">
          <button class="btn btn-ghost" data-v="0">取消</button>
          <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-v="1">${esc(ok)}</button>
        </div></div></div>`;
    const done = (v) => { bg.remove(); document.removeEventListener('keydown', onKey); prev?.focus?.(); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') done(false); };
    bg.addEventListener('click', (e) => { if (e.target === bg) done(false); const b = e.target.closest('[data-v]'); if (b) done(b.dataset.v === '1'); });
    document.addEventListener('keydown', onKey);
    document.body.append(bg);
    bg.querySelector('[data-v="1"]').focus();
  });
}

// ---------- 資料同步 ----------
let refreshing = null;
let refreshAgain = false;
function refresh() {
  // 同一時間只跑一個請求；期間又有更新就再跑一次，避免舊資料蓋掉新資料
  if (refreshing) { refreshAgain = true; return refreshing; }
  refreshing = doRefresh().finally(() => {
    refreshing = null;
    if (refreshAgain) { refreshAgain = false; refresh(); }
  });
  return refreshing;
}
async function doRefresh() {
  try {
    const next = await api('/api/state');
    if (S && next.version < S.version && next.build === S.build) return;
    S = next;
    lastSeen = S.version;
    checkBuild(S.build);
    if (token && !S.me) { token = null; store.set(LS_VOTER, null); } // 已被主持人移除
    followScreen();
    if (route() === '/admin' && adminKey) {
      try {
        const before = A?.pending?.length ?? 0;
        A = await api('/api/admin/state', { admin: true });
        if ((A.pending?.length ?? 0) > before) { toast(`有 ${A.pending.length} 筆加入申請等待核准`); sfx.play('ping'); }
      } catch (e) { if (e.status === 401) { adminKey = null; A = null; store.set(SS_ADMIN, null); toast('登入已過期，請重新輸入密碼', true); } }
    }
    render();
  } catch (e) {
    if (!S) main.innerHTML = `<div class="panel panel-body" role="alert"><p class="err">資料載入失敗</p><p class="muted small" style="margin:8px 0 12px">${esc(e.message)}</p><button class="btn btn-ghost" id="reloadBtn">重新載入</button></div>`;
    document.getElementById('reloadBtn')?.addEventListener('click', () => location.reload());
  }
}

let refreshTimer = 0;
let lastSeen = 0;
function scheduleRefresh() { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 80); }

// ---------- 熱更新：網站部署新版時，已開著的頁面自動換成新版 ----------
let firstBuild = null;
let reloadPending = false;
function checkBuild(build) {
  if (!build) return;
  if (!firstBuild) { firstBuild = build; return; }
  if (build !== firstBuild && !reloadPending) { reloadPending = true; tryReload(); }
}
function tryReload() {
  // 等到沒有在打字、沒有對話框時才重新載入；草稿與登入狀態都會保留
  const busy = document.querySelector('.modal-bg') || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) || revealBusy;
  if (busy) { setTimeout(tryReload, 2000); return; }
  saveDraft();
  store.set(SS_UPDATED, '1', sessionStorage);
  setTimeout(() => location.reload(), 300 + Math.random() * 2500); // 錯開時間，避免所有人同時重新載入
}

// ---------- 即時連線（SSE）＋斷線自動重連＋後備輪詢 ----------
function connect() {
  const conn = document.getElementById('conn');
  const text = document.getElementById('connText');
  let es = null;
  let lastBeat = Date.now();
  let backoff = 1000;
  let retryTimer = 0;
  let live = false;
  const setStatus = (on, msg) => { live = on; conn.classList.toggle('on', on); text.textContent = msg; };
  const open = () => {
    clearTimeout(retryTimer);
    es?.close();
    es = new EventSource(API + '/api/stream');
    es.addEventListener('update', (e) => {
      lastBeat = Date.now();
      let d;
      try { d = JSON.parse(e.data); } catch { d = { v: Number(e.data) }; }
      checkBuild(d.build);
      if (!S || d.v !== lastSeen) scheduleRefresh();
    });
    es.addEventListener('ping', () => { lastBeat = Date.now(); });
    es.onopen = () => {
      const wasDown = !live && S;
      lastBeat = Date.now(); backoff = 1000; setStatus(true, '即時同步中');
      if (wasDown) refresh(); // 斷線期間可能漏掉更新
    };
    es.onerror = () => {
      setStatus(false, navigator.onLine === false ? '離線' : '重新連線中');
      // 瀏覽器放棄重連（例如伺服器重啟回傳錯誤）時，自己用遞增間隔重連
      if (es.readyState === EventSource.CLOSED) {
        retryTimer = setTimeout(open, backoff);
        backoff = Math.min(backoff * 2, 30000);
      }
    };
  };
  open();
  // 看門狗：45 秒沒收到心跳就當作連線卡住，重新連線
  setInterval(() => {
    if (document.hidden) return;
    if (Date.now() - lastBeat > 45000) { setStatus(false, '重新連線中'); open(); }
  }, 10000);
  // 後備輪詢：即時連線正常時 30 秒一次，斷線時 5 秒一次
  let lastPoll = Date.now();
  setInterval(() => {
    if (document.hidden) return;
    if (Date.now() - lastPoll >= (live ? 30000 : 5000)) { lastPoll = Date.now(); refresh(); }
  }, 1000);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    refresh();
    if (!es || es.readyState === EventSource.CLOSED || Date.now() - lastBeat > 45000) open();
  });
  window.addEventListener('online', () => { refresh(); open(); });
  window.addEventListener('offline', () => setStatus(false, '離線'));
}

// ---------- 版面 ----------
function renderChrome() {
  const r = route();
  document.querySelectorAll('.nav a').forEach((a) => {
    const on = a.dataset.route === r || (a.dataset.route === '/read' && r.startsWith('/read/'));
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  const chip = document.getElementById('meChip');
  if (S?.me) { chip.hidden = false; chip.textContent = S.me.name; } else chip.hidden = true;
  const items = [S.title, `目前階段：${S.phaseLabel}`, ...S.log.slice(0, 8).map((l) => `${hhmm(l.at)} ${l.message}`), 'LITERARY AWARD VOL.7', '公開閱讀・文本互讀・點數制評選'];
  const run = items.map((t) => `<span class="ticker-item">${esc(t)}</span>`).join('');
  const tk = document.getElementById('ticker');
  const html = `<div style="display:flex">${run}</div><div style="display:flex" aria-hidden="true">${run}</div>`;
  if (tk.dataset.html !== html) { tk.innerHTML = html; tk.dataset.html = html; }
}

function pageSig() {
  const r = route();
  if (r === '/results') return JSON.stringify([r, S.phase, S.revival, S.final, S.popular, S.claim, S.settings, ['revival', 'final'].includes(S.phase) ? S.voters : 0]);
  if (r === '/admin') return JSON.stringify([r, adminKey ? A?.version : 'login', S.me?.id]);
  // 閱讀中不因其他人投票而重畫，避免捲動位置跳掉
  if (r === '/screen') return JSON.stringify([r, S.screen, S.title, TX?.key, Boolean(TX?.works), TX?.error, Boolean(adminKey), Boolean(screenKey), innerWidth, innerHeight]);
  if (r.startsWith('/read')) return JSON.stringify([r, TX?.key, Boolean(TX?.works), TX?.error, textsKey(), S.phase === 'final', Boolean(S.me?.final)]);
  return JSON.stringify([r, S.version]);
}

function render(force = false) {
  if (!S) return;
  renderChrome();
  const active = document.activeElement;
  if (!force && active && main.contains(active) && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) { pendingRender = true; return; }
  const sig = pageSig();
  if (!force && sig === lastSig) return;
  lastSig = sig;
  pendingRender = false;
  const r = route();
  document.body.classList.toggle('screen-mode', r === '/screen');
  const page = r.startsWith('/read') ? pageRead : { '/screen': pageScreen, '/': pageHome, '/vote': pageVote, '/results': pageResults, '/admin': pageAdmin, '/guide': pageGuide }[r] ?? pageHome;
  page();
  const reading = r.startsWith('/read/') && TX?.works?.find((w) => w.id === r.split('/')[2]);
  document.title = `${reading ? `〈${reading.title}〉` : r.startsWith('/read') ? '閱讀作品' : { '/vote': '我要投票', '/results': '開票結果', '/admin': '主持人後台', '/guide': '使用說明', '/screen': '大螢幕文本' }[r] ?? S.title}・模擬文學獎`;
}
main.addEventListener('focusout', () => setTimeout(() => { if (pendingRender && !main.contains(document.activeElement)) render(); }, 0));

// ---------- 總覽 ----------
function phaseIndex(p = S.phase) { return S.phases.findIndex((x) => x.id === p); }

function stepsHtml() {
  const cur = phaseIndex();
  return `<div class="steps" aria-label="流程進度">${S.phases.map((p, i) => `
    <div class="step ${i < cur ? 'done' : i === cur ? 'now' : ''}" ${i === cur ? 'aria-current="step"' : ''}><span class="n">0${i + 1}</span>${esc(p.label)}</div>`).join('')}</div>`;
}

function phaseBanner() {
  const map = {
    revival: ['敗部復活評審會進行中：請替你認為應該復活的作品投票', '#/vote', '前往投票 ›', 'blue'],
    revival_result: ['敗部復活結果已公布', '#/results', '看結果 ›', ''],
    reading: ['閱讀作品時間：複審作品全文已開放', '#/read', '開始閱讀 ›', 'blue'],
    final: ['複審點數制投票進行中', '#/vote', '前往投票 ›', 'blue'],
    final_result: ['複審開票中！排名即將揭曉', '#/results', '進入開票 ›', ''],
    popular: ['人氣遺珠獎投票中：前三名以外，投給你最喜歡的一首', S.me && !S.me.pending ? '#/vote' : '#/results', S.me && !S.me.pending ? '前往投票 ›' : '看結果 ›', 'blue'],
    claim: ['作者認領：猜猜這首詩是誰寫的', S.me && !S.me.pending ? '#/vote' : '#/results', S.me && !S.me.pending ? '前往指認 ›' : '看大螢幕 ›', 'blue'],
  }[S.phase];
  if (S.phase === 'final_result' && S.final.runoff) {
    return `<a class="banner blue" href="${S.me && !S.me.pending ? '#/vote' : '#/results'}"><span>驟死賽進行中：${S.final.runoff.ids.map((id) => q(workTitle(id))).join(' vs ')}</span><span>${S.me && !S.me.pending ? '前往投票 ›' : '看驟死賽 ›'}</span></a>`;
  }
  if (!map) return '';
  return `<a class="banner ${map[3]}" href="${map[1]}"><span>${map[0]}</span><span>${map[2]}</span></a>`;
}

function pageHome() {
  const revivedRows = S.revival.rows;
  const fw = S.final.works;
  const voters = S.voters.length;
  const headline = {
    waiting: '哪些作品，<br>會留到最後？',
    revival: '敗部復活，<br>誰能再上一次桌？',
    revival_result: '名單確定，<br>複審即將開始',
    reading: '細讀每一行，<br>再決定分數',
    final: '點數已在手上，<br>請慎重落筆',
    final_result: '開票！<br>複審排名揭曉',
    popular: '前三名之外，<br>你最愛哪一首？',
    claim: '這首詩，<br>是誰寫的？',
  }[S.phase];
  main.innerHTML = `<div class="stack">
    ${phaseBanner()}
    <section class="hero">
      <div>
        <p class="eyebrow"><span class="dot pulse"></span>${esc(S.title)}</p>
        <h1>${headline}</h1>
        <p class="lead">敗部復活評審會於複審正式開始前半小時舉行；複審自所有進入複審之作品中，以點數制評選。整體討論與投票並行，強調公開閱讀與文本間的相互比較。</p>
      </div>
      <div>${stepsHtml()}</div>
    </section>

    <section class="kpis" aria-label="概況">
      <div class="kpi"><p class="k">評審人數</p><p class="v">${voters}</p><p class="s">全體現任社員或受邀嘉賓</p></div>
      <div class="kpi"><p class="k">敗部復活已投</p><p class="v">${S.revival.ballots}</p><p class="s">與會 ${S.revival.attendees} 人・需 ${S.revival.need} 票復活</p></div>
      <div class="kpi"><p class="k">複審作品</p><p class="v">${fw.length}<small> 部</small></p><p class="s">${fw.some((w) => w.revived) ? `含復活 ${fw.filter((w) => w.revived).length} 部・` : ''}最高 ${fw.length} 分、最低 1 分</p></div>
      <div class="kpi"><p class="k">複審已投</p><p class="v">${S.final.ballots}<small> / ${voters}</small></p><p class="s">${S.phase === 'final' ? '投票進行中' : phaseIndex() >= phaseIndex('final_result') ? '已截止開票' : '尚未開始'}</p></div>
    </section>

    <section class="grid g-2">
      <div class="panel">
        <div class="panel-head"><h2 class="panel-title">複審作品</h2><span class="hint">${fw.length} 部</span>${phaseIndex() >= phaseIndex('reading') ? '<a class="btn btn-ghost btn-sm" href="#/read" style="margin-left:auto">閱讀全文 ›</a>' : ''}</div>
        <ul class="works">${fw.map((w, i) => `<li><span class="idx">${i + 1}</span><span class="t">${q(w.title)}</span>${w.revived ? '<span class="chip chip-gold">敗部復活</span>' : '<span class="chip chip-dim">進入複審</span>'}</li>`).join('')}</ul>
      </div>
      <div class="panel">
        <div class="panel-head"><h2 class="panel-title gold">敗部復活作品</h2><span class="hint">${S.works.revival.length} 部・達與會者二分之一票數即復活</span></div>
        <ul class="works">${S.works.revival.map((w, i) => {
          const r = revivedRows?.find((x) => x.id === w.id);
          const chip = !r ? '<span class="chip chip-dim">待表決</span>' : !r.revealed ? '<span class="chip chip-dim">待揭曉</span>' : r.revived ? `<span class="chip chip-gold">復活・${r.votes} 票</span>` : `<span class="chip chip-red">淘汰・${r.votes} 票</span>`;
          return `<li><span class="idx">${i + 1}</span><span class="t">${q(w.title)}</span>${chip}</li>`;
        }).join('')}</ul>
      </div>
    </section>

    <section class="grid g-main">
      <div class="panel rules">
        <div class="panel-head"><h2 class="panel-title">評選辦法</h2></div>
        <div class="panel-body"><ol>
          <li><b>參與人員：</b>全體現任社員或受邀之文學相關嘉賓。${S.settings.requireApproval ? '輸入名字後須經主持人核准才能投票。' : ''}沒參加敗部復活的人也可以參加複審，但每一輪投票開放後就不能再加入，請在投票開始前加入。</li>
          <li><b>敗部復活評審會：</b>於複審正式開始前半小時舉行。具敗部復活資格之作品，經與會者投票表決，凡獲得與會者二分之一（1/2）以上票數之作品即成功復活，進入正式複審；未達門檻者立即淘汰。每位與會者可以投給任意多部作品，也可以都不投。</li>
          <li><b>複審點數制：</b>作品共 N 部時，最高分為 N、最低 1 分，每個分數只能給一次（例如 ${fw.length} 部作品就是 ${fw.length}、${fw.length - 1}……1 分各一次）。</li>
          <li><b>計分：</b>加總所有評審的分數，依總分排序。總分相同的作品進行「驟死賽」：評審在同分作品中再選一部，得票多者勝；仍同票就再比一輪。</li>
        </ol></div>
      </div>
      <div class="panel">
        <div class="panel-head"><h2 class="panel-title">評審名單</h2><span class="hint">${S.settings.showVoted ? '<span class="mark r" style="display:inline-block"></span> 復活票　<span class="mark f" style="display:inline-block"></span> 複審票' : '投票狀態不公開'}</span></div>
        <div class="panel-body">${voters ? `<div class="voters">${S.voters.map((v) => `<span class="voter">${S.settings.showVoted ? `<span class="marks"><i class="mark ${v.revivalVoted ? 'r' : ''}"></i><i class="mark ${v.finalVoted ? 'f' : ''}"></i></span>` : ''}${esc(v.name)}</span>`).join('')}</div>`
          : `<div class="empty"><b>還沒有評審加入</b><span class="hint">到「我要投票」輸入名字就能加入。</span><p style="margin-top:12px"><a class="btn btn-primary" href="#/vote">加入評審</a></p></div>`}</div>
      </div>
    </section>

    ${S.joinOpen ? `<section class="panel qr-panel">
      <div class="panel-head"><h2 class="panel-title gold">掃描加入評審</h2><span class="hint">用手機相機掃描，直接開啟投票頁</span></div>
      <div class="panel-body qr-body">
        <img src="${API}/api/qr.svg" alt="加入評審的 QR Code" width="200" height="200" />
        <div><p class="qr-url">${esc(location.origin + location.pathname)}#/vote</p>
        <p class="hint">掃描後輸入名字${S.settings.requireApproval ? '，主持人核准後就能投票' : '就能加入'}。已經加入的評審換手機時，輸入原本的名字即可申請接回身分。</p></div>
      </div>
    </section>` : ''}

    <section class="panel">
      <div class="panel-head"><h2 class="panel-title red">最新動態</h2></div>
      <div class="panel-body">${S.log.length ? `<ul class="feed">${S.log.map((l) => `<li><time>${hhmm(l.at)}</time><span>${esc(l.message)}</span></li>`).join('')}</ul>` : '<p class="hint">還沒有任何動態。</p>'}</div>
    </section>
  </div>`;
}

// ---------- 使用說明 ----------
function pageGuide() {
  const approval = S.settings.requireApproval;
  const step = (n, title, body) => `<li class="g-step"><span class="g-n">${n}</span><div><b>${title}</b><p>${body}</p></div></li>`;
  main.innerHTML = `<div class="stack guide">
    <section class="hero" style="grid-template-columns:1fr">
      <div><p class="eyebrow"><span class="dot pulse"></span>使用說明</p>
      <h1>第一次使用？看這裡</h1>
      <p class="lead">評審只要一支手機就能投票；主持人用後台控制流程與開票節奏，大螢幕投影「開票結果」頁。</p>
      <nav class="row g-jump" aria-label="說明目錄"><a class="btn btn-ghost btn-sm" href="#/guide" data-jump="g-judge">評審篇</a><a class="btn btn-ghost btn-sm" href="#/guide" data-jump="g-host">主持人篇</a><a class="btn btn-ghost btn-sm" href="#/guide" data-jump="g-rules">計票規則</a><a class="btn btn-ghost btn-sm" href="#/guide" data-jump="g-safe">安全須知</a><a class="btn btn-ghost btn-sm" href="#/guide" data-jump="g-faq">常見問題</a></nav></div>
    </section>

    <section class="panel" id="g-judge">
      <div class="panel-head"><h2 class="panel-title gold">評審篇</h2><span class="hint">只要照著做，不用安裝任何東西</span></div>
      <ol class="g-steps">
        ${step(1, '掃描 QR Code 或打開「我要投票」', '大螢幕的總覽頁有 QR Code，用手機相機掃描就會開啟投票頁。')}
        ${step(2, '輸入你的名字', approval ? '輸入現場使用的名字後送出，畫面會顯示「等待主持人核准」。主持人核准後，選票會自動出現，不用重新整理。' : '輸入現場使用的名字就加入了。')}
        ${step(3, '敗部復活投票', '勾選你認為應該復活的作品，可以複選，也可以都不選。按「送出選票」後會再讓你確認一次。截止前都可以修改。')}
        ${step(4, '閱讀作品', '敗部復活結果公布後，主持人會開放「閱讀作品」。打開上方的「閱讀作品」就能看到所有複審作品的全文（含復活作品），可以調整字級、切換紙本底色，用左右鍵翻頁。')}
        ${step(5, '複審點數制投票', '作品共 N 部時，給每部作品 N 到 1 分，每個分數只能用一次。點到已經用過的分數，兩部作品會自動互換。全部給完才能送出，送出前會列出你的分數讓你確認。')}
        ${step(6, '看開票', '投票截止後，到「開票結果」看主持人逐一揭曉。如果有作品同分，手機會出現「驟死賽」選票，請在同分作品中選一部。')}
      </ol>
      <div class="panel-body g-tip"><b>換手機了？</b>在新手機輸入原本的名字，主持人核准後就會接回你的身分和已經投的票，舊手機會自動登出。<br><b>沒送出就關掉了？</b>還沒送出的勾選與分數會存在這支手機上，重新打開還在。</div>
    </section>

    <section class="panel" id="g-host">
      <div class="panel-head"><h2 class="panel-title red">主持人篇</h2><span class="hint">從頁尾「主持人後台」登入</span></div>
      <ol class="g-steps">
        ${step(1, '活動前', '先打開網站一次喚醒主機（免費主機閒置後第一次開啟約需 30 秒）。到後台確認作品名單、網站標題，並把投影電腦開在「開票結果」或總覽頁，按「投影全螢幕」。')}
        ${step(2, '核准評審', '評審申請加入時，後台最上方會出現「等待核准」。確認是現場的評審本人再按「核准」，不認識的名字就按「拒絕」。')}
        ${step(3, '開放敗部復活投票', '在「階段控制」按「敗部復活投票中」。投票進行中，後台會列出還沒投票的人；開放後就不能再有新評審加入。')}
        ${step(4, '公布敗部復活結果', '切到「敗部復活結果公布」，按「揭曉下一部」（或鍵盤 → 、空白鍵）一部一部公布；按錯可以按「收回上一個」（或 ←）。')}
        ${step(5, '閱讀作品', '敗部復活揭曉完後切到「閱讀作品」，評審手機會開放複審作品全文，這段時間也可以加入新評審。主持人自己要投票的話，在後台「主持人也要投票」加入即可。要把作品投到大螢幕上一起讀：先在後台「大螢幕投放文本」設定投影密碼，投影電腦打開網址後面加 #/screen（頁尾「投影模式」）輸入投影密碼，再用手機後台選作品、翻頁、調字級。投影電腦沒有後台權限。')}
        ${step(6, '複審投票與開票', '切到「複審投票中」讓評審給分，全員投完後切到「複審開票」，每按一次「開下一部」就開出一部作品，大螢幕每 1.5 秒加上一位評審的分數，排名即時換位；最後有同分就進行驟死賽。')}
        ${step(7, '人氣遺珠獎', '名次確定後切到「人氣遺珠獎」，評審在前三名以外的作品中投一票給最喜歡的詩。這時還不知道作者是誰，請提醒大家不要投自己的作品。全員投完後在後台按「截止並公布」。')}
        ${step(8, '作者認領', '切到「作者認領」，從最後一名往第一名一部一部進行：在後台選作品 → 評審在手機指認作者（不能指自己）→「截止指認並公布」讓大家看票數 →「開放作者認領」，作者在手機按「這是我的作品」→ 主持人確認揭曉。全部揭曉後自動公布慧眼獎（猜中最多）和偽裝獎（最少人猜中的作者）。')}
        ${step(9, '活動結束', '開完票可以在開票頁「下載結果公告圖」，也可以在後台「匯出 CSV」保存完整選票。')}
      </ol>
      <div class="panel-body g-tip"><b>出狀況時：</b>每次換階段、清除資料前都會自動備份，後台「自動備份」可以一鍵還原。所有主持人操作都會記錄在「最新動態」。</div>
    </section>

    <section class="panel" id="g-rules">
      <div class="panel-head"><h2 class="panel-title">計票規則</h2></div>
      <div class="panel-body rules"><ol>
        <li><b>敗部復活：</b>得票達與會者二分之一以上（含本數）即復活，例如 10 人需 5 票。主持人可改成「超過二分之一」。與會人數預設為實際投票人數。</li>
        <li><b>複審：</b>加總所有評審的分數，依總分排序。</li>
        <li><b>同分：</b>總分相同的作品拿出來進行驟死賽。每位評審在同分作品中選一部，得票多的名次在前；同票就再比一輪，直到分出高下。</li>
        <li><b>人氣遺珠獎：</b>前三名以外的作品，每位評審投一票，得票最多者得獎；同票並列。</li>
        <li><b>作者認領：</b>慧眼獎頒給猜中最多作者的評審；偽裝獎頒給被猜中比例最低的作者（只算有人指認的作品，作者未到場的不列入）。</li>
      </ol></div>
    </section>

    <section class="panel" id="g-safe">
      <div class="panel-head"><h2 class="panel-title red">安全須知</h2><span class="hint">投票公正的關鍵</span></div>
      <div class="panel-body rules"><ul>
        <li><b>只核准現場的評審本人。</b>${approval ? '沒有經過主持人核准的人無法投票，這是防止刷票的關鍵。' : '目前主持人關閉了核准，任何人輸入名字都能投票，建議在後台開啟「加入評審需主持人核准」。'}</li>
        <li><b>手機就是你的選票。</b>不要把已登入的手機借給別人，別人可以用它替你投票。</li>
        <li><b>主持人密碼不要外流。</b>投影電腦不要登入後台；用完公用電腦請按「登出後台」。密碼連續輸錯會暫時鎖住。</li>
        <li><b>投票資料只存在本網站的伺服器</b>，網址與畫面上不會出現密碼；結果公告圖在你的瀏覽器裡產生，不會上傳。</li>
      </ul></div>
    </section>

    <section class="panel" id="g-faq">
      <div class="panel-head"><h2 class="panel-title">常見問題</h2></div>
      <div class="panel-body faq">
        <details><summary>畫面沒有更新怎麼辦？</summary><p>網站會自動即時更新，右上角顯示「即時同步中」就是正常的。如果顯示「重新連線中」，通常幾秒內就會恢復；真的不行再重新整理頁面，投過的票不會不見。</p></details>
        <details><summary>投票開始後還能加入嗎？</summary><p>每一輪投票開放後就不能有新評審加入。在敗部復活結果公布後、閱讀作品期間（複審開始前）可以加入，參加複審。換手機不受這個限制。</p></details>
        <details><summary>送出後可以改票嗎？</summary><p>可以，在主持人截止該輪投票之前都可以修改，以最後一次送出的為準。</p></details>
        <details><summary>其他人看得到我投了什麼嗎？</summary><p>投票中不會公開分數。開票後，開票明細會列出每位評審給的分數${S.settings.publicNames ? '（目前設定為顯示評審名字）' : '（目前設定為匿名，以評審 A、B、C 顯示）'}。</p></details>
        <details><summary>網站更新了，我需要做什麼嗎？</summary><p>不用。網站換新版時，開著的頁面會自動更新，登入狀態和還沒送出的選票都會保留。</p></details>
      </div>
    </section>
  </div>`;
  main.querySelectorAll('[data-jump]').forEach((a) => a.addEventListener('click', (e) => {
    e.preventDefault();
    document.getElementById(a.dataset.jump)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));
}

// ---------- 閱讀作品（藝廊） ----------
// 作品全文只給已核准的評審與主持人，所以不放在公開狀態裡，另外向 /api/texts 拿，只存在記憶體。
const LS_READ = 'wen.read';
const LS_READER = 'wen.reader';  // 字級與「紙本」底色偏好
const FS_STEPS = [0.88, 1, 1.12, 1.26, 1.42];
let TX = null;
let galleryFilter = 'all';

const readKey = () => `${LS_READ}.${S.me?.id ?? 'host'}`;
function readSet() { try { return new Set(JSON.parse(store.get(readKey()) ?? '[]')); } catch { return new Set(); } }
function markRead(id) { const s = readSet(); if (!s.has(id)) { s.add(id); store.set(readKey(), JSON.stringify([...s])); } }
function readerPrefs() {
  try { const p = JSON.parse(store.get(LS_READER) ?? '{}'); return { size: FS_STEPS[p.size] ? p.size : 1, paper: Boolean(p.paper) }; } catch { return { size: 1, paper: false }; }
}
function textsKey() {
  return JSON.stringify([phaseIndex() >= phaseIndex('reading'), S.final.works.map((w) => w.id + w.title), S.me?.id ?? '', S.me?.pending ?? false, Boolean(adminKey), Boolean(screenKey)]);
}
async function loadTexts() {
  const key = textsKey();
  if (TX?.key === key) return;
  TX = { key, loading: true };
  try {
    const r = await api('/api/texts', { admin: Boolean(adminKey) });
    if (TX.key === key) TX = { key, works: r.works };
  } catch (e) {
    if (e.status === 401 && screenKey) { screenLogout('投影密碼已變更，請重新輸入'); return; }
    if (TX.key === key) TX = { key, error: e.message };
  }
  if (route().startsWith('/read') || route() === '/screen') { lastSig = ''; render(true); }
}

function readGate() {
  if (adminKey || screenKey) return '';
  const head = (h, lead) => `<section class="hero" style="grid-template-columns:1fr"><div><p class="eyebrow"><span class="dot pulse"></span>READING ROOM・閱讀作品</p><h1 style="font-size:clamp(28px,5vw,40px)">${h}</h1><p class="lead">${lead}</p></div></section>`;
  if (phaseIndex() < phaseIndex('reading')) {
    return `<div class="stack" style="max-width:640px;margin:0 auto">${head('閱讀作品尚未開放', '敗部復活結果公布後，主持人會開放「閱讀作品」。屆時這裡會出現所有複審作品的全文，包含成功復活的作品。')}</div>`;
  }
  if (!S.me) return `<div class="stack" style="max-width:640px;margin:0 auto">${head('加入評審後就能閱讀', '作品全文只開放給評審。輸入名字加入，主持人核准後就能開始閱讀。')}${emptyBox('作品全文只給評審看', '現在這個階段可以加入評審。', '<a class="btn btn-primary" href="#/vote">輸入名字加入</a>')}</div>`;
  if (S.me.pending) return `<div class="stack" style="max-width:640px;margin:0 auto">${head(`${esc(S.me.name)}，請稍候`, '')}${emptyBox('等待主持人核准', '主持人核准後，作品會自動出現，不用重新整理。')}</div>`;
  return '';
}

const lineCount = (body) => body.split('\n').filter((l) => l.trim()).length;
const charCount = (body) => body.replace(/\s/g, '').length;
const excerpt = (body, n = 4) => body.split('\n').filter((l) => l.trim()).slice(0, n);

function pageRead() {
  const gate = readGate();
  if (gate) { main.innerHTML = gate; return; }
  if (TX?.key !== textsKey()) loadTexts();
  if (!TX?.works) {
    main.innerHTML = TX?.error
      ? `<div class="stack" style="max-width:640px;margin:0 auto">${emptyBox('作品載入失敗', TX.error, '<button class="btn btn-ghost" id="retryTexts">再試一次</button>')}</div>`
      : '<div class="panel panel-body" role="status"><p class="muted">正在打開作品…</p></div>';
    main.querySelector('#retryTexts')?.addEventListener('click', () => { TX = null; render(true); });
    return;
  }
  const id = route().split('/')[2];
  if (id) return readerView(id);
  galleryView();
}

function galleryView() {
  const works = TX.works;
  const read = readSet();
  const revived = works.filter((w) => w.revived).length;
  const done = works.filter((w) => read.has(w.id)).length;
  if (!revived) galleryFilter = 'all';
  const shown = works.map((w, i) => ({ ...w, no: i + 1 })).filter((w) => galleryFilter === 'all' || (galleryFilter === 'revived') === w.revived);
  const preview = adminKey && phaseIndex() < phaseIndex('reading');
  main.innerHTML = `<div class="stack gallery">
    ${preview ? '<div class="banner"><span>主持人預覽：評審要等你切換到「閱讀作品」階段才看得到全文</span><span></span></div>' : ''}
    ${S.phase === 'final' && S.me && !S.me.pending ? `<a class="banner blue" href="#/vote"><span>複審投票已經開始${S.me.final ? '（你已投票，截止前可修改）' : ''}</span><span>前往投票 ›</span></a>` : ''}
    <section class="gal-hero">
      <p class="eyebrow"><span class="dot pulse"></span>READING ROOM・閱讀作品</p>
      <h1>複審作品<span class="gal-amp">・</span>全文閱讀</h1>
      <p class="lead">共 <b>${works.length}</b> 部作品：進入複審 ${works.length - revived} 部${revived ? `、敗部復活 ${revived} 部` : ''}。點一張卡片開始閱讀，讀完可以直接翻到下一部。</p>
      <div class="gal-progress" aria-label="閱讀進度">
        <div class="track"><i style="width:${works.length ? (done / works.length) * 100 : 0}%"></i></div>
        <span><b class="num">${done}</b> / ${works.length} 已讀</span>
      </div>
      ${revived ? `<div class="seg gal-filter" role="group" aria-label="篩選作品">
        ${[['all', '全部'], ['finalist', '進入複審'], ['revived', '敗部復活']].map(([k, t]) => `<button data-gf="${k}" aria-pressed="${galleryFilter === k}">${t}</button>`).join('')}
      </div>` : ''}
    </section>
    <ol class="art-grid">
      ${shown.map((w, i) => `<li style="--i:${i}"><a class="art-card${w.revived ? ' revived' : ''}${read.has(w.id) ? ' is-read' : ''}" href="#/read/${encodeURIComponent(w.id)}" aria-label="閱讀〈${esc(w.title)}〉${read.has(w.id) ? '（已讀）' : ''}">
        <span class="art-no" aria-hidden="true">${String(w.no).padStart(2, '0')}</span>
        <span class="art-tag">${w.revived ? '敗部復活' : '進入複審'}</span>
        <h3 class="art-title">${q(w.title)}</h3>
        ${w.body ? `<p class="art-ex">${excerpt(w.body).map(esc).join('<br>')}</p>` : '<p class="art-ex muted">（尚未提供全文）</p>'}
        <span class="art-foot">
          <span>${w.body ? `${lineCount(w.body)} 行・${charCount(w.body)} 字` : ''}${w.notes.length ? '・附註解' : ''}</span>
          <span class="art-go">${read.has(w.id) ? '<span class="art-check">✓</span> 已讀' : '開始閱讀 →'}</span>
        </span>
      </a></li>`).join('')}
    </ol>
  </div>`;
  main.querySelectorAll('[data-gf]').forEach((b) => b.addEventListener('click', () => { galleryFilter = b.dataset.gf; lastSig = ''; render(true); }));
}

function readerView(id) {
  const works = TX.works;
  const i = works.findIndex((w) => w.id === id);
  if (i < 0) { main.innerHTML = `<div class="stack" style="max-width:640px;margin:0 auto">${emptyBox('找不到這部作品', '可能不在這次的複審名單裡。', '<a class="btn btn-ghost" href="#/read">回到全部作品</a>')}</div>`; return; }
  const w = works[i];
  const prev = works[i - 1];
  const next = works[i + 1];
  const p = readerPrefs();
  markRead(w.id);
  main.innerHTML = `<div class="reader${p.paper ? ' paper' : ''}" style="--fs:${FS_STEPS[p.size]}">
    <div class="reader-bar">
      <a class="btn btn-ghost btn-sm" href="#/read">‹ 全部作品</a>
      <span class="reader-pos"><b class="num">${String(i + 1).padStart(2, '0')}</b> / ${String(works.length).padStart(2, '0')}</span>
      <div class="reader-tools" role="group" aria-label="閱讀設定">
        <button class="rt" data-fs="-1" aria-label="縮小字級" ${p.size === 0 ? 'disabled' : ''}>A<small>−</small></button>
        <button class="rt" data-fs="1" aria-label="放大字級" ${p.size === FS_STEPS.length - 1 ? 'disabled' : ''}>A<small>＋</small></button>
        <button class="rt" id="paperToggle" aria-pressed="${p.paper}" title="切換紙本／夜間底色">${p.paper ? '紙本' : '夜讀'}</button>
      </div>
    </div>
    <article class="sheet" aria-labelledby="sheetTitle">
      <p class="sheet-meta"><span class="sheet-tag${w.revived ? ' revived' : ''}">${w.revived ? '敗部復活' : '進入複審'}</span><span>No.${String(i + 1).padStart(2, '0')}</span></p>
      <h1 class="sheet-title" id="sheetTitle">〈${esc(w.title)}〉</h1>
      <span class="sheet-rule" aria-hidden="true"></span>
      ${w.body ? `<div class="poem">${esc(w.body)}</div>` : '<p class="muted">主辦單位尚未提供這部作品的全文。</p>'}
      ${w.notes.length ? `<aside class="sheet-notes" aria-label="作者註解"><h2>註解</h2>${w.notes.map((n) => `<p>${esc(n)}</p>`).join('')}</aside>` : ''}
      <p class="sheet-end" aria-hidden="true">◆</p>
    </article>
    <nav class="reader-nav" aria-label="上一部與下一部">
      ${prev ? `<a class="rn prev" href="#/read/${encodeURIComponent(prev.id)}"><span class="hint">‹ 上一部</span><b>${q(prev.title)}</b></a>` : '<span></span>'}
      ${next ? `<a class="rn next" href="#/read/${encodeURIComponent(next.id)}"><span class="hint">下一部 ›</span><b>${q(next.title)}</b></a>` : `<a class="rn next" href="#/read"><span class="hint">全部讀完了嗎？</span><b>回到作品總覽</b></a>`}
    </nav>
    ${S.phase === 'final' && S.me && !S.me.pending ? '<p style="text-align:center;margin-top:20px"><a class="btn btn-gold" href="#/vote">前往複審投票</a></p>' : ''}
  </div>`;
  const save = (np) => { store.set(LS_READER, JSON.stringify(np)); const r = main.querySelector('.reader'); r.style.setProperty('--fs', FS_STEPS[np.size]); r.classList.toggle('paper', np.paper); };
  main.querySelectorAll('[data-fs]').forEach((b) => b.addEventListener('click', () => {
    const np = readerPrefs(); np.size = Math.max(0, Math.min(FS_STEPS.length - 1, np.size + Number(b.dataset.fs))); save(np);
    main.querySelector('[data-fs="-1"]').disabled = np.size === 0;
    main.querySelector('[data-fs="1"]').disabled = np.size === FS_STEPS.length - 1;
  }));
  main.querySelector('#paperToggle').addEventListener('click', (e) => {
    const np = readerPrefs(); np.paper = !np.paper; save(np);
    e.currentTarget.setAttribute('aria-pressed', np.paper); e.currentTarget.textContent = np.paper ? '紙本' : '夜讀';
  });
}

// ---------- 大螢幕投放文本 ----------
// 投影電腦先登入主持人後台，再打開「#/screen」。主持人在手機後台選作品、翻頁，大螢幕跟著換。
// 全文只給主持人與評審，所以投影畫面一定要在已登入主持人的裝置上開。
const SCR_FS = [3.2, 3.8, 4.5, 5.3, 6.2];  // 字級（vh）
let scrCache = { key: '', pages: [] };
let scrReported = '';

function scrItems(w) {
  const items = [{ k: 'title', html: `<p class="scr-tag${w.revived ? ' revived' : ''}">${w.revived ? '敗部復活' : '進入複審'}</p><h1 class="scr-title">〈${esc(w.title)}〉</h1>` }];
  for (const line of (w.body ?? '主辦單位尚未提供這部作品的全文。').split('\n')) {
    items.push(line.trim() ? { k: 'line', html: esc(line) } : { k: 'gap', html: '' });
  }
  while (items.length > 1 && items[items.length - 1].k === 'gap') items.pop();
  if (w.notes?.length) {
    items.push({ k: 'notes-h', html: '註解' });
    for (const n of w.notes) items.push({ k: 'note', html: esc(n) });
  }
  return items;
}
const scrItemHtml = (it) => `<div class="scr-${it.k}">${it.html}</div>`;

// 依投影畫面的實際大小分頁：一行一行放進去，放不下就換頁
function scrPaginate(items, box) {
  const m = box.cloneNode(false);
  m.style.cssText = `position:absolute;left:-99999px;top:0;width:${box.clientWidth}px;height:${box.clientHeight}px;visibility:hidden;overflow:hidden`;
  document.body.append(m);
  const pages = [[]];
  for (const it of items) {
    const cur = pages[pages.length - 1];
    if (!cur.length && it.k === 'gap') continue;  // 頁首不要空行
    m.insertAdjacentHTML('beforeend', scrItemHtml(it));
    if (m.scrollHeight > m.clientHeight + 1 && cur.length) {
      m.innerHTML = '';
      if (it.k === 'gap') { pages.push([]); continue; }
      m.insertAdjacentHTML('beforeend', scrItemHtml(it));
      pages.push([it]);
    } else cur.push(it);
  }
  m.remove();
  return pages.filter((p) => p.length);
}

function pageScreen() {
  if (!adminKey && !screenKey) {
    main.innerHTML = `<div class="scr scr-idle"><div class="scr-idle-in">
      <p class="eyebrow"><span class="dot pulse"></span>投影模式</p>
      <h1>輸入投影密碼</h1>
      <p class="lead">投影模式只能顯示作品藝廊與主持人投放的文本，沒有任何後台權限。投影密碼由主持人在後台設定。</p>
      <form id="scrLogin" class="row" style="margin-top:12px;justify-content:center" novalidate>
        <input class="field" id="scrPw" type="password" autocomplete="off" aria-label="投影密碼" placeholder="投影密碼" style="max-width:260px" />
        <button class="btn btn-primary" type="submit">進入投影模式</button>
      </form>
      <p class="small" id="scrErr" role="alert" style="color:#FF8A96;min-height:1.5em"></p>
    </div></div>`;
    main.querySelector('#scrLogin').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('button'); btn.disabled = true;
      try {
        const r = await api('/api/screen/login', { method: 'POST', body: { password: main.querySelector('#scrPw').value } });
        screenKey = r.token; store.set(LS_SCREEN, screenKey);
        lastScreenId = S.screen?.id ?? null;
        TX = null; lastSig = ''; render(true);
        toast('已進入投影模式');
      } catch (err) { main.querySelector('#scrErr').textContent = err.message; btn.disabled = false; }
    });
    return;
  }
  if (TX?.key !== textsKey()) loadTexts();
  const sc = S.screen ?? { id: null, page: 0, pages: 1, size: 2 };
  const w = sc.id && TX?.works?.find((x) => x.id === sc.id);
  const fsBtn = document.fullscreenEnabled ? `<button class="scr-fs" id="scrFs" title="全螢幕（快捷鍵 F）">${document.fullscreenElement ? '離開全螢幕' : '全螢幕'}</button>` : '';
  if (!w) {
    const loading = sc.id && !TX?.works;
    main.innerHTML = `<div class="scr scr-idle">${fsBtn}<div class="scr-idle-in">
      <p class="eyebrow"><span class="dot pulse"></span>LITERARY AWARD VOL.7</p>
      <h1>${esc(S.title)}</h1>
      <p class="lead">${loading ? '正在載入作品…' : TX?.error ? esc(TX.error) : '大螢幕待命中。主持人在後台「大螢幕投放文本」選一部作品，就會顯示在這裡。'}</p>
      <p class="row" style="justify-content:center;margin-top:8px"><a class="btn btn-ghost" href="#/read">作品藝廊</a><a class="btn btn-ghost" href="#/results">開票結果</a><a class="btn btn-ghost" href="#/">總覽</a>${screenKey ? '<button class="btn btn-ghost" id="scrOut">登出投影模式</button>' : ''}</p>
      ${screenKey ? '<p class="hint">這台電腦已在投影模式：主持人投放作品時會自動切到這個畫面，停止投放後回到原本的頁面。</p>' : ''}
    </div></div>`;
    bindScreen();
    return;
  }
  main.innerHTML = `<div class="scr" style="--scr-fs:${SCR_FS[sc.size] ?? SCR_FS[2]}vh">${fsBtn}
    <div class="scr-body" id="scrBody"></div>
    <div class="scr-foot"><span>〈${esc(w.title)}〉</span><span class="num" id="scrPos"></span></div>
  </div>`;
  const box = main.querySelector('#scrBody');
  const key = JSON.stringify([w.id, w.title, sc.size, box.clientWidth, box.clientHeight, TX.key]);
  if (scrCache.key !== key) scrCache = { key, pages: scrPaginate(scrItems(w), box) };
  const pages = scrCache.pages;
  const page = Math.min(sc.page, pages.length - 1);
  box.innerHTML = pages[page].map(scrItemHtml).join('');
  main.querySelector('#scrPos').textContent = pages.length > 1 ? `${page + 1} / ${pages.length}` : '';
  // 把實際頁數回報給伺服器，主持人手機上才知道總共幾頁
  const rep = `${key}|${pages.length}`;
  if (sc.pages !== pages.length && scrReported !== rep) {
    scrReported = rep;
    api('/api/screen', { method: 'POST', body: { pages: pages.length, for: w.id }, admin: Boolean(adminKey) }).catch(() => {});
  }
  bindScreen();
}
function bindScreen() {
  main.querySelector('#scrFs')?.addEventListener('click', toggleFullscreen);
  main.querySelector('#scrOut')?.addEventListener('click', () => screenLogout('已登出投影模式'));
}
function screenLogout(msg) {
  screenKey = null; store.set(LS_SCREEN, null); TX = null; lastSig = ''; render(true);
  if (msg) toast(msg);
}
// 投影模式的電腦：主持人一投放作品就自動切到大螢幕文本，停止投放後回到原本的頁面（例如開票結果）
let screenGen = null;
function followScreen() {
  // 主持人更換或停用投影密碼：投影電腦馬上檢查，失效就登出並清掉記憶體中的全文
  if (screenKey && screenGen !== null && S.screenGen !== screenGen) {
    api('/api/screen/check').catch((e) => { if (e.status === 401) screenLogout('投影密碼已變更，請重新輸入'); });
  }
  screenGen = S.screenGen;
  const id = S.screen?.id ?? null;
  const was = lastScreenId;
  lastScreenId = id;
  if (!screenKey || id === was) return;
  if (id && route() !== '/screen') { screenBack = location.hash || '#/'; location.hash = '#/screen'; }
  else if (!id && route() === '/screen' && screenBack) { const b = screenBack; screenBack = null; location.hash = b; }
}
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen?.(); else document.documentElement.requestFullscreen?.().catch(() => {});
}
// 投影電腦上也能翻頁：← → 、PageUp / PageDown（簡報筆）、空白鍵；F 全螢幕
document.addEventListener('keydown', (e) => {
  if (route() !== '/screen' || !(adminKey || screenKey) || e.altKey || e.ctrlKey || e.metaKey) return;
  if (e.key === 'f' || e.key === 'F') { e.preventDefault(); toggleFullscreen(); return; }
  const step = { ArrowRight: 1, ArrowDown: 1, PageDown: 1, ' ': 1, ArrowLeft: -1, ArrowUp: -1, PageUp: -1 }[e.key];
  if (!step || !S.screen?.id) return;
  e.preventDefault();
  api('/api/screen', { method: 'POST', body: { step }, admin: Boolean(adminKey) }).catch((err) => toast(err.message, true));
});
window.addEventListener('resize', () => { if (route() === '/screen') { clearTimeout(window.__scrT); window.__scrT = setTimeout(() => render(), 200); } });

// 閱讀頁快捷鍵：← → 翻上一部／下一部，Esc 回到總覽
document.addEventListener('keydown', (e) => {
  const r = route();
  if (!r.startsWith('/read/') || e.altKey || e.ctrlKey || e.metaKey) return;
  if (document.querySelector('.modal-bg') || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) return;
  const sel = { ArrowLeft: '.rn.prev', ArrowRight: '.rn.next', Escape: '.reader-bar a' }[e.key];
  const a = sel && main.querySelector(sel);
  if (a) { e.preventDefault(); location.hash = a.getAttribute('href'); }
});

// ---------- 投票 ----------
function pageVote() {
  if (!S.me) return voteJoin();
  const me = S.me;
  if (me.pending) {
    main.innerHTML = `<div class="stack" style="max-width:520px;margin:0 auto">
      <section class="hero" style="grid-template-columns:1fr"><div><p class="eyebrow"><span class="dot pulse"></span>${esc(S.phaseLabel)}</p>
      <h1 style="font-size:clamp(28px,5vw,40px)">${esc(me.name)}，請稍候</h1></div></section>
      ${emptyBox(me.rebind ? '等待主持人確認換裝置' : '等待主持人核准', me.rebind
        ? '這個名字已經是評審。主持人確認是你本人之後，這台裝置會接回原本的身分與選票，舊裝置會自動登出。'
        : '主持人核准後，這裡會自動出現選票，不用重新整理。請告訴主持人你已經送出申請。')}
    </div>`;
    return;
  }
  const status = `<span class="chip ${me.revival ? 'chip-gold' : 'chip-dim'}">敗部復活${me.revival ? '已投' : '未投'}</span> <span class="chip ${me.final ? 'chip-blue' : 'chip-dim'}">複審${me.final ? '已投' : '未投'}</span>`;
  let body = '';
  if (S.phase === 'waiting') body = emptyBox('投票尚未開始', '主持人開放敗部復活投票後，這裡會自動出現選票，不用重新整理。');
  else if (S.phase === 'revival') body = revivalBallot();
  else if (S.phase === 'revival_result') body = emptyBox('敗部復活投票已截止', '結果已公布，請等待主持人開放複審投票。', '<a class="btn btn-ghost" href="#/results">看敗部復活結果</a>');
  else if (S.phase === 'reading') body = emptyBox('現在是閱讀作品時間', '複審投票開始前，請先好好讀完每一部複審作品。主持人開放複審投票後，選票會自動出現在這裡。', '<a class="btn btn-gold" href="#/read">開始閱讀作品</a>');
  else if (S.phase === 'final') body = finalBallot();
  else if (S.phase === 'popular') body = popularBallot();
  else if (S.phase === 'claim') body = claimBallot();
  else if (S.final.runoff) body = runoffBallot();
  else body = emptyBox('複審投票已截止', '開票中！', '<a class="btn btn-gold" href="#/results">進入開票</a>');
  main.innerHTML = `<div class="stack">
    <section class="hero" style="grid-template-columns:1fr">
      <div><p class="eyebrow"><span class="dot pulse"></span>${esc(S.phaseLabel)}</p>
      <h1 style="font-size:clamp(28px,5vw,40px)">${esc(me.name)}，你好</h1>
      <p class="lead">${status}</p></div>
    </section>
    ${body}
  </div>`;
  bindVote();
  bindRunoff();
  bindPopular();
  bindClaim();
}

function emptyBox(title, text, action = '') {
  return `<div class="empty"><b>${esc(title)}</b><span class="hint">${esc(text)}</span>${action ? `<p style="margin-top:12px">${action}</p>` : ''}</div>`;
}

const JOIN_CLOSED = {
  revival: ['敗部復活投票進行中，暫停加入', '投票開放後就不能加入。敗部復活結果公布後、複審投票開始前會重新開放加入，屆時可以參加複審。'],
  final: ['複審投票進行中，已停止加入', '投票開放後就不能再加入評審。'],
  final_result: ['投票已經結束', '可以到「開票結果」看開票。'],
  popular: ['投票已經結束', '可以到「開票結果」看結果。'],
  claim: ['投票已經結束', '可以到「開票結果」看作者認領。'],
};

function voteJoin() {
  const closed = JOIN_CLOSED[S.phase];
  if (closed) {
    main.innerHTML = `<div class="stack" style="max-width:520px;margin:0 auto">
      <section class="hero" style="grid-template-columns:1fr"><div><p class="eyebrow"><span class="dot pulse"></span>${esc(S.phaseLabel)}</p>
      <h1 style="font-size:clamp(28px,5vw,40px)">加入評審</h1></div></section>
      ${emptyBox(closed[0], closed[1], '<a class="btn btn-ghost" href="#/results">看開票結果</a>')}
      <form class="panel panel-body" id="joinForm" novalidate>
        <label class="label" for="name">已經是評審、換了手機？輸入原本的名字</label>
        <input class="field" id="name" name="name" maxlength="20" autocomplete="nickname" required />
        <p class="err" id="joinErr" role="alert" style="margin-top:8px"></p>
        <button class="btn btn-ghost" style="margin-top:8px;width:100%">申請在這台裝置登入</button>
      </form></div>`;
    bindJoin();
    return;
  }
  main.innerHTML = `<div class="stack" style="max-width:520px;margin:0 auto">
    <section class="hero" style="grid-template-columns:1fr">
      <div><p class="eyebrow"><span class="dot pulse"></span>${esc(S.phaseLabel)}</p>
      <h1 style="font-size:clamp(28px,5vw,40px)">加入評審</h1>
      <p class="lead">輸入你在現場使用的名字${S.settings.requireApproval ? '，主持人核准後就能投票' : ''}。之後這台裝置會記住你，在投票截止前都可以修改選票。換了手機的話，輸入原本的名字就能申請接回身分。${['revival_result', 'reading'].includes(S.phase) ? '敗部復活已經結束，現在加入可以閱讀作品並參加複審投票。' : ''}</p></div>
    </section>
    <form class="panel panel-body" id="joinForm" novalidate>
      <label class="label" for="name">名字</label>
      <input class="field" id="name" name="name" maxlength="20" autocomplete="nickname" required />
      <p class="err" id="joinErr" role="alert" style="margin-top:8px"></p>
      <button class="btn btn-primary" style="margin-top:8px;width:100%">加入評審</button>
    </form>
  </div>`;
  bindJoin();
}

function bindJoin() {
  const form = document.getElementById('joinForm');
  const input = form.name;
  input.addEventListener('input', () => { document.getElementById('joinErr').textContent = ''; });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (!name) { document.getElementById('joinErr').textContent = '請輸入名字'; input.focus(); return; }
    const btn = form.querySelector('button');
    btn.disabled = true; btn.textContent = '加入中…';
    try {
      const r = await api('/api/join', { method: 'POST', body: { name } });
      token = r.token; store.set(LS_VOTER, token);
      S = r.state; input.blur(); render(true);
      toast(S.me?.pending ? '已送出申請，請等主持人核准' : `歡迎，${S.me.name}`);
    } catch (err) {
      document.getElementById('joinErr').textContent = err.message;
      btn.disabled = false; btn.textContent = '加入評審';
    }
  });
}

// 敗部復活選票
function revivalBallot() {
  const saved = S.me.revival;
  if (!draft.revival) { const d = loadDraft(); draft.revival = new Set(d?.revival ?? saved ?? []); }
  const changed = !saved || saved.length !== draft.revival.size || saved.some((id) => !draft.revival.has(id));
  return `<section class="panel">
    <div class="panel-head"><h2 class="panel-title gold">敗部復活選票</h2><span class="hint">可複選，也可以都不選。需 ${S.revival.need} 票以上復活（以目前與會 ${S.revival.attendees} 人計）</span></div>
    <div class="panel-body">
      <div class="pick" role="group" aria-label="勾選應該復活的作品">
        ${S.works.revival.map((w) => `<button type="button" data-rv="${w.id}" aria-pressed="${draft.revival.has(w.id)}"><span class="box" aria-hidden="true">${draft.revival.has(w.id) ? '✓' : ''}</span><span class="t">${q(w.title)}</span></button>`).join('')}
      </div>
      <div class="sticky-submit">
        <span><b class="num" style="font-size:22px">${draft.revival.size}</b> <span class="muted">/ ${S.works.revival.length} 部支持復活</span>
          ${saved ? (changed ? ' <span class="chip chip-red">有未送出的修改</span>' : ' <span class="chip chip-ok">已送出・截止前可修改</span>') : ''}</span>
        <button class="btn btn-gold" id="submitRevival" ${saved && !changed ? 'disabled' : ''}>${saved ? '更新選票' : '送出選票'}</button>
      </div>
    </div>
  </section>`;
}

// 複審選票
function finalBallot() {
  const works = S.final.works;
  const n = works.length;
  const key = works.map((w) => w.id).join();
  if (!draft.final || draft.finalKey !== key) {
    const d = loadDraft();
    draft.final = d?.finalKey === key && d.final ? { ...d.final } : { ...(S.me.final ?? {}) };
    draft.finalKey = key;
  }
  const used = new Map(Object.entries(draft.final).map(([id, s]) => [s, id]));
  const done = Object.keys(draft.final).length;
  const saved = S.me.final;
  const changed = !saved || works.some((w) => saved[w.id] !== draft.final[w.id]);
  const scoreBtns = (w) => Array.from({ length: n }, (_, i) => n - i).map((s) => {
    const mine = draft.final[w.id] === s;
    const other = !mine && used.has(s);
    return `<button type="button" data-w="${w.id}" data-s="${s}" aria-pressed="${mine}" class="${other ? 'used' : ''}" aria-label="給〈${esc(w.title)}〉${s} 分${other ? '（已給其他作品，點選會互換）' : ''}">${s}</button>`;
  }).join('');
  return `<section class="panel">
    <div class="panel-head"><h2 class="panel-title">複審點數制選票</h2><span class="hint">共 ${n} 部：最高 ${n} 分、最低 1 分，每個分數只能用一次。點已被使用的分數會與該作品互換。</span></div>
    <div>
      ${works.map((w) => `<div class="score-row">
        <div class="t"><span class="got ${draft.final[w.id] ? '' : 'empty'}" aria-hidden="true">${draft.final[w.id] ?? '–'}</span>${q(w.title)}${w.revived ? '<span class="chip chip-gold">敗部復活</span>' : ''}<a class="read-link" href="#/read/${encodeURIComponent(w.id)}" aria-label="閱讀〈${esc(w.title)}〉全文">全文</a></div>
        <div class="scores" role="group" aria-label="〈${esc(w.title)}〉的分數">${scoreBtns(w)}</div>
      </div>`).join('')}
    </div>
    <div class="panel-body" style="padding-top:0">
      <div class="sticky-submit">
        <span><b class="num" style="font-size:22px">${done}</b> <span class="muted">/ ${n} 部已評分</span>
          ${saved ? (changed ? ' <span class="chip chip-red">有未送出的修改</span>' : ' <span class="chip chip-ok">已送出・截止前可修改</span>') : ''}</span>
        <span class="row">
          <button class="btn btn-ghost btn-sm" id="clearFinal" ${done ? '' : 'disabled'}>全部清除</button>
          <button class="btn btn-primary" id="submitFinal" ${done === n && changed ? '' : 'disabled'}>${saved ? '更新選票' : done === n ? '送出選票' : `還差 ${n - done} 部`}</button>
        </span>
      </div>
    </div>
  </section>`;
}

function rerenderVote(focusSel) {
  lastSig = '';
  render(true);
  if (focusSel) main.querySelector(focusSel)?.focus();
}

function bindVote() {
  main.querySelectorAll('[data-rv]').forEach((b) => b.addEventListener('click', () => {
    const id = b.dataset.rv;
    draft.revival.has(id) ? draft.revival.delete(id) : draft.revival.add(id);
    saveDraft();
    rerenderVote(`[data-rv="${id}"]`);
  }));
  main.querySelector('#submitRevival')?.addEventListener('click', async (e) => {
    const picked = S.works.revival.filter((w) => draft.revival.has(w.id));
    const ok = await confirmDialog({
      title: '確認敗部復活選票',
      body: picked.length ? `你支持以下 ${picked.length} 部作品復活：<br><br>${picked.map((w) => q(w.title)).join('<br>')}` : '你沒有勾選任何作品（不支持任何作品復活）。',
      ok: '確認送出',
    });
    if (!ok) return;
    e.target.disabled = true;
    try {
      S = await api('/api/revival', { method: 'POST', body: { ids: [...draft.revival] } });
      rerenderVote(); toast('敗部復活選票已送出');
    } catch (err) { toast(err.message, true); e.target.disabled = false; }
  });
  main.querySelectorAll('[data-s]').forEach((b) => b.addEventListener('click', () => {
    const w = b.dataset.w; const s = Number(b.dataset.s);
    const d = draft.final;
    if (d[w] === s) delete d[w];
    else {
      const other = Object.keys(d).find((k) => d[k] === s);
      if (other) { if (d[w]) d[other] = d[w]; else delete d[other]; }
      d[w] = s;
    }
    saveDraft();
    rerenderVote(`[data-w="${w}"][data-s="${s}"]`);
  }));
  main.querySelector('#clearFinal')?.addEventListener('click', () => { draft.final = {}; saveDraft(); rerenderVote(); });
  main.querySelector('#submitFinal')?.addEventListener('click', async (e) => {
    const list = S.final.works.filter((w) => draft.final[w.id]).sort((a, b) => draft.final[b.id] - draft.final[a.id]);
    const ok = await confirmDialog({
      title: '確認複審選票',
      body: `請再確認一次你給的分數：<ol class="confirm-list">${list.map((w) => `<li><b class="num">${draft.final[w.id]}</b> 分　${q(w.title)}</li>`).join('')}</ol>投票截止前都還可以修改。`,
      ok: '確認送出',
    });
    if (!ok) return;
    e.target.disabled = true;
    try {
      S = await api('/api/final', { method: 'POST', body: { scores: draft.final } });
      rerenderVote(); toast('複審選票已送出');
    } catch (err) { toast(err.message, true); e.target.disabled = false; }
  });
}

// ---------- 開票 ----------
// 開票節奏由主持人後台控制：伺服器只送出已揭曉的作品／已開出的選票。
// 頁面重建時先畫上一個進度、下一格再畫新進度，讓排名換位與長條有動畫。
const prevView = { finalKey: '', finalStep: 0, revivalKey: '', revivalStep: 0, runoffKey: '', runoffs: 0 };

function revivalResultHtml() {
  const rv = S.revival;
  if (!rv.rows) {
    return `<section class="panel"><div class="panel-head"><h2 class="panel-title gold">敗部復活結果</h2></div><div class="panel-body">${emptyBox(S.phase === 'revival' ? '敗部復活投票進行中' : '敗部復活尚未開始', `目前已有 ${rv.ballots} 人投票，截止後由主持人逐部揭曉。`)}</div></section>`;
  }
  const max = Math.max(rv.attendees, 1);
  const done = rv.revealed >= rv.total;
  const revived = rv.rows.filter((r) => r.revealed && r.revived);
  const rows = done ? [...rv.rows].sort((a, b) => b.votes - a.votes) : rv.rows;
  const last = !done && rv.revealed ? rv.rows[rv.revealed - 1] : null;
  const flash = last
    ? `<div class="flash" style="margin:0 16px 12px"><span class="tag"><span class="dot pulse"></span>揭曉</span><span class="msg">第 ${rv.revealed} 部 ${q(last.title)}：${last.votes} 票，${last.revived ? '成功復活！' : '未達門檻，淘汰'}</span></div>`
    : rv.revealed === 0 ? `<div class="flash" style="margin:0 16px 12px"><span class="tag"><span class="dot pulse"></span>揭曉</span><span class="msg">等待主持人揭曉第一部作品…</span></div>` : '';
  return `<section class="panel">
    <div class="panel-head"><h2 class="panel-title gold">敗部復活結果</h2><span class="hint">與會 ${rv.attendees} 人・門檻 ${rv.need} 票（紅線）・${done ? `復活 ${revived.length} 部` : `已揭曉 ${rv.revealed} / ${rv.total} 部・目前復活 ${revived.length} 部`}</span></div>
    <div class="panel-body" style="padding:12px 0 0">${flash}</div>
    <ul class="rv" id="rvList">${rows.map((r) => {
      const cls = !r.revealed ? 'pending' : r.revived ? 'yes' : '';
      const chip = !r.revealed ? '<span class="chip chip-dim">待揭曉</span>' : r.revived ? '<span class="chip chip-gold">復活</span>' : '<span class="chip chip-red">淘汰</span>';
      const isLast = last && r.id === last.id;
      return `<li class="${cls}${isLast ? ' latest' : ''}" data-id="${r.id}"><span><b>${q(r.title)}</b> ${chip}</span><span class="v">${r.revealed ? `${r.votes}<small class="muted small"> 票</small>` : '<span class="muted">?</span>'}</span>
      <span class="tr"><i data-w="${r.revealed ? (r.votes / max) * 100 : 0}" style="width:${r.revealed && !isLast ? (r.votes / max) * 100 : 0}%"></i><span class="line" style="left:calc(${(rv.need / max) * 100}% - 1px)" title="門檻 ${rv.need} 票"></span></span></li>`;
    }).join('')}
    </ul>
  </section>`;
}

function pageResults() {
  const t = S.final.tally;
  let finalHtml;
  if (!t) {
    finalHtml = `<section class="panel"><div class="panel-head"><h2 class="panel-title">複審開票</h2></div><div class="panel-body">${emptyBox(S.phase === 'final' ? '複審投票進行中' : '複審尚未開始', S.phase === 'final' ? `已收到 ${S.final.ballots} / ${S.voters.length} 張選票。主持人截止投票後開始開票。` : `複審作品共 ${S.final.works.length} 部。`)}</div></section>`;
  } else {
    const live = S.phase === 'final';
    const st = finalView();
    const allDone = !live && st.done.size === S.final.total;
    const doneRows = t.rows.filter((r) => st.done.has(r.id));
    finalHtml = `<section class="panel">
      <div class="panel-head"><h2 class="panel-title red">${live ? '複審即時計分' : '複審開票'}</h2>
        <span class="row">${live ? '<span class="chip chip-red">投票中・即時</span>' : !allDone ? '<span class="chip chip-red">主持人開票中</span>' : '<span class="chip chip-ok">開票完畢</span><button class="btn btn-gold btn-sm" id="posterBtn">下載結果公告圖</button>'}</span></div>
      <div class="panel-body" style="padding-bottom:8px">
        <div class="progress"><span class="small muted">已開</span><b class="num" style="font-size:22px" id="pc">0</b><span class="small muted">/ ${S.final.total} 部作品・${S.final.ballots} 位評審</span><div class="track"><i id="pbar" style="width:0"></i></div></div>
        <div class="flash" id="flash" style="margin-top:12px;visibility:hidden"><span class="tag"><span class="dot pulse"></span>開票</span><span class="msg" id="flashMsg"></span></div>
        ${live ? '' : '<div class="count-strip" id="strip" aria-live="polite"></div>'}
      </div>
      <ol class="board" id="board" style="height:${S.final.works.length * 64}px">${S.final.works.map((w) => `
        <li data-id="${w.id}"><span class="rk">–</span>
          <span class="name"><b>${q(w.title)} ${w.revived ? '<span class="chip chip-gold">復活</span>' : ''}<span class="tiechip"></span></b><span class="track"><i style="width:0"></i></span></span>
          <span class="tot"><span class="tv">0</span><small>分</small></span></li>`).join('')}
      </ol>
    </section>
    ${doneRows.length ? `<section class="panel">
      <div class="panel-head"><h2 class="panel-title">開票明細</h2><span class="hint">已開出作品中每位評審給的分數${S.settings.publicNames ? '' : '（評審匿名）'}</span></div>
      <div class="table-wrap"><table class="mx"><thead><tr><th>作品</th>${S.final.detail.map((b) => `<th>${esc(b.label)}</th>`).join('')}<th>總分</th></tr></thead>
        <tbody>${doneRows.map((r) => `<tr><td>${q(r.title)}</td>${S.final.detail.map((b) => `<td class="n ${b.scores[r.id] === S.final.works.length ? 'hi' : ''}">${b.scores[r.id] ?? ''}</td>`).join('')}<td class="n"><b>${r.total}</b></td></tr>`).join('')}</tbody>
      </table></div>
    </section>` : ''}`;
  }
  const revivalFirst = phaseIndex() <= phaseIndex('revival_result');
  main.innerHTML = `<div class="stack">
    <section class="hero" style="grid-template-columns:1fr">
      <div><p class="eyebrow"><span class="dot pulse"></span>${esc(S.phaseLabel)}</p>
      <div class="row" style="justify-content:space-between;align-items:center"><h1>開票結果</h1><span class="row"><button class="btn btn-ghost btn-sm" id="sfxBtn" aria-pressed="${sfx.on}">${sfx.on ? '音效：開' : '音效：關'}</button>${document.fullscreenEnabled ? `<button class="btn btn-ghost btn-sm" id="fsBtn">${document.fullscreenElement ? '離開全螢幕' : '投影全螢幕'}</button>` : ''}</span></div>
      <p class="lead">敗部復活由主持人逐部揭曉；複審由主持人一次開一部作品，逐一加上每位評審的分數，排名即時變動。</p></div>
    </section>
    ${votingProgress()}
    ${S.phase === 'claim' ? claimHtml() : ''}
    ${phaseIndex() >= phaseIndex('popular') ? popularHtml() : ''}
    ${revivalFirst ? revivalResultHtml() + finalHtml : runoffHtml() + finalHtml + revivalResultHtml()}
  </div>`;

  main.querySelector('#sfxBtn')?.addEventListener('click', () => { sfx.toggle(); if (sfx.on) sfx.play('tick'); lastSig = ''; render(true); });

  // 敗部復活：新揭曉一部時播放音效（復活＝上揚和弦、淘汰＝低音）
  const rvKey = JSON.stringify([S.phase, S.works.revival.map((w) => w.id)]);
  const rvNow = S.revival.rows ? S.revival.revealed : 0;
  if (prevView.revivalKey === rvKey && rvNow > prevView.revivalStep && S.phase === 'revival_result') {
    const done = rvNow >= S.revival.total;
    const latest = done ? null : S.revival.rows[rvNow - 1];
    sfx.play(done ? 'fanfare' : latest?.revived ? 'yes' : 'no');
  }
  prevView.revivalKey = rvKey; prevView.revivalStep = rvNow;

  main.querySelector('#fsBtn')?.addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen().catch(() => {});
  });

  // 敗部復活：最新揭曉的那一部長條從 0 長出來
  requestAnimationFrame(() => requestAnimationFrame(() => {
    main.querySelectorAll('#rvList li.latest .tr i').forEach((i) => { i.style.width = `${i.dataset.w}%`; });
  }));

  main.querySelector('#posterBtn')?.addEventListener('click', makePoster);

  // 驟死賽公布時：音效；第一名因此確定時放彩帶
  const roCount = S.final.runoffs?.length ?? 0;
  if (prevView.runoffKey === rvKey && roCount > prevView.runoffs && S.phase === 'final_result') {
    sfx.play('yes');
    const champs = (S.final.tally?.rows ?? []).filter((r) => r.rank === 1);
    if (champs.length === 1 && champs[0].byRunoff) setTimeout(() => confetti(), 500);
  }
  prevView.runoffKey = rvKey; prevView.runoffs = roCount;
  if (t) drawBoard(true);
}

// ---------- 結果公告圖：在瀏覽器內用 canvas 畫，不上傳到任何地方 ----------
async function makePoster() {
  const t = S.final.tally;
  if (!t || t.rows.some((r) => r.hidden)) return;
  try { await Promise.all([document.fonts.load('900 64px "Noto Sans TC"'), document.fonts.load('700 48px "Barlow Condensed"')]); } catch { /* 字型載入失敗就用系統字 */ }
  const W = 1080; const rows = t.rows; const H = Math.max(1080, 420 + rows.length * 96 + 120);
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const g = cv.getContext('2d');
  const bg = g.createLinearGradient(0, 0, 0, H); bg.addColorStop(0, '#0B1426'); bg.addColorStop(1, '#060B16');
  g.fillStyle = bg; g.fillRect(0, 0, W, H);
  g.fillStyle = '#FF3B4E'; g.fillRect(0, 0, W, 10);
  const TC = '"Noto Sans TC", "PingFang TC", "Microsoft JhengHei", sans-serif';
  const BC = '"Barlow Condensed", "Noto Sans TC", sans-serif';
  g.fillStyle = '#E6B84C'; g.font = `700 34px ${BC}`; g.fillText('LITERARY AWARD VOL.7', 72, 110);
  g.fillStyle = '#FFFFFF'; g.font = `900 64px ${TC}`;
  const title = S.title.length > 16 ? S.title.slice(0, 16) + '…' : S.title;
  g.fillText(title, 72, 196);
  g.fillStyle = '#9AA8C2'; g.font = `500 30px ${TC}`;
  g.fillText(`複審結果・共 ${rows.length} 部作品・${S.final.ballots} 位評審`, 72, 252);
  const maxTotal = Math.max(1, S.final.ballots * rows.length);
  rows.forEach((r, i) => {
    const y = 330 + i * 96;
    const top = r.rank === 1;
    g.fillStyle = top ? 'rgba(230,184,76,.14)' : 'rgba(255,255,255,.04)';
    g.fillRect(56, y, W - 112, 80);
    g.fillStyle = top ? '#E6B84C' : '#FFFFFF'; g.font = `700 52px ${BC}`; g.textAlign = 'center';
    g.fillText(String(r.rank), 116, y + 58);
    g.textAlign = 'left'; g.font = `${top ? 900 : 700} 34px ${TC}`; g.fillStyle = '#FFFFFF';
    let name = `〈${r.title}〉`;
    while (g.measureText(name).width > 640 && name.length > 4) name = name.slice(0, -2) + '…〉';
    g.fillText(name, 172, y + 52);
    if (r.revived) {
      const nw = g.measureText(name).width;
      g.font = `700 20px ${TC}`;
      const tw = g.measureText('敗部復活').width + 16;
      g.fillStyle = 'rgba(230,184,76,.2)'; g.fillRect(172 + nw + 12, y + 24, tw, 32);
      g.fillStyle = '#E6B84C'; g.fillText('敗部復活', 172 + nw + 20, y + 47);
    }
    g.fillStyle = 'rgba(255,255,255,.12)'; g.fillRect(172, y + 66, 700, 6);
    g.fillStyle = top ? '#E6B84C' : '#3AA0FF'; g.fillRect(172, y + 66, 700 * (r.total / maxTotal), 6);
    g.textAlign = 'right'; g.fillStyle = '#FFFFFF'; g.font = `700 48px ${BC}`;
    g.fillText(String(r.total), W - 120, y + 56);
    g.font = `500 22px ${TC}`; g.fillStyle = '#9AA8C2'; g.fillText('分', W - 80, y + 56);
    g.textAlign = 'left';
  });
  g.fillStyle = '#9AA8C2'; g.font = `500 24px ${TC}`;
  g.fillText(`點數制：作品 N 部時最高 N 分、最低 1 分。${new Date().toLocaleDateString('zh-TW')}`, 72, H - 72);
  cv.toBlob((blob) => {
    if (!blob) return toast('產生圖片失敗', true);
    const url = URL.createObjectURL(blob);
    const a = Object.assign(document.createElement('a'), { href: url, download: `literary-award-result-${new Date().toISOString().slice(0, 10)}.png` });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    toast('已下載結果公告圖');
  }, 'image/png');
}

// 投票進行中：大螢幕列出誰已投、誰還沒投（主持人開啟「公開誰已投票」時）
function votingProgress() {
  const key = S.phase === 'revival' ? 'revivalVoted' : S.phase === 'final' ? 'finalVoted' : null;
  if (!key || !S.settings.showVoted || !S.voters.length) return '';
  const done = S.voters.filter((v) => v[key]).length;
  return `<section class="panel">
    <div class="panel-head"><h2 class="panel-title ${key === 'revivalVoted' ? 'gold' : ''}">投票進度</h2><span class="hint">已投 <b class="num" style="font-size:18px;color:var(--text)">${done}</b> / ${S.voters.length} 人</span></div>
    <div class="panel-body"><div class="voters">${S.voters.map((v) => `<span class="voter ${v[key] ? 'voted' : 'not-voted'}">${v[key] ? '✓ ' : ''}${esc(v.name)}</span>`).join('')}</div></div>
  </section>`;
}

// ---------- 驟死賽 ----------
function workTitle(id) { return S.final.works.find((w) => w.id === id)?.title ?? id; }
// ---------- 人氣遺珠獎 ----------
function popularBallot() {
  const p = S.popular;
  if (!p) return '';
  if (p.status === 'closed') return emptyBox('人氣遺珠獎已截止', '結果已經公布在大螢幕上。', '<a class="btn btn-gold" href="#/results">看結果</a>');
  const pick = draft.popular ?? p.mine;
  return `<section class="panel runoff">
    <div class="panel-head"><h2 class="panel-title gold">人氣遺珠獎</h2><span class="hint">前三名不列入，選一首你最喜歡的詩</span></div>
    <div class="panel-body">
      <div class="ro-pick" role="radiogroup" aria-label="人氣遺珠獎選票">${p.eligible.map((w) => {
        const own = p.own.includes(w.id);
        return `<button type="button" role="radio" data-pop="${w.id}" aria-checked="${pick === w.id}" ${own ? 'disabled title="不能投給自己的作品"' : ''}><span class="box" aria-hidden="true">${pick === w.id ? '✓' : ''}</span><span class="t">${q(w.title)}${own ? ' <span class="chip chip-dim">你的作品</span>' : ''}</span><a class="read-link" href="#/read/${encodeURIComponent(w.id)}">全文</a></button>`;
      }).join('')}</div>
      <div class="row" style="margin-top:16px;justify-content:space-between"><span class="muted small">${p.mine ? `你已投給 ${q(workTitle(p.mine))}，主持人截止前可以修改。` : '每人一票，請不要投給自己的作品。'}</span>
      <button class="btn btn-gold" id="submitPopular" ${pick && pick !== p.mine ? '' : 'disabled'}>${p.mine ? '修改選票' : '送出選票'}</button></div>
    </div>
  </section>`;
}
function bindPopular() {
  if (S.phase !== 'popular' || !S.popular) return;
  main.querySelectorAll('[data-pop]').forEach((b) => b.addEventListener('click', (e) => {
    if (e.target.closest('a') || b.disabled) return;
    draft.popular = b.dataset.pop; lastSig = ''; render(true);
  }));
  main.querySelector('#submitPopular')?.addEventListener('click', async (e) => {
    const pick = draft.popular;
    if (!pick) return;
    if (!(await confirmDialog({ title: '確認人氣遺珠獎選票', body: `你要投給 ${q(workTitle(pick))} 嗎？主持人截止前都可以修改。`, ok: '確認送出' }))) return;
    e.target.disabled = true;
    try {
      S = await api('/api/popular', { method: 'POST', body: { pick } });
      draft.popular = null; lastSig = ''; render(true); toast('已送出人氣遺珠獎選票');
    } catch (err) { toast(err.message, true); e.target.disabled = false; }
  });
}
function popularHtml() {
  const p = S.popular;
  if (!p) return '';
  if (p.status !== 'closed') {
    return `<section class="panel runoff"><div class="panel-head"><h2 class="panel-title gold">人氣遺珠獎</h2><span class="chip chip-red">投票中</span></div>
      <div class="panel-body ro-open">
        <p class="ro-kicker"><span class="dot pulse"></span>前三名以外的 ${p.eligible.length} 首詩，每位評審投一票</p>
        <p class="ro-vs" style="font-size:clamp(18px,3vw,26px)">${p.eligible.map((w) => q(w.title)).join('　')}</p>
        <p class="muted">已投 <b class="num" style="color:var(--text);font-size:20px">${p.ballots}</b> / ${p.eligibleVoters} 人</p>
        ${p.voted ? `<div class="voters" style="margin-top:8px">${S.voters.map((v) => `<span class="voter ${p.voted.includes(v.name) ? 'voted' : 'not-voted'}">${p.voted.includes(v.name) ? '✓ ' : ''}${esc(v.name)}</span>`).join('')}</div>` : ''}
      </div></section>`;
  }
  const rows = p.results ?? [];
  const max = Math.max(1, ...rows.map((r) => r.votes));
  const win = rows.filter((r) => r.winner);
  return `<section class="panel runoff"><div class="panel-head"><h2 class="panel-title gold">人氣遺珠獎</h2><span class="chip chip-ok">揭曉</span></div>
    <div class="panel-body ro-open">
      ${win.length ? `<p class="ro-kicker">🏆 人氣遺珠獎${win.length > 1 ? `（${win.length} 首並列）` : ''}・${win[0].votes} 票</p><p class="ro-vs">${win.map((w) => q(w.title)).join('、')}</p>` : '<p class="muted">沒有人投票。</p>'}
      <ul class="ro-bars">${rows.map((r) => `<li class="${r.winner ? 'win' : ''}"><span class="t">${q(r.title)}</span><span class="tr"><i style="width:${(r.votes / max) * 100}%"></i></span><b class="num">${r.votes}</b><span class="small muted">票</span></li>`).join('')}</ul>
    </div></section>`;
}

// ---------- 作者認領 ----------
const claimStageLabel = { guess: '指認中', shown: '指認結果', claim: '認領中', done: '作者揭曉' };
function candName(id) { return S.claim?.candidates.find((c) => c.id === id)?.name ?? '（已離開）'; }
function claimBallot() {
  const c = S.claim;
  const r = c?.current;
  if (!r) return emptyBox('作者認領', '等主持人選出下一部作品。', '<a class="btn btn-ghost" href="#/results">看大螢幕</a>');
  const me = S.me;
  let body;
  if (r.stage === 'guess') {
    const pick = draft.claim?.work === r.id ? draft.claim.target : r.mine?.guess;
    body = `<p class="muted">你覺得這首詩是誰寫的？作者本人也要指認一位別人，別露餡！主持人截止前都可以修改。</p>
      <div class="ro-pick" role="radiogroup" aria-label="指認作者" style="margin-top:12px">${c.candidates.filter((x) => x.id !== me.id).map((x) => `<button type="button" role="radio" data-cg="${x.id}" aria-checked="${pick === x.id}"><span class="box" aria-hidden="true">${pick === x.id ? '✓' : ''}</span><span class="t">${esc(x.name)}</span></button>`).join('')}</div>
      <div class="row" style="margin-top:16px;justify-content:space-between"><span class="muted small">${r.mine?.guess ? `你指認了 <b>${esc(candName(r.mine.guess))}</b>` : '還沒指認'}</span>
      <button class="btn btn-gold" id="submitGuess" ${pick && pick !== r.mine?.guess ? '' : 'disabled'}>${r.mine?.guess ? '修改指認' : '送出指認'}</button></div>`;
  } else if (r.stage === 'shown') {
    body = `<p>指認已截止，看大螢幕上的票數，大家可以開始辯論了！</p><p class="muted small" style="margin-top:6px">${r.mine?.guess ? `你指認了 <b>${esc(candName(r.mine.guess))}</b>。` : '你沒有指認。'}</p>`;
  } else if (r.stage === 'claim') {
    body = `<p>如果這首詩是你寫的，請按下面的按鈕認領。主持人確認後，大螢幕就會揭曉。</p>
      <p style="margin-top:14px"><button class="btn ${r.mine?.claimed ? 'btn-ghost' : 'btn-gold'} big" id="claimMine" style="width:100%;min-height:56px;font-size:18px">${r.mine?.claimed ? '取消認領' : '這是我的作品'}</button></p>
      ${r.mine?.claimed ? '<p class="small muted" style="margin-top:8px">已送出認領，等主持人確認。</p>' : ''}`;
  } else {
    const right = r.author && r.mine?.guess && candName(r.mine.guess) === r.author;
    body = r.absent ? '<p>這部作品的作者沒有到場。</p>' : `<p class="ro-vs">作者是 ${esc(r.author)}！</p><p class="muted">${r.mine?.guess ? (right ? '你猜對了 🎯' : `你猜的是 ${esc(candName(r.mine.guess))}，沒猜中。`) : ''}</p>`;
  }
  return `<section class="panel runoff">
    <div class="panel-head"><h2 class="panel-title gold">作者認領</h2><span class="hint">${claimStageLabel[r.stage]}・已揭曉 ${c.done} / ${c.total} 部</span></div>
    <div class="panel-body"><p class="ro-vs">${q(r.title)} <a class="read-link" href="#/read/${encodeURIComponent(r.id)}">全文</a></p>${body}</div>
  </section>`;
}
function bindClaim() {
  const r = S.claim?.current;
  if (S.phase !== 'claim' || !r) return;
  main.querySelectorAll('[data-cg]').forEach((b) => b.addEventListener('click', () => {
    draft.claim = { work: r.id, target: b.dataset.cg }; lastSig = ''; render(true);
  }));
  main.querySelector('#submitGuess')?.addEventListener('click', async (e) => {
    const target = draft.claim?.work === r.id ? draft.claim.target : null;
    if (!target) return;
    e.target.disabled = true;
    try {
      S = await api('/api/claim/guess', { method: 'POST', body: { work: r.id, target } });
      draft.claim = null; lastSig = ''; render(true); toast('已送出指認');
    } catch (err) { toast(err.message, true); e.target.disabled = false; }
  });
  main.querySelector('#claimMine')?.addEventListener('click', async (e) => {
    const cancel = Boolean(r.mine?.claimed);
    if (!cancel && !(await confirmDialog({ title: '認領作品', body: `確定 ${q(r.title)} 是你寫的嗎？主持人確認後會在大螢幕揭曉。`, ok: '是我寫的' }))) return;
    e.target.disabled = true;
    try {
      S = await api('/api/claim/mine', { method: 'POST', body: { work: r.id, cancel } });
      lastSig = ''; render(true); toast(cancel ? '已取消認領' : '已送出認領，等主持人確認');
    } catch (err) { toast(err.message, true); e.target.disabled = false; }
  });
}
let claimSeen = '';
function claimHtml() {
  const c = S.claim;
  if (!c) return '';
  const r = c.current;
  let cur;
  if (!r) cur = '<div class="panel-body"><p class="muted">主持人正在準備下一部作品…</p></div>';
  else {
    const max = Math.max(1, ...(r.tally ?? []).map((x) => x.count));
    const bars = r.tally ? `<ul class="ro-bars">${r.tally.map((x) => `<li class="${r.stage === 'done' && x.name === r.author ? 'win' : ''}"><span class="t">${esc(x.name)}</span><span class="tr"><i style="width:${(x.count / max) * 100}%"></i></span><b class="num">${x.count}</b><span class="small muted">票</span></li>`).join('')}</ul>` : '';
    let main2 = '';
    if (r.stage === 'guess') {
      main2 = `<p class="muted">請評審在手機上指認：這首詩是誰寫的？已指認 <b class="num" style="color:var(--text);font-size:20px">${r.guessed}</b> / ${r.eligible} 人</p>
        ${r.guessedNames ? `<div class="voters" style="margin-top:8px">${S.voters.map((v) => `<span class="voter ${r.guessedNames.includes(v.name) ? 'voted' : 'not-voted'}">${r.guessedNames.includes(v.name) ? '✓ ' : ''}${esc(v.name)}</span>`).join('')}</div>` : ''}`;
    } else if (r.stage === 'shown') {
      main2 = `<p class="muted">${r.guessed} 人指認</p>${bars}<p class="muted" style="margin-top:12px">被指認的人，有什麼話要說嗎？</p>`;
    } else if (r.stage === 'claim') {
      main2 = `<p class="ro-kicker"><span class="dot pulse"></span>請作者在手機上按「這是我的作品」</p>${bars}${r.claims ? '<p class="muted" style="margin-top:10px">已經有人認領了，等主持人確認…</p>' : ''}`;
    } else {
      main2 = r.absent ? `<p class="cl-reveal">作者未到場</p>${bars}`
        : `<p class="cl-reveal">${esc(r.author)}</p>
          <p class="muted">${r.correct?.length ? `🎯 猜中的人（${r.correct.length}）：${r.correct.map(esc).join('、')}` : '沒有人猜中！完美偽裝 🎭'}</p>${bars}`;
    }
    cur = `<div class="panel-body ro-open"><p class="ro-kicker"><span class="dot pulse"></span>${claimStageLabel[r.stage]}</p><p class="ro-vs">${q(r.title)}</p>${main2}</div>`;
    const key = `${r.id}:${r.stage}`;
    if (r.stage === 'done' && claimSeen && claimSeen !== key && !r.absent) { sfx.play('fanfare'); setTimeout(() => confetti(), 300); }
    claimSeen = key;
  }
  const a = c.awards;
  const awards = c.finished && a ? `<div class="panel-body ro-done"><div class="grid g-2">
      <div><p class="ro-kicker">🔍 慧眼獎・猜中最多</p>${a.detective.length ? `<p class="ro-vs">${a.detective.filter((x) => x.hits === a.detective[0].hits).map((x) => esc(x.name)).join('、')}</p><p class="muted">猜中 ${a.detective[0].hits} / ${a.rounds} 部</p>` : '<p class="muted">沒有人猜中任何一部。</p>'}</div>
      <div><p class="ro-kicker">🎭 偽裝獎・最少人猜中的作者</p>${a.disguise.length ? (() => { const best = a.disguise[0].right / a.disguise[0].total; const w = a.disguise.filter((x) => x.right / x.total === best); return `<p class="ro-vs">${w.map((x) => esc(x.name)).join('、')}</p><p class="muted">只有 ${w[0].right} / ${w[0].total} 人猜中</p>`; })() : '<p class="muted">—</p>'}</div>
    </div></div>` : '';
  return `<section class="panel runoff">
    <div class="panel-head"><h2 class="panel-title gold">作者認領</h2><span class="hint">已揭曉 ${c.done} / ${c.total} 部</span></div>
    ${cur}
    ${awards}
    <div class="panel-body ro-done"><ul class="cl-list">${c.list.map((w) => `<li class="${w.id === c.cur ? 'now' : ''}"><span class="t">${q(w.title)}</span><span>${w.stage === 'done' ? (w.absent ? '<span class="chip chip-dim">未到場</span>' : `<b>${esc(w.author)}</b>`) : w.stage ? `<span class="chip chip-red">${claimStageLabel[w.stage]}</span>` : '<span class="muted">？</span>'}</span></li>`).join('')}</ul></div>
  </section>`;
}


function runoffHtml() {
  const f = S.final;
  if (S.phase !== 'final_result' || f.revealed < f.total || fx.cur) return '';
  const open = f.runoff;
  const done = f.runoffs ?? [];
  const waiting = open ? [] : (f.tally?.ties ?? []);
  if (!open && !done.length && !waiting.length) return '';
  const names = (ids) => ids.map((id) => q(workTitle(id))).join(' vs ');
  return `<section class="panel runoff">
    <div class="panel-head"><h2 class="panel-title gold">驟死賽</h2><span class="hint">總分相同的作品，由評審再選一次決定名次</span></div>
    ${open ? `<div class="panel-body ro-open">
      <p class="ro-kicker"><span class="dot pulse"></span>第 ${open.round} 輪進行中・第 ${open.rank} 名同分 ${open.total} 分</p>
      <p class="ro-vs">${names(open.ids)}</p>
      <p class="muted">請評審在手機的「我要投票」選出一部。已投 <b class="num" style="color:var(--text);font-size:20px">${open.ballots}</b> / ${S.voters.length} 人</p>
      ${open.voted ? `<div class="voters" style="margin-top:8px">${S.voters.map((v) => `<span class="voter ${open.voted.includes(v.name) ? 'voted' : 'not-voted'}">${open.voted.includes(v.name) ? '✓ ' : ''}${esc(v.name)}</span>`).join('')}</div>` : ''}
    </div>` : ''}
    ${waiting.map((t) => `<div class="panel-body ro-wait"><span class="chip chip-red">第 ${t.rank} 名同分</span> ${names(t.ids)}　<span class="muted">${t.total} 分・等待主持人開始驟死賽</span></div>`).join('')}
    ${[...done].reverse().map((r) => {
      const max = Math.max(1, ...Object.values(r.votes));
      const top = Math.max(...Object.values(r.votes));
      const winners = r.ids.filter((id) => r.votes[id] === top);
      return `<div class="panel-body ro-done">
        <p class="ro-kicker">第 ${r.round} 輪結果・第 ${r.rank} 名同分 ${r.total} 分・${r.ballots} 人投票</p>
        <ul class="ro-bars">${[...r.ids].sort((a, b) => r.votes[b] - r.votes[a]).map((id) => `<li class="${winners.length === 1 && id === winners[0] ? 'win' : ''}"><span class="t">${q(workTitle(id))}</span><span class="tr"><i style="width:${(r.votes[id] / max) * 100}%"></i></span><b class="num">${r.votes[id]}</b><small>票</small></li>`).join('')}</ul>
        <p class="small" style="margin-top:6px">${winners.length === 1 ? `${q(workTitle(winners[0]))} 勝出` : '仍然同票，需要再比一輪'}</p>
      </div>`;
    }).join('')}
  </section>`;
}

function runoffBallot() {
  const r = S.final.runoff;
  const pick = draft.runoff?.round === r.round ? draft.runoff.pick : r.mine;
  return `<section class="panel runoff">
    <div class="panel-head"><h2 class="panel-title gold">驟死賽 第 ${r.round} 輪</h2><span class="hint">第 ${r.rank} 名同分 ${r.total} 分，請選出你認為應該勝出的一部</span></div>
    <div class="panel-body">
      <div class="ro-pick" role="radiogroup" aria-label="驟死賽選票">${r.ids.map((id) => `<button type="button" role="radio" data-ro="${id}" aria-checked="${pick === id}"><span class="box" aria-hidden="true">${pick === id ? '✓' : ''}</span><span class="t">${q(workTitle(id))}</span><a class="read-link" href="#/read/${encodeURIComponent(id)}">全文</a></button>`).join('')}</div>
      <div class="row" style="margin-top:16px;justify-content:space-between"><span class="muted small">${r.mine ? `你已投給 ${q(workTitle(r.mine))}，主持人截止前可以修改。` : '還沒投票'}</span>
      <button class="btn btn-gold" id="submitRunoff" ${pick && pick !== r.mine ? '' : 'disabled'}>${r.mine ? '修改選票' : '送出選票'}</button></div>
    </div>
  </section>`;
}

function bindRunoff() {
  const r = S.final.runoff;
  if (!r) return;
  main.querySelectorAll('[data-ro]').forEach((b) => b.addEventListener('click', (e) => {
    if (e.target.closest('a')) return;
    draft.runoff = { round: r.round, pick: b.dataset.ro };
    lastSig = ''; render(true);
  }));
  main.querySelector('#submitRunoff')?.addEventListener('click', async (e) => {
    const pick = draft.runoff?.round === r.round ? draft.runoff.pick : null;
    if (!pick) return;
    if (!(await confirmDialog({ title: '確認驟死賽選票', body: `你要投給 ${q(workTitle(pick))} 嗎？主持人截止前都可以修改。`, ok: '確認送出' }))) return;
    e.target.disabled = true;
    try {
      S = await api('/api/runoff', { method: 'POST', body: { pick } });
      draft.runoff = null;
      lastSig = ''; render(true);
      toast('已送出驟死賽選票');
    } catch (err) { toast(err.message, true); e.target.disabled = false; }
  });
}

// ---------- 複審逐部開票動畫 ----------
// 主持人每開一部作品，大家的畫面會每 1.5 秒加上一位評審的分數，排名跟著即時換位。
// 動畫狀態放在頁面之外，畫面重畫時能接著播。
const SCORE_GAP = 1500;
const fx = { key: '', shown: 0, cur: null, step: 0, timer: 0 };

function fxStop() { clearTimeout(fx.timer); fx.timer = 0; fx.cur = null; fx.step = 0; }
function fxSync() {
  const f = S.final;
  const key = JSON.stringify([S.phase, f.works.map((w) => w.id), f.ballots]);
  const k = S.phase === 'final_result' ? f.revealed : f.total;
  if (fx.key !== key) { fxStop(); fx.key = key; fx.shown = k; return; }  // 剛打開頁面：直接顯示目前結果
  if (k < fx.shown + (fx.cur ? 1 : 0)) { fxStop(); fx.shown = k; return; }  // 主持人收回或重來
  if (k === fx.shown + (fx.cur ? 1 : 0)) return;
  if (fx.cur) { fxStop(); fx.shown += 1; }
  if (k - fx.shown === 1 && f.ballots > 0) {
    fx.cur = f.order[fx.shown]; fx.step = 0;
    sfx.play('ping');
    fx.timer = setTimeout(fxTick, 1200);
  } else fx.shown = k;  // 「全部揭曉」：一次顯示
}
function fxTick() {
  if (!fx.cur) return;
  if (fx.step < S.final.ballots) {
    fx.step += 1;
    sfx.play('tick');
    drawBoard();
    fx.timer = setTimeout(fxTick, fx.step < S.final.ballots ? SCORE_GAP : 1800);
    return;
  }
  // 這部作品加總完畢
  fx.cur = null; fx.step = 0; fx.shown += 1;
  const finished = fx.shown >= S.final.total;
  if (finished) { sfx.play('fanfare'); setTimeout(() => confetti(), 400); }
  if (route() === '/results') { lastSig = ''; render(true); }
}

function finalView() {
  const f = S.final;
  if (S.phase !== 'final_result') return { done: new Set(f.works.map((w) => w.id)), cur: null, step: 0 };
  fxSync();
  return { done: new Set(f.order.slice(0, fx.shown)), cur: fx.cur, step: fx.step };
}

function drawBoard(instant = false) {
  const board = document.getElementById('board');
  if (!board) return;
  const f = S.final;
  const st = finalView();
  const n = f.works.length;
  const counts = (w, ballots) => {
    const c = Array(n + 1).fill(0); let total = 0;
    for (const b of ballots) { const sc = b.scores[w.id]; if (sc) { total += sc; c[sc] += 1; } }
    return { total, c };
  };
  const shownWorks = f.works.filter((w) => st.done.has(w.id) || w.id === st.cur);
  const rows = shownWorks.map((w) => {
    const r = counts(w, w.id === st.cur ? f.detail.slice(0, st.step) : f.detail);
    return { id: w.id, title: w.title, total: r.total, counts: r.c };
  });
  const cmp = (a, b) => b.total - a.total;
  const allDone = st.done.size === f.total && !st.cur;
  // 全部開完後採用伺服器的名次（含驟死賽結果）；開票中只依總分，同分暫列同名次
  const srv = allDone && f.tally ? new Map(f.tally.rows.map((r, i) => [r.id, { ...r, i }])) : null;
  if (srv) {
    rows.forEach((r) => { const x = srv.get(r.id); r.rank = x?.rank ?? 0; r.tied = Boolean(x?.tied); r.byRunoff = Boolean(x?.byRunoff); r.i = x?.i ?? 0; });
    rows.sort((a, b) => a.i - b.i);
  } else {
    rows.sort((a, b) => cmp(a, b) || a.title.localeCompare(b.title, 'zh-Hant'));
    let rank = 0;
    rows.forEach((r, i) => { if (i === 0 || cmp(rows[i - 1], r) !== 0) rank = i + 1; r.rank = rank; r.tied = rows.filter((x) => cmp(x, r) === 0).length > 1; });
  }
  const hidden = f.works.filter((w) => !rows.some((r) => r.id === w.id)).map((w) => ({ id: w.id, hidden: true }));
  const maxTotal = Math.max(1, f.ballots * n);
  [...rows, ...hidden].forEach((r, i) => {
    const li = board.querySelector(`li[data-id="${r.id}"]`);
    if (!li) return;
    li.style.transition = instant ? 'none' : '';
    li.style.transform = `translateY(${i * 64}px)`;
    li.className = [r.hidden ? 'pend' : '', r.id === st.cur ? 'counting' : '', !r.hidden && r.rank === 1 && (allDone || rows.length > 1) ? 'p1' : ''].filter(Boolean).join(' ');
    li.querySelector('.rk').textContent = r.hidden ? '–' : r.rank;
    li.querySelector('.tv').textContent = r.hidden ? '?' : r.total;
    const bar = li.querySelector('.track i');
    bar.style.transition = instant ? 'none' : '';
    bar.style.width = `${r.hidden ? 0 : (r.total / maxTotal) * 100}%`;
    li.querySelector('.tiechip').innerHTML = allDone && r.tied ? ' <span class="chip chip-red">同分・待驟死賽</span>' : allDone && r.byRunoff ? ' <span class="chip chip-gold">驟死賽</span>' : '';
  });
  if (!instant) {
    const cur = board.querySelector('li.counting .tv');
    if (cur) { cur.classList.remove('bump'); void cur.offsetWidth; cur.classList.add('bump'); }
  }
  const opened = st.done.size + (st.cur ? 1 : 0);
  document.getElementById('pc').textContent = S.phase === 'final_result' ? opened : f.total;
  document.getElementById('pbar').style.width = `${f.total ? ((S.phase === 'final_result' ? opened : f.total) / f.total) * 100 : 0}%`;
  const flash = document.getElementById('flash');
  const msg = document.getElementById('flashMsg');
  const strip = document.getElementById('strip');
  flash.style.visibility = 'visible';
  const curWork = st.cur && f.works.find((w) => w.id === st.cur);
  if (strip) {
    strip.innerHTML = curWork ? f.detail.map((b, i) => `<span class="cs ${i < st.step ? 'in' : ''} ${i === st.step - 1 && !instant ? 'new' : ''}"><span class="cs-n">${esc(b.label)}</span><b class="num">${i < st.step ? `+${b.scores[st.cur]}` : '·'}</b></span>`).join('') : '';
    strip.hidden = !curWork;
  }
  if (S.phase === 'final') msg.textContent = `目前已收到 ${f.ballots} 張選票（投票中，結果可能變動）`;
  else if (curWork) {
    const me = rows.find((r) => r.id === st.cur);
    msg.innerHTML = `開票中：${q(curWork.title)}　${st.step ? `已加 ${st.step} / ${f.ballots} 位評審，目前 <b class="num">${me.total}</b> 分，暫居第 ${me.rank} 名` : '準備加上每位評審的分數…'}`;
  } else if (!opened) msg.textContent = '等待主持人開出第一部作品…';
  else if (!allDone) {
    const last = rows.find((r) => r.id === f.order[st.done.size - 1]);
    msg.innerHTML = last ? `${q(last.title)} 總分 <b class="num">${last.total}</b> 分，目前第 ${last.rank} 名　<span class="left">還剩 <b class="num">${f.total - opened}</b> 部</span>` : '';
  } else {
    const champ = rows.filter((r) => r.rank === 1);
    const ties = f.tally?.ties ?? [];
    msg.innerHTML = champ.length > 1
      ? `全部 ${f.total} 部作品開票完畢！第一名同分：${champ.map((r) => q(r.title)).join('、')}，進行驟死賽`
      : `全部 ${f.total} 部作品開票完畢！第一名：${champ.map((r) => q(r.title)).join('、')}${ties.length ? `　<span class="left">還有 ${ties.length} 組同分待驟死賽</span>` : ''}`;
  }
}

// ---------- 開票音效與特效（WebAudio 即時合成，不需要音檔） ----------
const sfx = {
  on: store.get('wen.sfx') === '1',
  ctx: null,
  toggle() { this.on = !this.on; store.set('wen.sfx', this.on ? '1' : null); if (this.on) this.audio(); },
  audio() {
    try { if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)(); if (this.ctx.state === 'suspended') this.ctx.resume(); } catch { this.ctx = null; }
    return this.ctx;
  },
  tone(freq, start, dur, type = 'sine', vol = 0.18) {
    const c = this.ctx; const t = c.currentTime + start;
    const o = c.createOscillator(); const g = c.createGain();
    o.type = type; o.frequency.setValueAtTime(freq, t);
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(c.destination); o.start(t); o.stop(t + dur + 0.05);
  },
  play(kind) {
    if (!this.on || !this.audio()) return;
    const T = (...a) => this.tone(...a);
    if (kind === 'tick') { T(880, 0, 0.12, 'triangle', 0.15); T(1320, 0.06, 0.12, 'triangle', 0.1); }
    else if (kind === 'ping') { T(1046, 0, 0.18, 'sine', 0.12); T(1568, 0.1, 0.25, 'sine', 0.1); }
    else if (kind === 'yes') { [523, 659, 784].forEach((f, i) => T(f, i * 0.09, 0.5, 'triangle', 0.16)); T(1046, 0.3, 0.7, 'sine', 0.12); }
    else if (kind === 'no') { T(196, 0, 0.45, 'sawtooth', 0.08); T(147, 0.12, 0.55, 'sine', 0.15); }
    else if (kind === 'fanfare') {
      [[523, 0], [659, 0.12], [784, 0.24], [1046, 0.36]].forEach(([f, t]) => T(f, t, 0.3, 'square', 0.07));
      [523, 659, 784, 1046].forEach((f) => T(f, 0.55, 1.4, 'triangle', 0.1));
    }
  },
};

function confetti() {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const cv = document.createElement('canvas');
  cv.className = 'confetti'; cv.setAttribute('aria-hidden', 'true');
  const W = cv.width = innerWidth; const H = cv.height = innerHeight;
  document.body.append(cv);
  const g = cv.getContext('2d');
  const colors = ['#E6B84C', '#FF3B4E', '#3AA0FF', '#FFFFFF', '#2BD47D'];
  const ps = Array.from({ length: 180 }, () => ({
    x: W / 2 + (Math.random() - 0.5) * W * 0.3, y: H * 0.35, vx: (Math.random() - 0.5) * 16, vy: -Math.random() * 16 - 4,
    s: 6 + Math.random() * 6, r: Math.random() * 6, vr: (Math.random() - 0.5) * 0.3, c: colors[Math.floor(Math.random() * colors.length)],
  }));
  const t0 = performance.now();
  const step = (t) => {
    g.clearRect(0, 0, W, H);
    for (const p of ps) {
      p.vy += 0.35; p.vx *= 0.99; p.x += p.vx; p.y += p.vy; p.r += p.vr;
      g.save(); g.translate(p.x, p.y); g.rotate(p.r); g.fillStyle = p.c; g.fillRect(-p.s / 2, -p.s / 4, p.s, p.s / 2); g.restore();
    }
    if (t - t0 < 4000) requestAnimationFrame(step); else cv.remove();
  };
  requestAnimationFrame(step);
}

// ---------- 主持人後台 ----------
function pageAdmin() {
  if (!adminKey || !A) return adminLogin();
  const a = A;
  const rv = a.revival;
  const finalLocked = a.final.ballots > 0;
  main.innerHTML = `<div class="stack">
    <section class="hero" style="grid-template-columns:1fr auto">
      <div><p class="eyebrow"><span class="dot pulse"></span>主持人後台</p><h1 style="font-size:clamp(28px,5vw,40px)">${esc(a.title)}</h1></div>
      <div><button class="btn btn-ghost btn-sm" id="logout">登出後台</button></div>
    </section>

    ${approvalPanel(a)}
    ${revealPanel(a)}
    ${runoffAdminPanel(a)}
    ${popularAdminPanel(a)}
    ${claimAdminPanel(a)}

    <section class="panel">
      <div class="panel-head"><h2 class="panel-title red">階段控制</h2><span class="hint">切換後所有人的畫面會即時更新</span></div>
      <div class="panel-body"><div class="phase-btns">${a.phases.map((p, i) => `<button data-phase="${p.id}" ${a.phase === p.id ? 'aria-current="step"' : ''}><span class="n">0${i + 1}</span>${esc(p.label)}</button>`).join('')}</div>
      <p class="hint" style="margin-top:12px">流程：準備中 → 開放敗部復活投票 → 公布復活結果（復活作品自動加入複審）→ 閱讀作品 → 開放複審投票 → 截止並逐部開票。往回切到敗部復活階段時，若復活名單改變，複審選票會被清除。</p></div>
    </section>

    ${hostExtrasPanel(a)}
    ${screenPanel(a)}

    <section class="grid g-2">
      <div class="panel">
        <div class="panel-head"><h2 class="panel-title gold">敗部復活</h2><span class="hint">已投 ${rv.ballots} 人</span></div>
        <div class="panel-body">
          <label class="label" for="att">與會人數</label>
          <div class="row"><input class="field" id="att" type="number" min="1" inputmode="numeric" style="max-width:140px" value="${a.settings.attendees ?? ''}" placeholder="${rv.ballots}" ${a.revivalLocked ? 'disabled' : ''} />
          <button class="btn btn-ghost btn-sm" id="saveAtt" ${a.revivalLocked ? 'disabled' : ''}>儲存</button><button class="btn btn-ghost btn-sm" id="autoAtt" ${a.revivalLocked ? 'disabled' : ''}>改回依投票人數</button></div>
          ${a.revivalLocked ? '<p class="small" style="margin-top:6px"><span class="chip chip-gold">結果已鎖定</span> 敗部復活結果已經公布，門檻、與會人數與票數都不會再變動；之後有評審離開或被移除，他的復活票仍然算數。</p>' : ''}
          <p class="hint" style="margin-top:4px">留空＝以實際投票人數（${rv.ballots}）當作與會人數。目前以 ${rv.attendees} 人計算。</p>
          <p class="label" style="margin-top:16px">復活門檻</p>
          <div class="seg" role="group" aria-label="復活門檻"><button data-th="gte" aria-pressed="${a.settings.threshold === 'gte'}" ${a.revivalLocked ? 'disabled' : ''}>達二分之一（≥）</button><button data-th="gt" aria-pressed="${a.settings.threshold === 'gt'}" ${a.revivalLocked ? 'disabled' : ''}>超過二分之一（&gt;）</button></div>
          <p class="hint" style="margin-top:4px">「以上」依法規慣例含本數，預設為「達二分之一」。目前需 <b>${rv.need}</b> 票。</p>
          <ul class="rv" style="margin:12px -16px -16px;border-top:1px solid var(--rule)">${(rv.rows ?? []).map((r) => `<li class="${r.revived ? 'yes' : ''}"><span>${q(r.title)} ${r.revived ? '<span class="chip chip-gold">將復活</span>' : ''}</span><span class="v">${r.votes}</span></li>`).join('')}</ul>
        </div>
      </div>
      <div class="panel">
        <div class="panel-head"><h2 class="panel-title">複審</h2><span class="hint">已投 ${a.final.ballots} / ${a.voters.length}・作品 ${a.final.works.length} 部</span></div>
        <div class="panel-body stack" style="--gap:16px">
          <label class="toggle"><input type="checkbox" id="liveFinal" ${a.settings.liveFinal ? 'checked' : ''}><span class="sw"></span><span><b>投票中即時顯示總分</b><br><span class="hint">關閉時，要等「截止並開票」才會公布分數（建議關閉）。</span></span></label>
          <label class="toggle"><input type="checkbox" id="publicNames" ${a.settings.publicNames ? 'checked' : ''}><span class="sw"></span><span><b>開票明細顯示評審名字</b><br><span class="hint">關閉時以「評審 A、B、C」匿名顯示。</span></span></label>
          <label class="toggle"><input type="checkbox" id="showVoted" ${a.settings.showVoted ? 'checked' : ''}><span class="sw"></span><span><b>公開誰已投票</b><br><span class="hint">開啟時，總覽、開票頁與最新動態會顯示每位評審是否已投票；關閉時只有主持人看得到。</span></span></label>
          ${a.final.tally ? `<div><p class="label">目前排名（只有主持人看得到）</p><ol style="margin:0;padding-left:20px;font-size:14px">${a.final.tally.rows.map((r) => `<li>${q(r.title)}：<b>${r.total}</b> 分</li>`).join('')}</ol></div>` : ''}
        </div>
      </div>
    </section>

    <section class="grid g-2">
      <div class="panel">
        <div class="panel-head"><h2 class="panel-title">評審名單</h2><span class="hint">${a.voters.length} 人</span></div>
        <div class="panel-body" style="padding-bottom:0"><label class="toggle"><input type="checkbox" id="requireApproval" ${a.settings.requireApproval ? 'checked' : ''}><span class="sw"></span><span><b>加入評審需主持人核准（防刷票）</b><br><span class="hint">關閉時任何人輸入名字就能投票。換裝置一律需要核准。</span></span></label></div>
        ${pendingVoters(a)}
        <ul class="works">${a.voters.map((v) => `<li><span class="t">${esc(v.name)}</span><span class="chip ${v.revivalVoted ? 'chip-gold' : 'chip-dim'}">復活${v.revivalVoted ? '✓' : '–'}</span><span class="chip ${v.finalVoted ? 'chip-blue' : 'chip-dim'}">複審${v.finalVoted ? '✓' : '–'}</span><button class="btn btn-ghost btn-sm" data-del="${v.id}" data-name="${esc(v.name)}">移除</button></li>`).join('') || '<li class="hint">尚無評審</li>'}</ul>
      </div>
      <div class="panel">
        <div class="panel-head"><h2 class="panel-title">作品名單</h2><span class="hint">一行一部作品</span></div>
        <div class="panel-body">
          <div class="grid g-2" style="gap:12px">
            <div><label class="label" for="wf">進入複審</label><textarea class="field" id="wf">${esc(a.works.finalist.map((w) => w.title).join('\n'))}</textarea></div>
            <div><label class="label" for="wr">敗部復活</label><textarea class="field" id="wr">${esc(a.works.revival.map((w) => w.title).join('\n'))}</textarea></div>
          </div>
          <label class="label" for="ttl" style="margin-top:12px">網站標題</label>
          <input class="field" id="ttl" value="${esc(a.title)}" maxlength="80" />
          <div class="row" style="margin-top:12px"><button class="btn btn-primary" id="saveWorks">儲存名單與標題</button><span class="hint">已有選票時不能改作品名單。</span></div>
        </div>
      </div>
    </section>

    <section class="grid g-2">
      <div class="panel">
        <div class="panel-head"><h2 class="panel-title red">資料</h2></div>
        <div class="panel-body row">
          <button class="btn btn-ghost" id="exportCsv">匯出 CSV</button>
          <button class="btn btn-ghost" data-reset="final" ${finalLocked ? '' : 'disabled'}>清除複審選票</button>
          <button class="btn btn-ghost" data-reset="revival">清除所有選票</button>
          <button class="btn btn-danger" data-reset="all">全部重設</button>
        </div>
        <div class="panel-head" style="border-top:1px solid var(--rule)"><h2 class="panel-title">自動備份</h2><span class="hint">換階段、清除資料前自動備份，保留最近 30 份</span></div>
        <ul class="works backups">${(a.backups ?? []).map((b) => `<li><span class="idx">${b.id}</span><span class="t"><b>${esc(b.label)}</b><br><span class="hint">${new Date(b.at).toLocaleString('zh-TW', { hour12: false })}</span></span><button class="btn btn-ghost btn-sm" data-restore="${b.id}" data-label="${esc(b.label)}">還原</button></li>`).join('') || '<li class="hint">還沒有備份</li>'}</ul>
        <div class="panel-body"><button class="btn btn-ghost btn-sm" id="backupNow">立即備份</button></div>
      </div>
      <div class="panel">
        <div class="panel-head"><h2 class="panel-title">操作紀錄</h2></div>
        <div class="panel-body"><ul class="feed">${a.log.map((l) => `<li><time>${hhmm(l.at)}</time><span>${esc(l.message)}</span></li>`).join('') || '<li>尚無紀錄</li>'}</ul></div>
      </div>
    </section>
  </div>`;
  bindAdmin();
}

// 人氣遺珠獎控制
function popularAdminPanel(a) {
  const p = a.popular;
  if (a.phase !== 'popular' || !p) return '';
  const open = p.status === 'open';
  const votedSet = new Set(p.voted ?? []);
  const left = a.voters.filter((v) => !votedSet.has(v.name));
  const rows = p.results ?? [];
  const max = Math.max(1, ...rows.map((r) => r.votes));
  return `<section class="panel" style="border-color:rgba(230,184,76,.6)">
    <div class="panel-head"><h2 class="panel-title gold">人氣遺珠獎</h2><span class="hint">前三名以外的作品，每位評審投一票給最喜歡的詩作</span></div>
    <div class="panel-body">
      <p>${open ? '<span class="chip chip-blue">投票中</span>' : '<span class="chip chip-gold">已公布</span>'}　已投 <b class="num" style="font-size:20px">${p.ballots}</b> / ${p.eligibleVoters} 人${open ? (left.length ? `　<span class="small" style="color:#FF8A96">還沒投：${left.map((v) => esc(v.name)).join('、')}</span>` : '　<span class="chip chip-ok">全員已投</span>') : ''}</p>
      <p class="hint" style="margin-top:6px">可投 ${p.eligible.length} 部（前三名不列入）。${open ? '下面的即時票數只有你看得到，截止後才會公開。' : '結果已經公開在所有人的畫面上。'}這時還不知道作者是誰，請提醒大家不要投自己的作品。</p>
      ${rows.length ? `<ul class="ro-bars" style="margin-top:12px">${rows.map((r) => `<li class="${!open && r.winner ? 'win' : ''}"><span class="t">${q(r.title)}</span><span class="tr"><i style="width:${(r.votes / max) * 100}%"></i></span><b class="num">${r.votes}</b><span class="small muted">票</span></li>`).join('')}</ul>` : ''}
      <div class="row" style="margin-top:12px">${open
        ? '<button class="btn btn-danger" data-pop-act="close">截止並公布</button>'
        : '<button class="btn btn-ghost btn-sm" data-pop-act="reopen">重新開放投票</button>'}</div>
    </div>
  </section>`;
}

// 作者認領控制：逐部「指認 → 公布指認 → 認領 → 揭曉」
function claimAdminPanel(a) {
  const c = a.claim;
  if (a.phase !== 'claim' || !c) return '';
  const r = c.current;
  const stageChip = (s) => ({ guess: '<span class="chip chip-blue">指認中</span>', shown: '<span class="chip chip-gold">已公布指認</span>', claim: '<span class="chip chip-red">認領中</span>', done: '<span class="chip chip-ok">已揭曉</span>' }[s] ?? '<span class="chip chip-dim">未開始</span>');
  const busy = r && r.stage !== 'done';
  const pick = `<div class="scr-pick" role="group" aria-label="選擇要認領的作品">${c.list.map((w, i) => `<button data-cl-open="${w.id}" aria-pressed="${c.cur === w.id}"><span class="small muted">${c.list.length - i}.</span> ${q(w.title)} ${w.stage === 'done' ? `<span class="chip chip-ok">${w.absent ? '未到場' : esc(w.author)}</span>` : w.stage ? '<span class="chip chip-blue">進行中</span>' : ''}</button>`).join('')}</div>`;
  let body = '';
  if (r) {
    const max = Math.max(1, ...(r.tally ?? []).map((x) => x.count));
    const bars = r.tally?.length ? `<ul class="ro-bars" style="margin-top:10px">${r.tally.map((x) => `<li class="${r.stage === 'done' && x.name === r.author ? 'win' : ''}"><span class="t">${esc(x.name)}</span><span class="tr"><i style="width:${(x.count / max) * 100}%"></i></span><b class="num">${x.count}</b><span class="small muted">票</span></li>`).join('')}</ul>` : '<p class="hint" style="margin-top:8px">還沒有人指認。</p>';
    const guessedSet = new Set(r.guessedNames ?? []);
    const left = a.voters.filter((v) => !guessedSet.has(v.name));
    let ctl = '';
    if (r.stage === 'guess') {
      ctl = `<p style="margin-top:6px">已指認 <b class="num" style="font-size:20px">${r.guessed}</b> / ${r.eligible} 人${left.length ? `　<span class="small" style="color:#FF8A96">還沒指認：${left.map((v) => esc(v.name)).join('、')}</span>` : '　<span class="chip chip-ok">全員已指認</span>'}</p>
        <p class="hint" style="margin-top:6px">下面的票數只有你看得到，截止後才會公開到大螢幕。作者本人也要指認別人（不能指自己），才不會露餡。</p>
        ${bars}
        <div class="row" style="margin-top:12px"><button class="btn btn-danger" data-cl-act="close_guess">截止指認並公布</button></div>`;
    } else if (r.stage === 'shown') {
      ctl = `${bars}<p class="hint" style="margin-top:8px">大家看完指認結果後，請作者準備出來認領。</p>
        <div class="row" style="margin-top:12px"><button class="btn btn-ghost btn-sm" data-cl-act="undo">收回，繼續指認</button><button class="btn btn-gold" data-cl-act="open_claim">開放作者認領</button></div>`;
    } else if (r.stage === 'claim') {
      const claimed = new Set(r.claims.map((x) => x.id));
      ctl = `<p style="margin-top:6px">按了「這是我的作品」：${r.claims.length ? r.claims.map((x) => `<b>${esc(x.name)}</b>`).join('、') : '<span class="muted">還沒有人</span>'}</p>
        <p class="hint" style="margin-top:6px">確認作者本人後按下面的名字揭曉。作者沒用手機按也沒關係，可以從選單直接選。</p>
        <div class="row" style="margin-top:12px">${r.claims.map((x) => `<button class="btn btn-gold" data-cl-author="${x.id}" data-name="${esc(x.name)}">揭曉：${esc(x.name)}</button>`).join('')}</div>
        <div class="row" style="margin-top:10px"><select class="field" id="clPick" aria-label="選擇作者" style="max-width:220px"><option value="">從名單選作者…</option>${c.candidates.filter((x) => !claimed.has(x.id)).map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select><button class="btn btn-ghost btn-sm" id="clPickGo">揭曉選中的人</button></div>
        <div class="row" style="margin-top:10px"><button class="btn btn-ghost btn-sm" data-cl-act="undo">收回，回到指認結果</button><button class="btn btn-ghost btn-sm" data-cl-author="absent" data-name="作者未到場">作者未到場</button></div>`;
    } else {
      const next = c.list.find((w) => w.stage !== 'done');
      ctl = `<p style="margin-top:6px">${r.absent ? '作者未到場' : `作者是 <b>${esc(r.author)}</b>，${r.correct?.length ?? 0} 人猜中${r.correct?.length ? `：${r.correct.map(esc).join('、')}` : ''}`}</p>
        <div class="row" style="margin-top:12px"><button class="btn btn-ghost btn-sm" data-cl-act="undo">收回揭曉</button>${next ? `<button class="btn btn-primary" data-cl-open="${next.id}">下一部：${q(next.title)}</button>` : '<span class="chip chip-ok">全部揭曉完畢，慧眼獎與偽裝獎已公布</span>'}</div>`;
    }
    body = `<div class="panel-body" style="border-top:1px solid var(--line)">
      <p><b>${q(r.title)}</b>　${stageChip(r.stage)}</p>${ctl}
      <div class="row" style="margin-top:10px"><button class="btn btn-ghost btn-sm" data-cl-restart="${r.id}">重來這部</button></div>
    </div>`;
  }
  return `<section class="panel" style="border-color:rgba(230,184,76,.6)">
    <div class="panel-head"><h2 class="panel-title gold">作者認領</h2><span class="hint">已揭曉 ${c.done} / ${c.total} 部，從最後一名往第一名</span></div>
    <div class="panel-body">${busy ? '<p class="hint" style="margin-bottom:8px">這一部完成（或收回到還沒人指認）之前，不能換下一部。</p>' : '<p class="hint" style="margin-bottom:8px">選一部開始：評審手機會出現指認畫面。</p>'}${pick}</div>
    ${body}
  </section>`;
}

// 驟死賽控制：全部作品開完後，同分的作品可以拿出來讓評審再投一次
function runoffAdminPanel(a) {
  const f = a.final;
  if (a.phase !== 'final_result' || (a.reveal?.final ?? 0) < f.total) return '';
  const ties = f.tally?.ties ?? [];
  const open = f.runoff;
  const done = f.runoffs ?? [];
  if (!open && !ties.length && !done.length) return '';
  const title = (id) => q(f.works.find((w) => w.id === id)?.title ?? id);
  let body;
  if (open) {
    const left = a.voters.filter((v) => !open.voted?.includes(v.name));
    body = `<div class="panel-body">
      <p><b>第 ${open.round} 輪進行中</b>：${open.ids.map(title).join(' vs ')}（第 ${open.rank} 名同分 ${open.total} 分）</p>
      <p style="margin-top:6px">已投 <b class="num" style="font-size:20px">${open.ballots}</b> / ${a.voters.length} 人${left.length ? `　<span class="small" style="color:#FF8A96">還沒投：${left.map((v) => esc(v.name)).join('、')}</span>` : '　<span class="chip chip-ok">全員已投</span>'}</p>
      <p class="hint" style="margin-top:6px">評審在手機的「我要投票」選一部。截止前不會公開票數。評審人數是偶數時可能再次同票，可以再比一輪。</p>
      <div class="row" style="margin-top:12px"><button class="btn btn-ghost btn-sm" data-ro-act="cancel">取消這一輪</button><button class="btn btn-danger" data-ro-act="close">截止並公布</button></div>
    </div>`;
  } else {
    body = `${ties.length ? `<ul class="works">${ties.map((t) => `<li><span class="t"><span class="chip chip-red">第 ${t.rank} 名同分</span> ${t.ids.map(title).join('、')} <span class="hint">${t.total} 分</span></span><button class="btn btn-gold btn-sm" data-ro-start="${t.ids.join(',')}">開始驟死賽</button></li>`).join('')}</ul>`
      : '<div class="panel-body"><span class="chip chip-ok">已經沒有同分</span> 名次全部確定，可以下載結果公告圖。</div>'}
      ${done.length ? `<div class="panel-body"><button class="btn btn-ghost btn-sm" data-ro-act="undo">收回上一輪驟死賽結果</button></div>` : ''}`;
  }
  return `<section class="panel" style="border-color:rgba(230,184,76,.6)">
    <div class="panel-head"><h2 class="panel-title gold">驟死賽</h2><span class="hint">總分相同的作品由評審再投一次，得票多者勝</span></div>
    ${body}
  </section>`;
}

// 主持人也要投票＋閱讀作品狀態
function hostExtrasPanel(a) {
  const me = S.me && !S.me.pending ? S.me : null;
  const textsReady = S.texts ?? 0;
  const allWorks = a.works.finalist.length + a.works.revival.length;
  return `<section class="grid g-2">
    <div class="panel" style="border-color:rgba(58,160,255,.45)">
      <div class="panel-head"><h2 class="panel-title">主持人也要投票</h2><span class="hint">主持人直接加入評審，不需要核准</span></div>
      <div class="panel-body">${me
        ? `<p>你在這台裝置的評審身分是 <b>${esc(me.name)}</b>　<span class="chip ${me.revival ? 'chip-gold' : 'chip-dim'}">復活${me.revival ? '已投' : '未投'}</span> <span class="chip ${me.final ? 'chip-blue' : 'chip-dim'}">複審${me.final ? '已投' : '未投'}</span></p>
           <p class="row" style="margin-top:12px"><a class="btn btn-gold" href="#/vote">前往投票</a><a class="btn btn-ghost" href="#/read">閱讀作品</a></p>
           <p class="hint" style="margin-top:8px">跟其他評審一樣，在「我要投票」投票，計入與會人數。</p>`
        : phaseIndex(a.phase) >= phaseIndex('final_result')
          ? '<p class="hint">投票已經結束。</p>'
          : `<form id="selfJoin" class="row" novalidate><input class="field" id="selfName" maxlength="20" value="主持人" aria-label="你的評審名字" style="max-width:200px" /><button class="btn btn-primary" type="submit">我也要投票</button></form>
             <p class="hint" style="margin-top:8px">加入後這台裝置就是你的選票，到「我要投票」投票即可。開票明細會顯示這個名字。</p>`}</div>
    </div>
    <div class="panel">
      <div class="panel-head"><h2 class="panel-title gold">閱讀作品</h2><span class="hint">作品全文 ${textsReady} / ${allWorks} 部</span></div>
      <div class="panel-body">
        <p class="small">切到「閱讀作品」階段後，已核准的評審可以在手機上閱讀所有複審作品全文（含復活作品）。全文只給評審、主持人和投影模式的電腦，不會公開。</p>
        <p class="row" style="margin-top:12px"><a class="btn btn-ghost" href="#/read">預覽閱讀頁</a></p>
      </div>
    </div>
  </section>`;
}

// 大螢幕投放文本（主持人遙控）
function screenPanel(a) {
  const sc = a.screen ?? { id: null, page: 0, pages: 1, size: 2 };
  const works = a.final.works;
  const cur = works.find((w) => w.id === sc.id);
  return `<section class="panel" style="border-color:rgba(58,160,255,.45)">
    <div class="panel-head"><h2 class="panel-title">大螢幕投放文本</h2><span class="hint">投影電腦用投影密碼進入投影模式，你用手機在這裡遙控</span></div>
    <div class="panel-body">
      <div class="scr-pick" role="group" aria-label="選擇要投放的作品">${works.map((w) => `<button data-scr="${w.id}" aria-pressed="${sc.id === w.id}">${q(w.title)}${w.revived ? '<span class="chip chip-gold">復活</span>' : ''}</button>`).join('')}</div>
      ${cur ? `<div class="scr-ctl">
        <button class="btn btn-ghost" data-scr-step="-1" ${sc.page <= 0 ? 'disabled' : ''}>‹ 上一頁</button>
        <span class="scr-ctl-pos"><b class="num">${sc.page + 1}</b> / ${sc.pages} 頁</span>
        <button class="btn btn-primary" data-scr-step="1" ${sc.page >= sc.pages - 1 ? 'disabled' : ''}>下一頁 ›</button>
      </div>
      <div class="row" style="margin-top:10px;justify-content:space-between">
        <span class="row"><span class="small muted">字級</span><button class="btn btn-ghost btn-sm" data-scr-size="-1" ${sc.size <= 0 ? 'disabled' : ''} aria-label="縮小字級">A−</button><button class="btn btn-ghost btn-sm" data-scr-size="1" ${sc.size >= 4 ? 'disabled' : ''} aria-label="放大字級">A＋</button></span>
        <button class="btn btn-ghost btn-sm" id="scrOff">停止投放</button>
      </div>` : '<p class="hint" style="margin-top:10px">點一部作品，大螢幕就會顯示全文；可以在這裡翻頁、調字級。</p>'}
      <div class="scr-pw">
        <p class="label">投影密碼 ${a.screenPwSet ? '<span class="chip chip-ok">已設定</span>' : '<span class="chip chip-dim">未設定</span>'}</p>
        <form id="scrPwForm" class="row" novalidate><input class="field" id="scrPwNew" type="text" autocomplete="off" minlength="6" maxlength="64" placeholder="${a.screenPwSet ? '輸入新的投影密碼' : '設定投影密碼（至少 6 個字）'}" aria-label="投影密碼" style="max-width:240px" /><button class="btn btn-ghost btn-sm" type="submit">${a.screenPwSet ? '更換' : '設定'}</button>${a.screenPwSet ? '<button class="btn btn-ghost btn-sm" type="button" id="scrPwOff">停用</button>' : ''}</form>
        <p class="hint" style="margin-top:6px">投影電腦打開 <b>${esc(location.origin)}/#/screen</b>，輸入投影密碼就進入投影模式：只能看作品藝廊和你投放的文本，沒有後台權限。投放作品時投影電腦會自動切過去，停止後回到原本的畫面（例如開票結果）。按 F 全螢幕，也能用 ← → 或簡報筆翻頁。更換或停用密碼後，已登入的投影電腦要重新輸入。</p>
      </div>
    </div>
  </section>`;
}

// 等待核准的加入／換裝置申請
function approvalPanel(a) {
  const list = a.pending ?? [];
  if (!list.length) return '';
  return `<section class="panel" style="border-color:rgba(230,184,76,.6)">
    <div class="panel-head"><h2 class="panel-title gold">等待核准（${list.length}）</h2><span class="hint">確認是現場的評審本人再核准，可防止刷票</span></div>
    <ul class="works">${list.map((p) => `<li><span class="t"><b>${esc(p.name)}</b> ${p.rebind ? '<span class="chip chip-blue">換裝置</span>' : '<span class="chip chip-dim">新加入</span>'} <span class="hint">${hhmm(p.at)}</span></span>
      <button class="btn btn-ghost btn-sm" data-reject="${p.id}" data-name="${esc(p.name)}">拒絕</button>
      <button class="btn btn-gold btn-sm" data-approve="${p.id}" data-rebind="${p.rebind ? 1 : ''}" data-name="${esc(p.name)}">核准</button></li>`).join('')}</ul>
    ${list.length > 1 ? '<div class="panel-body row"><button class="btn btn-ghost btn-sm" id="approveAll">全部核准</button><button class="btn btn-ghost btn-sm" id="rejectAll">全部拒絕</button></div>' : ''}
  </section>`;
}

// 投票進行中時，列出還沒投的人，方便主持人提醒
function pendingVoters(a) {
  const key = a.phase === 'revival' ? 'revivalVoted' : a.phase === 'final' ? 'finalVoted' : null;
  if (!key || !a.voters.length) return '';
  const left = a.voters.filter((v) => !v[key]);
  return `<div class="panel-body" style="padding-bottom:0">${left.length
    ? `<p class="small"><b style="color:#FF8A96">還沒投票（${left.length}）：</b>${left.map((v) => esc(v.name)).join('、')}</p>`
    : '<p class="small"><span class="chip chip-ok">全員已投票</span> 可以截止並公布結果。</p>'}</div>`;
}

// 揭曉時帶上「目前揭曉到第幾個」：兩台裝置同時按、或連按兩下，只會揭曉一個
function revealAt(stage) { return A?.reveal?.[stage] ?? 0; }
// 複審每開一部，大螢幕要播「每 1.5 秒加一位評審」的動畫；播完前先不讓主持人按下一部，避免跳過
let finalCoolUntil = 0;
let coolTimer = 0;
function noteReveal(stage) {
  if (stage !== 'final') return;
  finalCoolUntil = Date.now() + (A.final.ballots * SCORE_GAP) + 3500;
  clearTimeout(coolTimer);
  if (route() === '/admin') { lastSig = ''; render(true); }
  coolTimer = setTimeout(() => { if (route() === '/admin') { lastSig = ''; render(true); } }, finalCoolUntil - Date.now() + 50);
}

function revealPanel(a) {
  const rev = a.reveal ?? { revival: 0, final: 0 };
  let stage, k, total, nextText, title, nextLabel;
  if (a.phase === 'revival_result') {
    stage = 'revival'; title = '揭曉敗部復活';
    const rows = a.revival.rows ?? [];
    total = rows.length; k = Math.min(rev.revival, total);
    const nx = rows[k];
    nextText = nx ? `下一部：${q(nx.title)}（${nx.votes} 票，${nx.revived ? '將復活' : '將淘汰'}）` : '全部作品都已揭曉。接著可以切換到「複審投票中」。';
    nextLabel = '揭曉下一部';
  } else if (a.phase === 'final_result') {
    stage = 'final'; title = '複審開票';
    total = a.final.total; k = Math.min(rev.final, total);
    const nx = a.final.works.find((w) => w.id === a.final.order[k]);
    nextText = nx ? `下一部：${q(nx.title)}（大螢幕會每 1.5 秒加上一位評審的分數，約 ${Math.ceil(a.final.ballots * 1.5 + 3)} 秒）` : '全部作品都已開出。';
    nextLabel = '開下一部';
  } else return '';
  const done = k >= total;
  const cooling = stage === 'final' && Date.now() < finalCoolUntil;
  return `<section class="panel" style="border-color:rgba(255,59,78,.5)">
    <div class="panel-head"><h2 class="panel-title red">${title}</h2><span class="hint">已揭曉 <b class="num" style="font-size:18px;color:var(--text)">${k}</b> / ${total}・<kbd>→</kbd> 或空白鍵揭曉下一個，<kbd>←</kbd> 收回</span></div>
    <div class="panel-body reveal">
      <div><div class="progress"><div class="track"><i style="width:${total ? (k / total) * 100 : 0}%"></i></div></div><p class="next" style="margin-top:8px">${nextText}</p></div>
      <div class="row">
        <button class="btn btn-ghost btn-sm" data-reveal="reset" data-stage="${stage}" ${k ? '' : 'disabled'}>重來</button>
        <button class="btn btn-ghost btn-sm" data-reveal="prev" data-stage="${stage}" ${k ? '' : 'disabled'} title="按錯時收回上一個（快捷鍵 ←）">收回上一個</button>
        <button class="btn btn-ghost btn-sm" data-reveal="all" data-stage="${stage}" ${done ? 'disabled' : ''}>全部揭曉</button>
        <button class="btn btn-danger big" data-reveal="next" data-stage="${stage}" id="revealNext" ${done || cooling ? 'disabled' : ''}>${cooling ? '大螢幕加分中…' : nextLabel}</button>
      </div>
    </div>
  </section>`;
}

function adminLogin() {
  // 只有一個密碼欄，按 Enter 送出；不顯示任何文字，密碼錯誤時欄位閃紅框。
  main.innerHTML = `<form id="loginForm" style="max-width:320px;margin:80px auto" novalidate>
    <input class="field" id="pw" name="pw" type="password" aria-label="密碼" autocomplete="current-password" required autofocus style="text-align:center;font-size:16px;min-height:48px" />
  </form>`;
  document.getElementById('pw').focus();
  const f = document.getElementById('loginForm');
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const password = f.pw.value;
    try {
      const r = await api('/api/admin/login', { method: 'POST', body: { password } });
      adminKey = r.token; A = r.state;
      store.set(SS_ADMIN, adminKey);
      f.pw.blur(); lastSig = ''; render(true);
    } catch (err) { adminKey = null; if (err.status === 429) toast(err.message, true); const pw = f.pw; pw.value = ''; pw.classList.remove('bad'); void pw.offsetWidth; pw.classList.add('bad'); pw.focus(); }
  });
}

async function adminCall(path, body, okMsg) {
  try {
    A = await api(path, { method: 'POST', body, admin: true });
    lastSig = ''; render(true);
    if (okMsg) toast(okMsg);
    return true;
  } catch (e) { toast(e.message, true); if (e.status === 409) refresh(); return false; }
}

function bindAdmin() {
  main.querySelectorAll('[data-reveal]').forEach((b) => b.addEventListener('click', async () => {
    const { reveal: action, stage } = b.dataset;
    if (action === 'reset' && !(await confirmDialog({ title: '重新揭曉', body: '所有人的畫面會回到尚未揭曉的狀態，要重來嗎？', ok: '重來' }))) return;
    if (action === 'all' && !(await confirmDialog({ title: '全部揭曉', body: '剩下的結果會一次全部公布，確定嗎？', ok: '全部揭曉', danger: true }))) return;
    b.disabled = true;
    const ok = await adminCall('/api/admin/reveal', { stage, action, at: revealAt(stage) });
    if (ok && action === 'next') noteReveal(stage);
    if (action === 'next') main.querySelector('#revealNext')?.focus();
  }));
  main.querySelectorAll('[data-approve]').forEach((b) => b.addEventListener('click', async () => {
    // 換裝置：核准後原本的手機會被登出、選票交給新裝置，要確認是本人
    if (b.dataset.rebind && !(await confirmDialog({ title: '確認換裝置', body: `「${esc(b.dataset.name)}」已經是評審。核准後，他原本的裝置會被登出，選票改由這台新裝置使用。<br><br>請先當面確認是本人在換手機，不是別人冒用名字。`, ok: '是本人，核准' }))) return;
    b.disabled = true;
    adminCall('/api/admin/approve', { id: b.dataset.approve }, '已核准');
  }));
  main.querySelector('#rejectAll')?.addEventListener('click', async () => {
    if (await confirmDialog({ title: '全部拒絕', body: `要拒絕全部 ${A.pending.length} 筆申請嗎？被拒絕的人可以重新申請。`, ok: '全部拒絕', danger: true })) adminCall('/api/admin/reject', { all: true }, '已全部拒絕');
  });
  main.querySelector('#approveAll')?.addEventListener('click', async () => {
    if (await confirmDialog({ title: '全部核准', body: `要核准全部 ${A.pending.filter((p) => !p.rebind).length} 筆新加入申請嗎？請先確認都是現場的評審本人。${A.pending.some((p) => p.rebind) ? '<br><br>換裝置的申請不會一起核准，請逐筆當面確認後再按。' : ''}`, ok: '全部核准' })) adminCall('/api/admin/approve', { all: true }, '已全部核准');
  });
  main.querySelectorAll('[data-reject]').forEach((b) => b.addEventListener('click', async () => {
    if (await confirmDialog({ title: '拒絕申請', body: `要拒絕「${esc(b.dataset.name)}」的申請嗎？`, ok: '拒絕', danger: true })) adminCall('/api/admin/reject', { id: b.dataset.reject }, '已拒絕');
  }));
  main.querySelectorAll('[data-ro-start]').forEach((b) => b.addEventListener('click', async () => {
    const ids = b.dataset.roStart.split(',');
    const names = ids.map((id) => q(A.final.works.find((w) => w.id === id)?.title ?? id)).join('、');
    if (await confirmDialog({ title: '開始驟死賽', body: `要讓評審在 ${names} 之中選一部嗎？所有評審的手機會出現驟死賽選票。`, ok: '開始驟死賽' })) adminCall('/api/admin/runoff', { action: 'start', ids }, '驟死賽開始');
  }));
  main.querySelectorAll('[data-ro-act]').forEach((b) => b.addEventListener('click', async () => {
    const action = b.dataset.roAct;
    const text = { close: ['截止並公布', '要截止這一輪驟死賽並公布票數嗎？'], cancel: ['取消這一輪', '要取消這一輪驟死賽嗎？已投的驟死賽票會作廢。'], undo: ['收回結果', '要收回上一輪驟死賽的結果嗎？名次會回到同分狀態。'] }[action];
    if (await confirmDialog({ title: text[0], body: text[1], ok: text[0], danger: action !== 'close' })) adminCall('/api/admin/runoff', { action }, action === 'close' ? '已公布驟死賽結果' : '已完成');
  }));
  main.querySelectorAll('[data-pop-act]').forEach((b) => b.addEventListener('click', async () => {
    const action = b.dataset.popAct;
    const text = action === 'close' ? ['截止並公布', '要截止人氣遺珠獎投票，並把結果公布到所有人的畫面嗎？'] : ['重新開放', '要重新開放人氣遺珠獎投票嗎？已公布的結果會先收起來。'];
    if (await confirmDialog({ title: text[0], body: text[1], ok: text[0], danger: action === 'reopen' })) adminCall('/api/admin/popular', { action }, action === 'close' ? '已公布人氣遺珠獎' : '已重新開放');
  }));
  main.querySelectorAll('[data-cl-open]').forEach((b) => b.addEventListener('click', () => adminCall('/api/admin/claim', { action: 'open', work: b.dataset.clOpen })));
  main.querySelectorAll('[data-cl-act]').forEach((b) => b.addEventListener('click', async () => {
    const action = b.dataset.clAct;
    if (action === 'undo' && !(await confirmDialog({ title: '收回上一步', body: '要把這一部退回上一步嗎？已送出的指認會保留。', ok: '收回' }))) return;
    adminCall('/api/admin/claim', { action }, { close_guess: '已公布指認結果', open_claim: '已開放認領', undo: '已收回' }[action]);
  }));
  const clReveal = async (author, name) => {
    const body = author === 'absent' ? '要標記這部的作者未到場嗎？' : `要揭曉作者是「${esc(name)}」嗎？所有人的畫面會同時公布。`;
    if (await confirmDialog({ title: '揭曉作者', body, ok: '揭曉' })) adminCall('/api/admin/claim', { action: 'confirm', author }, '已揭曉');
  };
  main.querySelectorAll('[data-cl-author]').forEach((b) => b.addEventListener('click', () => clReveal(b.dataset.clAuthor, b.dataset.name)));
  main.querySelector('#clPickGo')?.addEventListener('click', () => {
    const sel = main.querySelector('#clPick');
    if (!sel.value) return toast('請先從名單選一位', true);
    clReveal(sel.value, sel.selectedOptions[0].textContent);
  });
  main.querySelectorAll('[data-cl-restart]').forEach((b) => b.addEventListener('click', async () => {
    if (await confirmDialog({ title: '重來這部', body: '這部的指認、認領和揭曉結果會全部清除，要重來嗎？', ok: '重來', danger: true })) adminCall('/api/admin/claim', { action: 'restart', work: b.dataset.clRestart }, '已清除，可以重新開始');
  }));
  main.querySelector('#selfJoin')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button');
    btn.disabled = true;
    try {
      const r = await api('/api/admin/self-join', { method: 'POST', body: { name: main.querySelector('#selfName').value }, admin: true });
      if (r.token) { token = r.token; store.set(LS_VOTER, token); }
      A = r.state;
      await refresh();
      lastSig = ''; render(true);
      toast(`已用「${r.name}」加入評審，可以投票了`);
    } catch (err) { toast(err.message, true); btn.disabled = false; }
  });
  main.querySelectorAll('[data-scr]').forEach((b) => b.addEventListener('click', () => adminCall('/api/admin/screen', { id: A.screen?.id === b.dataset.scr ? null : b.dataset.scr })));
  main.querySelectorAll('[data-scr-step]').forEach((b) => b.addEventListener('click', () => adminCall('/api/admin/screen', { step: Number(b.dataset.scrStep) })));
  main.querySelectorAll('[data-scr-size]').forEach((b) => b.addEventListener('click', () => adminCall('/api/admin/screen', { size: (A.screen?.size ?? 2) + Number(b.dataset.scrSize) })));
  main.querySelector('#scrOff')?.addEventListener('click', () => adminCall('/api/admin/screen', { id: null }));
  main.querySelector('#scrPwForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const pw = main.querySelector('#scrPwNew').value.trim();
    if (pw.length < 6) { toast('投影密碼至少要 6 個字', true); return; }
    adminCall('/api/admin/screen-password', { password: pw }, '投影密碼已設定');
  });
  main.querySelector('#scrPwOff')?.addEventListener('click', async () => {
    if (await confirmDialog({ title: '停用投影模式', body: '停用後，已登入的投影電腦會立刻失去閱讀全文的權限。', ok: '停用', danger: true })) adminCall('/api/admin/screen-password', { password: null }, '已停用投影模式');
  });
  main.querySelector('#requireApproval').addEventListener('change', (e) => adminCall('/api/admin/settings', { requireApproval: e.target.checked }));
  main.querySelector('#backupNow').addEventListener('click', () => adminCall('/api/admin/backup', {}, '已備份'));
  main.querySelectorAll('[data-restore]').forEach((b) => b.addEventListener('click', async () => {
    if (await confirmDialog({ title: '還原備份', body: `要把所有資料還原成「${esc(b.dataset.label)}」那時的狀態嗎？還原前會先自動備份目前的資料，所以之後還能再還原回來。`, ok: '還原', danger: true })) adminCall('/api/admin/restore', { id: Number(b.dataset.restore) }, '已還原');
  }));
  main.querySelector('#exportCsv').addEventListener('click', async (e) => {
    // 用登入憑證下載，不把密碼或憑證放進網址
    e.target.disabled = true;
    try {
      const res = await fetch(API + '/api/admin/export.csv', { headers: { 'x-admin-token': adminKey ?? '' } });
      if (!res.ok) throw new Error(res.status === 401 ? '登入已過期，請重新登入' : `匯出失敗（${res.status}）`);
      const url = URL.createObjectURL(await res.blob());
      const a = Object.assign(document.createElement('a'), { href: url, download: `literary-award-votes-${new Date().toISOString().slice(0, 10)}.csv` });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (err) { toast(err.message, true); } finally { e.target.disabled = false; }
  });
  main.querySelector('#logout').addEventListener('click', () => { adminKey = null; A = null; store.set(SS_ADMIN, null); lastSig = ''; render(true); });
  main.querySelectorAll('[data-phase]').forEach((b) => b.addEventListener('click', async () => {
    const p = b.dataset.phase;
    if (p === A.phase) return;
    const label = A.phases.find((x) => x.id === p).label;
    const backwards = A.phases.findIndex((x) => x.id === p) < A.phases.findIndex((x) => x.id === A.phase);
    const warn = backwards && A.final.ballots && ['waiting', 'revival'].includes(p) ? `<br><br><b style="color:#FF8A96">復活名單會重新計算，已投的 ${A.final.ballots} 張複審選票將被清除。</b>` : '';
    const extra = p === 'revival_result' ? '<br><br>敗部復活將截止，達門檻的作品會加入複審名單。' : p === 'reading' ? '<br><br>評審的手機會開放閱讀所有複審作品全文（含復活作品），這段時間也開放新評審加入。' : p === 'final_result' ? '<br><br>複審將截止，所有人的畫面會開始開票。' : p === 'popular' ? '<br><br>評審的手機會出現人氣遺珠獎選票（前三名不列入）。' : p === 'claim' ? '<br><br>開始作者認領，從最後一名往第一名逐部指認與揭曉作者。' : '';
    if (await confirmDialog({ title: '切換階段', body: `要切換到「${esc(label)}」嗎？${extra}${warn}`, ok: `切換到${label}`, danger: Boolean(warn) })) {
      adminCall('/api/admin/phase', { phase: p }, `已切換到「${label}」`);
    }
  }));
  main.querySelector('#saveAtt').addEventListener('click', () => {
    const v = main.querySelector('#att').value.trim();
    adminCall('/api/admin/settings', { attendees: v === '' ? null : Number(v) }, '已更新與會人數');
  });
  main.querySelector('#autoAtt').addEventListener('click', () => adminCall('/api/admin/settings', { attendees: null }, '改為依投票人數計算'));
  main.querySelectorAll('[data-th]').forEach((b) => b.addEventListener('click', () => adminCall('/api/admin/settings', { threshold: b.dataset.th }, '已更新門檻')));
  main.querySelector('#liveFinal').addEventListener('change', (e) => adminCall('/api/admin/settings', { liveFinal: e.target.checked }));
  main.querySelector('#publicNames').addEventListener('change', (e) => adminCall('/api/admin/settings', { publicNames: e.target.checked }));
  main.querySelector('#showVoted').addEventListener('change', (e) => adminCall('/api/admin/settings', { showVoted: e.target.checked }));
  main.querySelector('#saveWorks').addEventListener('click', async () => {
    const lines = (id) => main.querySelector(id).value.split('\n').map((s) => s.trim()).filter(Boolean);
    const title = main.querySelector('#ttl').value;
    const same = (arr, list) => arr.join('\n') === list.map((w) => w.title).join('\n');
    if (!same(lines('#wf'), A.works.finalist) || !same(lines('#wr'), A.works.revival)) {
      if (!(await adminCall('/api/admin/works', { finalist: lines('#wf'), revival: lines('#wr') }))) return;
    }
    adminCall('/api/admin/settings', { title }, '已儲存');
  });
  main.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
    const keep = A.phases.findIndex((x) => x.id === A.phase) >= A.phases.findIndex((x) => x.id === 'revival_result');
    const what = keep ? '他已投的敗部復活票會保留（復活結果不變），複審選票會刪除。' : '他的敗部復活與複審選票也會一起刪除。';
    if (await confirmDialog({ title: '移除評審', body: `要移除「${esc(b.dataset.name)}」嗎？${what}`, ok: '移除評審', danger: true })) {
      adminCall('/api/admin/voter/delete', { id: b.dataset.del }, '已移除');
    }
  }));
  main.querySelectorAll('[data-reset]').forEach((b) => b.addEventListener('click', async () => {
    const scope = b.dataset.reset;
    const text = { final: '清除所有複審選票？人氣遺珠獎與作者認領的結果也會一起清除。', revival: '清除所有敗部復活與複審選票（含人氣遺珠獎與作者認領）？評審名單會保留。', all: '全部重設？評審名單、所有選票與紀錄都會刪除，階段回到「準備中」。作品名單會保留。' }[scope];
    if (await confirmDialog({ title: '清除資料', body: `${text}此動作無法復原。`, ok: { final: '清除複審選票', revival: '清除所有選票', all: '全部重設' }[scope], danger: true })) {
      adminCall('/api/admin/reset', { scope }, '已清除');
    }
  }));
}

// 主持人後台快捷鍵：→ 或空白鍵揭曉下一個
let revealBusy = false;
document.addEventListener('keydown', async (e) => {
  if (route() !== '/admin' || !['ArrowRight', 'ArrowLeft', ' '].includes(e.key)) return;
  if (document.querySelector('.modal-bg') || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) return;
  if (e.key === ' ' && document.activeElement?.tagName === 'BUTTON') return; // 交給按鈕本身處理
  const btn = e.key === 'ArrowLeft' ? main.querySelector('[data-reveal="prev"]') : document.getElementById('revealNext');
  if (!btn || btn.disabled || revealBusy) return;
  e.preventDefault();
  revealBusy = true;
  const action = e.key === 'ArrowLeft' ? 'prev' : 'next';
  try { const ok = await adminCall('/api/admin/reveal', { stage: btn.dataset.stage, action, at: revealAt(btn.dataset.stage) }); if (ok && action === 'next') noteReveal(btn.dataset.stage); } finally { revealBusy = false; }
});

// ---------- 啟動 ----------
window.addEventListener('hashchange', () => {
  lastSig = '';
  if (route() === '/admin' && adminKey && !A) refresh(); else render(true);
  window.scrollTo(0, 0);
});
main.innerHTML = '<div class="panel panel-body" role="status"><p class="muted">載入中…（免費主機閒置後第一次開啟約需 30 秒）</p></div>';
refresh().then(() => {
  if (store.get(SS_UPDATED, sessionStorage)) { store.set(SS_UPDATED, null, sessionStorage); toast('網站已更新到最新版本'); }
});
connect();
document.addEventListener('fullscreenchange', () => { document.body.classList.toggle('fs', Boolean(document.fullscreenElement)); if (['/results', '/screen'].includes(route())) { lastSig = ''; render(true); } });

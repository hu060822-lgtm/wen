// 安全相關的小工具：主持人登入憑證、流量限制、輸入清理。不碰 I/O，方便測試。
import crypto from 'node:crypto';

const b64 = (buf) => Buffer.from(buf).toString('base64url');

/**
 * 主持人登入憑證：登入成功後發一張有期限的簽章憑證，之後的請求只帶憑證、不再帶密碼。
 * 簽章金鑰由密碼衍生，所以伺服器重啟後憑證仍有效；改密碼後舊憑證全部失效。
 */
export function createAdminAuth(password, { ttlMs = 12 * 60 * 60 * 1000, now = () => Date.now() } = {}) {
  const key = crypto.createHash('sha256').update(`wen-admin-session:${password}`).digest();
  const sign = (payload) => b64(crypto.createHmac('sha256', key).update(payload).digest());
  const pwHash = crypto.createHash('sha256').update(password).digest();
  return {
    checkPassword(input) {
      const h = crypto.createHash('sha256').update(String(input ?? '')).digest();
      return crypto.timingSafeEqual(h, pwHash);
    },
    issue() {
      const payload = b64(JSON.stringify({ exp: now() + ttlMs, n: b64(crypto.randomBytes(9)) }));
      return `${payload}.${sign(payload)}`;
    },
    verify(token) {
      if (typeof token !== 'string' || token.length > 512) return false;
      const [payload, sig] = token.split('.');
      if (!payload || !sig) return false;
      const want = Buffer.from(sign(payload));
      const got = Buffer.from(sig);
      if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return false;
      try {
        const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        return typeof exp === 'number' && exp > now();
      } catch { return false; }
    },
  };
}

/** 固定視窗流量限制：同一個 key 在 windowMs 內最多 limit 次。 */
export function createRateLimiter({ limit, windowMs, now = () => Date.now() }) {
  const hits = new Map();
  return {
    /** 回傳 0 表示放行；否則回傳要再等幾秒。 */
    hit(key) {
      const t = now();
      let h = hits.get(key);
      if (!h || h.reset <= t) { h = { count: 0, reset: t + windowMs }; hits.set(key, h); }
      h.count += 1;
      if (hits.size > 5000) for (const [k, v] of hits) if (v.reset <= t) hits.delete(k);
      return h.count > limit ? Math.ceil((h.reset - t) / 1000) : 0;
    },
    /** 不計次，只看是否已經被擋（回傳要再等幾秒，0 表示沒被擋）。 */
    blocked(key) {
      const h = hits.get(key);
      const t = now();
      return h && h.reset > t && h.count >= limit ? Math.ceil((h.reset - t) / 1000) : 0;
    },
    clear(key) { hits.delete(key); },
  };
}

/** 去掉控制字元、零寬字元與文字方向控制字元（避免名字偽裝成別人或打亂版面）。 */
export function cleanText(s, max) {
  // 只接受文字或數字：物件、陣列等竄改過的值一律當成空白，不會變成「[object Object]」
  return (typeof s === 'string' || typeof s === 'number' ? String(s) : '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/g, '')
    .trim()
    .slice(0, max);
}

/** CSV 欄位：開頭是 = + - @ 的文字在 Excel 會被當成公式，前面補一個單引號。 */
export function csvCell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

/** 匿名開票順序：用只有伺服器知道的亂數打散，避免從投票先後推回是誰的選票。 */
export function shuffledOrder(ids, salt) {
  const k = (id) => crypto.createHmac('sha256', salt).update(id).digest('hex');
  return [...ids].sort((a, b) => k(a).localeCompare(k(b)));
}

/**
 * 取得用戶端 IP（只用來做流量限制）。在 Render 等反向代理後面時，第一個 X-Forwarded-For 是來源 IP。
 * 注意：現場評審多半共用同一個 Wi-Fi 對外 IP，所以限制值要寬鬆。
 */
export function clientIp(req, trustProxy) {
  if (trustProxy) {
    const first = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
    if (first) return first.slice(0, 64);
  }
  return req.socket?.remoteAddress ?? 'unknown';
}

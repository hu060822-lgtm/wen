// 狀態儲存：有 DATABASE_URL 時存在 PostgreSQL（Render），否則存在 data/state.json（本機）。
import fs from 'node:fs/promises';
import path from 'node:path';

const KEEP = 30; // 保留最近 30 份備份

export async function createStore({ databaseUrl, file }) {
  if (databaseUrl) {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({
      connectionString: databaseUrl,
      // Render 內部連線（render.yaml 使用的 internal URL）不需要 SSL；外部網址則走一般 TLS 驗證。
      ssl: /\.render\.com/.test(databaseUrl) ? true : undefined,
    });
    await pool.query('create table if not exists app_state (id int primary key, data jsonb not null, updated_at timestamptz not null default now())');
    await pool.query('create table if not exists app_backups (id serial primary key, label text not null, data jsonb not null, created_at timestamptz not null default now())');
    return {
      kind: 'postgres',
      async load() {
        const r = await pool.query('select data from app_state where id = 1');
        return r.rows[0]?.data ?? null;
      },
      async save(data) {
        await pool.query(
          'insert into app_state (id, data) values (1, $1) on conflict (id) do update set data = excluded.data, updated_at = now()',
          [data],
        );
      },
      async saveBackup(label, data) {
        await pool.query('insert into app_backups (label, data) values ($1, $2)', [label, data]);
        await pool.query(`delete from app_backups where id not in (select id from app_backups order by id desc limit ${KEEP})`);
      },
      async listBackups() {
        const r = await pool.query('select id, label, created_at from app_backups order by id desc limit $1', [KEEP]);
        return r.rows.map((x) => ({ id: x.id, label: x.label, at: x.created_at.toISOString() }));
      },
      async loadBackup(id) {
        if (!Number.isInteger(id)) return null;
        const r = await pool.query('select label, data, created_at from app_backups where id = $1', [id]);
        return r.rows[0] ? { label: r.rows[0].label, data: r.rows[0].data, at: r.rows[0].created_at.toISOString() } : null;
      },
    };
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  const dir = path.join(path.dirname(file), 'backups');
  await fs.mkdir(dir, { recursive: true });
  const files = async () => (await fs.readdir(dir)).filter((f) => /^\d+\.json$/.test(f)).sort((a, b) => parseInt(b) - parseInt(a));
  return {
    kind: 'file',
    async load() {
      let raw;
      try { raw = await fs.readFile(file, 'utf8'); } catch { return null; }
      try { return JSON.parse(raw); } catch {
        // 檔案壞掉：先另存一份再從空白開始，避免被新資料覆蓋而救不回來
        const keep = `${file}.corrupt-${Date.now()}`;
        await fs.copyFile(file, keep).catch(() => {});
        console.error(`[store] 資料檔無法讀取，已另存為 ${keep}`);
        return null;
      }
    },
    async save(data) {
      const tmp = `${file}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(data, null, 2));
      await fs.rename(tmp, file);
    },
    async saveBackup(label, data) {
      const list = await files();
      const id = (parseInt(list[0] ?? '0') || 0) + 1;
      await fs.writeFile(path.join(dir, `${id}.json`), JSON.stringify({ label, at: new Date().toISOString(), data }));
      for (const f of list.slice(KEEP - 1)) await fs.rm(path.join(dir, f), { force: true });
    },
    async listBackups() {
      const out = [];
      for (const f of (await files()).slice(0, KEEP)) {
        try { const b = JSON.parse(await fs.readFile(path.join(dir, f), 'utf8')); out.push({ id: parseInt(f), label: b.label, at: b.at }); } catch { /* 壞檔略過 */ }
      }
      return out;
    },
    async loadBackup(id) {
      if (!Number.isInteger(id)) return null;
      try { return JSON.parse(await fs.readFile(path.join(dir, `${id}.json`), 'utf8')); } catch { return null; }
    },
  };
}

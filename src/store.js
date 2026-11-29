// 狀態儲存：有 DATABASE_URL 時存在 PostgreSQL（Render），否則存在 data/state.json（本機）。
import fs from 'node:fs/promises';
import path from 'node:path';

export async function createStore({ databaseUrl, file }) {
  if (databaseUrl) {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({
      connectionString: databaseUrl,
      // Render 內部連線（render.yaml 使用的 internal URL）不需要 SSL；外部網址則走一般 TLS 驗證。
      ssl: /\.render\.com/.test(databaseUrl) ? true : undefined,
    });
    await pool.query('create table if not exists app_state (id int primary key, data jsonb not null, updated_at timestamptz not null default now())');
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
    };
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  return {
    kind: 'file',
    async load() {
      try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return null; }
    },
    async save(data) {
      const tmp = `${file}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(data, null, 2));
      await fs.rename(tmp, file);
    },
  };
}

// One small interface over Postgres: db.query(sql, params) -> { rows }
// DATABASE_URL=memory:// uses PGlite, an in-process Postgres for tests and local work.
const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a Postgres address, or to memory:// to try the app locally.');
let db;
if (url === 'memory://') {
  const { PGlite } = await import('@electric-sql/pglite');
  db = new PGlite();
} else {
  const { default: pg } = await import('pg');
  db = new pg.Pool({ connectionString: url, max: 8 });
  db.on('error', e => console.error('database', e.message));
}
for (const sql of [
  `create table if not exists accounts (
    id bigint generated always as identity primary key,
    email text not null unique, pass text not null,
    created_at timestamptz not null default now(), last_seen timestamptz not null default now(),
    plan_until timestamptz, invite text not null unique,
    partner_of bigint unique references accounts(id) on delete set null)`,
  `create table if not exists sessions (token text primary key, account_id bigint not null references accounts(id) on delete cascade, expires timestamptz not null)`,
  `create table if not exists resets (token text primary key, account_id bigint not null references accounts(id) on delete cascade, expires timestamptz not null)`,
  `create table if not exists payments (
    reference text primary key, account_id bigint references accounts(id) on delete set null,
    plan text not null, amount integer not null, currency text not null, days integer not null,
    status text not null default 'pending', created_at timestamptz not null default now(), paid_at timestamptz)`,
  `create table if not exists relay_users (id text primary key, token text not null, created_at timestamptz not null default now())`,
  `create table if not exists relay_messages (to_id text not null references relay_users(id) on delete cascade, id text not null, env jsonb not null, at timestamptz not null default now(), primary key (to_id, id))`,
]) await db.query(sql);
export default db;

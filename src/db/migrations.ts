import { withTransaction, type Db } from "./pool.js";

export interface Migration {
  readonly id: string;
  readonly sql: string;
}

/** Applied in order, once each. Never edit a released migration; add one. */
export const MIGRATIONS: readonly Migration[] = [
  {
    id: "0001_cloud_foundation",
    sql: `
CREATE TABLE accounts (
  id text PRIMARY KEY,
  handle text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  key_prefix text NOT NULL UNIQUE,
  key_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE INDEX api_keys_key_hash_idx ON api_keys (key_hash);
CREATE INDEX api_keys_account_id_idx ON api_keys (account_id);

CREATE TABLE projects (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  name text NOT NULL,
  state jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX projects_account_id_idx ON projects (account_id, id);

CREATE TABLE generation_jobs (
  id text PRIMARY KEY,
  project_id text NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
  error text,
  artifact_object_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX generation_jobs_project_id_idx ON generation_jobs (project_id, created_at DESC);
CREATE INDEX generation_jobs_status_idx ON generation_jobs (status, created_at);
-- One pending job per project, and one running job per account.
CREATE UNIQUE INDEX generation_jobs_pending_project_idx
  ON generation_jobs (project_id) WHERE status IN ('queued', 'running');
CREATE UNIQUE INDEX generation_jobs_running_account_idx
  ON generation_jobs (account_id) WHERE status = 'running';
`,
  },
  {
    id: "0002_approval_secrets",
    sql: `
ALTER TABLE accounts
  ADD COLUMN approval_prefix text UNIQUE,
  ADD COLUMN approval_hash text,
  ADD CHECK ((approval_prefix IS NULL) = (approval_hash IS NULL));
`,
  },
];

const MIGRATION_LOCK = 4_242_001;

/** Applies pending migrations under an advisory lock; returns their ids. */
export const migrate = async (db: Db): Promise<string[]> =>
  withTransaction(db, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK]);
    await client.query(`
CREATE TABLE IF NOT EXISTS fdea_migrations (
  id text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
)`);
    const applied = new Set(
      (
        await client.query<{ id: string }>("SELECT id FROM fdea_migrations")
      ).rows.map((row) => row.id),
    );
    const pending = MIGRATIONS.filter(
      (migration) => !applied.has(migration.id),
    );
    for (const migration of pending) {
      await client.query(migration.sql);
      await client.query("INSERT INTO fdea_migrations (id) VALUES ($1)", [
        migration.id,
      ]);
    }
    return pending.map((migration) => migration.id);
  });

export const pendingMigrations = async (db: Db): Promise<string[]> => {
  const exists = await db.query<{ present: boolean }>(
    "SELECT to_regclass('fdea_migrations') IS NOT NULL AS present",
  );
  if (exists.rows[0]?.present !== true) {
    return MIGRATIONS.map((migration) => migration.id);
  }
  const applied = new Set(
    (await db.query<{ id: string }>("SELECT id FROM fdea_migrations")).rows.map(
      (row) => row.id,
    ),
  );
  return MIGRATIONS.filter((migration) => !applied.has(migration.id)).map(
    (migration) => migration.id,
  );
};

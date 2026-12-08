import { neon } from "@neondatabase/serverless";

type Query = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<Record<string, unknown>[]>;

const globalForDb = globalThis as unknown as { snippetSql?: Promise<Query> };

function databaseUrl() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is not set. Add the Neon connection string from the Vercel project.");
  }
  return url;
}

async function openDatabase() {
  const sql = neon(databaseUrl());
  await sql`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at BIGINT NOT NULL
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at BIGINT NOT NULL
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS snippets (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      shortcut TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      UNIQUE (user_id, shortcut)
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS settings (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      min_cpm INTEGER NOT NULL,
      max_cpm INTEGER NOT NULL,
      min_mistake_per_100 DOUBLE PRECISION NOT NULL,
      max_mistake_per_100 DOUBLE PRECISION NOT NULL,
      tab_size INTEGER NOT NULL,
      expand_trigger TEXT NOT NULL
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS agent_commands (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      action TEXT NOT NULL,
      snippet_id TEXT,
      body TEXT,
      created_at BIGINT NOT NULL
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS agent_status (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      last_seen BIGINT NOT NULL,
      focused BOOLEAN NOT NULL,
      field_kind TEXT NOT NULL,
      host TEXT NOT NULL,
      session_state TEXT NOT NULL,
      detail TEXT NOT NULL,
      progress_index INTEGER NOT NULL,
      progress_total INTEGER NOT NULL
    )
  `;
  await migrate(sql);
  return (async (strings, ...values) => sql(strings, ...values)) as Query;
}

// Postgres error codes that only mean "another cold start already did this".
const ALREADY_DONE = new Set(["42701", "42P07", "23505"]);

async function additive(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (!ALREADY_DONE.has(code)) throw error;
  }
}

// Schema changes for devices, per-device live control, expiring sessions and rate limits.
// Everything here is ADDITIVE so the code that is already deployed keeps working against the same
// database: new tables, new nullable/defaulted columns, new indexes. Nothing is dropped, renamed, or
// re-keyed. The original agent_status / agent_commands tables (keyed by user_id) are left alone.
async function migrate(sql: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>) {
  await additive(() => sql`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS type TEXT NOT NULL DEFAULT 'browser'`);
  await additive(() => sql`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS device_id TEXT`);
  // NULL means "created by older code": treated as created_at + 30 days.
  await additive(() => sql`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS expires_at BIGINT`);
  await additive(() => sql`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_used_at BIGINT`);
  await additive(() => sql`CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions (user_id)`);
  await additive(() => sql`CREATE INDEX IF NOT EXISTS sessions_user_device_idx ON sessions (user_id, device_id)`);
  await additive(() => sql`CREATE INDEX IF NOT EXISTS sessions_expires_at_idx ON sessions (expires_at)`);
  await additive(
    () => sql`
      CREATE TABLE IF NOT EXISTS devices (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        user_agent TEXT NOT NULL DEFAULT '',
        created_at BIGINT NOT NULL,
        last_seen BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, id)
      )
    `,
  );
  await additive(
    () => sql`
      CREATE TABLE IF NOT EXISTS agent_device_status (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id TEXT NOT NULL,
        last_seen BIGINT NOT NULL,
        focused BOOLEAN NOT NULL DEFAULT FALSE,
        field_kind TEXT NOT NULL DEFAULT '',
        host TEXT NOT NULL DEFAULT '',
        session_state TEXT NOT NULL DEFAULT 'idle',
        detail TEXT NOT NULL DEFAULT '',
        progress_index INTEGER NOT NULL DEFAULT 0,
        progress_total INTEGER NOT NULL DEFAULT 0,
        ack_seq BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, device_id)
      )
    `,
  );
  await additive(
    () => sql`
      CREATE TABLE IF NOT EXISTS agent_device_commands (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id TEXT NOT NULL,
        seq BIGINT NOT NULL,
        action TEXT NOT NULL,
        snippet_id TEXT,
        body TEXT,
        created_at BIGINT NOT NULL,
        PRIMARY KEY (user_id, device_id)
      )
    `,
  );
  await additive(
    () => sql`
      CREATE TABLE IF NOT EXISTS auth_attempts (
        key TEXT NOT NULL,
        attempted_at BIGINT NOT NULL
      )
    `,
  );
  await additive(() => sql`CREATE INDEX IF NOT EXISTS auth_attempts_key_idx ON auth_attempts (key, attempted_at)`);
  await additive(() => sql`CREATE INDEX IF NOT EXISTS auth_attempts_time_idx ON auth_attempts (attempted_at)`);
}

export async function sql() {
  if (!globalForDb.snippetSql) {
    globalForDb.snippetSql = openDatabase().catch((error: unknown) => {
      globalForDb.snippetSql = undefined;
      throw error;
    });
  }
  return globalForDb.snippetSql;
}

export function isUniqueConstraint(error: unknown) {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  const message = error instanceof Error ? error.message : "";
  return code === "23505" || message.includes("duplicate key") || message.includes("UNIQUE constraint failed");
}

export type UserRow = {
  id: string;
  email: string;
  password_hash: string;
  created_at: number;
};

export type SnippetRow = {
  id: string;
  user_id: string;
  name: string;
  shortcut: string;
  body: string;
  created_at: number;
  updated_at: number;
};

export type SettingsRow = {
  user_id: string;
  min_cpm: number;
  max_cpm: number;
  min_mistake_per_100: number;
  max_mistake_per_100: number;
  tab_size: number;
  expand_trigger: string;
};

export type CommandRow = {
  user_id: string;
  seq: number;
  action: string;
  snippet_id: string | null;
  body: string | null;
  created_at: number;
};

export type StatusRow = {
  user_id: string;
  last_seen: number;
  focused: boolean;
  field_kind: string;
  host: string;
  session_state: string;
  detail: string;
  progress_index: number;
  progress_total: number;
};

export type SessionKind = "browser" | "extension";

export type DeviceRow = {
  user_id: string;
  id: string;
  name: string;
  user_agent: string;
  created_at: number;
  last_seen: number;
};

export type DeviceStatusRow = StatusRow & { device_id: string; ack_seq: number };

export type DeviceCommandRow = CommandRow & { device_id: string };

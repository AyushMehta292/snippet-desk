import { sql, type SettingsRow, type SnippetRow } from "./db";
import { settingsFromRow, type Settings } from "./validators";

export type PublicSnippet = {
  id: string;
  name: string;
  shortcut: string;
  body: string;
  createdAt: number;
  updatedAt: number;
};

export function toPublicSnippet(row: SnippetRow): PublicSnippet {
  return {
    id: row.id,
    name: row.name,
    shortcut: row.shortcut,
    body: row.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listSnippets(userId: string) {
  const db = await sql();
  const rows = await db`
    SELECT id, user_id, name, shortcut, body, created_at, updated_at
    FROM snippets
    WHERE user_id = ${userId}
    ORDER BY updated_at DESC
  `;
  return (rows as SnippetRow[]).map(toPublicSnippet);
}

export async function getSettings(userId: string): Promise<Settings> {
  const db = await sql();
  const rows = await db`
    SELECT user_id, min_cpm, max_cpm, min_mistake_per_100, max_mistake_per_100, tab_size, expand_trigger
    FROM settings
    WHERE user_id = ${userId}
  `;
  return settingsFromRow(rows[0] as SettingsRow | undefined);
}

export async function readJson(request: Request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

// Changes whenever a snippet is added, edited or deleted. The extension sends it back on every sync,
// and the snippet bodies are only sent again when it differs.
export async function snippetsVersion(userId: string) {
  const db = await sql();
  const rows = (await db`
    SELECT COUNT(*)::int AS n, COALESCE(md5(string_agg(id || ':' || updated_at::text, ',' ORDER BY id)), '') AS digest
    FROM snippets
    WHERE user_id = ${userId}
  `) as { n: number; digest: string }[];
  return `${Number(rows[0]?.n) || 0}-${String(rows[0]?.digest || "").slice(0, 20)}`;
}

// Per-user limits, checked before a snippet is created or its body grows.
export const MAX_SNIPPETS_PER_USER = 500;
export const MAX_TOTAL_BODY_BYTES = 5 * 1024 * 1024;

export async function quotaError(userId: string, body: string, replacingId: string | null = null) {
  const db = await sql();
  const rows = (await db`
    SELECT COUNT(*)::int AS n, COALESCE(SUM(octet_length(body)), 0)::bigint AS bytes
    FROM snippets
    WHERE user_id = ${userId} AND (${replacingId}::text IS NULL OR id <> ${replacingId})
  `) as { n: number; bytes: number | string }[];
  const count = Number(rows[0]?.n) || 0;
  const bytes = Number(rows[0]?.bytes) || 0;
  if (!replacingId && count >= MAX_SNIPPETS_PER_USER) {
    return `You can keep up to ${MAX_SNIPPETS_PER_USER} snippets. Delete one to add another.`;
  }
  if (bytes + Buffer.byteLength(body, "utf8") > MAX_TOTAL_BODY_BYTES) {
    return "All your snippets together can hold up to 5 MB of text. Shorten or delete some snippets first.";
  }
  return null;
}

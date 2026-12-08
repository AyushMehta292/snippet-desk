import { sql } from "./db";

export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_MAX_FAILURES = 10;
// A looser cap per email across all IPs, against spread-out guessing.
export const LOGIN_MAX_FAILURES_PER_EMAIL = 50;
export const REGISTER_MAX_PER_IP = 10;

export function clientIp(request: Request) {
  const forwarded = request.headers.get("x-forwarded-for");
  const first = forwarded?.split(",")[0]?.trim();
  return (first || request.headers.get("x-real-ip") || "unknown").slice(0, 100);
}

// Returns how many ms to wait when `key` already has `max` attempts inside the window, else 0.
export async function retryAfterMs(key: string, max: number, windowMs = LOGIN_WINDOW_MS, now = Date.now()) {
  const db = await sql();
  const rows = (await db`
    SELECT COUNT(*)::int AS n, MIN(attempted_at) AS oldest
    FROM auth_attempts
    WHERE key = ${key} AND attempted_at > ${now - windowMs}
  `) as { n: number; oldest: number | null }[];
  const n = Number(rows[0]?.n) || 0;
  if (n < max) return 0;
  return Math.max(1000, Number(rows[0]?.oldest) + windowMs - now);
}

export async function recordAttempt(keys: string[], now = Date.now()) {
  const db = await sql();
  for (const key of keys) await db`INSERT INTO auth_attempts (key, attempted_at) VALUES (${key}, ${now})`;
  await db`DELETE FROM auth_attempts WHERE attempted_at < ${now - LOGIN_WINDOW_MS}`;
}

export async function clearAttempts(key: string) {
  const db = await sql();
  await db`DELETE FROM auth_attempts WHERE key = ${key}`;
}

export function tooManyAttempts(waitMs: number) {
  const minutes = Math.max(1, Math.ceil(waitMs / 60_000));
  return Response.json(
    { error: `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`, code: "rate_limited" },
    { status: 429, headers: { "Retry-After": String(Math.ceil(waitMs / 1000)) } },
  );
}

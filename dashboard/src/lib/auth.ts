import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { cookies } from "next/headers";
import { sql, type SessionKind, type UserRow } from "./db";

const scrypt = promisify(scryptCallback) as (password: string, salt: string, keylen: number) => Promise<Buffer>;

export const SESSION_COOKIE = "session";
const DAY_MS = 24 * 60 * 60 * 1000;
export const SESSION_TTL_MS = 30 * DAY_MS;
// Sliding expiry is written at most this often per session, so every request doesn't cost a write.
export const SESSION_SLIDE_EVERY_MS = 60 * 60 * 1000;

export async function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  const hash = (await scrypt(password, salt, 32)).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

// Used for unknown emails so a failed login costs the same scrypt work whether or not the account exists.
const DUMMY_HASH = `scrypt$${"0".repeat(32)}$${"0".repeat(64)}`;

export async function verifyPassword(password: string, stored: string | null | undefined) {
  const [scheme, salt, hash] = (stored || DUMMY_HASH).split("$");
  if (scheme !== "scrypt" || !salt || !hash) {
    await scrypt(password, "0".repeat(32), 32);
    return false;
  }
  const actual = await scrypt(password, salt, 32);
  const expected = Buffer.from(hash, "hex");
  if (!stored || actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export async function createSession(
  userId: string,
  options: { type?: SessionKind; deviceId?: string | null } = {},
) {
  const token = randomBytes(32).toString("base64url");
  const tokenHash = hashToken(token);
  const now = Date.now();
  const db = await sql();
  await db`
    INSERT INTO sessions (token_hash, user_id, created_at, type, device_id, expires_at, last_used_at)
    VALUES (${tokenHash}, ${userId}, ${now}, ${options.type || "browser"}, ${options.deviceId || null}, ${now + SESSION_TTL_MS}, ${now})
  `;
  void pruneExpiredSessions(now).catch(() => {});
  return token;
}

// Sessions written by older code have no expires_at; they expire 30 days after creation.
export async function pruneExpiredSessions(now = Date.now()) {
  const db = await sql();
  await db`DELETE FROM sessions WHERE COALESCE(expires_at, created_at + ${SESSION_TTL_MS}) < ${now}`;
}

export async function setSessionCookie(token: string) {
  const jar = await cookies();
  jar.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_TTL_MS / 1000,
  });
}

export async function clearSessionCookie() {
  const jar = await cookies();
  jar.delete(SESSION_COOKIE);
}

export type SessionInfo = {
  tokenHash: string;
  type: SessionKind;
  deviceId: string | null;
  createdAt: number;
  expiresAt: number;
};

export type AuthedUser = UserRow & { session: SessionInfo };

type SessionJoinRow = UserRow & {
  token_hash: string;
  session_type: string | null;
  device_id: string | null;
  session_created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
};

export async function userForToken(token: string | undefined | null, now = Date.now()): Promise<AuthedUser | null> {
  if (!token) return null;
  const tokenHash = hashToken(token);
  const db = await sql();
  const rows = await db`
    SELECT users.id, users.email, users.password_hash, users.created_at,
           sessions.token_hash, sessions.type AS session_type, sessions.device_id,
           sessions.created_at AS session_created_at, sessions.expires_at, sessions.last_used_at
    FROM sessions JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ${tokenHash}
  `;
  const row = rows[0] as SessionJoinRow | undefined;
  if (!row) return null;
  const createdAt = Number(row.session_created_at) || 0;
  const expiresAt = row.expires_at == null ? createdAt + SESSION_TTL_MS : Number(row.expires_at);
  if (expiresAt <= now) {
    await db`DELETE FROM sessions WHERE token_hash = ${tokenHash}`;
    return null;
  }
  let slidTo = expiresAt;
  const lastUsed = row.last_used_at == null ? 0 : Number(row.last_used_at);
  if (now - lastUsed >= SESSION_SLIDE_EVERY_MS) {
    slidTo = now + SESSION_TTL_MS;
    await db`UPDATE sessions SET expires_at = ${slidTo}, last_used_at = ${now} WHERE token_hash = ${tokenHash}`;
  }
  return {
    id: row.id,
    email: row.email,
    password_hash: row.password_hash,
    created_at: row.created_at,
    session: {
      tokenHash,
      type: row.session_type === "extension" ? "extension" : "browser",
      deviceId: row.device_id || null,
      createdAt,
      expiresAt: slidTo,
    },
  };
}

export async function deleteToken(token: string | undefined | null) {
  if (!token) return;
  const db = await sql();
  await db`DELETE FROM sessions WHERE token_hash = ${hashToken(token)}`;
}

export async function deleteAllSessions(userId: string) {
  const db = await sql();
  await db`DELETE FROM sessions WHERE user_id = ${userId}`;
}

export async function getCurrentUser() {
  const jar = await cookies();
  return userForToken(jar.get(SESSION_COOKIE)?.value);
}

export async function getUserFromRequest(request: Request) {
  const header = request.headers.get("authorization");
  if (header?.toLowerCase().startsWith("bearer ")) {
    return userForToken(header.slice(7).trim());
  }
  return getCurrentUser();
}

export function bearerToken(request: Request) {
  const header = request.headers.get("authorization");
  if (!header?.toLowerCase().startsWith("bearer ")) return null;
  return header.slice(7).trim();
}

export function guardOrigin(request: Request) {
  const origin = request.headers.get("origin");
  if (!origin || origin.startsWith("chrome-extension://")) return null;
  const host = request.headers.get("host");
  if (!host) return null;
  let originHost = "";
  try {
    originHost = new URL(origin).host;
  } catch {
    return Response.json({ error: "Cross-origin request blocked." }, { status: 403 });
  }
  if (originHost !== host) {
    return Response.json({ error: "Cross-origin request blocked." }, { status: 403 });
  }
  return null;
}

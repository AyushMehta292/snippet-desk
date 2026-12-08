import { randomUUID } from "node:crypto";
import { createSession, guardOrigin, hashPassword, setSessionCookie } from "@/lib/auth";
import { isUniqueConstraint, sql } from "@/lib/db";
import { clientIp, recordAttempt, REGISTER_MAX_PER_IP, retryAfterMs, tooManyAttempts } from "@/lib/rate-limit";
import { readJson } from "@/lib/snippets";
import { withJsonErrors } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withJsonErrors(async (request: Request) => {
  const blocked = guardOrigin(request);
  if (blocked) return blocked;
  const body = await readJson(request);
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body?.password === "string" ? body.password : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) {
    return Response.json({ error: "Enter a valid email address." }, { status: 400 });
  }
  if (password.length < 8 || password.length > 200) {
    return Response.json({ error: "Password must be at least 8 characters." }, { status: 400 });
  }
  const ipKey = `register:${clientIp(request)}`;
  const wait = await retryAfterMs(ipKey, REGISTER_MAX_PER_IP);
  if (wait > 0) return tooManyAttempts(wait);
  await recordAttempt([ipKey]);
  const db = await sql();
  const existing = await db`SELECT id FROM users WHERE email = ${email}`;
  if (existing.length > 0) return Response.json({ error: "An account with that email already exists." }, { status: 409 });

  const id = randomUUID();
  try {
    await db`INSERT INTO users (id, email, password_hash, created_at) VALUES (${id}, ${email}, ${await hashPassword(password)}, ${Date.now()})`;
  } catch (error) {
    if (isUniqueConstraint(error)) {
      return Response.json({ error: "An account with that email already exists." }, { status: 409 });
    }
    throw error;
  }
  const token = await createSession(id, { type: "browser" });
  await setSessionCookie(token);
  return Response.json({ token, user: { id, email } });
});

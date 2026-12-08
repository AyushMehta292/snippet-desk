import { createSession, guardOrigin, setSessionCookie, verifyPassword } from "@/lib/auth";
import { withJsonErrors } from "@/lib/api";
import { sql, type UserRow } from "@/lib/db";
import { parseDeviceId, parseDeviceName } from "@/lib/devices";
import {
  clearAttempts,
  clientIp,
  LOGIN_MAX_FAILURES,
  LOGIN_MAX_FAILURES_PER_EMAIL,
  recordAttempt,
  retryAfterMs,
  tooManyAttempts,
} from "@/lib/rate-limit";
import { readJson } from "@/lib/snippets";
import { cleanText } from "@/lib/validators";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withJsonErrors(async (request: Request) => {
  const blocked = guardOrigin(request);
  if (blocked) return blocked;
  const body = await readJson(request);
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase().slice(0, 200) : "";
  const password = typeof body?.password === "string" ? body.password.slice(0, 200) : "";
  const isExtension = body?.client === "extension";
  const deviceId = isExtension ? parseDeviceId(body?.deviceId) : null;
  if (isExtension && !deviceId) {
    return Response.json({ error: "This extension version is missing a device id. Reload the extension." }, { status: 400 });
  }

  const ipKey = `login:${clientIp(request)}:${email}`;
  const emailKey = `login-email:${email}`;
  const wait = Math.max(
    await retryAfterMs(ipKey, LOGIN_MAX_FAILURES),
    await retryAfterMs(emailKey, LOGIN_MAX_FAILURES_PER_EMAIL),
  );
  if (wait > 0) return tooManyAttempts(wait);

  const db = await sql();
  const users = await db`SELECT id, email, password_hash, created_at FROM users WHERE email = ${email}`;
  const user = users[0] as UserRow | undefined;
  // verifyPassword runs scrypt even when the account doesn't exist, so timing doesn't reveal accounts.
  const ok = await verifyPassword(password, user?.password_hash);
  if (!user || !ok) {
    await recordAttempt([ipKey, emailKey]);
    return Response.json({ error: "Email or password is incorrect." }, { status: 401 });
  }
  await clearAttempts(ipKey);

  if (isExtension && deviceId) {
    const now = Date.now();
    const name = parseDeviceName(body?.deviceName);
    const userAgent = cleanText(request.headers.get("user-agent"), 300);
    // One session per device: signing in again replaces the old one. A fresh command slot starts at seq 1.
    await db`DELETE FROM sessions WHERE user_id = ${user.id} AND device_id = ${deviceId}`;
    await db`DELETE FROM agent_device_commands WHERE user_id = ${user.id} AND device_id = ${deviceId}`;
    await db`
      INSERT INTO devices (user_id, id, name, user_agent, created_at, last_seen)
      VALUES (${user.id}, ${deviceId}, ${name}, ${userAgent}, ${now}, ${now})
      ON CONFLICT (user_id, id) DO UPDATE SET user_agent = excluded.user_agent, last_seen = excluded.last_seen
    `;
    const token = await createSession(user.id, { type: "extension", deviceId });
    // No cookie: an extension sign-in must not sign the browser's dashboard tab in or out.
    return Response.json({ token, user: { id: user.id, email: user.email }, deviceId });
  }

  const token = await createSession(user.id, { type: "browser" });
  await setSessionCookie(token);
  return Response.json({ token, user: { id: user.id, email: user.email } });
});

import { bearerToken, clearSessionCookie, guardOrigin, hashToken, SESSION_COOKIE } from "@/lib/auth";
import { cookies } from "next/headers";
import { withJsonErrors } from "@/lib/api";
import { sql } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Ends one session. For an extension session, its device's live status is cleared too, so the
// dashboard stops showing it as online straight away.
async function endSession(token: string | undefined | null) {
  if (!token) return;
  const db = await sql();
  const rows = (await db`
    DELETE FROM sessions WHERE token_hash = ${hashToken(token)} RETURNING user_id, device_id
  `) as { user_id: string; device_id: string | null }[];
  const ended = rows[0];
  if (ended?.device_id) {
    await db`DELETE FROM agent_device_status WHERE user_id = ${ended.user_id} AND device_id = ${ended.device_id}`;
    await db`DELETE FROM agent_device_commands WHERE user_id = ${ended.user_id} AND device_id = ${ended.device_id}`;
  }
}

export const POST = withJsonErrors(async (request: Request) => {
  const blocked = guardOrigin(request);
  if (blocked) return blocked;
  const token = bearerToken(request);
  if (token) {
    await endSession(token);
    return Response.json({ ok: true });
  }
  const jar = await cookies();
  await endSession(jar.get(SESSION_COOKIE)?.value);
  await clearSessionCookie();
  return Response.json({ ok: true });
});

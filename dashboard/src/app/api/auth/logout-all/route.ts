import { clearSessionCookie, deleteAllSessions, getUserFromRequest, guardOrigin } from "@/lib/auth";
import { withJsonErrors } from "@/lib/api";
import { sql } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Ends every session of this account: all browsers and every extension. Extensions sign out on their next sync.
export const POST = withJsonErrors(async (request: Request) => {
  const blocked = guardOrigin(request);
  if (blocked) return blocked;
  const user = await getUserFromRequest(request);
  if (!user) return Response.json({ error: "Sign in required." }, { status: 401 });
  await deleteAllSessions(user.id);
  const db = await sql();
  await db`DELETE FROM agent_device_commands WHERE user_id = ${user.id}`;
  await db`DELETE FROM agent_device_status WHERE user_id = ${user.id}`;
  await clearSessionCookie();
  return Response.json({ ok: true });
});

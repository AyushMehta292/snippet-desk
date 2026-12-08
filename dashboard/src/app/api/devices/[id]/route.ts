import { getUserFromRequest, guardOrigin } from "@/lib/auth";
import { withJsonErrors } from "@/lib/api";
import { sql } from "@/lib/db";
import { parseDeviceName, revokeDevice } from "@/lib/devices";
import { readJson } from "@/lib/snippets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

export const PATCH = withJsonErrors(async (request: Request, context: Context) => {
  const blocked = guardOrigin(request);
  if (blocked) return blocked;
  const user = await getUserFromRequest(request);
  if (!user) return Response.json({ error: "Sign in required." }, { status: 401 });
  const { id } = await context.params;
  const body = await readJson(request);
  const name = parseDeviceName(body?.name, "");
  if (!name) return Response.json({ error: "Give the device a name up to 80 characters." }, { status: 400 });
  const db = await sql();
  const rows = await db`UPDATE devices SET name = ${name} WHERE user_id = ${user.id} AND id = ${id} RETURNING id, name`;
  if (rows.length === 0) return Response.json({ error: "Device not found." }, { status: 404 });
  return Response.json({ device: rows[0] });
});

// Revoke: the device's session is deleted, so its extension signs out (and wipes its data) on the next sync.
export const DELETE = withJsonErrors(async (request: Request, context: Context) => {
  const blocked = guardOrigin(request);
  if (blocked) return blocked;
  const user = await getUserFromRequest(request);
  if (!user) return Response.json({ error: "Sign in required." }, { status: 401 });
  const { id } = await context.params;
  const removed = await revokeDevice(user.id, id);
  if (!removed) return Response.json({ error: "Device not found." }, { status: 404 });
  return Response.json({ ok: true });
});

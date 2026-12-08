import { getUserFromRequest, guardOrigin } from "@/lib/auth";
import { withJsonErrors } from "@/lib/api";
import { sql, type DeviceCommandRow, type SnippetRow } from "@/lib/db";
import { listDevices, pickDevice } from "@/lib/devices";
import { readJson } from "@/lib/snippets";
import { parseTypingBody } from "@/lib/validators";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ACTIONS = new Set(["start", "pause", "resume", "stop"]);

export const POST = withJsonErrors(async (request: Request) => {
  const blocked = guardOrigin(request);
  if (blocked) return blocked;
  const user = await getUserFromRequest(request);
  if (!user) return Response.json({ error: "Sign in required." }, { status: 401 });
  const body = await readJson(request);
  const action = typeof body?.action === "string" ? body.action : "";
  if (!ACTIONS.has(action)) return Response.json({ error: "Unknown control." }, { status: 400 });

  let snippetId: string | null = null;
  let snippetBody: string | null = null;
  if (action === "start") {
    const id = typeof body?.snippetId === "string" ? body.snippetId : "";
    const hasText = body?.body !== undefined && body?.body !== null;
    if (hasText) {
      // Text sent with the command (for example unsaved edits) is typed instead of the saved copy.
      const parsed = parseTypingBody(body?.body);
      if ("error" in parsed) return Response.json({ error: parsed.error }, { status: 400 });
      snippetBody = parsed.value;
    }
    if (id || !hasText) {
      const db = await sql();
      const found = await db`
        SELECT id, user_id, name, shortcut, body, created_at, updated_at
        FROM snippets
        WHERE id = ${id} AND user_id = ${user.id}
      `;
      const snippet = found[0] as SnippetRow | undefined;
      if (!snippet) return Response.json({ error: "Choose a snippet first." }, { status: 404 });
      snippetId = snippet.id;
      if (snippetBody === null) snippetBody = snippet.body;
    }
  }

  // Commands go to one device: the one the user picked, or the most recently active online device.
  const devices = await listDevices(user.id);
  const wanted = typeof body?.deviceId === "string" ? body.deviceId : null;
  if (wanted && !devices.some((device) => device.id === wanted)) {
    return Response.json({ error: "That device is no longer signed in. Pick another device.", code: "device_gone" }, { status: 404 });
  }
  const device = pickDevice(devices, wanted);
  if (!device || !device.online) {
    return Response.json(
      {
        error: device
          ? `${device.name} is not connected. Open Chrome there, click into a page, and try again.`
          : "Extension not connected. Open Chrome with the Snippet Desk extension signed in to this account, then try again.",
        code: "extension_offline",
        deviceId: device?.id || null,
      },
      { status: 409 },
    );
  }

  const db = await sql();
  const createdAt = Date.now();
  await db`
    INSERT INTO agent_device_commands (user_id, device_id, seq, action, snippet_id, body, created_at)
    VALUES (${user.id}, ${device.id}, 1, ${action}, ${snippetId}, ${snippetBody}, ${createdAt})
    ON CONFLICT (user_id, device_id) DO UPDATE SET
      seq = agent_device_commands.seq + 1,
      action = excluded.action,
      snippet_id = excluded.snippet_id,
      body = excluded.body,
      created_at = excluded.created_at
  `;
  const commands = await db`
    SELECT seq, action, created_at FROM agent_device_commands WHERE user_id = ${user.id} AND device_id = ${device.id}
  `;
  const command = commands[0] as Pick<DeviceCommandRow, "seq" | "action" | "created_at">;
  return Response.json({
    seq: Number(command.seq) || 0,
    action: command.action,
    deviceId: device.id,
    deviceName: device.name,
    createdAt: Number(command.created_at) || createdAt,
    length: action === "start" && snippetBody ? snippetBody.length : 0,
  });
});

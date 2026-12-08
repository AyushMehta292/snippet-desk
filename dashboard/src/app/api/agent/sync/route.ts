import { getUserFromRequest, guardOrigin } from "@/lib/auth";
import { withJsonErrors } from "@/lib/api";
import { sql, type DeviceCommandRow } from "@/lib/db";
import { COMMAND_TTL_MS, deviceForSession } from "@/lib/devices";
import { getSettings, listSnippets, readJson, snippetsVersion } from "@/lib/snippets";
import { cleanText, clampInt } from "@/lib/validators";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type StatusInput = {
  focused?: unknown;
  fieldKind?: unknown;
  host?: unknown;
  sessionState?: unknown;
  detail?: unknown;
  progressIndex?: unknown;
  progressTotal?: unknown;
};

export const POST = withJsonErrors(async (request: Request) => {
  const blocked = guardOrigin(request);
  if (blocked) return blocked;
  const user = await getUserFromRequest(request);
  if (!user) return Response.json({ error: "Sign in required." }, { status: 401 });
  const body = await readJson(request);
  // The extension only moves lastSeq forward once it has handed a command to the page, so it is the ack.
  const lastSeq = clampInt(body?.lastSeq, 0, Number.MAX_SAFE_INTEGER, 0);
  const status = (body?.status && typeof body.status === "object" ? body.status : {}) as StatusInput;
  const knownVersion = typeof body?.snippetsVersion === "string" ? body.snippetsVersion.slice(0, 80) : "";
  const now = Date.now();
  const fieldKind = cleanText(status.fieldKind, 40);
  const host = cleanText(status.host, 200);
  const detail = cleanText(status.detail, 300);
  const sessionState = cleanText(status.sessionState, 40, "idle");
  // agent_device_status stores these in INTEGER columns (max 2,147,483,647).
  const progressIndex = clampInt(status.progressIndex, 0, 1_000_000_000, 0);
  const progressTotal = clampInt(status.progressTotal, 0, 1_000_000_000, 0);

  // The device comes from the session, never from the request body, so one device can't speak for another.
  const deviceId = await deviceForSession(user);

  const db = await sql();
  await db`
    INSERT INTO agent_device_status (
      user_id, device_id, last_seen, focused, field_kind, host, session_state, detail, progress_index, progress_total, ack_seq
    ) VALUES (
      ${user.id}, ${deviceId}, ${now}, ${Boolean(status.focused)}, ${fieldKind}, ${host}, ${sessionState}, ${detail},
      ${progressIndex}, ${progressTotal}, ${lastSeq}
    )
    ON CONFLICT (user_id, device_id) DO UPDATE SET
      last_seen = excluded.last_seen,
      focused = excluded.focused,
      field_kind = excluded.field_kind,
      host = excluded.host,
      session_state = excluded.session_state,
      detail = excluded.detail,
      progress_index = excluded.progress_index,
      progress_total = excluded.progress_total,
      ack_seq = excluded.ack_seq
  `;

  const commands = await db`
    SELECT user_id, device_id, seq, action, snippet_id, body, created_at
    FROM agent_device_commands
    WHERE user_id = ${user.id} AND device_id = ${deviceId}
  `;
  const command = commands[0] as DeviceCommandRow | undefined;
  const fresh = Boolean(command && now - Number(command.created_at) < COMMAND_TTL_MS);
  const seq = Number(command?.seq) || 0;

  const version = await snippetsVersion(user.id);
  const unchanged = knownVersion !== "" && knownVersion === version;

  return Response.json({
    seq,
    command:
      command && fresh && lastSeq < seq
        ? // `id` is unique per command, even when the sequence restarts after a device is revoked and added again.
          { id: `${deviceId}:${seq}:${Number(command.created_at)}`, seq, deviceId: command.device_id, action: command.action, snippetId: command.snippet_id, body: command.body }
        : null,
    // Bodies are only sent when they changed since the version the extension already has.
    ...(unchanged ? { snippetsUnchanged: true } : { snippets: await listSnippets(user.id) }),
    snippetsVersion: version,
    settings: await getSettings(user.id),
    deviceId,
    userId: user.id,
  });
});

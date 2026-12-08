import { getUserFromRequest } from "@/lib/auth";
import { withJsonErrors } from "@/lib/api";
import { sql, type DeviceCommandRow } from "@/lib/db";
import { COMMAND_TTL_MS, deviceStatus, isOnline, listDevices, pickDevice } from "@/lib/devices";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Live status of one device (?deviceId=, else the default device), the device list for the picker,
// and whether the last command sent to that device was delivered, is still pending, or expired.
export const GET = withJsonErrors(async (request: Request) => {
  const user = await getUserFromRequest(request);
  if (!user) return Response.json({ error: "Sign in required." }, { status: 401 });
  const now = Date.now();
  const wanted = new URL(request.url).searchParams.get("deviceId");
  const devices = await listDevices(user.id, now);
  const device = pickDevice(devices, wanted);
  const row = device ? await deviceStatus(user.id, device.id) : undefined;
  const lastSeen = Number(row?.last_seen) || 0;

  let lastCommand: null | {
    seq: number;
    action: string;
    createdAt: number;
    state: "delivered" | "pending" | "expired";
  } = null;
  if (device) {
    const db = await sql();
    const rows = await db`
      SELECT seq, action, created_at FROM agent_device_commands WHERE user_id = ${user.id} AND device_id = ${device.id}
    `;
    const command = rows[0] as Pick<DeviceCommandRow, "seq" | "action" | "created_at"> | undefined;
    if (command) {
      const seq = Number(command.seq) || 0;
      const createdAt = Number(command.created_at) || 0;
      const acked = Number(row?.ack_seq) >= seq;
      lastCommand = {
        seq,
        action: command.action,
        createdAt,
        state: acked ? "delivered" : now - createdAt >= COMMAND_TTL_MS ? "expired" : "pending",
      };
    }
  }

  return Response.json({
    online: Boolean(row && isOnline(lastSeen, now)),
    focused: Boolean(row?.focused),
    fieldKind: row?.field_kind || "",
    host: row?.host || "",
    sessionState: row?.session_state || "idle",
    detail: row?.detail || "",
    progressIndex: Number(row?.progress_index) || 0,
    progressTotal: Number(row?.progress_total) || 0,
    lastSeen,
    now,
    deviceId: device?.id || null,
    deviceName: device?.name || "",
    devices,
    lastCommand,
    email: user.email,
  });
});

import { sql, type DeviceRow, type DeviceStatusRow } from "./db";
import type { AuthedUser } from "./auth";
import { cleanText } from "./validators";

import { COMMAND_TTL_MS, EXTENSION_ONLINE_WINDOW_MS, isExtensionOnline } from "./agent-status";

export { COMMAND_TTL_MS };
export const DEVICE_ONLINE_WINDOW_MS = EXTENSION_ONLINE_WINDOW_MS;

export function isOnline(lastSeen: number, now = Date.now()) {
  return isExtensionOnline(lastSeen, now);
}

const DEVICE_ID = /^[A-Za-z0-9_-]{8,64}$/;

export function parseDeviceId(value: unknown) {
  return typeof value === "string" && DEVICE_ID.test(value) ? value : null;
}

export function parseDeviceName(value: unknown, fallback = "Browser extension") {
  const name = cleanText(value, 80).replace(/\s+/g, " ").trim();
  return name || fallback;
}

// Sessions created before devices existed (older extension builds) get a stable id derived from the token.
export function legacyDeviceId(tokenHash: string) {
  return `legacy-${tokenHash.slice(0, 16)}`;
}

// The device a bearer-token request speaks for. Extension sessions are bound to one device at login.
export async function deviceForSession(user: AuthedUser) {
  if (user.session.deviceId) return user.session.deviceId;
  const id = legacyDeviceId(user.session.tokenHash);
  const db = await sql();
  await db`UPDATE sessions SET device_id = ${id} WHERE token_hash = ${user.session.tokenHash} AND device_id IS NULL`;
  await db`
    INSERT INTO devices (user_id, id, name, user_agent, created_at, last_seen)
    VALUES (${user.id}, ${id}, ${"Older extension version"}, ${""}, ${Date.now()}, ${0})
    ON CONFLICT (user_id, id) DO NOTHING
  `;
  return id;
}

export type PublicDevice = {
  id: string;
  name: string;
  createdAt: number;
  lastSeen: number;
  online: boolean;
  host: string;
  sessionState: string;
};

// Devices that still have a live session. Revoked or signed-out devices drop off the list.
export async function listDevices(userId: string, now = Date.now()): Promise<PublicDevice[]> {
  const db = await sql();
  const rows = (await db`
    SELECT d.id, d.name, d.created_at, d.last_seen,
           s.last_seen AS status_seen, s.host, s.session_state
    FROM devices d
    LEFT JOIN agent_device_status s ON s.user_id = d.user_id AND s.device_id = d.id
    WHERE d.user_id = ${userId}
      AND EXISTS (
        SELECT 1 FROM sessions x
        WHERE x.user_id = d.user_id AND x.device_id = d.id
          AND COALESCE(x.expires_at, x.created_at + ${30 * 24 * 60 * 60 * 1000}) > ${now}
      )
  `) as (Pick<DeviceRow, "id" | "name" | "created_at" | "last_seen"> & {
    status_seen: number | null;
    host: string | null;
    session_state: string | null;
  })[];
  return rows
    .map((row) => {
      // Only a sync from the extension counts as "online"; the device row's time (sign-in) is just "last seen".
      const statusSeen = Number(row.status_seen) || 0;
      const lastSeen = Math.max(Number(row.last_seen) || 0, statusSeen);
      return {
        id: row.id,
        name: row.name,
        createdAt: Number(row.created_at) || 0,
        lastSeen,
        online: isOnline(statusSeen, now),
        host: row.host || "",
        sessionState: row.session_state || "idle",
      };
    })
    .sort((a, b) => b.lastSeen - a.lastSeen);
}

// Explicit choice if it is one of the user's devices, otherwise the most recently active online device,
// otherwise the most recently seen one.
export function pickDevice(devices: PublicDevice[], wanted?: string | null) {
  if (wanted) {
    const found = devices.find((device) => device.id === wanted);
    if (found) return found;
  }
  return devices.find((device) => device.online) || devices[0] || null;
}

export async function deviceStatus(userId: string, deviceId: string) {
  const db = await sql();
  const rows = await db`
    SELECT user_id, device_id, last_seen, focused, field_kind, host, session_state, detail,
           progress_index, progress_total, ack_seq
    FROM agent_device_status
    WHERE user_id = ${userId} AND device_id = ${deviceId}
  `;
  return rows[0] as DeviceStatusRow | undefined;
}

// Ends the device's sessions and forgets its live state. Its extension signs out on the next sync.
export async function revokeDevice(userId: string, deviceId: string) {
  const db = await sql();
  const sessions = await db`DELETE FROM sessions WHERE user_id = ${userId} AND device_id = ${deviceId} RETURNING token_hash`;
  await db`DELETE FROM agent_device_commands WHERE user_id = ${userId} AND device_id = ${deviceId}`;
  await db`DELETE FROM agent_device_status WHERE user_id = ${userId} AND device_id = ${deviceId}`;
  const devices = await db`DELETE FROM devices WHERE user_id = ${userId} AND id = ${deviceId} RETURNING id`;
  return devices.length > 0 || sessions.length > 0;
}

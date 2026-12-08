// The extension syncs about every 400 ms, so a gap this long means it is closed, signed out, or asleep.
export const EXTENSION_ONLINE_WINDOW_MS = 2500;

// Commands older than this are ignored by /api/agent/sync, so the extension never runs them.
export const COMMAND_TTL_MS = 15_000;

export function isExtensionOnline(lastSeen: number, now = Date.now()) {
  return lastSeen > 0 && now - lastSeen < EXTENSION_ONLINE_WINDOW_MS;
}

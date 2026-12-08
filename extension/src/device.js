// Stable identity for this browser install. The id survives sign-out so the dashboard can tell devices
// apart and revoke them one by one; it carries nothing about the account.

const OS_NAMES = [
  [/windows/i, "Windows"],
  [/mac ?os|macintosh|mac os x/i, "macOS"],
  [/cros|chrome ?os/i, "ChromeOS"],
  [/android/i, "Android"],
  [/linux/i, "Linux"],
];

const BROWSER_NAMES = [
  ["Microsoft Edge", "Edge"],
  ["Brave", "Brave"],
  ["Opera", "Opera"],
  ["Vivaldi", "Vivaldi"],
  ["Google Chrome", "Chrome"],
  ["Chromium", "Chromium"],
];

export function deviceNameFrom(uaData, userAgent = "") {
  const brands = Array.isArray(uaData?.brands) ? uaData.brands.map((b) => String(b?.brand || "")) : [];
  let browser = "";
  for (const [brand, name] of BROWSER_NAMES) {
    if (brands.includes(brand)) {
      browser = name;
      break;
    }
  }
  if (!browser) {
    if (/Edg\//.test(userAgent)) browser = "Edge";
    else if (/OPR\//.test(userAgent)) browser = "Opera";
    else if (/Chrome\//.test(userAgent)) browser = "Chrome";
    else browser = "Browser";
  }
  const platform = String(uaData?.platform || "") || userAgent;
  let os = "";
  for (const [pattern, name] of OS_NAMES) {
    if (pattern.test(platform)) {
      os = name;
      break;
    }
  }
  return os ? `${browser} on ${os}` : browser;
}

function newDeviceId() {
  if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

const DEVICE_ID = /^[A-Za-z0-9_-]{8,64}$/;

// Reads the install's device id, creating and saving one the first time.
export async function ensureDevice(storage, nav = globalThis.navigator) {
  const stored = await storage.get(["deviceId", "deviceName"]);
  let deviceId = typeof stored.deviceId === "string" && DEVICE_ID.test(stored.deviceId) ? stored.deviceId : "";
  const deviceName = stored.deviceName || deviceNameFrom(nav?.userAgentData, nav?.userAgent || "");
  if (!deviceId) {
    deviceId = newDeviceId();
    await storage.set({ deviceId, deviceName });
  } else if (!stored.deviceName) {
    await storage.set({ deviceName });
  }
  return { deviceId, deviceName };
}

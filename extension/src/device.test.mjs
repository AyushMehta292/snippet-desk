import assert from "node:assert/strict";
import test from "node:test";
import { deviceNameFrom, ensureDevice } from "./device.js";

test("device names come from client hints, then the user agent", () => {
  assert.equal(deviceNameFrom({ brands: [{ brand: "Google Chrome" }], platform: "macOS" }), "Chrome on macOS");
  assert.equal(deviceNameFrom({ brands: [{ brand: "Microsoft Edge" }, { brand: "Chromium" }], platform: "Windows" }), "Edge on Windows");
  assert.equal(deviceNameFrom({ brands: [{ brand: "Brave" }], platform: "Linux" }), "Brave on Linux");
  assert.equal(
    deviceNameFrom(undefined, "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 Chrome/120.0 Safari/537.36"),
    "Chrome on ChromeOS",
  );
  assert.equal(
    deviceNameFrom(undefined, "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/120.0 Safari/537.36 Edg/120.0"),
    "Edge on Windows",
  );
  assert.equal(deviceNameFrom(undefined, ""), "Browser");
});

test("ensureDevice creates an id once and keeps it", async () => {
  const store = {};
  const storage = {
    get: async (keys) => Object.fromEntries(keys.filter((k) => k in store).map((k) => [k, store[k]])),
    set: async (v) => Object.assign(store, v),
  };
  const nav = { userAgentData: { brands: [{ brand: "Google Chrome" }], platform: "macOS" }, userAgent: "" };
  const first = await ensureDevice(storage, nav);
  const second = await ensureDevice(storage, nav);
  assert.equal(first.deviceId, second.deviceId);
  assert.equal(first.deviceName, "Chrome on macOS");
  assert.equal(store.deviceId, first.deviceId);
});

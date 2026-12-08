import { commandTarget, normalizeFrame, sameFrame, shouldReplaceLive, toggleAction } from "./control-logic.js";
import { DEFAULT_SETTINGS } from "./defaults.js";
import { ensureDevice } from "./device.js";

const DEFAULT_BASE = "https://snippet-desk.vercel.app";

let token = null;
let baseUrl = DEFAULT_BASE;
let email = "";
// The signed-in account's id. Per-account keys in storage are namespaced with it ("u:<id>:...").
let userId = "";
let deviceId = "";
let deviceName = "";
let lastSeq = 0;
let lastFocus = null;
let activeFrame = null;
let lastBody = "";
// Snippet bodies live only in memory. snippetsVersion lets the server skip resending them when unchanged.
let snippets = [];
let snippetsVersion = "";
let notice = "";
let live = idleLive();
// Bumped every time the signed-in account changes (login, logout, 401). Work that started under an
// older epoch (a sync in flight, a delayed command) must not write anything back into the new state.
let accountEpoch = 0;

function idleLive() {
  return { sessionState: "idle", detail: "", progressIndex: 0, progressTotal: 0 };
}

// Storage keys that hold one account's data. Always wiped when the account changes.
// "lastBody" and "lastSeq" are the un-namespaced keys older versions used.
const ACCOUNT_LOCAL_KEYS = ["lastBody", "lastSeq", "userId"];
const ACCOUNT_SESSION_KEYS = ["lastFocus", "activeFrame"];
const USER_PREFIX = "u:";

function userKey(name) {
  return userId ? `${USER_PREFIX}${userId}:${name}` : "";
}

// Saves per-account values under the current account's namespace. Without an account id, nothing is saved.
function saveForUser(values) {
  if (!userId) return Promise.resolve();
  const namespaced = {};
  for (const [name, value] of Object.entries(values)) namespaced[userKey(name)] = value;
  return chrome.storage.local.set(namespaced);
}

async function removeAllUserKeys() {
  const everything = (await chrome.storage.local.get(null)) || {};
  const keys = Object.keys(everything).filter((key) => key.startsWith(USER_PREFIX));
  if (keys.length) await chrome.storage.local.remove(keys);
}

function normalizeBase(value) {
  const text = String(value || "").trim();
  if (!text) return DEFAULT_BASE;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

// Forget everything that belongs to the current account, in memory and in storage.
// `keepEmail` leaves the address behind so the popup can prefill it after a 401.
async function clearAccountState({ keepEmail = false, tellTabs = true } = {}) {
  accountEpoch += 1;
  token = null;
  userId = "";
  if (!keepEmail) email = "";
  lastSeq = 0;
  snippetsVersion = "";
  lastFocus = null;
  activeFrame = null;
  lastBody = "";
  snippets = [];
  notice = "";
  live = idleLive();
  const removeLocal = ["token", ...ACCOUNT_LOCAL_KEYS, ...(keepEmail ? [] : ["email"])];
  await Promise.all([
    chrome.storage.local.remove(removeLocal),
    removeAllUserKeys(),
    chrome.storage.session.remove(ACCOUNT_SESSION_KEYS),
  ]);
  if (tellTabs) await broadcastSignedOut();
}

async function broadcastSignedOut() {
  try {
    const tabs = (await chrome.tabs.query?.({})) || [];
    await Promise.all(
      tabs.map((tab) => chrome.tabs.sendMessage(tab.id, { type: "signed-out" }).catch(() => {})),
    );
  } catch {
    /* tabs that cannot be reached will learn on their next tick */
  }
}

const ready = (async () => {
  const [stored, session, device] = await Promise.all([
    chrome.storage.local.get(["token", "baseUrl", "email", "userId"]),
    chrome.storage.session.get(["lastFocus", "activeFrame"]),
    ensureDevice(chrome.storage.local),
  ]);
  deviceId = device.deviceId;
  deviceName = device.deviceName;
  token = stored.token || null;
  baseUrl = normalizeBase(stored.baseUrl) || DEFAULT_BASE;
  email = stored.email || "";
  userId = token && typeof stored.userId === "string" ? stored.userId : "";
  lastFocus = normalizeFrame(session.lastFocus);
  activeFrame = normalizeFrame(session.activeFrame);
  // Values from older versions were not namespaced by account; drop them rather than guess the owner.
  void chrome.storage.local.remove(["lastBody", "lastSeq"]);
  if (!token) {
    // Signed out, so nothing from an earlier account may linger.
    lastFocus = null;
    activeFrame = null;
    void removeAllUserKeys();
    void chrome.storage.local.remove(["userId"]);
    void chrome.storage.session.remove(ACCOUNT_SESSION_KEYS);
    return;
  }
  if (userId) {
    const mine = await chrome.storage.local.get([userKey("lastBody"), userKey("lastSeq")]);
    lastBody = mine[userKey("lastBody")] || "";
    lastSeq = Number(mine[userKey("lastSeq")]) || 0;
  }
})();

function persistFrames() {
  return chrome.storage.session.set({ lastFocus, activeFrame });
}

function api(path) {
  return `${baseUrl}${path}`;
}

function senderFrame(sender) {
  if (sender?.tab?.id == null) return null;
  return normalizeFrame({ tabId: sender.tab.id, frameId: sender.frameId });
}

async function sync(presence, sender) {
  if (!token) return { ok: false, reason: "signed-out" };
  const epoch = accountEpoch;
  const requestToken = token;
  const frame = senderFrame(sender);
  const presenceState = presence?.sessionState || "idle";
  if (!activeFrame && (presenceState === "typing" || presenceState === "paused") && frame) {
    activeFrame = frame;
    void persistFrames();
  }
  const fromActive = sameFrame(activeFrame, frame);
  if (shouldReplaceLive(fromActive, activeFrame, presenceState)) {
    live = {
      sessionState: presenceState,
      detail: presence?.detail || "",
      progressIndex: Number(presence?.progressIndex) || 0,
      progressTotal: Number(presence?.progressTotal) || 0,
    };
  }

  const status = {
    focused: Boolean(lastFocus),
    fieldKind: lastFocus?.fieldKind || "",
    host: lastFocus?.host || "",
    sessionState: notice ? "error" : live.sessionState,
    detail: notice || live.detail,
    progressIndex: live.progressIndex,
    progressTotal: live.progressTotal,
  };
  if (notice) notice = "";

  let response;
  try {
    response = await fetch(api("/api/agent/sync"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${requestToken}`,
      },
      credentials: "omit",
      body: JSON.stringify({ lastSeq, status, deviceId, snippetsVersion: snippetsVersion || undefined }),
    });
  } catch {
    return { ok: false, reason: "offline" };
  }
  // The account changed while the request was in flight: drop the answer.
  if (epoch !== accountEpoch) return { ok: false, reason: "signed-out" };
  if (response.status === 401) {
    await clearAccountState({ keepEmail: true });
    return { ok: false, reason: "signed-out" };
  }
  if (!response.ok) return { ok: false, reason: "http" };
  const data = await response.json().catch(() => null);
  if (epoch !== accountEpoch) return { ok: false, reason: "signed-out" };
  if (!data) return { ok: false, reason: "http" };
  if (typeof data.userId === "string" && data.userId) {
    if (userId && data.userId !== userId) {
      // The token now belongs to a different account than the one this install knows: start over.
      await clearAccountState({ keepEmail: false });
      return { ok: false, reason: "signed-out" };
    }
    if (!userId) {
      // Signed in by an older version: learn the account id now so storage can be namespaced.
      userId = data.userId;
      await chrome.storage.local.set({ userId });
    }
  }
  const unchanged = data.snippetsUnchanged === true && typeof data.snippetsVersion === "string";
  return {
    epoch,
    ok: true,
    unchanged,
    snippetsVersion: typeof data.snippetsVersion === "string" ? data.snippetsVersion : "",
    snippets: unchanged ? null : Array.isArray(data.snippets) ? data.snippets : [],
    settings: data.settings || DEFAULT_SETTINGS,
    command: data.command || null,
    seq: Number(data.seq) || 0,
    // Which device the server thinks it is talking to (the session's). A command for another device is never typed.
    deviceId: typeof data.deviceId === "string" ? data.deviceId : "",
  };
}

async function focusTab(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

async function deliver(command, sender, epoch = accountEpoch) {
  const stale = { delivered: false, forSender: null };
  const target = commandTarget(command.action, lastFocus, activeFrame);
  if (!target) {
    notice = "Click the field you want to type into, then press Start again.";
    return { delivered: false, forSender: null };
  }
  if (command.action === "start") {
    const focused = await focusTab(target.tabId);
    if (epoch !== accountEpoch) return stale;
    if (!focused) {
      notice = "The field's tab is gone. Click the field again, then press Start.";
      activeFrame = null;
      void persistFrames();
      return { delivered: false, forSender: null };
    }
    activeFrame = target;
    if (typeof command.body === "string") {
      lastBody = command.body;
      void saveForUser({ lastBody });
    }
    void persistFrames();
  }
  if (sameFrame(target, senderFrame(sender))) {
    return { delivered: true, forSender: command };
  }
  try {
    await chrome.tabs.sendMessage(target.tabId, { type: "command", command }, { frameId: target.frameId });
    return { delivered: true, forSender: null };
  } catch {
    if (epoch !== accountEpoch) return stale;
    notice = "Could not reach that field. Refresh the page, click the field, and start again.";
    if (command.action === "start") {
      activeFrame = null;
      void persistFrames();
    }
    return { delivered: false, forSender: null };
  }
}

// An empty list is a real answer (the account has no snippets, or they were all deleted).
// `null` means the server said the list is unchanged, so the cached copy stays.
function rememberSnippets(next, version) {
  if (Array.isArray(next)) {
    snippets = next;
    snippetsVersion = version || "";
  }
}

async function toggleTyping() {
  await ready;
  if (!token) {
    notice = "Sign in to Snippet Desk first, then press the shortcut again.";
    return;
  }
  const epoch = accountEpoch;
  const frame = activeFrame || lastFocus;
  if (!frame) {
    notice = "Click a text field first, then press the shortcut again.";
    return;
  }
  let mode = live.sessionState;
  try {
    const reply = await chrome.tabs.sendMessage(frame.tabId, { type: "session-state" }, { frameId: frame.frameId });
    if (reply?.mode) mode = reply.mode;
  } catch {
    /* use the last status the frame reported */
  }
  if (epoch !== accountEpoch) return;
  const action = toggleAction(mode);
  if (action === "start") {
    const body = lastBody || snippets[0]?.body;
    if (!body) {
      notice = "Save a snippet before starting from the shortcut.";
      return;
    }
    activeFrame = frame;
    void persistFrames();
    const focused = await focusTab(frame.tabId);
    if (epoch !== accountEpoch || !focused) return;
    try {
      await chrome.tabs.sendMessage(frame.tabId, { type: "command", command: { action: "start", body } }, { frameId: frame.frameId });
      if (epoch !== accountEpoch) return;
      lastBody = body;
      live.sessionState = "typing";
      void saveForUser({ lastBody });
    } catch {
      if (epoch === accountEpoch) notice = "Could not reach that field. Refresh the page and click it again.";
    }
    return;
  }
  try {
    await chrome.tabs.sendMessage(frame.tabId, { type: "command", command: { action } }, { frameId: frame.frameId });
    live.sessionState = action === "pause" ? "paused" : "typing";
  } catch {
    notice = "Could not reach the typing field. Click it and try the shortcut again.";
  }
}

// One sync at a time, and at most one waiting behind it. Ticks that arrive while a sync is running
// share the next one instead of queueing up: a slow network must never build a backlog of syncs,
// which used to delay commands by several seconds.
async function runSync(presence, sender) {
  const data = await sync(presence, sender);
  let commandForSender = null;
  const current = () => data.ok && data.epoch === accountEpoch;
  // Each command is handed over at most once: only while the server's seq is newer than the last one handed
  // over, only if it was addressed to the device this session belongs to, and (below) to exactly one frame.
  // (The session's device can differ from the local id for a session made by an older version.)
  const forThisDevice = !data.command?.deviceId || !data.deviceId || data.command.deviceId === data.deviceId;
  if (current() && data.seq > lastSeq) {
    if (data.command && !forThisDevice) {
      // Not ours: skip it without typing, but do not keep asking for it.
      lastSeq = data.seq;
      await saveForUser({ lastSeq });
    } else if (data.command) {
      const result = await deliver(data.command, sender, data.epoch);
      commandForSender = result.forSender;
      if (result.delivered && current()) {
        lastSeq = data.seq;
        await saveForUser({ lastSeq });
      }
    } else {
      lastSeq = data.seq;
      await saveForUser({ lastSeq });
    }
  }
  if (current()) rememberSnippets(data.snippets, data.snippetsVersion);
  else commandForSender = null;
  if (data.ok && !current()) return { ok: false, reason: "signed-out", sender, command: null };
  if (!data.ok) return { ok: false, reason: data.reason, sender, command: null };
  return { ok: true, settings: data.settings, sender, command: commandForSender };
}

let running = null;
let waiting = null;

function startSync(presence, sender) {
  lastSyncStart = Date.now();
  const run = runSync(presence, sender).finally(() => {
    if (running === run) running = null;
  });
  running = run;
  return run;
}

function requestSync(presence, sender) {
  if (!running) return startSync(presence, sender);
  if (waiting) {
    // Newest presence wins; everyone waiting shares the same next sync.
    waiting.presence = presence;
    waiting.sender = sender;
    return waiting.promise;
  }
  const slot = { presence, sender };
  slot.promise = running
    .catch(() => undefined)
    .then(() => {
      waiting = null;
      return startSync(slot.presence, slot.sender);
    });
  waiting = slot;
  return slot.promise;
}

async function queueSync(presence, sender, tabVersion = "") {
  const result = await requestSync(presence, sender);
  if (!result.ok) return { ok: false, reason: result.reason, command: null };
  // A command handed back inline belongs only to the frame that the shared sync ran for.
  const mine = sameFrame(senderFrame(result.sender), senderFrame(sender));
  // Pages only get the snippet list when theirs is out of date (or the server has no versions).
  const tabCurrent = snippetsVersion !== "" && tabVersion === snippetsVersion;
  return {
    ok: true,
    settings: result.settings,
    command: mine ? result.command : null,
    snippetsVersion,
    ...(tabCurrent ? {} : { snippets }),
  };
}

// Pages only tick while they are focused. When none is (the target tab is in the background and the
// dashboard is on another device, or the window lost focus), the worker keeps syncing on its own for a
// while so commands still arrive within about a second, then backs off to the 30 s alarm.
const HEARTBEAT_MS = 600;
const HEARTBEAT_FOR_MS = 5 * 60 * 1000;
let lastSyncStart = 0;
let lastActivity = 0;
// Tests load several copies of this worker; only the copy that owns the current `chrome` keeps beating.
const ownChrome = globalThis.chrome;

// Runs only when nothing has synced for HEARTBEAT_MS, so a focused page ticking every 400 ms suppresses it.
function heartbeat() {
  const now = Date.now();
  if (globalThis.chrome !== ownChrome) return;
  if (!token || running || waiting) return;
  if (now - lastSyncStart < HEARTBEAT_MS) return;
  if (now - lastActivity > HEARTBEAT_FOR_MS) return;
  void requestSync(null, null);
  // An extension API call resets the service worker's idle timer, so Chrome doesn't stop it mid-heartbeat.
  if (now - lastKeepAlive > 20_000) {
    lastKeepAlive = now;
    chrome.runtime.getPlatformInfo?.(() => {});
  }
}
let lastKeepAlive = 0;

const heartbeatTimer = setInterval(() => void ready.then(heartbeat), 200);
heartbeatTimer?.unref?.();
chrome.alarms?.create?.("heartbeat", { periodInMinutes: 0.5 });
chrome.alarms?.onAlarm?.addListener?.((alarm) => {
  if (alarm?.name !== "heartbeat") return;
  void ready.then(() => {
    if (token && !running) void requestSync(null, null);
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  void handle(message, sender).then(sendResponse);
  return true;
});

async function handle(message, sender) {
  await ready;
  if (message?.type === "get-state") {
    return { email, baseUrl, signedIn: Boolean(token), deviceName };
  }
  if (message?.type === "login") {
    // Nothing is saved until the server accepts the password, and the saved token is only ever
    // sent to the saved address. A failed attempt leaves the current sign-in untouched.
    const nextBase = normalizeBase(message.baseUrl);
    if (!nextBase) return { ok: false, error: "Enter a full dashboard address starting with https:// or http://." };
    const nextEmail = String(message.email || "").trim().toLowerCase();
    let data;
    try {
      const response = await fetch(`${nextBase}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // No cookies either way: the extension's sign-in must not touch the browser's dashboard session.
        credentials: "omit",
        body: JSON.stringify({ email: nextEmail, password: message.password, client: "extension", deviceId, deviceName }),
      });
      data = await response.json().catch(() => ({}));
      if (!response.ok || !data.token) {
        return { ok: false, error: data.error || "Could not sign in." };
      }
    } catch {
      return { ok: false, error: "The dashboard is not reachable at that address." };
    }
    const previous = token ? { token, base: baseUrl } : null;
    // Wipe the previous account's data before the new one is stored (this also bumps accountEpoch).
    await clearAccountState({ tellTabs: true });
    token = data.token;
    baseUrl = nextBase;
    email = data.user?.email || nextEmail;
    userId = typeof data.user?.id === "string" ? data.user.id : "";
    await chrome.storage.local.set({ token, email, baseUrl, ...(userId ? { userId } : {}) });
    if (previous) {
      // Best effort: end the old account's server session at the server that issued it.
      void fetch(`${previous.base}/api/auth/logout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${previous.token}` },
        credentials: "omit",
      }).catch(() => {});
    }
    return { ok: true, email };
  }
  if (message?.type === "logout") {
    const current = token;
    const base = baseUrl;
    await clearAccountState();
    if (current) {
      await fetch(`${base}/api/auth/logout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${current}` },
        credentials: "omit",
      }).catch(() => {});
    }
    return { ok: true };
  }
  if (message?.type === "focus") {
    if (sender.tab?.id == null) return { ok: false };
    lastActivity = Date.now();
    lastFocus = normalizeFrame({ tabId: sender.tab.id, frameId: sender.frameId });
    lastFocus.fieldKind = message.fieldKind || "field";
    lastFocus.host = message.host || "";
    void persistFrames();
    return { ok: true };
  }
  if (message?.type === "tick") {
    lastActivity = Date.now();
    return queueSync(message.presence, sender, typeof message.snippetsVersion === "string" ? message.snippetsVersion : "");
  }
  return { ok: false };
}

chrome.commands.onCommand.addListener((name) => {
  if (name === "toggle-typing") void toggleTyping();
});

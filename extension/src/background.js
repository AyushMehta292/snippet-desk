import { commandTarget, normalizeFrame, sameFrame, shouldReplaceLive, toggleAction } from "./control-logic.js";
import { DEFAULT_SETTINGS } from "./defaults.js";

const DEFAULT_BASE = "https://snippet-desk.vercel.app";

let token = null;
let baseUrl = DEFAULT_BASE;
let email = "";
let lastSeq = 0;
let lastFocus = null;
let activeFrame = null;
let lastBody = "";
let snippets = [];
let notice = "";
let live = idleLive();
// Bumped every time the signed-in account changes (login, logout, 401). Work that started under an
// older epoch (a sync in flight, a delayed command) must not write anything back into the new state.
let accountEpoch = 0;

function idleLive() {
  return { sessionState: "idle", detail: "", progressIndex: 0, progressTotal: 0 };
}

// Storage keys that hold one account's private data. Always wiped when the account changes.
const ACCOUNT_LOCAL_KEYS = ["lastBody"];
const ACCOUNT_SESSION_KEYS = ["lastFocus", "activeFrame"];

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
  if (!keepEmail) email = "";
  lastSeq = 0;
  lastFocus = null;
  activeFrame = null;
  lastBody = "";
  snippets = [];
  notice = "";
  live = idleLive();
  const removeLocal = ["token", ...ACCOUNT_LOCAL_KEYS, ...(keepEmail ? [] : ["email"])];
  await Promise.all([
    chrome.storage.local.remove(removeLocal),
    chrome.storage.local.set({ lastSeq: 0 }),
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

const ready = Promise.all([
  chrome.storage.local.get(["token", "baseUrl", "email", "lastSeq", "lastBody"]),
  chrome.storage.session.get(["lastFocus", "activeFrame"]),
]).then(([stored, session]) => {
  token = stored.token || null;
  baseUrl = normalizeBase(stored.baseUrl) || DEFAULT_BASE;
  email = stored.email || "";
  lastSeq = Number(stored.lastSeq) || 0;
  lastBody = stored.lastBody || "";
  lastFocus = normalizeFrame(session.lastFocus);
  activeFrame = normalizeFrame(session.activeFrame);
  if (!token) {
    // Signed out, so nothing from an earlier account may linger (older versions left lastBody behind).
    lastBody = "";
    lastFocus = null;
    activeFrame = null;
    void chrome.storage.local.remove(ACCOUNT_LOCAL_KEYS);
    void chrome.storage.session.remove(ACCOUNT_SESSION_KEYS);
  }
});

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
      body: JSON.stringify({ lastSeq, status }),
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
  return {
    epoch,
    ok: true,
    snippets: data.snippets || [],
    settings: data.settings || DEFAULT_SETTINGS,
    command: data.command || null,
    seq: Number(data.seq) || 0,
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
      void chrome.storage.local.set({ lastBody });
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
function rememberSnippets(next) {
  if (Array.isArray(next)) snippets = next;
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
      void chrome.storage.local.set({ lastBody });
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

let syncing = Promise.resolve();

function queueSync(presence, sender) {
  const run = syncing.then(async () => {
    const data = await sync(presence, sender);
    let commandForSender = null;
    const current = () => data.ok && data.epoch === accountEpoch;
    if (current() && data.seq > lastSeq) {
      if (data.command) {
        const result = await deliver(data.command, sender, data.epoch);
        commandForSender = result.forSender;
        if (result.delivered && current()) {
          lastSeq = data.seq;
          await chrome.storage.local.set({ lastSeq });
        }
      } else {
        lastSeq = data.seq;
        await chrome.storage.local.set({ lastSeq });
      }
    }
    if (current()) rememberSnippets(data.snippets);
    else commandForSender = null;
    if (data.ok && !current()) return { ok: false, reason: "signed-out", command: null };
    return {
      ok: data.ok,
      reason: data.reason,
      snippets: data.snippets,
      settings: data.settings,
      command: commandForSender,
    };
  });
  syncing = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  void handle(message, sender).then(sendResponse);
  return true;
});

async function handle(message, sender) {
  await ready;
  if (message?.type === "get-state") {
    return { email, baseUrl, signedIn: Boolean(token) };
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
        body: JSON.stringify({ email: nextEmail, password: message.password }),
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
    await chrome.storage.local.set({ token, email, baseUrl, lastSeq: 0 });
    if (previous) {
      // Best effort: end the old account's server session at the server that issued it.
      void fetch(`${previous.base}/api/auth/logout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${previous.token}` },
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
      }).catch(() => {});
    }
    return { ok: true };
  }
  if (message?.type === "focus") {
    if (sender.tab?.id == null) return { ok: false };
    lastFocus = normalizeFrame({ tabId: sender.tab.id, frameId: sender.frameId });
    lastFocus.fieldKind = message.fieldKind || "field";
    lastFocus.host = message.host || "";
    void persistFrames();
    return { ok: true };
  }
  if (message?.type === "tick") {
    return queueSync(message.presence, sender);
  }
  return { ok: false };
}

chrome.commands.onCommand.addListener((name) => {
  if (name === "toggle-typing") void toggleTyping();
});

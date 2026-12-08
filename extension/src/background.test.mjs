import assert from "node:assert/strict";
import test from "node:test";

// Loads a fresh copy of background.js against a fake `chrome` and a fake dashboard server.
let loads = 0;
async function setup({ server } = {}) {
  const local = {};
  const session = {};
  const area = (o) => ({
    async get(keys) {
      return Object.fromEntries([].concat(keys).filter((k) => k in o).map((k) => [k, o[k]]));
    },
    async set(v) {
      Object.assign(o, JSON.parse(JSON.stringify(v)));
    },
    async remove(k) {
      for (const key of [].concat(k)) delete o[key];
    },
  });
  const tabMessages = [];
  let onMessage;
  let onCommand;
  globalThis.chrome = {
    storage: { local: area(local), session: area(session) },
    runtime: { onMessage: { addListener: (f) => (onMessage = f) } },
    commands: { onCommand: { addListener: (f) => (onCommand = f) } },
    tabs: {
      get: async (id) => ({ id, windowId: 1 }),
      update: async () => {},
      query: async () => [{ id: 7 }, { id: 8 }],
      sendMessage: async (tabId, message) => {
        tabMessages.push({ tabId, message });
        return { mode: "idle" };
      },
    },
    windows: { update: async () => {} },
  };
  const fetches = [];
  globalThis.fetch = async (url, init = {}) => {
    fetches.push({ url: String(url), init });
    const reply = await server(String(url), init);
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      json: async () => reply.body,
    };
  };
  await import(`./background.js?load=${++loads}`);
  const send = (message, sender = { tab: { id: 7 }, frameId: 0 }) =>
    new Promise((resolve) => onMessage(message, sender, resolve));
  const press = async () => {
    onCommand("toggle-typing");
    await new Promise((r) => setTimeout(r, 20));
  };
  return { local, session, send, press, tabMessages, fetches };
}

const alice = { token: "tok-alice", email: "alice@x.com", snippets: [{ id: "1", name: "A", shortcut: ";a", body: "ALICE SECRET" }] };
const bob = { token: "tok-bob", email: "bob@x.com", snippets: [] };

// Minimal fake of the dashboard API: login by password, sync by bearer token.
function dashboard(accounts = { "alice@x.com": alice, "bob@x.com": bob }) {
  const state = { revoked: [], syncStatus: 200 };
  const fn = async (url, init) => {
    const path = new URL(url).pathname;
    const auth = init.headers?.Authorization || "";
    if (path === "/api/auth/login") {
      const body = JSON.parse(init.body);
      const account = accounts[body.email];
      if (!account || body.password !== "password1") return { status: 401, body: { error: "Wrong email or password." } };
      return { status: 200, body: { token: account.token, user: { email: account.email } } };
    }
    if (path === "/api/auth/logout") {
      state.revoked.push(auth);
      return { status: 200, body: { ok: true } };
    }
    if (path === "/api/agent/sync") {
      if (state.syncStatus !== 200) return { status: state.syncStatus, body: { error: "Sign in required." } };
      const account = Object.values(accounts).find((a) => `Bearer ${a.token}` === auth);
      if (!account) return { status: 401, body: { error: "Sign in required." } };
      return { status: 200, body: { seq: 0, command: null, snippets: structuredClone(account.snippets), settings: {} } };
    }
    return { status: 404, body: {} };
  };
  fn.state = state;
  return fn;
}

const BASE = "https://desk.example";
async function signInAs(t, who, password = "password1") {
  const res = await t.send({ type: "login", baseUrl: BASE, email: who, password });
  assert.equal(res.ok, true);
  await t.send({ type: "focus", fieldKind: "textarea", host: "example.com" });
  const tick = await t.send({ type: "tick", presence: { sessionState: "idle" } });
  assert.equal(tick.ok, true);
  return tick;
}
const startMessages = (t) => t.tabMessages.filter((m) => m.message.type === "command" && m.message.command.action === "start");

test("defaults to the hosted dashboard, not localhost", async () => {
  const t = await setup({ server: dashboard() });
  assert.equal((await t.send({ type: "get-state" })).baseUrl, "https://snippet-desk.vercel.app");
});

test("logout wipes stored account data, so the shortcut does nothing signed out", async () => {
  const t = await setup({ server: dashboard() });
  await signInAs(t, "alice@x.com");
  await chrome.storage.local.set({ lastBody: "ALICE SECRET" });
  await t.send({ type: "logout" });
  assert.equal("lastBody" in t.local, false);
  assert.equal("token" in t.local, false);
  assert.equal("email" in t.local, false);
  assert.deepEqual(Object.keys(t.session).filter((k) => k === "lastFocus" || k === "activeFrame"), []);
  t.tabMessages.length = 0;
  await t.press();
  assert.equal(startMessages(t).length, 0);
});

test("lastBody saved by a real start command is cleared on logout (memory and storage)", async () => {
  const server = dashboard();
  const base = server;
  const t = await setup({
    server: async (url, init) => {
      const r = await base(url, init);
      if (new URL(url).pathname === "/api/agent/sync" && r.status === 200) {
        return { status: 200, body: { ...r.body, seq: 1, command: { action: "start", body: "ALICE SECRET" } } };
      }
      return r;
    },
  });
  await signInAs(t, "alice@x.com");
  assert.equal(t.local.lastBody, "ALICE SECRET");
  await t.send({ type: "logout" });
  assert.equal("lastBody" in t.local, false);
  t.tabMessages.length = 0;
  await t.press();
  assert.equal(startMessages(t).length, 0, "signed-out shortcut must not type anything");
  // and another user must not inherit it
  await t.send({ type: "login", baseUrl: BASE, email: "bob@x.com", password: "password1" });
  await t.send({ type: "focus", fieldKind: "textarea", host: "example.com" });
  t.tabMessages.length = 0;
  await t.press();
  assert.equal(startMessages(t).length, 0, "Bob must not type Alice's body");
});

test("pressing the shortcut while signed out only leaves a notice", async () => {
  const t = await setup({ server: dashboard() });
  await t.send({ type: "focus", fieldKind: "textarea", host: "example.com" });
  await t.press();
  assert.deepEqual(t.tabMessages, []);
});

test("switching accounts drops the old account's snippets, even when the new one has none", async () => {
  const t = await setup({ server: dashboard() });
  const first = await signInAs(t, "alice@x.com");
  assert.equal(first.snippets.length, 1);
  const second = await signInAs(t, "bob@x.com");
  assert.deepEqual(second.snippets, []);
  t.tabMessages.length = 0;
  await t.press();
  assert.equal(startMessages(t).length, 0, "empty snippet list must replace the old one");
});

test("an empty snippet list from the server clears the worker's cache", async () => {
  const accounts = { "alice@x.com": { ...alice, snippets: [...alice.snippets] } };
  const t = await setup({ server: dashboard(accounts) });
  await signInAs(t, "alice@x.com");
  accounts["alice@x.com"].snippets.length = 0; // user deleted every snippet
  const tick = await t.send({ type: "tick", presence: { sessionState: "idle" } });
  assert.deepEqual(tick.snippets, []);
  await t.send({ type: "focus", fieldKind: "textarea", host: "example.com" });
  t.tabMessages.length = 0;
  await t.press();
  assert.equal(startMessages(t).length, 0);
});

test("a 401 signs out cleanly and keeps only the email for the popup", async () => {
  const server = dashboard();
  const t = await setup({ server });
  await signInAs(t, "alice@x.com");
  await chrome.storage.local.set({ lastBody: "left over" });
  server.state.syncStatus = 401;
  const tick = await t.send({ type: "tick", presence: { sessionState: "idle" } });
  assert.deepEqual({ ok: tick.ok, reason: tick.reason }, { ok: false, reason: "signed-out" });
  assert.equal("token" in t.local, false);
  assert.equal("lastBody" in t.local, false);
  const state = await t.send({ type: "get-state" });
  assert.equal(state.signedIn, false);
  assert.equal(state.email, "alice@x.com");
  assert.equal(t.tabMessages.some((m) => m.message.type === "signed-out"), true, "tabs are told to forget the account");
});

test("logout tells every tab to forget the account and revokes the token on the server", async () => {
  const server = dashboard();
  const t = await setup({ server });
  await signInAs(t, "alice@x.com");
  t.tabMessages.length = 0;
  await t.send({ type: "logout" });
  assert.deepEqual(
    t.tabMessages.filter((m) => m.message.type === "signed-out").map((m) => m.tabId).sort(),
    [7, 8],
  );
  assert.deepEqual(server.state.revoked, ["Bearer tok-alice"]);
});

test("a failed login leaves the saved server, email and token untouched", async () => {
  const server = dashboard();
  const t = await setup({ server });
  await signInAs(t, "alice@x.com");
  t.fetches.length = 0;
  const res = await t.send({ type: "login", baseUrl: "https://evil.example", email: "evil@x.com", password: "nope" });
  assert.equal(res.ok, false);
  assert.equal(t.local.baseUrl, BASE);
  assert.equal(t.local.email, "alice@x.com");
  assert.equal(t.local.token, "tok-alice");
  const state = await t.send({ type: "get-state" });
  assert.deepEqual(state, { email: "alice@x.com", baseUrl: BASE, signedIn: true });
  // The only request went to the typed URL, and it carried no bearer token.
  assert.equal(t.fetches.length, 1);
  assert.equal(t.fetches[0].init.headers.Authorization, undefined);
  // The next sync still goes to the original server with the original token.
  t.fetches.length = 0;
  await t.send({ type: "tick", presence: { sessionState: "idle" } });
  assert.equal(t.fetches[0].url, `${BASE}/api/agent/sync`);
  assert.equal(t.fetches[0].init.headers.Authorization, "Bearer tok-alice");
});

test("an unreachable address on login changes nothing", async () => {
  const t = await setup({
    server: async (url) => {
      if (url.startsWith("https://down.example")) throw new TypeError("network");
      return dashboard()(url, {});
    },
  });
  const res = await t.send({ type: "login", baseUrl: "https://down.example", email: "a@x.com", password: "password1" });
  assert.equal(res.ok, false);
  assert.deepEqual(t.local, {});
});

test("login rejects addresses that are not http(s) URLs without any request", async () => {
  const t = await setup({ server: dashboard() });
  for (const bad of ["not a url", "javascript:alert(1)", "ftp://x.com"]) {
    const res = await t.send({ type: "login", baseUrl: bad, email: "a@x.com", password: "password1" });
    assert.equal(res.ok, false, bad);
  }
  assert.equal(t.fetches.length, 0);
  assert.deepEqual(t.local, {});
});

test("a successful login on a new server ends the old server's session there", async () => {
  const server = dashboard();
  const t = await setup({ server });
  await signInAs(t, "alice@x.com");
  t.fetches.length = 0;
  const res = await t.send({ type: "login", baseUrl: "https://other.example/", email: "bob@x.com", password: "password1" });
  assert.equal(res.ok, true);
  assert.equal(t.local.baseUrl, "https://other.example");
  assert.equal(t.local.token, "tok-bob");
  await new Promise((r) => setTimeout(r, 10));
  const revoke = t.fetches.find((f) => f.url.endsWith("/api/auth/logout"));
  assert.equal(revoke.url, `${BASE}/api/auth/logout`);
  assert.equal(revoke.init.headers.Authorization, "Bearer tok-alice");
});

test("a sync that was in flight during logout cannot bring snippets back", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const base = dashboard();
  let hold = false;
  const t = await setup({
    server: async (url, init) => {
      if (hold && new URL(url).pathname === "/api/agent/sync") await gate;
      return base(url, init);
    },
  });
  await signInAs(t, "alice@x.com");
  hold = true;
  const pending = t.send({ type: "tick", presence: { sessionState: "idle" } });
  await new Promise((r) => setTimeout(r, 10));
  await t.send({ type: "logout" });
  release();
  const reply = await pending;
  assert.deepEqual({ ok: reply.ok, reason: reply.reason }, { ok: false, reason: "signed-out" });
  assert.equal(reply.snippets, undefined);
});

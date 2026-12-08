import assert from "node:assert/strict";
import test from "node:test";

// Loads a fresh copy of background.js against a fake `chrome` and a fake dashboard server.
let loads = 0;
async function setup({ server, local = {}, session = {} } = {}) {
  const area = (o) => ({
    async get(keys) {
      if (keys == null) return { ...o };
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

const alice = { id: "u-alice", token: "tok-alice", email: "alice@x.com", snippets: [{ id: "1", name: "A", shortcut: ";a", body: "ALICE SECRET" }] };
const bob = { id: "u-bob", token: "tok-bob", email: "bob@x.com", snippets: [] };

// Minimal fake of the dashboard API: login by password, sync by bearer token.
function dashboard(accounts = { "alice@x.com": alice, "bob@x.com": bob }) {
  const state = { revoked: [], syncStatus: 200, logins: [], syncs: [], versions: true };
  const fn = async (url, init) => {
    const path = new URL(url).pathname;
    const auth = init.headers?.Authorization || "";
    if (path === "/api/auth/login") {
      const body = JSON.parse(init.body);
      state.logins.push({ body, credentials: init.credentials });
      const account = accounts[body.email];
      if (!account || body.password !== "password1") return { status: 401, body: { error: "Wrong email or password." } };
      return { status: 200, body: { token: account.token, user: { id: account.id, email: account.email }, deviceId: body.deviceId } };
    }
    if (path === "/api/auth/logout") {
      state.revoked.push(auth);
      return { status: 200, body: { ok: true } };
    }
    if (path === "/api/agent/sync") {
      if (state.syncStatus !== 200) return { status: state.syncStatus, body: { error: "Sign in required." } };
      const account = Object.values(accounts).find((a) => `Bearer ${a.token}` === auth);
      if (!account) return { status: 401, body: { error: "Sign in required." } };
      const body = JSON.parse(init.body);
      state.syncs.push({ body, credentials: init.credentials });
      if (!state.versions) {
        return { status: 200, body: { seq: 0, command: null, snippets: structuredClone(account.snippets), settings: {} } };
      }
      const version = `v-${account.id}-${JSON.stringify(account.snippets).length}-${account.snippets.length}`;
      const unchanged = body.snippetsVersion === version;
      return {
        status: 200,
        body: {
          seq: 0,
          command: null,
          ...(unchanged ? { snippetsUnchanged: true } : { snippets: structuredClone(account.snippets) }),
          snippetsVersion: version,
          settings: {},
          userId: account.id,
          deviceId: "dev",
        },
      };
    }
    return { status: 404, body: {} };
  };
  fn.state = state;
  return fn;
}

const BASE = "https://desk.example";
// Everything in storage except the install's device identity, which is meant to survive.
const accountKeys = (local) => Object.fromEntries(Object.entries(local).filter(([k]) => k !== "deviceId" && k !== "deviceName"));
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
  assert.equal(t.local["u:u-alice:lastBody"], "ALICE SECRET", "lastBody is stored under the account's namespace");
  assert.equal("lastBody" in t.local, false);
  await t.send({ type: "logout" });
  assert.deepEqual(Object.keys(t.local).filter((k) => k.startsWith("u:")), []);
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
  assert.deepEqual({ ...state, deviceName: undefined }, { email: "alice@x.com", baseUrl: BASE, signedIn: true, deviceName: undefined });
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
  assert.deepEqual(accountKeys(t.local), {});
});

test("login rejects addresses that are not http(s) URLs without any request", async () => {
  const t = await setup({ server: dashboard() });
  for (const bad of ["not a url", "javascript:alert(1)", "ftp://x.com"]) {
    const res = await t.send({ type: "login", baseUrl: bad, email: "a@x.com", password: "password1" });
    assert.equal(res.ok, false, bad);
  }
  assert.equal(t.fetches.length, 0);
  assert.deepEqual(accountKeys(t.local), {});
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

// ---- devices, per-account storage, snippet versions ----

test("each install gets a stable device id that survives sign-out and restarts", async () => {
  const server = dashboard();
  const t = await setup({ server });
  await t.send({ type: "get-state" });
  const id = t.local.deviceId;
  assert.match(id, /^[A-Za-z0-9_-]{8,64}$/);
  assert.ok(t.local.deviceName);
  await signInAs(t, "alice@x.com");
  await t.send({ type: "logout" });
  assert.equal(t.local.deviceId, id, "sign-out keeps the device id");
  const again = await setup({ server, local: t.local });
  await again.send({ type: "get-state" });
  assert.equal(again.local.deviceId, id, "a worker restart keeps the device id");
});

test("login identifies the device and never sends or stores cookies", async () => {
  const server = dashboard();
  const t = await setup({ server });
  await signInAs(t, "alice@x.com");
  const login = server.state.logins.at(-1);
  assert.equal(login.body.client, "extension");
  assert.equal(login.body.deviceId, t.local.deviceId);
  assert.equal(typeof login.body.deviceName, "string");
  assert.equal(login.credentials, "omit");
  assert.equal(server.state.syncs.at(-1).credentials, "omit");
  assert.equal(server.state.syncs.at(-1).body.deviceId, t.local.deviceId);
  assert.equal(t.local.userId, "u-alice");
});

test("switching users in one install leaves nothing of the first user readable", async () => {
  const base = dashboard();
  const t = await setup({
    server: async (url, init) => {
      const r = await base(url, init);
      if (new URL(url).pathname === "/api/agent/sync" && r.status === 200 && init.headers.Authorization === "Bearer tok-alice") {
        return { status: 200, body: { ...r.body, seq: 1, command: { action: "start", body: "ALICE SECRET" } } };
      }
      return r;
    },
  });
  await signInAs(t, "alice@x.com");
  assert.ok(JSON.stringify(t.local).includes("ALICE SECRET"));
  await signInAs(t, "bob@x.com");
  const dump = JSON.stringify({ local: t.local, session: t.session });
  assert.equal(dump.includes("ALICE SECRET"), false, "no Alice text anywhere in storage");
  assert.equal(dump.includes("u-alice"), false, "no Alice keys or ids in storage");
  assert.equal(dump.includes("alice@x.com"), false, "no Alice email in storage");
  const tick = await t.send({ type: "tick", presence: { sessionState: "idle" } });
  assert.deepEqual(tick.snippets, []);
});

test("snippet bodies are never written to extension storage", async () => {
  const t = await setup({ server: dashboard() });
  await signInAs(t, "alice@x.com");
  await t.send({ type: "tick", presence: { sessionState: "idle" } });
  assert.equal(JSON.stringify(t.local).includes("ALICE SECRET"), false);
  assert.equal(JSON.stringify(t.session).includes("ALICE SECRET"), false);
});

test("snippets are not re-sent when unchanged, by the server or to the page", async () => {
  const accounts = { "alice@x.com": { ...alice, snippets: [...alice.snippets] } };
  const server = dashboard(accounts);
  const t = await setup({ server });
  const first = await signInAs(t, "alice@x.com");
  assert.equal(first.snippets.length, 1);
  assert.ok(first.snippetsVersion);
  assert.equal(server.state.syncs.at(-1).body.snippetsVersion, undefined, "first sync asks for everything");

  // The page already has this version: no list in the reply, and the server was asked with the version.
  const second = await t.send({ type: "tick", presence: { sessionState: "idle" }, snippetsVersion: first.snippetsVersion });
  assert.equal(server.state.syncs.at(-1).body.snippetsVersion, first.snippetsVersion);
  assert.equal(second.ok, true);
  assert.equal("snippets" in second, false);

  // A page that just loaded (no version) still gets the cached list, without a server resend.
  const fresh = await t.send({ type: "tick", presence: { sessionState: "idle" } });
  assert.deepEqual(fresh.snippets.map((s) => s.body), ["ALICE SECRET"]);

  // The server-side list changes: everyone gets the new list.
  accounts["alice@x.com"].snippets.push({ id: "2", name: "B", shortcut: ";b", body: "SECOND" });
  const changed = await t.send({ type: "tick", presence: { sessionState: "idle" }, snippetsVersion: first.snippetsVersion });
  assert.equal(changed.snippets.length, 2);
  assert.notEqual(changed.snippetsVersion, first.snippetsVersion);
});

test("against an older server without versions, pages still get snippets every tick", async () => {
  const server = dashboard();
  server.state.versions = false;
  const t = await setup({ server });
  await signInAs(t, "alice@x.com");
  const tick = await t.send({ type: "tick", presence: { sessionState: "idle" }, snippetsVersion: "" });
  assert.equal(tick.snippets.length, 1);
});

test("a sync answered for a different account than this install knows wipes everything", async () => {
  const base = dashboard();
  let swap = false;
  const t = await setup({
    server: async (url, init) => {
      const r = await base(url, init);
      if (swap && new URL(url).pathname === "/api/agent/sync") return { status: 200, body: { ...r.body, userId: "u-mallory" } };
      return r;
    },
  });
  await signInAs(t, "alice@x.com");
  swap = true;
  const tick = await t.send({ type: "tick", presence: { sessionState: "idle" } });
  assert.deepEqual({ ok: tick.ok, reason: tick.reason }, { ok: false, reason: "signed-out" });
  assert.deepEqual(accountKeys(t.local), { baseUrl: BASE }, "only the server address is left");
});

test("upgrading from an older version drops un-namespaced data and learns the account id", async () => {
  const server = dashboard();
  const t = await setup({
    server,
    local: { token: "tok-alice", email: "alice@x.com", baseUrl: BASE, lastBody: "OLD TEXT", lastSeq: 4 },
  });
  await t.send({ type: "get-state" });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal("lastBody" in t.local, false);
  assert.equal("lastSeq" in t.local, false);
  const tick = await t.send({ type: "tick", presence: { sessionState: "idle" } });
  assert.equal(tick.ok, true);
  assert.equal(t.local.userId, "u-alice");
});

test("a revoked device (401 on sync) signs out and wipes, keeping only its device id", async () => {
  const server = dashboard();
  const t = await setup({ server });
  await signInAs(t, "alice@x.com");
  const id = t.local.deviceId;
  server.state.syncStatus = 401;
  await t.send({ type: "tick", presence: { sessionState: "idle" } });
  assert.equal(t.local.deviceId, id);
  assert.deepEqual(Object.keys(accountKeys(t.local)).sort(), ["baseUrl", "email"]);
});

// ---- delivery speed ----

test("ticks that arrive during a slow sync share one follow-up sync instead of piling up", async () => {
  const base = dashboard();
  let calls = 0;
  const t = await setup({
    server: async (url, init) => {
      if (new URL(url).pathname === "/api/agent/sync") {
        calls += 1;
        await new Promise((r) => setTimeout(r, 60));
      }
      return base(url, init);
    },
  });
  await signInAs(t, "alice@x.com");
  calls = 0;
  const replies = await Promise.all(Array.from({ length: 12 }, () => t.send({ type: "tick", presence: { sessionState: "idle" } })));
  assert.ok(replies.every((r) => r.ok), "every tick gets an answer");
  assert.ok(calls <= 2, `12 ticks made ${calls} syncs`);
});

test("a command returned by a shared sync is handed only to the frame it was meant for", async () => {
  const base = dashboard();
  let once = true;
  const t = await setup({
    server: async (url, init) => {
      const r = await base(url, init);
      if (new URL(url).pathname === "/api/agent/sync" && r.status === 200 && once && init.headers.Authorization) {
        await new Promise((res) => setTimeout(res, 30));
        if (JSON.parse(init.body).lastSeq === 0 && sendCommand) {
          once = false;
          return { status: 200, body: { ...r.body, seq: 1, command: { action: "pause" } } };
        }
      }
      return r;
    },
  });
  let sendCommand = false;
  await signInAs(t, "alice@x.com"); // focus is tab 7 frame 0
  sendCommand = true;
  // tab 9 ticks first, tabs 7 and 8 wait for the same follow-up sync, which runs for the newest sender (tab 7).
  const a = t.send({ type: "tick", presence: { sessionState: "idle" } }, { tab: { id: 9 }, frameId: 0 });
  const b = t.send({ type: "tick", presence: { sessionState: "idle" } }, { tab: { id: 8 }, frameId: 0 });
  const c = t.send({ type: "tick", presence: { sessionState: "idle" } }, { tab: { id: 7 }, frameId: 0 });
  const [ra, rb, rc] = await Promise.all([a, b, c]);
  const withCommand = [ra, rb, rc].filter((r) => r.command);
  assert.ok(withCommand.length <= 1, "at most one frame gets the command inline");
  if (withCommand.length === 1) assert.equal(withCommand[0], rc);
});

test("with no focused page, the worker keeps syncing so a command reaches a background tab within a second", async () => {
  const base = dashboard();
  let pending = null;
  const t = await setup({
    server: async (url, init) => {
      const r = await base(url, init);
      if (pending && new URL(url).pathname === "/api/agent/sync" && r.status === 200) {
        const command = pending;
        pending = null;
        return { status: 200, body: { ...r.body, seq: 1, command } };
      }
      return r;
    },
  });
  await signInAs(t, "alice@x.com");
  t.tabMessages.length = 0;
  pending = { action: "start", body: "FROM THE DASHBOARD" };
  const started = Date.now();
  while (Date.now() - started < 1500 && !startMessages(t).length) await new Promise((r) => setTimeout(r, 25));
  const elapsed = Date.now() - started;
  assert.equal(startMessages(t).length, 1, "the command was delivered to the background tab");
  assert.equal(startMessages(t)[0].tabId, 7);
  assert.ok(elapsed < 1000, `took ${elapsed} ms`);
  console.log(`# background delivery took ${elapsed} ms`);
});

test("every extension request goes out without cookies (login, sync, logout)", async () => {
  const t = await setup({ server: dashboard() });
  await signInAs(t, "alice@x.com");
  await t.send({ type: "logout" });
  const auth = t.fetches.filter((f) => /\/api\/(auth|agent)\//.test(f.url));
  assert.ok(auth.length >= 3);
  assert.deepEqual([...new Set(auth.map((f) => f.init.credentials))], ["omit"]);
});

// A server like the real one: the command stays in the sync answer until the extension's lastSeq reaches it.
function commandServer(base, queue, { replayAfterAck = false } = {}) {
  return async (url, init) => {
    const r = await base(url, init);
    if (new URL(url).pathname !== "/api/agent/sync" || r.status !== 200 || !init.headers?.Authorization) return r;
    const command = queue[0];
    if (!command) return r;
    const lastSeq = JSON.parse(init.body).lastSeq;
    const show = replayAfterAck || lastSeq < command.seq;
    return {
      status: 200,
      body: { ...r.body, seq: command.seq, command: show ? command : null },
    };
  };
}

test("one command is typed once: ticks from several frames and the heartbeat never deliver the same start twice", async () => {
  const queue = [];
  const t = await setup({ server: commandServer(dashboard(), queue, { replayAfterAck: true }) });
  await signInAs(t, "alice@x.com"); // focus is tab 7 frame 0
  t.tabMessages.length = 0;
  queue.push({ id: "dev:1:1000", seq: 1, action: "start", body: "class Solution {\nprivate:\n  int n;\n};" });
  // Every frame of every tab ticks while the server keeps offering the same command (even after it was acked).
  const ticks = [];
  for (let round = 0; round < 6; round += 1) {
    for (const [tab, frame] of [[7, 0], [7, 1], [8, 0], [9, 0]]) {
      ticks.push(t.send({ type: "tick", presence: { sessionState: "idle" } }, { tab: { id: tab }, frameId: frame }));
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  const replies = await Promise.all(ticks);
  await new Promise((r) => setTimeout(r, 900)); // let the heartbeat sync a few times as well
  const inline = replies.filter((r) => r.command?.action === "start");
  const sent = startMessages(t);
  assert.equal(inline.length + sent.length, 1, `delivered ${inline.length} inline and ${sent.length} by message`);
  // ...and to exactly one frame, the one the user last focused.
  if (sent.length) assert.deepEqual([sent[0].tabId, sent[0].frameId ?? 0], [7, 0]);
});

test("each delivered command carries its id so the page can recognise a repeat", async () => {
  const queue = [];
  const t = await setup({ server: commandServer(dashboard(), queue) });
  await signInAs(t, "alice@x.com");
  queue.push({ id: "dev:3:555", seq: 3, action: "start", body: "x" });
  const started = Date.now();
  while (Date.now() - started < 1500 && !startMessages(t).length) await new Promise((r) => setTimeout(r, 25));
  const delivered = startMessages(t)[0]?.message.command;
  assert.equal(delivered?.id, "dev:3:555");
  assert.equal(delivered?.seq, 3);
});

test("a command addressed to another device is not typed here", async () => {
  const queue = [];
  const t = await setup({ server: commandServer(dashboard(), queue) });
  await signInAs(t, "alice@x.com");
  t.tabMessages.length = 0;
  // The fake server answers as device "dev"; this command says it was made for another one.
  queue.push({ id: "other:1:1", seq: 1, deviceId: "some-other-device", action: "start", body: "NOT FOR THIS DEVICE" });
  const replies = [];
  for (let i = 0; i < 4; i += 1) {
    replies.push(await t.send({ type: "tick", presence: { sessionState: "idle" } }));
    await new Promise((res) => setTimeout(res, 150));
  }
  assert.equal(replies.filter((r) => r.command).length, 0);
  assert.equal(startMessages(t).length, 0);
});

// Runs the real content script (bundled the way the build does) in jsdom with a stubbed `chrome`.
import assert from "node:assert/strict";
import test from "node:test";
import * as esbuild from "esbuild";
import { JSDOM } from "jsdom";

const bundle = (
  await esbuild.build({
    entryPoints: [new URL(process.env.CONTENT_SRC || "./content.js", import.meta.url).pathname],
    bundle: true,
    write: false,
    format: "iife",
    target: "chrome120",
    logLevel: "silent",
  })
).outputFiles[0].text;

const FAST = { minCpm: 12000, maxCpm: 12000, minMistakePer100: 0, maxMistakePer100: 0, tabSize: 2, expandTrigger: "tab" };

function loadPage() {
  const dom = new JSDOM(`<!doctype html><body><textarea id="f"></textarea></body>`, {
    runScripts: "outside-only",
    pretendToBeVisual: true,
    url: "http://pad.test/",
  });
  const { window } = dom;
  const { document } = window;
  // jsdom has no execCommand; type into the focused textarea the way the browser does.
  document.execCommand = (name, _ui, value) => {
    const el = document.activeElement;
    if (!el || el.tagName !== "TEXTAREA") return false;
    const at = el.selectionStart;
    if (name === "insertText") {
      el.value = el.value.slice(0, at) + value + el.value.slice(el.selectionEnd);
      el.selectionStart = el.selectionEnd = at + value.length;
      return true;
    }
    if (name === "delete" && at > 0) {
      el.value = el.value.slice(0, at - 1) + el.value.slice(at);
      el.selectionStart = el.selectionEnd = at - 1;
      return true;
    }
    return false;
  };
  const sent = [];
  let listener;
  window.chrome = {
    runtime: {
      onMessage: { addListener: (fn) => (listener = fn) },
      sendMessage: async (message) => {
        sent.push(message);
        if (message.type === "tick") return { ok: true, settings: FAST, snippets: [], snippetsVersion: "v1" };
        return { ok: true };
      },
    },
  };
  window.eval(bundle);
  const field = document.getElementById("f");
  field.focus();
  return {
    field,
    sent,
    deliver: (command) => listener({ type: "command", command }, {}, () => {}),
    mode: () => new Promise((resolve) => listener({ type: "session-state" }, {}, resolve)),
    close: () => window.close(),
  };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function untilIdle(page, limit = 8000) {
  const start = Date.now();
  await wait(100);
  while (Date.now() - start < limit && (await page.mode()).mode !== "idle") await wait(50);
}

const pages = [];
test.afterEach(() => {
  while (pages.length) pages.pop().close();
});

const BODY = "int a;\nint b;";

test("a start command is typed once", async () => {
  const page = loadPage();
  pages.push(page);
  page.deliver({ id: "dev:1:100", seq: 1, action: "start", body: BODY });
  await untilIdle(page);
  assert.equal(page.field.value, BODY);
});

test("the same command arriving again while it is being typed does not start a second run", async () => {
  const page = loadPage();
  pages.push(page);
  const command = { id: "dev:1:100", seq: 1, action: "start", body: BODY };
  page.deliver(command);
  await wait(150);
  page.deliver({ ...command }); // a repeat: same id
  await wait(150);
  page.deliver({ ...command });
  await untilIdle(page);
  assert.equal(page.field.value, BODY, "typed exactly once");
});

test("the same command arriving again after it finished does not type the snippet again", async () => {
  const page = loadPage();
  pages.push(page);
  const command = { id: "dev:2:200", seq: 2, action: "start", body: BODY };
  page.deliver(command);
  await untilIdle(page);
  page.deliver({ ...command });
  await untilIdle(page);
  assert.equal(page.field.value, BODY);
});

test("a new command (new id) is still obeyed", async () => {
  const page = loadPage();
  pages.push(page);
  page.deliver({ id: "dev:1:100", seq: 1, action: "start", body: "one;" });
  await untilIdle(page);
  page.deliver({ id: "dev:2:300", seq: 2, action: "start", body: "two;" });
  await untilIdle(page);
  assert.equal(page.field.value, "one;two;");
});

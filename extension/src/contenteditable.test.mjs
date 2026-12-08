// A contenteditable editor puts every line after the first in its own <div> (or <p>). The typer's view of
// the caret has to follow that, or it believes each typed character is missing and types it twice
// ("pprriivvaattee::"). jsdom has no layout, so this file gives it two things Chrome has: `innerText`
// with line breaks between blocks, and Enter that starts a new <div>.
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { snapshotEditable } from "./editors.js";
import { typeSnippet, TypingSession } from "./engine.js";

const BODY = [
  "class Solution {",
  "private:",
  "  int n;",
  "  vector<int> parent;",
  "  int find(int x) {",
  "    if (parent[x] != x) parent[x] = find(parent[x]);",
  "    return parent[x];",
  "  }",
  "",
  "public:",
  "  int solve() { return n; }",
  "};",
].join("\n");

const BLOCKS = new Set(["DIV", "P", "LI", "PRE"]);

function chromeInnerText(root) {
  let out = "";
  let pending = false;
  const flush = () => {
    if (pending && out && !out.endsWith("\n")) out += "\n";
    pending = false;
  };
  const walk = (node) => {
    if (node.nodeType === 3) {
      if (node.data) flush();
      out += node.data;
      return;
    }
    if (node.tagName === "BR") {
      flush();
      out += "\n";
      return;
    }
    const block = node !== root && BLOCKS.has(node.tagName);
    if (block) {
      flush();
      if (out && !out.endsWith("\n")) out += "\n";
    }
    const start = out.length;
    node.childNodes.forEach(walk);
    if (block) {
      if (out.length === start) out += "\n";
      pending = true;
    }
  };
  walk(root);
  return out;
}

function makeEditor(lineTag) {
  const dom = new JSDOM(`<!doctype html><body><div id="f" contenteditable="true"></div></body>`);
  const { document } = dom.window;
  Object.defineProperty(dom.window.HTMLElement.prototype, "innerText", {
    get() {
      return chromeInnerText(this);
    },
  });
  // Range.toString() is plain text with no line breaks between blocks, in jsdom as in Chrome.
  const root = document.getElementById("f");
  const selection = document.getSelection();
  const caretTo = (node, offset) => {
    const range = document.createRange();
    range.setStart(node, offset);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
  };
  const state = () => {
    const range = selection.getRangeAt(0);
    return { node: range.startContainer, offset: range.startOffset };
  };
  const textNodeAtCaret = () => {
    let { node, offset } = state();
    if (node.nodeType === 3) return { node, offset };
    const text = document.createTextNode("");
    if (node.childNodes[offset]) node.insertBefore(text, node.childNodes[offset]);
    else node.appendChild(text);
    return { node: text, offset: 0 };
  };
  const api = {
    root,
    document,
    text: () => chromeInnerText(root),
    insert(chars) {
      const { node, offset } = textNodeAtCaret();
      node.data = node.data.slice(0, offset) + chars + node.data.slice(offset);
      caretTo(node, offset + chars.length);
    },
    enter() {
      const { node, offset } = textNodeAtCaret();
      const after = node.data.slice(offset);
      node.data = node.data.slice(0, offset);
      // The line being left: its block, or the editor itself for the first line.
      let block = node;
      while (block.parentNode !== root) block = block.parentNode;
      const line = document.createElement(lineTag);
      const fresh = document.createTextNode(after);
      if (after) line.appendChild(fresh);
      else line.appendChild(document.createElement("br"));
      const sibling = block === node ? node.nextSibling : block.nextSibling;
      root.insertBefore(line, sibling);
      if (after) caretTo(fresh, 0);
      else caretTo(line, 0);
    },
    backspace() {
      const { node, offset } = textNodeAtCaret();
      if (offset > 0) {
        node.data = node.data.slice(0, offset - 1) + node.data.slice(offset);
        caretTo(node, offset - 1);
      }
    },
  };
  root.focus();
  caretTo(root, 0);
  return api;
}

function ioFor(editor) {
  const target = { kind: "contenteditable", root: editor.root };
  return {
    snapshot: () => snapshotEditable(target),
    suggestionsOpen: () => false,
    async press(name) {
      if (name === "Enter") editor.enter();
      else if (name === "Backspace") editor.backspace();
    },
    async pressChar(char) {
      editor.insert(char);
    },
    async insertText(text) {
      editor.insert(text);
    },
    async settle() {},
    async sleep() {},
    rng: () => 0.5,
  };
}

const SETTINGS = { minCpm: 12000, maxCpm: 12000, minMistakePer100: 0, maxMistakePer100: 0, tabSize: 2 };

for (const tag of ["div", "p"]) {
  test(`typing a multi-line snippet into a contenteditable with a <${tag}> per line gives the snippet, not doubled characters`, async () => {
    const editor = makeEditor(tag);
    const io = ioFor(editor);
    const result = await typeSnippet(BODY, io, SETTINGS, new TypingSession());
    assert.equal(result.status, "done");
    assert.equal(editor.text().replace(/\n$/, ""), BODY);
  });
}

test("the caret snapshot follows lines that live in separate blocks", () => {
  const editor = makeEditor("div");
  for (const char of "ab") editor.insert(char);
  editor.enter();
  for (const char of "cde") editor.insert(char);
  const target = { kind: "contenteditable", root: editor.root };
  assert.deepEqual(snapshotEditable(target), { line: "cde", col: 3 });
  editor.enter();
  assert.deepEqual(snapshotEditable(target), { line: "", col: 0 });
  for (const char of "f") editor.insert(char);
  assert.deepEqual(snapshotEditable(target), { line: "f", col: 1 });
});

test("a plain single-line contenteditable still reports its line and caret", () => {
  const editor = makeEditor("div");
  for (const char of "hello") editor.insert(char);
  assert.deepEqual(snapshotEditable({ kind: "contenteditable", root: editor.root }), { line: "hello", col: 5 });
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("pause/resume shortcut is Alt+S on every platform (Chrome shows Alt as Option on a Mac)", () => {
  const manifest = JSON.parse(read("../manifest.json"));
  const command = manifest.commands["toggle-typing"];
  assert.deepEqual(command.suggested_key, { default: "Alt+S", windows: "Alt+S", linux: "Alt+S", mac: "Alt+S" });
  assert.match(command.description, /start or pause/i);
});

test("no screen still mentions the old Ctrl/Command+Shift+Space shortcut", () => {
  for (const file of ["../popup.html", "../popup.js", "../../dashboard/src/components/control-desk.tsx", "../../dashboard/README.md"]) {
    assert.doesNotMatch(read(file), /Shift\+Space/, file);
  }
});

test("the popup names the key for the platform", () => {
  const popup = read("../popup.js");
  assert.match(popup, /isMac \? "Option" : "Alt"/);
  assert.match(read("../popup.html"), /Alt\+S starts or pauses typing/);
});

test("the toggle-typing command still starts, pauses and resumes (handler unchanged)", () => {
  assert.match(read("./background.js"), /name === "toggle-typing"\) void toggleTyping\(\)/);
});

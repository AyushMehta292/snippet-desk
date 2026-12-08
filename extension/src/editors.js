function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function snapshotFromValue(value, cursor) {
  const safe = Math.max(0, Math.min(cursor ?? 0, value.length));
  const lineStart = value.lastIndexOf("\n", Math.max(0, safe - 1)) + 1;
  const nextBreak = value.indexOf("\n", safe);
  const lineEnd = nextBreak === -1 ? value.length : nextBreak;
  return { line: value.slice(lineStart, lineEnd), col: safe - lineStart };
}

function findMonacoEditor(root) {
  const monaco = globalThis.monaco;
  if (monaco?.editor?.getEditors) {
    const found = monaco.editor.getEditors().find((editor) => editor.getDomNode?.() === root);
    if (found) return found;
  }
  for (const key of Object.getOwnPropertyNames(root)) {
    try {
      const value = root[key];
      if (value && typeof value.getModel === "function" && typeof value.getPosition === "function") {
        return value;
      }
    } catch {
      /* host objects can throw */
    }
  }
  return null;
}

function findAceEditor(root) {
  if (root.env?.editor?.getCursorPosition) return root.env.editor;
  try {
    if (globalThis.ace?.edit) return globalThis.ace.edit(root);
  } catch {
    return null;
  }
  return null;
}

function findCm6(root) {
  for (let node = root; node; node = node.parentElement) {
    if (node.cmView?.state) return node.cmView;
  }
  return null;
}

function snapshotRendered(root, lineSelector, cursorSelector) {
  const cursor = root.querySelector(cursorSelector);
  const lines = [...root.querySelectorAll(lineSelector)];
  if (!cursor || lines.length === 0) return null;
  const cursorRect = cursor.getBoundingClientRect();
  const lineEl =
    lines.find((line) => {
      const rect = line.getBoundingClientRect();
      return cursorRect.top >= rect.top - 2 && cursorRect.top < rect.bottom - 2;
    }) || lines[0];
  const text = (lineEl.textContent || "").replace(/\u00a0/g, " ").replace(/\n$/, "");
  const origin = lineEl.getBoundingClientRect().left;
  const style = getComputedStyle(lineEl);
  const canvas = snapshotRendered.canvas || (snapshotRendered.canvas = document.createElement("canvas"));
  const context = canvas.getContext("2d");
  context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const width = context.measureText("0").width || 8;
  const col = clamp(Math.round((cursorRect.left - origin) / width), 0, text.length);
  return { line: text, col };
}

function snapshotMonacoDom(root) {
  const cursor = root.querySelector(".cursors-layer .cursor");
  const lines = [...root.querySelectorAll(".view-lines > .view-line")];
  if (!cursor || lines.length === 0) return null;
  const cursorRect = cursor.getBoundingClientRect();
  const lineEl =
    lines.find((line) => {
      const rect = line.getBoundingClientRect();
      return cursorRect.top >= rect.top - 2 && cursorRect.top < rect.bottom - 2;
    }) || lines[0];
  const text = (lineEl.innerText || "").replace(/\u00a0/g, " ").replace(/\n$/, "");
  const span = lineEl.querySelector("span");
  const origin = (span || lineEl).getBoundingClientRect().left;
  const style = getComputedStyle(lineEl);
  const canvas = snapshotMonacoDom.canvas || (snapshotMonacoDom.canvas = document.createElement("canvas"));
  const context = canvas.getContext("2d");
  context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const width = context.measureText("0").width || 8;
  const col = clamp(Math.round((cursorRect.left - origin) / width), 0, text.length);
  return { line: text, col };
}

// Elements that start and end a line, the way `innerText` treats them.
const INLINE_DISPLAYS = new Set(["inline", "inline-block", "inline-flex", "inline-grid", "inline-table", "contents", "ruby", "ruby-text"]);

function isBlock(element) {
  const display = element.ownerDocument.defaultView?.getComputedStyle?.(element)?.display;
  if (display) return !INLINE_DISPLAYS.has(display);
  return /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|DD|DIV|DL|DT|FIELDSET|FIGURE|FOOTER|FORM|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|TABLE|TR|UL)$/.test(element.tagName);
}

// The editor's text with one "\n" per visible line break, plus the offset of the caret in that text.
//
// `Range.toString()` has no line breaks between blocks, so for editors that put each line in its own
// <div> or <p> (the browser does this for every line after the first) it returned the whole text as one
// line and the caret pinned to the end of line 1. The typer then thought each typed character had not
// arrived and typed it a second time, which is the "pprriivvaattee::" output.
function serializeWithCaret(root, caretNode, caretOffset) {
  let text = "";
  let caret = -1;
  let pendingBreak = false;
  const flush = () => {
    if (pendingBreak && text.length > 0 && !text.endsWith("\n")) text += "\n";
    pendingBreak = false;
  };
  const mark = (node, offset) => {
    if (caret !== -1 || node !== caretNode || offset !== caretOffset) return;
    // A caret before the next child sits on that child's line, not at the end of the previous block.
    if (offset < node.childNodes.length) flush();
    caret = text.length;
  };
  const walk = (node) => {
    if (node.nodeType === 3) {
      const value = (node.data || "").replace(/\u00a0/g, " ");
      if (value) flush();
      if (caretNode === node && caret === -1) caret = text.length + Math.min(caretOffset, value.length);
      text += value;
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node;
    const display = element.ownerDocument.defaultView?.getComputedStyle?.(element)?.display;
    if (display === "none") return;
    if (element.tagName === "BR") {
      flush();
      text += "\n";
      return;
    }
    const block = element !== root && isBlock(element);
    if (block) {
      flush();
      if (text.length > 0 && !text.endsWith("\n")) text += "\n";
    }
    const bodyStart = text.length;
    const children = element.childNodes;
    for (let index = 0; index < children.length; index += 1) {
      mark(element, index);
      walk(children[index]);
    }
    mark(element, children.length);
    if (block) {
      // A block with nothing in it is still an empty line.
      if (text.length === bodyStart) text += "\n";
      pendingBreak = true;
    }
  };
  walk(root);
  return { text, caret };
}

function snapshotContentEditable(root) {
  const selection = root.ownerDocument.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  if (!root.contains(selection.anchorNode)) return null;
  const range = selection.getRangeAt(0);
  const { text, caret } = serializeWithCaret(root, range.endContainer, range.endOffset);
  const offset = caret === -1 ? text.length : caret;
  const start = offset === 0 ? 0 : text.lastIndexOf("\n", offset - 1) + 1;
  const nextBreak = text.indexOf("\n", offset);
  const line = text.slice(start, nextBreak === -1 ? text.length : nextBreak);
  return { line, col: clamp(offset - start, 0, line.length) };
}

export function editableFrom(node) {
  const element = node instanceof Element ? node : node?.parentElement;
  if (!(element instanceof Element)) return null;
  if (element instanceof HTMLInputElement && (element.type === "password" || element.disabled || element.readOnly)) {
    return null;
  }

  const monaco = element.closest(".monaco-editor");
  if (monaco) {
    return {
      kind: "monaco",
      root: monaco,
      focusNode: monaco.querySelector("textarea.inputarea") || element,
      editor: findMonacoEditor(monaco),
    };
  }

  const ace = element.closest(".ace_editor");
  if (ace) {
    return {
      kind: "ace",
      root: ace,
      focusNode: ace.querySelector("textarea") || element,
      editor: findAceEditor(ace),
    };
  }

  const cm5 = element.closest(".CodeMirror");
  if (cm5) {
    return {
      kind: "cm5",
      root: cm5,
      focusNode: cm5.querySelector("textarea") || element,
      editor: cm5.CodeMirror || null,
    };
  }

  const cm6 = element.closest(".cm-editor");
  if (cm6) {
    return {
      kind: "cm6",
      root: cm6,
      focusNode: cm6.querySelector("textarea") || cm6.querySelector("[contenteditable='true']") || element,
      editor: findCm6(cm6),
    };
  }

  if (element instanceof HTMLTextAreaElement && !element.readOnly && !element.disabled) {
    return { kind: "textarea", root: element, focusNode: element, editor: null };
  }

  if (element instanceof HTMLInputElement && !element.disabled && !element.readOnly) {
    const allowed = new Set(["text", "search", "email", "url", "tel", ""]);
    if (!allowed.has(element.type)) return null;
    return { kind: "input", root: element, focusNode: element, editor: null };
  }

  const rich = element.closest("[contenteditable='true'], [contenteditable='']");
  if (rich instanceof HTMLElement) {
    return { kind: "contenteditable", root: rich, focusNode: rich, editor: null };
  }
  return null;
}

export function focusEditable(target) {
  if (!target) return;
  try {
    target.editor?.focus?.();
    target.focusNode?.focus?.();
  } catch {
    /* the field can disappear between focus and typing */
  }
}

export function snapshotEditable(target) {
  if (!target) return null;
  try {
    if (target.kind === "monaco" && target.editor?.getModel && target.editor.getPosition) {
      const model = target.editor.getModel();
      const position = target.editor.getPosition();
      if (model && position) {
        const line = model.getLineContent(position.lineNumber);
        return { line, col: clamp(position.column - 1, 0, line.length) };
      }
    }
    if (target.kind === "ace" && target.editor?.session) {
      const position = target.editor.getCursorPosition();
      const line = target.editor.session.getLine(position.row) ?? "";
      return { line, col: clamp(position.column, 0, line.length) };
    }
    if (target.kind === "cm5" && target.editor?.getCursor) {
      const position = target.editor.getCursor();
      const line = target.editor.getLine(position.line) ?? "";
      return { line, col: clamp(position.ch, 0, line.length) };
    }
    if (target.kind === "cm6" && target.editor?.state) {
      const offset = target.editor.state.selection.main.head;
      const lineInfo = target.editor.state.doc.lineAt(offset);
      return { line: lineInfo.text, col: clamp(offset - lineInfo.from, 0, lineInfo.text.length) };
    }
    if (target.kind === "textarea" || target.kind === "input") {
      return snapshotFromValue(target.focusNode.value ?? "", target.focusNode.selectionStart ?? 0);
    }
    if (target.kind === "contenteditable") return snapshotContentEditable(target.root);
    if (target.kind === "monaco") return snapshotMonacoDom(target.root);
    if (target.kind === "ace") return snapshotRendered(target.root, ".ace_line", ".ace_cursor");
    if (target.kind === "cm5") return snapshotRendered(target.root, ".CodeMirror-line", ".CodeMirror-cursor");
    if (target.kind === "cm6") return snapshotRendered(target.root, ".cm-line", ".cm-cursor");
  } catch {
    return null;
  }
  return null;
}

export function suggestionsOpen(roots = []) {
  const scopes = [document];
  for (const root of roots) {
    if (root) scopes.push(root);
    if (root?.shadowRoot) scopes.push(root.shadowRoot);
  }
  const selectors = [
    ".suggest-widget.visible",
    ".ace_autocomplete",
    ".CodeMirror-hints",
    ".cm-tooltip-autocomplete",
  ];
  for (const scope of scopes) {
    for (const selector of selectors) {
      const nodes = scope.querySelectorAll?.(selector) || [];
      for (const node of nodes) {
        const view = node.ownerDocument?.defaultView;
        const style = view?.getComputedStyle(node);
        if (!style || style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
          continue;
        }
        if (node.getAttribute("aria-hidden") === "true") continue;
        return true;
      }
    }
    if (scope.querySelector?.(".ghost-text-decoration, .suggest-preview-text")) return true;
  }
  return false;
}

export function caretFrom(node) {
  const path = node?.composedPath?.() || [];
  for (const entry of path) {
    const target = editableFrom(entry);
    if (target) return target;
  }
  return editableFrom(node?.target || node);
}

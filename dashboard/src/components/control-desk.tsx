"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { readResponseJson } from "@/lib/read-response";
import { DevicePicker, LiveButtons, LiveReadout, NoDeviceBanner, useLiveControl } from "./live-control";

// "Option" on a Mac, "Alt" elsewhere. The server renders "Alt", then a Mac corrects it after hydration.
const subscribeNever = () => () => {};
function useShortcutKeyName() {
  const mac = useSyncExternalStore(
    subscribeNever,
    () => /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || ""),
    () => false,
  );
  return mac ? "Option" : "Alt";
}

type Snippet = { id: string; name: string; shortcut: string; body: string };

export function ControlDesk() {
  const [snippets, setSnippets] = useState<Snippet[]>([]);
  const [snippetId, setSnippetId] = useState("");
  const [loadError, setLoadError] = useState("");
  const live = useLiveControl();
  const keyName = useShortcutKeyName();

  useEffect(() => {
    let cancel = false;
    void (async () => {
      try {
        const response = await fetch("/api/snippets");
        const data = await readResponseJson(response);
        if (cancel || !response.ok || !Array.isArray(data.snippets)) return;
        const next = data.snippets as Snippet[];
        setSnippets(next);
        if (next[0]) setSnippetId(next[0].id);
      } catch {
        if (!cancel) setLoadError("Could not load snippets.");
      }
    })();
    return () => {
      cancel = true;
    };
  }, []);

  const selected = snippets.find((snippet) => snippet.id === snippetId) || null;
  const error = live.error || loadError;

  return (
    <>
      <div className="stage-head">
        <div>
          <h1>Live control</h1>
          <p>Start, pause, or end typing in the last field you clicked. {keyName}+S does the same from the page.</p>
        </div>
      </div>
      <div className="control-grid">
        <section className="panel editor">
          <NoDeviceBanner live={live} />
          <DevicePicker live={live} />
          <LiveReadout live={live} />
          <label className="field">
            <span>Snippet</span>
            <select value={snippetId} onChange={(event) => setSnippetId(event.target.value)}>
              {snippets.length === 0 ? <option value="">No snippets yet</option> : null}
              {snippets.map((snippet) => (
                <option key={snippet.id} value={snippet.id}>
                  {snippet.name} · {snippet.shortcut}
                </option>
              ))}
            </select>
          </label>
          <pre className="preview">{selected?.body || "Save a snippet first."}</pre>
          {error ? <p className="error">{error}</p> : null}
          <LiveButtons live={live} canStart={Boolean(snippetId)} onStart={() => void live.send("start", { snippetId })} />
        </section>
        <section className="panel editor">
          <h2>Test pad</h2>
          <p className="lede">Click in this box, then press Start. The extension types here without leaving this page.</p>
          <textarea id="snippet-test-pad" className="test-pad" data-desk-pad="" spellCheck={false} defaultValue="" />
        </section>
      </div>
    </>
  );
}

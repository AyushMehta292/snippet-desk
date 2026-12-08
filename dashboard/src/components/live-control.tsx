"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { errorText, readResponseJson } from "@/lib/read-response";

export type LiveStatus = {
  online: boolean;
  focused: boolean;
  fieldKind: string;
  host: string;
  sessionState: string;
  detail: string;
  progressIndex: number;
  progressTotal: number;
};

export type LiveAction = "start" | "pause" | "resume" | "stop";

const fields: Record<string, string> = {
  textarea: "text area",
  input: "text input",
  monaco: "Monaco editor",
  ace: "Ace editor",
  cm5: "CodeMirror editor",
  cm6: "CodeMirror editor",
  contenteditable: "editable text",
};

const idleStatus: LiveStatus = {
  online: false,
  focused: false,
  fieldKind: "",
  host: "",
  sessionState: "idle",
  detail: "",
  progressIndex: 0,
  progressTotal: 0,
};

// The server drops a command the extension has not picked up after this long (see COMMAND_TTL_MS).
const COMMAND_TTL_MS = 15_000;
// The extension reports back about every 400 ms, so a status this much newer than the command has seen it.
const SETTLE_MS = 900;

type Pending = { action: LiveAction; createdAt: number; length: number };

type PollData = { lastSeen?: unknown; now?: unknown };

// Did the extension's latest report show that it acted on the command?
function acted(pending: Pending, status: LiveStatus) {
  const state = status.sessionState;
  if (pending.action === "start") {
    return state === "typing" || state === "paused" || (pending.length > 0 && status.progressTotal === pending.length);
  }
  if (pending.action === "pause") return state === "paused" || state === "idle";
  if (pending.action === "resume") return state === "typing" || state === "idle";
  return state === "idle";
}

const actionNames: Record<LiveAction, string> = { start: "Start", pause: "Pause", resume: "Resume", stop: "End" };

export function fieldLabel(status: LiveStatus) {
  return fields[status.fieldKind] || status.fieldKind;
}

export function useLiveControl() {
  const [status, setStatus] = useState<LiveStatus>(idleStatus);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const pending = useRef<Pending | null>(null);

  useEffect(() => {
    let stop = false;
    async function poll() {
      try {
        const response = await fetch("/api/agent/status");
        if (!response.ok || stop) return;
        const data = await readResponseJson(response);
        if (stop || typeof data.online !== "boolean") return;
        const next = data as unknown as LiveStatus;
        setStatus(next);

        // Follow up on the last command: say so if the extension never acted on it.
        const waiting = pending.current;
        if (!waiting) return;
        const seen = Number((data as PollData).lastSeen) || 0;
        const now = Number((data as PollData).now) || Date.now();
        if (seen > waiting.createdAt && acted(waiting, next)) {
          pending.current = null;
        } else if (seen > waiting.createdAt + SETTLE_MS && next.sessionState === "error") {
          pending.current = null;
          setError(next.detail || `The extension could not run ${actionNames[waiting.action]}.`);
        } else if (!next.online) {
          pending.current = null;
          setError("The extension went offline before it ran that. Open Chrome and try again.");
        } else if (now - waiting.createdAt > COMMAND_TTL_MS) {
          pending.current = null;
          setError(
            `The extension did not pick up ${actionNames[waiting.action]} within 15 seconds, so it expired. Click a field in another tab and try again.`,
          );
        }
      } catch {
        /* keep the last status if a poll fails */
      }
    }
    void poll();
    const timer = setInterval(() => void poll(), 800);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, []);

  const send = useCallback(
    async (action: LiveAction, options: { snippetId?: string; body?: string } = {}) => {
      if (sending) return false;
      setSending(true);
      setError("");
      pending.current = null;
      try {
        const payload: Record<string, string> = { action };
        if (options.snippetId) payload.snippetId = options.snippetId;
        if (options.body !== undefined) payload.body = options.body;
        const response = await fetch("/api/agent/command", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await readResponseJson(response);
        if (!response.ok) {
          if (response.status === 409) setStatus((current) => ({ ...current, online: false }));
          setError(errorText(data, "Could not send that control."));
          return false;
        }
        const createdAt = Number(data.createdAt);
        if (createdAt > 0) pending.current = { action, createdAt, length: Number(data.length) || 0 };
        return true;
      } catch {
        setError("Could not send that control.");
        return false;
      } finally {
        setSending(false);
      }
    },
    [sending],
  );

  const typing = status.sessionState === "typing";
  const paused = status.sessionState === "paused";
  const progress = status.progressTotal > 0 ? Math.min(100, Math.round((status.progressIndex / status.progressTotal) * 100)) : 0;

  return { status, error, sending, send, typing, paused, progress, clearError: () => setError("") };
}

type Live = ReturnType<typeof useLiveControl>;

export function LiveReadout({ live, compact = false }: { live: Live; compact?: boolean }) {
  const { status, typing, paused, progress } = live;
  const label = fieldLabel(status);
  return (
    <>
      <div className="status-line">
        <span className={status.online ? "dot on" : "dot"} />
        <strong>{status.online ? "Extension connected" : "Extension not connected"}</strong>
        {compact && (typing || paused) ? <small>{paused ? "Paused" : "Typing"} · {progress}%</small> : null}
      </div>
      <p className="lede">
        {status.focused
          ? `Will type into the last ${label || "field"}${status.host ? ` on ${status.host}` : ""}.`
          : "Click a text field in any other tab, then come back and press Start."}
      </p>
      {status.detail ? <p className="note">{status.detail}</p> : null}
      <div className="meter" aria-hidden="true"><span style={{ width: `${typing || paused ? progress : 0}%` }} /></div>
    </>
  );
}

export function LiveButtons({
  live,
  canStart,
  onStart,
}: {
  live: Live;
  canStart: boolean;
  onStart: () => void;
}) {
  const { sending, typing, paused, send } = live;
  return (
    <div className="control-actions">
      <button className="primary" type="button" disabled={!canStart || sending} onClick={onStart}>Start</button>
      {paused ? (
        <button className="ghost" type="button" disabled={sending} onClick={() => void send("resume")}>Resume</button>
      ) : (
        <button className="ghost" type="button" disabled={!typing || sending} onClick={() => void send("pause")}>Pause</button>
      )}
      <button className="danger" type="button" disabled={sending || (!typing && !paused)} onClick={() => void send("stop")}>End</button>
    </div>
  );
}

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

// The extension reports back about every 400 ms, so a status this much newer than the command has seen it.
const SETTLE_MS = 900;

export type Device = {
  id: string;
  name: string;
  createdAt: number;
  lastSeen: number;
  online: boolean;
  host: string;
  sessionState: string;
};

type CommandState = { seq: number; action: string; createdAt: number; state: "delivered" | "pending" | "expired" };

type Pending = { action: LiveAction; seq: number; deviceId: string; createdAt: number };

type PollData = {
  lastSeen?: unknown;
  devices?: unknown;
  deviceId?: unknown;
  lastCommand?: unknown;
  email?: unknown;
};

const actionNames: Record<LiveAction, string> = { start: "Start", pause: "Pause", resume: "Resume", stop: "End" };

export function fieldLabel(status: LiveStatus) {
  return fields[status.fieldKind] || status.fieldKind;
}

export function lastSeenText(lastSeen: number, now = Date.now()) {
  if (!lastSeen) return "never connected";
  const seconds = Math.max(0, Math.round((now - lastSeen) / 1000));
  if (seconds < 5) return "active now";
  if (seconds < 60) return `seen ${seconds} s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `seen ${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `seen ${hours} h ago`;
  return `seen ${new Date(lastSeen).toLocaleDateString()}`;
}

export function useLiveControl() {
  const [status, setStatus] = useState<LiveStatus>(idleStatus);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [devices, setDevices] = useState<Device[]>([]);
  // "" means "pick for me": the most recently active online device.
  const [chosenDevice, setChosenDevice] = useState("");
  const [deviceId, setDeviceId] = useState("");
  const [email, setEmail] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [now, setNow] = useState(0);
  const pending = useRef<Pending | null>(null);
  const chosen = useRef("");

  const chooseDevice = useCallback((id: string) => {
    chosen.current = id;
    setChosenDevice(id);
    pending.current = null;
    setError("");
  }, []);

  useEffect(() => {
    let stop = false;
    async function poll() {
      try {
        const query = chosen.current ? `?deviceId=${encodeURIComponent(chosen.current)}` : "";
        const response = await fetch(`/api/agent/status${query}`);
        if (!response.ok || stop) return;
        const data = await readResponseJson(response);
        if (stop || typeof data.online !== "boolean") return;
        const extra = data as PollData;
        const next = data as unknown as LiveStatus;
        const list = Array.isArray(extra.devices) ? (extra.devices as Device[]) : [];
        const current = typeof extra.deviceId === "string" ? extra.deviceId : "";
        setStatus(next);
        setDevices(list);
        setDeviceId(current);
        setLoaded(true);
        setNow(Number((data as { now?: unknown }).now) || 0);
        if (typeof extra.email === "string") setEmail(extra.email);
        // The chosen device was revoked or signed out: fall back to automatic choice.
        if (chosen.current && !list.some((device) => device.id === chosen.current)) {
          chosen.current = "";
          setChosenDevice("");
        }

        // Follow up on the last command using the device's own acknowledgement.
        const waiting = pending.current;
        if (!waiting || waiting.deviceId !== current) return;
        const command = (extra.lastCommand || null) as CommandState | null;
        const seen = Number(extra.lastSeen) || 0;
        if (!command || command.seq !== waiting.seq) {
          pending.current = null;
        } else if (command.state === "delivered") {
          pending.current = null;
        } else if (seen > waiting.createdAt + SETTLE_MS && next.sessionState === "error") {
          pending.current = null;
          setError(next.detail || `The extension could not run ${actionNames[waiting.action]}.`);
        } else if (!next.online) {
          pending.current = null;
          setError("That device went offline before it ran this. Open Chrome there and try again.");
        } else if (command.state === "expired") {
          pending.current = null;
          setError(
            `The device did not pick up ${actionNames[waiting.action]} within 15 seconds, so it expired. Click a field in another tab and try again.`,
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
  }, [chosenDevice]);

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
        // Send to the device the picker shows, so the command never lands somewhere unexpected.
        const target = chosen.current || deviceId;
        if (target) payload.deviceId = target;
        const response = await fetch("/api/agent/command", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await readResponseJson(response);
        if (!response.ok) {
          if (response.status === 409) setStatus((current) => ({ ...current, online: false }));
          if (response.status === 404 && data.code === "device_gone") chooseDevice("");
          setError(errorText(data, "Could not send that control."));
          return false;
        }
        const seq = Number(data.seq);
        const sentTo = typeof data.deviceId === "string" ? data.deviceId : target;
        if (seq > 0 && sentTo) {
          pending.current = { action, seq, deviceId: sentTo, createdAt: Number(data.createdAt) || Date.now() };
        }
        return true;
      } catch {
        setError("Could not send that control.");
        return false;
      } finally {
        setSending(false);
      }
    },
    [sending, deviceId, chooseDevice],
  );

  const typing = status.sessionState === "typing";
  const paused = status.sessionState === "paused";
  const progress = status.progressTotal > 0 ? Math.min(100, Math.round((status.progressIndex / status.progressTotal) * 100)) : 0;
  const anyOnline = devices.some((device) => device.online);

  return {
    status,
    error,
    sending,
    send,
    typing,
    paused,
    progress,
    devices,
    deviceId,
    chosenDevice,
    chooseDevice,
    anyOnline,
    email,
    loaded,
    now,
    clearError: () => setError(""),
  };
}

type Live = ReturnType<typeof useLiveControl>;

export function LiveReadout({ live, compact = false }: { live: Live; compact?: boolean }) {
  const { status, typing, paused, progress } = live;
  const label = fieldLabel(status);
  const deviceName = live.devices.find((device) => device.id === live.deviceId)?.name || "";
  return (
    <>
      <div className="status-line">
        <span className={status.online ? "dot on" : "dot"} />
        <strong>{status.online ? "Extension connected" : "Extension not connected"}</strong>
        {deviceName ? <small>{deviceName}</small> : null}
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

export function DevicePicker({ live }: { live: Live }) {
  const { devices, deviceId, chosenDevice, chooseDevice, now } = live;
  if (devices.length === 0) return null;
  return (
    <label className="field device-picker">
      <span>Device</span>
      <select value={chosenDevice} onChange={(event) => chooseDevice(event.target.value)}>
        <option value="">
          Automatic{deviceId ? ` (${devices.find((device) => device.id === deviceId)?.name || "most recent"})` : ""}
        </option>
        {devices.map((device) => (
          <option key={device.id} value={device.id}>
            {device.name} · {device.online ? "online" : lastSeenText(device.lastSeen, now)}
          </option>
        ))}
      </select>
    </label>
  );
}

// Shown when no device of this account is online. The usual cause is an extension that is closed,
// or one signed in to a different account in this browser.
export function NoDeviceBanner({ live }: { live: Live }) {
  const { loaded, anyOnline, devices, email, now } = live;
  if (!loaded || anyOnline) return null;
  return (
    <div className="banner" role="status">
      <strong>No Snippet Desk extension is online for {email || "this account"}.</strong>
      <p>
        Open the extension popup in the browser you want to type in and check it says “Signed in as {email || "this account"}”.
        If it shows a different account, sign out there and sign in with this one. The extension only connects while a page in
        that browser is focused.
      </p>
      {devices.length > 0 ? (
        <ul className="device-mini">
          {devices.map((device) => (
            <li key={device.id}>
              {device.name} · {lastSeenText(device.lastSeen, now)}
            </li>
          ))}
        </ul>
      ) : (
        <p>No extension is signed in to this account yet.</p>
      )}
    </div>
  );
}

"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { errorText, readResponseJson } from "@/lib/read-response";
import { lastSeenText, type Device } from "./live-control";

async function fetchDevices() {
  try {
    const response = await fetch("/api/devices");
    if (!response.ok) return null;
    return await readResponseJson(response);
  } catch {
    return null;
  }
}

export function DevicesPanel() {
  const router = useRouter();
  const [devices, setDevices] = useState<Device[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [now, setNow] = useState(0);

  const apply = useCallback((data: Record<string, unknown> | null) => {
    if (!data || !Array.isArray(data.devices)) return;
    setDevices(data.devices as Device[]);
    setNow(Number(data.now) || 0);
    setLoaded(true);
  }, []);

  const load = useCallback(async () => apply(await fetchDevices()), [apply]);

  useEffect(() => {
    let stop = false;
    const tick = () => {
      void fetchDevices().then((data) => {
        if (!stop) apply(data);
      });
    };
    tick();
    const timer = setInterval(tick, 5000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [apply]);

  async function rename(id: string, name: string) {
    setBusy(id);
    setError("");
    setNote("");
    try {
      const response = await fetch(`/api/devices/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const data = await readResponseJson(response);
      if (!response.ok) {
        setError(errorText(data, "Could not rename that device."));
        return;
      }
      setEditing(null);
      await load();
    } finally {
      setBusy("");
    }
  }

  async function revoke(device: Device) {
    if (!window.confirm(`Sign out ${device.name}? Its extension forgets this account the next time it connects.`)) return;
    setBusy(device.id);
    setError("");
    setNote("");
    try {
      const response = await fetch(`/api/devices/${encodeURIComponent(device.id)}`, { method: "DELETE" });
      const data = await readResponseJson(response);
      if (!response.ok) {
        setError(errorText(data, "Could not sign out that device."));
        return;
      }
      setNote(`${device.name} was signed out.`);
      await load();
    } finally {
      setBusy("");
    }
  }

  async function signOutEverywhere() {
    if (!window.confirm("Sign out of every browser and every extension, including this one?")) return;
    setBusy("all");
    try {
      const response = await fetch("/api/auth/logout-all", { method: "POST" });
      if (!response.ok) {
        setError(errorText(await readResponseJson(response), "Could not sign out everywhere."));
        return;
      }
      router.push("/login");
      router.refresh();
    } finally {
      setBusy("");
    }
  }

  return (
    <section className="panel editor devices-panel" aria-label="Devices">
      <h2>Devices</h2>
      <p className="lede">Each browser with the extension signed in to this account. Live control types on the device you pick.</p>
      {loaded && devices.length === 0 ? <p className="note">No extension is signed in to this account yet.</p> : null}
      <ul className="device-list">
        {devices.map((device) => (
          <li key={device.id}>
            <span className={device.online ? "dot on" : "dot"} />
            {editing?.id === device.id ? (
              <form
                className="device-rename"
                onSubmit={(event) => {
                  event.preventDefault();
                  void rename(device.id, editing.name);
                }}
              >
                <input
                  aria-label="Device name"
                  value={editing.name}
                  maxLength={80}
                  onChange={(event) => setEditing({ id: device.id, name: event.target.value })}
                  autoFocus
                />
                <button className="primary" type="submit" disabled={busy === device.id || !editing.name.trim()}>Save</button>
                <button className="ghost" type="button" onClick={() => setEditing(null)}>Cancel</button>
              </form>
            ) : (
              <div className="device-info">
                <strong>{device.name}</strong>
                <small>
                  {device.online ? "online" : lastSeenText(device.lastSeen, now)}
                  {device.host ? ` · last field on ${device.host}` : ""}
                </small>
              </div>
            )}
            {editing?.id === device.id ? null : (
              <div className="device-actions">
                <button className="ghost" type="button" onClick={() => setEditing({ id: device.id, name: device.name })}>Rename</button>
                <button className="danger" type="button" disabled={busy === device.id} onClick={() => void revoke(device)}>Sign out</button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {error ? <p className="error" role="alert">{error}</p> : null}
      {note ? <p className="ok">{note}</p> : null}
      <div className="danger-zone">
        <p className="lede">Lost a laptop or shared a browser? This ends every session of this account, here and on every device.</p>
        <button className="danger" type="button" disabled={busy === "all"} onClick={() => void signOutEverywhere()}>Sign out everywhere</button>
      </div>
    </section>
  );
}

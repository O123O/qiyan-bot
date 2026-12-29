import { useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { copyText } from "./copy-text";

type Device = {
  id: string;
  name: string;
  fingerprint: string;
  access: "read" | "control";
  lastSeen: number;
  expired: boolean;
};
type Snapshot = { mobileOrigin?: string | null; devices: Device[]; pending: Device | null; until: number | null };
type Invite = { certificate?: string; code: string; origin: string; until: number };
const fingerprint = (s: string) => s.match(/.{4}/g)?.join(" · ");
async function request(action: string, data: object = {}) {
  const r = await fetch("/api/devices", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    headers: { "Content-Type": "application/json", "X-QiYan-Device": "1" },
    body: JSON.stringify({ action, ...data }),
  });
  if (!r.ok) throw new Error();
  return r.json();
}

export function LinkedDevices() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        className="ghost devices-open"
        aria-label="Linked devices"
        title="Linked devices"
        onClick={() => setOpen(true)}
      >
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          stroke="currentColor"
          fill="none"
          strokeWidth="1.8"
          aria-hidden="true"
        >
          <rect x="5" y="2" width="14" height="20" rx="3" />
          <path d="M10 18h4" />
        </svg>
      </button>
      {open && <Manager close={() => setOpen(false)} />}
    </>
  );
}

function Manager({ close }: { close: () => void }) {
  const modal = useRef<HTMLDialogElement>(null);
  const [state, setState] = useState<Snapshot>();
  const [invite, setInvite] = useState<Invite>();
  const [remaining, setRemaining] = useState(0);
  const [copied, setCopied] = useState(false);
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [revoke, setRevoke] = useState<string>();
  const generation = useRef(0);
  const deadline = useRef(0);
  async function refresh() {
    const n = ++generation.current;
    try {
      const next: Snapshot = await request("list");
      if (n !== generation.current) return;
      setState(next);
      setInvite((current) => current && current.until === next.until && !next.pending ? current : undefined);
      setFailure("");
    } catch {
      if (n === generation.current) setFailure("Unable to read devices. Check your connection and server version.");
    }
  }
  useEffect(() => {
    const el = modal.current!;
    el.showModal();
    void refresh();
    return () => el.close();
  }, []);
  useEffect(() => {
    if (busy) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await refresh();
      if (active) timer = setTimeout(poll, 1500);
    };
    timer = setTimeout(poll, 1500);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [busy]);
  useEffect(() => {
    if (!invite) return;
    const tick = () => {
      const sec = Math.max(0, Math.ceil((deadline.current - Date.now()) / 1000));
      setRemaining(sec);
      if (!sec) setInvite(undefined);
    };
    tick();
    const timer = setInterval(tick, 500);
    return () => clearInterval(timer);
  }, [invite]);
  async function act(action: string, data: object = {}) {
    generation.current++;
    setBusy(true);
    setFailure("");
    try {
      const result = await request(action, data);
      if (action === "start") {
        deadline.current = Date.now() + 60000;
        setInvite(result);
        setCopied(false);
      } else setInvite(undefined);
      setRevoke(undefined);
      await refresh();
    } catch {
      setFailure("Request failed. Refresh the device list or create a new code.");
    } finally {
      setBusy(false);
    }
  }
  const payload = !invite
    ? ""
    : invite.certificate
      ? ["qiyan-pair-v2", invite.origin, invite.code, invite.certificate].join("|")
      : ["qiyan-pair-v1", invite.origin, invite.code].join("|");
  const pending = state?.pending;
  const secure = location.protocol === "https:" || ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);
  return (
    <dialog
      ref={modal}
      className="devices"
      aria-labelledby="devices-title"
      onCancel={close}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="devices-inner">
        <header>
          <h2 id="devices-title">Linked devices</h2>
          <button className="ghost" aria-label="Close" onClick={close}>
            ✕
          </button>
        </header>
        <p>Manage phone access independently of your browser. Devices expire after 90 days of inactivity.</p>
        {failure && <p role="alert">{failure}</p>}
        {pending ? (
          <section>
            <strong>{pending.name}</strong>
            <p>Approve only if this code matches the one displayed on your phone.</p>
            <div className="device-code">{fingerprint(pending.fingerprint)}</div>
            <label>
              Access{" "}
              <select value={readOnly ? "read" : "control"} onChange={(e) => setReadOnly(e.target.value === "read")}>
                <option value="control">Chat &amp; worker controls</option>
                <option value="read">Read only</option>
              </select>
            </label>
            <p>
              {readOnly
                ? "Can view conversations and traces."
                : "Can send instructions to agents, upload files, preview project files and recent uploads, change goals and interrupt work."}
            </p>
            <footer>
              <button className="ghost" disabled={busy} onClick={() => act("cancel")}>
                Deny
              </button>
              <button
                className="primary"
                disabled={busy}
                onClick={() => act("approve", { id: pending.id, access: readOnly ? "read" : "control" })}
              >
                Approve
              </button>
            </footer>
          </section>
        ) : invite ? (
          <section className="pairing">
            <strong>Scan with QiYan for Android</strong>
            <QRCodeSVG aria-label="Pairing QR code" size={invite.certificate ? 360 : 225} value={payload} level="M" marginSize={4} />
            <small>{invite.origin}</small>
            <p>Single use · Expires in {remaining}s</p>
            <footer>
              <button className="ghost" onClick={() => act("cancel")} disabled={busy}>
                Cancel
              </button>
              <button className="ghost" onClick={async () => setCopied(await copyText(payload))}>
                {copied ? "Copied" : "Copy pairing code"}
              </button>
            </footer>
          </section>
        ) : !secure ? (
          <p>Open the Web UI over HTTPS or a loopback tunnel to pair a phone.</p>
        ) : state?.mobileOrigin === null ? (
          <p role="alert">Phone HTTPS is unavailable. Check the server’s private network and certificate.</p>
        ) : (
          <>
            {state?.mobileOrigin && <p>Private HTTPS · {state.mobileOrigin}</p>}
            <button
              className="primary"
              disabled={!state || busy}
              onClick={() => act("start", { origin: location.origin })}
            >
              Link a phone
            </button>
            {!state?.mobileOrigin && location.protocol === "http:" && <p>Loopback requires a tunnel from the phone to this port.</p>}
          </>
        )}
        {state && (
          <div className="device-list">
            {!state.devices.length ? (
              <p>No linked devices</p>
            ) : (
              state.devices.map((d) => (
                <div className="device-item" key={d.id}>
                  <div>
                    <strong>{d.name}</strong>
                    <small>
                      {d.expired ? "Expired" : d.access === "read" ? "Read only" : "Chat & controls"} ·{" "}
                      {fingerprint(d.fingerprint)}
                    </small>
                    <small>Last sign-in {new Date(d.lastSeen).toLocaleString()}</small>
                  </div>
                  <button className="ghost" onClick={() => setRevoke(d.id)}>
                    Revoke
                  </button>
                </div>
              ))
            )}
            {revoke ? (
              <section>
                <strong>
                  Disconnect {revoke === "all" ? "all devices" : state.devices.find((d) => d.id === revoke)?.name}?
                </strong>
                <p>New access will require pairing again.</p>
                <footer>
                  <button className="ghost" onClick={() => setRevoke(undefined)}>
                    Cancel
                  </button>
                  <button
                    disabled={busy}
                    className="danger"
                    onClick={() => act(revoke === "all" ? "revokeAll" : "revoke", { id: revoke })}
                  >
                    Confirm revocation
                  </button>
                </footer>
              </section>
            ) : (
              state.devices.length > 0 && (
                <button className="ghost" onClick={() => setRevoke("all")}>
                  Revoke all devices
                </button>
              )
            )}
          </div>
        )}
      </div>
    </dialog>
  );
}

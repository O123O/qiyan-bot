import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { WebSocket } from "ws";
import { delivery, type Delivery } from "./protocol.ts";
import { sealAlert, type PushSender } from "./push.ts";
import { z } from "zod";

const minute = 60_000;
const idleLimit = 90 * 24 * 60 * minute;
const tokenLife = 15 * minute;
const secret = () => randomBytes(32).toString("base64url");
const origin = z
  .string()
  .max(512)
  .refine((s) => {
    try {
      const u = new URL(s);
      return (
        u.origin === s &&
        (u.protocol === "https:" ||
          (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)))
      );
    } catch {
      return false;
    }
  });
const access = z.enum(["read", "control"]);
const fidSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
const alertKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/).nullish();
const device = z.object({
  id: z.uuid(),
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[^\p{C}]+$/u),
  origin,
  publicKey: z.string().max(180),
  fid: fidSchema.nullable().optional(),
  senderId: z.string().nullable().optional(),
  route: z.uuid().nullable().optional(),
  delivery: delivery.optional(),
  previewKey: alertKey,
  routingKey: alertKey,
  muted: z.array(z.string()).optional(),
  access,
  added: z.number(),
  lastSeen: z.number(),
});
type Device = z.infer<typeof device>;
const withoutPush = (device: Device): Device => ({
  ...device, fid: null, previewKey: null, routingKey: null, route: null,
});
type Session = { id: string; access: Device["access"]; expires: number; sockets: Set<WebSocket> };
const ok = (data: object = { ok: true }, status = 200) => ({ data, status });
const denied = (status = 401) => ok({ error: "Device authorization unavailable." }, status);
const describe = ({ publicKey, fid, muted, previewKey, routingKey, senderId, route, delivery, ...rest }: Device) => ({
  ...rest,
  fingerprint: createHash("sha256")
    .update(Buffer.from(publicKey, "base64url"))
    .digest("hex")
    .slice(0, 12)
    .toUpperCase(),
});
function valid(publicKey: string, message: string, signature: unknown) {
  if (typeof signature !== "string" || signature.length > 128) return false;
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, "base64url"), format: "der", type: "spki" });
    return (
      key.asymmetricKeyType === "ec" &&
      key.asymmetricKeyDetails?.namedCurve === "prime256v1" &&
      key.export({ format: "der", type: "spki" }).toString("base64url") === publicKey &&
      verify("sha256", Buffer.from(message), key, Buffer.from(signature, "base64url"))
    );
  } catch {
    return false;
  }
}

// One owner per listener. Session tokens and pairing codes never go to disk.
export class DeviceAuth {
  private devices: Device[] | undefined;
  private invite?: { code: string; origin: string; until: number } | undefined;
  private pending?: { device: Device; until: number } | undefined;
  private challenges = new Map<string, { id: string; until: number }>();
  private sessions = new Map<string, Session>();
  private lastFrame = new WeakMap<WebSocket, number>();
  private timer: NodeJS.Timeout | undefined;
  private delivering = 0;
  constructor(
    private file: string,
    private clock = Date.now,
    private push?: PushSender,
  ) {}
  get watching() {
    return !!this.push && !!this.load().some((d) => d.fid && this.clock() - d.lastSeen < idleLimit);
  }
  get wantsPreviews() {
    return !!this.push && !!this.load().some((d) => d.fid && d.previewKey && this.clock() - d.lastSeen < idleLimit);
  }
  setDelivery(id: string, value: Delivery) {
    const device = this.approved(id);
    if (!device || (device.delivery?.mode === value.mode && device.delivery.urgent === value.urgent)) return;
    this.save(this.load().map((d) => (d.id === id ? { ...d, delivery: value } : d)));
  }
  excluded(key: string, suppress: (id: string, settings?: Delivery) => boolean) {
    return new Set(
      this.load()
        .filter((d) => (d.fid && d.muted?.includes(key)) || suppress(d.id, d.delivery))
        .map((d) => d.id),
    );
  }
  notify(key: string, mappingId: string, event: string, kind: string, preview?: string, excluded?: Set<string>) {
    const push = this.push;
    if (!push) return;
    for (const d of this.load()) {
      const fid = d.fid;
      if (excluded?.has(d.id)) continue;
      if (d.senderId && d.senderId !== push.android?.senderId) continue;
      if (!fid || this.clock() - d.lastSeen >= idleLimit || d.muted?.includes(key) || this.delivering >= 64) continue;
      if (this.connected(d.id)) continue;
      // A different recipient or an open socket may have requested an excerpt.
      // Only a preview registration grants this device permission to receive it.
      const encryptionKey = d.previewKey ?? d.routingKey;
      const detail = { key, mappingId, kind };
      const box = encryptionKey
        ? sealAlert(encryptionKey, d.id, event, d.previewKey && preview ? { ...detail, preview } : detail)
        : undefined;
      this.delivering++;
      const delivery = d.route
        ? push.send(fid, event, box, d.route)
        : box
          ? push.send(fid, event, box)
          : push.send(fid, event);
      void delivery
        .then((result) => {
          if (result === "invalid" && this.devices?.some((x) => x.id === d.id && x.fid === fid))
            this.save(this.devices.map((x) => (x.id === d.id ? withoutPush(x) : x)));
        })
        .catch(() => {
          /* Never log service account or Google response data. */
        })
        .finally(() => this.delivering--);
    }
  }
  private load() {
    if (this.devices) return this.devices;
    try {
      this.devices = z.array(device).parse(JSON.parse(readFileSync(this.file, "utf8")));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      this.devices = [];
    }
    return this.devices;
  }
  private save(next: Device[]) {
    const tmp = this.file + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: "wx", flush: true });
      renameSync(tmp, this.file);
      this.devices = next;
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  private remove(token: string, code: number) {
    const session = this.sessions.get(token);
    this.sessions.delete(token);
    for (const socket of session?.sockets ?? []) socket.close(code);
  }
  private clean() {
    const now = this.clock();
    if (this.invite && now >= this.invite.until) this.invite = undefined;
    if (this.pending && now >= this.pending.until) this.pending = undefined;
    for (const [nonce, c] of this.challenges) if (now >= c.until) this.challenges.delete(nonce);
    for (const [token, s] of this.sessions) if (now >= s.expires) this.remove(token, 4001);
  }
  private revoke(id?: string) {
    this.save(this.load().filter((d) => id && d.id !== id));
    if (!id) {
      this.pending = undefined;
      this.invite = undefined;
    }
    for (const [nonce, c] of this.challenges) if (!id || id === c.id) this.challenges.delete(nonce);
    for (const [token, s] of this.sessions) if (!id || id === s.id) this.remove(token, 4003);
  }
  private approved(id: string) {
    return this.load().find((d) => d.id === id && this.clock() - d.lastSeen < idleLimit);
  }
  private admin(input: Record<string, unknown>) {
    const now = this.clock();
    const devices = this.load();
    const id = input.id;
    switch (input.action) {
      case "list":
        return ok({
          devices: devices.map((d) => ({ ...describe(d), expired: now - d.lastSeen >= idleLimit })),
          pending: this.pending ? { ...describe(this.pending.device), until: this.pending.until } : null,
          until: this.invite?.until ?? null,
        });
      case "start": {
        const parsed = origin.safeParse(input.origin);
        if (!parsed.success) return denied(400);
        this.pending = undefined;
        this.invite = { code: secret(), origin: parsed.data, until: now + minute };
        return ok(this.invite);
      }
      case "cancel":
        this.invite = undefined;
        this.pending = undefined;
        return ok();
      case "approve": {
        const permission = access.safeParse(input.access);
        if (!this.pending || this.pending.device.id !== id || !permission.success || devices.length >= 64)
          return denied(409);
        this.save([...devices, { ...this.pending.device, added: now, lastSeen: now, access: permission.data }]);
        this.pending = undefined;
        return ok();
      }
      case "revoke":
        if (typeof id !== "string" || !devices.some((d) => d.id === id)) return denied(404);
        this.revoke(id);
        return ok();
      case "revokeAll":
        this.revoke();
        return ok();
      default:
        return denied(400);
    }
  }
  handle(path: string, body: unknown, header?: string) {
    this.clean();
    const parsed = z.record(z.string(), z.unknown()).safeParse(body);
    if (!parsed.success) return denied(400);
    const input = parsed.data;
    if (path === "/api/devices") return this.admin(input);
    const now = this.clock();
    if (path === "/api/device/push" || path === "/api/device/unlink") {
      const session = this.authorize(header);
      if (!session) return denied();
      if (path === "/api/device/unlink") {
        this.revoke(session.id);
        return ok();
      }
      const parsed = z
        .object({
          fid: fidSchema.nullable(),
          route: z.uuid().optional(),
          senderId: z.string().max(20).optional(),
          previews: z.boolean().default(false),
          routing: z.boolean().default(false),
          muted: z.array(z.string().max(80)).max(128).default([]),
        })
        .safeParse(input);
      if (!parsed.success) return denied(400);
      const { fid, muted } = parsed.data;
      if (fid && !this.push) return denied(503);
      const route = fid ? (parsed.data.route ?? null) : null;
      const senderId = fid ? (this.push?.android?.senderId ?? null) : null;
      if (fid && parsed.data.senderId !== undefined && parsed.data.senderId !== senderId) return denied(409);
      const current = this.approved(session.id);
      if (!current) return denied();
      const same = current.fid === fid && current.senderId === senderId;
      const previewKey = fid && parsed.data.previews ? (same && current.previewKey) || secret() : null;
      const routingKey = fid && parsed.data.routing && !previewKey ? (same && current.routingKey) || secret() : null;
      const devices = this.load();
      const unchanged =
        same &&
        (current.route ?? null) === route &&
        (current.previewKey ?? null) === previewKey &&
        (current.routingKey ?? null) === routingKey &&
        (current.muted?.length ?? 0) === muted.length &&
        muted.every((key, i) => key === current.muted?.[i]) &&
        !devices.some((d) => d.id !== session.id && fid && d.fid === fid);
      if (!unchanged) this.save(
        devices.map((d) =>
          d.id === session.id
            ? { ...d, fid, muted, previewKey, routingKey, senderId, route }
            : fid && d.fid === fid
              ? withoutPush(d)
              : d,
        ),
      );
      return ok({ ok: true, ...(previewKey ? { previewKey } : {}), ...(routingKey ? { routingKey } : {}) });
    }
    if (path === "/api/device/claim") {
      const invite = this.invite;
      if (!invite || input.code !== invite.code || input.origin !== invite.origin) return denied();
      const entry = device.safeParse({
        id: randomUUID(),
        publicKey: input.publicKey,
        name: input.name,
        origin: invite.origin,
        added: now,
        lastSeen: now,
        access: "read",
      });
      if (
        !entry.success ||
        !valid(entry.data.publicKey, ["qiyan-link-v1", invite.origin, invite.code].join("\n"), input.signature)
      )
        return denied();
      this.invite = undefined;
      this.pending = { device: entry.data, until: now + 2 * minute };
      return ok({ id: entry.data.id });
    }
    const id = input.id;
    if (typeof id !== "string" || id.length !== 36) return denied();
    if (path === "/api/device/challenge" && this.pending?.device.id === id) return ok({ pending: true }, 202);
    const record = this.approved(id);
    if (!record) return denied();
    if (path === "/api/device/challenge") {
      if (this.challenges.size >= 512) return denied(429);
      const nonce = secret();
      this.challenges.set(nonce, { id, until: now + minute });
      return ok({ nonce });
    }
    const nonce = input.nonce;
    if (path !== "/api/device/access" || typeof nonce !== "string" || this.challenges.get(nonce)?.id !== id)
      return denied();
    this.challenges.delete(nonce);
    if (!valid(record.publicKey, ["qiyan-access-v1", record.origin, id, nonce].join("\n"), input.signature))
      return denied();
    this.save(this.load().map((d) => (d.id === id ? { ...d, lastSeen: now } : d)));
    const prior = [...this.sessions].filter(([, s]) => s.id === id);
    for (const [old] of prior.slice(0, -3)) this.remove(old, 4001);
    const token = "qd_" + secret();
    this.sessions.set(token, { id, access: record.access, expires: now + tokenLife, sockets: new Set() });
    return ok({
      token,
      access: record.access,
      expiresIn: tokenLife / 1000,
      pushAvailable: !!this.push,
      ...(this.push?.android ? { pushConfig: this.push.android } : {}),
    });
  }
  authorize(header: string | undefined) {
    if (!header?.startsWith("Bearer qd_")) return;
    const token = header.slice(7);
    const session = this.sessions.get(token);
    if (!session) return;
    if (this.clock() >= session.expires) {
      this.remove(token, 4001);
      return;
    }
    return session;
  }
  bind(session: Session, socket: WebSocket) {
    session.sockets.add(socket);
    const expiry = setTimeout(() => socket.close(4001), Math.max(0, session.expires - this.clock()));
    expiry.unref();
    socket.once("close", () => {
      clearTimeout(expiry);
      session.sockets.delete(socket);
    });
  }
  ready(socket: WebSocket) {
    // Begin only after hello. OkHttp already pings every 30s, including
    // during background monitoring, so no extra wakeups are needed.
    const renew = () => this.lastFrame.set(socket, this.clock());
    renew();
    socket.on("ping", renew);
    socket.on("message", renew);
  }
  private connected(id: string) {
    // A broken route can leave TCP open. Allow a missed ping plus
    // jitter, then also send push with the same event ID for deduplication.
    const now = this.clock();
    for (const session of this.sessions.values()) {
      if (session.id !== id || session.expires <= now) continue;
      for (const socket of session.sockets) {
        const last = this.lastFrame.get(socket);
        if (socket.readyState === 1 && last !== undefined && now - last < 50_000) return true;
      }
    }
    return false;
  }
  start() {
    this.timer = setInterval(() => this.clean(), minute);
    this.timer.unref();
  }
  stop() {
    clearInterval(this.timer);
    this.devices = undefined;
    this.pending = undefined;
    this.invite = undefined;
    this.challenges.clear();
    this.sessions.clear();
  }
}

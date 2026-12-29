import { execFile } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { chmod, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { BlockList, isIPv4, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { promisify } from "node:util";
import { z } from "zod";

const run = promisify(execFile);
const address = z.string().refine((ip) => isIPv4(ip) && ip !== "0.0.0.0");
const config = z.strictObject({
  hostname: z.string().max(253).regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/)
    .refine((host) => new URL("https://" + host).hostname === host && !isIPv4(host)),
  address: address.optional(),
  interface: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,14}$/).optional(),
  connection: z.uuid().optional(),
  clients: z.string().regex(/^[0-9.]+\/[0-9]{1,2}$/),
  port: z.number().int().min(0).max(65535).default(9443),
}).refine((c) => c.address ? !c.interface && !c.connection : Boolean(c.interface && c.connection));
type Config = z.infer<typeof config>;

async function readIdentity(home: string, hostname: string) {
  const directory = join(home, "mobile-https");
  try {
    await stat(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // Commit the pair atomically. Never regenerate one half of an existing identity.
    const temp = await mkdtemp(join(home, ".mobile-https-"));
    try {
      await run("openssl", [
        "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
        "-keyout", "server.key", "-out", "server.crt", "-days", "730", "-subj", "/CN=QiYan",
        "-addext", "subjectAltName=DNS:" + hostname, "-addext", "basicConstraints=critical,CA:FALSE",
        "-addext", "extendedKeyUsage=serverAuth", "-addext", "keyUsage=critical,digitalSignature",
      ], { cwd: temp, timeout: 10000 });
      await chmod(join(temp, "server.key"), 0o600);
      await rename(temp, directory);
    } finally { await rm(temp, { recursive: true, force: true }); }
  }
  const keyPath = join(directory, "server.key");
  if ((await stat(keyPath)).mode & 0o077) throw new Error("Insecure mobile HTTPS key permissions");
  const key = await readFile(keyPath);
  const cert = await readFile(join(directory, "server.crt"));
  const leaf = new X509Certificate(cert);
  // Leave space for the origin and code within a level-M QR after base64url encoding.
  if (leaf.ca || !leaf.checkHost(hostname, { subject: "never", wildcards: false }) ||
      Date.parse(leaf.validFrom) > Date.now() || Date.parse(leaf.validTo) <= Date.now() || leaf.raw.length > 1450)
    throw new Error("Invalid mobile HTTPS certificate");
  return { key, cert, certificate: leaf.raw.toString("base64url"), expiry: Date.parse(leaf.validTo) };
}

async function currentAddress(settings: Config) {
  if (settings.address) return settings.address;
  const device = settings.interface!;
  const { stdout } = await run("nmcli", ["-g", "GENERAL.CON-UUID", "device", "show", device], { timeout: 2500 });
  if (stdout.trim() !== settings.connection) return;
  return networkInterfaces()[device]?.find((entry) => entry.family === "IPv4" && !entry.internal)?.address;
}

export interface MobileHttps {
  pairing?: { origin: string; certificate: string };
  stop(): Promise<void>;
}

type Upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;

// The network socket only dispatches phone requests. It never proxies HTTP to loopback.
export async function startMobileHttps(
  home: string,
  handle: (req: IncomingMessage, res: ServerResponse) => void,
  upgrade: Upgrade,
  warn: () => void,
): Promise<MobileHttps | undefined> {
  let raw: string;
  try { raw = await readFile(join(home, "mobile-https.json"), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const settings = config.parse(JSON.parse(raw));
  const [network, mask] = settings.clients.split("/");
  if (!network || !isIPv4(network) || Number(mask) < 8 || Number(mask) > 32) throw new Error("Invalid client subnet");
  const clients = new BlockList();
  clients.addSubnet(network, Number(mask));
  const identity = await readIdentity(home, settings.hostname);
  let listener: Server | undefined;
  let bound: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let attempt: Promise<void> | undefined;
  const sockets = new Set<Socket>();
  const service: MobileHttps = {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await attempt;
      await close();
    },
  };

  async function close() {
    const active = listener;
    listener = undefined;
    bound = undefined;
    delete service.pairing;
    if (!active) return;
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => active.close(() => resolve()));
  }

  function allowed(req: IncomingMessage) {
    const pairing = service.pairing;
    return pairing && req.headers.host === new URL(pairing.origin).host &&
      req.headers.origin === undefined && req.headers.cookie === undefined &&
      req.url?.startsWith("/") && !req.url.startsWith("//") && !req.url.includes("\\");
  }

  async function refresh() {
    try {
      const ip = await currentAddress(settings);
      if (stopped || Date.now() >= identity.expiry) return await close();
      if (ip === bound) return;
      await close();
      if (!ip || stopped) return;
      const server = createServer({
        key: identity.key, cert: identity.cert, minVersion: "TLSv1.2", handshakeTimeout: 8000,
      }, (req, res) => {
        if (!allowed(req)) return res.writeHead(403).end();
        handle(req, res);
      });
      listener = server;
      server.maxConnections = 48;
      server.on("connection", (socket) => {
        if (!socket.remoteAddress || !clients.check(socket.remoteAddress)) return socket.destroy();
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
      });
      server.on("upgrade", (req, socket, head) => {
        if (!allowed(req)) return socket.destroy();
        upgrade(req, socket, head);
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(settings.port, ip, () => {
          server.off("error", reject);
          server.on("error", warn);
          resolve();
        });
      });
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Missing mobile HTTPS address");
      bound = ip;
      const origin = new URL("https://" + settings.hostname + ":" + addr.port).origin;
      service.pairing = { origin, certificate: identity.certificate };
    } catch {
      await close();
      warn();
    } finally {
      if (!stopped) {
        timer = setTimeout(() => { attempt = refresh(); }, settings.interface || !bound ? 10000 : 60000);
        timer.unref();
      }
    }
  }
  attempt = refresh();
  await attempt;
  return service;
}

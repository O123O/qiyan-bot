import { AppError } from "../core/errors.ts";

// What a plugin says about itself on its first frame, before it is given any traffic.
//
// Deliberately four fields. The commit sha is a journal event's business (§5 rule 6), not the
// manifest's: a manifest is what the RUNNING artifact claims to be, and the sha is what a human
// wants to read afterwards. Keeping it out means two builds of the same content are the same
// plugin, which is what makes rollback-by-digest meaningful.
export interface PluginManifest {
  readonly id: string;
  // Core refuses what it cannot speak, at start, before any traffic.
  readonly protocolVersion: number;
  // The identity a rollback restarts by (§5 rule 4).
  readonly contentDigest: string;
  // Data, not identity: a dispatcher asks `capabilities.steer`, never `id === "cursor"`.
  readonly capabilities: Readonly<Record<string, boolean>>;
}

// Bumped when the frame contract changes in a way an older plugin cannot serve.
export const PLUGIN_PROTOCOL_VERSION = 1;

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;

// Why this is strict rather than forgiving: an unreadable manifest is the one moment a swap can
// still be refused for free. Everything after it either serves traffic or has to be rolled back.
export function parsePluginManifest(value: unknown): PluginManifest {
  if (typeof value !== "object" || value === null) throw manifestError("plugin manifest is not an object");
  const raw = value as Record<string, unknown>;
  const id = raw.id;
  if (typeof id !== "string" || !ID_PATTERN.test(id)) throw manifestError("plugin manifest has no valid id");
  const protocolVersion = raw.protocolVersion;
  if (typeof protocolVersion !== "number" || !Number.isInteger(protocolVersion) || protocolVersion < 1) {
    throw manifestError(`plugin ${id} declares no valid protocolVersion`);
  }
  const contentDigest = raw.contentDigest;
  if (typeof contentDigest !== "string" || !DIGEST_PATTERN.test(contentDigest)) {
    throw manifestError(`plugin ${id} declares no valid contentDigest`);
  }
  const capabilities: Record<string, boolean> = {};
  if (raw.capabilities !== undefined) {
    if (typeof raw.capabilities !== "object" || raw.capabilities === null) {
      throw manifestError(`plugin ${id} declares non-object capabilities`);
    }
    for (const [name, enabled] of Object.entries(raw.capabilities as Record<string, unknown>)) {
      // A capability that is not a boolean is not a capability: it would read as truthy at every
      // call site that asks for it, which is how a plugin ends up being asked for something it
      // cannot do.
      if (typeof enabled !== "boolean") throw manifestError(`plugin ${id} declares non-boolean capability ${name}`);
      capabilities[name] = enabled;
    }
  }
  return { id, protocolVersion, contentDigest, capabilities: Object.freeze(capabilities) };
}

// Checked before any traffic. A plugin speaking a protocol core does not know is refused while
// refusing it is still free.
export function assertSpeakableProtocol(manifest: PluginManifest, supported = PLUGIN_PROTOCOL_VERSION): void {
  if (manifest.protocolVersion !== supported) {
    throw manifestError(
      `plugin ${manifest.id} speaks protocol ${manifest.protocolVersion}, this build speaks ${supported}`,
    );
  }
}

// A swap must land the artifact it was asked to land. A plugin that starts and then reports a
// different digest is not the build that was reviewed and canaried, whatever else is true of it.
export function assertExpectedDigest(manifest: PluginManifest, expected: string): void {
  if (manifest.contentDigest !== expected) {
    throw manifestError(`plugin ${manifest.id} started as ${manifest.contentDigest}, expected ${expected}`);
  }
}

function manifestError(message: string): AppError {
  return new AppError("CONFIGURATION_ERROR", message);
}

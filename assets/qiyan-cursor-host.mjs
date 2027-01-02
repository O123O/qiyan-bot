#!/usr/bin/env node

// src/cursor-host/prompt-log.ts
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
function cursorPromptLogPath(input) {
  const slug = input.workspaceRef.replace(/[^a-zA-Z0-9]/gu, "-").replace(/-+/gu, "-").replace(/^-+|-+$/gu, "");
  return join(input.root, slug, "qiyan-prompts", `${input.agentId}.jsonl`);
}
function defaultPromptLogRoot() {
  return join(homedir(), ".cursor", "projects");
}
async function appendPromptRecord(path, record) {
  await mkdir(dirname(path), { recursive: true, mode: 448 });
  await appendFile(path, `${JSON.stringify(record)}
`, { encoding: "utf8", mode: 384 });
}
async function readPromptLog(path) {
  let text2;
  try {
    text2 = await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return /* @__PURE__ */ new Map();
    throw error;
  }
  return parsePromptLog(text2);
}
function parsePromptLog(text2) {
  const records = /* @__PURE__ */ new Map();
  for (const line of text2.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof entry !== "object" || entry === null) continue;
    const { runId, text: prompt, atMs, notice, continues } = entry;
    if (typeof runId !== "string" || runId.length === 0 || typeof prompt !== "string") continue;
    records.set(runId, { text: prompt, ...typeof atMs === "number" && Number.isFinite(atMs) ? { atMs } : {}, ...notice === true ? { notice: true } : {}, ...continues === true ? { continues: true } : {} });
  }
  return records;
}

// src/cursor-host/bin.ts
import { pathToFileURL as pathToFileURL2 } from "node:url";

// src/core/errors.ts
var AppError = class extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
    this.name = "AppError";
  }
  code;
  details;
};

// src/plugins/frames.ts
function encodeFrame(frame) {
  return `${JSON.stringify(frame)}
`;
}
function decodeFrames(buffer) {
  const frames = [];
  let rest = buffer;
  let index;
  while ((index = rest.indexOf("\n")) >= 0) {
    const line = rest.slice(0, index).trim();
    rest = rest.slice(index + 1);
    if (!line) continue;
    try {
      frames.push(JSON.parse(line));
    } catch {
    }
  }
  return { frames, rest };
}

// src/plugins/artifact.ts
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
async function digestFile(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return `sha256:${hash.digest("hex")}`;
}

// src/plugins/manifest.ts
var PLUGIN_PROTOCOL_VERSION = 1;

// src/cursor-host/goal.ts
var GOAL_STATUS = ["UNSPECIFIED", "ACTIVE", "PAUSED", "COMPLETE", "CLEARED"];
var CONVERSATION_GOAL_STATE_FIELD = 32;
var GOAL_FIELD = {
  conversationId: 1,
  goalId: 2,
  objective: 3,
  status: 4,
  continuationCount: 8,
  agentSessionId: 9
};
var CHECKPOINT_SCHEMA_VERSION = 1;
var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
function readVarint(bytes, at) {
  let value = 0n;
  let shift = 0n;
  for (let i = at; i < bytes.length; i += 1) {
    const byte = bytes[i];
    value |= BigInt(byte & 127) << shift;
    if ((byte & 128) === 0) return [value, i + 1];
    shift += 7n;
    if (shift > 63n) break;
  }
  throw new AppError("OPERATION_FAILED", "cursor checkpoint: malformed varint");
}
function readFields(bytes) {
  const fields = [];
  let at = 0;
  while (at < bytes.length) {
    const [key, next] = readVarint(bytes, at);
    at = next;
    const no = Number(key >> 3n);
    const wireType = Number(key & 7n);
    if (wireType === 0) {
      const [value, after] = readVarint(bytes, at);
      fields.push({ no, value });
      at = after;
    } else if (wireType === 2) {
      const [length, after] = readVarint(bytes, at);
      const end = after + Number(length);
      if (end > bytes.length) throw new AppError("OPERATION_FAILED", "cursor checkpoint: field overruns its message");
      fields.push({ no, value: bytes.subarray(after, end) });
      at = end;
    } else if (wireType === 1) {
      at += 8;
    } else if (wireType === 5) {
      at += 4;
    } else {
      throw new AppError("OPERATION_FAILED", `cursor checkpoint: unsupported wire type ${wireType}`);
    }
    if (at > bytes.length) throw new AppError("OPERATION_FAILED", "cursor checkpoint: truncated field");
  }
  return fields;
}
var text = new TextDecoder("utf-8", { fatal: true });
function stringField(fields, no) {
  const value = fields.findLast((field) => field.no === no)?.value;
  return value instanceof Uint8Array ? text.decode(value) : void 0;
}
function numberField(fields, no) {
  const value = fields.findLast((field) => field.no === no)?.value;
  return typeof value === "bigint" ? Number(value) : 0;
}
function decodeCheckpointGoal(checkpoint, agentId) {
  const state = readFields(checkpoint).findLast((field) => field.no === CONVERSATION_GOAL_STATE_FIELD)?.value;
  if (state === void 0) return null;
  if (!(state instanceof Uint8Array)) {
    throw new AppError("OPERATION_FAILED", "cursor checkpoint: goal_state is not a message");
  }
  const fields = readFields(state);
  const rawStatus = numberField(fields, GOAL_FIELD.status);
  const status = GOAL_STATUS[rawStatus];
  if (status === void 0 || status === "UNSPECIFIED") {
    throw new AppError("OPERATION_FAILED", `cursor checkpoint: goal has unrecognised status ${rawStatus}`);
  }
  if (status === "CLEARED") return null;
  const sessionId = stringField(fields, GOAL_FIELD.agentSessionId);
  const conversationId = stringField(fields, GOAL_FIELD.conversationId);
  if (sessionId === void 0 && conversationId !== agentId) {
    throw new AppError("OPERATION_FAILED", `cursor checkpoint: goal belongs to ${conversationId ?? "no conversation"}, not ${agentId}`);
  }
  const goalId = stringField(fields, GOAL_FIELD.goalId) ?? "";
  if (!UUID.test(goalId)) throw new AppError("OPERATION_FAILED", "cursor checkpoint: goal id is not a UUID");
  const objective = stringField(fields, GOAL_FIELD.objective)?.trim() ?? "";
  if (objective.length === 0) throw new AppError("OPERATION_FAILED", "cursor checkpoint: goal has no objective");
  return {
    objective,
    status: status === "ACTIVE" ? "active" : status === "PAUSED" ? "paused" : "complete",
    goalId,
    continuationCount: numberField(fields, GOAL_FIELD.continuationCount)
  };
}
async function readAgentGoal(store, agentId) {
  const agent = await store.agents.get({ agentId });
  if (agent === null) throw new AppError("THREAD_NOT_FOUND", `cursor agent ${agentId} is not in this workspace's store`);
  const latest = agent.latestCheckpoint;
  if (latest === void 0 || latest === null) return { goal: null, known: true };
  if (latest.schemaVersion !== CHECKPOINT_SCHEMA_VERSION) {
    throw new AppError("OPERATION_FAILED", `cursor checkpoint schema ${String(latest.schemaVersion)} is not the one goals are read from (${CHECKPOINT_SCHEMA_VERSION})`);
  }
  const blobId = latest.rootBlobId;
  if (typeof blobId !== "string" || blobId.length === 0) {
    throw new AppError("OPERATION_FAILED", "cursor agent record carries a malformed checkpoint reference");
  }
  const checkpoint = await store.checkpoints.get({ agentId, blobId });
  if (checkpoint === null) throw new AppError("OPERATION_FAILED", `cursor checkpoint ${blobId} is missing from the store`);
  return { goal: decodeCheckpointGoal(checkpoint, agentId), known: true };
}

// src/cursor-host/effort.ts
var CANONICAL_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
var EFFORT_PARAMETER_IDS = /* @__PURE__ */ new Set(["effort", "reasoning", "reasoning_effort"]);
var RANKS = /* @__PURE__ */ new Map([
  ["none", 0],
  ["low", 1],
  ["medium", 2],
  ["high", 3],
  ["xhigh", 4],
  ["extra-high", 4],
  ["max", 5]
]);
function isCanonicalEffort(value) {
  return CANONICAL_EFFORTS.includes(value);
}
function effortParameter(parameters) {
  if (!Array.isArray(parameters)) return void 0;
  for (const raw of parameters) {
    const id = typeof raw?.id === "string" ? raw.id : void 0;
    if (id === void 0 || !EFFORT_PARAMETER_IDS.has(id)) continue;
    const values = Array.isArray(raw.values) ? raw.values.flatMap((entry) => typeof entry?.value === "string" && entry.value.length > 0 ? [entry.value] : []) : [];
    if (values.length === 0) return void 0;
    return { id, values };
  }
  return void 0;
}
function resolveEffort(parameter, requested) {
  const wanted = RANKS.get(requested);
  const ranked = parameter.values.flatMap((value) => {
    const rank = RANKS.get(value);
    return rank === void 0 ? [] : [{ value, rank }];
  }).sort((left, right) => left.rank - right.rank);
  if (ranked.length === 0) {
    throw new AppError(
      "UNSUPPORTED_CAPABILITY",
      `none of this model's reasoning efforts are ones QiYan can rank: ${parameter.values.join(", ")}`
    );
  }
  const atOrBelow = ranked.filter((entry) => entry.rank <= wanted);
  return (atOrBelow.at(-1) ?? ranked[0]).value;
}
function resolveStoredEffort(parameter, stored) {
  if (parameter.values.includes(stored)) return stored;
  if (!isCanonicalEffort(stored)) {
    throw new AppError(
      "UNSUPPORTED_CAPABILITY",
      `unknown reasoning effort ${stored}; this model offers ${parameter.values.join(", ")}`
    );
  }
  return resolveEffort(parameter, stored);
}
var CONTEXT_PARAMETER_IDS = /* @__PURE__ */ new Set(["context"]);
function contextParameter(parameters) {
  if (!Array.isArray(parameters)) return void 0;
  for (const raw of parameters) {
    const id = typeof raw?.id === "string" ? raw.id : void 0;
    if (id === void 0 || !CONTEXT_PARAMETER_IDS.has(id)) continue;
    const values = Array.isArray(raw.values) ? raw.values.flatMap((entry) => typeof entry?.value === "string" && entry.value.length > 0 ? [entry.value] : []) : [];
    if (values.length === 0) return void 0;
    return { id, values };
  }
  return void 0;
}
function maxModeContextValues(parameters, variants) {
  const parameter = contextParameter(parameters);
  if (parameter === void 0 || !Array.isArray(variants)) return [];
  const rows = variants;
  return parameter.values.filter((value) => {
    const matching = rows.filter((variant) => Array.isArray(variant?.params) && variant.params.some((param) => param?.id === parameter.id && param?.value === value));
    return matching.length > 0 && matching.every((variant) => variant.isMaxMode === true);
  });
}
function resolveSelection(parameters, variants, wanted = []) {
  const known = declaredParameterIds(parameters);
  const asked = wanted.filter((param) => known.has(param.id));
  const rows = Array.isArray(variants) ? variants.flatMap((variant) => {
    const params = variantParams(variant, known);
    return params === void 0 ? [] : [{ params, isDefault: variant.isDefault === true, isMaxMode: variant.isMaxMode === true }];
  }) : [];
  const ownOnly = asked.length === 0 ? void 0 : { params: asked, declared: false, maxMode: isMaxModeFor(asked, rows) };
  if (rows.length === 0) return ownOnly;
  const matching = rows.filter((variant) => asked.every((param) => variant.params.some((other) => other.id === param.id && other.value === param.value)));
  if (matching.length === 0) return ownOnly;
  const ordinary = matching.filter((variant) => !variant.isMaxMode);
  if (ordinary.length === 0) {
    return {
      ...ownOnly ?? { params: [], declared: false, maxMode: false },
      ...asked.length === 0 ? { everyVariantMaxMode: true } : { noOrdinaryVariantForChoice: true }
    };
  }
  const declaredDefault = rows.find((variant) => variant.isDefault);
  const chosen = ordinary.find((variant) => variant.isDefault) ?? [...ordinary].sort((left, right) => distance(left.params, declaredDefault) - distance(right.params, declaredDefault))[0];
  const moved = declaredDefault !== void 0 && declaredDefault.isMaxMode ? differing(chosen.params, declaredDefault.params) : [];
  return {
    params: chosen.params,
    declared: true,
    maxMode: false,
    ...moved.length === 0 ? {} : { downgraded: moved }
  };
}
function defaultSelection(parameters, variants) {
  return resolveSelection(parameters, variants);
}
function isMaxModeFor(params, rows) {
  if (params.length === 0) return false;
  const matching = rows.filter((variant) => params.every((param) => variant.params.some((other) => other.id === param.id && other.value === param.value)));
  return matching.length > 0 && matching.every((variant) => variant.isMaxMode);
}
function differing(params, against) {
  return params.flatMap((param) => {
    const was = against.find((other) => other.id === param.id)?.value;
    return was === void 0 || was === param.value ? [] : [{ id: param.id, from: was, to: param.value }];
  });
}
function distance(params, against) {
  return against === void 0 ? 0 : differing(params, against.params).length;
}
function variantParams(variant, known) {
  if (!Array.isArray(variant.params)) return void 0;
  return variant.params.flatMap((param) => typeof param?.id === "string" && typeof param.value === "string" && known.has(param.id) ? [{ id: param.id, value: param.value }] : []);
}
function declaredParameterIds(parameters) {
  if (!Array.isArray(parameters)) return /* @__PURE__ */ new Set();
  return new Set(parameters.flatMap((parameter) => typeof parameter?.id === "string" ? [parameter.id] : []));
}

// src/cursor-host/history.ts
import { basename, dirname as dirname2, join as join2 } from "node:path";
import { homedir as homedir2 } from "node:os";

// src/endpoints/turn-terminal.ts
function carriesFinalAnswer(terminal) {
  return terminal !== "interrupted";
}
function failureText(reason, expired = false) {
  const text2 = reason?.replace(/\s+/gu, " ").trim().replace(/[.\s]+$/u, "");
  const bounded = text2 !== void 0 && text2.length > MAX_REASON_CHARS ? `${text2.slice(0, MAX_REASON_CHARS - 1)}\u2026` : text2;
  const said = bounded === void 0 || bounded.length === 0 ? void 0 : bounded;
  if (expired) return `This turn expired before it finished${said === void 0 ? "" : `: ${said}`}.`;
  return `This turn failed${said === void 0 ? " without a reported reason" : `: ${said}`}.`;
}
var MAX_REASON_CHARS = 500;
function failureItemId(turnId) {
  return `${turnId}:failure`;
}

// src/cursor-host/terminal.ts
function runTerminal(status) {
  const value = status.toLowerCase();
  if (value === "finished" || value === "completed" || value === "success") return "completed";
  if (value === "cancelled" || value === "canceled" || value === "interrupted") return "interrupted";
  if (value === "error" || value === "expired" || value === "failed") return "failed";
  return void 0;
}
function runInProgress(status) {
  const value = status.toLowerCase();
  return value === "running" || value === "queued" || value === "creating" || value === "waiting_for_background_work";
}

// src/cursor-host/thinking.ts
var CursorThinking = class {
  constructor(mode, publish) {
    this.mode = mode;
    this.publish = publish;
  }
  mode;
  publish;
  text = "";
  started;
  lastUpdate = 0;
  shown = "";
  push(event, atMs) {
    if (event.type !== "thinking") {
      if (event.type === "assistant" || event.type === "tool_call" || event.type === "user" || event.type === "summary" || event.type === "result") this.finish();
      return;
    }
    const part = event.text;
    if (typeof part !== "string" || !part) {
      this.finish();
      return;
    }
    const titled = /^\s*\*\*[^*\n]+\*\*(?:\s|$)/u.test(part);
    if (titled) this.finish();
    if (!this.text) {
      this.started = atMs;
      this.lastUpdate = atMs ?? 0;
    }
    if (this.mode === "trace") this.text += part;
    else {
      this.text += part.slice(0, 2048 - this.text.length);
      if (titled || this.text.length >= 32 && atMs !== void 0 && atMs - this.lastUpdate >= 500) {
        this.show();
        this.lastUpdate = atMs ?? 0;
      }
    }
    if (typeof event.thinking_duration_ms === "number") this.finish();
  }
  finish() {
    if (!this.text) return;
    this.show();
    this.text = "";
    this.shown = "";
  }
  show() {
    const text2 = this.text.replace(/[\uD800-\uDBFF]$/u, "").trim();
    if (text2 && text2 !== this.shown) {
      this.shown = text2;
      this.publish(text2, this.started);
    }
  }
};

// src/cursor-host/history.ts
function isContinuation(run) {
  if (typeof run.resume !== "string" || run.resume.length === 0) return false;
  try {
    const parsed = JSON.parse(run.resume);
    return parsed !== null && typeof parsed === "object" && parsed.kind === "resume";
  } catch {
    return false;
  }
}
function turnStatus(status) {
  if (runInProgress(status)) return "inProgress";
  const terminal = runTerminal(status);
  if (terminal === "interrupted") return "interrupted";
  return "completed";
}
function endedBadly(status) {
  if (runInProgress(status)) return false;
  const terminal = runTerminal(status);
  return terminal !== "completed" && terminal !== "interrupted";
}
function runFailureText(run) {
  return failureText(typeof run.error === "string" ? run.error : void 0, run.status.toLowerCase() === "expired");
}
function stampedMinute(text2) {
  const stamp = /<timestamp>([\s\S]*?)<\/timestamp>/iu.exec(text2)?.[1]?.trim();
  if (!stamp) return void 0;
  const normalised = stamp.replace(/^[A-Za-z]+,\s*/u, "").replace(/,(\s*\d{1,2}:\d{2})/u, " $1").replace(/\((\w+)\)/u, "$1");
  const at = Date.parse(normalised);
  return Number.isFinite(at) ? at : void 0;
}
function unwrapRequest(text2, requireQuery) {
  const queries = [...text2.matchAll(/<user_query>([\s\S]*?)<\/user_query>/giu)].map((match) => (match[1] ?? "").trim()).filter((part) => part.length > 0);
  if (queries.length > 0) return queries.join("\n\n");
  if (requireQuery) return "";
  return text2.replace(/<timestamp>[\s\S]*?<\/timestamp>/giu, "").replace(/<user_info>[\s\S]*?<\/user_info>/giu, "").trim();
}
function entryText(message) {
  if (typeof message !== "object" || message === null) return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => typeof part === "object" && part !== null && typeof part.text === "string" ? part.text : "").join("");
}
function parseCursorTranscript(text2) {
  const lines = text2.split("\n").flatMap((line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return [];
    try {
      const entry = JSON.parse(trimmed);
      return typeof entry === "object" && entry !== null ? [entry] : [];
    } catch {
      return [];
    }
  });
  const requireQuery = lines.some((entry) => entry.role === "user" && /<user_query>/iu.test(entryText(entry.message)));
  const exchanges = [];
  for (const entry of lines) {
    if (entry.role === "user") {
      const text3 = entryText(entry.message);
      const atMs = stampedMinute(text3);
      exchanges.push({ request: unwrapRequest(text3, requireQuery), answers: [], ...atMs === void 0 ? {} : { atMs } });
      continue;
    }
    if (entry.role !== "assistant") continue;
    const open = exchanges.at(-1);
    const body = entryText(entry.message).trim();
    if (open && body.length > 0) open.answers.push(body);
  }
  return exchanges.map((exchange) => ({
    request: exchange.request,
    answer: exchange.answers.at(-1) ?? "",
    ...exchange.atMs === void 0 ? {} : { atMs: exchange.atMs }
  }));
}
function cursorTranscriptPath(input) {
  const file = join2("agent-transcripts", input.agentId, `${input.agentId}.jsonl`);
  const root = input.stateRoot;
  if (typeof root === "string" && root.length > 0) {
    const parent = dirname2(root);
    if (basename(parent) === "sdk-agent-store") return join2(dirname2(parent), file);
    if (basename(root) === "sdk-agent-store") return join2(dirname2(root), file);
  }
  const slug = input.workspaceRef.replace(/[^a-zA-Z0-9]/gu, "-").replace(/-+/gu, "-").replace(/^-+|-+$/gu, "");
  return join2(homedir2(), ".cursor", "projects", slug, file);
}
function matchRequests(runs, exchanges, ownRequest, ownLater = () => [], recorded = () => void 0, notices = /* @__PURE__ */ new Set()) {
  const requests = /* @__PURE__ */ new Map();
  const claimed = /* @__PURE__ */ new Set();
  if (notices.size > 0) {
    for (const runId of notices) requests.set(runId, "");
    exchanges.forEach((exchange, at) => {
      if (COMPLETION_PROMPT.test(exchange.request)) claimed.add(at);
    });
  }
  for (const run of runs) {
    const own = ownRequest(run.runId).trim();
    if (own.length === 0) continue;
    const index = exchanges.findIndex((exchange, at) => !claimed.has(at) && exchange.request === own);
    if (index === -1) continue;
    claimed.add(index);
    requests.set(run.runId, own);
  }
  const minuteOfMs = (ms) => Math.floor(ms / 6e4);
  for (const run of runs) {
    if (requests.has(run.runId)) continue;
    const record = recorded(run.runId);
    if (record === void 0 || record.text.length === 0 || record.atMs === void 0) continue;
    const sent = minuteOfMs(record.atMs);
    const index = exchanges.findIndex((exchange, at) => !claimed.has(at) && exchange.request === record.text && exchange.atMs !== void 0 && Math.abs(minuteOfMs(exchange.atMs) - sent) <= 1);
    if (index === -1) continue;
    claimed.add(index);
    requests.set(run.runId, record.text);
  }
  const occurrences = /* @__PURE__ */ new Map();
  for (const exchange of exchanges) occurrences.set(exchange.request, (occurrences.get(exchange.request) ?? 0) + 1);
  const midTurn = /* @__PURE__ */ new Set();
  for (const run of runs) {
    let first;
    let firstCertain = false;
    let from = 0;
    ownLater(run.runId).forEach((text2, position) => {
      const own = text2.trim();
      const index = exchanges.findIndex((exchange, at) => at >= from && !claimed.has(at) && exchange.request === own);
      if (index === -1) return;
      claimed.add(index);
      if (position === 0) firstCertain = occurrences.get(own) === 1;
      first ??= index;
      from = index + 1;
    });
    if (first === void 0) continue;
    midTurn.add(run.runId);
    if (requests.has(run.runId) || ownRequest(run.runId).trim().length > 0 || !firstCertain) continue;
    const start = first - 1;
    const prompt = exchanges[start]?.request ?? "";
    if (start < 0 || claimed.has(start) || prompt.length === 0) continue;
    claimed.add(start);
    requests.set(run.runId, prompt);
  }
  let next = 0;
  for (const run of runs) {
    if (requests.has(run.runId) || midTurn.has(run.runId)) continue;
    const target = String(run.result ?? "").trim();
    if (target.length === 0) continue;
    const exact = findExchange(exchanges, next, claimed, (answer) => answer === target);
    const index = exact ?? findExchange(exchanges, next, claimed, (answer) => (
      // The prefix arms cover a stored `result` that is a trimmed or extended copy of the
      // transcript's text; the length floor keeps a short, common reply ("Yes.") from matching
      // the wrong exchange by prefix.
      Math.min(answer.length, target.length) >= 32 && (answer.startsWith(target) || target.startsWith(answer))
    ));
    if (index === void 0) continue;
    next = index + 1;
    claimed.add(index);
    requests.set(run.runId, exchanges[index]?.request ?? "");
  }
  const minuteOf = (ms) => ms === void 0 ? void 0 : Math.floor(ms / 6e4);
  const runMinute = (run) => minuteOf(epochMs(run.startedAt) ?? epochMs(run.createdAt));
  const fits = (run, exchange) => {
    const started = runMinute(run);
    const queued = minuteOf(epochMs(run.createdAt) ?? epochMs(run.startedAt));
    const stamped2 = minuteOf(exchange.atMs);
    if (started === void 0 || queued === void 0 || stamped2 === void 0) return false;
    return stamped2 >= Math.min(queued, started) - 1 && stamped2 <= started;
  };
  const unplaced = runs.filter((run) => !requests.has(run.runId) && !midTurn.has(run.runId));
  const claimants = runs.filter((run) => !requests.has(run.runId));
  const pairs = [];
  for (const run of unplaced) {
    if (String(run.result ?? "").trim().length === 0) continue;
    const inWindow = exchanges.flatMap((exchange, index) => !claimed.has(index) && fits(run, exchange) ? [index] : []);
    if (inWindow.some((index) => exchanges[index].request.length === 0)) continue;
    if (inWindow.length === 0 || new Set(inWindow.map((index) => exchanges[index].request)).size !== 1) continue;
    if (inWindow.some((index) => claimants.filter((other) => fits(other, exchanges[index])).length !== 1)) continue;
    pairs.push([run, inWindow]);
  }
  for (const [run, indexes] of pairs) {
    for (const index of indexes) claimed.add(index);
    requests.set(run.runId, exchanges[indexes[0]].request);
  }
  const abandoned = exchanges.map((exchange, index) => ({ exchange, index })).filter(({ exchange, index }) => exchange.answer.length === 0 && exchange.request.length > 0 && !claimed.has(index));
  const unanswered = runs.filter((run) => !requests.has(run.runId) && !midTurn.has(run.runId) && String(run.result ?? "").trim().length === 0);
  const settled = unanswered.every((run) => turnStatus(run.status) !== "inProgress");
  if (settled && unanswered.length === 1 && abandoned.length === 1) {
    requests.set(unanswered[0].runId, abandoned[0].exchange.request);
  }
  const newest = runs.at(-1);
  let last = exchanges.length - 1;
  while (last >= 0 && (exchanges[last]?.request ?? "").length === 0) last -= 1;
  const startedMinute = newest === void 0 ? void 0 : runMinute(newest);
  const previous = runs.at(-2);
  const previousMinute = previous === void 0 ? void 0 : runMinute(previous);
  const stamped = minuteOf(exchanges[last]?.atMs);
  if (newest !== void 0 && turnStatus(newest.status) === "inProgress" && unanswered.includes(newest) && unanswered.every((run) => run === newest || turnStatus(run.status) !== "inProgress") && last >= 0 && !claimed.has(last) && startedMinute !== void 0 && stamped !== void 0 && stamped >= startedMinute && previousMinute !== startedMinute) {
    claimed.add(last);
    requests.set(newest.runId, exchanges[last].request);
  }
  return requests;
}
var COMPLETION_PROMPT = /^(?:Briefly inform the user about the task result|\[QiYan\] The connection to Cursor (?:kept dropping|dropped before)|\[System note\] (?:These background shell commands have finished|An earlier turn ended before these background subagent results))/u;
function findExchange(exchanges, from, claimed, matches) {
  for (let index = from; index < exchanges.length; index += 1) {
    if (claimed.has(index)) continue;
    if (matches(exchanges[index]?.answer ?? "")) return index;
  }
  return void 0;
}
function eventMs(event) {
  return typeof event.createdAt === "number" ? epochMs(event.createdAt) : void 0;
}
var WORK_EVENTS = /* @__PURE__ */ new Set(["assistant", "thinking", "tool_call", "summary"]);
function recordedPrompt(prompts, runId) {
  const record = prompts?.get(runId);
  if (record === void 0 || GOAL_NOTIFICATION.test(record.text)) return { text: "" };
  const text2 = record.text.trim();
  return text2.length === 0 ? { text: "" } : { text: text2, ...record.atMs === void 0 ? {} : { atMs: record.atMs } };
}
var GOAL_NOTIFICATION = /^\s*<system_notification\s+source="goal"/u;
function ownMessages(events, promptless = false) {
  let request;
  const later = [];
  let worked = promptless;
  for (const event of events) {
    const payload = event.payload;
    if (typeof payload !== "object" || payload === null) continue;
    const message = payload.message;
    if (typeof message !== "object" || message === null) continue;
    const typed = message;
    if (typeof typed.type === "string" && WORK_EVENTS.has(typed.type)) {
      worked = true;
      continue;
    }
    if (typed.type !== "user") continue;
    const at = eventMs(event);
    const content = typed.message?.content;
    const text2 = typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => typeof part === "object" && part !== null && typeof part.text === "string" ? part.text : "").join("") : "";
    const entry = { text: text2, ...at === void 0 ? {} : { atMs: at } };
    if (!worked && request === void 0) {
      request = entry;
      continue;
    }
    if (text2.length > 0 && !GOAL_NOTIFICATION.test(text2)) later.push(entry);
  }
  return { request: request ?? { text: "" }, later };
}
function answerTexts(result, events) {
  const texts = [];
  const boundaries = /* @__PURE__ */ new Set();
  let open = "";
  let openAt;
  const close = () => {
    if (open.length > 0) texts.push({ text: open, ...openAt === void 0 ? {} : { atMs: openAt } });
    open = "";
    openAt = void 0;
  };
  for (const event of events) {
    const payload = event.payload;
    if (typeof payload !== "object" || payload === null) continue;
    const message = payload.message;
    if (typeof message !== "object" || message === null) continue;
    const typed = message;
    if (typed.type === "tool_call") {
      const callId = message.call_id;
      if (typeof callId !== "string") continue;
      if (boundaries.has(callId)) continue;
      boundaries.add(callId);
      close();
      continue;
    }
    if (typed.type === "user") {
      close();
      continue;
    }
    if (typed.type !== "assistant") continue;
    const content = typed.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (typeof part === "object" && part !== null && part.type === "text" && typeof part.text === "string") {
        open += part.text;
        openAt = eventMs(event) ?? openAt;
      }
    }
  }
  close();
  if (texts.length > 0) return texts;
  return typeof result === "string" && result.length > 0 ? [{ text: result }] : [];
}
function summaryOutcome(events) {
  let summary = false;
  let completed = false;
  for (const event of events) {
    const payload = event.payload;
    if (typeof payload !== "object" || payload === null) continue;
    const message = payload.message;
    if (typeof message !== "object" || message === null) continue;
    const type = message.type;
    if (type === "assistant" || type === "user" || type === "thinking" || type === "tool_call") {
      return { summarized: false, completed: false };
    }
    if (type !== "summary") continue;
    summary = true;
    if (message.status === "completed") completed = true;
  }
  return { summarized: summary, completed };
}
function epochMs(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : void 0;
}
async function listRuns(store, agentId) {
  const collected = [];
  let cursor;
  const seen = /* @__PURE__ */ new Set();
  const visited = /* @__PURE__ */ new Set();
  for (; ; ) {
    const page = await store.runs.list({ filter: { agentIds: [agentId], ...cursor === void 0 ? {} : { cursor } } });
    for (const run of page.items) {
      if (run.agentId !== void 0 && run.agentId !== agentId) continue;
      if (seen.has(run.runId)) continue;
      seen.add(run.runId);
      collected.push(run);
    }
    if (page.nextCursor === void 0 || page.items.length === 0 || visited.has(page.nextCursor)) return collected;
    visited.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}
async function listRunEvents(store, runId) {
  const collected = [];
  let afterOffset;
  const walked = /* @__PURE__ */ new Set();
  for (; ; ) {
    const page = await store.runEvents.list({
      runId,
      ...afterOffset === void 0 ? {} : { afterOffset }
    });
    collected.push(...page.items);
    const next = page.nextOffset;
    if (next === void 0 || page.items.length === 0 || walked.has(next)) return collected;
    walked.add(next);
    afterOffset = next;
  }
}
async function readTurnTrace(store, agentId, runId, prompts) {
  const runs = await listRuns(store, agentId);
  const own = runs.find((run) => run.runId === runId);
  if (!own) {
    throw new AppError("THREAD_NOT_FOUND", `no run ${runId} belongs to cursor agent ${agentId}`);
  }
  const ordered = [...runs].sort((left, right) => left.turnNumber - right.turnNumber);
  const turnRuns = [own];
  for (const run of ordered.slice(ordered.indexOf(own) + 1)) {
    if (!isContinuation(run) && prompts?.get(run.runId)?.continues !== true) break;
    turnRuns.push(run);
  }
  const entries = [];
  for (const run of turnRuns) {
    const thinking = new CursorThinking("trace", (text2, atMs) => {
      entries.push({ text: text2, ...atMs === void 0 ? {} : { atMs } });
    });
    for (const event of await listRunEvents(store, run.runId)) {
      const message = event.payload?.message;
      if (typeof message === "object" && message !== null) thinking.push(message, eventMs(event));
    }
    thinking.finish();
  }
  return entries;
}
async function readAgentHistory(store, agentId, options = {}) {
  let runs;
  try {
    runs = await listRuns(store, agentId);
  } catch (error) {
    throw new AppError("OPERATION_FAILED", `cursor history is unreadable for ${agentId}`, {
      reason: error instanceof Error ? error.message : String(error)
    });
  }
  const ordered = [...runs].sort((left, right) => left.turnNumber - right.turnNumber);
  const turns = [];
  const read = /* @__PURE__ */ new Map();
  const notices = /* @__PURE__ */ new Set();
  const continued = /* @__PURE__ */ new Set();
  for (const run of ordered) {
    const events = await listRunEvents(store, run.runId);
    const notice = options.prompts?.get(run.runId)?.notice === true;
    const continues = options.prompts?.get(run.runId)?.continues === true;
    if (notice || continues) notices.add(run.runId);
    const outcome = notice || continues ? { summarized: false, completed: false } : summaryOutcome(events);
    const own = outcome.summarized ? { request: { text: "" }, later: [] } : ownMessages(events, notice);
    if (continues) {
      continued.add(run.runId);
      const first = recordedPrompt(options.prompts, run.runId);
      read.set(run.runId, {
        request: { text: "" },
        later: [...first.text.length > 0 ? [first] : [], ...own.later],
        answers: answerTexts(run.result, events),
        ...outcome
      });
      continue;
    }
    read.set(run.runId, {
      request: own.request,
      // Only where the stream has none: the run's own stream is the better evidence.
      recorded: own.request.text.length > 0 || outcome.summarized ? void 0 : recordedPrompt(options.prompts, run.runId),
      later: own.later,
      answers: outcome.summarized ? [] : answerTexts(run.result, events),
      ...outcome
    });
  }
  const requests = matchRequests(
    ordered.filter((run) => !read.get(run.runId)?.summarized && !isContinuation(run)),
    options.transcript ?? [],
    (runId) => read.get(runId)?.request.text ?? "",
    (runId) => (read.get(runId)?.later ?? []).map((message) => message.text),
    (runId) => read.get(runId)?.recorded,
    notices
  );
  for (const run of ordered) {
    const own = read.get(run.runId);
    const items = [];
    if (own?.completed) {
      items.push({ type: "contextCompaction", id: `${run.runId}:compaction`, text: "", phase: "completed" });
      const summaryStartedAt = epochMs(run.startedAt) ?? epochMs(run.createdAt);
      const summaryCompletedAt = epochMs(run.endedAt) ?? epochMs(run.updatedAt) ?? summaryStartedAt;
      turns.push({
        id: run.runId,
        status: turnStatus(run.status),
        items,
        ...summaryStartedAt === void 0 ? {} : { startedAt: summaryStartedAt },
        ...summaryCompletedAt === void 0 ? {} : { completedAt: summaryCompletedAt }
      });
      continue;
    }
    if (own?.summarized) {
      const failedStartedAt = epochMs(run.startedAt) ?? epochMs(run.createdAt);
      const failedCompletedAt = epochMs(run.endedAt) ?? epochMs(run.updatedAt) ?? failedStartedAt;
      turns.push({
        id: run.runId,
        status: turnStatus(run.status),
        items,
        ...failedStartedAt === void 0 ? {} : { startedAt: failedStartedAt },
        ...failedCompletedAt === void 0 ? {} : { completedAt: failedCompletedAt }
      });
      continue;
    }
    const request = (own?.request.text ?? "") || (own?.recorded?.text ?? "") || requests.get(run.runId) || "";
    if (request.length > 0) {
      const requestAt = own?.request.text === request ? own.request.atMs : own?.recorded?.text === request ? own.recorded.atMs : void 0;
      items.push({
        type: "userMessage",
        id: `${run.runId}:request`,
        text: request,
        phase: "request",
        content: [{ type: "text", text: request }],
        ...notices.has(run.runId) ? { selfStarted: true } : {},
        ...requestAt === void 0 ? {} : { atMs: requestAt }
      });
    }
    const answers = [...own?.answers ?? []];
    const later = (own?.later ?? []).map((message, index) => ({ ...message, ordinal: index + 1 }));
    const pushLater = (message) => {
      items.push({
        type: "userMessage",
        id: `${run.runId}:request:${message.ordinal}`,
        text: message.text,
        phase: "request",
        content: [{ type: "text", text: message.text }],
        ...message.atMs === void 0 ? {} : { atMs: message.atMs }
      });
    };
    const placeLaterBefore = (answerAt) => {
      if (answerAt === void 0) return;
      for (let at = 0; at < later.length; ) {
        const sentAt = later[at].atMs;
        if (sentAt !== void 0 && sentAt <= answerAt) pushLater(later.splice(at, 1)[0]);
        else at += 1;
      }
    };
    answers.forEach((answer, index) => {
      placeLaterBefore(answer.atMs);
      items.push({
        type: "agentMessage",
        id: `${run.runId}:${index}`,
        text: answer.text,
        ...answer.atMs === void 0 ? {} : { atMs: answer.atMs },
        // THE SHARED PREDICATE, the same one `finalAnswer` in cursor-runtime applies to the
        // live stream. Two independent expressions stood here before and came out opposite on
        // an `error` run -- see the note in terminal.ts for what that cost. A failed turn then
        // ends with its own `final_answer` item saying so (`failureItemId`, below).
        // `runTerminal` returns undefined for a run that has not ENDED as well as for one whose
        // status this host cannot name, and both default to `completed` here, matching
        // `turnStatus` above: a turn this host cannot name must not swallow what the worker
        // said. The in-progress half costs nothing -- the relay delivers only a turn that has
        // reached a terminal, so a running turn's items are phased and then not acted on.
        phase: carriesFinalAnswer(runTerminal(run.status) ?? "completed") ? "final_answer" : "response"
      });
    });
    for (const message of later) pushLater(message);
    if (endedBadly(run.status)) {
      items.push({ type: "agentMessage", id: failureItemId(run.runId), text: runFailureText(run), phase: "final_answer" });
    }
    const startedAt = epochMs(run.startedAt) ?? epochMs(run.createdAt);
    const completedAt = epochMs(run.endedAt) ?? epochMs(run.updatedAt) ?? startedAt;
    turns.push({
      id: run.runId,
      status: turnStatus(run.status),
      items,
      ...startedAt === void 0 ? {} : { startedAt },
      ...completedAt === void 0 ? {} : { completedAt }
    });
  }
  return foldContinuations(ordered, turns, continued);
}
function foldContinuations(runs, built, continued) {
  const folded = [];
  runs.forEach((run, index) => {
    const turn = built[index];
    const compaction = turn.items.some((item) => item.type === "contextCompaction");
    const head = folded.at(-1);
    if (!isContinuation(run) && !continued.has(run.runId) || head === void 0 || head.compaction) {
      folded.push({
        turn,
        compaction,
        answers: turn.items.filter((item) => item.type === "agentMessage" && item.id !== failureItemId(turn.id)).length,
        later: turn.items.filter((item) => item.type === "userMessage" && item.id !== `${turn.id}:request`).length
      });
      return;
    }
    const id = head.turn.id;
    const phase = carriesFinalAnswer(runTerminal(run.status) ?? "completed") ? "final_answer" : "response";
    const items = head.turn.items.filter((item) => item.id !== failureItemId(id)).map((item) => item.type === "agentMessage" ? { ...item, phase } : item);
    for (const item of turn.items) {
      if (item.id === `${run.runId}:request`) continue;
      if (item.id === failureItemId(run.runId)) {
        items.push({ ...item, id: failureItemId(id) });
      } else if (item.type === "userMessage") {
        head.later += 1;
        items.push({ ...item, id: `${id}:request:${head.later}` });
      } else {
        items.push({ ...item, id: `${id}:${head.answers}` });
        head.answers += 1;
      }
    }
    head.turn = {
      id,
      status: turn.status,
      items,
      ...head.turn.startedAt === void 0 ? {} : { startedAt: head.turn.startedAt },
      ...turn.completedAt === void 0 ? {} : { completedAt: turn.completedAt }
    };
  });
  return folded.map((entry) => entry.turn);
}

// src/cursor-host/host.ts
import { readFile as readFile2 } from "node:fs/promises";

// src/cursor-host/session.ts
import { randomUUID } from "node:crypto";
var START_WAIT_MS = 3e4;
var WAKE_DELAY_MS = 500;
var MAX_WAKES_PER_RESULT = 2;
var TURN_ENDED = /* @__PURE__ */ Symbol("turn ended");
var STEER_GRACE_MS = 5e3;
var RESUME_DELAYS_MS = [2e3, 5e3, 15e3, 3e4, 6e4];
var MAX_RESUMES = 20;
var DROPPED_CONNECTION = /NGHTTP2_|stream closed|ECONNRESET|socket hang up|repeated resume attempts|connection was interrupted|\[aborted\]|^\s*aborted\s*$|connection failed repeatedly/iu;
var UPLOAD_TIMEOUT = /^(?:\[deadline_exceeded\] )?bidi_append_deadline_exceeded\b/u;
var BARE_TIMEOUT = /^(?:\[deadline_exceeded\] )?the operation timed out$/u;
var SERVER_STATUS = /^(?:\[[a-z_]+\] )?HTTP (?:500|50[234]|52[0-4])$/u;
var UNAVAILABLE = /^\[unavailable\](?: |$)/u;
var RATE_LIMITED = /^(?:\[[a-z_]+\] )?HTTP 429$/u;
var RESUME_REFUSED = /* @__PURE__ */ new Set(["resume_nothing_saved", "resume_not_interrupted", "resume_missing_last_run", "resume_options_missing"]);
function errorCode(error) {
  return typeof error === "object" && error !== null ? error.code : void 0;
}
function resumable(message, code, wrapped) {
  if (DROPPED_CONNECTION.test(message) || UPLOAD_TIMEOUT.test(message) || SERVER_STATUS.test(message)) return true;
  const named = typeof code === "string";
  if (wrapped && BARE_TIMEOUT.test(message) && (code === "deadline_exceeded" || !named && message.startsWith("["))) return true;
  return (code === "unavailable" || !named && UNAVAILABLE.test(message)) && !RATE_LIMITED.test(message) && !message.includes("ALPN protocol failed to negotiate");
}
var STEER_HANDOFF_MS = 5 * 6e4;
var LOST_WAIT_MS = 10 * 6e4;
var LOST_WAIT_NOTE = "[QiYan] The connection to Cursor kept dropping while you waited without output (for example in AwaitShell), and each reconnect started that wait over, so the wait was lost. Check the state of whatever you were waiting on and continue. Keep each wait under 10 minutes and check again as often as needed: a longer wait does not survive a dropped connection.";
var GOAL_NOTE = "[QiYan] The connection to Cursor dropped before the next step of your goal began. Your goal is still active. Continue working toward it now.";
var GOAL_CLEAR = /^\s*\/goal clear\b/u;
var isNote = (text2) => text2 === LOST_WAIT_NOTE || text2 === GOAL_NOTE;
var WORK_EVENTS2 = /* @__PURE__ */ new Set(["assistant", "thinking", "tool_call", "summary", "task"]);
var STEER_HANDOFF_POLL_MS = 15e3;
var CURSOR_SETTING_SOURCES = ["all"];
var CursorSession = class {
  constructor(sdk, options) {
    this.sdk = sdk;
    this.options = options;
  }
  sdk;
  options;
  agent;
  run;
  activeUuid;
  closed = false;
  // A send between being accepted and Cursor handing back its run. Requests no longer wait for
  // one another, so a stop or a close can arrive in exactly this window, when there is no run to
  // cancel yet; they wait for this, and the turn counts as in flight while it lasts.
  starting;
  // A stop or close that arrived while a send was starting: the run is cancelled the moment it
  // exists, even if the wait for it gave up first.
  cancelOnStart = false;
  accepted = /* @__PURE__ */ new Set();
  // The live task set, keyed so a repeat report replaces rather than appends. The SDK's task
  // message carries no id of its own, so the key is its text — which is what distinguishes one
  // task from another in the only information the message provides.
  tasks = /* @__PURE__ */ new Map();
  listeners = /* @__PURE__ */ new Set();
  settling;
  // Set by a stop or a close, so a turn whose connection dropped is not resumed after the owner
  // asked it to end; `wakeResume` cuts short the wait before a resume.
  stopRequested = false;
  wakeResume;
  // While a dropped turn waits to be resumed: settles once the resumed run is installed as
  // `run`, or the turn is given up on. A steer waits for it rather than steering the dead run.
  resuming;
  // Set while `drain` reads a run: gives up on that run at once. A stop or a close uses it when the
  // run does not end after being cancelled -- a run that stopped answering may not answer that.
  // Tied to its run, so a stop that arrives late can never give up on the turn after it.
  abandonRun;
  // Owner messages steered into a run that has not answered them yet; see `STEER_HANDOFF_MS`.
  waitingSteers = /* @__PURE__ */ new Set();
  // How long the run `drain` last read had been silent when it ended, with no tool call or
  // subagent of it open; zero when one was. See `LOST_WAIT_MS`.
  lastRunQuietMs = 0;
  // When the run being drained started the reconnect it has not recovered from, if any. Silence
  // is measured up to here, not to the run's end: a run that was busy when its network went away
  // was not waiting, however long the SDK then spent retrying before it gave up.
  reconnectingSince;
  // Where the current stretch of silence began, and the longest one a reconnect ended.
  quietFrom = 0;
  longestQuietMs = 0;
  // Whether the run being drained would be continued as a lost wait if it dropped now.
  lostWaitNow;
  progress;
  // Settles when the CURRENT run's stream ends -- which, for a turn that is then resumed, is
  // well before the turn does. What a steer's "the turn ended" grace counts from.
  runEnded;
  // Present when the SDK can watch background commands. Kept apart from `tasks`: those end with
  // their run and hold off a steer handoff, and these do neither.
  shells;
  shownShells = "[]";
  wakeTimer;
  // A wakeup between being asked for and Cursor handing back its run. `starting` holds it too.
  waking;
  // What that wakeup carries, still counted as background work until its turn exists.
  wakingFor = [];
  // The turn in flight, when a wakeup started it.
  wakeUuid;
  // Set by a turn that was stopped or failed, and cleared by the owner's next message. Until
  // then finished commands wait, and that message carries them.
  wakesHeld = false;
  wakeRefusals = 0;
  wakeRepeats = 0;
  lastWoken = /* @__PURE__ */ new Set();
  compacting = 0;
  stoppingShells = false;
  // The selection the owner's last turn ran on, which a wakeup keeps.
  lastModel;
  get now() {
    return (this.options.now ?? Date.now)();
  }
  get wrapped() {
    try {
      return this.sdk.subagents?.active === true;
    } catch {
      return false;
    }
  }
  quietMs() {
    return Math.max(this.longestQuietMs, (this.reconnectingSince ?? this.now) - this.quietFrom);
  }
  subscribe(listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  // `resume` reopens an existing agent rather than forking one, so a worker that QiYan restarts
  // continues its own conversation instead of starting a second one beside it.
  async open() {
    if (this.agent) return this.status();
    const local = {
      cwd: this.options.cwd,
      settingSources: CURSOR_SETTING_SOURCES,
      onConnectionStateChange: (state) => {
        if (state.state === "reconnecting" && this.reconnectingSince === void 0) {
          this.longestQuietMs = this.quietMs();
          this.reconnectingSince = this.now;
        } else if (state.state === "connected" && this.reconnectingSince !== void 0) {
          this.reconnectingSince = void 0;
          this.quietFrom = this.now;
        }
      }
    };
    const mcp = this.options.mcpServers ? { mcpServers: this.options.mcpServers } : {};
    this.agent = this.options.agentId === void 0 ? await this.sdk.Agent.create({
      apiKey: this.options.apiKey,
      // Required for a local agent, not optional: the SDK refuses to pick one.
      model: { id: this.options.model },
      local,
      ...mcp
    }) : await this.sdk.Agent.resume(this.options.agentId, {
      apiKey: this.options.apiKey,
      model: { id: this.options.model },
      local,
      ...mcp
    });
    if (!this.closed) {
      try {
        this.shells = this.sdk.backgroundShells?.watch(this.agent, () => {
          this.shellsChanged();
        });
      } catch {
        this.shells = void 0;
      }
      this.shellsChanged();
    }
    this.emit({ type: "session/init", sessionId: this.options.sessionId, at: this.now, message: { agentId: this.agent.agentId, cwd: this.options.cwd, model: this.options.model } });
    return this.status();
  }
  get agentId() {
    return this.agent?.agentId;
  }
  // The model this session was opened on. A turn that sets an effort without naming a model
  // applies it to this one, since an effort with no model to attach to cannot be resolved.
  get model() {
    return this.options.model;
  }
  // False when this uuid was already accepted, so a retry after an ambiguous transport failure
  // reports "already accepted" instead of queueing a second turn.
  // `options` carries what the SDK's own send takes beyond the text: images, which is how an
  // attachment reaches the agent, and a model, which `send({ model })` applies to THIS turn and
  // the agent keeps afterwards.
  async send(uuid, text2, options = {}) {
    if (this.waking) await this.waking;
    if (this.closed) throw new AppError("SESSION_DETACHED", `cursor session is closed: ${this.options.sessionId}`);
    if (this.accepted.has(uuid)) return false;
    const agent = this.agent;
    if (!agent) throw new AppError("UNKNOWN_SESSION", `cursor session is not open: ${this.options.sessionId}`);
    if (this.run) throw new AppError("SESSION_BUSY", `cursor session has a turn in flight: ${this.options.sessionId}`);
    this.accepted.add(uuid);
    this.stopRequested = false;
    const sentAt = this.now;
    const images = options.images ?? [];
    const message = images.length > 0 ? { text: text2, images } : text2;
    const started = (async () => {
      let model;
      try {
        model = await options.model;
      } catch (error) {
        this.accepted.delete(uuid);
        throw error;
      }
      const run2 = model === void 0 ? await agent.send(message) : await agent.send(message, { model });
      if (model !== void 0) this.lastModel = model;
      return run2;
    })();
    this.starting = { uuid, done: started };
    let run;
    let cancel;
    try {
      run = await started;
    } catch (error) {
      this.starting = void 0;
      if (this.cancelOnStart && this.shells) this.wakesHeld = true;
      this.shellsChanged();
      throw error;
    } finally {
      this.starting = void 0;
      cancel = this.cancelOnStart;
      this.cancelOnStart = false;
    }
    this.run = run;
    this.wakesHeld = false;
    this.wakeRefusals = 0;
    this.wakeRepeats = 0;
    this.lastWoken = /* @__PURE__ */ new Set();
    if (cancel) void run.cancel().catch(() => void 0);
    this.activeUuid = uuid;
    if (run.id) this.options.recordPrompt?.({ agentId: agent.agentId, runId: run.id, text: text2, atMs: sentAt });
    this.emit({ type: "turn/accepted", sessionId: this.options.sessionId, at: this.now, uuid, ...run.id ? { runId: run.id } : {} });
    this.settling = this.consume(run, uuid, text2);
    this.shellsChanged();
    return true;
  }
  // ---- Background commands --------------------------------------------------------------------
  liveShells() {
    if (!this.shells || this.closed) return [];
    const { running, finished } = this.shells.state();
    const view = (shell, startedAt) => ({ taskId: `shell:${shell.id}`, startedAt, ...shell.title ? { description: shell.title } : {} });
    return [
      ...running.map((shell) => view(shell, shell.startedAt)),
      ...this.wakesHeld ? [] : [...this.wakingFor.filter((shell) => !finished.some((other) => other.id === shell.id)), ...finished].map((shell) => view(shell, this.now))
    ];
  }
  shellsChanged() {
    if (!this.shells) return;
    const shells = this.liveShells();
    const held = this.wakesHeld && shells.length > 0;
    const shown = JSON.stringify([...shells.map((shell) => [shell.taskId, shell.description]), ...held ? ["held"] : []]);
    if (shown !== this.shownShells) {
      this.shownShells = shown;
      this.emit({ type: "shell/set", sessionId: this.options.sessionId, at: this.now, shells, ...held ? { held: true } : {} });
    }
    this.armWake();
  }
  canWake() {
    return this.shells !== void 0 && !this.closed && !this.wakesHeld && !this.stoppingShells && !this.run && !this.starting && !this.waking && this.compacting === 0 && this.shells.state().finished.length > 0;
  }
  armWake() {
    if (this.wakeTimer !== void 0 || !this.canWake()) return;
    const delays = this.options.resumeDelaysMs ?? RESUME_DELAYS_MS;
    const delay = this.wakeRefusals > 0 ? delays[this.wakeRefusals - 1] ?? 0 : this.options.wakeDelayMs ?? WAKE_DELAY_MS;
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = void 0;
      if (this.canWake()) void this.wake();
    }, delay);
    this.wakeTimer.unref?.();
  }
  holdWakes(why) {
    this.wakesHeld = true;
    this.emit({
      type: "session/notice",
      sessionId: this.options.sessionId,
      at: this.now,
      message: `${why}; finished background commands will be reported with the next message`
    });
  }
  // Starts a turn that tells the worker which background commands finished. Never rejects.
  async wake() {
    const shells = this.shells;
    const agent = this.agent;
    if (!shells || !agent) return;
    this.wakingFor = shells.state().finished;
    const pending = this.wakingFor.map((shell) => `${shell.id}\0${shell.title}`);
    this.wakeRepeats = pending.every((key) => this.lastWoken.has(key)) ? this.wakeRepeats + 1 : 0;
    if (this.wakeRepeats >= MAX_WAKES_PER_RESULT) {
      this.wakingFor = [];
      this.holdWakes("Cursor did not take the results of finished background commands");
      this.shellsChanged();
      return;
    }
    const sentAt = this.now;
    let done;
    this.waking = new Promise((resolve2) => {
      done = resolve2;
    });
    this.starting = { uuid: randomUUID(), done: this.waking };
    let delivery;
    try {
      delivery = await (this.lastModel === void 0 ? shells.deliver() : shells.deliver({ model: this.lastModel }));
      this.wakeRefusals = 0;
    } catch (error) {
      this.wakeRepeats = Math.max(0, this.wakeRepeats - 1);
      this.wakeRefusals += 1;
      if (this.wakeRefusals > (this.options.resumeDelaysMs ?? RESUME_DELAYS_MS).length) {
        this.holdWakes(`Cursor did not start a turn (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    const cancel = this.cancelOnStart || this.closed;
    this.cancelOnStart = false;
    this.starting = void 0;
    this.waking = void 0;
    this.wakingFor = [];
    if (delivery) {
      const { run, finished } = delivery;
      const uuid = run.id || randomUUID();
      const notice = shellNotice(finished);
      this.lastWoken = new Set(pending);
      this.stopRequested = cancel;
      this.run = run;
      this.activeUuid = uuid;
      this.wakeUuid = uuid;
      if (cancel) void run.cancel().catch(() => void 0);
      if (run.id) this.options.recordPrompt?.({ agentId: agent.agentId, runId: run.id, text: notice, atMs: sentAt, notice: true });
      this.emit({ type: "turn/accepted", sessionId: this.options.sessionId, at: this.now, uuid, ...run.id ? { runId: run.id } : {}, notice });
      this.settling = this.consume(run, uuid);
    } else if (cancel) {
      this.wakesHeld = true;
    }
    done();
    this.shellsChanged();
  }
  // Ends the background commands and drops results not yet reported. A wakeup that began while
  // the request was on its way is ended too: the owner asked for this work to stop.
  async stopBackgroundWork() {
    const shells = this.shells;
    if (!shells) throw new AppError("UNSUPPORTED_CAPABILITY", "this cursor SDK cannot watch or stop background commands");
    this.stoppingShells = true;
    try {
      const pending = this.wakesHeld ? 0 : shells.state().finished.length;
      const { stopped, remaining } = await shells.stop();
      let woken = 0;
      if (this.waking || this.wakeUuid !== void 0 && this.wakeUuid === this.activeUuid) {
        await this.interrupt();
        woken = 1;
      }
      return { stopped: stopped + pending + woken, remaining };
    } finally {
      this.stoppingShells = false;
      this.shellsChanged();
    }
  }
  // Normalised to the three things the CALLER has to do, because that is what the outcome is
  // for: "delivered" (the turn has it, or the server queued it — either way ownership has
  // transferred and nothing more is sent) or "resend" (the SDK did not take it).
  // Three outcomes, kept distinct all the way out. "delivered" means the RUNNING turn has the
  // text; "queued" means the server took ownership but will run it as a SEPARATE follow-up, so
  // nothing may attribute it to the turn in flight; "resend" leaves ownership with the caller.
  //
  // A queued outcome carries the follow-up's own run when the server names it -- the SDK says
  // "`run` is the run that follow-up starts, absent when the server does not name it"
  // (`@cursor/sdk/dist/esm/run.d.ts:9-28`). Carrying it up is what lets a caller attribute the
  // owner's text to the turn that will actually contain it instead of to the one in flight.
  async steer(text2) {
    if (!this.run && this.starting) await this.starting.done.catch(() => void 0);
    if (this.resuming) await this.resuming;
    const run = this.run;
    if (!run) throw new AppError("SESSION_IDLE", `cursor session has no turn to steer: ${this.options.sessionId}`);
    if (typeof run.steer !== "function") {
      throw new AppError(
        "UNSUPPORTED_CAPABILITY",
        `this cursor run cannot be steered: ${this.options.sessionId}`
      );
    }
    const sentAt = this.now;
    const waiting = { run, text: text2, since: sentAt };
    this.waitingSteers.add(waiting);
    if (this.progress && GOAL_CLEAR.test(text2)) this.progress.clearsGoal = true;
    const ended = (this.runEnded ?? this.settling ?? Promise.resolve()).catch(() => void 0);
    const answer = run.steer(text2).then(async (value) => {
      if (value === "revert_to_followup" && !waiting.handoff && this.lostWaitNow?.run === run && this.lostWaitNow.check()) {
        waiting.reverted = true;
        await within(ended, this.options.steerGraceMs ?? STEER_GRACE_MS);
      }
      return { value };
    }, (error) => ({ error }));
    let timer;
    const turnEnded = ended.then(() => new Promise((resolve2) => {
      if (waiting.handoff) {
        resolve2(TURN_ENDED);
        return;
      }
      timer = setTimeout(() => resolve2(TURN_ENDED), this.options.steerGraceMs ?? STEER_GRACE_MS);
      timer.unref?.();
    }));
    const settled = await Promise.race([answer, turnEnded]).finally(() => {
      clearTimeout(timer);
      this.waitingSteers.delete(waiting);
    });
    if (waiting.handoff) {
      const handedOff = await waiting.handoff;
      if (handedOff instanceof AppError) throw handedOff;
      return handedOff;
    }
    if (settled === TURN_ENDED) {
      throw new AppError(
        "OPERATION_UNCERTAIN",
        "the turn ended before Cursor confirmed the message; if it does not appear, send it again"
      );
    }
    if ("error" in settled) throw settled.error;
    const outcome = settled.value;
    if (outcome === "complete_delivered") return { outcome: "delivered" };
    if (outcome === "revert_to_followup") return { outcome: "resend" };
    if (typeof outcome === "object" && outcome !== null && outcome.outcome === "queued") {
      const followUp = outcome.run?.id;
      const agentId = this.agent?.agentId;
      if (typeof followUp === "string" && followUp.length > 0 && agentId !== void 0) {
        this.options.recordPrompt?.({ agentId, runId: followUp, text: text2, atMs: sentAt });
      }
      return {
        outcome: "queued",
        ...typeof followUp === "string" && followUp.length > 0 ? { followUpTurnId: followUp } : {}
      };
    }
    throw new AppError(
      "OPERATION_UNCERTAIN",
      `cursor returned an unrecognised steer outcome: ${JSON.stringify(outcome)}`
    );
  }
  // Waits, bounded, for a send that is still starting, and marks its run to be cancelled when it
  // arrives. A send Cursor never answers must not make a stop or a close wait forever.
  async startedOrGaveUp() {
    const starting = this.starting;
    if (!starting) return;
    this.cancelOnStart = true;
    let timer;
    await Promise.race([
      starting.done.catch(() => void 0),
      new Promise((resolve2) => {
        timer = setTimeout(resolve2, this.options.startWaitMs ?? START_WAIT_MS);
      })
    ]).finally(() => clearTimeout(timer));
  }
  async interrupt() {
    this.stopRequested = true;
    this.wakeResume?.();
    await this.startedOrGaveUp();
    const run = this.run;
    if (!run) return;
    await this.cancelBounded(run);
  }
  // Cancels the run and waits for its turn to settle, each for at most `startWaitMs`; a run that
  // has not ended by then is abandoned, which settles the turn as interrupted.
  async cancelBounded(run) {
    const wait = this.options.startWaitMs ?? START_WAIT_MS;
    const settling = this.settling;
    await within(run.cancel().catch(() => void 0), wait);
    if (!settling) return;
    if (await within(settling.then(() => true, () => true), wait) === void 0) {
      if (this.abandonRun?.run === run) this.abandonRun.abandon();
      await settling.catch(() => void 0);
    }
  }
  status() {
    return {
      sessionId: this.options.sessionId,
      activity: this.run || this.starting ? "working" : "idle",
      inFlightTurns: this.activeUuid ? [this.activeUuid] : this.starting ? [this.starting.uuid] : [],
      unattributedTurn: false,
      // Reported as "subagent" because that is what a Cursor task is — a `Task` child with its
      // own session. QiYan's two kinds exist because the Web UI reports them separately.
      backgroundTasks: [
        ...[...this.tasks.values()].map((task) => ({ kind: "subagent", ...task })),
        ...this.liveShells().map((shell) => ({ kind: "background", ...shell }))
      ]
    };
  }
  // The manual half of compaction, which is the CLI's `/summarize`. The automatic half arrives
  // through the same `summary` message and needs no caller.
  async compact() {
    const agent = this.agent;
    if (!agent) throw new AppError("UNKNOWN_SESSION", `cursor session is not open: ${this.options.sessionId}`);
    if (this.run || this.waking) throw new AppError("SESSION_BUSY", `cursor session has a turn in flight: ${this.options.sessionId}`);
    this.compacting += 1;
    try {
      const run = await agent.summarize();
      const thinking = this.liveThinking();
      for await (const event of run.stream()) this.project(event, thinking);
      thinking.finish();
      await run.wait();
    } finally {
      this.compacting -= 1;
      this.armWake();
    }
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.wakeTimer);
    this.wakeTimer = void 0;
    this.wakeResume?.();
    await this.startedOrGaveUp();
    if (this.run) await this.cancelBounded(this.run);
    await this.settling?.catch(() => void 0);
    try {
      this.shells?.close();
    } catch {
    }
    this.emit({ type: "session/closed", sessionId: this.options.sessionId, at: this.now });
    this.listeners.clear();
  }
  // Drains the run's event stream and settles the turn exactly once, whatever the stream does.
  // A turn that ends without a terminal event is reported as failed rather than left in flight:
  // core is waiting on it, and "no answer" is not a state it can reconcile.
  //
  // A run that failed because its connection to Cursor dropped is not the end of the turn: the
  // agent resumes it from its last saved step (`resumeTurn`), as a new run under the same turn,
  // and this keeps draining until a run ends for another reason. A stop or a close ends that.
  async consume(first, uuid, prompt = "") {
    let run = first;
    const progress = { open: /* @__PURE__ */ new Set(), seen: /* @__PURE__ */ new Set(), ended: /* @__PURE__ */ new Set(), worked: false, clearsGoal: GOAL_CLEAR.test(prompt) };
    this.progress = progress;
    let status = "failed";
    let result;
    let failure;
    let inARow = 0;
    let total = 0;
    try {
      let thrown;
      for (; ; ) {
        let dropped;
        let handoff;
        let streamed = false;
        let endRun;
        this.runEnded = new Promise((resolve2) => {
          endRun = resolve2;
        });
        try {
          const drained = await this.drain(run, progress, total < MAX_RESUMES, () => {
            streamed = true;
          });
          if ("abandoned" in drained) {
            status = this.closed || this.stopRequested ? "interrupted" : "failed";
            result = void 0;
            failure = void 0;
          } else if ("handoff" in drained) {
            handoff = drained.handoff;
            status = "interrupted";
            result = void 0;
            failure = void 0;
          } else {
            const outcome = drained.outcome;
            result = outcome;
            status = terminalStatus(outcome.status);
            failure = void 0;
            if (status === "failed") {
              const message = outcome.error?.message;
              failure = {
                ...typeof message === "string" && message.length > 0 ? { reason: message } : {},
                ...typeof outcome.status === "string" && outcome.status.toLowerCase() === "expired" ? { expired: true } : {}
              };
              if (typeof message === "string" && resumable(message, outcome.error?.code, this.wrapped)) dropped = message;
            }
          }
        } catch (error) {
          status = this.closed ? "interrupted" : "failed";
          result = void 0;
          failure = void 0;
          thrown = error instanceof Error ? error.message : String(error);
          if (resumable(thrown, errorCode(error), this.wrapped)) dropped = thrown;
        }
        if (dropped !== void 0 && this.lastRunQuietMs >= (this.options.lostWaitMs ?? LOST_WAIT_MS) && total < MAX_RESUMES && !this.closed && !this.stopRequested) {
          total += 1;
          const waiting = [...this.waitingSteers].filter((steer) => steer.run === run && steer.handoff === void 0);
          let settle;
          const decided = new Promise((done) => {
            settle = done;
          });
          for (const steer of waiting) steer.handoff = decided;
          handoff = {
            texts: [LOST_WAIT_NOTE, ...waiting.map((steer) => steer.text)],
            silentMs: this.lastRunQuietMs,
            reason: "lost-wait",
            settle
          };
        }
        endRun();
        if (streamed && run !== first) inARow = 0;
        let next;
        if (dropped !== void 0 || handoff !== void 0) {
          let resumed;
          this.resuming = new Promise((resolve2) => {
            resumed = resolve2;
          });
          try {
            if (handoff !== void 0) {
              const sent = await this.handOff(run, uuid, handoff);
              if (sent) next = { run: sent, inARow: 0, total, sent: true };
            } else {
              next = await this.resumeDropped(run, uuid, dropped, inARow, total, progress);
            }
          } finally {
            if (!next) this.run = void 0;
            this.resuming = void 0;
            resumed();
          }
        }
        if (!next) {
          if ((dropped !== void 0 || handoff !== void 0) && (this.closed || this.stopRequested)) {
            status = "interrupted";
            failure = void 0;
          } else if (handoff !== void 0) {
            status = "failed";
            failure = {
              reason: handoff.reason === "steer" ? "Cursor did not confirm a run with the owner's message after QiYan stopped a silent wait" : `Cursor did not start a run to continue the turn after its connection kept dropping during a silent wait (${dropped})`
            };
          } else if (thrown !== void 0) {
            this.emit({ type: "session/error", sessionId: this.options.sessionId, at: this.now, message: thrown });
          }
          break;
        }
        if (next.sent) {
          progress.open.clear();
          progress.worked = false;
        }
        if (next.sent && this.tasks.size > 0) {
          this.tasks.clear();
          this.emit({ type: "task/set", sessionId: this.options.sessionId, at: this.now, tasks: [] });
        }
        thrown = void 0;
        inARow = next.inARow;
        total = next.total;
        run = next.run;
      }
    } finally {
      this.run = void 0;
      this.progress = void 0;
      this.lostWaitNow = void 0;
      this.activeUuid = void 0;
      this.wakeUuid = void 0;
      if (this.shells) {
        if (status !== "completed" || this.stopRequested) this.wakesHeld = true;
        this.shellsChanged();
      }
      if (this.tasks.size > 0) {
        this.tasks.clear();
        this.emit({ type: "task/set", sessionId: this.options.sessionId, at: this.now, tasks: [] });
      }
      this.emit({
        type: "turn/completed",
        sessionId: this.options.sessionId,
        at: this.now,
        uuid,
        status,
        ...run.id ? { runId: run.id } : {},
        ...result === void 0 ? {} : { result },
        ...failure === void 0 ? {} : { failure }
      });
    }
  }
  // Stops a run that kept an owner's message waiting in silence (`STEER_HANDOFF_MS`) and sends the
  // waiting messages as the turn's next run. Returns that run, installed as the turn's run, or
  // nothing when the turn ends here: the owner stopped it, or Cursor would not start the run.
  // Each waiting steer is told what became of its message either way.
  //
  // The stopped run is waited for first, bounded: Cursor refuses a new run as busy while the
  // stopped one is still saving. A refusal is tried again after the resume waits; a send that does not
  // answer in time is not, since Cursor may have taken the text.
  async handOff(stoppedRun, uuid, handoff) {
    const agent = this.agent;
    const text2 = handoff.texts.join("\n\n");
    const minutes = Math.max(1, Math.round(handoff.silentMs / 6e4));
    const startWait = this.options.startWaitMs ?? START_WAIT_MS;
    const stopping = () => this.closed || this.stopRequested;
    const stopped = new Promise((resolve2) => {
      this.wakeResume = () => resolve2("stopped");
    });
    let outcome = { outcome: "resend" };
    try {
      this.emit({
        type: "session/notice",
        sessionId: this.options.sessionId,
        at: this.now,
        message: handoff.reason === "goal" ? `turn ${uuid}: the connection to Cursor dropped between steps of an active goal; continuing the goal` : handoff.reason === "steer" ? `turn ${uuid}: Cursor sent nothing for ${minutes} min while your message waited (a wait it does not report, such as AwaitShell); stopping that wait and sending your message` : `turn ${uuid}: the connection to Cursor kept dropping during a silent wait of ${minutes} min (such as AwaitShell), and resuming would only start that wait over; continuing the turn with a note that the wait was lost`
      });
      await within(Promise.race([stoppedRun.cancel().catch(() => void 0), stopped]), startWait);
      if (!agent) return void 0;
      const delays = [0, ...this.options.resumeDelaysMs ?? RESUME_DELAYS_MS];
      for (const delay of delays) {
        if (stopping()) return void 0;
        if (delay > 0 && await within(stopped, delay) === "stopped") return void 0;
        const sentAt = this.now;
        const call = agent.send(text2);
        const answer = await within(Promise.race([
          call.then((run2) => ({ run: run2 }), (error) => ({ error })),
          stopped
        ]), startWait);
        if (answer === void 0 || answer === "stopped" || stopping()) {
          void call.then((late) => late.cancel(), () => void 0).catch(() => void 0);
          if (answer === "stopped" || stopping()) return void 0;
          outcome = new AppError(
            "OPERATION_UNCERTAIN",
            "Cursor did not answer in time when QiYan sent this message after stopping a silent wait; if it does not appear, send it again"
          );
          return void 0;
        }
        if ("error" in answer) continue;
        const run = answer.run;
        this.run = run;
        if (run.id) {
          this.options.recordPrompt?.({
            agentId: agent.agentId,
            runId: run.id,
            text: handoff.texts.filter((part) => !isNote(part)).join("\n\n"),
            atMs: sentAt,
            continues: true
          });
          this.emit({ type: "turn/accepted", sessionId: this.options.sessionId, at: this.now, uuid, runId: run.id });
        }
        outcome = { outcome: "delivered" };
        return run;
      }
      this.emit({
        type: "session/notice",
        sessionId: this.options.sessionId,
        at: this.now,
        message: handoff.reason === "goal" ? `turn ${uuid}: Cursor did not start a run to continue the goal` : handoff.reason === "steer" ? `turn ${uuid}: Cursor did not start a run with your message after its silent wait was stopped` : `turn ${uuid}: Cursor did not start a run to continue the turn after its silent wait was lost`
      });
      return void 0;
    } finally {
      this.wakeResume = void 0;
      handoff.settle(outcome);
    }
  }
  // Resumes a turn whose connection dropped, after a wait that grows with each attempt in a row.
  // Returns the run that continues it, already installed as the turn's run, or nothing when the
  // turn should end as it is: the SDK cannot resume, the owner stopped it, or the attempts ran
  // out, or the SDK refused for good. Any other resume that fails, or that Cursor does not answer
  // within `startWaitMs`, counts as an attempt.
  //
  // A stop or a close cuts short both the wait and a `resumeTurn` call still in flight -- the
  // same network that dropped the turn can leave that call unanswered, and a stop must not wait
  // on it. A run that arrives after being given up on is cancelled.
  async resumeDropped(dropped, uuid, reason, inARow, total, progress) {
    const what = "connection to Cursor dropped";
    const agent = this.agent;
    const delays = this.options.resumeDelaysMs ?? RESUME_DELAYS_MS;
    const stopped = new Promise((resolve2) => {
      this.wakeResume = () => resolve2("stopped");
    });
    const stopping = () => this.closed || this.stopRequested;
    let abandoned;
    try {
      while (agent?.resumeTurn && inARow < delays.length && total < MAX_RESUMES) {
        if (stopping()) return void 0;
        const delay = delays[inARow];
        inARow += 1;
        total += 1;
        this.emit({
          type: "session/notice",
          sessionId: this.options.sessionId,
          at: this.now,
          message: `turn ${uuid}: ${what} (${reason}); resuming from the last saved step in ${delay / 1e3}s (attempt ${inARow} of ${delays.length}, ${total} this turn)`
        });
        this.emit({
          type: "content/thinking",
          sessionId: this.options.sessionId,
          at: this.now,
          text: `${what[0].toUpperCase()}${what.slice(1)}; resuming in ${delay / 1e3}s (attempt ${inARow} of ${delays.length})`
        });
        if (await within(stopped, delay) === "stopped" || stopping()) return void 0;
        if (abandoned) {
          await within(Promise.race([abandoned, stopped]), this.options.startWaitMs ?? START_WAIT_MS);
          abandoned = void 0;
          if (stopping()) return void 0;
        }
        const call = agent.resumeTurn();
        const answer = await within(Promise.race([
          call.then((run) => ({ run }), (error) => ({ error })),
          stopped
        ]), this.options.startWaitMs ?? START_WAIT_MS);
        if (answer === void 0 || answer === "stopped" || stopping()) {
          abandoned = call.then((late) => late.cancel(), () => void 0).catch(() => void 0);
          if (answer === "stopped" || stopping()) return void 0;
          reason = "Cursor did not answer the resume";
          continue;
        }
        if ("error" in answer) {
          reason = answer.error instanceof Error ? answer.error.message : String(answer.error);
          const code = errorCode(answer.error);
          if (code === "resume_not_interrupted" && this.options.goalActive && !progress.clearsGoal) {
            const active = await within(
              Promise.race([this.options.goalActive(agent.agentId).catch(() => false), stopped]),
              this.options.startWaitMs ?? START_WAIT_MS
            );
            if (stopping()) return void 0;
            if (active === true) {
              const run = await this.handOff(dropped, uuid, { texts: [GOAL_NOTE], silentMs: 0, reason: "goal", settle: () => void 0 });
              return run ? { run, inARow, total, sent: true } : void 0;
            }
          }
          if (RESUME_REFUSED.has(code)) {
            this.emit({ type: "session/notice", sessionId: this.options.sessionId, at: this.now, message: `turn ${uuid}: not resumed (${reason})` });
            return void 0;
          }
          continue;
        }
        this.run = answer.run;
        if (answer.run.id) {
          this.options.recordPrompt?.({ agentId: agent.agentId, runId: answer.run.id, text: "", atMs: this.now, continues: true });
          this.emit({ type: "turn/accepted", sessionId: this.options.sessionId, at: this.now, uuid, runId: answer.run.id });
        }
        return { run: answer.run, inARow, total };
      }
      return void 0;
    } finally {
      this.wakeResume = void 0;
    }
  }
  // Reads a run to its end. Gives up on it early in two cases: a stop whose cancel the run does not
  // answer (`abandonRun`), and an owner's message that has waited `steerHandoffMs` on a run that
  // sent nothing meanwhile with no tool call or subagent of it open (see `STEER_HANDOFF_MS`). The
  // silence is measured through `wait()` as well as the stream: a run whose stream ended but whose
  // result never comes holds the owner's message just the same.
  async drain(run, progress, mayRecover, onProgress) {
    const limit = this.options.steerHandoffMs ?? STEER_HANDOFF_MS;
    this.lastRunQuietMs = 0;
    this.reconnectingSince = void 0;
    this.longestQuietMs = 0;
    const openCalls = progress.open;
    const carried = /* @__PURE__ */ new Set([...openCalls, ...this.tasks.keys()]);
    let lastEventAt = this.now;
    this.quietFrom = lastEventAt;
    const quiet = () => progress.worked && openCalls.size === 0 && this.tasks.size === 0 ? this.quietMs() : 0;
    this.lostWaitNow = {
      run,
      check: () => mayRecover && !this.closed && !this.stopRequested && quiet() >= (this.options.lostWaitMs ?? LOST_WAIT_MS)
    };
    let timer;
    const arm = (check, ms) => {
      timer = setTimeout(check, ms);
      timer.unref?.();
    };
    const handedOff = new Promise((resolve2) => {
      if (!(limit > 0)) return;
      const poll = Math.min(limit, STEER_HANDOFF_POLL_MS);
      const check = () => {
        const waiting = [...this.waitingSteers].filter((steer) => steer.run === run && steer.handoff === void 0 && !steer.reverted);
        if (waiting.length === 0 || openCalls.size > 0 || this.tasks.size > 0 || this.closed || this.stopRequested) {
          arm(check, poll);
          return;
        }
        const since = Math.max(lastEventAt, Math.min(...waiting.map((steer) => steer.since)));
        const silentMs = this.now - since;
        if (silentMs < limit) {
          arm(check, Math.min(poll, limit - silentMs));
          return;
        }
        let settle;
        const decided = new Promise((done) => {
          settle = done;
        });
        for (const steer of waiting) steer.handoff = decided;
        resolve2({ handoff: { texts: waiting.map((steer) => steer.text), silentMs: this.now - lastEventAt, reason: "steer", settle } });
      };
      arm(check, poll);
    });
    const abandoned = new Promise((resolve2) => {
      this.abandonRun = { run, abandon: () => resolve2({ abandoned: true }) };
    });
    const gaveUp = Promise.race([handedOff, abandoned]);
    const events = run.stream()[Symbol.asyncIterator]();
    const thinking = this.liveThinking();
    let streamDone = false;
    try {
      for (; ; ) {
        const next = await Promise.race([events.next(), gaveUp]);
        if ("handoff" in next || "abandoned" in next) return next;
        if (next.done) {
          streamDone = true;
          break;
        }
        const event = next.value;
        if (event.type === "status") {
          this.project(event, thinking);
          continue;
        }
        lastEventAt = this.now;
        this.quietFrom = lastEventAt;
        this.longestQuietMs = 0;
        this.reconnectingSince = void 0;
        if (WORK_EVENTS2.has(event.type)) progress.worked = true;
        let advanced = true;
        let movedOn = event.type === "assistant" || event.type === "thinking";
        if (event.type === "tool_call" && typeof event.call_id === "string") {
          const id = event.call_id;
          const status = typeof event.status === "string" ? event.status : "running";
          movedOn = !progress.seen.has(id);
          carried.delete(id);
          if (status !== "running") {
            advanced = !progress.ended.has(id);
            openCalls.delete(id);
            progress.ended.add(id);
          } else {
            advanced = movedOn;
            if (progress.ended.has(id) && !openCalls.has(id) && event.name !== "task") carried.add(id);
            openCalls.add(id);
          }
          progress.seen.add(id);
        } else if (event.type === "task") {
          carried.delete(typeof event.text === "string" && event.text || "task");
        }
        if (movedOn && carried.size > 0) {
          let dropped = false;
          for (const id of carried) {
            openCalls.delete(id);
            if (this.tasks.delete(id)) dropped = true;
          }
          carried.clear();
          if (dropped) this.emit({ type: "task/set", sessionId: this.options.sessionId, at: this.now, tasks: [...this.tasks.values()] });
        }
        if (advanced) onProgress();
        this.project(event, thinking);
      }
      thinking.finish();
      return await Promise.race([run.wait().then((value) => ({ outcome: value })), gaveUp]);
    } finally {
      clearTimeout(timer);
      this.abandonRun = void 0;
      this.lastRunQuietMs = quiet();
      if (!streamDone) void Promise.resolve(events.return?.()).catch(() => void 0);
    }
  }
  liveThinking() {
    return new CursorThinking("live", (text2) => {
      this.emit({ type: "content/thinking", sessionId: this.options.sessionId, at: this.now, text: text2 });
    });
  }
  project(event, thinking) {
    thinking.push(event, this.now);
    if (event.type === "summary") {
      if (event.status === "running") return;
      if (event.status === "error") {
        this.emit({ type: "session/error", sessionId: this.options.sessionId, at: this.now, message: "cursor summarization failed" });
        return;
      }
      this.emit({ type: "session/compacted", sessionId: this.options.sessionId, at: this.now, trigger: "summary" });
      return;
    }
    if (event.type === "task") {
      this.trackTask(event);
      return;
    }
    if (event.type === "user") {
      this.emit({ type: "content/user", sessionId: this.options.sessionId, at: this.now });
      return;
    }
    if (event.type === "assistant" && event.message) {
      this.emit({ type: "content/assistant", sessionId: this.options.sessionId, at: this.now, message: event.message });
      return;
    }
    if (event.type === "tool_call") {
      if (event.name === "task") this.trackTaskCall(event);
      const callId = typeof event.call_id === "string" ? event.call_id : void 0;
      if (callId === void 0) return;
      this.emit({
        type: "content/tool",
        sessionId: this.options.sessionId,
        at: this.now,
        callId,
        ...typeof event.name === "string" ? { name: event.name } : {},
        status: typeof event.status === "string" ? event.status : "running"
      });
      return;
    }
    if (event.type === "system" && event.subtype === "init") {
      this.emit({ type: "session/init", sessionId: this.options.sessionId, at: this.now, message: { ...event } });
    }
  }
  // A task message carries a status and text and no id. "completed"/"done"/"error" retire it;
  // anything else is a task that is still live. The whole set is republished on every change so
  // a consumer never keeps its own counters.
  // A subagent, from either shape Cursor reports one in.
  //
  // `SDKTaskMessage` is declared (messages.d.ts:76-82) and this listened for it alone -- but
  // measured over every run of a real worker, 1342 events, it NEVER arrives: 0 messages of type
  // "task", while 18 `tool_call` frames named "task" do. So the subagent count this host
  // published was always zero, and the panel's indicator was dead for Cursor from the start.
  //
  // Both are handled. The tool-call shape is keyed by `call_id` (its frames repeat -- measured,
  // each call arrives at least twice "running" before "completed") and labelled from
  // `args.description`, which the real frames carry: "Analyze Megatron parallelism and layout
  // diffs". The message shape is kept because the SDK declares it and this host pins no version.
  trackTask(event) {
    const text2 = typeof event.text === "string" ? event.text : "";
    this.setTask(text2 || "task", text2, event.status, event.model);
  }
  trackTaskCall(event) {
    const callId = typeof event.call_id === "string" ? event.call_id : void 0;
    if (callId === void 0) return;
    const args = event.args;
    this.setTask(callId, args?.description, event.status, args?.model);
  }
  setTask(key, label, status, selection) {
    if (status === "completed" || status === "done" || status === "error" || status === "cancelled") {
      if (!this.tasks.delete(key)) return;
    } else {
      const old = this.tasks.get(key);
      const description = typeof label === "string" && label.trim() || old?.description;
      const model = typeof selection === "string" && selection.trim() || old?.model;
      if (old && old.description === description && old.model === model) return;
      this.tasks.set(key, {
        taskId: key,
        startedAt: old?.startedAt ?? this.now,
        ...description ? { description } : {},
        ...model ? { model } : {}
      });
    }
    this.emit({ type: "task/set", sessionId: this.options.sessionId, at: this.now, tasks: [...this.tasks.values()] });
  }
  emit(event) {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
      }
    }
  }
};
function shellNotice(finished) {
  if (finished.length === 0) return "Background commands finished.";
  return finished.map((shell) => {
    const title = shell.title.replace(/\s+/gu, " ").trim();
    const name = title.length > 120 ? `${title.slice(0, 120)}\u2026` : title;
    const what = shell.status === "success" ? "finished" : shell.status === "aborted" ? "was stopped" : "failed";
    const detail = shell.status !== "success" && shell.detail ? ` (${shell.detail})` : "";
    return `Background command${name ? ` "${name}"` : ""} ${what}${detail}.`;
  }).join("\n");
}
function terminalStatus(value) {
  return runTerminal(typeof value === "string" ? value : "") ?? "failed";
}
async function within(promise, ms) {
  let timer;
  return await Promise.race([
    promise,
    new Promise((resolve2) => {
      timer = setTimeout(() => resolve2(void 0), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

// src/cursor-host/host.ts
function isUnclaimedReservation(run, before) {
  if (run.status.toLowerCase() !== "queued") return false;
  if (run.startedAt !== null && run.startedAt !== void 0) return false;
  return typeof run.createdAt === "number" && run.createdAt < before;
}
var LocalCursorHost = class _LocalCursorHost {
  constructor(sdk, options) {
    this.sdk = sdk;
    this.options = options;
    this.startedAt = options.now?.() ?? Date.now();
  }
  sdk;
  options;
  sessions = /* @__PURE__ */ new Map();
  unsubscribes = /* @__PURE__ */ new Map();
  listeners = /* @__PURE__ */ new Set();
  // Transcript paths already reported missing, so a worker without one is said once per process
  // rather than on every history read -- which, uncached, is every page the panel asks for.
  missingTranscripts = /* @__PURE__ */ new Set();
  models_;
  // When this process began, used to date a reservation against. Set in the constructor rather
  // than as a field initialiser, which would read `options` before it is assigned.
  startedAt;
  // Agents whose handle THIS process dropped, and when. A reservation is unclaimable once the
  // `Agent` object holding it is gone, and the process ending is not the only way that happens:
  // `thread/unsubscribe` closes the session while this process keeps running, so create a worker,
  // never message it, unadopt, re-adopt, and the reservation would outlive a start-time gate and
  // wedge the worker again -- the same incident, one adopt cycle instead of one restart.
  //
  // The drop TIME, not a blanket exemption for the agent: this is certain knowledge that the
  // handle died at that moment, so it widens the window only to rows created while this process
  // held the agent. A row a peer instance inserts AFTERWARDS is newer than the threshold, and
  // stays safe -- which is the case a bare set of agent ids would have got wrong, cancelling a
  // peer's follow-up an hour after this process let the agent go.
  //
  // What moving the threshold later does admit is a row a peer inserted WHILE this process held
  // the agent and had not started yet when we look. That is traded, not absent: the peer has to
  // be mid-insert within milliseconds of a close this process just performed, and a peer running
  // a turn on an agent this process is holding is the contention this predicate already concedes
  // it cannot resolve from the store alone.
  handleDropped = /* @__PURE__ */ new Map();
  // Agents whose session is still closing, so a reopen can wait for it; see `open`.
  closing = /* @__PURE__ */ new Map();
  async open(request) {
    const existing = this.sessions.get(request.sessionId);
    if (existing) return existing.status();
    if (request.agentId !== void 0) await this.closing.get(request.agentId);
    if (this.sessions.has(request.sessionId)) return this.sessions.get(request.sessionId).status();
    const session = new CursorSession(this.sdk, {
      sessionId: request.sessionId,
      cwd: request.cwd,
      model: request.model,
      apiKey: this.options.apiKey,
      ...this.options.mcpServers ? { mcpServers: this.options.mcpServers } : {},
      ...request.agentId === void 0 ? {} : { agentId: request.agentId },
      ...this.options.now ? { now: this.options.now } : {},
      ...this.options.startWaitMs === void 0 ? {} : { startWaitMs: this.options.startWaitMs },
      ...this.options.steerGraceMs === void 0 ? {} : { steerGraceMs: this.options.steerGraceMs },
      ...this.options.resumeDelaysMs === void 0 ? {} : { resumeDelaysMs: this.options.resumeDelaysMs },
      ...this.options.steerHandoffMs === void 0 ? {} : { steerHandoffMs: this.options.steerHandoffMs },
      ...this.options.lostWaitMs === void 0 ? {} : { lostWaitMs: this.options.lostWaitMs },
      ...this.options.wakeDelayMs === void 0 ? {} : { wakeDelayMs: this.options.wakeDelayMs },
      ...this.options.openStore ? { goalActive: async (agentId) => (await this.goal(agentId, request.cwd)).goal?.status === "active" } : {},
      recordPrompt: (record) => {
        const path = this.promptLogPath(record.agentId, request.cwd);
        if (path === void 0) return;
        void appendPromptRecord(path, { runId: record.runId, text: record.text, atMs: record.atMs, ...record.notice ? { notice: true } : {}, ...record.continues ? { continues: true } : {} }).catch((error) => {
          this.options.report?.(`could not record the prompt of ${record.runId} at ${path}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    });
    this.sessions.set(request.sessionId, session);
    this.unsubscribes.set(request.sessionId, session.subscribe((event) => {
      if (event.type === "session/error") {
        this.options.report?.(`session ${request.sessionId}: run ended in an exception: ${event.message}`);
      }
      if (event.type === "session/notice") this.options.report?.(`session ${request.sessionId}: ${event.message}`);
      for (const listener of this.listeners) listener(event);
    }));
    if (request.agentId !== void 0) await this.releaseCreateReservation(request.agentId, request.cwd);
    return await session.open();
  }
  // `Agent.create` does not make an empty agent: it allocates turn 1 as a `queued` run, pins it
  // as the agent's `activeRunId`, and RETURNS it to the caller (`createAgent` in the installed
  // build). The first `send()` on that same object fills the reservation -- measured on a fresh
  // agent: `1:queued` -> `1:running` -> `1:finished`, `activeRunId` back to null.
  //
  // A RESUMED agent holds no such handle, so its `send()` takes the follow-up path, which calls
  // the busy check with `throwIfBusy: true` and refuses:
  //
  //   AgentBusyError: Agent agent-... already has active run run-...
  //
  // QiYan creates the agent at `create_session` and does NOT send a first turn -- it waits for
  // the owner. So a worker created and not messaged before this process ends is wedged FOREVER:
  // every later send resumes the agent and is refused, and the refusal reaches the owner through
  // `turn/start`'s uncertain-outcome path. Measured on a real worker, created 2026-12-04 21:41
  // and unusable from then on.
  //
  // What may be cancelled is narrowed by `isUnclaimedReservation`, which carries the reasoning
  // about what this predicate can and cannot tell apart. A run that is actually `running` is
  // never touched: that is a real turn, possibly another instance's, and `local: { force: true }`
  // would discard work this host cannot see.
  //
  // Best effort, and REPORTED rather than swallowed. Failing the open would turn a transient NFS
  // lock timeout into a worker that reads as dead, and `open()` is not "deliver this message" --
  // a history read reaches it too. A send that still cannot run carries the SDK's own reason, so
  // the owner is not left guessing; `report` is for the operator, because a catch that leaves no
  // trace is how the incident this fixes cost an hour of elimination.
  async releaseCreateReservation(agentId, cwd) {
    const open = this.options.openStore;
    const cancel = this.sdk.Agent.cancelRun;
    if (open === void 0 || cancel === void 0) return;
    const unclaimableBefore = Math.max(this.startedAt, this.handleDropped.get(agentId) ?? 0);
    try {
      const store = await open(cwd);
      try {
        for (const run of await listRuns(store, agentId)) {
          if (!isUnclaimedReservation(run, unclaimableBefore)) continue;
          await cancel.call(this.sdk.Agent, run.runId, { cwd });
        }
      } finally {
        await store.dispose?.().catch(() => void 0);
      }
    } catch (error) {
      this.options.report?.(`stale-reservation release on ${agentId} did not complete: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  async close(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    const dropped = session.agentId;
    if (dropped !== void 0) this.handleDropped.set(dropped, this.options.now?.() ?? Date.now());
    const closing = session.close();
    if (dropped !== void 0) {
      const done = closing.catch(() => void 0);
      this.closing.set(dropped, done);
      void done.then(() => {
        if (this.closing.get(dropped) === done) this.closing.delete(dropped);
      });
    }
    await closing;
    this.unsubscribes.get(sessionId)?.();
    this.unsubscribes.delete(sessionId);
  }
  // A thread's own conversation, read from the SDK's local store rather than from memory, so a
  // worker's past survives this process. `openStore` is injected because the store is the SDK's
  // and the host must stay drivable by a stand-in.
  async history(agentId, cwd) {
    const open = this.options.openStore;
    if (!open) {
      throw new AppError("UNSUPPORTED_CAPABILITY", "this cursor host was built without a history store");
    }
    const store = await open(cwd);
    try {
      const transcript = await this.transcript(store, agentId, cwd);
      const prompts = await this.prompts(agentId, cwd);
      return await readAgentHistory(store, agentId, { transcript, prompts });
    } finally {
      await store.dispose?.().catch(() => void 0);
    }
  }
  // One turn's reasoning trace, by the id Cursor's store files that turn under.
  //
  // Separate from `history` on purpose: see `readTurnTrace`. The caller passes the RUN id,
  // which it holds because the stream reported it on `turn/completed`, AND the agent the run
  // must belong to -- the store is per workspace, so two workers sharing a cwd share it, and
  // `readTurnTrace` refuses a run that is not this agent's rather than serving a neighbour's
  // reasoning. A run id that does not resolve is reported, not answered as an empty trace.
  async trace(agentId, runId, cwd) {
    const open = this.options.openStore;
    if (!open) {
      throw new AppError("UNSUPPORTED_CAPABILITY", "this cursor host was built without a history store");
    }
    const store = await open(cwd);
    try {
      return await readTurnTrace(store, agentId, runId, await this.prompts(agentId, cwd));
    } finally {
      await store.dispose?.().catch(() => void 0);
    }
  }
  // The agent's goal, from its latest checkpoint. Cursor publishes no goal events and no goal
  // API; the conversation state it checkpoints is the one place a goal is written down.
  async goal(agentId, cwd) {
    const open = this.options.openStore;
    if (!open) {
      throw new AppError("UNSUPPORTED_CAPABILITY", "this cursor host was built without a history store");
    }
    const store = await open(cwd);
    try {
      const { agents, checkpoints } = store;
      if (!agents || !checkpoints) {
        throw new AppError("UNSUPPORTED_CAPABILITY", "this cursor store exposes no checkpoints, so a goal cannot be read");
      }
      return await readAgentGoal({ agents, checkpoints }, agentId);
    } finally {
      await store.dispose?.().catch(() => void 0);
    }
  }
  // Cursor's own transcript for an agent, which is where the owner's prompts actually live:
  // the SDK's run event stream records the agent's side of the turn and the run's ids, and no
  // user message at all.
  //
  // A transcript that does not EXIST yields nothing: a worker whose transcript was pruned, or
  // that has not written one yet, still has a history worth serving, and failing the whole read
  // would turn a missing prompt into a missing conversation.
  //
  // A transcript that exists and could not be READ is a failure, and is reported as one. It used
  // to yield nothing as well, and that answer is not "no prompts" but "every prompt gone": the
  // history comes back with none of the owner's messages in it, looks complete, and the runtime
  // caches it until the turn ends. Seen on a real worker an hour into one turn: the panel showed
  // only the worker's replies, while the same store read again returned all 53 prompts. Failing
  // leaves nothing cached, so the next read tries again.
  //
  // The cost is that an error that PERSISTS -- a permission change, a file grown past what one
  // string can hold -- now blocks the history until someone fixes the file, where it used to
  // drop only the prompts. That is the honest outcome: the alternative is a confident page that
  // is missing the owner's half of the conversation.
  async transcript(store, agentId, cwd) {
    const stateRoot = store.stateRoot;
    const path = cursorTranscriptPath({
      agentId,
      workspaceRef: cwd,
      ...typeof stateRoot === "string" ? { stateRoot } : {}
    });
    let text2;
    try {
      text2 = await readFile2(path, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") {
        if (!this.missingTranscripts.has(path)) {
          this.missingTranscripts.add(path);
          this.options.report?.(`no transcript for ${agentId} at ${path}; serving its history without the owner's messages`);
        }
        return [];
      }
      throw new AppError("OPERATION_FAILED", `cursor transcript is unreadable for ${agentId}`, {
        reason: error instanceof Error ? error.message : String(error)
      });
    }
    return parseCursorTranscript(text2);
  }
  promptLogPath(agentId, cwd) {
    const root = this.options.promptLogRoot;
    return root === void 0 ? void 0 : cursorPromptLogPath({ agentId, workspaceRef: cwd, root });
  }
  // What this host recorded sending each run (`prompt-log.ts`). Unlike the transcript, a log that
  // cannot be read does not block the history: it is a second source for the owner's messages,
  // and the page falls back to the transcript alone, as it read before the log existed.
  async prompts(agentId, cwd) {
    const path = this.promptLogPath(agentId, cwd);
    if (path === void 0) return /* @__PURE__ */ new Map();
    try {
      return await readPromptLog(path);
    } catch (error) {
      this.options.report?.(`prompt log for ${agentId} is unreadable at ${path}: ${error instanceof Error ? error.message : String(error)}`);
      return /* @__PURE__ */ new Map();
    }
  }
  // The account's model catalogue, asked of Cursor rather than assumed. Reporting only the
  // configured model as if it were the whole catalogue is what let an invented id ("composer-1")
  // sit in configuration until a real turn refused it -- and refused it at a layer that reported
  // the failure as something else entirely.
  async models() {
    const items = await this.catalogue();
    return items.map((item) => {
      const parameter = effortParameter(item.parameters);
      return {
        id: item.id,
        ...item.displayName === void 0 ? {} : { displayName: item.displayName },
        // Every canonical level is offered for a model that HAS an effort dial, because every
        // one of them resolves to a real value on that model. Advertising only exact matches
        // would make `medium` unsettable on a model that jumps low -> high, which is the case
        // this mapping exists to handle. A model with no dial advertises none, so the tool layer
        // refuses by name instead of accepting a setting with nowhere to go.
        supportedReasoningEfforts: parameter === void 0 ? [] : CANONICAL_EFFORTS.map((reasoningEffort) => ({ reasoningEffort })),
        ...parameter === void 0 ? {} : { effortParameter: parameter },
        ...contextParameter(item.parameters) === void 0 ? {} : { contextLengths: contextParameter(item.parameters).values },
        ...maxModeContextValues(item.parameters, item.variants).length === 0 ? {} : { maxModeContextLengths: maxModeContextValues(item.parameters, item.variants) },
        ..._LocalCursorHost.defaults(item)
      };
    });
  }
  // The same selection a send would carry, split into the two dials the panel shows. Built from
  // `resolveSelection` on the same catalogue entry the send resolves against, so a report and a
  // send agree for as long as both call it with the same owner settings -- which is why the
  // per-value maps below exist: the panel has no catalogue of its own to resolve against.
  static defaults(item) {
    const effort = effortParameter(item.parameters);
    const context = contextParameter(item.parameters);
    const selection = defaultSelection(item.parameters, item.variants);
    if (selection === void 0) return {};
    const valueOf = (chosen, id) => id === void 0 ? void 0 : chosen?.params.find((param) => param.id === id)?.value;
    const chosenEffort = valueOf(selection, effort?.id);
    const chosenContext = valueOf(selection, context?.id);
    const movedOn = (id) => id === void 0 ? void 0 : selection.downgraded?.find((entry) => entry.id === id)?.from;
    const others = selection.params.filter((param) => param.id !== effort?.id && param.id !== context?.id);
    const pairs = (set, read) => {
      if (set === void 0 || read === void 0) return void 0;
      const map = {};
      for (const value of set.values) {
        const resolved = resolveSelection(item.parameters, item.variants, [{ id: set.id, value }]);
        const paired = valueOf(resolved, read);
        if (paired !== void 0) map[value] = paired;
      }
      return Object.keys(map).length === 0 ? void 0 : map;
    };
    const contextByEffort = pairs(effort, context?.id);
    const effortByContext = pairs(context, effort?.id);
    return {
      ...chosenEffort === void 0 ? {} : { defaultEffort: chosenEffort },
      ...chosenContext === void 0 ? {} : { defaultContextLength: chosenContext },
      ...movedOn(context?.id) === void 0 ? {} : { defaultContextDowngradedFrom: movedOn(context?.id) },
      // The effort moves too when the nearest ordinary variant carries a different one. QiYan
      // choosing the owner's effort level is a real trade -- cost over reasoning -- and the only
      // honest thing to do with it is say so, rather than report the substitute as the default.
      ...movedOn(effort?.id) === void 0 ? {} : { defaultEffortDowngradedFrom: movedOn(effort?.id) },
      ...selection.everyVariantMaxMode === void 0 ? {} : { defaultsAllMaxMode: true },
      ...others.length === 0 ? {} : { defaultOtherParams: others.map((param) => ({ ...param })) },
      ...contextByEffort === void 0 ? {} : { defaultContextByEffort: contextByEffort },
      ...effortByContext === void 0 ? {} : { defaultEffortByContext: effortByContext }
    };
  }
  // The catalogue, fetched once per host. It names which parameter carries effort on each model
  // and what that model's levels are, so a send can resolve the owner's level without a round
  // trip. Cached because it changes when the account's plan does, not during a turn.
  async catalogue() {
    if (this.models_) return this.models_;
    const list = this.sdk.Cursor?.models?.list;
    if (!list) {
      throw new AppError("UNSUPPORTED_CAPABILITY", "this @cursor/sdk exposes no model catalogue");
    }
    const items = await list.call(this.sdk.Cursor.models);
    this.models_ = items.flatMap((item) => typeof item.id === "string" && item.id.length > 0 ? [{
      id: item.id,
      ...typeof item.displayName === "string" ? { displayName: item.displayName } : {},
      parameters: item.parameters,
      ...item.variants === void 0 ? {} : { variants: item.variants }
    }] : []);
    return this.models_;
  }
  // The model this turn runs on, as the SDK wants it: an id plus the parameters that carry the
  // owner's reasoning effort ON THAT MODEL. A plain string is NOT accepted by the SDK -- it
  // reads `.id` off this value and throws `Cannot use this model: undefined` otherwise.
  // Resolve what STORAGE holds against what the model DECLARES.
  //
  // Storage holds one vocabulary -- the provider's own -- because resolution happens at set
  // time. So a declared value passes through untouched, and that is the ordinary path.
  //
  // The ladder fallback is PERMANENT, not transitional. A row written by an earlier binary holds
  // a canonical word (`medium`), and Cursor is `settingsPersistNatively: false`, so
  // `consumeSettingsIfNative` never clears a pending setting: a stale value lives for the life of
  // the SESSION, not of a release. Refusing it here would fail every turn of that session until
  // someone happened to set the effort again. `refreshSessionOptions` rewrites such rows in the
  // background, so this becomes removable on EVIDENCE -- no stale rows left -- rather than on a
  // calendar.
  async selection(model, effort, sessionModel, contextLen) {
    const id = model ?? sessionModel;
    let entry;
    try {
      entry = (await this.catalogue()).find((candidate) => candidate.id === id);
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "UNSUPPORTED_CAPABILITY") throw error;
      if (effort !== void 0 || contextLen !== void 0) throw error;
      return model === void 0 ? void 0 : { id };
    }
    const wanted = [];
    if (effort !== void 0) {
      const parameter = entry === void 0 ? void 0 : effortParameter(entry.parameters);
      if (parameter === void 0) {
        throw new AppError("UNSUPPORTED_CAPABILITY", `${id} has no reasoning effort to set`);
      }
      wanted.push({ id: parameter.id, value: resolveStoredEffort(parameter, effort) });
    }
    if (contextLen !== void 0) {
      const parameter = entry === void 0 ? void 0 : contextParameter(entry.parameters);
      if (parameter === void 0) {
        throw new AppError("UNSUPPORTED_CAPABILITY", `${id} has no context length to set`);
      }
      if (!parameter.values.includes(contextLen)) {
        throw new AppError(
          "UNSUPPORTED_CAPABILITY",
          `unknown context length ${contextLen}; ${id} offers ${parameter.values.join(", ")}`
        );
      }
      wanted.push({ id: parameter.id, value: contextLen });
    }
    const choice = entry === void 0 ? void 0 : resolveSelection(entry.parameters, entry.variants, wanted);
    const params = choice?.params ?? wanted;
    if (model === void 0 && params.length === 0) return void 0;
    return { id, params };
  }
  // The agents the SDK's own local store holds for a workspace. This answers "what Cursor
  // sessions exist here", which is what adoption needs; it does NOT answer "which agent did
  // operation X create", because the SDK records no creation source on an agent. The capability
  // `threadsDiscoverableBySource` stays false for exactly that reason, and recovery still
  // refuses rather than reading this list as proof.
  async listAgents(request) {
    const list = this.sdk.Agent.list;
    if (!list) throw new AppError("UNSUPPORTED_CAPABILITY", "this @cursor/sdk cannot list agents");
    const page = await list.call(this.sdk.Agent, {
      runtime: "local",
      ...request.cwd === void 0 ? {} : { cwd: request.cwd },
      ...request.limit === void 0 ? {} : { limit: request.limit },
      ...request.cursor === void 0 ? {} : { cursor: request.cursor }
    });
    const wantArchived = request.archived === true;
    const items = [];
    for (const raw of page.items ?? []) {
      const agentId = typeof raw.agentId === "string" ? raw.agentId : void 0;
      if (agentId === void 0 || agentId.length === 0) continue;
      if (raw.archived === true !== wantArchived) continue;
      items.push({
        agentId,
        ...typeof raw.cwd === "string" ? { cwd: raw.cwd } : {},
        ...typeof raw.name === "string" ? { name: raw.name } : {},
        ...typeof raw.summary === "string" ? { summary: raw.summary } : {},
        ...typeof raw.lastModified === "number" ? { lastModified: raw.lastModified } : {},
        ...typeof raw.createdAt === "number" ? { createdAt: raw.createdAt } : {},
        ...typeof raw.status === "string" ? { status: raw.status } : {},
        archived: raw.archived === true
      });
    }
    return { items, ...typeof page.nextCursor === "string" ? { nextCursor: page.nextCursor } : {} };
  }
  // Archiving is a store operation on an agent, not on a live session, so it does not require one
  // to be open. A session QiYan still holds open is closed first: leaving it open would let a
  // later send resurrect an agent the owner just archived.
  async setArchived(agentId, archived, cwd) {
    const call = archived ? this.sdk.Agent.archive : this.sdk.Agent.unarchive;
    if (!call) {
      throw new AppError(
        "UNSUPPORTED_CAPABILITY",
        `this @cursor/sdk cannot ${archived ? "archive" : "unarchive"} an agent`
      );
    }
    for (const [sessionId, session] of this.sessions) {
      if (session.agentId === agentId) await this.close(sessionId);
    }
    await call.call(this.sdk.Agent, agentId, ...cwd === void 0 ? [] : [{ cwd }]);
  }
  async send(sessionId, uuid, text2, options) {
    const session = this.require(sessionId);
    const model = this.selection(options?.model, options?.effort, session.model, options?.contextLen);
    model.catch(() => void 0);
    return await session.send(uuid, text2, {
      ...options?.images ? { images: options.images } : {},
      model
    });
  }
  async steer(sessionId, text2) {
    return await this.require(sessionId).steer(text2);
  }
  async interrupt(sessionId) {
    await this.require(sessionId).interrupt();
  }
  async stopBackgroundWork(sessionId) {
    return await this.require(sessionId).stopBackgroundWork();
  }
  async compact(sessionId) {
    await this.require(sessionId).compact();
  }
  async status(sessionId) {
    return this.require(sessionId).status();
  }
  async agentId(sessionId) {
    return this.require(sessionId).agentId;
  }
  subscribe(listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  // The same reading the Claude host gives, in the same shape, so one drain contract serves both
  // providers and neither one's quirks leak into it.
  async quiesce() {
    const sessions = [...this.sessions.values()].map((session) => session.status());
    const working = sessions.find((session) => session.inFlightTurns.length > 0);
    if (working) return { empty: false, sessions, reason: "turn_in_flight" };
    const busy = sessions.find((session) => session.backgroundTasks.length > 0);
    if (busy) return { empty: false, sessions, reason: "background_tasks" };
    return { empty: true, sessions };
  }
  async shutdown() {
    for (const sessionId of [...this.sessions.keys()]) await this.close(sessionId);
  }
  require(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new AppError("UNKNOWN_SESSION", `cursor session is not loaded: ${sessionId}`);
    return session;
  }
};

// src/cursor-host/requirements.ts
import { readFile as readFile3 } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { homedir as homedir3 } from "node:os";
import { join as join4 } from "node:path";

// src/cursor-host/sdk-location.ts
import { basename as basename2, dirname as dirname3, join as join3, resolve } from "node:path";
var WRAPPER_ENTRY = join3("cursor-sdk-subagents", "dist", "index.js");
function cursorRoutesAgentStreams(module) {
  try {
    return module?.agentTransport?.active === true;
  } catch {
    return false;
  }
}

// src/cursor-host/requirements.ts
var CURSOR_SDK_AUTH_PATH = join4(homedir3(), ".cursor", "sdk", "auth.json");
async function loadCursorSdk(importer) {
  let module;
  try {
    module = await importer();
  } catch (error) {
    throw new AppError(
      "UNSUPPORTED_CAPABILITY",
      `@cursor/sdk is not installed on this machine (install cursor-sdk-subagents under ~/.local or set CURSOR_SDK_PATH): ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const sdk = module;
  if (!sdk.Agent || typeof sdk.Agent.create !== "function") {
    throw new AppError("UNSUPPORTED_CAPABILITY", "@cursor/sdk is installed but exposes no Agent.create");
  }
  return sdk;
}
function configureCursorSdkDefaults(sdk) {
  if (typeof sdk.configureCursorSdk !== "function") return false;
  sdk.configureCursorSdk({ local: { diagnosticLogs: true, useHttp1ForAgent: !cursorRoutesAgentStreams(sdk) } });
  return true;
}
async function readCursorApiKey(path = CURSOR_SDK_AUTH_PATH, env = process.env) {
  const fromEnv = env.CURSOR_API_KEY;
  if (fromEnv) return { apiKey: fromEnv };
  let raw;
  try {
    raw = await readFile3(path, "utf8");
  } catch {
    throw new AppError(
      "CONFIGURATION_ERROR",
      `no Cursor API key: run \`qiyan-bot cursor-login\` (the Cursor CLI's own login does not produce one)`
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppError("CONFIGURATION_ERROR", `Cursor API key store at ${path} is not valid JSON`);
  }
  const record = parsed;
  if (typeof record.apiKey !== "string" || record.apiKey.length === 0) {
    throw new AppError("CONFIGURATION_ERROR", `Cursor API key store at ${path} holds no apiKey`);
  }
  return {
    apiKey: record.apiKey,
    ...typeof record.apiKeyExpiresAtMs === "number" ? { apiKeyExpiresAtMs: record.apiKeyExpiresAtMs } : {}
  };
}
function cursorSqliteSpecifier(sdkPath) {
  if (!isModulePath(sdkPath)) return `${sdkPath}/sqlite`;
  return sdkPath.replace(/(^|[\\/])index(\.[^\\/.]+)$/u, "$1sqlite$2");
}
function isModulePath(specifier) {
  return specifier.startsWith(".") || specifier.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(specifier);
}
async function loadCursorLocalStore(importer) {
  let module;
  try {
    module = await importer();
  } catch (error) {
    throw new AppError(
      "UNSUPPORTED_CAPABILITY",
      `@cursor/sdk exposes no local agent store on this machine: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const factory = module.SqliteLocalAgentStore;
  if (!factory || typeof factory.open !== "function") {
    throw new AppError("UNSUPPORTED_CAPABILITY", "@cursor/sdk/sqlite exposes no SqliteLocalAgentStore.open");
  }
  return factory;
}
async function importCursorModule(specifier) {
  return await (isModulePath(specifier) ? import(pathToFileURL(specifier).href) : import(specifier));
}

// src/cursor-host/bin.ts
function parseCursorHostArgs(argv) {
  const value = (name) => {
    const index = argv.indexOf(name);
    const found = index < 0 ? void 0 : argv[index + 1];
    return found === void 0 || found.startsWith("--") ? void 0 : found;
  };
  const sdkPath = value("--sdk");
  if (!sdkPath) throw new AppError("CONFIGURATION_ERROR", "qiyan-cursor-host requires --sdk <path>");
  return {
    sdkPath,
    selfPath: value("--self") ?? process.argv[1] ?? "",
    ...value("--mcp-config") === void 0 ? {} : { mcpConfig: value("--mcp-config") }
  };
}
async function serveCursorHost(options, io) {
  const sdk = await loadCursorSdk(() => importCursorModule(options.sdkPath));
  if (!configureCursorSdkDefaults(sdk)) {
    process.stderr.write("qiyan-cursor-host: this @cursor/sdk has no configureCursorSdk; its diagnostic logs stay off and it stays on HTTP/2\n");
  }
  const sqlitePath = cursorSqliteSpecifier(options.sdkPath);
  const { apiKey } = await readCursorApiKey();
  const host = new LocalCursorHost(sdk, {
    apiKey,
    // The plugin's stderr is read by the parent and surfaced as a `cursor_plugin_stderr`
    // operational event, so this is the one channel the host has for something an operator needs
    // and no caller is waiting on.
    report: (line) => {
      process.stderr.write(`qiyan-cursor-host: ${line}
`);
    },
    // Beside Cursor's own per-project folders, where the SDK keeps each workspace's store.
    promptLogRoot: defaultPromptLogRoot(),
    ...options.mcpConfig ? { mcpServers: JSON.parse(options.mcpConfig) } : {},
    // The SDK's own local store, opened per read, from the `@cursor/sdk/sqlite` subpath it is
    // published on. This is not reaching into private state — the conversation it holds is JSON
    // the host already understands, unlike the protobuf turns `Agent.messages.list()` returns,
    // whose field names the SDK does not publish.
    //
    // Resolved lazily rather than at startup: a machine whose SDK has no store should still run
    // turns, and fail only the history read that actually needs it.
    openStore: async (workspaceRef) => {
      const factory = await loadCursorLocalStore(() => importCursorModule(sqlitePath));
      return await factory.open({ workspaceRef });
    }
  });
  io.write(encodeFrame({
    manifest: {
      id: "cursor",
      protocolVersion: PLUGIN_PROTOCOL_VERSION,
      contentDigest: await digestFile(options.selfPath),
      // Data, not identity: the dispatcher asks these, never `provider === "cursor"`.
      capabilities: { steer: true, cancel: true, resume: true }
    }
  }));
  host.subscribe((event) => {
    io.write(encodeFrame({ event: { ...event } }));
  });
  let buffer = "";
  const lanes = new SessionLanes();
  for await (const chunk of io.input) {
    buffer += chunk;
    const { frames, rest } = decodeFrames(buffer);
    buffer = rest;
    for (const frame of frames) lanes.run(frame, () => dispatch(host, frame, io.write));
  }
}
var ORDERED_PER_SESSION = /* @__PURE__ */ new Set(["open", "close", "send", "compact"]);
var SessionLanes = class {
  tails = /* @__PURE__ */ new Map();
  run(frame, task) {
    const method = frame.request?.method;
    const first = frame.request?.params?.[0];
    const session = method === "open" ? first?.sessionId : first;
    if (method === void 0 || !ORDERED_PER_SESSION.has(method) || typeof session !== "string") {
      void task();
      return;
    }
    const next = (this.tails.get(session) ?? Promise.resolve()).then(task, task);
    const tail = next.catch(() => void 0);
    this.tails.set(session, tail);
    void tail.then(() => {
      if (this.tails.get(session) === tail) this.tails.delete(session);
    });
  }
};
async function dispatch(host, frame, write) {
  const request = frame.request;
  if (!request) return;
  if (request.method === "shutdown") {
    await host.shutdown().catch(() => void 0);
    process.exit(0);
  }
  if (frame.id === void 0) return;
  try {
    write(encodeFrame({ id: frame.id, result: await invoke(host, request.method, request.params ?? []) }));
  } catch (error) {
    const code = error instanceof AppError ? error.code : "ENDPOINT_UNAVAILABLE";
    write(encodeFrame({ id: frame.id, error: { code, message: error instanceof Error ? error.message : String(error) } }));
  }
}
async function invoke(host, method, params) {
  switch (method) {
    case "open":
      return await host.open(params[0]);
    case "close":
      return await host.close(params[0]);
    case "send":
      return await host.send(
        params[0],
        params[1],
        params[2],
        params[3]
      );
    case "history":
      return await host.history(params[0], params[1]);
    case "trace":
      return await host.trace(params[0], params[1], params[2]);
    case "goal":
      return await host.goal(params[0], params[1]);
    case "models":
      return await host.models();
    case "agents":
      return await host.listAgents(params[0]);
    case "setArchived":
      return await host.setArchived(
        params[0],
        params[1],
        params[2]
      );
    case "steer":
      return await host.steer(params[0], params[1]);
    case "interrupt":
      return await host.interrupt(params[0]);
    case "stopBackgroundWork":
      return await host.stopBackgroundWork(params[0]);
    case "compact":
      return await host.compact(params[0]);
    case "status":
      return await host.status(params[0]);
    case "agentId":
      return await host.agentId(params[0]);
    case "quiesce":
      return await host.quiesce();
    default:
      throw new AppError("UNSUPPORTED_CAPABILITY", `cursor host does not implement ${method}`);
  }
}
if (process.argv[1] !== void 0 && import.meta.url === pathToFileURL2(process.argv[1]).href) {
  process.stdin.setEncoding("utf8");
  void serveCursorHost(parseCursorHostArgs(process.argv.slice(2)), {
    write: (line) => {
      process.stdout.write(line);
    },
    input: process.stdin
  }).catch((error) => {
    process.stderr.write(`qiyan-cursor-host: ${error instanceof Error ? error.message : String(error)}
`);
    process.exit(1);
  });
}
export {
  SessionLanes,
  parseCursorHostArgs,
  serveCursorHost
};

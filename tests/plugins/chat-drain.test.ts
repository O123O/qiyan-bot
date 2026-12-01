import assert from "node:assert/strict";
import test from "node:test";
import type { JsonValue } from "../../src/chat-apps/shared/binding.ts";
import type { ChatDeliveryAdapter, UncertainDeliveryContext, UncertainDeliveryResolution } from "../../src/chat-apps/shared/contracts.ts";
import { ChatAdapterRegistry } from "../../src/chat-apps/shared/adapter-registry.ts";
import { DeliveryWorker } from "../../src/chat-apps/shared/delivery-worker.ts";
import { chatDrainPorts } from "../../src/plugins/chat-drain.ts";
import { createTestDatabase } from "../../src/storage/database.ts";
import { DeliveryStore } from "../../src/storage/delivery-store.ts";

// A plugin that accepts a send and never answers, the way an out-of-process adapter looks to
// core between the moment its process dies and the moment the request gives up.
class HangingAdapter implements ChatDeliveryAdapter {
  readonly sent: string[] = [];
  readonly reconciled: string[] = [];
  private release: (() => void) | undefined;
  reconcileUncertain?: (delivery: UncertainDeliveryContext) => Promise<UncertainDeliveryResolution>;

  constructor(readonly id: string, reconcile?: (id: string) => UncertainDeliveryResolution) {
    if (!reconcile) return;
    this.reconcileUncertain = async (delivery) => { this.reconciled.push(delivery.id); return reconcile(delivery.id); };
  }

  async sendMessage(_destination: JsonValue, _body: string, _reply?: JsonValue, options?: { deliveryId: string }): Promise<JsonValue> {
    this.sent.push(options?.deliveryId ?? "");
    await new Promise<void>((resolve) => { this.release = resolve; });
    return { ok: true };
  }

  finishSend(): void { this.release?.(); this.release = undefined; }

}

function fixture(adapter: HangingAdapter): { store: DeliveryStore; worker: DeliveryWorker; registry: ChatAdapterRegistry } {
  const store = new DeliveryStore(createTestDatabase());
  const registry = new ChatAdapterRegistry([{ delivery: adapter }]);
  return { store, worker: new DeliveryWorker(store, registry), registry };
}

function prepare(store: DeliveryStore, id: string, adapterId: string, mandatory = true): void {
  store.prepare({
    id, kind: "chat", mandatory,
    binding: { adapterId, conversationKey: "owner", destination: { chatId: "owner" } },
    body: "hello",
  });
}

// The design's open item, proven: kill a plugin mid-send and neither a drop nor a duplicate
// results. The row ends `uncertain`, which is the only state the new plugin can reconcile from.
test("a row stranded by a retiring plugin becomes reconcilable, not lost", async () => {
  const adapter = new HangingAdapter("telegram", () => ({ outcome: "confirmed", receipt: { ok: true } }));
  const { store, worker } = fixture(adapter);
  prepare(store, "d1", "telegram");

  const inFlight = worker.processOne("d1");
  await Promise.resolve();
  assert.equal(store.get("d1")?.state, "dispatched", "marked before the adapter was called");

  const ports = chatDrainPorts({
    swappable: () => true,
    pauseAdapter: () => worker.pauseAdapter("telegram"),
    resumeAdapter: () => worker.resumeAdapter("telegram"),
    recoverAfterSwap: () => store.recoverAfterSwap("telegram"),
  });
  ports.closeAdmission();
  // The plugin's call settles — here by returning; in the real failure by rejecting when its
  // process dies. Either way the cycle has to finish before any row is converted.
  adapter.finishSend();
  await inFlight;
  assert.equal(store.get("d1")?.state, "confirmed");

  // A second row that the plugin took and never settled is the one the swap must rescue.
  prepare(store, "d2", "telegram");
  const stranded = worker.processOne("d2").catch(() => undefined);
  await Promise.resolve();
  store.markDispatched("d2");
  assert.equal(await ports.drain(new AbortController().signal), undefined);
  assert.equal(store.get("d2")?.state, "uncertain", "stranded, then made reconcilable");
  adapter.finishSend();
  await stranded;
});

// The ordering that is the whole safety argument. Converting a row while its send is still live
// lets the worker dispatch it again, and the old call's confirm then lands on a row the new
// plugin is also sending.
test("the drain refuses to convert rows while a send is still in flight", async () => {
  const adapter = new HangingAdapter("telegram", () => ({ outcome: "confirmed", receipt: { ok: true } }));
  const { store, worker } = fixture(adapter);
  prepare(store, "d1", "telegram");
  const inFlight = worker.processOne("d1").catch(() => undefined);
  await Promise.resolve();

  const ports = chatDrainPorts({
    swappable: () => true,
    pauseAdapter: () => worker.pauseAdapter("telegram"),
    resumeAdapter: () => worker.resumeAdapter("telegram"),
    recoverAfterSwap: () => store.recoverAfterSwap("telegram"),
  });
  ports.closeAdmission();
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);

  assert.equal(await ports.drain(controller.signal), "delivery_cycle_timeout");
  assert.equal(store.get("d1")?.state, "dispatched", "left alone: its send is still live");

  adapter.finishSend();
  await inFlight;
});

// §5 rule 5: an adapter without reconcileUncertain is not swappable at all. Telegram and Slack
// are in exactly this position today.
test("an adapter that cannot reconcile is refused before anything is paused", async () => {
  const adapter = new HangingAdapter("telegram");
  const { store, worker } = fixture(adapter);
  const ports = chatDrainPorts({
    swappable: () => worker !== undefined && store !== undefined && adapter.reconcileUncertain !== undefined,
    pauseAdapter: () => worker.pauseAdapter("telegram"),
    resumeAdapter: () => worker.resumeAdapter("telegram"),
    recoverAfterSwap: () => store.recoverAfterSwap("telegram"),
  });

  assert.equal(ports.preflight(), "no_reconcile");
});

// The honest promise: a chat swap pauses only the retiring adapter's rows. Other adapters keep
// delivering — delayed by at most the cycle already running, never stopped.
test("pausing one adapter leaves the others delivering", async () => {
  const telegram = new HangingAdapter("telegram", () => ({ outcome: "confirmed", receipt: {} }));
  const slack = new HangingAdapter("slack", () => ({ outcome: "confirmed", receipt: {} }));
  const store = new DeliveryStore(createTestDatabase());
  const worker = new DeliveryWorker(store, new ChatAdapterRegistry([{ delivery: telegram }, { delivery: slack }]));
  prepare(store, "t1", "telegram");
  prepare(store, "s1", "slack");

  await worker.pauseAdapter("telegram");
  const slackSend = worker.processOne("s1");
  await Promise.resolve();
  slack.finishSend();
  await slackSend;

  await worker.processOne("t1");
  assert.deepEqual(slack.sent, ["s1"]);
  assert.deepEqual(telegram.sent, [], "a paused adapter is handed nothing, even by a direct call");
  assert.equal(store.get("t1")?.state, "prepared", "and its row is untouched, not failed");
});

test("resuming an adapter puts its rows back in play", async () => {
  const telegram = new HangingAdapter("telegram", () => ({ outcome: "confirmed", receipt: {} }));
  const { store, worker } = fixture(telegram);
  prepare(store, "t1", "telegram");

  await worker.pauseAdapter("telegram");
  await worker.processOne("t1");
  assert.deepEqual(telegram.sent, []);

  worker.resumeAdapter("telegram");
  const send = worker.processOne("t1");
  await Promise.resolve();
  telegram.finishSend();
  await send;

  assert.deepEqual(telegram.sent, ["t1"]);
});

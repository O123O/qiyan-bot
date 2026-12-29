import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { deliverDirectTo } from "../../src/assistant/direct-to.ts";
import { ClientApi } from "../../src/client-api/server.ts";
import { ConversationStore } from "../../src/storage/conversation-store.ts";
import { createTestDatabase } from "../../src/storage/database.ts";
import { DeliveryStore } from "../../src/storage/delivery-store.ts";
import { WEB_BINDING } from "../../src/webui/web-adapter.ts";
import { previousWebInput } from "../../src/webui/index.ts";
import { fixture } from "./fixture-server.ts";

async function setup(t: TestContext, dispatch: () => Promise<void>) {
  const { reads, bus, stop } = await fixture();
  t.after(stop);
  const db = createTestDatabase();
  t.after(() => db.close());
  const store = new ConversationStore(db, new DeliveryStore(db));
  reads.previousWebInput = (...args) => previousWebInput(store, ...args);
  const clientId = randomUUID();
  let submissions = 0;
  const api = new ClientApi({
    reads, bus, host: "127.0.0.1", port: 0, staticDir: "", token: randomUUID(),
    files: { projectDir: () => undefined, fileTarget: () => undefined, maxFileBytes: 1 },
    controlGoal: async () => ({ ok: false }), interruptSession: async () => ({ ok: false }),
    openGoalAdmission() {}, closeGoalAdmission() {}, async waitForGoalControls() {}, report() {},
    submitInput: async (text, target, idFromClient, echo) => {
      submissions++;
      const id = "web:" + idFromClient;
      const source = { id, nativeSourceId: id, binding: WEB_BINDING, rawText: text, attachmentIds: [], receivedAt: Date.now() };
      if (!target) {
        store.acceptChatSource(source);
        return { ok: true };
      }
      const outcome = await deliverDirectTo({
        alreadyDelivered: (sourceId) => store.hasInternalSource("direct_to", sourceId),
        send: dispatch,
        recordAudit: (input, echo) => { store.recordInternalLog(input, echo); },
        report() {}, commitCheckpoint() {},
      }, source, target, text, echo ? `→ @${target}  ${text}` : undefined);
      return { ok: outcome.delivered };
    },
  });
  t.after(() => api.dispose());
  const post = async (text = "go", conversation = "worker:mobile") => {
    const url = new URL(`http://localhost/api/v1/conversations/${conversation}/messages`);
    return (await api.http("POST", url, { clientId, text })).status;
  };
  const acknowledge = () => api.worker("local", "thread", {
    kind: "item-completed", turnId: "t",
    item: { type: "user-message", text: "go", id: "u", clientId: "to:web:" + clientId },
  });
  return { api, post, acknowledge, submissions: () => submissions };
}

test("a retry after worker acknowledgement cannot recreate a pending row", async (t) => {
  const { api, post, acknowledge, submissions } = await setup(t, async () => {});
  assert.equal(await post(), 200);
  acknowledge();
  assert.equal(api.watching, false);
  assert.equal(await post(), 200);
  assert.equal(api.watching, false);
  assert.equal(await post("different"), 400);
  assert.equal(submissions(), 1);
});

test("a durable rejection cannot turn into success on retry", async (t) => {
  const { post, submissions } = await setup(t, async () => { throw new Error("offline"); });
  assert.equal(await post(), 400);
  assert.equal(await post(), 400);
  assert.equal(submissions(), 1);
});

test("simultaneous retries share the first admission result even across an early acknowledgement", async (t) => {
  let reject!: (error: Error) => void;
  const gate = new Promise<void>((_, fail) => { reject = fail; });
  const { post, acknowledge, submissions } = await setup(t, () => gate);
  const first = post();
  const concurrent = post();
  acknowledge();
  const afterAck = post();
  reject(new Error("offline"));
  assert.deepEqual(await Promise.all([first, concurrent, afterAck]), [400, 400, 400]);
  assert.equal(submissions(), 1);
});

test("assistant and redirected retries cannot add a second owner echo or reuse the ID in a worker panel", async (t) => {
  for (const text of ["go", "@mobile go"]) {
    const { post, submissions } = await setup(t, async () => {});
    assert.equal(await post(text, "qiyan"), 200);
    assert.equal(await post(text, "qiyan"), 200);
    assert.equal(await post("go"), 400);
    assert.equal(submissions(), 1);
  }
});

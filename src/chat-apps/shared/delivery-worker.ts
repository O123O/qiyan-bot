import type { AttachmentStore, FileHandleId } from "../../attachments/store.ts";
import { AppError } from "../../core/errors.ts";
import type { DeliveryRecord, DeliveryStore } from "../../storage/delivery-store.ts";
import type { JsonValue } from "./binding.ts";
import type { ChatDeliveryAdapter } from "./contracts.ts";
import type { ChatAdapterRegistry } from "./adapter-registry.ts";

// How long a delivery that failed retryably waits before the next attempt. Armed only while
// the queue actually holds one, so an idle queue runs no timer at all.
const RETRY_INTERVAL_MS = 1_000;

export class DeliveryWorker {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private draining: Promise<void> | undefined;
  private unsubscribe: (() => void) | undefined;
  private again = false;
  private retryIntervalMs = RETRY_INTERVAL_MS;
  // Adapters whose rows the worker must not touch, because their plugin is being retired.
  // Per-adapter rather than global: a chat swap should not stop every other transport.
  private readonly paused = new Set<string>();
  // Sends currently inside an adapter, counted per adapter. `this.draining` cannot answer this:
  // it tracks only cycles started by `wake()`, and `processOne` is also called DIRECTLY — by the
  // web surface and by drain()'s warning follow-up. A pause that awaited the cycle alone would
  // return while one of those was still inside `sendMessage`, which is exactly the live send the
  // swap contract must not convert a row out from under.
  private readonly inFlight = new Map<string, { count: number; waiters: Array<() => void> }>();

  constructor(
    private readonly store: DeliveryStore,
    private readonly adapters: ChatAdapterRegistry,
    private readonly attachments?: AttachmentStore,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    private readonly onStateChange: (delivery: DeliveryRecord, error?: unknown) => Promise<void> | void = () => undefined,
    private readonly onOperationalFailure: (delivery: DeliveryRecord) => Promise<void> | void = () => undefined,
  ) {}

  async processOne(id: string): Promise<void> {
    const delivery = this.store.get(id);
    if (!delivery || (delivery.state !== "prepared" && delivery.state !== "uncertain")) return;
    // Checked here as well as in `ready()`, because this is called directly — by the web surface
    // and by drain()'s warning follow-up — and a row sent to a retiring adapter is the duplicate
    // the swap contract exists to prevent.
    if (this.paused.has(delivery.binding.adapterId)) return;
    const adapterId = delivery.binding.adapterId;
    this.enter(adapterId);
    try {
      await this.deliver(delivery, id);
    } finally {
      this.leave(adapterId);
    }
  }

  private async deliver(delivery: DeliveryRecord, id: string): Promise<void> {
    const adapter = this.adapters.delivery(delivery.binding.adapterId);
    if (delivery.state === "uncertain" && adapter.reconcileUncertain) {
      const resolution = await adapter.reconcileUncertain({
        id: delivery.id,
        binding: delivery.binding,
        mandatory: delivery.mandatory,
        hasAttachment: delivery.attachmentId !== undefined,
      });
      if (resolution.outcome === "confirmed") {
        this.store.confirm(id, resolution.receipt);
        // Terminal, and the path a ledger-backed adapter exists to produce: a row it recorded,
        // read back after an ambiguous failure, resolved. Forgetting it here is what keeps the
        // ledger to live work.
        adapter.forgetDelivery?.(id);
        await this.notify(this.store.get(id)!);
        return;
      }
      if (resolution.outcome === "resume_safe") {
        if (!this.store.resumeUncertain(id)) throw new AppError("DELIVERY_UNCERTAIN", `delivery ${id} reconciliation changed concurrently`);
        await this.notify(this.store.get(id)!);
        return;
      }
      // Deliberately NOT resumeUncertain: leaving the row `uncertain` is what keeps the
      // `[recovery retry]` envelope on it below. An adapter that has given up proving whether
      // its send landed is asking for a possible duplicate to be sent, and the owner is owed
      // the marking that says so.
      if (resolution.outcome !== "resend_unproven") {
        throw new AppError("DELIVERY_UNCERTAIN", `delivery ${id} may already have been sent`);
      }
      // The give-up is justified by "a visible duplicate beats a silent drop", and that trade is
      // only worth making for a message the owner is owed. An OPTIONAL delivery keeps the policy
      // it always had — abandoned with a warning, never automatically retried — because an
      // adapter gaining a reconcile must not quietly change what optional means.
      if (!delivery.mandatory) {
        this.store.abandonUncertain(id);
        this.prepareUncertainWarning(delivery);
        throw new AppError("DELIVERY_UNCERTAIN", `optional delivery ${id} may already have been sent`);
      }
      // A mandatory `resend_unproven` falls through to the send path with the row STILL
      // `uncertain`, which is what puts the recovery envelope on it.
    }
    if (delivery.state === "uncertain" && !delivery.mandatory) {
      this.store.abandonUncertain(id);
      this.prepareUncertainWarning(delivery);
      throw new AppError("DELIVERY_UNCERTAIN", `optional delivery ${id} may already have been sent`);
    }
    const body = delivery.state === "uncertain" ? this.recoveryEnvelope(delivery.body, delivery.id) : delivery.body;
    if (!this.store.markDispatched(id)) return;
    try {
      const receipt = delivery.attachmentId
        ? await this.sendAttachment(adapter, delivery, body)
        : await adapter.sendMessage(delivery.binding.destination, body, delivery.binding.reply, { deliveryId: delivery.id });
      this.store.confirm(id, receipt);
      // Confirmed is terminal, so whatever the adapter was keeping to answer a reconcile with
      // has nothing left to answer.
      adapter.forgetDelivery?.(id);
      await this.notify(this.store.get(id)!);
    } catch (error) {
      const safeToRetry = adapter.isSafeToRetry?.(error) ?? isRateLimitError(error);
      if (safeToRetry) this.store.markPrepared(id);
      else if (isDeterministicDeliveryError(error)) { this.store.fail(id); adapter.forgetDelivery?.(id); }
      else this.store.markUncertain(id);
      if (!delivery.mandatory && !safeToRetry && !adapter.reconcileUncertain) {
        this.store.abandonUncertain(id);
        this.prepareUncertainWarning(delivery);
      }
      await this.notifyOperationalFailure(this.store.get(id)!);
      if (!safeToRetry) await this.notify(this.store.get(id)!, error);
      throw error;
    }
  }

  // Stops handing this adapter new rows, then waits out the cycle already running. The wait is
  // the honest part: `this.draining` is ONE global sequential promise, so pausing one adapter
  // still waits behind whatever another adapter is mid-send on. The promise is therefore "no new
  // row goes to this adapter, and the one in flight has settled" — not "the rest are undisturbed".
  async pauseAdapter(adapterId: string): Promise<void> {
    this.paused.add(adapterId);
    await this.draining;
    await this.settled(adapterId);
  }

  private enter(adapterId: string): void {
    const entry = this.inFlight.get(adapterId) ?? { count: 0, waiters: [] };
    entry.count += 1;
    this.inFlight.set(adapterId, entry);
  }

  private leave(adapterId: string): void {
    const entry = this.inFlight.get(adapterId);
    if (!entry) return;
    entry.count -= 1;
    if (entry.count > 0) return;
    this.inFlight.delete(adapterId);
    for (const waiter of entry.waiters) waiter();
  }

  private async settled(adapterId: string): Promise<void> {
    const entry = this.inFlight.get(adapterId);
    if (!entry || entry.count === 0) return;
    await new Promise<void>((resolve) => { entry.waiters.push(resolve); });
  }

  resumeAdapter(adapterId: string): void {
    if (!this.paused.delete(adapterId)) return;
    // A row that became ready while the adapter was paused was skipped by a drain that has
    // already finished, so nothing is left to announce it.
    this.wake();
  }

  async drain(): Promise<void> {
    for (const delivery of this.ready()) {
      try { await this.processOne(delivery.id); }
      catch (error) {
        if (!(error instanceof AppError && error.code === "DELIVERY_UNCERTAIN")) throw error;
        const warning = this.store.get(`delivery-warning:${delivery.id}`);
        if (warning?.state === "prepared") await this.processOne(warning.id);
      }
    }
  }

  // Woken by the queue, not by a clock: the outbox is empty almost always, so a poll spends
  // every read discovering nothing.
  start(intervalMs = RETRY_INTERVAL_MS): void {
    if (this.unsubscribe) return;
    this.retryIntervalMs = intervalMs;
    this.unsubscribe = this.store.onReady(() => this.wake());
    this.wake();
  }

  private wake(): void {
    if (this.draining) { this.again = true; return; }
    this.draining = this.drain()
      .catch(() => undefined)
      .finally(() => {
        this.draining = undefined;
        if (this.again) { this.again = false; this.wake(); return; }
        this.armRetry();
      });
  }

  // A delivery put back by a rate limit, or left uncertain, becomes ready again with nothing
  // to announce it. One timer while that is true, and none once the queue drains.
  // Paused rows are filtered HERE too, not only in drain(). The timer is armed while any row is
  // ready, so a paused adapter's backlog would otherwise keep it spinning once a second against
  // rows it has already decided not to process, for as long as the swap takes.
  private ready(): DeliveryRecord[] {
    const ready = this.store.listReady();
    return this.paused.size === 0 ? ready : ready.filter((delivery) => !this.paused.has(delivery.binding.adapterId));
  }

  private armRetry(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    if (!this.unsubscribe || this.ready().length === 0) return;
    this.timer = setTimeout(() => { this.timer = undefined; this.wake(); }, this.retryIntervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.draining;
  }

  private recoveryEnvelope(body: string, id: string): string {
    const match = /^\[([^\]]+)\]\s?(.*)$/su.exec(body);
    return match ? `[${match[1]} · recovery retry ${id}] ${match[2]}` : `[recovery retry ${id}] ${body}`;
  }

  private prepareUncertainWarning(delivery: DeliveryRecord): void {
    this.store.prepare({
      id: `delivery-warning:${delivery.id}`,
      kind: "delivery_warning",
      binding: delivery.binding,
      body: `[system] delivery ${delivery.id} could not be confirmed and was not automatically retried`,
      mandatory: true,
    });
  }

  private async notify(delivery: DeliveryRecord, error?: unknown): Promise<void> {
    try { await this.onStateChange(delivery, error); }
    catch { /* delivery state is authoritative */ }
  }

  private async notifyOperationalFailure(delivery: DeliveryRecord): Promise<void> {
    try { await this.onOperationalFailure(delivery); }
    catch { /* delivery state remains authoritative */ }
  }

  private async sendAttachment(adapter: ChatDeliveryAdapter, delivery: DeliveryRecord, body: string): Promise<JsonValue> {
    if (!delivery.attachmentId || !delivery.attachmentScopeId || !this.attachments || !adapter.sendDocument) throw new AppError("ATTACHMENT_INVALID", "attachment delivery is not configured");
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const upload = await this.attachments.openForUpload(delivery.attachmentScopeId, delivery.attachmentId as FileHandleId);
      try {
        return await adapter.sendDocument(delivery.binding.destination, {
          stream: upload.stream,
          size: upload.size,
          displayName: upload.displayName,
          mediaType: upload.mediaType,
          deliveryId: delivery.id,
          ...(body ? { caption: body } : {}),
          ...(delivery.binding.reply === undefined ? {} : { reply: delivery.binding.reply }),
        });
      } catch (error) {
        lastError = error;
        const safeToRetry = adapter.isSafeToRetry?.(error) ?? isRateLimitError(error);
        if (!safeToRetry || attempt === 3) throw error;
        await this.sleep(retryAfterMs(error));
      } finally {
        await upload.close();
      }
    }
    throw lastError;
  }
}

function isDeterministicDeliveryError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "deterministic" in error && (error as { deterministic: unknown }).deterministic === true;
}

function isRateLimitError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "status" in error && (error as { status: unknown }).status === 429;
}

function retryAfterMs(error: unknown): number {
  const direct = (error as { retryAfterMs?: unknown }).retryAfterMs;
  if (typeof direct === "number" && Number.isFinite(direct) && direct >= 0) return Math.max(1, direct);
  const response = (error as { response?: { parameters?: { retry_after?: number } } }).response;
  return Math.max(1, response?.parameters?.retry_after ?? 1) * 1_000;
}

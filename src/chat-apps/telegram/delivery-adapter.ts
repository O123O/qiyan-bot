import type { JsonValue } from "../shared/binding.ts";
import type { ChatDeliveryAdapter, UncertainDeliveryContext, UncertainDeliveryResolution } from "../shared/contracts.ts";
import type { OutboundAttemptStore } from "../../storage/outbound-attempt-store.ts";

interface TelegramDeliveryApi {
  sendMessage(chatId: number | string, text: string, replyTo?: number): Promise<{ message_id: number }>;
  sendDocument(chatId: number | string, file: {
    stream: AsyncIterable<Uint8Array | string>;
    size: number;
    displayName: string;
    mediaType: string;
    caption?: string;
    replyTo?: number;
  }): Promise<{ message_id: number }>;
}

export class TelegramDeliveryAdapter implements ChatDeliveryAdapter {
  readonly id = "telegram";

  // The ledger is optional so a Telegram adapter can still be built without storage — several
  // tests do. Without it the adapter simply has no `reconcileUncertain`, which is exactly what
  // it had before, and the swap machinery refuses to retire it rather than risking a duplicate.
  constructor(private readonly api: TelegramDeliveryApi, private readonly attempts?: OutboundAttemptStore) {
    if (!attempts) return;
    this.reconcileUncertain = async (delivery: UncertainDeliveryContext): Promise<UncertainDeliveryResolution> =>
      attempts.reconcile(this.id, delivery.id);
  }

  forgetDelivery(deliveryId: string): void {
    this.attempts?.forget(this.id, deliveryId);
  }

  // Present only when the adapter was given a ledger to answer from.
  reconcileUncertain?: (delivery: UncertainDeliveryContext) => Promise<UncertainDeliveryResolution>;

  async sendMessage(destination: JsonValue, body: string, reply?: JsonValue, options?: { deliveryId: string }): Promise<JsonValue> {
    return await this.record(options?.deliveryId, async () => {
      const result = await this.api.sendMessage(chatId(destination), body, messageId(reply));
      return { messageId: result.message_id };
    });
  }

  // Recorded around the call, never after it: a record written only on success would make a
  // death between the call and the record indistinguishable from a send that never started.
  private async record(deliveryId: string | undefined, send: () => Promise<JsonValue>): Promise<JsonValue> {
    if (!this.attempts || !deliveryId) return await send();
    this.attempts.begin(this.id, deliveryId);
    const receipt = await send();
    this.attempts.succeed(this.id, deliveryId, receipt);
    return receipt;
  }

  async sendDocument(destination: JsonValue, file: {
    stream: AsyncIterable<Uint8Array | string>;
    size: number;
    displayName: string;
    mediaType: string;
    caption?: string;
    reply?: JsonValue;
    deliveryId?: string;
  }): Promise<JsonValue> {
    return await this.record(file.deliveryId, async () => {
      const result = await this.api.sendDocument(chatId(destination), {
        stream: file.stream,
        size: file.size,
        displayName: file.displayName,
        mediaType: file.mediaType,
        ...(file.caption === undefined ? {} : { caption: file.caption }),
        ...(messageId(file.reply) === undefined ? {} : { replyTo: messageId(file.reply)! }),
      });
      return { messageId: result.message_id };
    });
  }
}

function chatId(value: JsonValue): string | number {
  if (typeof value !== "object" || value === null || Array.isArray(value) || !("chatId" in value)) throw new TypeError("Telegram destination requires chatId");
  const id = value.chatId;
  if (typeof id !== "string" && typeof id !== "number") throw new TypeError("Telegram chatId must be a string or number");
  return id;
}

function messageId(value: JsonValue | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value) || typeof value.messageId !== "number") throw new TypeError("Telegram reply requires messageId");
  return value.messageId;
}

import type { JsonValue } from "./binding.ts";
import type { ConversationBinding } from "./binding.ts";

export interface ChatHistoryRequest {
  scope: "conversation" | "channel";
  count: number;
  before?: string;
}

export interface ChatHistoryProvider {
  getHistory(binding: ConversationBinding, request: ChatHistoryRequest): Promise<JsonValue>;
}

export type UncertainDeliveryResolution =
  | { outcome: "confirmed"; receipt: JsonValue }
  // PROVEN not sent. The row goes back to `prepared` and is sent as itself, with no recovery
  // marking, because there is nothing for the reader to reconcile with.
  | { outcome: "resume_safe" }
  // Not proven either way, and the adapter has given up proving it. The row stays `uncertain`,
  // so the worker's `[recovery retry]` envelope still goes on it: the owner may be about to
  // receive a second copy of something, and an unlabelled duplicate is the one shape that trade
  // cannot be defended in.
  | { outcome: "resend_unproven" }
  | { outcome: "unresolved" };

export interface UncertainDeliveryContext {
  id: string;
  binding: ConversationBinding;
  mandatory: boolean;
  hasAttachment: boolean;
}

export interface ChatDeliveryAdapter {
  readonly id: string;
  // Told that a delivery has reached a terminal state and will never be reconciled again, so an
  // adapter keeping its own record of it can drop that record. Without it, an adapter's ledger
  // grows for the life of the database on the outbound path of every message.
  forgetDelivery?(deliveryId: string): void;
  reconcileUncertain?(delivery: UncertainDeliveryContext): Promise<UncertainDeliveryResolution>;
  sendMessage(destination: JsonValue, body: string, reply?: JsonValue, options?: { deliveryId: string }): Promise<JsonValue>;
  sendDocument?(destination: JsonValue, file: {
    stream: AsyncIterable<Uint8Array | string>;
    size: number;
    displayName: string;
    mediaType: string;
    deliveryId: string;
    caption?: string;
    reply?: JsonValue;
  }): Promise<JsonValue>;
  isSafeToRetry?(error: unknown): boolean;
}

export interface ChatAdapterCapabilities {
  readonly delivery: ChatDeliveryAdapter;
  readonly history?: ChatHistoryProvider;
}

export interface ChatAdapter extends ChatAdapterCapabilities {
  /** The owner/administrative binding for this adapter, once known (e.g. after `initialize`). */
  readonly primaryBinding?: ConversationBinding | undefined;
  initialize(): Promise<void>;
  start(): void | Promise<void>;
  stop(): Promise<void>;
  close(): Promise<void>;
}

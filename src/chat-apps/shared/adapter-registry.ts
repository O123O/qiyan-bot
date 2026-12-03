import { AppError } from "../../core/errors.ts";
import type { ConversationBinding, JsonValue } from "./binding.ts";
import type { ChatAdapterCapabilities, ChatDeliveryAdapter, ChatHistoryRequest } from "./contracts.ts";

export class ChatAdapterRegistry {
  private readonly adapters = new Map<string, ChatAdapterCapabilities>();

  constructor(adapters: readonly ChatAdapterCapabilities[]) {
    for (const adapter of adapters) {
      if (this.adapters.has(adapter.delivery.id)) throw new AppError("CONFIGURATION_ERROR", `duplicate chat adapter: ${adapter.delivery.id}`);
      this.adapters.set(adapter.delivery.id, adapter);
    }
  }

  // Swapping a chat plugin replaces its adapter in place (design §5 rule 10). The constructor's
  // duplicate guard exists to catch a misconfiguration at startup; a swap is the one case where
  // replacing an id is the whole point, so it is a separate method rather than a loosened guard.
  //
  // This does NOT re-route a send already in flight: `processOne` captured the old adapter when
  // it started, and the `confirm` that follows belongs to that adapter's receipt. Repointing it
  // mid-send would attribute one plugin's receipt to another.
  replace(id: string, adapter: ChatAdapterCapabilities): void {
    if (!this.adapters.has(id)) throw new AppError("CONFIGURATION_ERROR", `unknown chat adapter: ${id}`);
    if (adapter.delivery.id !== id) {
      throw new AppError("CONFIGURATION_ERROR", `chat adapter ${adapter.delivery.id} cannot take the place of ${id}`);
    }
    this.adapters.set(id, adapter);
  }

  // Whether this adapter can be retired at all. Without `reconcileUncertain` a `dispatched` row
  // converted to `uncertain` becomes a guaranteed duplicate for a mandatory delivery or a
  // guaranteed drop for an optional one, so the swap is refused instead (§5 rule 5).
  swappable(id: string): boolean {
    return this.adapters.get(id)?.delivery.reconcileUncertain !== undefined;
  }

  delivery(id: string): ChatDeliveryAdapter {
    const adapter = this.adapters.get(id);
    if (!adapter) throw new AppError("CONFIGURATION_ERROR", `unknown chat adapter: ${id}`);
    return adapter.delivery;
  }

  async getHistory(binding: ConversationBinding, request: ChatHistoryRequest): Promise<JsonValue> {
    const adapter = this.adapters.get(binding.adapterId);
    if (!adapter) throw new AppError("CONFIGURATION_ERROR", `unknown chat adapter: ${binding.adapterId}`);
    if (!adapter.history) throw new AppError("UNSUPPORTED_CAPABILITY", `${binding.adapterId} does not support chat history retrieval`);
    return adapter.history.getHistory(binding, request);
  }
}

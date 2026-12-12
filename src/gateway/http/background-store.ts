import type { ObjectContext } from "../../platform/object-context.ts";
import type { Bindings } from "../../platform/bindings.ts";
import { durableUsageSink } from "../../telemetry/delivery.ts";
import type { BackgroundUsageCheckpoint } from "../../telemetry/meter.ts";
import type { UsageEvent } from "../../telemetry/types.ts";

export const BACKGROUND_PENDING_MS = 48 * 60 * 60_000;
export const BACKGROUND_BINDING_MS = 30 * 24 * 60 * 60_000;
const RETRY_MS = 10_000;
const BINDING = "binding";

export interface BackgroundBinding {
  clientId: string;
  providerId: string;
  credentialId: string;
  credentialFingerprint: string;
  baseUrl: string;
  model: string;
  requestId: string;
  expiresAt: number;
  usage?: BackgroundUsageCheckpoint | undefined;
}

interface BackgroundState {
  binding: BackgroundBinding;
  terminal?: UsageEvent;
  delivered?: true;
}

export interface BackgroundResponseObject {
  register(binding: BackgroundBinding): Promise<boolean>;
  read(): Promise<BackgroundBinding | undefined>;
  finish(event: UsageEvent): Promise<void>;
}

export class BackgroundResponseCore implements BackgroundResponseObject {
  private delivery: Promise<void> | undefined;

  constructor(
    private readonly ctx: ObjectContext,
    private readonly env: Pick<Bindings, "USAGE_OUTBOX">,
  ) {}

  register(binding: BackgroundBinding): Promise<boolean> {
    return this.ctx.storage.transaction(async (storage) => {
      const state = await storage.get<BackgroundState>(BINDING);
      if (state && state.binding.expiresAt > Date.now())
        return (
          state.binding.requestId === binding.requestId &&
          state.binding.clientId === binding.clientId
        );
      await storage.put<BackgroundState>(BINDING, { binding });
      await storage.setAlarm(binding.expiresAt);
      return true;
    });
  }

  async read(): Promise<BackgroundBinding | undefined> {
    const state = await this.ctx.storage.get<BackgroundState>(BINDING);
    if (!state || state.binding.expiresAt <= Date.now()) return undefined;
    if (state.terminal || state.delivered)
      return { ...state.binding, usage: undefined };
    return state.binding;
  }

  async finish(event: UsageEvent): Promise<void> {
    const saved = await this.ctx.storage.transaction(async (storage) => {
      const state = await storage.get<BackgroundState>(BINDING);
      if (
        !state ||
        state.binding.expiresAt <= Date.now() ||
        state.terminal ||
        state.delivered ||
        state.binding.requestId !== event.request_id ||
        state.binding.clientId !== event.client_id
      )
        return false;
      await storage.put<BackgroundState>(BINDING, {
        binding: { ...state.binding, usage: undefined },
        terminal: event,
      });
      await storage.setAlarm(Date.now() + RETRY_MS);
      return true;
    });
    if (saved) this.ctx.waitUntil(this.alarm());
  }

  alarm(): Promise<void> {
    this.delivery ??= this.deliver().finally(() => {
      this.delivery = undefined;
    });
    return this.delivery;
  }

  private async deliver(): Promise<void> {
    const state = await this.ctx.storage.get<BackgroundState>(BINDING);
    if (!state) return;
    const terminal = state.terminal;
    if (terminal) {
      try {
        const outbox = this.env.USAGE_OUTBOX;
        if (!outbox) throw new Error("Usage outbox is unavailable");
        const sink = durableUsageSink(
          { USAGE_OUTBOX: outbox },
          terminal.request_id,
        );
        await sink.send(terminal);
      } catch {
        await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
        return;
      }
      await this.ctx.storage.transaction(async (storage) => {
        const current = await storage.get<BackgroundState>(BINDING);
        if (current?.binding.requestId !== terminal.request_id) return;
        await storage.put<BackgroundState>(BINDING, {
          binding: state.binding,
          delivered: true,
        });
        await storage.setAlarm(Math.max(Date.now(), state.binding.expiresAt));
      });
    } else if (state.binding.expiresAt <= Date.now()) {
      await this.ctx.storage.transaction(async (storage) => {
        const current = await storage.get<BackgroundState>(BINDING);
        if (
          current?.binding.requestId === state.binding.requestId &&
          !current.terminal
        )
          await storage.delete(BINDING);
      });
    } else await this.ctx.storage.setAlarm(state.binding.expiresAt);
  }
}

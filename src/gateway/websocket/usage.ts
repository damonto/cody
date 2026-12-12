import {
  RequestOutcome,
  UsagePhase,
  type TerminalRequestOutcome,
} from "../../telemetry/values.ts";
import {
  inferenceMetadata,
  isResponseStreamEnd,
  metadataString,
  responsesEffortUpdate,
} from "../../telemetry/inference-metadata.ts";
import type { InferenceMetadata } from "../../shared/upstream-observation.ts";
import { upstreamEventType } from "../../shared/upstream-error.ts";
import type { ResponseCreateFrame } from "./websocket-protocol.ts";
import { ApiProtocol } from "../protocol-values.ts";

import { logWarn } from "../../shared/log.ts";
import {
  RequestMeter,
  type MeterSelection,
  type UsageSink,
} from "../../telemetry/meter.ts";
import type { UsageEvent } from "../../telemetry/types.ts";
import { record } from "../../telemetry/usage.ts";
import type { ModelProviderTarget } from "../routing/routing.ts";
import type { CurrentRoutingContext } from "./routing.ts";
import type { WebSocketStorage } from "./storage.ts";

const MAX_RESPONSE_HISTORY = 256;

interface RequestMetadata {
  model: string;
  metadata: InferenceMetadata;
  parent?: string | undefined;
  update?: string | undefined;
  upstreamModel?: string;
  selection?: MeterSelection;
}

interface SentCreate {
  request: RequestMetadata;
  meter: RequestMeter | undefined;
}

interface Steer {
  parent: string;
  eventId: string | undefined;
  acceptedId?: string;
  waitingForInput?: boolean;
  update: string | undefined;
  at: number;
}

/** Owns per-generation metering and delivery; it never operates on sockets. */
export class WebSocketUsage {
  private readonly meters = new Set<RequestMeter>();
  private readonly requests = new WeakMap<RequestMeter, RequestMetadata>();
  private readonly pending: SentCreate[] = [];
  private readonly responses = new Map<string, SentCreate>();
  private readonly history = new Map<string, RequestMetadata>();
  private readonly completed = new Set<string>();
  private steers: Steer[] = [];
  private flushing: Promise<void> | undefined;

  constructor(
    private readonly storage: WebSocketStorage,
    private readonly sink: UsageSink | undefined,
    private readonly context: Pick<DurableObjectState, "waitUntil">,
  ) {}

  async start(
    connectionId: string,
    frame: Pick<ResponseCreateFrame, "model" | "payload">,
    startedAt: number,
  ): Promise<RequestMeter | undefined> {
    if (frame.payload.generate === false) return undefined;
    return this.startMeter(
      connectionId,
      startedAt,
      this.requestMetadata(frame),
    );
  }

  private requestMetadata(
    frame: Pick<ResponseCreateFrame, "model" | "payload">,
  ): RequestMetadata {
    return {
      model: frame.model,
      metadata: inferenceMetadata(frame.payload, ApiProtocol.Openai),
      parent: metadataString(frame.payload.previous_response_id),
      update: responsesEffortUpdate(frame.payload.input),
    };
  }

  private async startMeter(
    connectionId: string,
    startedAt: number,
    request: RequestMetadata,
  ): Promise<RequestMeter | undefined> {
    const sink = this.sink;
    if (!sink) return undefined;
    const meter = new RequestMeter({
      requestId: crypto.randomUUID(),
      connectionId,
      endpoint: "responses",
      method: "WS",
      protocol: ApiProtocol.Openai,
      websocket: true,
      startedAt,
      sink: {
        send: async (event) => {
          if (event.phase === UsagePhase.Finished)
            await this.storage.finish(event);
          return sink.send(event);
        },
      },
      executionContext: this.context,
    });
    meter.requestedModel(request.model);
    this.requests.set(meter, request);
    this.meters.add(meter);
    if (request.selection) {
      this.selectMetadata(meter, request, request.selection.target.model);
      meter.select(request.selection.target, request.selection);
    }
    await this.storage.checkpoint(meter.checkpoint());
    return meter;
  }

  async select(
    meter: RequestMeter | undefined,
    context: CurrentRoutingContext,
    target?: ModelProviderTarget,
    codexAuthMode?: "native" | "siwc",
  ): Promise<void> {
    if (!meter || !this.meters.has(meter)) return;
    meter.configure(context.config);
    meter.authenticate(context.client.id);
    if (target) {
      const request = this.requests.get(meter);
      if (request) this.selectMetadata(meter, request, target.upstreamModel);
      meter.select({
        providerId: target.provider.id,
        credentialId: target.credential.id,
        model: target.upstreamModel,
        codexAuthMode,
      });
      if (request) request.selection = meter.selection();
    }
    await this.storage.checkpoint(meter.checkpoint());
  }

  private parentOf(id: string): RequestMetadata | undefined {
    return this.responses.get(id)?.request ?? this.history.get(id);
  }

  knowsResponse(id: string): boolean {
    return this.responses.has(id) || this.completed.has(id);
  }

  private applyUpstreamModel(request: RequestMetadata, model: string): void {
    request.upstreamModel = model;
    const parent = request.parent ? this.parentOf(request.parent) : undefined;
    if (parent?.upstreamModel === model) request.update ??= parent.update;
  }

  private selectMetadata(
    meter: RequestMeter,
    request: RequestMetadata,
    model: string,
  ): void {
    this.applyUpstreamModel(request, model);
    meter.upstreamRequest({
      ...request.metadata,
      ...(request.update === undefined
        ? {}
        : { effective_reasoning_effort: request.update }),
      ...(request.model === model ? {} : { model }),
    });
  }

  sentCreate(
    frame: ResponseCreateFrame,
    model: string,
    meter: RequestMeter | undefined,
  ): void {
    if (!this.sink) return;
    const request = meter
      ? this.requests.get(meter)
      : this.requestMetadata(frame);
    if (!request) return;
    this.applyUpstreamModel(request, model);
    this.pending.push({ request, meter });
  }

  sentSteer(payload: Record<string, unknown>, at: number): void {
    const parent = metadataString(payload.previous_response_id);
    if (!parent || !this.parentOf(parent)) return;
    if (this.steers.length >= MAX_RESPONSE_HISTORY) this.steers.shift();
    this.steers.push({
      parent,
      eventId: metadataString(payload.event_id),
      update: responsesEffortUpdate(payload.input),
      at,
    });
  }

  resetLineage(): void {
    this.pending.length = 0;
    this.responses.clear();
    this.history.clear();
    this.completed.clear();
    this.steers.length = 0;
  }

  private observeSteer(payload: Record<string, unknown>): void {
    const steer = record(payload.steer);
    const id = metadataString(steer?.id);
    const parent = metadataString(steer?.previous_response_id);
    const eventId = metadataString(payload.event_id);
    if (
      !id ||
      (payload.type !== "response.steer.accepted" &&
        payload.type !== "response.steer.pending" &&
        payload.type !== "response.steer.failed")
    )
      return;
    const accepted = this.steers.findIndex((entry) => entry.acceptedId === id);
    if (accepted >= 0) {
      if (payload.type === "response.steer.failed")
        this.steers.splice(accepted, 1);
      else if (payload.type === "response.steer.pending")
        this.steers[accepted].waitingForInput = true;
      return;
    }
    const outstanding = this.steers.filter(
      (candidate) => !candidate.acceptedId,
    );
    const entry =
      (eventId
        ? outstanding.find((candidate) => candidate.eventId === eventId)
        : undefined) ??
      outstanding.find((candidate) => candidate.parent === parent);
    if (!entry) return;
    if (payload.type === "response.steer.failed")
      this.steers.splice(this.steers.indexOf(entry), 1);
    else {
      entry.acceptedId = id;
      entry.waitingForInput = payload.type === "response.steer.pending";
    }
  }

  private automaticSteers(parentId: string | undefined): Steer[] {
    const waiting = new Set(
      this.steers
        .filter((steer) => steer.waitingForInput)
        .map((steer) => steer.parent),
    );
    return this.steers.filter(
      (steer) =>
        steer.acceptedId &&
        !waiting.has(steer.parent) &&
        (!parentId || steer.parent === parentId),
    );
  }

  private async startSuccessor(
    parent: RequestMetadata,
    steer: Steer,
    connectionId: string,
  ): Promise<SentCreate | undefined> {
    const selection = parent.selection;
    if (!selection) return undefined;
    const request: RequestMetadata = {
      model: parent.model,
      metadata: parent.metadata,
      parent: steer.parent,
      update: steer.update ?? parent.update,
      selection,
    };
    const meter = await this.startMeter(connectionId, steer.at, request);
    return meter && { request, meter };
  }

  async observe(
    payload: Record<string, unknown>,
    receivedAt: number,
    connectionId: string,
  ): Promise<RequestMeter | undefined> {
    const type = upstreamEventType(payload);
    if (type.startsWith("response.steer.")) {
      this.observeSteer(payload);
      return undefined;
    }
    if (!type.startsWith("response.") && type !== "error") return undefined;
    const response = record(payload.response);
    const id = metadataString(payload.response_id ?? response?.id);
    let entry = id ? this.responses.get(id) : undefined;
    if (id && this.completed.has(id)) return undefined;
    if (!entry && id) {
      const parentId = metadataString(response?.previous_response_id);
      const pending = this.pending.filter(
        (candidate) => !parentId || candidate.request.parent === parentId,
      );
      const steering =
        type === "response.created" ? this.automaticSteers(parentId) : [];
      if (steering.length) {
        const steer = steering[0];
        const parent = this.parentOf(steer.parent);
        if (
          parent &&
          !pending.length &&
          steering.every(
            (entry) =>
              entry.parent === steer.parent && entry.update === steer.update,
          )
        ) {
          entry = await this.startSuccessor(parent, steer, connectionId);
          this.steers.splice(this.steers.indexOf(steer), 1);
        } else {
          logWarn("websocket.usage.ambiguous_successor", {
            request_id: connectionId,
          });
          this.rememberCompleted(id);
          // Retire the ambiguous candidates before a later unrelated generation arrives.
          for (const steer of steering)
            this.steers.splice(this.steers.indexOf(steer), 1);
          for (const candidate of pending) {
            if (candidate.meter) {
              candidate.meter.issue("ambiguous_response_id");
              this.finish(candidate.meter, RequestOutcome.Incomplete);
            } else this.pending.splice(this.pending.indexOf(candidate), 1);
          }
        }
      } else if (pending.length) {
        entry = pending[0];
        this.pending.splice(this.pending.indexOf(entry), 1);
        const parent = entry.request.parent;
        if (
          type === "response.created" &&
          this.steers.some(
            (steer) => steer.parent === parent && steer.waitingForInput,
          )
        )
          this.steers = this.steers.filter(
            (steer) => steer.parent !== parent || !steer.acceptedId,
          );
      }
      if (entry) this.responses.set(id, entry);
    } else if (!id && this.pending.length + this.responses.size === 1) {
      entry = this.pending[0] ?? this.responses.values().next().value;
    }
    if (
      entry &&
      !entry.meter &&
      (isResponseStreamEnd(payload) || type === "error")
    ) {
      if (id)
        this.retireResponse(
          id,
          type === "response.completed" ? entry.request : undefined,
        );
      else {
        const pending = this.pending.indexOf(entry);
        if (pending >= 0) this.pending.splice(pending, 1);
        else
          for (const [responseId, candidate] of this.responses)
            if (candidate === entry)
              this.retireResponse(
                responseId,
                type === "response.completed" ? entry.request : undefined,
              );
      }
    }
    entry?.meter?.observe(payload, type, receivedAt, "upstream");
    return entry?.meter;
  }

  private retireResponse(id: string, request?: RequestMetadata): void {
    this.responses.delete(id);
    if (request) this.history.set(id, request);
    this.rememberCompleted(id);
  }

  private rememberCompleted(id: string): void {
    this.completed.add(id);
    for (const oldest of this.completed) {
      if (this.completed.size <= MAX_RESPONSE_HISTORY) break;
      this.completed.delete(oldest);
      this.history.delete(oldest);
    }
  }

  finish(
    meter: RequestMeter,
    outcome: TerminalRequestOutcome,
    status: number | null = null,
  ): void {
    const event = meter.finish(outcome, status);
    this.meters.delete(meter);
    const pending = this.pending.findIndex((entry) => entry.meter === meter);
    if (pending >= 0) this.pending.splice(pending, 1);
    for (const [id, value] of this.responses) {
      if (value.meter !== meter) continue;
      this.retireResponse(
        id,
        event.outcome === RequestOutcome.Success ||
          event.outcome === RequestOutcome.Incomplete
          ? value.request
          : undefined,
      );
    }
    this.context.waitUntil(this.settle(meter, event));
  }

  finishAll(outcome: TerminalRequestOutcome, diagnostic: string): void {
    for (const meter of this.meters) {
      meter.diagnostic(diagnostic);
      this.finish(meter, outcome);
    }
  }

  private async settle(meter: RequestMeter, event: UsageEvent): Promise<void> {
    if (await meter.drain())
      await this.storage.acknowledgeUsage(event.request_id);
    else await this.storage.scheduleAlarm();
  }

  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.deliver().finally(() => {
      this.flushing = undefined;
    });
    return this.flushing;
  }

  private async deliver(): Promise<void> {
    if (!this.sink) return;
    try {
      const pending = await this.storage.pendingUsage();
      for (const event of pending.values()) {
        try {
          if (event.kind === "inference") await this.sink.send(event);
          await this.storage.acknowledgeUsage(event.request_id);
        } catch {
          logWarn("usage.recovery.failed", { request_id: event.request_id });
        }
      }
    } finally {
      await this.storage.scheduleAlarm();
    }
  }
}

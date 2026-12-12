import { upstreamErrorCode } from "../shared/upstream-error.ts";
import {
  isMeteredInferencePath,
  type MeteredInferencePath,
} from "../gateway/protocol.ts";
import {
  RequestOutcome,
  UsagePhase,
  UsageTransport,
  ContextSource,
} from "./values.ts";
import { UsageStatus, BillingStatus } from "../billing/values.ts";
import { ApiProtocol } from "../gateway/protocol-values.ts";
import type { TerminalRequestOutcome } from "./values.ts";

import {
  calculateCost,
  emptyCost,
  servicePricing,
} from "../billing/calculate.ts";
import {
  USAGE_FIELDS,
  IMAGE_USAGE_FIELDS,
  IMAGE_COST_FIELDS,
  type ModelPrice,
  type NormalizedUsage,
} from "../billing/types.ts";
import type { GatewayConfig } from "../config/types.ts";

import { logWarn, type LogExecutionContext } from "../shared/log.ts";
import { deltaSignal, generationSignal } from "./generation.ts";
import { ResponseObserver } from "./response-observer.ts";
import { responseFormat } from "../gateway/http/response-format.ts";
import type { AttemptRecord, UsageEvent } from "./types.ts";
import { record, UsageAccumulator } from "./usage.ts";
import { CACHE_WRITE_DURATION_FIELDS } from "../shared/cache-durations.ts";
import {
  REASONING_METADATA_FIELDS,
  type InferenceMetadata,
  type ReasoningMetadata,
} from "../shared/upstream-observation.ts";
import {
  responseMetadata,
  isTerminalResponse,
  isResponseStreamEnd,
} from "./inference-metadata.ts";

export interface UsageSink {
  send(event: UsageEvent): Promise<unknown>;
}

export interface MeterTarget {
  codexAuthMode?: "native" | "siwc" | undefined;
  providerId: string;
  credentialId: string;
  model: string;
}

/** The selected identities and rates needed by a WebSocket successor. */
export interface MeterSelection {
  clientId: string;
  target: MeterTarget;
  configRevision: number | null;
  contextWindow: number | null;
  price: ModelPrice | undefined;
}

export interface MeterAttempt {
  codex_auth_mode?: "native" | "siwc" | undefined;
  attempt: number;
  status?: number;
  duration_ms: number;
  retry_delay_ms?: number;
  retry_diagnostic?: AttemptRecord["retry_diagnostic"];
  usage?: NormalizedUsage | null;
  requested_service_tier?: string | undefined;
  service_tier?: string | undefined;
}

interface MeterOptionsBase {
  requestId: string;
  protocol: ApiProtocol;
  sink: UsageSink;
  executionContext?: LogExecutionContext;
  connectionId?: string;
  startedAt?: number;
  now?: () => number;
}

interface HttpMeterOptions extends MeterOptionsBase {
  endpoint: MeteredInferencePath;
  method: "POST";
  websocket?: false;
  resumeBackground?: BackgroundUsageCheckpoint;
}

export interface BackgroundUsageCheckpoint {
  event: UsageEvent;
  price: ModelPrice | undefined;
}

interface WebSocketMeterOptions extends MeterOptionsBase {
  endpoint: "responses";
  method: "WS";
  websocket: true;
}

export type MeterOptions = HttpMeterOptions | WebSocketMeterOptions;
type ObservationSource = "upstream" | "downstream";

const detailUsageFields: ReadonlySet<(typeof USAGE_FIELDS)[number]> = new Set([
  ...IMAGE_USAGE_FIELDS,
  ...CACHE_WRITE_DURATION_FIELDS,
]);
const imageCostFields: ReadonlySet<string> = new Set(IMAGE_COST_FIELDS);

const TYPE_PREFIX = /^\{\s*"type"\s*:\s*"([^"\\]{0,160})"/;

/** Reads the event type from the head of an SSE data payload without parsing it. */
function peekType(data: string, event: string): string {
  return TYPE_PREFIX.exec(data.slice(0, 200))?.[1] ?? event;
}

function name(value: unknown): string {
  return typeof value === "string" ? value.slice(0, 256) : "";
}

export class RequestMeter {
  private readonly now: () => number;
  private readonly accumulator: UsageAccumulator;
  private readonly work: Promise<boolean>[] = [];
  private terminalDelivery: Promise<boolean> | undefined;
  private readonly data: UsageEvent & { upstream_model: string };
  private price: ModelPrice | undefined;
  private config: GatewayConfig | undefined;
  private finished = false;
  private wrapped = false;
  private upstreamResponse:
    { response: Response; detectFormat: boolean } | undefined;
  private readonly terminalMetadataFields = new Set<
    "model" | "service_tier" | keyof ReasoningMetadata
  >();

  constructor(private readonly options: MeterOptions) {
    const endpointAllowed = options.websocket
      ? options.endpoint === "responses"
      : isMeteredInferencePath(options.endpoint);
    const methodAllowed =
      options.method === (options.websocket ? "WS" : "POST");
    if (!endpointAllowed || !methodAllowed) {
      throw new Error("Only inference requests can be metered");
    }
    this.now = options.now ?? Date.now;
    this.accumulator = new UsageAccumulator(options.protocol, options.endpoint);
    if (!options.websocket && options.resumeBackground) {
      const { event, price } = options.resumeBackground;
      this.data = {
        ...structuredClone(event),
        upstream_model: event.upstream_model ?? event.model,
      };
      this.price = price;
      this.accumulator.add(event.usage.raw);
      return;
    }
    this.data = {
      schema_version: 2,
      sequence: 0,
      phase: UsagePhase.Started,
      request_id: options.requestId,
      connection_id: options.connectionId ?? null,
      response_id: null,
      started_at: options.startedAt ?? this.now(),
      finished_at: null,
      client_id: "",
      provider_id: "",
      credential_id: "",
      model: "",
      upstream_model: "",
      requested_model: "",
      reported_model: "",
      endpoint: options.endpoint,
      method: options.method,
      protocol: options.protocol,
      transport: options.websocket
        ? UsageTransport.Websocket
        : UsageTransport.Http,
      kind: "inference",
      outcome: RequestOutcome.Pending,
      http_status: null,
      diagnostic_code: null,
      duration_ms: null,
      first_response_ms: null,
      ttft_ms: null,
      first_text_ms: null,
      context_tokens: null,
      context_window: null,
      context_source: ContextSource.Unavailable,
      config_revision: null,
      observation_issue: null,
      usage: this.accumulator.snapshot(),
      billing: emptyCost(),
      attempts: [],
    };
    this.send(this.data);
  }

  private send(event: UsageEvent): UsageEvent {
    // The sink owns its copy; this.data remains mutable for later phases.
    const snapshot = structuredClone(event);
    const task = Promise.resolve()
      .then(() => this.options.sink.send(snapshot))
      .then(() => true)
      .catch(() => {
        logWarn("usage.delivery.failed", {
          request_id: snapshot.request_id,
          phase: snapshot.phase,
        });
        return false;
      });
    if (snapshot.phase === UsagePhase.Finished) this.terminalDelivery = task;
    this.work.push(task);
    this.options.executionContext?.waitUntil?.(task);
    return snapshot;
  }

  async drain(): Promise<boolean> {
    const results = await Promise.all(this.work);
    return this.terminalDelivery
      ? this.terminalDelivery
      : results.every(Boolean);
  }

  private announceSelection(): void {
    if (this.finished || this.data.sequence !== 0) return;
    this.data.sequence = 1;
    this.data.billing.currency = this.price?.pricing?.currency ?? "";
    this.send(this.data);
  }

  checkpoint(): UsageEvent {
    return structuredClone({
      ...this.data,
      usage: this.accumulator.snapshot(this.price, this.pricingMode()),
    });
  }

  markBackground(deadline: number): void {
    this.data.background_deadline_at = deadline;
  }

  backgroundCheckpoint(
    responseId: string,
    stream: boolean,
  ): BackgroundUsageCheckpoint {
    this.data.response_id = responseId;
    if (stream) this.data.transport = UsageTransport.Sse;
    return { event: this.checkpoint(), price: this.price };
  }

  handoffBackground(): void {
    this.wrapped = true;
  }

  private pricingMode(
    requested = this.data.upstream_observation?.request.service_tier,
    observed = this.data.upstream_observation?.response.service_tier,
  ) {
    if (this.options.protocol !== ApiProtocol.Openai) return "standard";
    return servicePricing(this.price, requested, observed);
  }

  configure(config: GatewayConfig): void {
    if (this.finished || this.data.sequence !== 0) return;
    this.config = config;
    this.data.config_revision = config.revision ?? null;
    this.selectPrice();
  }

  private selectPrice(): void {
    if (this.data.sequence !== 0) return;
    const price = this.config?.model_prices?.find(
      (price) =>
        price.provider_id === this.data.provider_id &&
        price.model === this.data.upstream_model,
    );
    this.price = price ? structuredClone(price) : undefined;
    this.data.context_window =
      this.config?.providers.find(
        (provider) => provider.id === this.data.provider_id,
      )?.model_settings?.[this.data.upstream_model]?.context_window ?? null;
  }

  authenticate(clientId: string): void {
    if (!this.finished && this.data.sequence === 0)
      this.data.client_id = clientId;
  }

  requestedModel(model: string): void {
    if (!this.finished && this.data.sequence === 0)
      this.data.requested_model = name(model);
  }

  upstreamRequest(metadata: InferenceMetadata): void {
    if (this.finished || this.data.sequence !== 0) return;
    this.data.upstream_observation = {
      request: structuredClone(metadata),
      response: {},
    };
    this.terminalMetadataFields.clear();
  }

  /** Only this exact response may use downstream bytes as upstream evidence. */
  passthroughResponse(response: Response, detectFormat = false): Response {
    this.upstreamResponse = { response, detectFormat };
    return response;
  }

  observeUpstream(metadata: InferenceMetadata, terminal = false): void {
    const observation = this.data.upstream_observation;
    if (this.finished || !observation) return;
    const response = observation.response;
    if (
      metadata.model !== undefined &&
      (terminal || !this.terminalMetadataFields.has("model"))
    ) {
      response.model = metadata.model;
      if (terminal) this.terminalMetadataFields.add("model");
    }
    if (
      metadata.service_tier !== undefined &&
      (terminal || !this.terminalMetadataFields.has("service_tier"))
    ) {
      response.service_tier = metadata.service_tier;
      if (terminal) this.terminalMetadataFields.add("service_tier");
    }
    if (!metadata.reasoning) return;
    const observeReasoning = <Field extends keyof ReasoningMetadata>(
      field: Field,
    ): void => {
      const value = metadata.reasoning?.[field];
      if (
        value === undefined ||
        (!terminal && this.terminalMetadataFields.has(field))
      )
        return;
      const reasoning = (response.reasoning ??= {});
      reasoning[field] = value;
      if (terminal) this.terminalMetadataFields.add(field);
    };
    REASONING_METADATA_FIELDS.forEach(observeReasoning);
  }

  selection(): MeterSelection {
    return {
      clientId: this.data.client_id,
      target: {
        providerId: this.data.provider_id,
        credentialId: this.data.credential_id,
        model: this.data.upstream_model,
        codexAuthMode: this.data.codex_auth_mode,
      },
      configRevision: this.data.config_revision,
      contextWindow: this.data.context_window,
      price: this.price,
    };
  }

  select(target: MeterTarget, inherited?: MeterSelection): void {
    if (this.finished || this.data.sequence !== 0) return;
    this.data.provider_id = target.providerId;
    this.data.credential_id = target.credentialId;
    this.data.upstream_model = target.model;
    if (target.codexAuthMode) this.data.codex_auth_mode = target.codexAuthMode;
    else delete this.data.codex_auth_mode;
    this.data.model = target.model;
    if (inherited) {
      this.data.client_id = inherited.clientId;
      this.data.config_revision = inherited.configRevision;
      this.data.context_window = inherited.contextWindow;
      this.price = inherited.price;
    } else this.selectPrice();
    this.config = undefined;
    this.announceSelection();
  }

  recordAttempts(attempts: readonly MeterAttempt[]): void {
    if (this.finished) return;
    this.data.attempts = attempts
      .slice(0, 20)
      .map((attempt): AttemptRecord => ({
        attempt: attempt.attempt,
        ...(attempt.codex_auth_mode
          ? { codex_auth_mode: attempt.codex_auth_mode }
          : {}),
        status: attempt.status ?? null,
        duration_ms: attempt.duration_ms,
        retry_delay_ms: attempt.retry_delay_ms ?? null,
        ...(attempt.retry_diagnostic
          ? { retry_diagnostic: { ...attempt.retry_diagnostic } }
          : {}),
        usage: attempt.usage ?? null,
        billing: null,
        ...(attempt.requested_service_tier === undefined
          ? {}
          : { requested_service_tier: attempt.requested_service_tier }),
        ...(attempt.service_tier === undefined
          ? {}
          : { service_tier: attempt.service_tier }),
      }));
  }

  diagnostic(code: string): void {
    if (!this.finished) this.data.diagnostic_code = name(code);
  }

  issue(value: string): void {
    this.data.observation_issue ??= value;
  }

  observe(
    value: unknown,
    event = "",
    at = this.now(),
    source: ObservationSource = "downstream",
  ): void {
    this.observePayload(value, event, at, source);
  }

  /**
   * Content deltas are the bulk of a stream and only matter until the first
   * token timings are known, so parsing them afterwards is wasted CPU.
   */
  private needsEvent(data: string, event: string): boolean {
    const signal = deltaSignal(peekType(data, event));
    if (signal === "text") return this.data.first_text_ms === null;
    if (signal === "generation") return this.data.ttft_ms === null;
    return true;
  }

  private observeFirstResponse(at: number): void {
    if (!this.finished)
      this.data.first_response_ms ??= Math.max(0, at - this.data.started_at);
  }

  private observePayload(
    value: unknown,
    event: string,
    at: number | null,
    source: ObservationSource = "downstream",
  ): void {
    if (this.finished) return;
    const payload = record(value);
    if (!payload) return;
    const terminal = isTerminalResponse(payload, event);
    if (source === "upstream")
      this.observeUpstream(
        responseMetadata(payload, this.options.protocol),
        at === null || terminal,
      );
    const response = record(payload.response);
    const message = record(payload.message);
    this.accumulator.add(payload.usage);
    this.accumulator.add(response?.usage);
    this.accumulator.add(message?.usage);
    const type = name(payload.type) || event;
    const responseId =
      response?.id ?? (payload.object === "response" ? payload.id : undefined);
    if (typeof responseId === "string")
      this.data.response_id = name(responseId);
    const model = response?.model ?? payload.model ?? message?.model;
    if (typeof model === "string") this.data.reported_model = name(model);
    if (at !== null) {
      this.observeFirstResponse(at);
      const signal = generationSignal(payload, type);
      if (signal) this.data.ttft_ms ??= Math.max(0, at - this.data.started_at);
      if (signal === "text")
        this.data.first_text_ms ??= Math.max(0, at - this.data.started_at);
    }
    const errorCode = upstreamErrorCode(payload, event);
    if (
      errorCode ||
      type === "error" ||
      type === "response.failed" ||
      payload.error ||
      response?.status === "failed"
    ) {
      this.data.outcome = RequestOutcome.Failed;
      this.data.diagnostic_code = errorCode ?? "upstream_stream_error";
    } else if (
      this.data.outcome !== RequestOutcome.Failed &&
      (type === "response.cancelled" ||
        response?.status === "cancelled" ||
        payload.status === "cancelled")
    ) {
      this.data.outcome = RequestOutcome.Cancelled;
    } else if (
      this.data.outcome !== RequestOutcome.Failed &&
      (type === "response.incomplete" ||
        response?.status === "incomplete" ||
        payload.status === "incomplete")
    ) {
      this.data.outcome = RequestOutcome.Incomplete;
    }
  }

  finish(
    outcome: TerminalRequestOutcome,
    status: number | null = this.data.http_status,
  ): UsageEvent {
    if (this.finished) return structuredClone(this.data);
    this.finished = true;
    this.data.phase = UsagePhase.Finished;
    this.data.sequence = 2;
    this.data.finished_at = this.now();
    this.data.duration_ms = Math.max(
      0,
      this.data.finished_at - this.data.started_at,
    );
    this.data.http_status = status;
    if (
      this.data.outcome === RequestOutcome.Pending ||
      outcome === RequestOutcome.Cancelled ||
      outcome === RequestOutcome.Failed
    )
      this.data.outcome = outcome;
    const mode = this.pricingMode();
    const usage = this.accumulator.snapshot(this.price, mode);
    this.data.context_tokens = usage.tokens.input_tokens;
    this.data.context_source =
      usage.tokens.input_tokens === null
        ? ContextSource.Unavailable
        : ContextSource.ReportedInput;
    this.data.usage = usage;
    const version = this.price?.version_id ?? null;
    try {
      this.data.billing =
        usage.status !== UsageStatus.Invalid
          ? calculateCost(usage.tokens, this.price, version, mode)
          : emptyCost(BillingStatus.Unknown);
      const last = this.data.attempts.at(-1);
      if (last) {
        const serviceTier =
          this.data.upstream_observation?.response.service_tier;
        if (serviceTier !== undefined) last.service_tier = serviceTier;
        last.usage = structuredClone(usage);
        last.billing = structuredClone(this.data.billing);
      }
      for (const attempt of this.data.attempts.slice(0, -1)) {
        if (!attempt.usage) {
          for (const field of detailUsageFields)
            this.data.usage.tokens[field] = null;
          for (const field of IMAGE_COST_FIELDS)
            this.data.billing[field] = null;
          this.data.usage.status =
            this.data.usage.status === UsageStatus.Invalid
              ? UsageStatus.Invalid
              : UsageStatus.Partial;
          if (this.data.billing.status === BillingStatus.Complete)
            this.data.billing.status = BillingStatus.Partial;
          continue;
        }
        const previousUsage = new UsageAccumulator(
          this.options.protocol,
          this.options.endpoint,
        );
        previousUsage.add(attempt.usage.raw);
        const attemptMode =
          this.options.protocol === ApiProtocol.Openai
            ? servicePricing(
                this.price,
                attempt.requested_service_tier,
                attempt.service_tier,
              )
            : "standard";
        attempt.usage = previousUsage.snapshot(this.price, attemptMode);
        attempt.billing =
          attempt.usage.status === UsageStatus.Invalid
            ? emptyCost(BillingStatus.Unknown)
            : calculateCost(
                attempt.usage.tokens,
                this.price,
                version,
                attemptMode,
              );
        for (const field of USAGE_FIELDS) {
          const previous = attempt.usage.tokens[field];
          if (
            detailUsageFields.has(field) &&
            (previous === null || this.data.usage.tokens[field] === null)
          ) {
            this.data.usage.tokens[field] = null;
            continue;
          }
          if (previous !== null) {
            const total = (this.data.usage.tokens[field] ?? 0) + previous;
            if (!Number.isSafeInteger(total))
              throw new Error("Usage exceeds supported precision");
            this.data.usage.tokens[field] = total;
          }
        }
        for (const field of [
          ...IMAGE_COST_FIELDS,
          "input_nano",
          "output_nano",
          "cache_write_nano",
          "cache_read_nano",
          "total_nano",
        ] as const) {
          const previous = attempt.billing[field];
          if (
            imageCostFields.has(field) &&
            (previous === null || this.data.billing[field] === null)
          ) {
            this.data.billing[field] = null;
            continue;
          }
          if (previous !== null) {
            const total = (this.data.billing[field] ?? 0) + previous;
            if (!Number.isSafeInteger(total))
              throw new Error("Cost exceeds supported precision");
            this.data.billing[field] = total;
          }
        }
        if (attempt.usage.status === UsageStatus.Invalid)
          this.data.usage.status = UsageStatus.Invalid;
        else if (
          attempt.usage.status !== UsageStatus.Reported &&
          this.data.usage.status !== UsageStatus.Invalid
        )
          this.data.usage.status = UsageStatus.Partial;
        if (
          attempt.billing.status !== BillingStatus.Complete &&
          this.data.billing.status === BillingStatus.Complete
        )
          this.data.billing.status = BillingStatus.Partial;
        else if (
          attempt.billing.total_nano !== null &&
          (this.data.billing.status === BillingStatus.Unpriced ||
            this.data.billing.status === BillingStatus.Unknown)
        )
          this.data.billing.status = BillingStatus.Partial;
      }
    } catch {
      this.data.billing = emptyCost(BillingStatus.Unknown);
      this.issue("billing_calculation_failed");
    }
    if (
      this.data.observation_issue &&
      this.data.usage.status === UsageStatus.Reported
    )
      this.data.usage.status = UsageStatus.Partial;
    return this.send(this.data);
  }

  response(response: Response): Response {
    if (this.wrapped) return response;
    this.wrapped = true;
    const upstream =
      response === this.upstreamResponse?.response
        ? this.upstreamResponse
        : undefined;
    const source = upstream ? "upstream" : "downstream";
    this.upstreamResponse = undefined;
    this.data.http_status = response.status;
    const httpOutcome = response.ok
      ? RequestOutcome.Success
      : RequestOutcome.Failed;
    if (!response.body) {
      this.finish(httpOutcome, response.status);
      return response;
    }
    const format =
      responseFormat(response) ?? (upstream?.detectFormat ? "auto" : undefined);
    if (format === "sse") this.data.transport = UsageTransport.Sse;
    let streamOutcome: TerminalRequestOutcome | undefined;
    const observer = format
      ? new ResponseObserver({
          format,
          onEvent: (value, event, format) => {
            if (format === "sse") {
              this.observe(value, event, this.now(), source);
              if (
                this.data.outcome === RequestOutcome.Failed ||
                this.data.outcome === RequestOutcome.Cancelled ||
                this.data.outcome === RequestOutcome.Incomplete
              )
                streamOutcome = response.ok ? this.data.outcome : httpOutcome;
              else if (isResponseStreamEnd(value, event))
                streamOutcome = httpOutcome;
            } else this.observePayload(value, event, null, source);
          },
          onIssue: (issue) => this.issue(issue),
          onDone: () => {
            streamOutcome ??= httpOutcome;
          },
          onFirstData: () => this.observeFirstResponse(this.now()),
          shouldParse: (data, event) => this.needsEvent(data, event),
        })
      : undefined;
    const reader = response.body.getReader();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          try {
            const item = await reader.read();
            if (cancelled) return;
            if (item.done) {
              reader.releaseLock();
              try {
                observer?.end();
              } catch {
                this.issue("response_observer_failed");
              }
              if (
                observer?.format === "sse" &&
                response.ok &&
                streamOutcome === undefined
              ) {
                this.issue("stream_ended_without_completion");
                this.finish(RequestOutcome.Incomplete, response.status);
              } else this.finish(streamOutcome ?? httpOutcome, response.status);
              controller.close();
              return;
            }
            // Observe only bytes handed to the consumer. Keep reading normally
            // after protocol completion so trailing usage is still collected.
            controller.enqueue(item.value);
            try {
              observer?.push(item.value);
            } catch {
              this.issue("response_observer_failed");
            }
            if (observer?.format === "sse")
              this.data.transport = UsageTransport.Sse;
          } catch (error) {
            if (cancelled) return;
            reader.releaseLock();
            observer?.discard();
            if (streamOutcome === undefined)
              this.issue("upstream_stream_read_failed");
            this.finish(
              streamOutcome ?? RequestOutcome.Failed,
              response.status,
            );
            controller.error(error);
          }
        },
        cancel: async (reason) => {
          cancelled = true;
          observer?.discard();
          this.finish(
            streamOutcome ?? RequestOutcome.Cancelled,
            response.status,
          );
          try {
            await reader.cancel(reason);
          } finally {
            reader.releaseLock();
          }
        },
      },
      // Do not observe a queued terminal chunk before the consumer requests it.
      { highWaterMark: 0 },
    );
    return new Response(body, response);
  }
}

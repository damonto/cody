import type { ClientApiKeyConfig, GatewayConfig } from "../../config/types.ts";
import { CredentialAuthType, ProviderType } from "../../config/values.ts";
import { prepareProviderRequest } from "../../providers/index.ts";
import { ProviderTransport } from "../../providers/transport-values.ts";
import type { Bindings } from "../../platform/bindings.ts";
import { MAX_RESPONSE_OBSERVATION_BYTES } from "../../shared/payload-limits.ts";
import { upstreamEventType } from "../../shared/upstream-error.ts";
import { RequestMeter } from "../../telemetry/meter.ts";
import { ResponseObserver } from "../../telemetry/response-observer.ts";
import { record } from "../../telemetry/usage.ts";
import {
  RequestOutcome,
  type TerminalRequestOutcome,
} from "../../telemetry/values.ts";
import type { GatewayRequest } from "../handler.ts";
import { BACKGROUND_RESPONSE_ID_PATTERN } from "../protocol.ts";
import { ApiProtocol } from "../protocol-values.ts";
import type { ModelProviderTarget } from "../routing/routing.ts";
import {
  BACKGROUND_BINDING_MS,
  type BackgroundBinding,
  type BackgroundResponseObject,
} from "./background-store.ts";
import { discardBody } from "./body.ts";
import { apiError } from "./http.ts";
import { responseFormat } from "./response-format.ts";

const responseIdPattern = new RegExp(`^${BACKGROUND_RESPONSE_ID_PATTERN}$`);
const ACCEPTANCE_TIMEOUT_MS = 15_000;

function validResponseId(id: unknown): id is string {
  return typeof id === "string" && responseIdPattern.test(id);
}

function backgroundObject(
  env: Bindings,
  id: string,
): BackgroundResponseObject | undefined {
  return env.BACKGROUND_RESPONSE?.getByName(id);
}

function unavailable(requestId: string): Response {
  return apiError(
    ApiProtocol.Openai,
    503,
    "Background response state is unavailable",
    {
      code: "background_state_unavailable",
      requestId,
    },
  );
}

export function backgroundNotFound(requestId: string): Response {
  return apiError(ApiProtocol.Openai, 404, "Response not found", {
    code: "response_not_found",
    requestId,
  });
}

export async function readBackgroundBinding(
  env: Bindings,
  id: unknown,
): Promise<BackgroundBinding | undefined> {
  if (validResponseId(id)) return backgroundObject(env, id)?.read();
  return undefined;
}

async function credentialFingerprint(
  env: Bindings,
  credential: string,
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(env.CONFIG_ENCRYPTION_KEY),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const value = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(credential),
  );
  return Array.from(new Uint8Array(value), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export async function boundBackgroundTarget(
  env: Bindings,
  config: GatewayConfig,
  client: ClientApiKeyConfig,
  binding: BackgroundBinding,
): Promise<ModelProviderTarget | undefined> {
  if (
    binding.clientId !== client.id ||
    !client.providers.includes(binding.providerId)
  )
    return undefined;
  const provider = config.providers.find(
    (candidate) => candidate.id === binding.providerId,
  );
  if (
    provider?.type !== ProviderType.AiGateway ||
    provider.disabled ||
    !provider.supports_background_responses ||
    provider.base_url !== binding.baseUrl ||
    !provider.models.includes(binding.model)
  )
    return undefined;
  const credential = provider.credentials.find(
    (candidate) => candidate.id === binding.credentialId,
  );
  if (
    !credential ||
    credential.disabled ||
    credential.auth.type !== CredentialAuthType.ApiKey ||
    (await credentialFingerprint(env, credential.auth.api_key)) !==
      binding.credentialFingerprint
  )
    return undefined;
  return {
    provider,
    credential,
    upstreamModel: binding.model,
    routeApplied: false,
  };
}

interface ObservedResponse {
  id: string;
  status: string | undefined;
  value: unknown;
  event: string;
}

const terminalOutcomes = new Map<string, TerminalRequestOutcome>([
  ["completed", RequestOutcome.Success],
  ["failed", RequestOutcome.Failed],
  ["cancelled", RequestOutcome.Cancelled],
  ["incomplete", RequestOutcome.Incomplete],
]);
const responseStates = new Set([
  "created",
  "queued",
  "in_progress",
  ...terminalOutcomes.keys(),
]);

function observeResponse(
  onResponse: (event: ObservedResponse) => void,
  response: Response,
  onUnboundRejection?: () => void,
): ResponseObserver {
  return new ResponseObserver({
    format: responseFormat(response) ?? "auto",
    onIssue() {},
    onEvent(value, event, format) {
      const envelope = record(value);
      const eventType = upstreamEventType(envelope, event);
      const sse = format === "sse";
      const data = sse ? record(envelope?.response) : envelope;
      const eventState = eventType.startsWith("response.")
        ? eventType.slice("response.".length)
        : "";
      const state = typeof data?.status === "string" ? data.status : eventState;
      if (
        !validResponseId(data?.id) ||
        (sse
          ? !responseStates.has(eventState)
          : data.object !== "response" && !responseStates.has(state))
      ) {
        if (eventType === "error" || eventType === "response.failed")
          onUnboundRejection?.();
        return;
      }
      onResponse({
        id: data.id,
        status: state,
        value,
        event,
      });
    },
  });
}

async function settleBackground(
  object: BackgroundResponseObject,
  binding: BackgroundBinding,
  response: ObservedResponse,
  httpStatus: number,
): Promise<void> {
  const outcome = terminalOutcomes.get(response.status ?? "");
  if (!outcome || !binding.usage) return;
  const meter = new RequestMeter({
    requestId: binding.requestId,
    endpoint: "responses",
    method: "POST",
    protocol: ApiProtocol.Openai,
    resumeBackground: binding.usage,
    sink: { send: async () => {} },
  });
  meter.observe(response.value, response.event, undefined, "upstream");
  await object.finish(meter.finish(outcome, httpStatus));
}

/** A single reader owns observation and passthrough, including the acceptance prefix. */
function forwardBackgroundBody(
  response: Response,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  observer: ResponseObserver,
  beforeDelivery: () => Promise<void>,
  prefix: Uint8Array[] = [],
  ended = false,
  remainder?: Uint8Array,
): Response {
  if (ended) reader.releaseLock();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const buffered = prefix.shift();
        if (buffered) {
          controller.enqueue(buffered);
          return;
        }
        if (ended) {
          controller.close();
          return;
        }
        try {
          const item = remainder
            ? { done: false as const, value: remainder }
            : await reader.read();
          remainder = undefined;
          if (cancelled) return;
          if (item.done) observer.end();
          else observer.push(item.value);
          await beforeDelivery();
          if (cancelled) return;
          if (item.done) {
            reader.releaseLock();
            controller.close();
          } else controller.enqueue(item.value);
        } catch (error) {
          if (cancelled) return;
          await reader.cancel(error).catch(() => {});
          reader.releaseLock();
          controller.error(error);
        }
      },
      async cancel(reason) {
        cancelled = true;
        prefix.length = 0;
        observer.discard();
        if (ended) return;
        try {
          await reader.cancel(reason);
        } finally {
          reader.releaseLock();
        }
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, response);
}

export async function acceptBackgroundResponse(input: {
  env: Bindings;
  clientId: string;
  target: ModelProviderTarget;
  requestId: string;
  requestSignal: AbortSignal;
  response: Response;
  meter?: RequestMeter | undefined;
}): Promise<Response> {
  const { env, target, requestId, response, meter } = input;
  if (!response.ok) return response;
  if (
    !response.body ||
    target.provider.type !== ProviderType.AiGateway ||
    target.credential.auth.type !== CredentialAuthType.ApiKey ||
    !env.BACKGROUND_RESPONSE
  ) {
    await discardBody(response.body);
    return unavailable(requestId);
  }
  const reader = response.body.getReader();
  const prefix: Uint8Array[] = [];
  let length = 0;
  let accepted: ObservedResponse | undefined;
  let terminal: ObservedResponse | undefined;
  let ended = false;
  let registered = false;
  let rejected = false;
  let remainder: Uint8Array | undefined;
  const observer = observeResponse(
    (event) => {
      accepted ??= event;
      if (event.id === accepted.id && terminalOutcomes.has(event.status ?? ""))
        terminal ??= event;
    },
    response,
    () => {
      rejected = true;
    },
  );
  const signal = AbortSignal.any([
    input.requestSignal,
    AbortSignal.timeout(ACCEPTANCE_TIMEOUT_MS),
  ]);
  const abort = () => {
    void reader.cancel(signal.reason).catch(() => {});
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    while (!accepted && !rejected && !ended) {
      signal.throwIfAborted();
      const item = await reader.read();
      signal.throwIfAborted();
      if (item.done) {
        ended = true;
        observer.end();
      } else {
        const remaining = MAX_RESPONSE_OBSERVATION_BYTES - length;
        const chunk = item.value.subarray(0, remaining);
        length += chunk.byteLength;
        prefix.push(chunk);
        observer.push(chunk);
        if (item.value.byteLength > remaining) {
          if (!accepted && !rejected)
            throw new Error("Background acceptance exceeds the response limit");
          remainder = item.value.subarray(remaining);
        }
      }
    }
    if (rejected && !accepted) {
      observer.discard();
      const passthrough = forwardBackgroundBody(
        response,
        reader,
        observer,
        async () => {},
        prefix,
        ended,
        remainder,
      );
      return meter?.passthroughResponse(passthrough, true) ?? passthrough;
    }
    if (!accepted) throw new Error("Background acceptance has no response ID");
    const object = backgroundObject(env, accepted.id);
    if (!object) throw new Error("Background coordination is unavailable");
    const fingerprint = await credentialFingerprint(
      env,
      target.credential.auth.api_key,
    );
    if (meter)
      meter.observe(accepted.value, accepted.event, undefined, "upstream");
    const binding: BackgroundBinding = {
      clientId: input.clientId,
      providerId: target.provider.id,
      credentialId: target.credential.id,
      credentialFingerprint: fingerprint,
      baseUrl: target.provider.base_url,
      model: target.upstreamModel,
      requestId,
      expiresAt: Date.now() + BACKGROUND_BINDING_MS,
      usage: meter?.backgroundCheckpoint(
        accepted.id,
        observer.format === "sse",
      ),
    };
    if (!(await object.register(binding)))
      throw new Error("Conflicting background response ID");
    registered = true;
    meter?.handoffBackground();
    const settle = async () => {
      if (!terminal) return;
      const event = terminal;
      terminal = undefined;
      await settleBackground(object, binding, event, response.status);
    };
    await settle();
    return forwardBackgroundBody(
      response,
      reader,
      observer,
      settle,
      prefix,
      ended,
      remainder,
    );
  } catch {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    if (!registered) {
      meter?.diagnostic("background_state_unavailable");
      meter?.finish(RequestOutcome.Failed, 503);
    }
    return unavailable(requestId);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function handleBackgroundResponse(
  r: GatewayRequest,
  id: string,
  cancel: boolean,
): Promise<Response> {
  if (!validResponseId(id)) return backgroundNotFound(r.requestId);
  const object = backgroundObject(r.env, id);
  if (!object) return backgroundNotFound(r.requestId);
  try {
    const binding = await object.read();
    const target =
      binding &&
      (await boundBackgroundTarget(r.env, r.config, r.client, binding));
    if (!binding || !target) return backgroundNotFound(r.requestId);
    const prepared = await prepareProviderRequest(
      target.provider,
      target.credential,
      {
        request: r.request,
        endpoint: cancel ? "responses/cancel" : "responses/retrieve",
        responseId: id,
        transport: ProviderTransport.Http,
        protocol: ApiProtocol.Openai,
        clientId: r.client.id,
      },
      {
        env: r.env,
        config: r.config,
        context: r.context,
        requestLog: r.requestLog,
        requestId: r.requestId,
      },
    );
    prepared.headers.delete("content-length");
    const response = await prepared.send(
      new Request(prepared.url, {
        method: r.request.method,
        headers: prepared.headers,
        redirect: "manual",
        signal: r.request.signal,
      }),
    );
    if (!response.ok || !response.body || !binding.usage) return response;
    let terminal: ObservedResponse | undefined;
    const observer = observeResponse((event) => {
      if (event.id === id && terminalOutcomes.has(event.status ?? ""))
        terminal ??= event;
    }, response);
    return forwardBackgroundBody(
      response,
      response.body.getReader(),
      observer,
      async () => {
        if (!terminal) return;
        const event = terminal;
        terminal = undefined;
        await settleBackground(object, binding, event, response.status);
      },
    );
  } catch {
    return unavailable(r.requestId);
  }
}

import { codexHealthProviderId } from "../../providers/codex/health-scope.ts";
import { HealthFailureScope } from "../health/values.ts";

import type { Bindings } from "../../platform/bindings.ts";

import type {
  PreparedAccountSwitch,
  ProviderResponseInspection,
} from "../../providers/types.ts";

import type { RequestMeter } from "../../telemetry/meter.ts";
import { retryResponseUsage } from "../../telemetry/retry.ts";
import {
  healthFailureScope,
  recordCredentialFailure,
  scheduleHealthUpdate,
  type HealthExecutionContext,
} from "../health/health.ts";

import {
  fetchWithConfiguredRetries,
  type UpstreamRetryOptions,
} from "./upstream-retry.ts";

import type { ModelProviderTarget } from "../routing/routing.ts";
import type { PreparedProviderRequest } from "../../providers/types.ts";
import type { ApiProtocol } from "../protocol.ts";
import type { FetchWithRetriesResult } from "./upstream-retry.ts";

interface InferenceAttemptInput {
  request: Request;
  env: Bindings;
  target: ModelProviderTarget;
  prepared: PreparedProviderRequest;
  body: BodyInit;
  protocol: ApiProtocol;
  requestId: string;
  context: HealthExecutionContext | undefined;
  retryOptions: UpstreamRetryOptions;
  accountDeadline: number | undefined;
  meter: RequestMeter | undefined;
  requestedServiceTier?: string | undefined;
  background?: boolean | undefined;
}
export interface InferenceAttemptResult {
  result: FetchWithRetriesResult;
  startedAt: number;
  accountSwitch: PreparedAccountSwitch | undefined;
}

/** Execute configured retries and inspect limits, without selecting or switching accounts. */
export async function executeInferenceAttempt({
  request,
  env,
  target,
  prepared,
  body,
  protocol,
  requestId,
  context,
  retryOptions,
  accountDeadline,
  meter,
  requestedServiceTier,
  background,
}: InferenceAttemptInput): Promise<InferenceAttemptResult> {
  const { provider, credential: selectedCredential } = target;
  const { headers, responseInspector } = prepared;
  let inspection: ProviderResponseInspection | undefined;
  const startedAt = performance.now();
  const result = await fetchWithConfiguredRetries(
    () =>
      new Request(prepared.url, {
        method: prepared.method ?? request.method,
        headers,
        body,
        redirect: "manual",
        signal: request.signal,
      }),
    background ? undefined : provider.retry,
    {
      ...retryOptions,
      recoverUnauthorized: prepared.recoverUnauthorized,
      observeResponse: prepared.observeResponse,
      ...(prepared.accountSwitching?.timeoutScope === "request" &&
      accountDeadline !== undefined
        ? { deadline: accountDeadline }
        : {}),
      send: async (upstreamRequest) => {
        inspection = undefined;
        const response = await (retryOptions.send ?? prepared.send)(
          upstreamRequest,
        );
        if (responseInspector?.phase !== "transport") return response;
        inspection = await responseInspector.inspect(
          response,
          upstreamRequest.signal,
        );
        return inspection.response;
      },
      ...(meter
        ? {
            observeDiscardedResponse: (response: Response, attempt) =>
              retryResponseUsage(response, protocol, {
                detectFormat: prepared.detectResponseFormat,
                onServiceTier: (tier) => {
                  attempt.service_tier = tier;
                },
              }),
          }
        : {}),
      inspectResponse: async (response, signal, timeoutMs) => {
        if (responseInspector?.phase === "retry") {
          inspection = await responseInspector.inspect(
            response,
            signal,
            timeoutMs,
          );
        }
        return {
          response: inspection?.response ?? response,
          terminal: inspection?.accountSwitch !== undefined,
          ...(inspection?.retry ? { retry: inspection.retry } : {}),
        };
      },
      onResponse: async (response, attempt) => {
        await retryOptions.onResponse?.(response, attempt);
        if (
          healthFailureScope(response.status, protocol, provider.type) ===
          HealthFailureScope.Credential
        ) {
          await scheduleHealthUpdate(
            context,
            recordCredentialFailure(
              env,
              codexHealthProviderId(provider.id, prepared.codexMode),
              selectedCredential.id,
              requestId,
            ),
          );
        }
      },
    },
  );
  if (requestedServiceTier !== undefined)
    for (const attempt of result.attempts)
      attempt.requested_service_tier = requestedServiceTier;
  if (result.response) await prepared.observeFinalResponse?.(result.response);
  return { result, startedAt, accountSwitch: inspection?.accountSwitch };
}

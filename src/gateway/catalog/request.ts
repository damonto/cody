import type {
  ProviderConfig,
  ProviderCredentialConfig,
} from "../../config/types.ts";
import { prepareProviderRequest } from "../../providers/index.ts";
import { ProviderTransport } from "../../providers/transport-values.ts";
import type {
  PreparedProviderRequest,
  ProviderRuntimeContext,
} from "../../providers/types.ts";
import { abortable } from "../../shared/abort.ts";
import { MAX_MODEL_CATALOG_BODY_BYTES } from "../../shared/payload-limits.ts";
import { readBodyWithinLimit } from "../http/body.ts";
import { fetchWithConfiguredRetries } from "../http/upstream-retry.ts";
import type { ApiProtocol } from "../protocol-values.ts";

const MODEL_CATALOG_TIMEOUT_MS = 10_000;

export class CatalogTimeoutError extends Error {
  constructor() {
    super(
      `model catalog request timed out after ${MODEL_CATALOG_TIMEOUT_MS}ms`,
    );
  }
}

async function withinCatalogDeadline<T>(
  clientSignal: AbortSignal,
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  clientSignal.throwIfAborted();
  const timeout = new AbortController();
  const signal = AbortSignal.any([clientSignal, timeout.signal]);
  const timer = setTimeout(
    () => timeout.abort(new CatalogTimeoutError()),
    timeoutMs,
  );
  try {
    return await abortable(operation(signal), signal);
  } finally {
    clearTimeout(timer);
  }
}

export function prepareCatalogRequest(
  request: Request,
  provider: ProviderConfig,
  credential: ProviderCredentialConfig,
  protocol: ApiProtocol,
  context: ProviderRuntimeContext,
): Promise<PreparedProviderRequest> {
  // The transport uses the original client signal to distinguish a disconnect
  // from a proxy setup timeout.
  return withinCatalogDeadline(request.signal, MODEL_CATALOG_TIMEOUT_MS, () =>
    prepareProviderRequest(
      provider,
      credential,
      {
        request,
        endpoint: "models",
        transport: ProviderTransport.Http,
        protocol,
      },
      context,
    ),
  );
}

export function fetchCatalogResponse(
  prepared: PreparedProviderRequest,
  clientSignal: AbortSignal,
  startedAt: number,
): Promise<{ response: Response; body?: unknown }> {
  const timeoutMs = Math.max(
    1,
    MODEL_CATALOG_TIMEOUT_MS - (performance.now() - startedAt),
  );
  return withinCatalogDeadline(clientSignal, timeoutMs, async (signal) => {
    const result = await fetchWithConfiguredRetries(
      () =>
        new Request(prepared.url, {
          method: prepared.method ?? "GET",
          ...(prepared.body === undefined ? {} : { body: prepared.body }),
          headers: prepared.headers,
          redirect: "manual",
          signal,
        }),
      undefined,
      {
        send: prepared.send,
        recoverUnauthorized: prepared.recoverUnauthorized,
        observeResponse: prepared.observeResponse,
        deadline: Date.now() + timeoutMs,
      },
    );
    if (!result.response) throw result.error;
    const response = result.response;
    if (!response.ok) {
      return { response };
    }
    const rawBody = await readBodyWithinLimit(
      response.body,
      MAX_MODEL_CATALOG_BODY_BYTES,
      response.headers.get("content-length"),
      undefined,
      signal,
    );
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(rawBody)) as unknown;
    } catch {
      throw new Error("model catalog response must be valid JSON");
    }
    return {
      response,
      body,
    };
  });
}

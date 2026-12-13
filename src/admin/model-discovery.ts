import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  aiGatewayProviderSchema,
  credentialSchema,
  nameSchema,
} from "../config/schema.ts";
import type { AiGatewayProviderConfig } from "../config/types.ts";
import { ControlInputError } from "../control/errors.ts";
import { ProviderService } from "../control/services/providers.ts";
import { ProxyService } from "../control/services/proxies.ts";
import { assertReadableVersion } from "../control/store.ts";
import {
  CatalogTimeoutError,
  fetchCatalogResponse,
  prepareCatalogRequest,
} from "../gateway/catalog/request.ts";
import {
  parseUpstreamModels,
  stringValue,
} from "../gateway/catalog/upstream.ts";
import type { HealthExecutionContext } from "../gateway/health/health.ts";
import { BodyTooLargeError, discardBody } from "../gateway/http/body.ts";
import { UpstreamAttemptTimeoutError } from "../gateway/http/upstream-retry.ts";
import { ApiProtocol } from "../gateway/protocol-values.ts";
import { effectiveProxyGroup } from "../gateway/proxies/configuration.ts";
import type { Bindings } from "../platform/bindings.ts";
import { selectProviderCredential } from "../shared/credential-selection.ts";
import { SECRET_PLACEHOLDER } from "../shared/secrets.ts";
import { controlStore } from "./context.ts";
import type { DiscoveryResult } from "./model-discovery-schema.ts";
import { versionSchema } from "./schema.ts";

// An unfinished, lower-priority credential should not block discovery.
export const discoveryBody = versionSchema.extend({
  id: aiGatewayProviderSchema.shape.id,
  base_url: aiGatewayProviderSchema.shape.base_url,
  proxy_group: aiGatewayProviderSchema.shape.proxy_group,
  credentials: z.array(
    credentialSchema.omit({ name: true }).extend({
      auth: z.strictObject({
        type: z.literal("api_key"),
        api_key: z.string().trim(),
      }),
    }),
  ),
});

type DiscoveryInput = z.output<typeof discoveryBody>;

async function discoveryConnection(input: DiscoveryInput, env: Bindings) {
  const selected = selectProviderCredential(input);
  if (!selected)
    throw new ControlInputError("Enable a credential to discover models.");
  if (
    !selected.auth.api_key ||
    selected.auth.api_key.startsWith("__cody_secret:")
  )
    throw new ControlInputError(
      "Enter an API key for the highest-priority enabled credential.",
    );
  const store = controlStore(env);
  const groupId = effectiveProxyGroup(input, selected)?.groupId;
  const saved = selected.auth.api_key === SECRET_PLACEHOLDER;
  // Each secret read checks the editor version. Direct drafts need only metadata.
  if (!saved && !groupId)
    assertReadableVersion(await store.state(), input.version);
  const [apiKey, group] = await Promise.all([
    saved
      ? new ProviderService(store).discoveryKey(
          input,
          selected.id,
          input.version,
        )
      : selected.auth.api_key,
    groupId
      ? new ProxyService(store).groupConnection(groupId, input.version)
      : undefined,
  ]);
  // Omit providers so that a draft cannot prune committed proxy bindings.
  const config = {
    revision: input.version,
    proxy_groups: group ? [group] : [],
  };
  const credential = {
    ...selected,
    auth: { ...selected.auth, api_key: apiKey },
  };
  const provider: AiGatewayProviderConfig = {
    type: "ai_gateway",
    id: input.id,
    base_url: input.base_url,
    proxy_group: input.proxy_group,
    credentials: [credential],
    models: [],
    disabled: false,
    priority: 0,
    supports_websocket: false,
    supports_web_search: false,
    anthropic_1m_context: false,
    emulate_claude_code: false,
  };
  return { provider, credential, config };
}

export async function discoverModels(
  input: DiscoveryInput,
  env: Bindings,
  context: HealthExecutionContext,
  signal: AbortSignal,
): Promise<DiscoveryResult> {
  const { provider, credential, config } = await discoveryConnection(
    input,
    env,
  );
  // Never forward console cookies, admin headers or query parameters.
  const request = new Request("https://gateway.invalid/v1/models", { signal });
  const startedAt = performance.now();
  let result;
  try {
    const prepared = await prepareCatalogRequest(
      request,
      provider,
      credential,
      ApiProtocol.Openai,
      { env, context, config },
    );
    result = await fetchCatalogResponse(prepared, signal, startedAt);
  } catch (error) {
    if (
      error instanceof CatalogTimeoutError ||
      error instanceof UpstreamAttemptTimeoutError
    )
      throw new HTTPException(504, {
        message: "Model discovery timed out after 10 seconds.",
      });
    // Adapter and transport exceptions can contain the URL or credentials.
    throw new HTTPException(502, {
      message:
        error instanceof BodyTooLargeError
          ? "The upstream model list is too large."
          : "Could not read the upstream model list. Check the connection and try again.",
    });
  }
  if (!result.response.ok) {
    void discardBody(result.response.body);
    throw new HTTPException(502, {
      message: `The upstream models request returned HTTP ${result.response.status}.`,
    });
  }
  return discoveryResult(result.body, credential.auth.api_key);
}

function discoveryResult(body: unknown, apiKey: string): DiscoveryResult {
  const entries = parseUpstreamModels(body, false);
  if (!entries)
    throw new HTTPException(502, { message: "Invalid upstream model list." });
  const models = new Map<string, string>();
  // Reject echoed secrets without treating a short local key as a substring of every ID.
  const echoesKey = (text: string) =>
    text === apiKey ||
    text === `Bearer ${apiKey}` ||
    (apiKey.length >= 3 && text.includes(apiKey));
  for (const { id, raw } of entries) {
    if (
      models.has(id) ||
      id !== id.trim() ||
      !nameSchema.safeParse(id).success ||
      echoesKey(id)
    )
      continue;
    const label =
      stringValue(raw.display_name)?.trim() || stringValue(raw.name)?.trim();
    models.set(id, label && !echoesKey(label) ? label : id);
  }
  return {
    models: Array.from(models, ([id, display_name]) => ({ id, display_name })),
  };
}

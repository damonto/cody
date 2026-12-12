import { ProviderType } from "../config/values.ts";
import { inferenceMetadata } from "../telemetry/inference-metadata.ts";
import { ProviderTransport } from "./transport-values.ts";
import { ApiProtocol } from "../gateway/protocol-values.ts";
import { INFERENCE_PATHS } from "../gateway/protocol.ts";

import type { AiGatewayProviderConfig } from "../config/types.ts";
import {
  forwardRequestHeaders,
  forwardWebSocketHeaders,
  upstreamUrl,
} from "../gateway/http/http.ts";
import {
  emulateClaudeCodeRequest,
  syntheticClaudeCodeIdentity,
} from "./claude-code.ts";
import type {
  PreparedUpstreamRequest,
  ProviderAdapter,
  ProviderRuntimeContext,
} from "./types.ts";

/**
 * Claude enables its 1M context window through this beta. Claude Code adds it
 * itself when the user picks a `[1m]` model variant and strips the suffix
 * before sending, so the upstream model name never carries `[1m]`.
 */
export const ANTHROPIC_1M_CONTEXT_BETA = "context-1m-2025-08-07";

/**
 * Merges the 1M context beta into the forwarded `anthropic-beta` header. The
 * client's own betas are kept in order and the beta is never duplicated. The
 * body is untouched, so routing, logging, metering and digests all stay valid.
 */
function addAnthropic1mBeta(headers: Headers): void {
  const betas = (headers.get("anthropic-beta") ?? "")
    .split(",")
    .map((beta) => beta.trim())
    .filter((beta) => beta.length > 0);
  if (betas.includes(ANTHROPIC_1M_CONTEXT_BETA)) return;
  headers.set(
    "anthropic-beta",
    [...betas, ANTHROPIC_1M_CONTEXT_BETA].join(","),
  );
}

/**
 * Applies `emulate_claude_code` to one Anthropic inference request. A request
 * that already looks like Claude Code's main loop is forwarded byte for byte;
 * any other (permission classifiers, connection tests, other clients) is
 * reshaped just enough for an upstream that only serves Claude Code traffic.
 */
async function emulateClaudeCode(
  prepared: PreparedUpstreamRequest,
  payload: Readonly<Record<string, unknown>>,
  model: string,
  clientId: string,
  sessionId: string | undefined,
  context: ProviderRuntimeContext | undefined,
): Promise<PreparedUpstreamRequest> {
  const emulated = emulateClaudeCodeRequest(
    payload,
    await syntheticClaudeCodeIdentity(clientId, sessionId),
  );
  if (!emulated) return prepared;
  // The body changes, so digests computed over the client bytes are stale.
  for (const name of [
    "content-md5",
    "digest",
    "content-digest",
    "content-encoding",
  ])
    prepared.headers.delete(name);
  context?.requestLog?.mergeSection("inference", {
    claude_code_emulation: "applied",
  });
  const body = { ...emulated, model };
  return {
    ...prepared,
    body: JSON.stringify(body),
    inferenceMetadata: inferenceMetadata(body, ApiProtocol.Anthropic),
  };
}

export const aiGatewayAdapter: ProviderAdapter<AiGatewayProviderConfig> = {
  type: ProviderType.AiGateway,
  supports(provider, endpoint, transport) {
    if (transport === ProviderTransport.Websocket) {
      return endpoint === "responses" && provider.supports_websocket;
    }
    if (endpoint === "alpha/search") {
      return provider.supports_web_search;
    }
    if (endpoint === "responses/retrieve" || endpoint === "responses/cancel")
      return provider.supports_background_responses === true;
    return (
      endpoint === "models" || INFERENCE_PATHS.some((path) => path === endpoint)
    );
  },
  prepare(provider, credential, input, context) {
    const { request, endpoint, transport, protocol, payload, model } = input;
    let upstreamPath: string = endpoint;
    if (endpoint === "responses/retrieve" || endpoint === "responses/cancel") {
      if (!input.responseId) throw new Error("Missing background response ID");
      upstreamPath = `responses/${encodeURIComponent(input.responseId)}`;
      if (endpoint === "responses/cancel") upstreamPath += "/cancel";
    }
    const url = upstreamUrl(
      provider,
      upstreamPath,
      new URL(request.url).search,
    );
    if (transport === ProviderTransport.Websocket) {
      return {
        url,
        headers: forwardWebSocketHeaders(request, credential.token),
      };
    }
    const headers = forwardRequestHeaders(request, credential.token);
    // The model list carries no Anthropic message body for this beta.
    if (
      provider.anthropic_1m_context &&
      protocol === ApiProtocol.Anthropic &&
      endpoint !== "models"
    ) {
      addAnthropic1mBeta(headers);
    }
    if (
      provider.emulate_claude_code &&
      protocol === ApiProtocol.Anthropic &&
      endpoint === "messages" &&
      payload !== undefined &&
      model !== undefined &&
      input.clientId !== undefined
    ) {
      return emulateClaudeCode(
        { url, headers },
        payload,
        model,
        input.clientId,
        input.sessionId,
        context,
      );
    }
    return { url, headers };
  },
};

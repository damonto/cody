import type { ClientApiKeyConfig } from "../../config/types.ts";
import type { RequestLogContext } from "../../shared/log.ts";
import { openAiError } from "../http/http.ts";
import {
  decodeSessionIdPath,
  handleSessionClearAll,
  handleSessionClearOne,
  handleSessionList,
} from "./session-bindings.ts";
import type { Bindings } from "../../platform/bindings.ts";

export type SessionAction =
  { action: "collection" } | { action: "clear"; encodedSessionId: string };

export async function handleSessions(
  request: Request,
  env: Bindings,
  client: ClientApiKeyConfig,
  incomingUrl: URL,
  matchedRoute: SessionAction,
  requestLog: RequestLogContext,
): Promise<Response> {
  if (
    request.method === "DELETE" &&
    incomingUrl.searchParams.has("session_id_contains")
  ) {
    return openAiError(
      400,
      "session_id_contains is only supported when listing sessions",
      "invalid_request_error",
      "invalid_session_list_query",
    );
  }
  const models = incomingUrl.searchParams.getAll("model");
  const model = models[0];
  if (
    models.length > 0 &&
    (models.length !== 1 || !model?.trim() || matchedRoute.action !== "clear")
  ) {
    return openAiError(
      400,
      "model must occur once, be non-empty, and requires a single session",
      "invalid_request_error",
      "invalid_session_model_query",
    );
  }
  if (matchedRoute.action === "collection") {
    return request.method === "GET"
      ? handleSessionList(env, client, incomingUrl, requestLog)
      : handleSessionClearAll(env, client, requestLog);
  }
  const sessionId = decodeSessionIdPath(matchedRoute.encodedSessionId);
  if (!sessionId) {
    requestLog.warn({
      outcome: "invalid_session_id",
      sessions: { action: "clear_one" },
    });
    return openAiError(
      400,
      "session_id must be a non-empty URL-encoded string",
      "invalid_request_error",
      "invalid_session_id",
    );
  }
  return handleSessionClearOne(env, client, sessionId, requestLog, {
    model,
  });
}

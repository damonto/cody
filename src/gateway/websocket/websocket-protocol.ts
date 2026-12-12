import { MAX_WEBSOCKET_UPGRADE_ERROR_BYTES } from "../../shared/payload-limits.ts";
import { Buffer } from "node:buffer";
import { BodyTooLargeError, readBodyWithinLimit } from "../http/body.ts";
import { codexTurnMetadata } from "../sessions/codex-metadata.ts";
import { rewriteModel } from "../http/model-rewrite.ts";
import { upstreamErrorStatus } from "../../shared/upstream-error.ts";
const UPSTREAM_ERROR_TIMEOUT_MS = 10_000;
const MAX_CLOSE_REASON_BYTES = 123;

export type JsonObject = Record<string, unknown>;
export type WebSocketMessage = string | ArrayBuffer | ArrayBufferView;

export interface ResponseCreateFrame {
  payload: JsonObject;
  model: string;
  // Always present, possibly undefined: the parser reads whatever the frame
  // carried rather than omitting the field.
  sessionId: string | undefined;
}

export type ClientFrame =
  | { kind: "other" }
  | { kind: "response_steer"; payload: JsonObject }
  | { kind: "invalid_response_create" }
  | { kind: "response_create"; frame: ResponseCreateFrame };

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

export function nonBlankString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

export function parseObject(text: string): JsonObject | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as JsonObject)
      : undefined;
  } catch {
    return undefined;
  }
}

export function clientFrame(text: string): ClientFrame {
  const payload = parseObject(text);
  if (payload?.type === "response.steer")
    return { kind: "response_steer", payload };
  if (!payload || payload.type !== "response.create") {
    return { kind: "other" };
  }
  const model = nonEmptyString(payload.model);
  if (!model) {
    return { kind: "invalid_response_create" };
  }
  const metadata = payload.client_metadata;
  const projectedSessionId =
    typeof metadata === "object" &&
    metadata !== null &&
    !Array.isArray(metadata)
      ? nonBlankString((metadata as JsonObject).session_id)
      : undefined;
  const sessionId =
    projectedSessionId ??
    nonBlankString(codexTurnMetadata(payload)?.session_id);
  return {
    kind: "response_create",
    frame: { payload, model, sessionId },
  };
}

export function rewriteResponseCreate(
  original: string,
  frame: ResponseCreateFrame,
  upstreamModel: string,
): string {
  return frame.model === upstreamModel
    ? original
    : rewriteModel(original, frame.payload, upstreamModel);
}

export function messageBytes(value: unknown): number {
  if (typeof value === "string") {
    return Buffer.byteLength(value, "utf8");
  }
  if (value instanceof ArrayBuffer) {
    return value.byteLength;
  }
  if (ArrayBuffer.isView(value)) {
    return value.byteLength;
  }
  if (typeof Blob !== "undefined" && value instanceof Blob) {
    return value.size;
  }
  return 0;
}

export async function normalizeMessage(
  value: unknown,
): Promise<WebSocketMessage | undefined> {
  if (
    typeof value === "string" ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value)
  ) {
    return value;
  }
  if (typeof Blob !== "undefined" && value instanceof Blob) {
    return value.arrayBuffer();
  }
  return undefined;
}

export function safeSend(
  socket: WebSocket | undefined,
  message: WebSocketMessage,
): boolean {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    return false;
  }
  try {
    socket.send(message);
    return true;
  } catch {
    return false;
  }
}

function normalizedCloseCode(code: number): number {
  return code >= 1000 &&
    code <= 4999 &&
    code !== 1004 &&
    code !== 1005 &&
    code !== 1006 &&
    code !== 1015
    ? code
    : 1011;
}

export function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  const encoder = new TextEncoder();
  if (encoder.encode(value).byteLength <= maxBytes) {
    return value;
  }
  let bytes = 0;
  let result = "";
  for (const character of value) {
    const characterBytes = encoder.encode(character).byteLength;
    if (bytes + characterBytes > maxBytes) {
      break;
    }
    result += character;
    bytes += characterBytes;
  }
  return result;
}

export function closeSocket(
  socket: WebSocket | undefined,
  code: number,
  reason: string,
): void {
  if (!socket || socket.readyState === WebSocket.CLOSED) {
    return;
  }
  try {
    if (code === 1005) {
      socket.close();
      return;
    }
    socket.close(
      normalizedCloseCode(code),
      truncateUtf8(reason, MAX_CLOSE_REASON_BYTES),
    );
  } catch {
    // The peer may already have completed the close handshake.
  }
}

export function errorStatus(value: JsonObject): number | undefined {
  return upstreamErrorStatus(value);
}

async function upstreamErrorText(
  response: Response,
): Promise<string | undefined> {
  if (!response.body) {
    return undefined;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_ERROR_TIMEOUT_MS);
  try {
    const body = await readBodyWithinLimit(
      response.body,
      MAX_WEBSOCKET_UPGRADE_ERROR_BYTES,
      response.headers.get("content-length"),
      undefined,
      controller.signal,
    );
    const text = new TextDecoder().decode(body);
    return text === "" ? undefined : text;
  } catch (error) {
    if (error instanceof BodyTooLargeError || controller.signal.aborted) {
      return undefined;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function gatewayErrorEvent(
  status: number,
  message: string,
  code: string,
  param?: string,
): string {
  return JSON.stringify({
    type: "error",
    status,
    error: {
      message,
      type: status >= 500 ? "server_error" : "invalid_request_error",
      ...(param ? { param } : {}),
      code,
    },
  });
}

/** Convert an HTTP upgrade rejection to the error event understood by Codex. */
export async function upstreamErrorEvent(
  response: Response,
  fallback?: string,
): Promise<string> {
  const text = await upstreamErrorText(response);
  const payload =
    (text ? parseObject(text) : undefined) ??
    (fallback ? parseObject(fallback) : undefined);
  const error = payload?.error;
  return JSON.stringify({
    ...payload,
    type: "error",
    status: response.status || 502,
    headers: Object.fromEntries(response.headers),
    error:
      typeof error === "object" && error !== null && !Array.isArray(error)
        ? error
        : {
            type:
              response.status >= 500 ? "server_error" : "invalid_request_error",
            code: "websocket_upgrade_failed",
            message:
              typeof error === "string"
                ? error
                : (text ??
                  `Upstream WebSocket upgrade failed with status ${response.status}`),
          },
  });
}

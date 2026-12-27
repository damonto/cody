import type { ClientApiKeyConfig } from "../../config/types.ts";
import {
  mapWithConcurrency,
  PROVIDER_FAN_OUT_CONCURRENCY,
} from "../../shared/concurrency.ts";
import type { RequestLogContext } from "../../shared/log.ts";
import { jsonResponse, openAiError } from "../http/http.ts";
import {
  affinitySessionDigest,
  affinityObjectNameFromDigests,
  affinityRegistryName,
  SESSION_AFFINITY_INDEX_MAX_PAGE_SIZE,
  SESSION_AFFINITY_TTL_MS,
  sessionAffinityIdentity,
  type SessionAffinityRecord,
  type SessionAffinityRegistration,
} from "../routing/affinity.ts";
import type { SessionAffinityIndexEntry } from "../../platform/bindings.ts";
import type { Bindings } from "../../platform/bindings.ts";

const SESSION_LIST_DEFAULT_LIMIT = 100;
const SESSION_LIST_MAX_LIMIT = SESSION_AFFINITY_INDEX_MAX_PAGE_SIZE;

interface SessionBindingView {
  client_class?: "codex" | "other";
  codex_mode?: "native" | "siwc";
  session_id: string;
  model: string | null;
  provider_id: string;
  credential_id: string;
  created_at: number;
  updated_at: number;
  expires_at: number;
}

function sessionJsonResponse(value: unknown): Response {
  return jsonResponse(value, 200, { "cache-control": "no-store" });
}

function encodeCursor(digest: string): string {
  return btoa(digest)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function decodeCursor(value: string | null): string | null | undefined {
  if (value === null || value.trim() === "") {
    return value === null ? null : undefined;
  }
  try {
    const padded =
      value.replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - (value.length % 4)) % 4);
    const decoded = atob(padded);
    return /^[a-f0-9]{64}$/.test(decoded) ? decoded : undefined;
  } catch {
    return undefined;
  }
}

function parseLimit(value: string | null): number | undefined {
  if (value === null) {
    return SESSION_LIST_DEFAULT_LIMIT;
  }
  if (!/^\d+$/.test(value)) {
    return undefined;
  }
  const limit = Number(value);
  return Number.isSafeInteger(limit) &&
    limit >= 1 &&
    limit <= SESSION_LIST_MAX_LIMIT
    ? limit
    : undefined;
}

function invalidListQuery(requestLog: RequestLogContext): Response {
  requestLog.warn({
    outcome: "invalid_session_list_query",
    sessions: { action: "list" },
  });
  return openAiError(
    400,
    `limit must be an integer from 1 to ${SESSION_LIST_MAX_LIMIT}, cursor must be valid, and session_id_contains must be a single non-empty value if provided`,
    "invalid_request_error",
    "invalid_session_list_query",
  );
}

export function decodeSessionIdPath(value: string): string | undefined {
  try {
    const sessionId = decodeURIComponent(value);
    return sessionId.length === 0 ? undefined : sessionId;
  } catch {
    return undefined;
  }
}

function sessionIndex(env: Bindings, registryName: string) {
  return env.SESSION_AFFINITY_INDEX.getByName(registryName);
}

async function sessionAffinity(
  env: Bindings,
  registryName: string,
  sessionId: string,
) {
  return env.SESSION_AFFINITY.getByName(
    affinityObjectNameFromDigests(
      registryName,
      await affinitySessionDigest(sessionId),
    ),
  );
}

function sessionView(
  entry: SessionAffinityIndexEntry,
  status: SessionAffinityRecord,
  registryName: string,
): SessionBindingView | undefined {
  if (
    status.binding_id !== entry.binding_id ||
    status.generation !== entry.generation ||
    !Number.isSafeInteger(status.generation) ||
    status.generation < 1 ||
    status.session_id !== entry.session_id ||
    (status.model ?? null) !== (entry.model ?? null) ||
    status.registry_name !== registryName ||
    status.session_digest !== entry.session_digest ||
    status.created_at !== entry.created_at ||
    typeof status.created_at !== "number" ||
    !Number.isSafeInteger(status.created_at) ||
    status.created_at < 0 ||
    typeof status.updated_at !== "number" ||
    !Number.isSafeInteger(status.updated_at) ||
    status.updated_at < 0 ||
    typeof status.provider_id !== "string" ||
    status.provider_id.length === 0 ||
    typeof status.credential_id !== "string" ||
    status.credential_id.length === 0
  ) {
    return undefined;
  }
  return {
    session_id: entry.session_id,
    ...(status.client_class ? { client_class: status.client_class } : {}),
    ...(status.codex_mode ? { codex_mode: status.codex_mode } : {}),
    model: status.model ?? null,
    provider_id: status.provider_id,
    credential_id: status.credential_id,
    created_at: status.created_at,
    updated_at: status.updated_at,
    expires_at: status.updated_at + SESSION_AFFINITY_TTL_MS,
  };
}

export async function handleSessionList(
  env: Bindings,
  client: ClientApiKeyConfig,
  incomingUrl: URL,
  requestLog: RequestLogContext,
): Promise<Response> {
  const limit = parseLimit(incomingUrl.searchParams.get("limit"));
  const cursor = decodeCursor(incomingUrl.searchParams.get("cursor"));
  const filters = incomingUrl.searchParams.getAll("session_id_contains");
  const filter = filters[0]?.trim().toLowerCase();
  if (
    limit === undefined ||
    cursor === undefined ||
    filters.length > 1 ||
    filter === ""
  ) {
    return invalidListQuery(requestLog);
  }

  const registryName = await affinityRegistryName(client.id);
  const index = sessionIndex(env, registryName);
  const page = await index.listPage(
    cursor,
    filter ? SESSION_LIST_MAX_LIMIT : limit,
  );
  const matches = filter
    ? page.data.filter(({ session_id }) =>
        session_id.toLowerCase().includes(filter),
      )
    : page.data;
  // Resume after the last selected entry if this scan found more than one page.
  const nextCursor =
    matches.length > limit
      ? matches[limit - 1].session_digest
      : page.next_cursor;
  const entries = await mapWithConcurrency(
    matches.slice(0, limit),
    PROVIDER_FAN_OUT_CONCURRENCY,
    async (entry) => {
      const affinity = await sessionAffinity(
        env,
        registryName,
        entry.session_id,
      );
      const status = await affinity.getStatus(entry.session_digest);
      const view = status
        ? sessionView(entry, status, registryName)
        : undefined;
      if (!view) {
        await index.remove(
          entry.session_digest,
          entry.binding_id,
          entry.generation,
        );
      }
      return view;
    },
  );
  const data = entries.filter((entry) => entry !== undefined);
  requestLog.set({
    sessions: {
      action: "list",
      count: data.length,
      limit,
      has_more: nextCursor !== null,
    },
  });
  return sessionJsonResponse({
    object: "list",
    data,
    next_cursor: nextCursor === null ? null : encodeCursor(nextCursor),
  });
}

async function clearIndexedEntry(
  env: Bindings,
  registryName: string,
  entry: SessionAffinityIndexEntry,
): Promise<boolean> {
  const affinity = await sessionAffinity(env, registryName, entry.session_id);
  const cleared = await affinity.clearIfBindingId(
    entry.binding_id,
    entry.generation,
    entry.session_digest,
  );
  await sessionIndex(env, registryName).remove(
    entry.session_digest,
    entry.binding_id,
    entry.generation,
  );
  return cleared;
}

async function clearManagedByIdentity(
  env: Bindings,
  identity: SessionAffinityRegistration,
  allModels: boolean,
): Promise<number> {
  const affinity = await sessionAffinity(
    env,
    identity.registry_name,
    identity.session_id,
  );
  const cleared = await affinity.clearManaged(identity, allModels);
  return cleared.length;
}

export async function handleSessionClearAll(
  env: Bindings,
  client: ClientApiKeyConfig,
  requestLog: RequestLogContext,
): Promise<Response> {
  const registryName = await affinityRegistryName(client.id);
  const index = sessionIndex(env, registryName);
  let cursor: string | null = null;
  let deleted = 0;
  do {
    const page = await index.listPage(cursor, SESSION_LIST_MAX_LIMIT);
    const cleared = await mapWithConcurrency(
      page.data,
      PROVIDER_FAN_OUT_CONCURRENCY,
      (entry) => clearIndexedEntry(env, registryName, entry),
    );
    deleted += cleared.filter(Boolean).length;
    cursor = page.next_cursor;
  } while (cursor !== null);

  requestLog.set({
    sessions: { action: "clear_all", deleted },
  });
  return sessionJsonResponse({ deleted });
}

export async function handleSessionClearOne(
  env: Bindings,
  client: ClientApiKeyConfig,
  sessionId: string,
  requestLog: RequestLogContext,
  options: { model?: string } = {},
): Promise<Response> {
  const identity = await sessionAffinityIdentity(
    client.id,
    sessionId,
    options.model ?? null,
  );
  const deleted = await clearManagedByIdentity(
    env,
    identity,
    options.model === undefined,
  );
  requestLog.set({
    sessions: {
      action: "clear_one",
      session_digest: identity.session_digest,
      deleted,
    },
  });
  return sessionJsonResponse({
    session_id: sessionId,
    deleted,
  });
}

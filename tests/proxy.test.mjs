import { fetchWithConfiguredRetries } from "../src/gateway/http/upstream-retry.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { zstdCompressSync } from "node:zlib";
import { RequestMeter } from "../src/telemetry/meter.ts";

import { ProviderHealthState } from "../src/gateway/health/health.ts";
import {
  anthropicErrorType,
  apiError,
  clientApiKeyDigest,
  findClientApiKey,
  findClientApiKeyByDigest,
  forwardRequestHeaders,
  forwardWebSocketHeaders,
  requestCredentialTokens,
} from "../src/gateway/http/http.ts";
import {
  handleInference,
  sessionIdForInference,
  upstreamBody,
} from "../src/gateway/http/proxy.ts";

function inferenceFixture(retry) {
  const provider = {
    type: "ai_gateway",
    id: "primary",
    base_url: "https://primary.example/v1",
    credentials: [
      {
        id: "primary-key",
        auth: { type: "api_key", api_key: "provider-secret-key" },
        disabled: false,
        priority: 100,
      },
      {
        id: "backup-key",
        auth: { type: "api_key", api_key: "provider-backup-key" },
        disabled: false,
        priority: 50,
      },
    ],
    disabled: false,
    priority: 100,
    supports_websocket: false,
    supports_web_search: true,
    models: ["model"],
    ...(retry === undefined ? {} : { retry }),
  };
  const calls = { failure: 0, keyFailure: 0, success: 0 };
  const healthObjects = new Map();
  const affinities = new Map();
  const healthObject = (name) => {
    if (!healthObjects.has(name)) {
      const state = new ProviderHealthState();
      healthObjects.set(name, {
        clear: async () => state.clear(),
        getStatus: async () => state.getStatus(),
        recordFailure: async () => {
          calls.failure += 1;
          return state.recordFailure();
        },
        recordImmediateFailure: async () => {
          calls.keyFailure += 1;
          return state.recordImmediateFailure();
        },
        recordSuccess: async () => {
          calls.success += 1;
          return state.recordSuccess();
        },
      });
    }
    return healthObjects.get(name);
  };
  return {
    affinities,
    calls,
    client: { id: "client", api_key: "client", providers: [provider.id] },
    config: {
      providers: [provider],
      api_keys: [{ id: "client", api_key: "client", providers: [provider.id] }],
      model_routes: {},
    },
    env: {
      HEALTH: {
        getByName: healthObject,
      },
      SESSION_AFFINITY: {
        getByName: (name) => ({
          resolve: async (candidates, preferred) => {
            const stored = affinities.get(name);
            const isCandidate = (selection) =>
              selection !== undefined &&
              candidates.some(
                (candidate) =>
                  candidate.provider_id === selection.provider_id &&
                  candidate.credentials.some(
                    (key) => key.credential_id === selection.credential_id,
                  ),
              );
            if (isCandidate(stored)) {
              return { ...stored, updated_at: Date.now(), status: "hit" };
            }
            if (!isCandidate(preferred)) {
              return undefined;
            }
            const status = stored === undefined ? "created" : "rebound";
            const next = { ...preferred, updated_at: Date.now() };
            affinities.set(name, next);
            return { ...next, status };
          },
        }),
      },
    },
  };
}

function inferenceRequest() {
  return new Request("https://gateway.example/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "model", input: "hello" }),
  });
}

test("request bytes are forwarded untouched when nothing changed", () => {
  const original = '{\n  "model": "upstream-chat",\n  "stream": true\n}';
  const rawBody = new TextEncoder().encode(original);
  const body = upstreamBody(
    rawBody,
    JSON.parse(original),
    "upstream-chat",
    false,
  );
  // The same buffer is forwarded, so whitespace and key order survive exactly.
  assert.equal(body, rawBody);
  assert.equal(new TextDecoder().decode(body), original);
});

test("a rewritten body changes only the model value semantically", () => {
  const original = '{"model":"gpt-5.6-sol","stream":true,"input":"hello"}';
  const body = upstreamBody(
    new TextEncoder().encode(original),
    JSON.parse(original),
    "upstream-chat",
    true,
  );
  assert.deepEqual(JSON.parse(body), {
    model: "upstream-chat",
    stream: true,
    input: "hello",
  });
});

test("a rewritten body splices only the model string into the client bytes", () => {
  const original =
    '{\n  "stream": true,\n  "input": [{"model": "inner"}],\n  "model": "gpt-5.6-sol",\n  "n": {"model": "x"}\n}';
  const body = upstreamBody(
    new TextEncoder().encode(original),
    JSON.parse(original),
    "upstream-chat",
    true,
    original,
  );
  assert.equal(body, original.replace('"gpt-5.6-sol"', '"upstream-chat"'));
  assert.equal(JSON.parse(body).model, "upstream-chat");
});

test("a rewritten body falls back to serialization when the key is escaped", () => {
  const original = '{"\\u006dodel":"upstream-chat","messages":[]}';
  const body = upstreamBody(
    new TextEncoder().encode(original),
    JSON.parse(original),
    "other",
    true,
  );
  assert.deepEqual(JSON.parse(body), { model: "other", messages: [] });
});

test("the model rewrite uses the last effective key when an escaped key shadows a literal", () => {
  const original = '{"model":"first","\\u006dodel":"alias","messages":[]}';
  const payload = JSON.parse(original);
  assert.equal(payload.model, "alias");
  const body = upstreamBody(
    new TextEncoder().encode(original),
    payload,
    "resolved",
    true,
    original,
  );
  assert.deepEqual(JSON.parse(body), { model: "resolved", messages: [] });
});

test("session identifiers use header, metadata, then search id precedence", () => {
  const headerRequest = new Request("https://gateway.example/v1/responses", {
    headers: { "session-id": " header-session ", "thread-id": "thread" },
  });
  assert.equal(
    sessionIdForInference(
      headerRequest,
      {
        model: "model",
        client_metadata: { session_id: "metadata" },
        id: "search",
      },
      "responses",
    ),
    "header-session",
  );
  assert.equal(
    sessionIdForInference(
      new Request("https://gateway.example/v1/responses", {
        headers: { "thread-id": "thread-only" },
      }),
      { model: "model", client_metadata: { session_id: " metadata " } },
      "responses",
    ),
    " metadata ",
  );
  assert.equal(
    sessionIdForInference(
      new Request("https://gateway.example/v1/alpha/search", {
        headers: { "thread-id": "thread-only" },
      }),
      { model: "model", id: "search-id" },
      "alpha/search",
    ),
    "search-id",
  );
  assert.equal(
    sessionIdForInference(
      new Request("https://gateway.example/v1/responses", {
        headers: { "thread-id": "thread-only" },
      }),
      { model: "model", id: "search-id" },
      "responses",
    ),
    undefined,
  );
});

test("session identifiers come from an Anthropic metadata user id", () => {
  const request = new Request("https://gateway.example/v1/messages", {
    headers: { "anthropic-version": "2023-06-01" },
  });
  // Claude Code sends the session inside metadata.user_id as a JSON string.
  assert.equal(
    sessionIdForInference(
      request,
      {
        model: "claude-opus-5",
        metadata: {
          user_id: JSON.stringify({
            device_id: "device-1",
            session_id: "claude-session",
          }),
        },
      },
      "messages",
    ),
    "claude-session",
  );
  // The object form is accepted as well.
  assert.equal(
    sessionIdForInference(
      request,
      {
        model: "claude-opus-5",
        metadata: { user_id: { session_id: "object-session" } },
      },
      "messages",
    ),
    "object-session",
  );
  // client_metadata still wins over the Anthropic metadata.
  assert.equal(
    sessionIdForInference(
      request,
      {
        model: "claude-opus-5",
        client_metadata: { session_id: "codex-session" },
        metadata: { user_id: JSON.stringify({ session_id: "claude-session" }) },
      },
      "messages",
    ),
    "codex-session",
  );
  for (const metadata of [
    undefined,
    {},
    { user_id: "not json" },
    { user_id: "[]" },
    { user_id: JSON.stringify({ device_id: "device-only" }) },
    { user_id: JSON.stringify({ session_id: "  " }) },
    { user_id: 42 },
  ]) {
    assert.equal(
      sessionIdForInference(request, { model: "m", metadata }, "messages"),
      undefined,
    );
  }
});

test("count_tokens binds to the same session as the matching message", () => {
  const payload = {
    model: "claude-opus-5",
    metadata: { user_id: JSON.stringify({ session_id: "shared-session" }) },
  };
  const request = new Request("https://gateway.example/v1/messages", {
    headers: { "anthropic-version": "2023-06-01" },
  });
  assert.equal(
    sessionIdForInference(request, payload, "messages"),
    sessionIdForInference(request, payload, "messages/count_tokens"),
  );
});

test("Responses bodies remain unchanged when image generation is routable", async () => {
  const fixture = inferenceFixture();
  fixture.config.providers[0].models.push("upstream-image-model");
  fixture.config.model_routes["gpt-image-2"] = {
    model: "upstream-image-model",
  };
  const originalBody =
    '{\n  "model": "model",\n  "input": "draw",\n  "tools": []\n}\n';
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    captured = {
      contentMd5: request.headers.get("content-md5"),
      digest: request.headers.get("digest"),
      contentDigest: request.headers.get("content-digest"),
      body: await request.text(),
    };
    return new Response(null, { status: 200 });
  };

  try {
    const response = await handleInference(
      new Request("https://gateway.example/v1/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-md5": "original-md5",
          digest: "original-digest",
          "content-digest": "original-content-digest",
        },
        body: originalBody,
      }),
      fixture.env,
      fixture.config,
      fixture.client,
      "responses",
    );
    assert.equal(response.status, 200);
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(captured, {
    contentMd5: "original-md5",
    digest: "original-digest",
    contentDigest: "original-content-digest",
    body: originalBody,
  });
});

test("Image API requests preserve the original JSON body when the model is unchanged", async () => {
  const originalFetch = globalThis.fetch;
  const fixture = inferenceFixture();
  const originalBody = '{\n  "model": "model",\n  "prompt": "draw a fox"\n}\n';
  let capturedBody;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    capturedBody = await request.text();
    return new Response(null, { status: 200 });
  };

  try {
    const response = await handleInference(
      new Request("https://gateway.example/v1/images/generations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: originalBody,
      }),
      fixture.env,
      fixture.config,
      fixture.client,
      "images/generations",
    );
    assert.equal(response.status, 200);
    assert.equal(capturedBody, originalBody);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Image API requests route gpt-image-2 through its model route", async () => {
  const originalFetch = globalThis.fetch;
  const fixture = inferenceFixture();
  fixture.config.providers[0].models = ["upstream-image-model"];
  fixture.config.model_routes = {
    "gpt-image-2": { model: "upstream-image-model" },
  };
  let capturedBody;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    capturedBody = JSON.parse(await request.text());
    return new Response(null, { status: 200 });
  };

  try {
    const response = await handleInference(
      new Request("https://gateway.example/v1/images/generations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-image-2", prompt: "draw a fox" }),
      }),
      fixture.env,
      fixture.config,
      fixture.client,
      "images/generations",
    );
    assert.equal(response.status, 200);
    assert.deepEqual(capturedBody, {
      model: "upstream-image-model",
      prompt: "draw a fox",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("model routes rewrite only the model and invalidate body digests", async () => {
  const fixture = inferenceFixture();
  fixture.config.providers[0].models = ["upstream-model"];
  fixture.config.model_routes = { "client-model": { model: "upstream-model" } };
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    captured = {
      contentMd5: request.headers.get("content-md5"),
      digest: request.headers.get("digest"),
      contentDigest: request.headers.get("content-digest"),
      contentEncoding: request.headers.get("content-encoding"),
      body: JSON.parse(await request.text()),
    };
    return new Response(null, { status: 200 });
  };

  try {
    const response = await handleInference(
      new Request("https://gateway.example/v1/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-md5": "stale-md5",
          digest: "stale-digest",
          "content-digest": "stale-content-digest",
          "content-encoding": "zstd",
        },
        body: zstdCompressSync(
          Buffer.from(
            JSON.stringify({ model: "client-model", input: "hello" }),
          ),
        ),
      }),
      fixture.env,
      fixture.config,
      fixture.client,
      "responses",
    );
    assert.equal(response.status, 200);
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(captured, {
    contentMd5: null,
    digest: null,
    contentDigest: null,
    contentEncoding: null,
    body: {
      model: "upstream-model",
      input: "hello",
    },
  });
});

test("a Claude Code conversation binds session affinity", async () => {
  const fixture = inferenceFixture();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 200 });

  try {
    await handleInference(
      new Request("https://gateway.example/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: "model",
          messages: [],
          metadata: {
            user_id: JSON.stringify({
              device_id: "device-1",
              session_id: "claude-session",
            }),
          },
        }),
      }),
      fixture.env,
      fixture.config,
      fixture.client,
      "messages",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Regression: sessionIdForInference only read the Codex client_metadata, so
  // every Anthropic request resolved no session and skipped affinity entirely.
  assert.equal(fixture.affinities.size, 1);
  const binding = [...fixture.affinities.values()][0];
  assert.equal(binding.provider_id, "primary");
  assert.equal(binding.credential_id, "primary-key");
});

test("forwarding removes proxy metadata and client credentials", () => {
  const request = new Request("https://gateway.example/v1/responses", {
    headers: {
      authorization: "Bearer client",
      cookie: "session=secret",
      forwarded: "for=127.0.0.1",
      "x-forwarded-for": "127.0.0.1",
      "x-real-ip": "198.51.100.99",
      "cf-connecting-ip": "203.0.113.7",
      "x-api-key": "client",
      "x-openai-actor-authorization": "cody",
      "x-oai-attestation": "device-attestation",
      "chatgpt-account-id": "account-id",
      "content-length": "10",
      "x-tenant": "tenant-a",
      "content-type": "application/json",
    },
  });
  const headers = forwardRequestHeaders(request, "upstream");
  assert.equal(headers.get("authorization"), "Bearer upstream");
  assert.equal(headers.get("cookie"), null);
  assert.equal(headers.get("forwarded"), null);
  assert.equal(headers.get("x-forwarded-for"), null);
  assert.equal(headers.get("x-real-ip"), null);
  assert.equal(headers.get("cf-connecting-ip"), null);
  assert.equal(headers.get("x-api-key"), null);
  assert.equal(headers.get("x-openai-actor-authorization"), null);
  assert.equal(headers.get("x-oai-attestation"), null);
  assert.equal(headers.get("chatgpt-account-id"), null);
  assert.equal(headers.get("content-length"), null);
  assert.equal(headers.get("x-tenant"), "tenant-a");
  assert.equal(headers.get("content-type"), "application/json");
});

test("Anthropic forwarding sends a bearer token and drops the client x-api-key", () => {
  const request = new Request("https://gateway.example/v1/messages", {
    headers: {
      "x-api-key": "client",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "messages-2025-04-14",
      "x-tenant": "tenant-a",
    },
  });
  const headers = forwardRequestHeaders(request, "upstream");
  assert.equal(headers.get("authorization"), "Bearer upstream");
  assert.equal(headers.get("x-api-key"), null);
  assert.equal(headers.get("anthropic-version"), "2023-06-01");
  assert.equal(headers.get("anthropic-beta"), "messages-2025-04-14");
  assert.equal(headers.get("x-tenant"), "tenant-a");
});

test("Anthropic bearer forwarding replaces the bearer token", () => {
  const request = new Request("https://gateway.example/v1/messages", {
    headers: {
      authorization: "Bearer client-oauth",
      "anthropic-version": "2023-06-01",
    },
  });
  const headers = forwardRequestHeaders(request, "upstream-oauth");
  assert.equal(headers.get("authorization"), "Bearer upstream-oauth");
  assert.equal(headers.get("x-api-key"), null);
});

test("anthropicErrorType maps statuses to the documented Anthropic types", () => {
  assert.equal(anthropicErrorType(400), "invalid_request_error");
  assert.equal(anthropicErrorType(401), "authentication_error");
  assert.equal(anthropicErrorType(403), "permission_error");
  assert.equal(anthropicErrorType(404), "not_found_error");
  assert.equal(anthropicErrorType(413), "request_too_large");
  assert.equal(anthropicErrorType(429), "rate_limit_error");
  assert.equal(anthropicErrorType(503), "overloaded_error");
  assert.equal(anthropicErrorType(529), "overloaded_error");
  // Statuses without a documented type fall back to api_error rather than an
  // invented one such as server_error.
  assert.equal(anthropicErrorType(500), "api_error");
  assert.equal(anthropicErrorType(502), "api_error");
});

test("apiError emits Anthropic types and keeps OpenAI codes", async () => {
  const anthropic = apiError("anthropic", 503, "cooling down", {
    type: "server_error",
    code: "provider_cooling_down",
    requestId: "req-1",
  });
  assert.equal(anthropic.status, 503);
  assert.deepEqual(await anthropic.json(), {
    type: "error",
    request_id: "req-1",
    error: { type: "overloaded_error", message: "cooling down" },
  });

  const openai = apiError("openai", 503, "cooling down", {
    type: "server_error",
    code: "provider_cooling_down",
    requestId: "req-1",
  });
  assert.deepEqual(await openai.json(), {
    error: {
      message: "cooling down",
      type: "server_error",
      param: null,
      code: "provider_cooling_down",
    },
  });
});

test("a Claude client catalog request still authenticates with a bearer token", () => {
  // Regression: /v1/models fans out to every allowed provider regardless of
  // protocol, so mirroring only the client's x-api-key left OpenAI-compatible
  // upstreams unauthenticated and cooled their key health down.
  const request = new Request("https://gateway.example/v1/models", {
    headers: {
      "x-api-key": "client",
      "anthropic-version": "2023-06-01",
      "user-agent": "claude-cli/2.1.246 (external, sdk-cli)",
    },
  });
  const headers = forwardRequestHeaders(request, "upstream-secret");
  assert.equal(headers.get("authorization"), "Bearer upstream-secret");
  assert.equal(headers.get("x-api-key"), null);
});

test("WebSocket forwarding strips Codex credentials and attestation", () => {
  const request = new Request("https://gateway.example/v1/responses", {
    headers: {
      "x-openai-actor-authorization": "cody",
      "x-oai-attestation": "device-attestation",
      "chatgpt-account-id": "account-id",
      "x-tenant": "tenant-a",
    },
  });
  const headers = forwardWebSocketHeaders(request, "upstream");
  assert.equal(headers.get("x-openai-actor-authorization"), null);
  assert.equal(headers.get("x-oai-attestation"), null);
  assert.equal(headers.get("chatgpt-account-id"), null);
  assert.equal(headers.get("x-tenant"), "tenant-a");
});

test("forwarding strips a client-supplied X-Real-IP", () => {
  const request = new Request("https://gateway.example/v1/responses", {
    headers: { "x-real-ip": "198.51.100.99" },
  });
  const headers = forwardRequestHeaders(request, "upstream");
  assert.equal(headers.get("x-real-ip"), null);
});

test("client API credentials are selected through the asynchronous secret comparison", async () => {
  const entries = [
    { id: "first-client", api_key: "first-key", providers: ["first"] },
    { id: "matching-client", api_key: "matching-key", providers: ["second"] },
  ];
  const match = await findClientApiKey(
    new Request("https://gateway.example", {
      headers: { authorization: "Bearer matching-key" },
    }),
    entries,
  );
  const missing = await findClientApiKey(
    new Request("https://gateway.example", {
      headers: { authorization: "Bearer missing-key" },
    }),
    entries,
  );

  assert.equal(match, entries[1]);
  assert.equal(missing, undefined);
});

test("client API credentials are selected from x-api-key as well as bearer tokens", async () => {
  const entries = [
    { id: "first-client", api_key: "first-key", providers: ["first"] },
    { id: "claude-client", api_key: "claude-key", providers: ["second"] },
  ];
  const match = await findClientApiKey(
    new Request("https://gateway.example/v1/messages", {
      headers: { "x-api-key": "claude-key" },
    }),
    entries,
  );
  assert.equal(match, entries[1]);
  assert.deepEqual(
    requestCredentialTokens(
      new Request("https://gateway.example/v1/messages", {
        headers: {
          authorization: "Bearer bearer-token",
          "x-api-key": "api-key-token",
        },
      }),
    ),
    ["bearer-token", "api-key-token"],
  );
});

test("HTTP and WebSocket authentication reuse configured digests across concurrent requests", async (t) => {
  const entries = Array.from({ length: 100 }, (_, index) => ({
    id: `client-${index}`,
    api_key: `configured-key-${index}`,
    providers: [],
  }));
  const digest = await clientApiKeyDigest(entries[0].api_key);
  const original = crypto.subtle.digest.bind(crypto.subtle);
  let hashes = 0;
  t.mock.method(crypto.subtle, "digest", (...args) => {
    hashes++;
    return original(...args);
  });
  const request = new Request("https://gateway.example", {
    headers: { authorization: `Bearer ${entries[0].api_key}` },
  });
  const matches = await Promise.all([
    findClientApiKey(request, entries),
    findClientApiKey(request, entries),
    findClientApiKeyByDigest(digest, entries),
  ]);
  assert.deepEqual(matches, [entries[0], entries[0], entries[0]]);
  assert.equal(hashes, entries.length + 2);
  hashes = 0;
  assert.equal(await findClientApiKey(request, entries), entries[0]);
  assert.equal(await findClientApiKeyByDigest(digest, entries), entries[0]);
  assert.equal(hashes, 1);
});

test("cached authentication respects key rotation, removal, ordering and snapshot replacement", async () => {
  const first = { id: "first", api_key: "old-key", providers: ["a"] };
  const second = { id: "second", api_key: "second-key", providers: ["b"] };
  const entries = [first, second];
  const request = (token) =>
    new Request("https://gateway.example", {
      headers: { authorization: `Bearer ${token}` },
    });
  const oldDigest = await clientApiKeyDigest(first.api_key);
  assert.equal(await findClientApiKey(request("old-key"), entries), first);
  first.api_key = "new-key";
  assert.equal(await findClientApiKeyByDigest(oldDigest, entries), undefined);
  assert.equal(await findClientApiKey(request("old-key"), entries), undefined);
  assert.equal(await findClientApiKey(request("new-key"), entries), first);
  entries.reverse();
  assert.equal(await findClientApiKey(request("new-key"), entries), first);
  entries.pop();
  assert.equal(await findClientApiKey(request("new-key"), entries), undefined);
  const replacement = [{ ...second, providers: ["new-provider"] }];
  assert.equal(
    await findClientApiKey(request("second-key"), replacement),
    replacement[0],
  );
  const both = new Request("https://gateway.example", {
    headers: { authorization: "Bearer old-key", "x-api-key": "second-key" },
  });
  assert.equal(
    await findClientApiKey(both, [second, { ...first, api_key: "old-key" }]),
    second,
  );
});

test("digest preparation failures fail closed and do not poison later authentication", async (t) => {
  const entries = [{ id: "client", api_key: "key", providers: [] }];
  const digest = await clientApiKeyDigest("key");
  const original = crypto.subtle.digest.bind(crypto.subtle);
  let fail = true;
  t.mock.method(crypto.subtle, "digest", (...args) => {
    if (fail) return Promise.reject(new Error("digest unavailable"));
    return original(...args);
  });
  await assert.rejects(
    findClientApiKeyByDigest(digest, entries),
    /digest unavailable/,
  );
  fail = false;
  assert.equal(await findClientApiKeyByDigest(digest, entries), entries[0]);
});

test("rotation during digest preparation cannot authenticate the revoked key", async (t) => {
  const entries = [{ id: "client", api_key: "old-key", providers: [] }];
  const digest = await clientApiKeyDigest("old-key");
  const original = crypto.subtle.digest.bind(crypto.subtle);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.mock.method(crypto.subtle, "digest", async (...args) => {
    started.resolve();
    await release.promise;
    return original(...args);
  });
  const pending = findClientApiKeyByDigest(digest, entries);
  await started.promise;
  entries[0].api_key = "new-key";
  release.resolve();
  assert.equal(await pending, undefined);
  assert.equal(
    await findClientApiKeyByDigest(
      await clientApiKeyDigest("new-key"),
      entries,
    ),
    entries[0],
  );
});

test("inference HTTP health only records 400 and 503 responses", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const [status, expectedFailures] of [
      [400, 1],
      [503, 1],
      [429, 0],
      [500, 0],
    ]) {
      const fixture = inferenceFixture();
      globalThis.fetch = async () => new Response(null, { status });
      const response = await handleInference(
        inferenceRequest(),
        fixture.env,
        fixture.config,
        fixture.client,
        "responses",
        "health-test",
        undefined,
        { wait: async () => {} },
      );
      assert.equal(response.status, status);
      assert.equal(fixture.calls.failure, expectedFailures);
      assert.equal(fixture.calls.keyFailure, 0);
      assert.equal(fixture.calls.success, 0);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("inference immediately cools the selected key on HTTP 402 or 403", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const status of [402, 403]) {
      const fixture = inferenceFixture();
      globalThis.fetch = async () => new Response(null, { status });
      const response = await handleInference(
        inferenceRequest(),
        fixture.env,
        fixture.config,
        fixture.client,
        "responses",
        `key-health-${status}`,
      );
      assert.equal(response.status, status);
      assert.equal(fixture.calls.keyFailure, 1);
      assert.equal(fixture.calls.failure, 0);
      assert.equal(fixture.calls.success, 0);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Anthropic inference cools the key on 401 and records provider failure on 529", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const [status, expectedCredentialFailures, expectedFailures] of [
      [401, 1, 0],
      [529, 0, 1],
    ]) {
      const fixture = inferenceFixture();
      globalThis.fetch = async () => new Response(null, { status });
      const response = await handleInference(
        new Request("https://gateway.example/v1/messages", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": "client",
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({ model: "model", messages: [] }),
        }),
        fixture.env,
        fixture.config,
        fixture.client,
        "messages",
        `anthropic-health-${status}`,
      );
      assert.equal(response.status, status);
      assert.equal(fixture.calls.keyFailure, expectedCredentialFailures);
      assert.equal(fixture.calls.failure, expectedFailures);
      assert.equal(fixture.calls.success, 0);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("health classification follows the request dialect, not the endpoint host", async () => {
  // One provider may serve both dialects, so the dialect comes from the request.
  // 500 is an Anthropic provider failure but not an OpenAI one; 400 is the
  // reverse. The same provider config is used for both rows.
  const originalFetch = globalThis.fetch;
  try {
    for (const [path, upstreamPath, status, expectedFailures] of [
      ["/v1/messages", "messages", 500, 1],
      ["/v1/messages", "messages", 400, 0],
      ["/v1/responses", "responses", 500, 0],
      ["/v1/responses", "responses", 400, 1],
    ]) {
      const fixture = inferenceFixture();
      globalThis.fetch = async () => new Response(null, { status });
      const body =
        upstreamPath === "messages"
          ? { model: "model", messages: [] }
          : { model: "model", input: "hello" };
      const response = await handleInference(
        new Request(`https://gateway.example${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        fixture.env,
        fixture.config,
        fixture.client,
        upstreamPath,
        `dialect-${upstreamPath}-${status}`,
      );
      assert.equal(response.status, status);
      assert.equal(
        fixture.calls.failure,
        expectedFailures,
        `${upstreamPath} returning ${status}`,
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("inference uses the selected key's proxy override and never bypasses a failed proxy", async () => {
  const originalFetch = globalThis.fetch;
  let directCalls = 0;
  globalThis.fetch = async () => {
    directCalls += 1;
    return new Response("direct");
  };
  try {
    for (const override of [undefined, null, "key-group"]) {
      const fixture = inferenceFixture({ status_codes: [503], delays_ms: [0] });
      fixture.config.proxy_groups = ["provider-group", "key-group"].map(
        (id) => ({ id, strategy: "random", proxies: [] }),
      );
      fixture.config.providers[0].proxy_group = "provider-group";
      fixture.config.providers[0].credentials[0].proxy_group = override;
      fixture.config.providers[0].credentials[1].proxy_group = null;
      const response = await handleInference(
        inferenceRequest(),
        fixture.env,
        fixture.config,
        fixture.client,
        "responses",
      );
      assert.equal(response.status, override === null ? 200 : 503);
      assert.equal(fixture.calls.failure, 0);
    }
    assert.equal(directCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Connection-nominated headers are removed from HTTP and WebSocket forwarding", () => {
  const request = new Request("https://gateway.example/", {
    headers: {
      connection: "keep-alive, x-hop",
      "x-hop": "strip",
      "x-app": "keep",
    },
  });
  for (const forward of [forwardRequestHeaders, forwardWebSocketHeaders]) {
    const headers = forward(request, "upstream-key");
    assert.equal(headers.has("x-hop"), false);
    assert.equal(headers.get("x-app"), "keep");
    assert.equal(headers.get("authorization"), "Bearer upstream-key");
  }
});

test("a retrying 403 cools the key even when the same-key retry succeeds", async () => {
  const fixture = inferenceFixture({ status_codes: [403], delays_ms: [0] });
  const originalFetch = globalThis.fetch;
  const authorizations = [];
  let attempts = 0;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    authorizations.push(request.headers.get("authorization"));
    attempts += 1;
    return new Response(null, { status: attempts === 1 ? 403 : 200 });
  };

  try {
    const response = await handleInference(
      inferenceRequest(),
      fixture.env,
      fixture.config,
      fixture.client,
      "responses",
      "retry-key-cooldown",
      undefined,
      { wait: async () => {} },
    );
    assert.equal(response.status, 200);
    assert.deepEqual(authorizations, [
      "Bearer provider-secret-key",
      "Bearer provider-secret-key",
    ]);
    assert.equal(fixture.calls.keyFailure, 1);
    assert.equal(fixture.calls.success, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a cooled key affects only the next request, which may select another key", async () => {
  const fixture = inferenceFixture();
  const originalFetch = globalThis.fetch;
  const authorizations = [];
  let attempts = 0;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    authorizations.push(request.headers.get("authorization"));
    attempts += 1;
    return new Response(null, { status: attempts === 1 ? 403 : 200 });
  };

  try {
    const first = await handleInference(
      inferenceRequest(),
      fixture.env,
      fixture.config,
      fixture.client,
      "responses",
    );
    const second = await handleInference(
      inferenceRequest(),
      fixture.env,
      fixture.config,
      fixture.client,
      "responses",
    );
    assert.equal(first.status, 403);
    assert.equal(second.status, 200);
    assert.deepEqual(authorizations, [
      "Bearer provider-secret-key",
      "Bearer provider-backup-key",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("inference retries configured HTTP statuses with the same request", async () => {
  const retry = {
    status_codes: [429],
    delays_ms: [250, 500, 1_000],
  };
  const fixture = inferenceFixture(retry);
  const originalFetch = globalThis.fetch;
  const waits = [];
  const requests = [];
  let attempts = 0;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requests.push({
      url: request.url,
      method: request.method,
      authorization: request.headers.get("authorization"),
      body: await request.text(),
    });
    attempts += 1;
    return attempts < 4
      ? new Response(`rate limited ${attempts}`, { status: 429 })
      : new Response("event: response.completed\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
  };

  try {
    const response = await handleInference(
      inferenceRequest(),
      fixture.env,
      fixture.config,
      fixture.client,
      "responses",
      "retry-test",
      undefined,
      { wait: async (delayMs) => waits.push(delayMs) },
    );

    assert.equal(response.status, 200);
    assert.equal(await response.text(), "event: response.completed\n\n");
    assert.deepEqual(waits, retry.delays_ms);
    assert.equal(requests.length, 4);
    assert(
      requests.every(
        (request) => request.url === "https://primary.example/v1/responses",
      ),
    );
    assert(requests.every((request) => request.method === "POST"));
    assert(
      requests.every(
        (request) => request.authorization === "Bearer provider-secret-key",
      ),
    );
    const expectedBody = JSON.stringify({ model: "model", input: "hello" });
    assert(requests.every((request) => request.body === expectedBody));
    assert.equal(fixture.calls.failure, 0);
    assert.equal(fixture.calls.success, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("inference retries HTTP 200 stream errors and meters only the final outcome", async () => {
  const fixture = inferenceFixture({
    status_codes: [],
    error_codes: ["rate_limit_exceeded"],
    delays_ms: [0],
  });
  const events = [];
  const meter = new RequestMeter({
    requestId: "stream-retry",
    endpoint: "responses",
    method: "POST",
    protocol: "openai",
    sink: { send: async (event) => events.push(event) },
  });
  meter.configure(fixture.config);
  meter.authenticate(fixture.client.id);
  const requests = [];
  const finalBody =
    'data: {"type":"response.completed","response":{"id":"resp_success","model":"model","status":"completed","usage":{"input_tokens":20,"output_tokens":5}}}\n\n';
  const emptyReasoning = { type: "reasoning", id: "rs_empty", summary: [] };
  const limitedBody = [
    {
      type: "response.created",
      response: { status: "in_progress", output: null },
    },
    { type: "response.in_progress", response: { status: "in_progress" } },
    { type: "response.output_item.added", item: emptyReasoning },
    {
      type: "response.reasoning_summary_part.added",
      part: { type: "summary_text", text: "" },
    },
    {
      type: "response.failed",
      response: {
        id: "resp_failed",
        status: "failed",
        output: [emptyReasoning],
        error: { code: "rate_limit_exceeded" },
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    },
  ]
    .map((payload) => `data: ${JSON.stringify(payload)}\n\n`)
    .join("");
  const response = await handleInference(
    inferenceRequest(),
    fixture.env,
    fixture.config,
    fixture.client,
    "responses",
    "stream-retry",
    undefined,
    {
      send: async (upstream) => {
        requests.push({
          authorization: upstream.headers.get("authorization"),
          url: upstream.url,
          body: await upstream.text(),
        });
        return new Response(requests.length === 1 ? limitedBody : finalBody, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    },
    undefined,
    meter,
  );
  assert.equal(await meter.response(response).text(), finalBody);
  await meter.drain();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(requests[0].authorization, "Bearer provider-secret-key");
  const finished = events.at(-1);
  assert.equal(finished.outcome, "success");
  assert.equal(finished.diagnostic_code, null);
  assert.equal(finished.response_id, "resp_success");
  assert.deepEqual(
    finished.attempts.map((attempt) => attempt.status),
    [200, 200],
  );
  assert.equal(finished.attempts[0].retry_delay_ms, 0);
  assert.equal(finished.attempts[0].usage.tokens.input_tokens, 10);
  assert.deepEqual(fixture.calls, { failure: 0, keyFailure: 0, success: 1 });
});

test("inference uses the next configured key only after a manual configuration change", async () => {
  const fixture = inferenceFixture();
  fixture.config.providers[0].credentials[0].disabled = true;
  const originalFetch = globalThis.fetch;
  let authorization;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    authorization = request.headers.get("authorization");
    return new Response(null, { status: 200 });
  };

  try {
    const response = await handleInference(
      inferenceRequest(),
      fixture.env,
      fixture.config,
      fixture.client,
      "responses",
    );
    assert.equal(response.status, 200);
    assert.equal(authorization, "Bearer provider-backup-key");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("inference does not fall back to another key after an upstream response", async () => {
  const fixture = inferenceFixture();
  const originalFetch = globalThis.fetch;
  const authorizations = [];
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    authorizations.push(request.headers.get("authorization"));
    return new Response(null, { status: 503 });
  };

  try {
    const response = await handleInference(
      inferenceRequest(),
      fixture.env,
      fixture.config,
      fixture.client,
      "responses",
    );
    assert.equal(response.status, 503);
    assert.deepEqual(authorizations, ["Bearer provider-secret-key"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("inference does not retry HTTP 429 when the provider has no retry policy", async () => {
  const fixture = inferenceFixture();
  const originalFetch = globalThis.fetch;
  const waits = [];
  let attempts = 0;
  const upstreamResponse = new Response("rate limited", { status: 429 });
  globalThis.fetch = async () => {
    attempts += 1;
    return upstreamResponse;
  };

  try {
    const response = await handleInference(
      inferenceRequest(),
      fixture.env,
      fixture.config,
      fixture.client,
      "responses",
      "no-retry-test",
      undefined,
      { wait: async (delayMs) => waits.push(delayMs) },
    );

    assert.equal(response, upstreamResponse);
    assert.equal(attempts, 1);
    assert.deepEqual(waits, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("inference can retry a different status for a different provider policy", async () => {
  const retry = {
    status_codes: [503],
    delays_ms: [100, 300],
  };
  const fixture = inferenceFixture(retry);
  const originalFetch = globalThis.fetch;
  const waits = [];
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts += 1;
    return new Response(null, { status: attempts < 3 ? 503 : 200 });
  };

  try {
    const response = await handleInference(
      inferenceRequest(),
      fixture.env,
      fixture.config,
      fixture.client,
      "responses",
      "custom-retry-test",
      undefined,
      { wait: async (delayMs) => waits.push(delayMs) },
    );

    assert.equal(response.status, 200);
    assert.equal(attempts, 3);
    assert.deepEqual(waits, retry.delays_ms);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("inference returns the final HTTP 429 unchanged after exhausting retries", async () => {
  const retry = {
    status_codes: [429],
    delays_ms: [250, 500, 1_000],
  };
  const fixture = inferenceFixture(retry);
  const originalFetch = globalThis.fetch;
  const waits = [];
  let attempts = 0;
  let cancelledBodies = 0;
  const finalResponse = new Response('{"error":"still rate limited"}', {
    status: 429,
    headers: {
      "content-type": "application/json",
      "retry-after": "9",
      "x-upstream-marker": "final",
    },
  });
  globalThis.fetch = async () => {
    attempts += 1;
    if (attempts === 4) {
      return finalResponse;
    }
    return new Response(
      new ReadableStream({
        cancel() {
          cancelledBodies += 1;
        },
      }),
      { status: 429 },
    );
  };

  try {
    const response = await handleInference(
      inferenceRequest(),
      fixture.env,
      fixture.config,
      fixture.client,
      "responses",
      "retry-exhausted-test",
      undefined,
      { wait: async (delayMs) => waits.push(delayMs) },
    );

    assert.equal(response, finalResponse);
    assert.equal(attempts, 4);
    assert.equal(cancelledBodies, 3);
    assert.deepEqual(waits, retry.delays_ms);
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "9");
    assert.equal(response.headers.get("x-upstream-marker"), "final");
    assert.equal(await response.text(), '{"error":"still rate limited"}');
    assert.equal(fixture.calls.failure, 0);
    assert.equal(fixture.calls.success, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("inference network exceptions continue to record a health failure", async () => {
  const fixture = inferenceFixture();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("network unavailable");
  };

  try {
    const response = await handleInference(
      inferenceRequest(),
      fixture.env,
      fixture.config,
      fixture.client,
      "responses",
    );
    assert.equal(response.status, 502);
    assert.equal(fixture.calls.failure, 1);
    assert.equal(fixture.calls.success, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

for (const protocol of ["openai", "anthropic"]) {
  test(
    `${protocol} inference cancellation preserves health and records a cancelled request`,
    { timeout: 1000 },
    async () => {
      const fixture = inferenceFixture();
      const controller = new AbortController();
      const started = Promise.withResolvers();
      const events = [];
      const meter = new RequestMeter({
        requestId: "cancelled-request",
        endpoint: "responses",
        method: "POST",
        protocol,
        sink: { send: async (event) => events.push(event) },
      });
      meter.configure(fixture.config);
      meter.authenticate(fixture.client.id);
      const request = new Request(inferenceRequest(), {
        signal: controller.signal,
        ...(protocol === "anthropic"
          ? { headers: { "anthropic-version": "2023-06-01" } }
          : {}),
      });
      const operation = handleInference(
        request,
        fixture.env,
        fixture.config,
        fixture.client,
        "responses",
        "cancelled-request",
        undefined,
        {
          send(upstream) {
            return new Promise((_, reject) => {
              upstream.signal.addEventListener(
                "abort",
                () => reject(upstream.signal.reason),
                { once: true },
              );
              started.resolve(upstream.signal);
            });
          },
        },
        undefined,
        meter,
      );
      const signal = await started.promise;
      controller.abort();
      const response = await operation;
      assert.equal(signal.aborted, true);
      assert.equal(response.status, 499);
      const body = await meter.response(response).json();
      assert.equal(
        body.error.type,
        protocol === "anthropic" ? "api_error" : "invalid_request_error",
      );
      assert.equal(
        body.error.code,
        protocol === "openai" ? "request_cancelled" : undefined,
      );
      await meter.drain();
      assert.deepEqual(fixture.calls, {
        failure: 0,
        keyFailure: 0,
        success: 0,
      });
      assert.equal(events.at(-1).outcome, "cancelled");
      assert.equal(events.at(-1).diagnostic_code, "request_cancelled");
    },
  );
}

test(
  "cancelling during the configured retry delay stops promptly without another attempt",
  { timeout: 1000 },
  async () => {
    const controller = new AbortController();
    let sends = 0;
    const operation = fetchWithConfiguredRetries(
      () =>
        new Request("https://upstream.test/", { signal: controller.signal }),
      { status_codes: [429], delays_ms: [10_000] },
      {
        send: async () => {
          sends += 1;
          return new Response(null, { status: 429 });
        },
      },
    );
    // Let the first attempt and body discard finish before cancelling the delay.
    await setImmediate();
    controller.abort();
    const result = await operation;
    assert.equal(sends, 1);
    assert.equal(result.response, undefined);
    assert.equal(result.attempts.length, 1);
    assert.equal(result.attempts[0].retry_delay_ms, 10_000);
    assert.equal(result.error.name, "AbortError");
  },
);

test("metering records routing, retries, pricing and failures without a request logger", async () => {
  const fixture = inferenceFixture({ status_codes: [503], delays_ms: [0] });
  fixture.config.model_routes = { alias: { model: "model" } };
  fixture.config.revision = 4;
  fixture.config.providers[0].model_settings = {
    model: { context_window: 200000 },
  };
  fixture.config.model_prices = [
    {
      provider_id: "primary",
      model: "model",
      version_id: "0f5f1a92-6d63-4879-921a-9c83eaa7d054",

      pricing: {
        currency: "USD",
        tiers: [
          {
            up_to_input_tokens: null,
            input: "1",
            output: "2",
            cache_read: "0",
            cache_write: "0",
          },
        ],
      },
    },
  ];
  const events = [];
  const meter = new RequestMeter({
    requestId: "without-log",
    endpoint: "responses",
    method: "POST",
    protocol: "openai",
    sink: { send: async (event) => events.push(event) },
  });
  meter.configure(fixture.config);
  meter.authenticate(fixture.client.id);
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts++;
    return Response.json(
      {
        usage: {
          input_tokens: 100,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
          output_tokens: 10,
        },
      },
      { status: 503 },
    );
  };
  try {
    const upstream = await handleInference(
      new Request("https://gateway.example/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "alias" }),
      }),
      fixture.env,
      fixture.config,
      fixture.client,
      "responses",
      "without-log",
      undefined,
      {},
      undefined,
      meter,
    );
    await meter.response(upstream).text();
    await meter.drain();
    const event = events.at(-1);
    assert.equal(attempts, 2);
    assert.equal(event.requested_model, "alias");
    assert.equal(event.model, "model");
    assert.equal(event.provider_id, "primary");
    assert.equal(event.credential_id, "primary-key");
    assert.equal(event.attempts.length, 2);
    assert.equal(event.diagnostic_code, "upstream_error");
    assert.equal(
      event.billing.price_version,
      "0f5f1a92-6d63-4879-921a-9c83eaa7d054",
    );
    assert.equal(event.context_window, 200000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

async function captureUpstreamModel(fixture, request) {
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (input, init) => {
    const upstream =
      input instanceof Request ? input : new Request(input, init);
    captured = {
      digest: upstream.headers.get("digest"),
      beta: upstream.headers.get("anthropic-beta"),
      body: JSON.parse(await upstream.text()),
    };
    return new Response(null, { status: 200 });
  };
  try {
    const response = await handleInference(
      request,
      fixture.env,
      fixture.config,
      fixture.client,
      new URL(request.url).pathname.replace(/^\/v1\//, ""),
    );
    assert.equal(response.status, 200);
  } finally {
    globalThis.fetch = originalFetch;
  }
  return captured;
}

function anthropicRequest(model, headers = {}) {
  return new Request("https://gateway.example/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      digest: "stale-digest",
      ...headers,
    },
    body: JSON.stringify({ model, max_tokens: 8, messages: [] }),
  });
}

test("anthropic_1m_context merges the 1M beta into Anthropic-dialect requests", async () => {
  const fixture = inferenceFixture();
  fixture.config.providers[0].anthropic_1m_context = true;
  fixture.config.providers[0].models = ["claude-opus-5"];
  const captured = await captureUpstreamModel(
    fixture,
    anthropicRequest("claude-opus-5"),
  );
  // The model name is never rewritten: `[1m]` is a Claude Code client
  // convention, and the upstream only understands the beta header.
  assert.equal(captured.body.model, "claude-opus-5");
  assert.equal(captured.beta, "context-1m-2025-08-07");
  // The body is untouched, so the client's digest stays valid.
  assert.equal(captured.digest, "stale-digest");
});

test("anthropic_1m_context leaves OpenAI-dialect requests untouched", async () => {
  const fixture = inferenceFixture();
  fixture.config.providers[0].anthropic_1m_context = true;
  const captured = await captureUpstreamModel(
    fixture,
    new Request("https://gateway.example/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", digest: "keep" },
      body: JSON.stringify({ model: "model", input: "hello" }),
    }),
  );
  assert.equal(captured.body.model, "model");
  assert.equal(captured.beta, null);
  assert.equal(captured.digest, "keep");
});

test("anthropic_1m_context keeps Claude Code's betas and does not duplicate the 1M beta", async () => {
  const fixture = inferenceFixture();
  fixture.config.providers[0].anthropic_1m_context = true;
  fixture.config.providers[0].models = ["claude-opus-5"];
  const already = await captureUpstreamModel(
    fixture,
    anthropicRequest("claude-opus-5", {
      "anthropic-beta": "claude-code-20250219,context-1m-2025-08-07",
    }),
  );
  assert.equal(already.beta, "claude-code-20250219,context-1m-2025-08-07");
  const merged = await captureUpstreamModel(
    fixture,
    anthropicRequest("claude-opus-5", {
      "anthropic-beta": "claude-code-20250219",
    }),
  );
  assert.equal(merged.beta, "claude-code-20250219,context-1m-2025-08-07");
});

test("anthropic_1m_context applies after model routes resolve the upstream model", async () => {
  const fixture = inferenceFixture();
  fixture.config.providers[0].anthropic_1m_context = true;
  fixture.config.providers[0].models = ["claude-opus-5"];
  fixture.config.model_routes = { "client-alias": { model: "claude-opus-5" } };
  const captured = await captureUpstreamModel(
    fixture,
    anthropicRequest("client-alias"),
  );
  assert.equal(captured.body.model, "claude-opus-5");
  assert.equal(captured.beta, "context-1m-2025-08-07");
});

test("Anthropic-dialect requests stay unchanged when anthropic_1m_context is off", async () => {
  const fixture = inferenceFixture();
  fixture.config.providers[0].models = ["claude-opus-5"];
  const captured = await captureUpstreamModel(
    fixture,
    anthropicRequest("claude-opus-5"),
  );
  assert.equal(captured.body.model, "claude-opus-5");
  assert.equal(captured.beta, null);
  assert.equal(captured.digest, "stale-digest");
});

const CLAUDE_CODE_ATTRIBUTION =
  "x-anthropic-billing-header: cc_version=2.1.278.b3a; cc_entrypoint=cli;";
const CLAUDE_CODE_PREFIX =
  "You are a Claude agent, built on Anthropic's Claude Agent SDK.";
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function claudeCodeUserId(sessionId) {
  return JSON.stringify({
    device_id: "device-1",
    account_uuid: "",
    session_id: sessionId,
  });
}

function messagesRequest(body, headers = {}) {
  return new Request("https://gateway.example/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      digest: "stale-digest",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

/** A request shaped like Claude Code's main loop for the given conversation. */
function claudeCodeMainLoopRequest(sessionId) {
  return messagesRequest({
    model: "claude-opus-5",
    max_tokens: 8,
    system: [
      { type: "text", text: CLAUDE_CODE_ATTRIBUTION },
      {
        type: "text",
        text: CLAUDE_CODE_PREFIX,
        cache_control: { type: "ephemeral" },
      },
      { type: "text", text: "Main loop instructions." },
    ],
    tools: [
      { name: "Bash", description: "run", input_schema: { type: "object" } },
      { name: "Read", description: "read", input_schema: { type: "object" } },
      { name: "Edit", description: "edit", input_schema: { type: "object" } },
    ],
    metadata: { user_id: claudeCodeUserId(sessionId) },
    messages: [{ role: "user", content: "hello" }],
  });
}

/** Claude Code's permission classifier: its own attribution block, no prefix, no tools. */
function claudeCodeClassifierRequest(sessionId, extra = {}) {
  return messagesRequest({
    model: "claude-opus-5",
    max_tokens: 64,
    system: [
      { type: "text", text: CLAUDE_CODE_ATTRIBUTION },
      { type: "text", text: "You are a permission classifier." },
    ],
    temperature: 0,
    thinking: { type: "disabled" },
    metadata: { user_id: claudeCodeUserId(sessionId) },
    messages: [{ role: "user", content: "Should `ls` be allowed?" }],
    ...extra,
  });
}

async function captureUpstream(fixture, request) {
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (input, init) => {
    const upstream =
      input instanceof Request ? input : new Request(input, init);
    captured = {
      digest: upstream.headers.get("digest"),
      body: JSON.parse(await upstream.text()),
    };
    return new Response(null, { status: 200 });
  };
  try {
    const response = await handleInference(
      request,
      fixture.env,
      fixture.config,
      fixture.client,
      "messages",
    );
    assert.equal(response.status, 200);
  } finally {
    globalThis.fetch = originalFetch;
  }
  return captured;
}

function emulationFixture() {
  const fixture = inferenceFixture();
  fixture.config.providers[0].emulate_claude_code = true;
  fixture.config.providers[0].models = ["claude-opus-5"];
  return fixture;
}

const SESSION = "0f5a2b1c-3d4e-4f60-8a7b-9c0d1e2f3a4b";

test("emulate_claude_code forwards Claude Code's own requests byte for byte", async () => {
  const captured = await captureUpstream(
    emulationFixture(),
    claudeCodeMainLoopRequest(SESSION),
  );
  assert.equal(captured.digest, "stale-digest");
  assert.deepEqual(
    captured.body.system.map((block) => block.text),
    [CLAUDE_CODE_ATTRIBUTION, CLAUDE_CODE_PREFIX, "Main loop instructions."],
  );
  assert.deepEqual(captured.body.metadata, {
    user_id: claudeCodeUserId(SESSION),
  });
  assert.equal(captured.body.tools.length, 3);
  assert.equal(captured.body.tool_choice, undefined);
});

test("emulate_claude_code reshapes a permission classifier request just enough", async () => {
  const captured = await captureUpstream(
    emulationFixture(),
    claudeCodeClassifierRequest(SESSION),
  );
  // The body changed, so the client's digest no longer applies.
  assert.equal(captured.digest, null);
  assert.deepEqual(captured.body.system, [
    { type: "text", text: CLAUDE_CODE_ATTRIBUTION },
    {
      type: "text",
      text: "You are Claude Code, Anthropic's official CLI for Claude.",
    },
    { type: "text", text: "You are a permission classifier." },
  ]);
  // The request already names its device and conversation.
  assert.deepEqual(captured.body.metadata, {
    user_id: claudeCodeUserId(SESSION),
  });
  assert.deepEqual(
    captured.body.tools.map((tool) => tool.name),
    ["Bash", "Read", "Edit", "Write", "Glob", "Grep"],
  );
  assert.deepEqual(captured.body.tool_choice, { type: "none" });
  // Everything else survives, including the model rewrite target.
  assert.equal(captured.body.model, "claude-opus-5");
  assert.equal(captured.body.temperature, 0);
  assert.deepEqual(captured.body.thinking, { type: "disabled" });
  assert.deepEqual(captured.body.messages, [
    { role: "user", content: "Should `ls` be allowed?" },
  ]);
});

test("emulate_claude_code presents a connection test as a stable synthetic conversation", async () => {
  const fixture = emulationFixture();
  const probe = () =>
    messagesRequest({
      model: "claude-opus-5",
      max_tokens: 1,
      messages: [{ role: "user", content: "." }],
    });
  const first = await captureUpstream(fixture, probe());
  assert.deepEqual(first.body.system, [
    {
      type: "text",
      text: "You are Claude Code, Anthropic's official CLI for Claude.",
    },
  ]);
  const user = JSON.parse(first.body.metadata.user_id);
  assert.deepEqual(Object.keys(user), [
    "device_id",
    "account_uuid",
    "session_id",
  ]);
  assert.match(user.device_id, /^[0-9a-f]{64}$/);
  assert.equal(user.account_uuid, "");
  assert.match(user.session_id, UUID);
  assert.deepEqual(
    first.body.tools.map((tool) => tool.name),
    ["Bash", "Read", "Edit", "Write", "Glob", "Grep"],
  );
  assert.deepEqual(first.body.tool_choice, { type: "none" });
  assert.equal(first.body.max_tokens, 1);
  // The same client is always the same device and conversation.
  const second = await captureUpstream(fixture, probe());
  assert.equal(second.body.metadata.user_id, first.body.metadata.user_id);
  // A UUID session named in the header is kept as the conversation.
  const headed = await captureUpstream(
    fixture,
    messagesRequest(
      { model: "claude-opus-5", max_tokens: 1, messages: [] },
      { "session-id": SESSION },
    ),
  );
  assert.equal(JSON.parse(headed.body.metadata.user_id).session_id, SESSION);
  assert.equal(
    JSON.parse(headed.body.metadata.user_id).device_id,
    user.device_id,
  );
});

test("emulate_claude_code keeps a request's own tools and tool choice", async () => {
  const captured = await captureUpstream(
    emulationFixture(),
    claudeCodeClassifierRequest(SESSION, {
      tools: [
        { name: "my_tool", description: "x", input_schema: { type: "object" } },
      ],
      tool_choice: { type: "auto" },
    }),
  );
  assert.deepEqual(
    captured.body.tools.map((tool) => tool.name),
    ["my_tool", "Bash", "Read", "Edit", "Write", "Glob", "Grep"],
  );
  assert.deepEqual(captured.body.tool_choice, { type: "auto" });
});

test("emulate_claude_code leaves other dialects, endpoints and providers alone", async () => {
  const fixture = emulationFixture();
  fixture.config.providers[0].models = ["claude-opus-5", "model"];
  const openai = await captureUpstreamModel(
    fixture,
    new Request("https://gateway.example/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", digest: "keep" },
      body: JSON.stringify({ model: "model", input: "hello" }),
    }),
  );
  assert.equal(openai.digest, "keep");
  assert.deepEqual(openai.body, { model: "model", input: "hello" });
  const disabled = inferenceFixture();
  disabled.config.providers[0].models = ["claude-opus-5"];
  const untouched = await captureUpstream(
    disabled,
    claudeCodeClassifierRequest(SESSION),
  );
  assert.equal(untouched.digest, "stale-digest");
  assert.equal(untouched.body.tools, undefined);
  assert.equal(untouched.body.system.length, 2);
});

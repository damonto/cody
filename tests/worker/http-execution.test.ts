import { setTestConfiguration } from "../helpers/worker-configuration.ts";
import { env } from "cloudflare:workers";
import {
  applyD1Migrations,
  createExecutionContext,
  waitOnExecutionContext,
  runInDurableObject,
  type D1Migration,
} from "cloudflare:test";
import { beforeAll, beforeEach, afterEach, expect, test, vi } from "vitest";
import worker from "../../src/worker.ts";
import { MAX_WORKER_REQUEST_BODY_BYTES } from "../../src/shared/payload-limits.ts";
import { zstdCompressSync } from "node:zlib";
import type { HttpExecution } from "../../src/platform/cloudflare/http-execution.ts";
import { RequestMeter } from "../../src/telemetry/meter.ts";
import {
  BackgroundResponse,
  UsageOutbox,
} from "../../src/platform/cloudflare/objects.ts";
import {
  requestDetail,
  expirePendingRequests,
} from "../../src/reporting/store.ts";
import type { UsageEvent } from "../../src/telemetry/types.ts";
import {
  parseConfig,
  loadConfig,
  clearConfigCacheForTests,
} from "../../src/config/store.ts";
import {
  httpExecutionEndpoint,
  INFERENCE_PATHS,
  inferenceAliases,
} from "../../src/gateway/protocol.ts";

beforeAll(async () => {
  const bindings = env as Env & { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.CODY_DB, bindings.TEST_MIGRATIONS);
});
beforeEach(async () => {
  clearConfigCacheForTests();
  await setTestConfiguration(
    env.CODY_DB,
    "gateway-config",
    JSON.stringify(
      parseConfig({
        providers: [
          {
            type: "ai_gateway",
            id: "primary",
            base_url: "https://upstream.test/v1",
            models: ["model"],
            priority: 100,
            disabled: false,
            credentials: [
              {
                id: "key",
                priority: 100,
                disabled: false,
                auth: { type: "api_key", api_key: "upstream-secret" },
              },
            ],
          },
        ],
        api_keys: [
          { id: "client", api_key: "client-secret", providers: ["primary"] },
        ],
      }),
    ),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function request(
  path = "/responses",
  body = '{ "model": "model", "input": "hello" }',
) {
  return new Request(`https://gateway.test${path}`, {
    method: "POST",
    headers: {
      "x-api-key": "client-secret",
      "content-type": "application/json",
      "x-custom": "preserved",
    },
    body,
  });
}
async function dispatch(input: Request) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(input, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

test("dispatch boundary includes registered HTTP routes and excludes other requests", () => {
  for (const path of INFERENCE_PATHS) {
    for (const alias of inferenceAliases(path))
      expect(httpExecutionEndpoint(request(alias))).toBe(path);
  }
  for (const path of [
    "/models",
    "/health",
    "/console/api/config",
    "/messages",
    "/responses/unknown",
  ]) {
    expect(httpExecutionEndpoint(request(path))).toBeUndefined();
  }
  expect(
    httpExecutionEndpoint(
      new Request("https://gateway.test/responses", {
        headers: { upgrade: "websocket" },
      }),
    ),
  ).toBeUndefined();
  expect(
    httpExecutionEndpoint(
      new Request("https://gateway.test/v1/responses/resp_123"),
    ),
  ).toBe("responses/retrieve");
  expect(httpExecutionEndpoint(request("/v1/responses/resp_123/cancel"))).toBe(
    "responses/cancel",
  );
});

test("Responses media references pass through the HTTP executor byte for byte", async () => {
  const body = JSON.stringify(
    {
      model: "model",
      input: [
        {
          role: "user",
          content: [
            { type: "input_audio", audio_url: "data:audio/wav;base64,AA==" },
            { type: "input_audio", file_id: "file_audio" },
            {
              type: "input_video_reference",
              execution: "server",
              file_id: "file_video",
            },
          ],
        },
      ],
      tools: [{ type: "video_read", execution: "server" }],
    },
    null,
    2,
  );
  const upstream = vi.fn(async (request: Request) => {
    expect(await request.text()).toBe(body);
    return Response.json({ id: "resp_media", status: "completed" });
  });
  vi.stubGlobal("fetch", upstream);
  const response = await dispatch(request("/v1/responses", body));
  expect(await response.json()).toEqual({
    id: "resp_media",
    status: "completed",
  });
  expect(upstream).toHaveBeenCalledTimes(1);
});

test("background Responses survive a disconnect and deduplicate retrieval and cancellation", async () => {
  const config = structuredClone(await loadConfig(env));
  const provider = config.providers[0];
  if (provider.type !== "ai_gateway") throw new Error("Expected AI Gateway");
  provider.supports_background_responses = true;
  config.api_keys.push({
    id: "other",
    api_key: "other-secret",
    providers: [provider.id],
  });
  await setTestConfiguration(
    env.CODY_DB,
    "gateway-config",
    JSON.stringify(config),
  );
  clearConfigCacheForTests();

  const id = `resp_${crypto.randomUUID()}`;
  const initial =
    'data: {"type":"response.keepalive","id":"evt_keepalive"}\n\n' +
    `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id, status: "in_progress" } })}\n\n`;
  const completed = {
    id,
    object: "response",
    status: "completed",
    service_tier: "default",
    usage: {
      input_tokens: 3,
      output_tokens: 1,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    },
  };
  const terminal = `data: ${JSON.stringify({ type: "response.completed", response: completed })}\n\n`;
  let cancelledStream = false;
  const upstream = vi.fn(async (input: Request) => {
    expect(input.headers.get("authorization")).toBe("Bearer upstream-secret");
    const url = new URL(input.url);
    if (url.pathname === "/v1/responses") {
      expect(await input.json()).toMatchObject({
        background: true,
        stream: true,
      });
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(initial));
          },
          cancel() {
            cancelledStream = true;
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    if (url.searchParams.get("stream")) {
      expect(url.searchParams.get("starting_after")).toBe("3");
      return new Response(terminal, {
        headers: { "content-type": "text/event-stream" },
      });
    }
    return Response.json(completed);
  });
  vi.stubGlobal("fetch", upstream);
  const finals: UsageEvent[] = [];
  const enqueue = UsageOutbox.prototype.enqueue;
  vi.spyOn(UsageOutbox.prototype, "enqueue").mockImplementation(function (
    this: UsageOutbox,
    input,
  ) {
    const event = input as UsageEvent;
    if (event.phase === "finished" && event.response_id === id)
      finals.push(event);
    return enqueue.call(this, input);
  });
  const response = await dispatch(
    request(
      "/v1/responses",
      '{"model":"model","background":true,"stream":true}',
    ),
  );
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(initial);
  const background = env.BACKGROUND_RESPONSE.getByName(id);
  const binding = await runInDurableObject(
    background,
    (instance: BackgroundResponse) => instance.read(),
  );
  expect(binding?.clientId).toBe("client");
  await reader.cancel();
  await expect.poll(() => cancelledStream).toBe(true);
  expect(finals).toHaveLength(0);
  const now = binding!.usage!.event.started_at;
  await expect
    .poll(() => requestDetail(env.CODY_DB, binding!.requestId))
    .toMatchObject({ outcome: "pending" });
  await expirePendingRequests(env.CODY_DB, 15 * 60_000, now + 60 * 60_000);
  expect(await requestDetail(env.CODY_DB, binding!.requestId)).toMatchObject({
    outcome: "pending",
  });
  const retrieve = (suffix = "", key = "client-secret", method = "GET") =>
    dispatch(
      new Request(`https://gateway.test/v1/responses/${id}${suffix}`, {
        method,
        headers: { "x-api-key": key },
      }),
    );
  expect((await retrieve("", "other-secret")).status).toBe(404);
  const foreignContinuation = await dispatch(
    new Request("https://gateway.test/responses", {
      method: "POST",
      headers: {
        "x-api-key": "other-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "model", previous_response_id: id }),
    }),
  );
  expect(foreignContinuation.status).toBe(404);
  expect(upstream).toHaveBeenCalledTimes(1);
  // Disabling the model blocks new turns, but leaves the accepted job accessible.
  provider.model_settings = { model: { disabled: true } };
  await setTestConfiguration(
    env.CODY_DB,
    "gateway-config",
    JSON.stringify(config),
  );
  const continuation = await dispatch(
    request(
      "/responses",
      JSON.stringify({ model: "model", previous_response_id: id }),
    ),
  );
  expect(continuation.status).toBe(400);
  expect(await continuation.json()).toMatchObject({
    error: { code: "model_not_found" },
  });
  expect(upstream).toHaveBeenCalledTimes(1);
  const [poll, cancel, resume] = await Promise.all([
    retrieve(),
    retrieve("/cancel", "client-secret", "POST"),
    retrieve("?stream=true&starting_after=3"),
  ]);
  expect(await poll.json()).toEqual(completed);
  expect(await cancel.json()).toEqual(completed);
  expect(await resume.text()).toBe(terminal);
  await expect.poll(() => finals.length).toBeGreaterThan(0);
  expect(finals[0]).toMatchObject({
    request_id: binding!.requestId,
    response_id: id,
    outcome: "success",
    usage: { tokens: { input_tokens: 3 } },
  });
  expect(
    finals.every(
      (event) => JSON.stringify(event) === JSON.stringify(finals[0]),
    ),
  ).toBe(true);
  await expect
    .poll(() =>
      runInDurableObject(
        background,
        async (_instance, state) =>
          (await state.storage.get<{ delivered?: boolean }>("binding"))
            ?.delivered,
      ),
    )
    .toBe(true);
});

test("real execution DO authenticates and preserves raw request, query and upstream response", async () => {
  const metering = vi.spyOn(RequestMeter.prototype, "response");
  const body =
    '{ "model": "model", "reasoning": { "effort": "high" }, "input": "hello", "extra": [1, 2] }';
  const upstream = vi.fn(async (input: Request) => {
    expect(input.url).toBe("https://upstream.test/v1/responses?custom=1");
    expect(await input.text()).toBe(body);
    expect(input.headers.get("authorization")).toBe("Bearer upstream-secret");
    expect(input.headers.has("x-api-key")).toBe(false);
    expect(input.headers.get("x-custom")).toBe("preserved");
    return new Response(
      '{"id":"answer","model":"model-version","reasoning":{"effort":"low"},"usage":{"input_tokens":3,"output_tokens":2}}',
      {
        status: 201,
        headers: { "content-type": "application/json", "x-upstream": "yes" },
      },
    );
  });
  vi.stubGlobal("fetch", upstream);
  const response = await dispatch(request("/responses?custom=1", body));
  expect(response.status).toBe(201);
  expect(response.headers.get("x-upstream")).toBe("yes");
  expect(await response.json()).toMatchObject({ id: "answer" });
  expect(upstream).toHaveBeenCalledTimes(1);
  expect(metering).toHaveBeenCalledTimes(1);
  const meter = metering.mock.contexts[0];
  if (!(meter instanceof RequestMeter))
    throw new Error("Missing request meter");
  expect(await meter.drain()).toBe(true);
  expect(meter.checkpoint()).toMatchObject({
    outcome: "success",
    usage: { tokens: { input_tokens: 3, output_tokens: 2 } },
    upstream_observation: {
      request: { model: "model", reasoning: { effort: "high" } },
      response: { model: "model-version", reasoning: { effort: "low" } },
    },
  });
});

test.each(["declared", "streamed", "decoded"])(
  "real execution DO enforces its buffering budget on %s request bytes",
  async (kind) => {
    const upstream = vi.fn();
    vi.stubGlobal("fetch", upstream);
    const input = request();
    let body: BodyInit = "{}";
    if (kind === "declared")
      input.headers.set(
        "content-length",
        String(MAX_WORKER_REQUEST_BODY_BYTES + 1),
      );
    else if (kind === "decoded") {
      body = new Uint8Array(
        zstdCompressSync("x".repeat(MAX_WORKER_REQUEST_BODY_BYTES + 1)),
      );
      input.headers.set("content-encoding", "zstd");
    } else {
      let remaining = MAX_WORKER_REQUEST_BODY_BYTES + 1;
      const chunk = new Uint8Array(64 * 1024);
      body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!remaining) return controller.close();
          const bytes = chunk.subarray(
            0,
            Math.min(remaining, chunk.byteLength),
          );
          remaining -= bytes.byteLength;
          controller.enqueue(bytes);
        },
      });
    }
    const response = await dispatch(
      new Request(input, { method: "POST", body }),
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({
      error: {
        code: "request_too_large",
        message: expect.stringContaining("16 MiB"),
      },
    });
    expect(upstream).not.toHaveBeenCalled();
  },
);

test("real execution DO rejects invalid credentials with the request dialect", async () => {
  const upstream = vi.fn();
  vi.stubGlobal("fetch", upstream);
  const input = request("/v1/messages");
  input.headers.set("x-api-key", "invalid");
  const response = await dispatch(input);
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({
    type: "error",
    error: { type: "authentication_error" },
  });
  expect(upstream).not.toHaveBeenCalled();
});

test("SSE crosses the DO boundary before completion and cancellation reaches upstream", async () => {
  let cancelled = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      let timer: ReturnType<typeof setInterval>;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n',
            ),
          );
          // Create and drive the upstream stream in the execution object's context.
          timer = setInterval(
            () =>
              controller.enqueue(new TextEncoder().encode("data: next\n\n")),
            10,
          );
        },
        cancel() {
          clearInterval(timer);
          cancelled = true;
        },
      });
      return new Response(stream, {
        headers: { "content-type": "text/event-stream" },
      });
    }),
  );
  const abort = new AbortController();
  const response = await dispatch(
    new Request(request("/chat/completions"), { signal: abort.signal }),
  );
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain(
    "hello",
  );
  abort.abort();
  await reader.cancel();
  await expect.poll(() => cancelled).toBe(true);
});

test("dispatch failure does not replay upstream and preserves Anthropic errors", async () => {
  const upstream = vi.fn();
  vi.stubGlobal("fetch", upstream);
  vi.spyOn(env.HTTP_EXECUTION, "get").mockImplementation(() => {
    throw new Error("unavailable");
  });
  const response = await dispatch(request("/v1/messages"));
  expect(response.status).toBe(502);
  expect(await response.json()).toMatchObject({
    type: "error",
    error: { type: "api_error" },
  });
  expect(upstream).not.toHaveBeenCalled();
});

test.each([
  ["response.completed", "success"],
  ["response.failed", "failed"],
  ["response.incomplete", "incomplete"],
])(
  "disconnect after %s preserves %s across the DO boundary",
  async (type, outcome) => {
    const metering = vi.spyOn(RequestMeter.prototype, "response");
    let cancelled = false;
    const frame = `data: ${JSON.stringify({
      type,
      response: {
        id: "resp_review",
        usage: {
          input_tokens: 30361,
          input_tokens_details: { cached_tokens: 27392, cache_write_tokens: 0 },
          output_tokens: 71,
          output_tokens_details: { reasoning_tokens: 12 },
        },
      },
    })}\n\n`;
    const upstream = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(frame));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    vi.stubGlobal("fetch", upstream);
    const abort = new AbortController();
    const response = await dispatch(
      new Request(request(), { signal: abort.signal }),
    );
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(frame);
    abort.abort();
    await reader.cancel();
    await expect.poll(() => cancelled).toBe(true);
    const meter = metering.mock.contexts[0];
    if (!(meter instanceof RequestMeter))
      throw new Error("Missing request meter");
    expect(await meter.drain()).toBe(true);
    expect(meter.checkpoint()).toMatchObject({
      phase: "finished",
      outcome,
      http_status: 200,
      response_id: "resp_review",
      observation_issue: null,
      usage: {
        status: "reported",
        tokens: {
          input_tokens: 30361,
          output_tokens: 71,
          cache_read_tokens: 27392,
        },
      },
    });
    expect(upstream).toHaveBeenCalledTimes(1);
  },
);

test("a failed dispatch cancels the active executor through a fresh stub without replay", async () => {
  let cancelled = false;
  const upstream = vi.fn(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            if (!cancelled)
              controller.enqueue(new TextEncoder().encode(": heartbeat\n\n"));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  vi.stubGlobal("fetch", upstream);
  const id = env.HTTP_EXECUTION.newUniqueId();
  const stub = env.HTTP_EXECUTION.get(id);
  const fetch = stub.fetch.bind(stub);
  const get = env.HTTP_EXECUTION.get.bind(env.HTTP_EXECUTION);
  vi.spyOn(env.HTTP_EXECUTION, "newUniqueId").mockReturnValue(id);
  const getStub = vi
    .spyOn(env.HTTP_EXECUTION, "get")
    .mockImplementation(get)
    .mockReturnValueOnce(stub);
  vi.spyOn(stub, "cancel").mockRejectedValue(new Error("Broken stub"));
  let orphanedResponse: Response | undefined;
  vi.spyOn(stub, "fetch").mockImplementation(async (input, init) => {
    orphanedResponse = await fetch(input, init);
    throw new Error("Dispatch connection lost after upstream started");
  });
  try {
    const response = await dispatch(request());
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      error: { code: "execution_unavailable" },
    });
    expect(cancelled).toBe(true);
    expect(getStub).toHaveBeenCalledTimes(2);
    expect(upstream).toHaveBeenCalledTimes(1);
  } finally {
    await orphanedResponse?.body?.cancel().catch(() => {});
  }
});

test.each(["/responses", "/v1/messages"])(
  "one executor accepts only one concurrent request for %s",
  async (path) => {
    const upstream = vi.fn(async () =>
      Response.json({ usage: { input_tokens: 1, output_tokens: 1 } }),
    );
    vi.stubGlobal("fetch", upstream);
    const stub = env.HTTP_EXECUTION.get(env.HTTP_EXECUTION.newUniqueId());
    // The test runtime's asynchronous DO initialization may reorder fetches.
    // Assert single execution regardless of which concurrent request arrives first.
    const responses = await Promise.all([
      stub.fetch(request(path)),
      stub.fetch(request(path)),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([
      200, 409,
    ]);
    const accepted = responses.find((response) => response.status === 200)!;
    const rejected = responses.find((response) => response.status === 409)!;
    expect(await rejected.json()).toMatchObject(
      path === "/responses"
        ? { error: { code: "execution_already_started" } }
        : { type: "error", error: { type: "api_error" } },
    );
    expect(await accepted.json()).toMatchObject({
      usage: { input_tokens: 1 },
    });
    expect(upstream).toHaveBeenCalledTimes(1);
  },
);

test("disconnect before upstream headers aborts the one attempt", async () => {
  let started = false;
  let cancelled = false;
  const upstream = vi.fn(
    (input: Request) =>
      new Promise<Response>((_resolve, reject) => {
        started = true;
        input.signal.addEventListener(
          "abort",
          () => {
            cancelled = true;
            reject(input.signal.reason);
          },
          { once: true },
        );
      }),
  );
  vi.stubGlobal("fetch", upstream);
  const abort = new AbortController();
  const response = dispatch(
    new Request(request("/chat/completions"), { signal: abort.signal }),
  );
  await expect.poll(() => started).toBe(true);
  abort.abort();
  await expect.poll(() => cancelled).toBe(true);
  const result = await response;
  expect(result.status).toBe(499);
  await result.body?.cancel();
  expect(upstream).toHaveBeenCalledTimes(1);
});

test.each(["/responses", "/v1/messages", "/alpha/search"])(
  "disconnect during a stalled upload completes cancellation: %s",
  async (path) => {
    const config = await loadConfig(env);
    if (path === "/alpha/search") {
      config.web_search = {
        mode: "tavily",
        api_key: "search-secret",
        base_url: "https://tavily.test",
        max_results: 3,
        prefer_native: false,
      };
    }
    await setTestConfiguration(
      env.CODY_DB,
      "gateway-config",
      JSON.stringify(config),
    );
    clearConfigCacheForTests();
    const upstream = vi.fn();
    vi.stubGlobal("fetch", upstream);
    const metering = vi.spyOn(RequestMeter.prototype, "response");
    // Construct the upload inside its owning DO: the RPC fetch transport does not
    // forward cancellation to a synthetic caller-side ReadableStream callback.
    // Exercise the real executor and retain assertions for source cancellation,
    // response status, no upstream attempt, and durable metering completion.
    const stub = env.HTTP_EXECUTION.get(env.HTTP_EXECUTION.newUniqueId());
    await runInDurableObject(stub, async (instance: HttpExecution) => {
      let upload!: ReadableStreamDefaultController<Uint8Array>;
      let reading = false;
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            upload = controller;
          },
          pull() {
            reading = true;
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      let settled = false;
      const pending = instance
        .fetch(new Request(request(path), { method: "POST", body }))
        .then((response) => {
          settled = true;
          return response;
        });
      try {
        await expect.poll(() => reading).toBe(true);
        const cancellation = instance.cancel();
        await expect.poll(() => settled, { timeout: 1000 }).toBe(true);
        const response = await pending;
        expect(response.status).toBe(499);
        await response.body?.cancel();
        await cancellation;
        expect(cancelled).toBe(true);
        expect(upstream).not.toHaveBeenCalled();
        if (path === "/responses" || path === "/v1/messages") {
          const meter = metering.mock.contexts[0];
          expect(meter).toBeInstanceOf(RequestMeter);
          if (!(meter instanceof RequestMeter))
            throw new Error("Missing request meter");
          expect(meter.checkpoint()).toMatchObject({
            phase: "finished",
            outcome: "cancelled",
            http_status: 499,
          });
          expect(await meter.drain()).toBe(true);
        }
      } finally {
        if (!cancelled) upload.close();
        const response = await pending;
        await response.body?.cancel().catch(() => {});
        await instance.cancel();
      }
    });
  },
);

test("disconnect drains cancelled usage even while the client stops reading", async () => {
  const metering = vi.spyOn(RequestMeter.prototype, "response");
  let cancelled = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              await new Promise((resolve) => setTimeout(resolve, 5));
              controller.enqueue(
                new TextEncoder().encode(":" + " ".repeat(64 * 1024) + "\n\n"),
              );
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    ),
  );
  const abort = new AbortController();
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(request(), { signal: abort.signal }),
    env,
    ctx,
  );
  const meter = metering.mock.contexts[0];
  if (!(meter instanceof RequestMeter))
    throw new Error("Missing request meter");
  abort.abort();
  let drained = false;
  const pending = waitOnExecutionContext(ctx).then(() => {
    drained = true;
  });
  try {
    await expect.poll(() => cancelled).toBe(true);
    await expect.poll(() => drained, { timeout: 1000 }).toBe(true);
    expect(meter.checkpoint()).toMatchObject({
      phase: "finished",
      outcome: "cancelled",
    });
    expect(await meter.drain()).toBe(true);
  } finally {
    await response.body?.cancel().catch(() => {});
    await pending;
  }
});

test("a request cancelled before dispatch never calls upstream", async () => {
  const upstream = vi.fn();
  vi.stubGlobal("fetch", upstream);
  const abort = new AbortController();
  abort.abort();
  const response = await dispatch(
    new Request(request(), { signal: abort.signal }),
  );
  expect(response.status).toBe(499);
  await response.body?.cancel();
  expect(upstream).not.toHaveBeenCalled();
});

test("upstream stream errors remain errors across the execution boundary", async () => {
  const metering = vi.spyOn(RequestMeter.prototype, "response");
  let fail = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              const timer = setInterval(() => {
                if (fail) {
                  clearInterval(timer);
                  controller.error(new Error("Upstream disconnected"));
                }
              }, 5);
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"type":"response.output_text.delta","delta":"hello"}\n\n',
                ),
              );
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    ),
  );
  const response = await dispatch(request());
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain(
    "hello",
  );
  const rejected = expect(reader.read()).rejects.toThrow();
  fail = true;
  await rejected;
  const meter = metering.mock.contexts[0];
  if (!(meter instanceof RequestMeter))
    throw new Error("Missing request meter");
  expect(await meter.drain()).toBe(true);
  expect(meter.checkpoint()).toMatchObject({
    outcome: "failed",
    observation_issue: "upstream_stream_read_failed",
  });
  reader.releaseLock();
});

test("concurrent requests have independent executors and cancellation", async () => {
  const started = new Set<string>();
  const cancelled = new Set<string>();
  let completeSecond = false;
  const upstream = vi.fn(
    (input: Request) =>
      new Promise<Response>((resolve, reject) => {
        const id = input.headers.get("x-custom")!;
        started.add(id);
        const timer = setInterval(() => {
          if (id === "second" && completeSecond) {
            clearInterval(timer);
            resolve(
              Response.json({
                id: "second",
                usage: { input_tokens: 1, output_tokens: 1 },
              }),
            );
          }
        }, 5);
        input.signal.addEventListener(
          "abort",
          () => {
            clearInterval(timer);
            cancelled.add(id);
            reject(input.signal.reason);
          },
          { once: true },
        );
      }),
  );
  vi.stubGlobal("fetch", upstream);
  const abort = new AbortController();
  const firstRequest = new Request(request(), { signal: abort.signal });
  firstRequest.headers.set("x-custom", "first");
  const secondRequest = request();
  secondRequest.headers.set("x-custom", "second");
  const first = dispatch(firstRequest);
  const second = dispatch(secondRequest);
  await expect.poll(() => started.size).toBe(2);
  abort.abort();
  const cancelledResponse = await first;
  expect(cancelledResponse.status).toBe(499);
  await cancelledResponse.body?.cancel();
  expect([...cancelled]).toEqual(["first"]);
  completeSecond = true;
  expect(await (await second).json()).toMatchObject({ id: "second" });
  expect(upstream).toHaveBeenCalledTimes(2);
});

test.each([0, 128 * 1024])(
  "SSE retries with %i bytes of metadata execute once inside the request object",
  async (metadataBytes) => {
    const config = structuredClone(await loadConfig(env));
    config.providers[0]!.retry = {
      status_codes: [429],
      error_codes: ["rate_limit_exceeded"],
      delays_ms: [0],
    };
    await setTestConfiguration(
      env.CODY_DB,
      "gateway-config",
      JSON.stringify(config),
    );
    const metering = vi.spyOn(RequestMeter.prototype, "response");
    const requests: string[] = [];
    const event = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
    const finalBody = event({
      type: "response.completed",
      response: {
        id: "done",
        status: "completed",
        usage: { input_tokens: 3, output_tokens: 2 },
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: Request) => {
        expect(input.headers.get("authorization")).toBe(
          "Bearer upstream-secret",
        );
        requests.push(await input.text());
        const body =
          requests.length === 1
            ? event({
                type: "response.created",
                response: {
                  status: "in_progress",
                  instructions: "x".repeat(metadataBytes),
                },
              }) +
              event({
                type: "response.output_item.added",
                item: { type: "reasoning", summary: [] },
              }) +
              event({
                type: "response.failed",
                response: {
                  status: "failed",
                  error: { code: "rate_limit_exceeded" },
                },
              })
            : finalBody;
        return new Response(body, {
          headers: { "content-type": "text/event-stream" },
        });
      }),
    );
    expect(await (await dispatch(request())).text()).toBe(finalBody);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toBe(requests[1]);
    expect(metering).toHaveBeenCalledTimes(1);
    const meter = metering.mock.contexts[0];
    if (!(meter instanceof RequestMeter))
      throw new Error("Missing request meter");
    expect(await meter.drain()).toBe(true);
    expect(meter.checkpoint()).toMatchObject({
      outcome: "success",
      response_id: "done",
      attempts: [
        {
          status: 200,
          retry_delay_ms: 0,
          retry_diagnostic: {
            reason: "error_code_match",
            event_type: "response.failed",
            error_code: "rate_limit_exceeded",
          },
        },
        { status: 200, retry_diagnostic: { reason: "attempts_exhausted" } },
      ],
      usage: { tokens: { input_tokens: 3, output_tokens: 2 } },
    });
  },
);

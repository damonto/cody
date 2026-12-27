import { env } from "cloudflare:workers";
import {
  applyD1Migrations,
  createExecutionContext,
  runDurableObjectAlarm,
  waitOnExecutionContext,
  evictDurableObject,
  type D1Migration,
} from "cloudflare:test";
import { beforeAll, beforeEach, afterEach, expect, test, vi } from "vitest";
import { parseConfig } from "../../src/config/store.ts";
import { handleModels } from "../../src/gateway/catalog/models.ts";
import { handleInference } from "../../src/gateway/http/proxy.ts";
import {
  headerQuota,
  quotaAvailability,
} from "../../src/providers/claude/limits.ts";
import type { OAuthAccountObject } from "../../src/platform/bindings.ts";
import {
  accountReply,
  accountViewSchema,
  sessionViewSchema,
} from "../../src/providers/oauth/schema.ts";

vi.mock(
  import("../../src/gateway/catalog/models.json"),
  () => import("../helpers/model-catalog.json"),
);

const bindings = env as Env & { TEST_MIGRATIONS: D1Migration[] };
const sent: { token: string; body: string; headers: Headers }[] = [];
const counted: { url: string; body: string; headers: Headers }[] = [];
const usage = new Map<string, number>();
const reject = new Set<string>();
let generic429 = false;
let stream = false;
let usageFails = false;
let tokenLifetime = 3600;
let refreshFails = false;
let refreshErrorDescription = "Refresh token expired";
let partialRefresh = false;
let countTokensRejected = false;
let messageHeaders: Record<string, string> = {};
beforeAll(() => applyD1Migrations(env.CODY_DB, bindings.TEST_MIGRATIONS));
beforeEach(async () => {
  sent.length = 0;
  counted.length = 0;
  usage.clear();
  reject.clear();
  generic429 = false;
  stream = false;
  usageFails = false;
  tokenLifetime = 3600;
  refreshFails = false;
  refreshErrorDescription = "Refresh token expired";
  partialRefresh = false;
  countTokensRejected = false;
  messageHeaders = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (request: Request) => {
      const url = new URL(request.url);
      const token =
        request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
      if (url.pathname === "/v1/oauth/token") {
        const body = (await request.json()) as {
          code?: string;
          refresh_token?: string;
        };
        if (body.refresh_token && refreshFails)
          return Response.json(
            {
              error: "invalid_grant",
              error_description: refreshErrorDescription,
            },
            { status: 400 },
          );
        const id = body.code ?? body.refresh_token;
        return Response.json({
          access_token: id,
          refresh_token: id,
          expires_in: tokenLifetime,
          ...(body.refresh_token && partialRefresh
            ? {
                refresh_token: null,
                account: null,
                organization: null,
                scope: null,
              }
            : {}),
        });
      }
      if (url.pathname === "/api/oauth/profile")
        return Response.json({
          account: { uuid: token, email: `${token}@example.test` },
          organization: {
            uuid: "org",
            name: "Personal",
            organization_type: "claude_max",
            rate_limit_tier: "max_5x",
          },
        });
      if (url.pathname === "/api/oauth/usage")
        return usageFails
          ? new Response("unavailable", { status: 503 })
          : Response.json({
              five_hour: {
                utilization: usage.get(token) ?? 0,
                resets_at: new Date(Date.now() + 600000).toISOString(),
              },
              extra_usage: {
                is_enabled: true,
                monthly_limit: 1000,
                used_credits: 10,
                utilization: 1,
              },
            });
      if (url.pathname === "/v1/models")
        return Response.json({
          data: [{ id: "claude-sonnet-4-6", display_name: "Sonnet" }],
        });
      if (url.pathname === "/v1/messages/count_tokens") {
        counted.push({
          url: request.url,
          body: await request.text(),
          headers: request.headers,
        });
        return countTokensRejected
          ? Response.json(
              {
                type: "error",
                error: {
                  type: "rate_limit_error",
                  message: "token counting limit",
                },
              },
              { status: 429, headers: messageHeaders },
            )
          : Response.json({ input_tokens: 42 });
      }
      if (url.pathname === "/v1/messages") {
        sent.push({
          token,
          body: await request.text(),
          headers: request.headers,
        });
        if (generic429)
          return Response.json(
            {
              type: "error",
              error: { type: "rate_limit_error", message: "slow down" },
            },
            { status: 429 },
          );
        if (reject.has(token))
          return Response.json(
            {
              type: "error",
              error: { type: "rate_limit_error", message: "quota exhausted" },
            },
            {
              status: 429,
              headers: {
                "anthropic-ratelimit-unified-status": "rejected",
                "anthropic-ratelimit-unified-representative-claim":
                  "seven_day_opus",
                "anthropic-ratelimit-unified-reset": String(
                  Math.ceil(Date.now() / 1000) + 600,
                ),
                ...messageHeaders,
              },
            },
          );
        if (stream)
          return new Response(
            'event: message_start\ndata: {"type":"message_start"}\n\nevent: error\ndata: {"type":"error","error":{"type":"rate_limit_error"}}\n\n',
            {
              headers: {
                "content-type": "text/event-stream",
                ...messageHeaders,
              },
            },
          );
        return Response.json({ token }, { headers: messageHeaders });
      }
      throw new Error(`Unexpected request ${url}`);
    }),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function ready() {
  const ref = crypto.randomUUID(),
    id = crypto.randomUUID();
  const stub = env.PROVIDER_OAUTH_ACCOUNT.getByName(ref);
  const session = await accountReply(
    stub.run({
      action: "start",
      account_ref: ref,
      actor: "admin",
      provider_type: "claude",
      connection: { provider_id: "claude", credential_id: id },
    }),
    sessionViewSchema,
  );
  const state = new URL(session.url!).searchParams.get("state")!;
  await accountReply(
    stub.run({
      action: "complete",
      actor: "admin",
      session_id: session.id.split(".")[1],
      redirect_url: `${id}#${state}`,
    }),
    sessionViewSchema,
  );
  for (let i = 0; i < 5; i++) {
    await runDurableObjectAlarm(stub);
    const view = await accountReply(
      stub.run({ action: "view" }),
      accountViewSchema,
    );
    if (view.status === "ready") return { ref, id, stub };
  }
  throw new Error("Authorization failed");
}
function config(accounts: { ref: string; id: string }[], extra = {}) {
  return parseConfig({
    providers: [
      {
        type: "claude",
        id: "claude",
        priority: 100,
        disabled: false,
        models: ["claude-sonnet-4-6", "claude-opus-4-6"],
        credentials: accounts.map((a) => ({
          id: a.id,
          auth: { type: "oauth", account_ref: a.ref },
          priority: 100,
          disabled: false,
        })),
        ...extra,
      },
    ],
    api_keys: [{ id: "client", api_key: "secret", providers: ["claude"] }],
  });
}
async function infer(
  c: ReturnType<typeof config>,
  session = crypto.randomUUID(),
  model = "claude-sonnet-4-6",
  endpoint: "messages" | "messages/count_tokens" = "messages",
) {
  const context = createExecutionContext();
  const response = await handleInference(
    new Request(`https://gateway.test/v1/${endpoint}?beta=true`, {
      method: "POST",
      headers: {
        "x-api-key": "secret",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "custom",
        "user-agent": "claude-original",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "hello" }],
        metadata: { user_id: JSON.stringify({ session_id: session }) },
        unknown: { keep: true },
      }),
    }),
    env,
    c,
    c.api_keys[0],
    endpoint,
    crypto.randomUUID(),
    context,
  );
  await waitOnExecutionContext(context);
  return response;
}
test("Anthropic catalogs preserve native entries and append configured gateway entries", async () => {
  const account = await ready();
  const sonnet = {
    id: "claude-sonnet-5-5",
    type: "model",
    max_tokens: null,
    capabilities: { image_input: { supported: false } },
    vendor_extension: "native",
  };
  const opus = {
    id: "claude-opus-5-5",
    type: "model",
    name: "claude-opus-5-5",
    capabilities: null,
  };
  const base = config([account], { models: [sonnet.id, opus.id] });
  const settings = parseConfig({
    ...base,
    providers: [
      ...base.providers,
      {
        type: "ai_gateway",
        id: "gateway",
        base_url: "https://upstream.example/v1",
        priority: 200,
        disabled: false,
        models: [sonnet.id, "glm-5.3", "unconfigured"],
        credentials: [
          {
            id: "gateway-key",
            auth: { type: "api_key", api_key: "mock-token" },
            priority: 100,
            disabled: false,
          },
        ],
      },
    ],
    api_keys: [{ ...base.api_keys[0], providers: ["claude", "gateway"] }],
    model_routes: { "opus-alias": { model: opus.id } },
  });
  const hosts: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (request: Request) => {
      const url = new URL(request.url);
      expect(url.pathname).toBe("/v1/models");
      hosts.push(url.hostname);
      return url.hostname === "upstream.example"
        ? Response.json({
            data: [
              {
                id: sonnet.id,
                object: "model",
                display_name: "Gateway Sonnet",
              },
              { id: "glm-5.3", object: "model", owned_by: "gateway" },
              { id: "unconfigured", object: "model", owned_by: "gateway" },
            ],
          })
        : Response.json({ data: [sonnet, opus] });
    }),
  );
  const discover = async (userAgent: string) => {
    const context = createExecutionContext();
    const response = await handleModels(
      new Request("https://gateway.test/v1/models", {
        headers: { "user-agent": userAgent },
      }),
      env,
      settings,
      settings.api_keys[0]!,
      crypto.randomUUID(),
      context,
    );
    await waitOnExecutionContext(context);
    expect(response.status).toBe(200);
    return response.json<{
      object?: string;
      data?: Record<string, unknown>[];
      models?: Record<string, unknown>[];
    }>();
  };

  const { data } = await discover("Claude Code");
  expect(data?.slice(0, 3)).toEqual([
    sonnet,
    opus,
    { ...opus, id: "opus-alias", name: "opus-alias" },
  ]);
  expect(data?.slice(3)).toMatchObject([
    { id: "glm-5.3", display_name: "GLM-5.3" },
  ]);

  hosts.length = 0;
  const { models } = await discover("Codex CLI");
  expect(models?.map(({ slug }) => slug)).toEqual([sonnet.id, "glm-5.3"]);
  expect(hosts).toEqual(["upstream.example"]);

  const standard = await discover("OpenAI-SDK");
  expect(standard.object).toBe("list");
  expect(standard.data).toContainEqual({
    id: "unconfigured",
    object: "model",
    owned_by: "gateway",
  });

  settings.providers[0]!.model_settings = { [sonnet.id]: { disabled: true } };
  const partial = await discover("Claude Code");
  expect(partial.data?.map(({ id }) => id)).toEqual([
    opus.id,
    "opus-alias",
    sonnet.id,
    "glm-5.3",
  ]);
  expect(partial.data?.find(({ id }) => id === sonnet.id)).toMatchObject({
    display_name: "Gateway Sonnet",
  });
});

test("Claude PKCE identity survives eviction and rejects stale observations", async () => {
  const a = await ready();
  const view = await accountReply(
    a.stub.run({ action: "view" }),
    accountViewSchema,
  );
  expect(view.claude?.organization_id).toBe("org");
  await evictDurableObject(a.stub);
  expect(
    (await accountReply(a.stub.run({ action: "view" }), accountViewSchema))
      .claude,
  ).toEqual(view.claude);
  const result = await a.stub.run({
    action: "claude_limit",
    generation: (view.generation ?? 0) - 1,
    model: null,
    until: Date.now() + 60000,
  });
  expect(result.ok).toBe(false);
  expect((await a.stub.run({ action: "reset_credits" })).ok).toBe(false);
});
test("Claude full quota refresh retains repeated observations through durable commits", async () => {
  const account = await ready();
  const initial = await accountReply(
    account.stub.run({ action: "quota", force: true }),
    accountViewSchema,
  );
  const reset = Math.ceil(Date.now() / 1000) + 900;
  const observation = {
    action: "claude_usage" as const,
    generation: initial.generation!,
    groups: headerQuota(
      new Headers({
        "anthropic-ratelimit-unified-5h-utilization": "1",
        "anthropic-ratelimit-unified-5h-reset": String(reset),
      }),
    ),
    extra_usage_disabled_reason: "usage_limit_reached",
  };
  expect((await account.stub.run(observation)).ok).toBe(true);
  const send = fetch;
  let started = false;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.stubGlobal("fetch", async (request: Request) => {
    if (!request.url.endsWith("/api/oauth/usage")) return send(request);
    started = true;
    await pending;
    return Response.json({
      five_hour: {
        utilization: 80,
        resets_at: new Date(reset * 1000).toISOString(),
      },
      extra_usage: {
        is_enabled: true,
        monthly_limit: 200,
        used_credits: 50,
        utilization: 25,
        disabled_reason: null,
      },
    });
  });
  const refresh = account.stub.run({ action: "quota", force: true });
  await vi.waitFor(() => expect(started).toBe(true));
  try {
    expect((await account.stub.run(observation)).ok).toBe(true);
  } finally {
    release();
  }
  const updated = await accountReply(refresh, accountViewSchema);
  expect(updated.quota.stale).toBe(false);
  expect(updated.quota.last_error).toBeNull();
  expect(updated.quota.groups[0].buckets[0].used_percent).toBe(100);
  expect(updated.quota.extra_usage).toMatchObject({
    monthly_limit: 200,
    used_credits: 50,
    disabled_reason: "usage_limit_reached",
  });
  expect(quotaAvailability(updated.quota, "sonnet")).toMatchObject({
    subscription: false,
    extra: false,
  });
  await evictDurableObject(account.stub);
  const persisted = await accountReply(
    account.stub.run({ action: "view" }),
    accountViewSchema,
  );
  expect(persisted.quota).toEqual(updated.quota);
  const next = await accountReply(
    account.stub.run({ action: "quota", force: true }),
    accountViewSchema,
  );
  expect(next.quota.groups[0].buckets[0].used_percent).toBe(80);
  expect(next.quota.extra_usage?.disabled_reason).toBeNull();
  expect(quotaAvailability(next.quota, "sonnet")).toMatchObject({
    subscription: true,
    extra: true,
  });
});
test("Claude round robin rotates new sessions and pins existing sessions", async () => {
  const accounts = await Promise.all([ready(), ready()]);
  const c = config(accounts);
  const session = crypto.randomUUID();
  const first = await (await infer(c, session)).json();
  expect(await (await infer(c, session)).json()).toEqual(first);
  const next = await (await infer(c)).json();
  expect(next).not.toEqual(first);
  expect(sent[0].headers.get("x-api-key")).toBeNull();
  expect(sent[0].headers.get("anthropic-beta")).toBe("custom");
  expect(sent[0].headers.get("user-agent")).toBe("claude-original");
  expect(JSON.parse(sent[0].body).unknown).toEqual({ keep: true });
});
test("Claude session affinity switches only on explicit quota rejection, with model scope", async () => {
  const [a, b] = await Promise.all([ready(), ready()]);
  const c = config([a, b], { account_selection: "session_affinity" });
  reject.add(a.id);
  expect(
    await (await infer(c, crypto.randomUUID(), "claude-opus-4-6")).json(),
  ).toEqual({ token: b.id });
  expect(sent).toHaveLength(2);
  reject.clear();
  expect(await (await infer(c)).json()).toEqual({ token: a.id });
});
test("Claude preserves the upstream rejection when its limit commit fails", async () => {
  const [a, b] = await Promise.all([ready(), ready()]);
  const c = config([a, b], { account_selection: "session_affinity" });
  reject.add(a.id);
  let writes = 0;
  const response = await handleInference(
    new Request("https://gateway.test/v1/messages", {
      method: "POST",
      headers: { "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-opus-4-6", messages: [] }),
    }),
    {
      ...env,
      PROVIDER_OAUTH_ACCOUNT: {
        getByName(ref: string): OAuthAccountObject {
          const stub = env.PROVIDER_OAUTH_ACCOUNT.getByName(ref);
          return {
            async run(command) {
              if (command.action === "claude_limit") {
                writes++;
                return {
                  ok: false,
                  status: 503,
                  code: "storage_unavailable",
                  error: "unavailable",
                };
              }
              return stub.run(command);
            },
          };
        },
      },
    },
    c,
    c.api_keys[0],
    "messages",
  );
  expect(writes).toBe(1);
  expect(response.status).toBe(429);
  expect(await response.json()).toEqual({
    type: "error",
    error: { type: "rate_limit_error", message: "quota exhausted" },
  });
  expect(sent.map((request) => request.token)).toEqual([a.id]);
});
test("subscription-first routing and explicit Extra Usage fallback", async () => {
  const [a, b] = await Promise.all([ready(), ready()]);
  usage.set(a.id, 100);
  const c = config([a, b], { account_selection: "session_affinity" });
  expect(await (await infer(c)).json()).toEqual({ token: b.id });
  usage.set(b.id, 100);
  await b.stub.run({ action: "quota", force: true });
  expect((await infer(c)).status).toBe(429);
  expect(
    (await infer(config([a, b], { allow_extra_usage: true }))).status,
  ).toBe(200);
});
test("Claude can use opted-in Extra Usage after a subscription account rejects", async () => {
  const [a, b] = await Promise.all([ready(), ready()]);
  usage.set(b.id, 100);
  reject.add(a.id);
  const response = await infer(
    config([a, b], {
      account_selection: "session_affinity",
      allow_extra_usage: true,
    }),
    crypto.randomUUID(),
    "claude-opus-4-6",
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ token: b.id });
  expect(sent.map((request) => request.token)).toEqual([a.id, b.id]);
});
test("unknown quota fails closed and generic 429 never switches", async () => {
  const [a, b] = await Promise.all([ready(), ready()]);
  const c = config([a, b]);
  usageFails = true;
  expect((await infer(c)).status).toBe(503);
  expect(sent).toHaveLength(0);
  usageFails = false;
  tokenLifetime = 3600;
  refreshFails = false;
  generic429 = true;
  expect((await infer(c)).status).toBe(429);
  expect(sent).toHaveLength(1);
});
test("SSE bytes are forwarded without replay after an error event", async () => {
  const c = config(await Promise.all([ready(), ready()]));
  stream = true;
  const response = await infer(c);
  expect(response.status).toBe(200);
  expect(await response.text()).toContain(
    'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error"}}',
  );
  expect(sent).toHaveLength(1);
});

test("Concurrent requests establish one binding and quota lookups are coalesced", async () => {
  const c = config(await Promise.all([ready(), ready()]));
  const session = crypto.randomUUID();
  const replies = await Promise.all(
    Array.from({ length: 6 }, async () => (await infer(c, session)).json()),
  );
  for (const reply of replies) expect(reply).toEqual(replies[0]);
});

test("Claude refresh preserves identity and expired grants require reauthorization", async () => {
  tokenLifetime = 30;
  const a = await ready();
  const command = {
    action: "resolve" as const,
    connection: { provider_id: "claude", credential_id: a.id },
    proxy_configuration: { proxy_groups: [] },
  };
  expect((await a.stub.run(command)).ok).toBe(true);
  refreshFails = true;
  expect((await a.stub.run(command)).ok).toBe(false);
  expect(
    (await accountReply(a.stub.run({ action: "view" }), accountViewSchema))
      .status,
  ).toBe("needs_reauthorization");
});

test("generic Claude refresh rejection survives eviction while valid access remains usable", async () => {
  tokenLifetime = 60;
  const account = await ready();
  refreshFails = true;
  refreshErrorDescription = "Bad Request";
  const command = {
    action: "resolve" as const,
    connection: { provider_id: "claude", credential_id: account.id },
    proxy_configuration: { proxy_groups: [] },
  };
  expect(await account.stub.run(command)).toMatchObject({
    ok: false,
    code: "claude_refresh_retry",
  });
  const fetchMock = vi.mocked(fetch);
  const tokenCalls = () =>
    fetchMock.mock.calls.filter(
      ([request]) =>
        request instanceof Request &&
        new URL(request.url).pathname === "/v1/oauth/token",
    ).length;
  const before = tokenCalls();
  await evictDurableObject(account.stub);
  expect(await account.stub.run(command)).toMatchObject({ ok: true });
  expect(await account.stub.run({ action: "readiness" })).toMatchObject({
    ok: true,
    data: { ready: true },
  });
  expect(tokenCalls()).toBe(before);
  expect(
    (
      await accountReply(
        account.stub.run({ action: "view" }),
        accountViewSchema,
      )
    ).status,
  ).toBe("ready");
});

test("Claude rejects mismatched OAuth state and device authorization", async () => {
  const ref = crypto.randomUUID();
  const stub = env.PROVIDER_OAUTH_ACCOUNT.getByName(ref);
  const start = {
    action: "start" as const,
    actor: "admin",
    account_ref: ref,
    provider_type: "claude" as const,
    connection: { provider_id: "claude", credential_id: "one" },
  };
  expect((await stub.run({ ...start, flow: "device" })).ok).toBe(false);
  const session = await accountReply(stub.run(start), sessionViewSchema);
  expect(
    (
      await stub.run({
        action: "complete",
        actor: "admin",
        session_id: session.id.split(".")[1],
        redirect_url: "code#wrong-state",
      })
    ).ok,
  ).toBe(false);
});

test("An existing Claude session keeps its available account when priorities change", async () => {
  const [a, b] = await Promise.all([ready(), ready()]);
  const c = config([a, b], { account_selection: "session_affinity" });
  const session = crypto.randomUUID();
  expect(await (await infer(c, session)).json()).toEqual({ token: a.id });
  c.providers[0].credentials[1].priority = 200;
  expect(await (await infer(c, session)).json()).toEqual({ token: a.id });
  expect(await (await infer(c)).json()).toEqual({ token: b.id });
});

test("Claude count-tokens has independent limits and preserves the native request", async () => {
  const a = await ready();
  const c = config([a]);
  usage.set(a.id, 100);
  expect((await infer(c)).status).toBe(429);
  usageFails = true;
  await a.stub.run({ action: "quota", force: true });
  const response = await infer(
    c,
    crypto.randomUUID(),
    "claude-sonnet-4-6",
    "messages/count_tokens",
  );
  expect(await response.json()).toEqual({ input_tokens: 42 });
  expect(sent).toHaveLength(0);
  expect(counted).toHaveLength(1);
  expect(counted[0].url).toBe(
    "https://api.anthropic.com/v1/messages/count_tokens?beta=true",
  );
  expect(counted[0].headers.get("authorization")).toBe(`Bearer ${a.id}`);
  expect(counted[0].headers.get("anthropic-beta")).toBe("custom");
  expect(JSON.parse(counted[0].body).unknown).toEqual({ keep: true });
});

test("Claude count-tokens rejection neither switches accounts nor cools Messages", async () => {
  const accounts = await Promise.all([ready(), ready()]);
  const c = config(accounts);
  countTokensRejected = true;
  messageHeaders = {
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-representative-claim": "five_hour",
    "anthropic-ratelimit-unified-reset": String(
      Math.ceil(Date.now() / 1000) + 600,
    ),
  };
  const response = await infer(
    c,
    crypto.randomUUID(),
    "claude-sonnet-4-6",
    "messages/count_tokens",
  );
  expect(response.status).toBe(429);
  expect(counted).toHaveLength(1);
  for (const account of accounts) {
    const view = await accountReply(
      account.stub.run({ action: "view" }),
      accountViewSchema,
    );
    expect(view.quota.claude_limits ?? []).toEqual([]);
  }
  messageHeaders = {};
  expect((await infer(c)).status).toBe(200);
});

test("Overage-only rejection preserves the upstream error without a subscription switch", async () => {
  const [a, b] = await Promise.all([ready(), ready()]);
  const c = config([a, b], { account_selection: "session_affinity" });
  reject.add(a.id);
  messageHeaders = {
    "anthropic-ratelimit-unified-representative-claim":
      "seven_day_overage_included",
    "anthropic-ratelimit-unified-7d-status": "allowed",
    "anthropic-ratelimit-unified-5h-utilization": "0.00",
    "anthropic-ratelimit-unified-7d_oi-status": "rejected",
    "anthropic-ratelimit-unified-overage-status": "rejected",
    "anthropic-ratelimit-unified-overage-disabled-reason":
      "org_spend_cap_reached",
  };
  const response = await infer(c);
  expect(response.status).toBe(429);
  expect(await response.json()).toEqual({
    type: "error",
    error: { type: "rate_limit_error", message: "quota exhausted" },
  });
  expect(sent).toHaveLength(1);
  reject.clear();
  messageHeaders = {};
  expect(await (await infer(c)).json()).toEqual({ token: a.id });
});

test.each([false, true])(
  "HTTP 200 quota observations persist without replay (SSE: %s)",
  async (useStream) => {
    const a = await ready();
    const c = config([a]);
    const until = (Math.ceil(Date.now() / 1000) + 600) * 1000;
    messageHeaders = {
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-representative-claim": "seven_day_opus",
      "anthropic-ratelimit-unified-reset": String(until / 1000),
      "anthropic-ratelimit-unified-overage-status": "allowed",
    };
    stream = useStream;
    const response = await infer(c, crypto.randomUUID(), "claude-opus-4-6");
    expect(response.status).toBe(200);
    if (useStream)
      expect(await response.text()).toContain("event: message_start\n");
    else expect(await response.json()).toEqual({ token: a.id });
    expect(sent).toHaveLength(1);
    await evictDurableObject(a.stub);
    const view = await accountReply(
      a.stub.run({ action: "view" }),
      accountViewSchema,
    );
    expect(view.quota.claude_limits).toEqual([{ model: "opus", until }]);
    expect(
      (await infer(c, crypto.randomUUID(), "claude-opus-4-6")).status,
    ).toBe(429);
    expect(sent).toHaveLength(1);
    messageHeaders = {};
    stream = false;
    expect((await infer(c)).status).toBe(200);
    expect(
      (
        await infer(
          config([a], { allow_extra_usage: true }),
          crypto.randomUUID(),
          "claude-opus-4-6",
        )
      ).status,
    ).toBe(200);
  },
);

test("Partial refresh retains the old refresh token and account identity across eviction", async () => {
  tokenLifetime = 30;
  const a = await ready();
  partialRefresh = true;
  const command = {
    action: "resolve" as const,
    connection: { provider_id: "claude", credential_id: a.id },
    proxy_configuration: { proxy_groups: [] },
  };
  expect((await a.stub.run(command)).ok).toBe(true);
  await evictDurableObject(a.stub);
  expect((await a.stub.run(command)).ok).toBe(true);
  const view = await accountReply(
    a.stub.run({ action: "view" }),
    accountViewSchema,
  );
  expect(view.claude?.account_id).toBe(a.id);
  expect(view.claude?.organization_id).toBe("org");
});

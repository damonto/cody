import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import {
  SiwcClient,
  SIWC_SCOPE,
  SIWC_REDIRECT_URI,
  siwcAuthorizationUrl,
} from "../src/providers/codex/siwc.ts";
import { validateSiwcRequest } from "../src/providers/codex/siwc-policy.ts";
import { codexAdapter } from "../src/providers/codex/index.ts";
import { siwcState } from "../src/providers/codex/partition.ts";
import { siwcAccount } from "../src/providers/codex/siwc-account.ts";
import { storedSchema, emptyQuota } from "../src/providers/oauth/state.ts";
import { readAccountSnapshot } from "../src/providers/oauth/reads.ts";
import {
  codexUsageLimitFromError,
  siwcUsageLimitResponse,
} from "../src/providers/codex/limits.ts";
import { inspectCodexResponse } from "../src/providers/codex/inspect.ts";
import { siwcHostId } from "../src/providers/codex/siwc-host.ts";
import { createSqliteDatabase } from "../src/platform/standard/sql/sqlite.ts";
import { SocksProxyError } from "../src/gateway/proxies/errors.ts";

const issuer = "https://auth.openai.com";
const metadata = {
  issuer,
  token_endpoint: `${issuer}/api/accounts/oauth/token`,
  jwks_uri: `${issuer}/.well-known/jwks.json`,
  revocation_endpoint: `${issuer}/api/accounts/oauth/revoke`,
};
const pair = await generateKeyPair("RS256");
const jwk = {
  ...(await exportJWK(pair.publicKey)),
  kid: "siwc-test",
  alg: "RS256",
};
async function signed(claims = {}, key = pair.privateKey) {
  return new SignJWT({
    nonce: "nonce",
    email: "operator@example.test",
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: "siwc-test" })
    .setIssuer(issuer)
    .setAudience("oaiapp_test")
    .setSubject("subject")
    .setExpirationTime("1h")
    .sign(key);
}
const pending = () => ({
  id: crypto.randomUUID(),
  state: "state",
  verifier: "verifier",
  challenge: "challenge",
  siwc: {
    authorization_generation: 1,
    native_generation: 0,
    nonce: "nonce",
    host_id: "urn:uuid:test-host",
    client_id: null,
    consent: false,
  },
});
function transport(options = {}) {
  const requests = [];
  return {
    requests,
    async send(request) {
      requests.push(request.clone());
      if (request.url.endsWith("/openid-configuration"))
        return Response.json(options.metadata ?? metadata);
      if (request.url.endsWith("/jwks.json"))
        return Response.json({ keys: [jwk] });
      if (request.url.endsWith("/token"))
        return Response.json(
          {
            access_token: "access",
            refresh_token: "rotated",
            id_token: await signed(options.claims),
            expires_in: 3600,
            token_type: "Bearer",
            scope: SIWC_SCOPE,
            ...options.tokens,
          },
          { status: options.status ?? 200 },
        );
      if (request.url.endsWith("/revoke")) return new Response(null);
      throw new Error(`Unexpected request ${request.url}`);
    },
  };
}

test("SIWC dynamic registration uses Cody, PKCE, nonce and an exact loopback redirect", () => {
  const session = pending();
  const url = new URL(siwcAuthorizationUrl(session));
  assert.equal(url.origin + url.pathname, `${issuer}/api/accounts/authorize`);
  assert.equal(url.searchParams.get("client_id"), "dynamic_agent_client");
  assert.equal(url.searchParams.get("agent_name_hint"), "Cody");
  assert.equal(url.searchParams.get("redirect_uri"), SIWC_REDIRECT_URI);
  assert.equal(url.searchParams.get("nonce"), "nonce");
  assert.equal(url.searchParams.get("resource"), "https://api.openai.com/v1");
  session.siwc.client_id = "oaiapp_test";
  assert.equal(
    new URL(siwcAuthorizationUrl(session)).searchParams.has("agent_name_hint"),
    false,
  );
  assert.equal(
    new URL(siwcAuthorizationUrl(session)).searchParams.has("prompt"),
    false,
  );
  session.siwc.consent = true;
  assert.equal(
    new URL(siwcAuthorizationUrl(session)).searchParams.get("prompt"),
    "consent",
  );
});

test("code exchange verifies a signed token and refresh uses its issued registration", async () => {
  const f = transport();
  const client = new SiwcClient(f.send, new AbortController().signal);
  const grant = await client.exchange("code", "oaiapp_test", pending());
  assert.deepEqual(grant.identity, {
    subject: "subject",
    email: "operator@example.test",
  });
  const exchange = new URLSearchParams(
    await f.requests
      .find((request) => request.url === metadata.token_endpoint)
      .clone()
      .text(),
  );
  assert.equal(exchange.get("client_id"), "oaiapp_test");
  assert.equal(exchange.get("redirect_uri"), SIWC_REDIRECT_URI);
  assert.equal(exchange.get("code_verifier"), "verifier");
  assert.equal(exchange.has("client_secret"), false);
  await client.refresh("refresh", "oaiapp_test", "subject");
  const forms = await Promise.all(
    f.requests
      .filter((request) => request.url === metadata.token_endpoint)
      .map((request) => request.clone().text()),
  );
  const refresh = new URLSearchParams(forms.at(-1));
  assert.equal(refresh.get("resource"), "https://api.openai.com/v1");
  assert.equal(refresh.has("scope"), false);
  await client.revoke("rotated", "oaiapp_test");
  assert.equal(
    new URLSearchParams(await f.requests.at(-1).text()).get("token_type_hint"),
    "refresh_token",
  );
});

for (const [name, claims] of [
  ["nonce", { nonce: "other" }],
  ["audience", { aud: "other" }],
  ["issuer", { iss: "https://attacker.test" }],
  ["expiry", { exp: 1 }],
  ["subject", { sub: "" }],
]) {
  test(`SIWC rejects an invalid ${name}`, async () => {
    const token = await new SignJWT({
      sub: "subject",
      aud: "oaiapp_test",
      iss: issuer,
      exp: Math.floor(Date.now() / 1000) + 3600,
      nonce: "nonce",
      ...claims,
    })
      .setProtectedHeader({ alg: "RS256", kid: "siwc-test" })
      .sign(pair.privateKey);
    const f = transport({ tokens: { id_token: token } });
    await assert.rejects(
      new SiwcClient(f.send, new AbortController().signal).exchange(
        "code",
        "oaiapp_test",
        pending(),
      ),
    );
  });
}
test("SIWC rejects forged signatures and discovery credential redirection", async () => {
  const wrong = await generateKeyPair("RS256");
  const f = transport({
    tokens: { id_token: await signed({}, wrong.privateKey) },
  });
  await assert.rejects(
    new SiwcClient(f.send, new AbortController().signal).exchange(
      "code",
      "oaiapp_test",
      pending(),
    ),
  );
  const redirected = transport({
    metadata: { ...metadata, token_endpoint: "https://attacker.test/token" },
  });
  await assert.rejects(
    new SiwcClient(redirected.send, new AbortController().signal).exchange(
      "code",
      "oaiapp_test",
      pending(),
    ),
  );
  assert.equal(redirected.requests.length, 1);
});

const valid = { model: "gpt-test", input: [], stream: true, store: false };
test("SIWC rejects each video wire form before forwarding", () => {
  const cases = [
    [
      { tools: [{ type: "namespace", tools: [{ type: "video_read" }] }] },
      "tools[0].tools[0]",
    ],
    [{ tool_choice: { type: "video_read" } }, "tool_choice"],
    [
      {
        input: [
          {
            role: "user",
            content: [{ type: "input_video_reference", file_id: "file-test" }],
          },
        ],
      },
      "input[0].content[0].type",
    ],
    [{ input: [{ type: "video_read_call_output" }] }, "input[0].type"],
  ];
  for (const [body, param] of cases)
    for (const transport of ["http", "websocket"]) {
      const payload = { ...valid, ...body };
      if (transport === "websocket") delete payload.stream;
      assert.throws(
        () =>
          validateSiwcRequest({ endpoint: "responses", transport, payload }),
        { code: "siwc_unsupported_capability", param },
      );
    }
});

test("SIWC checks audio in the tool result output array used by Codex", () => {
  for (const type of ["function_call_output", "custom_tool_call_output"]) {
    const input = [
      {
        type,
        call_id: "call_1",
        output: [
          { type: "input_text", text: "recording" },
          { type: "input_audio", file_id: "file_audio" },
        ],
      },
    ];
    assert.throws(
      () =>
        validateSiwcRequest({
          endpoint: "responses",
          transport: "http",
          payload: { ...valid, input },
        }),
      {
        code: "siwc_unsupported_capability",
        param: "input[0].output[1].type",
      },
    );
  }
});
test("SIWC validates HTTP/WS independently and preserves unknown input", () => {
  const body = {
    ...valid,
    future_option: { nested: true },
    tools: [{ type: "namespace", tools: [{ type: "function", name: "test" }] }],
  };
  const copy = structuredClone(body);
  validateSiwcRequest({
    endpoint: "responses",
    transport: "http",
    payload: body,
  });
  assert.deepEqual(body, copy);
  for (const [field, value] of [
    ["stream", false],
    ["store", true],
    ["input", "text"],
    ["temperature", 0],
    ["previous_response_id", "resp_old"],
    ["tools", [{ type: "tool_search" }]],
    ["tools", [{ type: "function" }]],
    ["input", [{ role: "system", content: "test" }]],
  ])
    assert.throws(
      () =>
        validateSiwcRequest({
          endpoint: "responses",
          transport: "http",
          payload: { ...valid, [field]: value },
        }),
      (error) => error.status === 400 && error.param.startsWith(field),
    );
  const ws = {
    input: [],
    store: false,
    previous_response_id: "same-connection",
  };
  validateSiwcRequest({
    endpoint: "responses",
    transport: "websocket",
    payload: ws,
  });
  assert.throws(() =>
    validateSiwcRequest({
      endpoint: "responses",
      transport: "websocket",
      payload: { ...ws, stream: true },
    }),
  );
  assert.throws(() =>
    validateSiwcRequest({
      endpoint: "responses/compact",
      transport: "http",
      payload: valid,
    }),
  );
});

test("SIWC adapter never forwards native workspace authentication and filters hidden models", async () => {
  const credential = {
    mode: "siwc",
    type: "oauth",
    provider: "codex",
    account_ref: crypto.randomUUID(),
    siwc_subject: "subject",
    generation: 1,
    token: "access",
  };
  const request = new Request(
    "https://gateway.test/v1/responses?custom=preserved",
    {
      headers: {
        authorization: "Bearer client-secret",
        "chatgpt-account-id": "wrong",
        "x-openai-fedramp": "true",
        "x-app": "unchanged",
      },
    },
  );
  const prepared = codexAdapter.prepare({}, credential, {
    request,
    endpoint: "responses",
    transport: "http",
    payload: valid,
  });
  assert.equal(
    prepared.url,
    "https://api.openai.com/v1/responses?custom=preserved",
  );
  assert.equal(prepared.body, undefined);
  assert.equal(prepared.headers.get("authorization"), "Bearer access");
  assert.equal(prepared.headers.has("chatgpt-account-id"), false);
  assert.equal(prepared.headers.has("x-openai-fedramp"), false);
  assert.equal(prepared.headers.get("x-app"), "unchanged");
  const socket = codexAdapter.prepare({}, credential, {
    request,
    endpoint: "responses",
    transport: "websocket",
  });
  const steer = {
    type: "response.steer",
    previous_response_id: "resp_parent",
    input: "Continue",
  };
  const original = structuredClone(steer);
  socket.validateWebSocketRequest(steer);
  assert.deepEqual(steer, original);
  for (const [body, param] of [
    [{ input: [{ type: "configuration_update" }] }, "input[0].type"],
    [{ tools: [{ type: "video_read" }] }, "tools[0]"],
    [
      { input: [{ type: "message", content: [{ type: "input_audio" }] }] },
      "input[0].content[0].type",
    ],
  ])
    assert.throws(
      () => socket.validateWebSocketRequest({ ...steer, ...body }),
      {
        code: "siwc_unsupported_capability",
        param,
      },
    );
  const models = codexAdapter.prepare({}, credential, {
    request,
    endpoint: "models",
    transport: "http",
  });
  assert.deepEqual(
    models
      .parseModels({
        models: [
          { slug: "shown", visibility: "list" },
          { slug: "hidden", visibility: "hide" },
        ],
      })
      .data.map((model) => model.id),
    ["shown"],
  );
});

test("SIWC quota cooldown honors Retry-After without inventing a subscription reset", async () => {
  const error = {
    error: { code: "subscription_sharing_usage_limit_exceeded" },
  };
  const now = Date.now();
  assert.equal(
    codexUsageLimitFromError(error, () => null, now, "siwc").resets_at,
    now + 60_000,
  );
  assert.equal(
    codexUsageLimitFromError(
      error,
      (name) => (name === "retry-after" ? "120" : null),
      now,
      "siwc",
    ).resets_at,
    now + 120_000,
  );
  assert.equal(
    codexUsageLimitFromError(error, () => null, now, "native"),
    undefined,
  );
  const bytes = JSON.stringify(error);
  const inspection = await inspectCodexResponse(
    new Response(bytes, {
      status: 429,
      headers: { "content-type": "application/json" },
    }),
    { mode: "siwc", signal: new AbortController().signal },
  );
  assert.equal(inspection.usageLimit.code, error.error.code);
  assert.equal(await inspection.response.text(), bytes);
  const synthetic = await siwcUsageLimitResponse("request").json();
  assert.equal("resets_at" in synthetic.error, false);
});

test("host identity is stable across concurrent SQL callers and stays deployment-local", async () => {
  const open = async () => {
    const db = await createSqliteDatabase(":memory:");
    await db.exec(
      await readFile(
        new URL("../migrations/d1/0017_siwc_host.sql", import.meta.url),
        "utf8",
      ),
    );
    return db;
  };
  const db = await open();
  const other = await open();
  try {
    const ids = await Promise.all(
      Array.from({ length: 10 }, () => siwcHostId(db)),
    );
    assert.equal(new Set(ids).size, 1);
    assert.notEqual(ids[0], await siwcHostId(other));
  } finally {
    await db.close();
    await other.close();
  }
});

function accountFixture(options = {}) {
  const session = {
    ...pending(),
    actor: "operator",
    status: "pending",
    expires_at: Date.now() + 600000,
    connection: { provider_id: "codex", credential_id: "credential" },
    error: null,
    tokens: null,
    identity: null,
    next_at: Date.now(),
    flow: "siwc_bind",
    target_generation: 0,
    device_auth_id: null,
    user_code: null,
    poll_interval_ms: 5000,
  };
  let account = storedSchema.parse({
    account_ref: crypto.randomUUID(),
    provider_id: "codex",
    provider_type: "codex",
    generation: 0,
    authorization_generation: 1,
    status: "ready",
    connection: session.connection,
    tokens: {
      access_token: "native-access",
      refresh_token: "native-refresh",
      expires_at: Date.now() + 3600000,
    },
    identity: {
      id: "native-workspace:native-user",
      email: "operator@example.test",
    },
    codex: {
      mode: "native",
      account_id: "native-workspace",
      user_id: "native-user",
      plan_type: "plus",
      subscription_active_until: null,
    },
    session,
    error: null,
    models: [],
    models_updated_at: null,
    models_error: null,
    quota: emptyQuota(),
  });
  const update = async (field, generation, change) => {
    assert.equal(account[field], generation, "generation fence");
    const next = structuredClone(account);
    await change(next);
    account = storedSchema.parse(next);
  };
  const network = transport(options);
  const rawState = {
    current: () => account,
    update: (generation, run, mode) =>
      update(
        mode === "siwc" ? "siwc_generation" : "generation",
        generation,
        run,
      ),
    updateAuthorization: (generation, run) =>
      update("authorization_generation", generation, run),
    replaceCredentials: (generation, _inherit, run) =>
      update("authorization_generation", generation, run),
  };
  const state = siwcState(rawState);
  const provider = siwcAccount(state, {
    outbound: async () => [network.send, new AbortController().signal],
    hostId: async () => "urn:uuid:stable-host",
  });

  return {
    state,
    provider,
    network,
    native: rawState,
    raw: () => account,
    update: (field, generation, run) =>
      field === "generation"
        ? state.update(generation, run)
        : state.updateAuthorization(generation, run),
  };
}

test("registration state excludes other identities and direct permission gates readiness", async () => {
  for (const enabled of [true, false]) {
    const f = accountFixture();
    await f.provider.authorization.siwc.prepare(
      f.state.current().session,
      false,
    );
    const session = f.state.current().session;
    const registration = {
      issuer,
      subject: "subject",
      client_id: "oaiapp_test",
      scopes: enabled ? SIWC_SCOPE.split(" ") : ["openid"],
    };
    await f.update("authorization_generation", 1, (account) => {
      account.codex_quota_sync.full_observed_at = 123;
      account.session.status = "initializing";
      account.session.siwc.registration = registration;
      account.session.tokens = {
        access_token: "secret-access",
        refresh_token: "secret-refresh",
        expires_at: Date.now() + 3600000,
      };
    });
    await f.provider.authorization.initialize();
    const current = f.state.current();
    assert.equal(current.codex_quota_sync.full_observed_at, 0);
    assert.equal(current.codex.mode, "siwc");
    assert.equal(current.codex.account_id, null);
    assert.equal(current.codex.plan_usage_enabled, enabled);
    assert.deepEqual(
      readAccountSnapshot(f.raw(), { action: "readiness", mode: "siwc" }).data,
      { ready: enabled, codex_mode: "siwc", generation: current.generation },
    );
    assert.equal(
      JSON.stringify(readAccountSnapshot(current, { action: "view" })).includes(
        "secret-access",
      ),
      false,
    );
    assert.equal(current.session.siwc, undefined);
    // Same email and subject cannot replace a different issued registration.
    await f.update("generation", current.generation, (account) => {
      account.session = {
        ...session,
        status: "initializing",
        siwc: {
          ...session.siwc,
          registration: { ...registration, client_id: "oaiapp_other" },
        },
        tokens: {
          access_token: "new",
          refresh_token: "new-refresh",
          expires_at: Date.now() + 3600000,
        },
      };
    });
    await assert.rejects(
      f.provider.authorization.initialize(),
      /different ChatGPT registration/,
    );
    assert.equal(f.state.current().tokens.access_token, "secret-access");
  }
});

test("SIWC callback rejects missing, duplicate and changed issued IDs before token exchange", async () => {
  const f = accountFixture();
  await f.provider.authorization.siwc.prepare(f.state.current().session, false);
  for (const query of [
    "",
    "client_id=dynamic_agent_client",
    "client_id=a&client_id=b",
  ])
    await assert.rejects(
      f.provider.authorization.siwc.exchange(
        "code",
        f.state.current().session,
        new URL(`${SIWC_REDIRECT_URI}?${query}`),
      ),
    );
  assert.equal(f.network.requests.length, 0);
  await f.update("authorization_generation", 1, (account) => {
    account.session.siwc.client_id = "oaiapp_test";
  });
  await assert.rejects(
    f.provider.authorization.siwc.exchange(
      "code",
      f.state.current().session,
      new URL(`${SIWC_REDIRECT_URI}?client_id=oaiapp_other`),
    ),
  );
});

test("native automatic resets ignore SIWC credentials excluded by the current request", async () => {
  const { ProviderHealthCore } =
    await import("../src/gateway/health/provider-health.ts");
  const { recordCredentialQuotaCooldown, getCredentialAvailability } =
    await import("../src/gateway/health/health.ts");
  const { restoreCodexAccount } =
    await import("../src/providers/codex/exhaustion.ts");
  const { parseConfig } = await import("../src/config/store.ts");
  const { accountViewSchema } =
    await import("../src/providers/oauth/schema.ts");
  const nativeRef = crypto.randomUUID();
  const siwcRef = crypto.randomUUID();
  const config = parseConfig({
    providers: [
      {
        id: "codex",
        type: "codex",
        disabled: false,
        auto_consume_resets: true,
        priority: 100,
        models: ["gpt-test"],
        credentials: [nativeRef, siwcRef].map((ref, index) => ({
          id: `credential-${index}`,
          priority: 100,
          disabled: false,
          auth: { type: "oauth", account_ref: ref },
        })),
      },
    ],
    api_keys: [],
  });
  const provider = config.providers[0];
  const view = accountViewSchema.parse({
    account_ref: nativeRef,
    provider_id: provider.id,
    status: "ready",
    email: null,
    codex: {
      account_id: "native-workspace",
      user_id: null,
      plan_type: null,
      subscription_active_until: null,
    },
    expires_at: Date.now() + 3600000,
    error: null,
    models: [],
    models_updated_at: null,
    models_error: null,
    quota: {
      ...emptyQuota(),
      reset_credits: {
        available_count: 1,
        error: null,
        updated_at: Date.now(),
        credits: [
          {
            id: "mock-credit",
            reset_type: null,
            status: "available",
            granted_at: null,
            expires_at: new Date(Date.now() + 3600000).toISOString(),
            title: null,
            description: null,
          },
        ],
      },
    },
  });
  let consumed = 0;
  const objects = new Map();
  const env = {
    LOG_LEVEL: "off",
    HEALTH: {
      getByName(name) {
        if (!objects.has(name)) {
          const values = new Map();
          const storage = {
            get: async (key) => values.get(key),
            put: async (key, value) => {
              values.set(key, value);
            },
            delete: async (key) => values.delete(key),
            transaction: async (run) => run(storage),
          };
          objects.set(
            name,
            new ProviderHealthCore({ storage }, { LOG_LEVEL: "off" }),
          );
        }
        return objects.get(name);
      },
    },
    PROVIDER_OAUTH_ACCOUNT: {
      getByName(ref) {
        assert.equal(ref, nativeRef);
        return {
          async run(command) {
            if (command.action === "consume_reset") {
              consumed++;
              return {
                ok: true,
                data: {
                  result: { code: "reset", windows_reset: 1 },
                  account: view,
                },
              };
            }
            assert.equal(command.action, "reset_credits");
            return { ok: true, data: view };
          },
        };
      },
    },
  };
  const until = Date.now() + 600000;
  await recordCredentialQuotaCooldown(env, provider.id, "credential-0", until);
  const selection = {
    checks: [],
    credentialChecks: [
      {
        provider_id: provider.id,
        credential_id: "credential-0",
        available: false,
        reason: "cooling",
        codex_mode: "native",
        cooldown_reason: "quota",
        cooling_until: until,
      },
      {
        provider_id: provider.id,
        credential_id: "credential-1",
        available: false,
        reason: "request_unsupported",
        codex_mode: "siwc",
      },
    ],
  };
  assert.equal(
    await restoreCodexAccount(
      env,
      config,
      [{ provider, credentials: provider.credentials }],
      selection,
      new Set(),
      true,
      "mock-reset",
    ),
    true,
  );
  assert.equal(consumed, 1);
  assert.equal(
    (await getCredentialAvailability(env, provider.id, "credential-0"))
      .available,
    true,
  );
});

test("SIWC metadata preserves non-JSON rejection statuses for authentication recovery", async () => {
  for (const status of [401, 403, 503]) {
    const client = new SiwcClient(
      async () => new Response("upstream rejected the request", { status }),
      new AbortController().signal,
    );
    await assert.rejects(
      client.models("access"),
      (error) => error.status === status,
    );
  }
  const client = new SiwcClient(
    async () => new Response("invalid successful JSON"),
    new AbortController().signal,
  );
  await assert.rejects(
    client.models("access"),
    (error) => error.status === 502,
  );
});

test("SIWC code exchange requires the pending nonce before any network I/O", async () => {
  const f = transport();
  const session = pending();
  delete session.siwc;
  await assert.rejects(
    new SiwcClient(f.send, new AbortController().signal).exchange(
      "code",
      "oaiapp_test",
      session,
    ),
    (error) => error.status === 409,
  );
  assert.equal(f.requests.length, 0);
});

async function initializeBinding(f) {
  await f.provider.authorization.siwc.prepare(f.state.current().session, false);
  await f.state.updateAuthorization(
    f.raw().authorization_generation,
    (account) => {
      account.session.status = "initializing";
      account.session.siwc.registration = {
        issuer,
        subject: "subject",
        client_id: "oaiapp_test",
        scopes: SIWC_SCOPE.split(" "),
      };
      account.session.tokens = {
        access_token: "siwc-access",
        refresh_token: "siwc-refresh",
        expires_at: Date.now() + 3600000,
      };
    },
  );
  await f.provider.authorization.initialize();
}

test("SIWC binding preserves native tokens and quota committed during authorization", async () => {
  const f = accountFixture();
  await f.native.update(f.raw().generation, (account) => {
    account.tokens.refresh_token = "latest-native-refresh";
    account.quota.last_error = "native quota retained";
    account.models = [
      {
        id: "native-model",
        display_name: "Native",
        input_token_limit: null,
        output_token_limit: null,
        supports_images: null,
        supports_thinking: null,
      },
    ];
  });
  await initializeBinding(f);
  assert.equal(f.raw().tokens.access_token, "native-access");
  assert.equal(f.raw().tokens.refresh_token, "latest-native-refresh");
  assert.equal(f.raw().quota.last_error, "native quota retained");
  assert.equal(f.raw().models[0].id, "native-model");
  assert.equal(f.raw().codex.account_id, "native-workspace");
  assert.equal(f.raw().siwc.tokens.access_token, "siwc-access");
  assert.equal(f.raw().generation, 0);
  assert.equal(f.raw().siwc_generation, 1);
});

test("a revoked SIWC grant leaves native credentials ready and cannot inherit native tokens", async () => {
  const f = accountFixture({ status: 400, tokens: { error: "invalid_grant" } });
  await initializeBinding(f);
  const active = f.state.current();
  await assert.rejects(
    f.provider.refresh(active.generation, active.tokens),
    /expired or was revoked/,
  );
  assert.equal(f.raw().siwc.status, "needs_reauthorization");
  assert.equal(f.raw().siwc.tokens, null);
  assert.equal(f.raw().status, "ready");
  assert.equal(f.raw().tokens.access_token, "native-access");
  assert.equal(f.raw().tokens.refresh_token, "native-refresh");
});

test("SIWC retains server renewal windows and validates integral token lifetimes", async () => {
  const earliest = Math.floor(Date.now() / 1000) + 3590;
  for (const value of [
    earliest,
    String(earliest),
    new Date(earliest * 1000).toISOString(),
  ]) {
    const f = transport({
      tokens: { earliest_refresh_at: value, expires_in: "3600" },
    });
    const grant = await new SiwcClient(
      f.send,
      new AbortController().signal,
    ).refresh("refresh", "oaiapp_test", "subject");
    assert.equal(grant.tokens.earliest_refresh_at, earliest * 1000);
  }
  for (const expires_in of [3600.5, "Infinity", 1e20, true, null]) {
    const f = transport({ tokens: { expires_in } });
    await assert.rejects(
      new SiwcClient(f.send, new AbortController().signal).refresh(
        "refresh",
        "oaiapp_test",
        "subject",
      ),
    );
  }
});

test("SIWC defers both proactive and forced renewal before the server window", async () => {
  const f = accountFixture();
  await initializeBinding(f);
  const now = Date.now();
  await f.state.update(f.state.current().generation, (account) => {
    account.tokens.expires_at = now + 60_000;
    account.tokens.earliest_refresh_at = now + 50_000;
  });
  const command = {
    action: "resolve",
    mode: "siwc",
    connection: f.raw().connection,
  };
  const projected = readAccountSnapshot(f.raw(), command, now);
  assert.equal(projected.ok, true);
  assert.equal(projected.data.token, "siwc-access");
  const active = f.state.current();
  await assert.rejects(f.provider.refresh(active.generation, active.tokens), {
    code: "refresh_not_ready",
  });
  assert.equal(
    f.network.requests.filter((request) => request.url.endsWith("/token"))
      .length,
    0,
  );
  assert.equal(f.raw().siwc.codex_refresh, null);
});

test("an uncertain SIWC refresh cannot replay or alter the native partition", async () => {
  const f = accountFixture({
    status: 503,
    tokens: { error: "temporarily_unavailable" },
  });
  await initializeBinding(f);
  const native = structuredClone(f.raw().tokens);
  const active = f.state.current();
  await assert.rejects(f.provider.refresh(active.generation, active.tokens));
  assert.equal(f.raw().siwc.codex_refresh.status, "pending");
  await assert.rejects(f.provider.refresh(active.generation, active.tokens), {
    code: "refresh_outcome_unknown",
  });
  assert.equal(
    f.network.requests.filter((request) => request.url.endsWith("/token"))
      .length,
    1,
  );
  assert.deepEqual(f.raw().tokens, native);
  assert.equal(f.raw().codex_refresh, null);
});

test("an ID-token verification connection failure cannot release an already consumed SIWC grant", async (t) => {
  const f = accountFixture();
  await initializeBinding(f);
  const send = f.network.send;
  t.mock.method(f.network, "send", async (request) => {
    if (request.url.endsWith("/jwks.json"))
      throw new SocksProxyError("mock JWKS connection failed");
    return send(request);
  });
  const active = f.state.current();
  await assert.rejects(f.provider.refresh(active.generation, active.tokens));
  assert.equal(f.raw().siwc.codex_refresh.status, "pending");
  await assert.rejects(f.provider.refresh(active.generation, active.tokens), {
    code: "refresh_outcome_unknown",
  });
  assert.equal(
    f.network.requests.filter((request) => request.url.endsWith("/token"))
      .length,
    1,
  );
});

test("SIWC disconnect clears its tokens before waiting for remote revocation", async (t) => {
  const f = accountFixture();
  await initializeBinding(f);
  const before = structuredClone(f.raw());
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const send = f.network.send;
  t.mock.method(f.network, "send", async (request) => {
    if (request.url.endsWith("/revoke")) {
      started.resolve();
      await release.promise;
    }
    return send(request);
  });
  const disconnect = f.provider.disconnect();
  await started.promise;
  try {
    assert.equal(f.raw().siwc.tokens, null);
    assert.equal(f.raw().siwc.status, "disconnected");
    assert.equal(f.raw().siwc_generation, before.siwc_generation + 1);
    assert.deepEqual(f.raw().tokens, before.tokens);
    assert.deepEqual(f.raw().quota, before.quota);
    assert.equal(f.raw().generation, before.generation);
    assert.equal(f.raw().status, "ready");
    assert.equal(
      readAccountSnapshot(f.raw(), { action: "readiness", mode: "siwc" }).data
        .ready,
      false,
    );
  } finally {
    release.resolve();
    await disconnect;
  }
});

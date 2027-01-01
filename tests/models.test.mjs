import { MAX_MODEL_CATALOG_BODY_BYTES } from "../src/shared/payload-limits.ts";
import assert from "node:assert/strict";
import test from "node:test";

import {
  credentialIsAvailable,
  ProviderHealthState,
} from "../src/gateway/health/health.ts";
import { withModelCatalogFixture } from "./helpers/model-catalog.mjs";
import catalogFixture from "./helpers/model-catalog.json" with { type: "json" };
import catalog from "../src/gateway/catalog/models.json" with { type: "json" };
import { codexDefaultInstructions } from "../src/gateway/catalog/codex/default-instructions.ts";

const {
  aggregateStandardModels,
  clearModelsCacheForTests,
  handleModels,
  MODEL_CATALOG_CONCURRENCY,
  modelsFormatFor,
} = await withModelCatalogFixture(
  () => import("../src/gateway/catalog/models.ts"),
);
const { modelCatalogSchema } =
  await import("../src/gateway/catalog/metadata.ts");

const results = [
  {
    provider: { id: "primary", models: ["upstream-chat"] },
    success: true,
    models: [
      {
        id: "upstream-chat",
        raw: { id: "upstream-chat", object: "model", owned_by: "newapi" },
      },
    ],
  },
];

test("standard aggregation adds a route without hiding the upstream model", () => {
  const models = aggregateStandardModels(
    results,
    new Map([["primary", { "gpt-5.6-sol": { model: "upstream-chat" } }]]),
  );
  assert.deepEqual(
    models.map((model) => model.id),
    ["upstream-chat", "gpt-5.6-sol"],
  );
});

test("standard aggregation honors route provider constraints", () => {
  const models = aggregateStandardModels(
    results,
    new Map([
      [
        "primary",
        { "gpt-5.6-sol": { model: "upstream-chat", providers: ["secondary"] } },
      ],
    ]),
  );
  assert.deepEqual(
    models.map((model) => model.id),
    ["upstream-chat"],
  );
});

test("a self-route hides a model supplied only by disallowed providers", () => {
  const routes = {
    "upstream-chat": { model: "upstream-chat", providers: ["secondary"] },
  };
  assert.deepEqual(
    aggregateStandardModels(results, new Map([["primary", routes]])),
    [],
  );

  const secondaryResults = [
    {
      ...results[0],
      provider: { id: "secondary", models: ["upstream-chat"] },
    },
  ];
  assert.deepEqual(
    aggregateStandardModels(
      secondaryResults,
      new Map([["secondary", routes]]),
    ).map((model) => model.id),
    ["upstream-chat"],
  );
});

test("standard aggregation resolves routes per provider", () => {
  const primaryResults = [
    {
      provider: { id: "primary", models: ["review-model", "upstream-chat"] },
      success: true,
      models: [
        {
          id: "review-model",
          raw: { id: "review-model", object: "model", owned_by: "primary" },
        },
        {
          id: "upstream-chat",
          raw: { id: "upstream-chat", object: "model", owned_by: "newapi" },
        },
      ],
    },
    {
      provider: { id: "secondary", models: ["upstream-chat"] },
      success: true,
      models: [
        {
          id: "upstream-chat",
          raw: { id: "upstream-chat", object: "model", owned_by: "newapi" },
        },
      ],
    },
  ];
  const models = aggregateStandardModels(
    primaryResults,
    new Map([
      ["primary", { "gpt-5.6-sol": { model: "review-model" } }],
      ["secondary", { "gpt-5.6-sol": { model: "upstream-chat" } }],
    ]),
  );
  assert.deepEqual(
    models.map((model) => model.id),
    ["review-model", "gpt-5.6-sol", "upstream-chat"],
  );
});

test("catalog metadata rejects duplicate IDs, unknown efforts, and invalid context windows", () => {
  assert.deepEqual(modelCatalogSchema.parse(catalog), catalog);
  const [model] = catalogFixture.models;
  for (const [models, pattern] of [
    [[model, model], /Model IDs must be unique/],
    [
      [{ ...model, supported_reasoning_levels: ["extreme"] }],
      /supported_reasoning_levels/,
    ],
    [[{ ...model, context_window: 0 }], /context_window/],
    [
      [{ ...model, max_context_window: model.context_window - 1 }],
      /max_context_window/,
    ],
    [[{ ...model, supports_search_tool: true }], /Unrecognized key/],
  ]) {
    assert.throws(() => modelCatalogSchema.parse({ models }), pattern);
  }
});

test("Codex uses the visible route's catalog windows for a namespaced upstream model", async (t) => {
  const slug = "deepseek-v4.1-flash";
  const upstreamId = `deepseek/${slug}`;
  const config = modelConfig();
  config.providers[0].models = [upstreamId];
  config.model_routes = { [slug]: { model: upstreamId } };
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: [{ id: upstreamId, context_window: 1_048_576 }] }),
  );
  const { env } = healthEnvironment();
  const response = await handleModels(
    new Request("https://gateway.example/v1/models", {
      headers: { "user-agent": "Codex CLI" },
    }),
    env,
    config,
    config.api_keys[0],
  );
  assert.equal(response.status, 200);
  const { models } = await response.json();
  assert.deepEqual(
    models.map((model) => model.slug),
    [slug],
  );
  assert.equal(models[0].context_window, 500_000);
  assert.equal(models[0].max_context_window, 1_048_576);
});

test("the same catalog metadata serves Codex and Anthropic routes", async (t) => {
  const config = modelConfig();
  config.providers[0].models = [
    "gpt-6.2-sol",
    "gemini-3.8-flash",
    "gpt-daybreak-blue-latest",
    "gpt-daybreak-red-latest",
    "other",
    "glm-5.3",
  ];
  config.model_routes["public-sol"] = { model: "gpt-6.2-sol" };
  config.model_routes["codex-auto-review"].model = "other";
  const { env } = healthEnvironment();
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      data: [
        {
          id: "gpt-6.2-sol",
          input_modalities: ["text", "pdf"],
          context_window: 300_000,
          max_context_window: 300_000,
          priority: 17,
        },
        {
          id: "gemini-3.8-flash",
          priority: 4.5,
          auto_review_model_override: "upstream-reviewer",
          default_reasoning_level: null,
          supported_reasoning_levels: [{ effort: 42 }],
        },
        { id: "gpt-daybreak-blue-latest" },
        { id: "gpt-daybreak-red-latest" },
        { id: "other" },
      ],
    }),
  );
  const getModels = async (userAgent) => {
    const response = await handleModels(
      new Request("https://gateway.example/v1/models", {
        headers: { "user-agent": userAgent },
      }),
      env,
      config,
      config.api_keys[0],
    );
    assert.equal(response.status, 200);
    return response.json();
  };

  const codex = await getModels("Codex CLI");
  assert.deepEqual(
    codex.models.map(({ slug }) => slug),
    [
      "gpt-6.2-sol",
      "public-sol",
      "gemini-3.8-flash",
      "gpt-daybreak-blue-latest",
      "gpt-daybreak-red-latest",
      "codex-auto-review",
    ],
  );
  assert.ok(
    codex.models.slice(3).every(({ visibility }) => visibility === "hide"),
  );
  const sol = codex.models[1];
  assert.equal(sol.display_name, "GPT-6.2-Sol");
  assert.equal(sol.auto_review_model_override, "codex-auto-review");
  assert.equal(sol.context_window, 500_000);
  assert.equal(sol.max_context_window, 872_000);
  assert.equal(sol.priority, 17);
  assert.equal(sol.default_reasoning_level, "medium");
  assert.equal(sol.supports_experimental_context, false);
  assert.deepEqual(sol.input_modalities, ["text"]);
  assert.equal(
    sol.model_messages.instructions_template,
    codexDefaultInstructions,
  );
  assert.deepEqual(
    sol.supported_reasoning_levels.map(({ effort }) => effort),
    ["low", "medium", "high", "xhigh", "max", "ultra"],
  );
  assert.ok(
    sol.supported_reasoning_levels.every(({ description }) => description),
  );
  const gemini = codex.models[2];
  assert.equal(gemini.priority, 501);
  assert.equal(gemini.auto_review_model_override, "upstream-reviewer");
  assert.equal(gemini.default_reasoning_level, null);
  assert.deepEqual(
    gemini.supported_reasoning_levels.map(({ effort }) => effort),
    ["low", "medium", "high"],
  );

  const anthropic = await getModels("Claude Code");
  assert.ok(
    !anthropic.data.some(({ id }) =>
      ["codex-auto-review", "glm-5.3", "other"].includes(id),
    ),
  );
  const alias = anthropic.data.find(({ id }) => id === "public-sol");
  assert.equal(alias.name, "public-sol");
  assert.equal(alias.display_name, sol.display_name);
  assert.equal(alias.max_input_tokens, 300_000);
  assert.equal(alias.capabilities.image_input.supported, false);
  assert.equal(alias.capabilities.pdf_input.supported, true);
  assert.equal(alias.capabilities.effort.xhigh.supported, true);
  assert.ok(!Object.hasOwn(alias.capabilities.effort, "ultra"));
  assert.equal(
    anthropic.data.find(({ id }) => id === "gemini-3.8-flash").supports1m,
    true,
  );
});

test("Codex defaults to the review alias only when the client can see it", async (t) => {
  const config = modelConfig(2);
  const models = [
    { slug: "main" },
    { slug: "unset", auto_review_model_override: null },
    { slug: "custom", auto_review_model_override: "other-reviewer" },
  ];
  config.providers[1].models = models.map(({ slug }) => slug);
  t.mock.method(globalThis, "fetch", async (request) => {
    if (new URL(request.url).hostname === "provider-0.example")
      return Response.json({ data: [{ id: "model" }] });
    return Response.json({ models });
  });
  const { env } = healthEnvironment();
  const discover = async (client) => {
    const request = new Request("https://gateway.example/v1/models", {
      headers: { "user-agent": "Codex CLI" },
    });
    const response = await handleModels(request, env, config, client);
    assert.equal(response.status, 200);
    const payload = await response.json();
    return payload.models.map(({ slug, auto_review_model_override }) => [
      slug,
      auto_review_model_override,
    ]);
  };

  const [client] = config.api_keys;
  assert.deepEqual(await discover(client), [
    ["codex-auto-review", undefined],
    ["main", "codex-auto-review"],
    ["unset", "codex-auto-review"],
    ["custom", "other-reviewer"],
  ]);
  assert.deepEqual(
    await discover({ ...client, id: "limited", providers: ["provider-1"] }),
    [
      ["main", undefined],
      ["unset", null],
      ["custom", "other-reviewer"],
    ],
  );
});

test("Codex catalog recognition uses the upstream envelope before deduplication", async (t) => {
  const config = modelConfig(2);
  config.providers[0].models = ["shared", "standard-only"];
  config.providers[1].models = ["shared"];
  config.model_routes.alias = { model: "shared" };
  t.mock.method(globalThis, "fetch", async (request) => {
    if (new URL(request.url).hostname === "provider-0.example")
      return Response.json({
        data: [
          {
            id: "shared",
            slug: "shared",
            type: "model",
            display_name: "Anthropic metadata",
            capabilities: null,
          },
          {
            id: "standard-only",
            slug: "standard-only",
            codex: { slug: "standard-only", display_name: "Nested extension" },
          },
        ],
      });
    return Response.json({
      models: [
        {
          slug: "shared",
          id: "vendor-id",
          display_name: "Codex metadata",
          context_window: 128_000,
          max_input_tokens: 256_000,
        },
      ],
    });
  });
  const { env } = healthEnvironment();
  const getModels = async (userAgent) => {
    const response = await handleModels(
      new Request("https://gateway.example/v1/models", {
        headers: { "user-agent": userAgent },
      }),
      env,
      config,
      config.api_keys[0],
    );
    assert.equal(response.status, 200);
    return response.json();
  };

  const { models } = await getModels("Codex CLI");
  assert.deepEqual(
    models.map(({ slug, display_name }) => [slug, display_name]),
    [
      ["shared", "Codex metadata"],
      ["alias", "Codex metadata"],
    ],
  );
  assert.equal(models[0].context_window, 128_000);
  assert.equal(models[0].max_context_window, 256_000);
  const { data } = await getModels("Claude Code");
  assert.equal(
    data.find(({ id }) => id === "shared").display_name,
    "Anthropic metadata",
  );
  assert.ok(!data.some(({ id }) => id === "standard-only"));
});

test("Anthropic clients receive the Anthropic model-list shape", async () => {
  clearModelsCacheForTests();
  const config = modelConfig();
  config.providers[0].models = ["gpt-5.6-sol"];
  const client = config.api_keys[0];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    Response.json({ data: [{ id: "gpt-5.6-sol", object: "model" }] });
  const { env } = healthEnvironment();

  try {
    const response = await handleModels(
      new Request("https://gateway.example/v1/models", {
        headers: {
          "x-api-key": "client",
          "anthropic-version": "2023-06-01",
          "user-agent": "claude-cli/1.0.0",
        },
      }),
      env,
      config,
      client,
      "test",
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.has_more, false);
    assert.equal(body.first_id, "gpt-5.6-sol");
    assert.equal(body.last_id, "gpt-5.6-sol");
    assert.deepEqual(
      body.data.map((entry) => entry.id),
      ["gpt-5.6-sol"],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Anthropic model entries carry the ModelInfo fields Claude requires", async () => {
  clearModelsCacheForTests();
  const config = modelConfig();
  config.providers[0].models = ["deepseek-v4.1-flash", "gpt-5.6-sol"];
  const client = config.api_keys[0];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    Response.json({
      data: [
        { id: "deepseek-v4.1-flash", object: "model" },
        { id: "gpt-5.6-sol", object: "model" },
      ],
    });
  const { env } = healthEnvironment();

  try {
    const response = await handleModels(
      new Request("https://gateway.example/v1/models", {
        headers: {
          "x-api-key": "client",
          "anthropic-version": "2023-06-01",
          "user-agent": "claude-cli/1.0.0",
        },
      }),
      env,
      config,
      client,
      "test",
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(
      body.data.map((entry) => entry.id),
      ["deepseek-v4.1-flash", "gpt-5.6-sol"],
    );
    const flash = body.data.find((entry) => entry.id === "deepseek-v4.1-flash");
    assert.equal(flash.type, "model");
    assert.equal(flash.display_name, "DeepSeek-Flash");
    assert.equal(typeof flash.created_at, "string");
    assert.equal(flash.max_input_tokens, 1048576);
    assert.equal(typeof flash.max_tokens, "number");
    assert.equal(flash.capabilities.image_input.supported, true);
    assert.equal(flash.capabilities.pdf_input.supported, false);
    assert.equal(flash.capabilities.code_execution.supported, false);
    assert.equal(flash.capabilities.effort.supported, true);
    assert.deepEqual(flash.capabilities.effort, {
      supported: true,
      low: { supported: true },
      medium: { supported: false },
      high: { supported: true },
      max: { supported: true },
      xhigh: { supported: false },
    });
    assert.equal(flash.capabilities.thinking.supported, true);
    assert.deepEqual(flash.capabilities.thinking.types, {
      adaptive: { supported: true },
      enabled: { supported: true },
    });

    const gpt = body.data.find((entry) => entry.id === "gpt-5.6-sol");
    assert.equal(gpt.display_name, "GPT-5.6-Sol");
    assert.equal(gpt.max_input_tokens, 872000);
    assert.equal(gpt.capabilities.image_input.supported, true);
    assert.equal(gpt.capabilities.code_execution.supported, false);
    assert.equal(gpt.capabilities.effort.max.supported, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("synthesized Anthropic entries carry client fields and do not guess context management", async () => {
  clearModelsCacheForTests();
  const config = modelConfig();
  // deepseek-v4.1-flash has supports_reasoning_summaries in the catalog, which used to be
  // misread as support for the three Anthropic context-management betas.
  config.providers[0].models = ["deepseek-v4.1-flash"];
  const client = config.api_keys[0];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    Response.json({ data: [{ id: "deepseek-v4.1-flash", object: "model" }] });
  const { env } = healthEnvironment();

  try {
    const response = await handleModels(
      new Request("https://gateway.example/v1/models", {
        headers: {
          "anthropic-version": "2023-06-01",
          "user-agent": "claude-cli/1.0.0",
        },
      }),
      env,
      config,
      client,
      "test",
    );
    const entry = (await response.json()).data[0];
    // Claude Desktop Discovery requires `name` even though the API reference
    // for api.anthropic.com does not list it.
    assert.equal(entry.name, "deepseek-v4.1-flash");
    assert.equal(entry.display_name, "DeepSeek-Flash");
    assert.deepEqual(entry.capabilities.context_management, {
      supported: false,
      clear_thinking_20251015: { supported: false },
      clear_tool_uses_20250919: { supported: false },
      compact_20260112: { supported: false },
    });
    // Capabilities the catalog does describe are still derived.
    assert.equal(entry.capabilities.effort.supported, true);
    assert.equal(entry.capabilities.image_input.supported, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Anthropic ModelInfo preserves upstream fields and capabilities", async () => {
  clearModelsCacheForTests();
  const config = modelConfig();
  config.providers[0].models = ["claude-opus-5"];
  const client = config.api_keys[0];
  const upstreamEntry = {
    id: "claude-opus-5",
    type: "model",
    display_name: "Claude Opus 5",
    created_at: "2026-07-24T00:00:00Z",
    max_input_tokens: 200000,
    max_tokens: 64000,
    capabilities: {
      batch: { supported: true },
      citations: { supported: true },
      code_execution: { supported: true },
      context_management: {
        supported: true,
        clear_thinking_20251015: { supported: true },
        clear_tool_uses_20250919: { supported: true },
        compact_20260112: { supported: true },
      },
      effort: {
        supported: true,
        low: { supported: true },
        medium: { supported: true },
        high: { supported: true },
        max: { supported: true },
        xhigh: { supported: true },
      },
      image_input: { supported: true },
      pdf_input: { supported: true },
      structured_outputs: { supported: true },
      thinking: {
        supported: true,
        types: { adaptive: { supported: true }, enabled: { supported: true } },
      },
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ data: [upstreamEntry] });
  const { env } = healthEnvironment();

  try {
    const response = await handleModels(
      new Request("https://gateway.example/v1/models", {
        headers: {
          "anthropic-version": "2023-06-01",
          "user-agent": "claude-cli/1.0.0",
        },
      }),
      env,
      config,
      client,
      "test",
    );
    const entry = (await response.json()).data[0];
    // The upstream's own ModelInfo wins over anything derived from the catalog:
    // real created_at, real 64k output limit, real context management.
    assert.equal(entry.created_at, "2026-07-24T00:00:00Z");
    assert.equal(entry.max_tokens, 64000);
    assert.equal(entry.max_input_tokens, 200000);
    assert.equal(entry.capabilities.context_management.supported, true);
    assert.equal(entry.capabilities.code_execution.supported, true);
    // api.anthropic.com does not send `name`, so the gateway adds it for
    // Claude Desktop Discovery without disturbing the rest of the ModelInfo.
    assert.equal(entry.name, "claude-opus-5");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Anthropic ModelInfo fills missing fields and preserves false and nullable fields", async (t) => {
  const config = modelConfig();
  config.providers[0].models = ["gpt-6.2-sol", "gemini-3.8-flash"];
  config.model_routes["public-sol"] = { model: "gpt-6.2-sol" };
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      data: [
        {
          id: "gpt-6.2-sol",
          name: "gpt-6.2-sol",
          type: "model",
          max_input_tokens: 1_200_000,
          max_tokens: null,
          prefer1m: false,
          capabilities: {
            image_input: { supported: false },
            effort: { high: { supported: false }, xhigh: null },
            thinking: {
              supported: false,
              types: { adaptive: { supported: false, reason: "upstream" } },
            },
            vendor_extension: { supported: true },
          },
        },
        {
          id: "gemini-3.8-flash",
          type: "model",
          max_input_tokens: null,
          capabilities: null,
        },
      ],
    }),
  );
  const { env } = healthEnvironment();
  const response = await handleModels(
    new Request("https://gateway.example/v1/models", {
      headers: { "anthropic-version": "2023-06-01" },
    }),
    env,
    config,
    config.api_keys[0],
  );
  assert.equal(response.status, 200);
  const { data } = await response.json();
  const alias = data.find(({ id }) => id === "public-sol");
  assert.equal(alias.name, "public-sol");
  assert.equal(alias.display_name, "GPT-6.2-Sol");
  assert.equal(alias.max_input_tokens, 1_200_000);
  assert.equal(alias.max_tokens, null);
  assert.equal(alias.supports1m, true);
  assert.equal(alias.prefer1m, false);
  assert.deepEqual(alias.capabilities.image_input, { supported: false });
  assert.deepEqual(alias.capabilities.vendor_extension, { supported: true });
  assert.equal(alias.capabilities.effort.supported, true);
  assert.equal(alias.capabilities.effort.high.supported, false);
  assert.equal(alias.capabilities.effort.xhigh, null);
  assert.equal(alias.capabilities.effort.max.supported, true);
  assert.deepEqual(alias.capabilities.thinking, {
    supported: false,
    types: {
      adaptive: { supported: false, reason: "upstream" },
      enabled: { supported: false },
    },
  });
  const gemini = data.find(({ id }) => id === "gemini-3.8-flash");
  assert.equal(gemini.display_name, "Gemini 3.8 Flash");
  assert.equal(gemini.max_input_tokens, null);
  assert.equal(gemini.capabilities, null);
  assert.equal(gemini.supports1m, false);
});

test("Anthropic catalogs skip unconfigured standard entries", async () => {
  clearModelsCacheForTests();
  const config = modelConfig();
  const client = config.api_keys[0];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    Response.json({ data: [{ id: "model", object: "model" }] });
  const { env } = healthEnvironment();

  try {
    const response = await handleModels(
      new Request("https://gateway.example/v1/models", {
        headers: {
          "x-api-key": "client",
          "anthropic-version": "2023-06-01",
          "user-agent": "claude-cli/1.0.0",
        },
      }),
      env,
      config,
      client,
      "test",
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      data: [],
      has_more: false,
      first_id: null,
      last_id: null,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("only models with a 1M context window advertise the 1M flags", async () => {
  clearModelsCacheForTests();
  const config = modelConfig();
  // deepseek-v4.1-flash has a 1M context window in the catalog; gpt-5.6-sol has 872k.
  config.providers[0].models = ["deepseek-v4.1-flash", "gpt-5.6-sol"];
  const client = config.api_keys[0];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    Response.json({
      data: [
        { id: "deepseek-v4.1-flash", object: "model" },
        { id: "gpt-5.6-sol", object: "model" },
      ],
    });
  const { env } = healthEnvironment();

  try {
    const response = await handleModels(
      new Request("https://gateway.example/v1/models", {
        headers: {
          "x-api-key": "client",
          "anthropic-version": "2023-06-01",
          "user-agent": "claude-cli/1.0.0",
        },
      }),
      env,
      config,
      client,
      "test",
    );
    const body = await response.json();
    const flash = body.data.find((entry) => entry.id === "deepseek-v4.1-flash");
    const gpt = body.data.find((entry) => entry.id === "gpt-5.6-sol");
    assert.equal(flash.max_input_tokens, 1048576);
    assert.equal(flash.supports1m, true);
    assert.equal(flash.prefer1m, true);
    assert.equal(gpt.max_input_tokens, 872000);
    assert.equal(gpt.supports1m, false);
    assert.equal(gpt.prefer1m, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("model format selection prefers the Anthropic protocol over user agents", () => {
  const anthropic = new Request("https://gateway.example/v1/models", {
    headers: { "anthropic-version": "2023-06-01", "user-agent": "codex/1.0" },
  });
  assert.equal(modelsFormatFor(anthropic), "anthropic");
  const codex = new Request("https://gateway.example/v1/models", {
    headers: { "user-agent": "codex/1.0" },
  });
  assert.equal(modelsFormatFor(codex), "codex");
  const openai = new Request("https://gateway.example/v1/models", {
    headers: { "user-agent": "OpenAI-SDK" },
  });
  assert.equal(modelsFormatFor(openai), "openai");
});

test("model format selection detects Claude user agents without protocol headers", () => {
  const claudeCli = new Request("https://gateway.example/v1/models", {
    headers: { "user-agent": "claude-cli/1.0.0" },
  });
  assert.equal(modelsFormatFor(claudeCli), "anthropic");
  const claudeDesktop = new Request("https://gateway.example/v1/models", {
    headers: { "user-agent": "claude-desktop" },
  });
  assert.equal(modelsFormatFor(claudeDesktop), "anthropic");
  const claudeCode = new Request("https://gateway.example/v1/models", {
    headers: { "user-agent": "claude-code/2.0" },
  });
  assert.equal(modelsFormatFor(claudeCode), "anthropic");
});

test("model cache key hashing failures propagate", async (t) => {
  clearModelsCacheForTests();
  t.mock.method(crypto.subtle, "digest", async () => {
    throw new Error("SHA-256 unavailable");
  });
  const config = modelConfig();
  const { env } = healthEnvironment();

  await assert.rejects(
    handleModels(modelRequest(), env, config, config.api_keys[0]),
    /SHA-256 unavailable/,
  );
});

test("shared model cache reuses results across isolates and honors expiry and client scope", async (t) => {
  clearModelsCacheForTests();
  const config = modelConfig();
  const { env } = healthEnvironment();
  env.MODELS_CACHE_TTL_SECONDS = "10";
  const shared = new Map();
  let fetches = 0;
  env.MODELS_CACHE = {
    get: async (key) => shared.get(key) ?? null,
    put: async (key, value) => {
      shared.set(key, value);
    },
  };
  t.mock.method(globalThis, "fetch", async () => {
    fetches++;
    return Response.json({ data: [{ id: "model", object: "model" }] });
  });
  const first = await handleModels(
    modelRequest(),
    env,
    config,
    config.api_keys[0],
  );
  const payload = await first.json();
  const initialFetches = fetches;
  assert.ok(initialFetches > 0);
  assert.equal(shared.size, 1);
  clearModelsCacheForTests();
  assert.deepEqual(
    await (
      await handleModels(modelRequest(), env, config, config.api_keys[0])
    ).json(),
    payload,
  );
  assert.equal(fetches, initialFetches);
  clearModelsCacheForTests();
  await handleModels(modelRequest(), env, config, {
    ...config.api_keys[0],
    id: "different-client",
  });
  assert.ok(fetches > initialFetches);
  const beforeExpiry = fetches;
  for (const [key, value] of shared)
    shared.set(
      key,
      JSON.stringify({ ...JSON.parse(value), expires_at: Date.now() - 1 }),
    );
  clearModelsCacheForTests();
  await handleModels(modelRequest(), env, config, config.api_keys[0]);
  assert.ok(fetches > beforeExpiry);
  clearModelsCacheForTests();
});

test("shared catalog cache failures and disabled caching preserve model discovery", async (t) => {
  clearModelsCacheForTests();
  const config = modelConfig();
  const { env } = healthEnvironment();
  let reads = 0;
  let writes = 0;
  env.MODELS_CACHE = {
    get: async () => {
      reads++;
      throw new Error("cache offline");
    },
    put: async () => {
      writes++;
      throw new Error("cache offline");
    },
  };
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: [{ id: "model", object: "model" }] }),
  );
  assert.equal(
    (await handleModels(modelRequest(), env, config, config.api_keys[0]))
      .status,
    200,
  );
  assert.equal(reads, 0);
  assert.equal(writes, 0);
  env.MODELS_CACHE_TTL_SECONDS = "10";
  assert.equal(
    (await handleModels(modelRequest(), env, config, config.api_keys[0]))
      .status,
    200,
  );
  assert.equal(reads, 1);
  assert.equal(writes, 1);
  clearModelsCacheForTests();
});

test("invalid shared model cache payloads and lifetimes are rebuilt", async (t) => {
  const config = modelConfig();
  const { env } = healthEnvironment();
  env.MODELS_CACHE_TTL_SECONDS = "10";
  let fetches = 0;
  t.mock.method(globalThis, "fetch", async () => {
    fetches++;
    return Response.json({ data: [{ id: "model", object: "model" }] });
  });
  const invalid = [
    { expires_at: Date.now() + 10_000, payload: { error: "bad catalog" } },
    {
      expires_at: Date.now() + 10_000,
      payload: { object: "list", data: [null] },
    },
    {
      expires_at: Date.now() + 10_000,
      payload: { object: "list", data: [{ id: 42 }] },
    },
    {
      expires_at: Number.MAX_SAFE_INTEGER,
      payload: { object: "list", data: [] },
    },
  ];
  for (const cached of invalid) {
    clearModelsCacheForTests();
    const previous = fetches;
    const writes = [];
    env.MODELS_CACHE = {
      get: async () => JSON.stringify(cached),
      put: async (_key, value) => {
        writes.push(JSON.parse(value));
      },
    };
    const response = await handleModels(
      modelRequest(),
      env,
      config,
      config.api_keys[0],
    );
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.ok(fetches > previous);
    assert.equal(payload.object, "list");
    assert.deepEqual(writes[0].payload, payload);
  }
  clearModelsCacheForTests();
});

for (const [userAgent, empty] of [
  ["OpenAI-SDK", { object: "list", data: [] }],
  ["Codex CLI", { models: [] }],
  ["claude-cli", { data: [], has_more: false, first_id: null, last_id: null }],
]) {
  test(`${userAgent} catalogs drop disabled models and aliases even with a warm cache`, async (t) => {
    clearModelsCacheForTests();
    t.after(clearModelsCacheForTests);
    const config = modelConfig();
    const [provider] = config.providers;
    const [client] = config.api_keys;
    const model = "gpt-6.2-sol";
    const other = "claude-sonnet-5-5";
    provider.models = [model, other];
    config.model_routes = { global: { model } };
    client.model_routes = { client: { model } };
    provider.model_routes = { provider: { model } };
    const { env } = healthEnvironment();
    env.MODELS_CACHE_TTL_SECONDS = "60";
    const fetch = t.mock.method(globalThis, "fetch", async () =>
      Response.json({ data: [{ id: model }, { id: other }] }),
    );
    const catalog = async () => {
      const request = new Request("https://gateway.example/v1/models", {
        headers: { "user-agent": userAgent },
      });
      const response = await handleModels(request, env, config, client);
      assert.equal(response.status, 200);
      return response.json();
    };
    const ids = (payload) =>
      (payload.models ?? payload.data).map((entry) => entry.slug ?? entry.id);
    const aliases = [model, "global", "client", "provider"];
    assert.deepEqual(ids(await catalog()), [...aliases, other]);

    provider.model_settings = { [model]: { disabled: true } };
    assert.deepEqual(ids(await catalog()), [other]);
    provider.model_settings[other] = { disabled: true };
    assert.deepEqual(await catalog(), empty);
    assert.equal(fetch.mock.callCount(), 2);

    provider.model_settings[model].disabled = false;
    assert.deepEqual(ids(await catalog()), aliases);
  });
}

test("an enabled provider still supplies a disabled model's ID and alias", async (t) => {
  const config = modelConfig(2);
  config.providers[0].model_settings = { model: { disabled: true } };
  config.model_routes = { alias: { model: "model" } };
  const { env } = healthEnvironment();
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: [{ id: "model" }] }),
  );
  const response = await handleModels(
    modelRequest(),
    env,
    config,
    config.api_keys[0],
  );
  assert.deepEqual(
    (await response.json()).data.map(({ id }) => id),
    ["model", "alias"],
  );
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(
    fetch.mock.calls[0].arguments[0].url,
    "https://provider-1.example/v1/models",
  );
});

test("model catalogs reflect each client's per-key model routes", async () => {
  clearModelsCacheForTests();
  const config = modelConfig();
  config.api_keys = [
    {
      id: "client-a",
      api_key: "client-a",
      providers: ["provider-0"],
      model_routes: {
        "per-key-alias": { model: "model" },
        "global-alias": { model: "model", providers: ["provider-0"] },
      },
    },
    {
      id: "client-b",
      api_key: "client-b",
      providers: ["provider-0"],
    },
  ];
  config.model_routes = {
    "global-alias": { model: "model" },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    Response.json({ data: [{ id: "model", object: "model" }] });
  const { env } = healthEnvironment();

  try {
    const first = await handleModels(
      new Request("https://gateway.example/v1/models", {
        headers: {
          authorization: "Bearer client-a",
          "user-agent": "OpenAI-SDK",
        },
      }),
      env,
      config,
      config.api_keys[0],
      "first",
    );
    const second = await handleModels(
      new Request("https://gateway.example/v1/models", {
        headers: {
          authorization: "Bearer client-b",
          "user-agent": "OpenAI-SDK",
        },
      }),
      env,
      config,
      config.api_keys[1],
      "second",
    );
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.deepEqual(
      (await first.json()).data.map((model) => model.id),
      ["model", "global-alias", "per-key-alias"],
    );
    assert.deepEqual(
      (await second.json()).data.map((model) => model.id),
      ["model", "global-alias"],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("model catalogs reflect provider model routes over per-key and global routes", async () => {
  clearModelsCacheForTests();
  const config = modelConfig();
  config.api_keys = [
    {
      id: "client-a",
      api_key: "client-a",
      providers: ["provider-0"],
      model_routes: {
        "per-key-alias": { model: "model" },
        "client-alias": { model: "model" },
      },
    },
  ];
  config.model_routes = {
    "global-alias": { model: "model" },
    "client-alias": { model: "model" },
  };
  config.providers[0].model_routes = {
    "provider-alias": { model: "model" },
    "client-alias": { model: "model" },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    Response.json({ data: [{ id: "model", object: "model" }] });
  const { env } = healthEnvironment();

  try {
    const response = await handleModels(
      new Request("https://gateway.example/v1/models", {
        headers: {
          authorization: "Bearer client-a",
          "user-agent": "OpenAI-SDK",
        },
      }),
      env,
      config,
      config.api_keys[0],
      "test",
    );
    assert.equal(response.status, 200);
    assert.deepEqual(
      (await response.json()).data.map((model) => model.id),
      [
        "model",
        "global-alias",
        "client-alias",
        "per-key-alias",
        "provider-alias",
      ],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function modelConfig(providerCount = 1) {
  const providers = Array.from({ length: providerCount }, (_, index) => ({
    type: "ai_gateway",
    id: `provider-${index}`,
    base_url: `https://provider-${index}.example/v1`,
    credentials: [
      {
        id: `primary-key-${index}`,
        auth: { type: "api_key", api_key: `upstream-${index}` },
        disabled: false,
        priority: 100,
      },
      {
        id: `backup-key-${index}`,
        auth: { type: "api_key", api_key: `upstream-backup-${index}` },
        disabled: false,
        priority: 50,
      },
    ],
    disabled: false,
    priority: providerCount - index,
    models: ["model"],
  }));
  return {
    providers,
    api_keys: [
      {
        id: "client",
        api_key: "client",
        providers: providers.map((provider) => provider.id),
      },
    ],
    model_routes: {
      "codex-auto-review": { model: "model", providers: [providers[0].id] },
    },
  };
}

function healthEnvironment() {
  const calls = { failure: 0, keyFailure: 0, success: 0 };
  const objects = new Map();
  const getByName = (name) => {
    if (!objects.has(name)) {
      const state = new ProviderHealthState();
      objects.set(name, {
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
    return objects.get(name);
  };
  return {
    calls,
    env: {
      HEALTH: { getByName },
      MODELS_CACHE_TTL_SECONDS: "0",
    },
  };
}

function modelRequest() {
  return new Request("https://gateway.example/v1/models", {
    headers: { authorization: "Bearer client", "user-agent": "OpenAI-SDK" },
  });
}

test("model catalogs cancel unused error bodies and only 400/503 affect HTTP health", async () => {
  clearModelsCacheForTests();
  const config = modelConfig();
  const client = config.api_keys[0];
  const originalFetch = globalThis.fetch;
  let cancelled = false;
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }),
      { status: 500 },
    );
  const { calls, env } = healthEnvironment();

  try {
    const response = await handleModels(
      modelRequest(),
      env,
      config,
      client,
      "test",
    );
    assert.equal(response.status, 502);
    assert.equal(cancelled, true);
    assert.equal(calls.failure, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("HTTP 503 model catalog responses increment catalog health", async () => {
  clearModelsCacheForTests();
  const config = modelConfig();
  const client = config.api_keys[0];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 503 });
  const { calls, env } = healthEnvironment();

  try {
    const response = await handleModels(
      modelRequest(),
      env,
      config,
      client,
      "test",
    );
    assert.equal(response.status, 502);
    assert.equal(calls.failure, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

for (const phase of ["headers", "body"]) {
  test(
    `client cancellation during catalog ${phase} does not count against health`,
    { timeout: 1000 },
    async (t) => {
      clearModelsCacheForTests();
      const config = modelConfig();
      const { env, calls } = healthEnvironment();
      const controller = new AbortController();
      const started = Promise.withResolvers();
      t.mock.method(globalThis, "fetch", async (request) => {
        const { signal } = request;
        if (phase === "headers") {
          return new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
            started.resolve(signal);
          });
        }
        return new Response(
          new ReadableStream({
            start(body) {
              signal.addEventListener(
                "abort",
                () => body.error(signal.reason),
                { once: true },
              );
              started.resolve(signal);
            },
          }),
        );
      });
      const response = handleModels(
        new Request(modelRequest(), { signal: controller.signal }),
        env,
        config,
        config.api_keys[0],
        "cancelled-catalog",
      );
      const signal = await started.promise;
      controller.abort();
      await response;
      assert.equal(signal.aborted, true);
      assert.deepEqual(calls, { failure: 0, keyFailure: 0, success: 0 });
    },
  );
}

test("HTTP 403 model catalog responses cool only the selected catalog key", async () => {
  clearModelsCacheForTests();
  const config = modelConfig();
  const client = config.api_keys[0];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 403 });
  const { calls, env } = healthEnvironment();

  try {
    const response = await handleModels(
      modelRequest(),
      env,
      config,
      client,
      "test",
    );
    assert.equal(response.status, 502);
    assert.equal(calls.keyFailure, 1);
    assert.equal(calls.failure, 0);
    assert.equal(
      await credentialIsAvailable(
        env,
        "provider-0",
        "primary-key-0",
        "catalog",
      ),
      false,
    );
    assert.equal(
      await credentialIsAvailable(
        env,
        "provider-0",
        "primary-key-0",
        "inference",
      ),
      true,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a catalog-cooled key is replaced only on the next catalog request", async () => {
  clearModelsCacheForTests();
  const config = modelConfig();
  const client = config.api_keys[0];
  const originalFetch = globalThis.fetch;
  const authorizations = [];
  let attempts = 0;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    authorizations.push(request.headers.get("authorization"));
    attempts += 1;
    return attempts === 1
      ? new Response(null, { status: 403 })
      : Response.json({ data: [{ id: "model", object: "model" }] });
  };
  const { env } = healthEnvironment();

  try {
    const first = await handleModels(
      modelRequest(),
      env,
      config,
      client,
      "first",
    );
    clearModelsCacheForTests();
    const second = await handleModels(
      modelRequest(),
      env,
      config,
      client,
      "second",
    );
    assert.equal(first.status, 502);
    assert.equal(second.status, 200);
    assert.deepEqual(authorizations, [
      "Bearer upstream-0",
      "Bearer upstream-backup-0",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("oversized model catalogs are cancelled before buffering", async () => {
  clearModelsCacheForTests();
  const config = modelConfig();
  const client = config.api_keys[0];
  const originalFetch = globalThis.fetch;
  let cancelled = false;
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }),
      {
        status: 200,
        headers: { "content-length": String(MAX_MODEL_CATALOG_BODY_BYTES + 1) },
      },
    );
  const { calls, env } = healthEnvironment();

  try {
    const response = await handleModels(
      modelRequest(),
      env,
      config,
      client,
      "test",
    );
    assert.equal(response.status, 502);
    assert.equal(cancelled, true);
    assert.equal(calls.failure, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("model catalogs honor key direct overrides and never bypass inherited proxies", async () => {
  const originalFetch = globalThis.fetch;
  let directCalls = 0;
  globalThis.fetch = async () => {
    directCalls += 1;
    return Response.json({ data: [{ id: "model" }] });
  };
  try {
    for (const override of [undefined, null]) {
      clearModelsCacheForTests();
      const config = modelConfig();
      config.proxy_groups = [{ id: "US", strategy: "random", proxies: [] }];
      config.providers[0].proxy_group = "US";
      config.providers[0].credentials[0].proxy_group = override;
      const { env, calls } = healthEnvironment();
      const response = await handleModels(
        modelRequest(),
        env,
        config,
        config.api_keys[0],
        "proxy-selection",
      );
      assert.equal(response.status, override === null ? 200 : 503);
      assert.equal(calls.failure, 0);
    }
    assert.equal(directCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("model catalog fan-out is bounded", async () => {
  clearModelsCacheForTests();
  const config = modelConfig(MODEL_CATALOG_CONCURRENCY * 2);
  const client = config.api_keys[0];
  const originalFetch = globalThis.fetch;
  let active = 0;
  let maximumActive = 0;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
    return Response.json({ data: [{ id: "model", object: "model" }] });
  };
  const { env } = healthEnvironment();

  try {
    const response = await handleModels(
      modelRequest(),
      env,
      config,
      client,
      "test",
    );
    assert.equal(response.status, 200);
    assert.equal(calls, MODEL_CATALOG_CONCURRENCY * 2);
    assert.equal(maximumActive, MODEL_CATALOG_CONCURRENCY);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("model catalogs use one selected key per provider", async () => {
  clearModelsCacheForTests();
  const config = modelConfig();
  config.providers[0].credentials[0].disabled = true;
  const client = config.api_keys[0];
  const originalFetch = globalThis.fetch;
  const authorizations = [];
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    authorizations.push(request.headers.get("authorization"));
    return Response.json({ data: [{ id: "model", object: "model" }] });
  };
  const { env } = healthEnvironment();

  try {
    const response = await handleModels(
      modelRequest(),
      env,
      config,
      client,
      "test",
    );
    assert.equal(response.status, 200);
    assert.deepEqual(authorizations, ["Bearer upstream-backup-0"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("model catalogs skip providers without an enabled key", async () => {
  clearModelsCacheForTests();
  const config = modelConfig(2);
  config.providers[0].credentials = config.providers[0].credentials.map(
    (key) => ({
      ...key,
      disabled: true,
    }),
  );
  const client = config.api_keys[0];
  const originalFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    urls.push(request.url);
    return Response.json({ data: [{ id: "model", object: "model" }] });
  };
  const { env } = healthEnvironment();

  try {
    const response = await handleModels(
      modelRequest(),
      env,
      config,
      client,
      "test",
    );
    assert.equal(response.status, 200);
    assert.deepEqual(urls, ["https://provider-1.example/v1/models"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Codex entries generated for AI Gateway preserve instructions and disable history/notes", async (t) => {
  const info = {
    slug: "custom-codex",
    supports_experimental_context: true,
    model_messages: {
      instructions_template: "keep instructions",
      token_budget: {
        enabled: true,
        use_history_notes_extension: true,
        max_tokens: 1000,
      },
    },
  };
  const config = modelConfig();
  config.providers[0].models = [info.slug];
  const { env } = healthEnvironment();
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ models: [info] }),
  );
  const response = await handleModels(
    new Request("https://gateway.example/v1/models", {
      headers: { "user-agent": "codex" },
    }),
    env,
    config,
    config.api_keys[0],
  );
  assert.equal(response.status, 200);
  const {
    models: [model],
  } = await response.json();
  assert.equal(model.supports_experimental_context, false);
  assert.deepEqual(model.model_messages, {
    instructions_template: "keep instructions",
    token_budget: {
      enabled: false,
      use_history_notes_extension: false,
      max_tokens: 1000,
    },
  });
  assert.equal(info.model_messages.token_budget.enabled, true);
});

import { env } from "cloudflare:workers";
import {
  applyD1Migrations,
  createExecutionContext,
  waitOnExecutionContext,
  type D1Migration,
} from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { controlStore } from "../../src/admin/context.ts";
import { socksFetch } from "../../src/gateway/transport/socks-fetch.ts";
import { SECRET_PLACEHOLDER } from "../../src/shared/secrets.ts";
import { MAX_MODEL_CATALOG_BODY_BYTES } from "../../src/shared/payload-limits.ts";
import { app } from "../../src/worker.ts";
import { config } from "./fixtures.ts";

vi.mock(
  import("../../src/gateway/transport/socks-fetch.ts"),
  async (original) => ({
    ...(await original()),
    socksFetch: vi.fn<typeof socksFetch>(),
  }),
);

const bindings = env as Env & { TEST_MIGRATIONS: D1Migration[] };
const store = controlStore(bindings);
const key = (id: string, api_key: string, priority = 100) => ({
  id,
  auth: { type: "api_key", api_key },
  priority,
  disabled: false,
});
let draft: {
  version: number;
  id: string;
  base_url: string;
  credentials: ReturnType<typeof key>[];
};
let group: string;
const direct = vi.fn<(request: Request) => Promise<Response>>();

beforeAll(async () => {
  await applyD1Migrations(bindings.CODY_DB, bindings.TEST_MIGRATIONS);
  const input = config();
  input.proxy_groups.push({
    id: "proxy",
    name: "Test",
    strategy: "priority",
    proxies: [
      {
        id: "node",
        name: "Node",
        url: "socks5://proxy.test:1080",
        username: "proxy-user",
        password: "proxy-password",
        disabled: false,
        priority: 10,
      },
      {
        id: "backup",
        name: "Backup",
        url: "socks5://backup.test:1080",
        username: "other-user",
        password: "other-password",
        disabled: false,
        priority: 1,
      },
    ],
  });
  const saved = await store.save(
    input,
    (await store.state()).version,
    "tester",
  );
  group = saved.config.proxy_groups[0].id;
  const provider = saved.config.providers[0];
  if (provider.type !== "ai_gateway") throw new Error("Missing gateway");
  draft = {
    version: saved.version,
    id: provider.id,
    base_url: provider.base_url,
    credentials: [key(provider.credentials[0].id, SECRET_PLACEHOLDER)],
  };
});

beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation((request) => {
    if (!(request instanceof Request)) throw new Error("Expected a request");
    return direct(request);
  });
  vi.spyOn(bindings.HEALTH, "getByName");
});
afterEach(() => {
  expect(bindings.HEALTH.getByName).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.restoreAllMocks();
  direct.mockReset();
  vi.mocked(socksFetch).mockReset();
});

async function discover(changes: Record<string, unknown> = {}) {
  const context = createExecutionContext();
  const response = await app.request(
    "http://localhost/console/api/providers/discover-models?private=query",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-cody-admin": "1",
        cookie: "private=cookie",
        "x-api-key": "private-key",
      },
      body: JSON.stringify({ ...draft, ...changes }),
    },
    bindings,
    context,
  );
  await waitOnExecutionContext(context);
  return response;
}

test("discovers unconfigured IDs with a saved key without exposing secrets or writing configuration", async () => {
  const before = await store.state();
  const queries = vi.spyOn(bindings.CODY_DB, "prepare");
  direct.mockResolvedValue(
    Response.json({
      data: [
        { id: "new", display_name: "New", private: "test-upstream-secret" },
        { id: "new", name: "Duplicate" },
        { id: "other", name: "Other" },
        { id: "test-upstream-secret" },
        { id: "third", display_name: "Bearer test-upstream-secret" },
        { id: " " },
        { id: 5 },
        null,
      ],
    }),
  );
  const response = await discover();
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({
    models: [
      { id: "new", display_name: "New" },
      { id: "other", display_name: "Other" },
      { id: "third", display_name: "third" },
    ],
  });
  expect(direct).toHaveBeenCalledOnce();
  const [request] = direct.mock.calls[0];
  expect(request.url).toBe("https://upstream.example/v1/models");
  expect(request.method).toBe("GET");
  expect(request.redirect).toBe("manual");
  expect([...request.headers]).toEqual([
    ["authorization", "Bearer test-upstream-secret"],
  ]);
  expect(await store.state()).toEqual(before);
  expect(queries.mock.calls.flat().join(" ")).not.toMatch(
    /proxy_groups|proxy_nodes/,
  );
});

test("draft discovery uses only the first highest-priority enabled credential and accepts slugs", async () => {
  const queries = vi.spyOn(bindings.CODY_DB, "prepare");
  direct.mockResolvedValue(
    Response.json({ models: [{ slug: "draft-model", display_name: "Draft" }] }),
  );
  const response = await discover({
    id: "new-provider",
    base_url: "https://new.test/api/",
    credentials: [
      { ...key("disabled", "disabled-secret", 999), disabled: true },
      key("lower", "", 1),
      key("a", "chosen-key"),
      key("b", "equal-key"),
    ],
  });
  expect(await response.json()).toEqual({
    models: [{ id: "draft-model", display_name: "Draft" }],
  });
  expect(direct).toHaveBeenCalledOnce();
  const [request] = direct.mock.calls[0];
  expect(request.url).toBe("https://new.test/api/models");
  expect(request.headers.get("Authorization")).toBe("Bearer chosen-key");
  expect(queries).toHaveBeenCalledOnce();
  expect(queries.mock.calls[0][0]).toContain("config_meta");
});

test("refuses stale or unowned saved secrets, changed destinations and missing credentials before sending", async () => {
  const version = draft.version - 1;
  const credentials = [key("new", "new-key")];
  expect((await discover({ version })).status).toBe(409);
  expect((await discover({ version, credentials })).status).toBe(409);
  expect(
    (await discover({ version, credentials, proxy_group: group })).status,
  ).toBe(409);
  expect((await discover({ id: "foreign" })).status).toBe(404);
  expect(
    (await discover({ credentials: [key("foreign", SECRET_PLACEHOLDER)] }))
      .status,
  ).toBe(404);
  expect((await discover({ base_url: "https://other.test/v1" })).status).toBe(
    400,
  );
  expect(
    (
      await discover({
        credentials: [{ ...draft.credentials[0], disabled: true }],
      })
    ).status,
  ).toBe(400);
  expect((await discover({ credentials: [key("empty", "")] })).status).toBe(
    400,
  );
  expect((await discover({ proxy_group: "missing" })).status).toBe(404);
  expect(direct).not.toHaveBeenCalled();
});

test("draft discovery batches proxy secrets without loading saved providers", async () => {
  const queries = vi.spyOn(bindings.CODY_DB, "prepare");
  vi.mocked(socksFetch).mockResolvedValue(Response.json({ data: [] }));
  const result = await discover({
    credentials: [key("new", "draft-secret")],
    proxy_group: group,
  });
  expect(result.status).toBe(200);
  const statements = queries.mock.calls.map(([sql]) => sql);
  expect(
    statements.filter((sql) => sql.includes("secret_versions")),
  ).toHaveLength(1);
  expect(statements.join(" ")).not.toMatch(
    /provider_credentials|FROM providers/,
  );
  expect(direct).not.toHaveBeenCalled();
});

test("honors inherited and explicit proxy groups, including a direct override", async () => {
  vi.mocked(socksFetch).mockImplementation(
    async (_request, _proxy, options) => {
      options?.onStage?.("request");
      return Response.json({ data: [] });
    },
  );
  expect((await discover({ proxy_group: group })).status).toBe(200);
  expect(
    (
      await discover({
        credentials: [{ ...draft.credentials[0], proxy_group: group }],
      })
    ).status,
  ).toBe(200);
  expect(socksFetch).toHaveBeenCalledTimes(2);
  expect(vi.mocked(socksFetch).mock.calls[0][1]).toMatchObject({
    password: "proxy-password",
  });
  expect(direct).not.toHaveBeenCalled();
  direct.mockResolvedValue(Response.json({ data: [] }));
  expect(
    (
      await discover({
        proxy_group: group,
        credentials: [{ ...draft.credentials[0], proxy_group: null }],
      })
    ).status,
  ).toBe(200);
  expect(direct).toHaveBeenCalledOnce();
});

test("rejects redirects, upstream errors, malformed and oversized catalogs without echoing private bodies", async () => {
  for (const response of [
    Response.redirect("https://elsewhere.test/"),
    new Response("test-upstream-secret", { status: 401 }),
    new Response("invalid test-upstream-secret"),
    Response.json({ message: "test-upstream-secret" }),
    new Response("{}", {
      headers: { "content-length": String(MAX_MODEL_CATALOG_BODY_BYTES + 1) },
    }),
  ]) {
    direct.mockResolvedValueOnce(response);
    const result = await discover();
    expect(result.status).toBe(502);
    expect(await result.text()).not.toContain("test-upstream-secret");
  }
  expect(direct).toHaveBeenCalledTimes(5);
});

test("aborts a stalled upstream after ten seconds", async () => {
  vi.useFakeTimers({
    toFake: ["Date", "performance", "setTimeout", "clearTimeout"],
  });
  let ready!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>((resolve) => {
    ready = resolve;
  });
  direct.mockImplementation((request) => {
    ready(request.signal);
    return new Promise((_resolve, reject) =>
      request.signal.addEventListener("abort", () =>
        reject(request.signal.reason),
      ),
    );
  });
  const pending = discover();
  const signal = await started;
  await vi.advanceTimersByTimeAsync(9999);
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal.aborted).toBe(true);
  expect((await pending).status).toBe(504);
});

import { ControlStore } from "../src/control/store.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { createClient } from "@libsql/client";
import { config, usage } from "./admin/fixtures.ts";
import { createRuntime } from "../src/platform/standard/runtime.ts";
import { readSettings } from "../src/platform/standard/settings.ts";
import { MemoryRedis } from "../src/platform/standard/redis.ts";
import {
  ObjectRuntime,
  RedisObjectLocks,
  StandardObjectContext,
  BackedObjectStorage,
  AlarmState,
  MemoryObjectBackend,
} from "../src/platform/standard/objects.ts";
import { SqlObjectBackend } from "../src/platform/standard/sql-objects.ts";
import { TaskTracker } from "../src/platform/standard/tasks.ts";
import {
  applyMigrations,
  migrationDirectories,
} from "../src/platform/standard/sql/migrate.ts";
import { createSqliteDatabase } from "../src/platform/standard/sql/sqlite.ts";
import { libsqlDatabase } from "../src/platform/standard/sql/libsql.ts";
import {
  pgliteQueryable,
  postgresDatabase,
} from "../src/platform/standard/sql/postgres.ts";
import { sessionAffinityIdentity } from "../src/gateway/routing/affinity.ts";
import { clearConfigCacheForTests } from "../src/config/store.ts";
import { sessionModelBindings } from "./helpers/session-model-bindings.ts";
import { proxyBindingLifecycle } from "./helpers/proxy-binding-lifecycle.ts";
import { MAX_VERCEL_REQUEST_BODY_BYTES } from "../src/shared/payload-limits.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const settings = {
  DATABASE_URL: "sqlite::memory:",
  REDIS_URL: "redis://localhost:6379",
  CONFIG_ENCRYPTION_KEY: KEY,
  ADMIN_AUTH_MODE: "token",
  ADMIN_TOKEN: "test-admin-secret",

  LOG_LEVEL: "off",
  CRON_SECRET: "test-cron-secret",
};

test("runtime settings enforce platform and authentication requirements", () => {
  const postgres = { ...settings, DATABASE_URL: "postgres://localhost/db" };
  assert.equal(readSettings(postgres, "vercel").DATABASE_MIGRATE, "false");
  assert.equal(readSettings(postgres, "node").DATABASE_MIGRATE, "true");
  assert.throws(
    () => readSettings({ ...postgres, DATABASE_MIGRATE: "true" }, "vercel"),
    /deployment build/,
  );
  assert.throws(() => readSettings(settings, "vercel"), /PostgreSQL/);
  assert.equal(
    readSettings(
      { ...settings, DATABASE_URL: "libsql://cody.example.com?authToken=t" },
      "vercel",
    ).DATABASE_MIGRATE,
    "false",
  );
  assert.throws(
    () =>
      readSettings(
        { ...settings, DATABASE_URL: "mysql://localhost/db" },
        "node",
      ),
    /libsql:\/\//,
  );
  assert.throws(
    () =>
      readSettings(
        { ...settings, ADMIN_AUTH_MODE: "local", HOST: "0.0.0.0" },
        "node",
      ),
    /loopback/,
  );
  assert.throws(
    () => readSettings({ ...settings, ADMIN_AUTH_MODE: "oidc" }, "node"),
    /OIDC/,
  );
  assert.throws(
    () =>
      readSettings({ ...settings, CONFIG_ENCRYPTION_KEY: "secret" }, "node"),
    /32-byte/,
  );
  assert.throws(
    () =>
      readSettings(
        {
          ...settings,
          DATABASE_URL: "postgres://localhost/db",
          CRON_SECRET: undefined,
        },
        "vercel",
      ),
    /CRON_SECRET/,
  );
});

test("Redis renewal and release cannot change a replacement lock", async () => {
  let now = 0;
  const redis = new MemoryRedis(() => now);
  const locks = new RedisObjectLocks(redis, "test");
  const old = await locks.acquire("object");
  now = 30_001;
  const current = await locks.acquire("object");
  await assert.rejects(old.assertHeld(), /lost/);
  await old.release();
  await current.assertHeld();
  assert.equal(
    await redis.expireIfEquals("test:l:object", "wrong-owner", 30_000),
    false,
  );
  await current.release();
});

test("failed object initialization rejects the call", async () => {
  const tasks = new TaskTracker();
  const objects = new ObjectRuntime({
    tasks,
    locks: new RedisObjectLocks(new MemoryRedis()),
  });
  const namespace = objects.namespace(
    "init",
    (ctx) => {
      void ctx.blockConcurrencyWhile(async () => {
        throw new Error("storage unavailable");
      });
      return { read: () => "must not execute" };
    },
    (call) => ({ read: () => call((core) => core.read()) }),
    { backend: new MemoryObjectBackend() },
  );
  await assert.rejects(
    namespace.getByName("one").read(),
    /storage unavailable/,
  );
  await tasks.drain();
});

test("local storage transactions serialize read-modify-write operations", async () => {
  const backend = new MemoryObjectBackend();
  const storage = new BackedObjectStorage(
    backend,
    "test",
    "one",
    new AlarmState(backend, "test", "one"),
  );
  const ctx = new StandardObjectContext(storage);
  await Promise.all(
    Array.from({ length: 20 }, () =>
      ctx.storage.transaction(async (tx) => {
        const value = (await tx.get("count")) ?? 0;
        await Promise.resolve();
        await tx.put("count", value + 1);
      }),
    ),
  );
  assert.equal(await storage.get("count"), 20);
});

test("direct storage operations wait for transactions without losing newer writes", async () => {
  const backend = new MemoryObjectBackend();
  const storage = new BackedObjectStorage(
    backend,
    "test",
    "mixed",
    new AlarmState(backend, "test", "mixed"),
  );
  await storage.put("count", 0);
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const transaction = storage.transaction(async (tx) => {
    const previous = await tx.get("count");
    started.resolve();
    await resume.promise;
    await tx.put("count", previous + 1);
    await tx.setAlarm(100);
  });
  await started.promise;
  const write = storage.put("count", 2);
  const read = storage.get(["count"]);
  const alarm = storage.setAlarm(200);
  assert.equal(await backend.get("test", "mixed", "count"), "0");
  resume.resolve();
  await Promise.all([transaction, write, alarm]);
  assert.equal((await read).get("count"), 2);
  assert.equal(await storage.get("count"), 2);
  assert.equal(await storage.getAlarm(), 200);
  const failed = storage.transaction(async (tx) => {
    await tx.put("count", 99);
    throw new Error("roll back");
  });
  const removed = storage.delete(["count", "count"]);
  await assert.rejects(failed, /roll back/);
  assert.equal(await removed, 1);
  assert.deepEqual(await storage.list(), new Map());
});

test("object acknowledgements precede background delivery while later calls wait for it", async () => {
  const tasks = new TaskTracker();
  const background = Promise.withResolvers();
  let calls = 0;
  let releases = 0;
  const objects = new ObjectRuntime({
    tasks,
    locks: {
      acquire: async () => ({
        assertHeld: async () => {},
        release: async () => {
          if (++releases === 1) throw new Error("release failed");
        },
      }),
    },
  });
  const namespace = objects.namespace(
    "background",
    (ctx) => ({
      run() {
        calls += 1;
        ctx.waitUntil(background.promise);
        return calls;
      },
    }),
    (call) => ({ run: () => call((core) => core.run()) }),
    { backend: new MemoryObjectBackend() },
  );
  const stub = namespace.getByName("one");
  assert.equal(await stub.run(), 1);
  const next = stub.run();
  await Promise.resolve();
  assert.equal(calls, 1);
  background.resolve();
  assert.equal(await next, 2);
  await tasks.drain();
  assert.equal(releases, 2);
});

test("registered object alarms catch up on access and preserve rescheduling", async () => {
  const backend = new MemoryObjectBackend();
  const tasks = new TaskTracker();
  let now = 100;
  let fired = 0;
  const objects = new ObjectRuntime({
    tasks,
    now: () => now,
    locks: new RedisObjectLocks(new MemoryRedis()),
  });
  const namespace = objects.namespace(
    "alarm",
    (ctx) => ({
      start: () => ctx.storage.setAlarm(now),
      read: () => fired,
      async alarm() {
        assert.equal(await ctx.storage.getAlarm(), null);
        fired += 1;
        await ctx.storage.setAlarm(now + 100);
      },
    }),
    (call) => ({
      start: () => call((core) => core.start()),
      read: () => call((core) => core.read()),
      peek: () => call((core) => core.read(), { catchUpAlarms: false }),
    }),
    { backend, alarms: true },
  );
  const stub = namespace.getByName("one");
  await stub.start();
  assert.equal(await stub.peek(), 0);
  await tasks.drain();
  assert.equal(await backend.getAlarm("alarm", "one"), 100);
  assert.equal(await stub.read(), 1);
  await tasks.drain();
  assert.equal(await backend.getAlarm("alarm", "one"), 200);
  now = 200;
  assert.equal(await objects.runDueAlarms(), 1);
  await tasks.drain();
  assert.equal(fired, 2);
  assert.equal(await backend.getAlarm("alarm", "one"), 300);
});

const databases = {
  sqlite: () => createSqliteDatabase(":memory:"),
  // The in-process client runs the HTTP adapter's logic on libSQL's engine.
  libsql: () => libsqlDatabase(createClient({ url: ":memory:" })),
  postgres: () => {
    const pglite = new PGlite();
    return postgresDatabase(pgliteQueryable(pglite), () => pglite.close());
  },
};

test("Node creation and Vercel retrieval share durable background response ownership and pricing", async (t) => {
  const db = await createSqliteDatabase(":memory:");
  await applyMigrations(db, migrationDirectories(db.dialect, ROOT));
  const resources = { db, redis: new MemoryRedis(), close: async () => {} };
  const value = config();
  value.providers[0].supports_background_responses = true;
  value.model_prices[0].pricing.tiers[0].fast = {
    input: "6",
    output: "30",
    cache_read: "0.6",
    cache_write: "7.50",
  };
  const store = new ControlStore(db, KEY);
  const saved = await store.save(value, 0, "tester");
  const node = await createRuntime({
    target: "node",
    root: ROOT,
    source: settings,
    resources,
  });
  const vercel = await createRuntime({
    target: "vercel",
    root: ROOT,
    source: { ...settings, DATABASE_URL: "postgres://localhost/cody" },
    resources,
  });
  t.after(async () => {
    await node.close();
    await vercel.close();
    await db.close();
  });
  const id = "resp_standard_background";
  const routed = [];
  const upstream = async (request) => {
    const path = new URL(request.url).pathname;
    routed.push(path);
    assert.equal(
      request.headers.get("authorization"),
      "Bearer test-upstream-secret",
    );
    if (path === "/v1/responses") {
      assert.equal((await request.json()).model, "real-model");
      return Response.json({ id, object: "response", status: "queued" });
    }
    assert.equal(path, `/v1/responses/${id}`);
    return Response.json({
      id,
      object: "response",
      status: "completed",
      service_tier: "fast",
      usage: {
        input_tokens: 10,
        output_tokens: 1,
        input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      },
    });
  };
  node.bindings.UPSTREAM_HTTP.direct = upstream;
  vercel.bindings.UPSTREAM_HTTP.direct = upstream;
  const headers = {
    authorization: "Bearer test-client-secret",
    "content-type": "application/json",
  };
  const create = await node.fetch(
    new Request("https://cody.test/responses", {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "alias",
        background: true,
        service_tier: "fast",
      }),
    }),
  );
  assert.equal(create.status, 200);
  assert.equal((await create.json()).status, "queued");
  const binding =
    await vercel.bindings.BACKGROUND_RESPONSE.getByName(id).read();
  assert.equal(binding.usage.price.pricing.tiers[0].fast.input, "6");
  const revised = structuredClone(saved.config);
  revised.model_prices[0].pricing.tiers[0].fast.input = "9";
  await store.save(revised, saved.version, "tester");
  const retrieve = () =>
    vercel.fetch(
      new Request(`https://cody.test/v1/responses/${id}`, { headers }),
    );
  const completed = await retrieve();
  assert.equal((await completed.json()).status, "completed");
  await vercel.tasks.drain();
  const row = await db
    .prepare("SELECT cost_nano, outcome FROM requests WHERE request_id = ?")
    .bind(binding.requestId)
    .first();
  assert.equal(Number(row.cost_nano), 90000);
  assert.equal(row.outcome, "success");
  assert.deepEqual(routed, ["/v1/responses", `/v1/responses/${id}`]);
  const current = await store.state();
  const rotated = structuredClone(await store.revision(current.version));
  rotated.providers[0].credentials[0].auth.api_key = "rotated-key";
  await store.save(rotated, current.version, "tester");
  assert.equal((await retrieve()).status, 404);
  assert.equal(routed.length, 2);
});

for (const [name, open] of Object.entries(databases)) {
  test(`${name}: standard runtime integration`, async (t) => {
    const db = await open();
    await applyMigrations(db, migrationDirectories(db.dialect, ROOT));
    const redis = new MemoryRedis();
    const resources = { db, redis, close: async () => {} };
    const runtime = await createRuntime({
      target: "node",
      root: ROOT,
      source: settings,
      resources,
    });
    const second = await createRuntime({
      target: "node",
      root: ROOT,
      source: settings,
      resources,
    });
    t.after(async () => {
      await runtime.close();
      await second.close();
      await db.close();
      clearConfigCacheForTests();
    });
    const env = runtime.bindings;

    await t.test(
      "concurrent session allocation rotates across shared durable accounts",
      async () => {
        const candidates = [
          {
            provider_id: "codex",
            priority: 1,
            credentials: [
              { credential_id: "a", priority: 1 },
              { credential_id: "b", priority: 1 },
            ],
          },
        ];
        const resolve = async (index) => {
          const registration = await sessionAffinityIdentity(
            "rotation-client",
            `session-${index}`,
            "model",
          );
          const bindings = index % 2 ? second.bindings : env;
          return bindings.SESSION_AFFINITY.getByName(
            registration.object_name,
          ).resolve(candidates, undefined, registration, {
            roundRobinProviderIds: ["codex"],
          });
        };
        const results = await Promise.all(
          Array.from({ length: 8 }, (_, index) => resolve(index)),
        );
        assert.equal(
          results.filter((result) => result.credential_id === "a").length,
          4,
        );
        assert.equal(
          results.filter((result) => result.credential_id === "b").length,
          4,
        );
        const repeated = await Promise.all(
          Array.from({ length: 4 }, () => resolve(0)),
        );
        assert.ok(
          repeated.every(
            (result) => result.credential_id === results[0].credential_id,
          ),
        );
      },
    );

    await t.test(
      "reset leases persist across runtimes and fence former owners",
      async () => {
        const first = env.HEALTH.getByName("reset-lease");
        const other = second.bindings.HEALTH.getByName("reset-lease");
        const lease = await first.claimLease("reset", 60000);
        assert.ok(lease);
        const operation = {
          credential_id: "one",
          account_ref: crypto.randomUUID(),
          credit_id: "credit",
          redeem_request_id: crypto.randomUUID(),
          cooling_until: Date.now() + 60000,
        };
        assert.deepEqual(
          await first.prepareResetLease("reset", lease.owner, operation, 60000),
          operation,
        );
        await first.releaseLease("reset", lease.owner, 0, false);
        const next = await other.claimLease("reset", 60000);
        assert.deepEqual(next.operation, operation);
        await first.releaseLease("reset", lease.owner, 0, true);
        assert.equal(await first.claimLease("reset", 60000), null);
        await other.releaseLease("reset", next.owner, 0, true);
        assert.equal((await first.claimLease("reset", 60000)).operation, null);
      },
    );

    await t.test(
      "fences writes made from stale SQL object snapshots",
      async () => {
        const backend = new SqlObjectBackend(db);
        const old = await backend.scope("test", "fence");
        const current = await backend.scope("test", "fence");
        await current.commit("test", "fence", {
          deletes: [],
          puts: [["value", "new"]],
          alarm: 500,
        });
        await assert.rejects(
          old.commit("test", "fence", {
            clear: true,
            deletes: [],
            puts: [["value", "old"]],
            alarm: null,
          }),
          /Stale/,
        );
        assert.equal(await backend.get("test", "fence", "value"), "new");
        assert.equal(await backend.getAlarm("test", "fence"), 500);
      },
    );

    await t.test(
      "migration failures roll back schema and history together",
      async () => {
        await assert.rejects(
          db.applyMigration(
            "CREATE TABLE migration_test (id INTEGER); INSERT INTO missing_table VALUES (1);",
            "failed.sql",
          ),
        );
        await assert.rejects(db.prepare("SELECT * FROM migration_test").all());
        assert.equal(
          await db
            .prepare("SELECT name FROM schema_migrations WHERE name = ?")
            .bind("failed.sql")
            .first(),
          null,
        );
      },
    );

    await t.test(
      "publishes configuration and protects administrator APIs",
      async () => {
        const unauthorized = await runtime.fetch(
          new Request("http://localhost/console/api/config"),
        );
        assert.equal(unauthorized.status, 401);
        const value = config();
        for (const provider of value.providers) {
          provider.name = provider.id;
          for (const credential of provider.credentials)
            credential.name = credential.id;
        }
        for (const client of value.api_keys) client.name = client.id;
        const saved = await new ControlStore(env.CODY_DB, KEY).save(
          value,
          0,
          "tester",
        );
        assert.equal(saved.version, 1);
        const authenticated = await runtime.fetch(
          new Request("http://localhost/console/api/config", {
            headers: { authorization: "Bearer test-admin-secret" },
          }),
        );
        assert.equal(authenticated.status, 200);
        assert.equal((await authenticated.json()).version, 1);
        const unsafe = await runtime.fetch(
          new Request("http://localhost/console/api/config", {
            method: "PUT",
            headers: {
              authorization: "Bearer test-admin-secret",
              "content-type": "application/json",
            },
            body: "{}",
          }),
        );
        assert.equal(unsafe.status, 403);
        assert.equal(
          (
            await runtime.fetch(
              new Request("http://localhost/console/auth/login"),
            )
          ).status,
          404,
        );
      },
    );

    await t.test(
      "concurrent health updates persist across runtime instances",
      async () => {
        await Promise.all(
          Array.from({ length: 10 }, (_, index) =>
            (index % 2 ? env : second.bindings).HEALTH.getByName(
              "health-test",
            ).recordFailure(),
          ),
        );
        const status =
          await second.bindings.HEALTH.getByName("health-test").getStatus();
        assert.equal(status.failures, 10);
        assert.ok(status.cooling_until > Date.now());
        await env.HEALTH.getByName("health-test").recordSuccess();
        assert.equal(
          (await second.bindings.HEALTH.getByName("health-test").getStatus())
            .cooling_until,
          null,
        );
      },
    );

    await t.test(
      "model bindings persist and promote atomically across runtimes",
      async () => {
        let restarted;
        try {
          await sessionModelBindings(env, async () => {
            await runtime.tasks.drain();
            restarted = await createRuntime({
              target: "node",
              root: ROOT,
              source: settings,
              resources: { ...resources, redis: new MemoryRedis() },
            });
            return restarted.bindings;
          });
        } finally {
          await restarted?.close();
        }
      },
    );

    await t.test(
      "affinity, ownership and session index survive a new runtime",
      async () => {
        const registration = {
          model: null,
          registry_name: "a".repeat(64),
          session_digest: "b".repeat(64),
          session_id: "shared-session",
        };
        const name = `${registration.registry_name}:${registration.session_digest}`;
        const candidates = [
          {
            provider_id: "provider",
            priority: 1,
            credentials: [{ credential_id: "primary", priority: 1 }],
          },
        ];
        const first = await env.SESSION_AFFINITY.getByName(name).resolve(
          candidates,
          undefined,
          registration,
        );
        await runtime.tasks.drain();
        const next = await second.bindings.SESSION_AFFINITY.getByName(
          name,
        ).resolve(candidates, undefined, registration);
        assert.equal(next.status, "hit");
        assert.equal(next.binding_id, first.binding_id);
        assert.equal(
          (
            await env.SESSION_AFFINITY_INDEX.getByName(
              registration.registry_name,
            ).listPage(null, 10)
          ).data[0].session_id,
          "shared-session",
        );
        assert.equal(
          await env.SESSION_AFFINITY.getByName(name).clearIfBindingId(
            "wrong",
            first.generation,
          ),
          false,
        );
        assert.equal(
          await env.SESSION_AFFINITY.getByName(name).clearIfBindingId(
            first.binding_id,
            first.generation,
          ),
          true,
        );
        await runtime.tasks.drain();
      },
    );

    await t.test(
      "proxy cooldowns retain sticky bindings and fence late outcomes",
      async () => {
        const group = {
          id: "proxies",
          revision: 1,
          strategy: "sticky",
          proxies: ["a", "b"].map((id, i) => ({
            id,
            fingerprint: String(i).repeat(64),
            priority: i,
            disabled: false,
          })),
        };
        const input = {
          group,
          owner: { provider_id: "provider" },
          exclude: [],
        };
        const stub = env.PROXY_GROUP.getByName(group.id);
        const first = await stub.select(input);
        assert.deepEqual(
          await second.bindings.PROXY_GROUP.getByName(group.id).select(input),
          first,
        );
        for (let i = 0; i < 3; i++)
          await stub.observe({
            lease: first.lease,
            event_id: crypto.randomUUID(),
            observed_at: Date.now(),
            outcome: "failure",
          });
        const next = await stub.select(input);
        assert.notEqual(next.lease.proxy_id, first.lease.proxy_id);
        await stub.observe({
          lease: first.lease,
          event_id: crypto.randomUUID(),
          observed_at: Date.now(),
          outcome: "success",
        });
        assert.equal(
          (await stub.getStatus(group)).proxies.find(
            (p) => p.id === first.lease.proxy_id,
          ).status,
          "cooling",
        );
        await stub.clear(group, first.lease.proxy_id);
        assert.equal(
          (await stub.select(input)).lease.proxy_id,
          next.lease.proxy_id,
        );
      },
    );

    await t.test(
      "committed proxy owners prune stale bindings across runtimes",
      async () => {
        const id = `ownership-${crypto.randomUUID()}`;
        await proxyBindingLifecycle(
          env.PROXY_GROUP.getByName(id),
          async () => second.bindings.PROXY_GROUP.getByName(id),
          id,
        );
      },
    );

    await t.test("usage delivery is durable and idempotent", async () => {
      const event = usage("runtime-usage", Date.now());
      await env.USAGE_OUTBOX.getByName("ru").enqueue(event);
      await runtime.tasks.drain();
      await second.bindings.USAGE_OUTBOX.getByName("ru").enqueue(event);
      await second.tasks.drain();
      const result = await db
        .prepare("SELECT COUNT(*) AS count FROM requests WHERE request_id = ?")
        .bind(event.request_id)
        .first();
      assert.equal(Number(result.count), 1);
    });

    await t.test(
      "Vercel rejects WebSocket upgrades and authenticates maintenance",
      async () => {
        const vercel = await createRuntime({
          target: "vercel",
          root: ROOT,
          source: { ...settings, DATABASE_URL: "postgres://localhost/cody" },
          resources,
        });
        assert.equal(
          vercel.bindings.REQUEST_BODY_LIMIT_BYTES,
          MAX_VERCEL_REQUEST_BODY_BYTES,
        );
        for (const [path, token] of [
          ["/v1/responses", "test-client-secret"],
          ["/console/api/clients", "test-admin-secret"],
        ]) {
          const oversized = await vercel.fetch(
            new Request(`https://cody.test${path}`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${token}`,
                "x-cody-admin": "1",
                origin: "https://cody.test",
                "content-type": "application/json",
                "content-length": String(MAX_VERCEL_REQUEST_BODY_BYTES + 1),
              },
              body: "{}",
            }),
          );
          assert.equal(oversized.status, 413);
          assert.match(JSON.stringify(await oversized.json()), /4\.5 MB/);
        }
        const response = await vercel.fetch(
          new Request("https://cody.test/v1/responses", {
            headers: {
              authorization: "Bearer test-client-secret",
              upgrade: "websocket",
            },
          }),
        );
        assert.equal(response.status, 501);
        assert.equal(
          (await response.json()).error.code,
          "websocket_unsupported",
        );
        assert.equal(
          (
            await vercel.fetch(
              new Request("https://cody.test/_cody/maintenance"),
            )
          ).status,
          401,
        );
        assert.equal(
          (
            await vercel.fetch(
              new Request("https://cody.test/_cody/maintenance", {
                headers: { authorization: "Bearer test-cron-secret" },
              }),
            )
          ).status,
          200,
        );
        await vercel.close();
      },
    );
  });
}

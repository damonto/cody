import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { config as configFixture, usage } from "./admin/fixtures.ts";
import { ControlStore } from "../src/control/store.ts";
import {
  cleanupRequests,
  expirePendingRequests,
  ingestUsage,
  reportDimensions,
  requestDetail,
  requestList,
  summary,
} from "../src/reporting/store.ts";
import {
  applyMigrations,
  migrationDirectories,
} from "../src/platform/standard/sql/migrate.ts";
import { numberPlaceholders } from "../src/platform/standard/sql/postgres.ts";
import { createSqliteDatabase } from "../src/platform/standard/sql/sqlite.ts";
import { checkExpiredUsageCorrection } from "./helpers/expired-usage.ts";
import { checkIncrementalConfiguration } from "./helpers/entity-configuration.ts";
import { createTestPostgresDatabase } from "./helpers/postgres.mjs";
import { newCodexProvider } from "./helpers/native-provider-fixtures.ts";

const KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const HOUR_MS = 3_600_000;
const range = (from, to) => ({ from, to, time_zone: "UTC", period: "custom" });

const factories = {
  sqlite: async () => createSqliteDatabase(":memory:"),
  postgres: createTestPostgresDatabase,
};

test("placeholders are numbered outside string literals", () => {
  assert.equal(
    numberPlaceholders("SELECT ?, '?' FROM t WHERE a = ? AND b = 'x?'"),
    "SELECT $1, '?' FROM t WHERE a = $2 AND b = 'x?'",
  );
});

for (const [dialect, create] of Object.entries(factories)) {
  test(`${dialect}: reporting groups persisted canonical models`, async (t) => {
    const db = await create();
    t.after(() => db.close());
    await applyMigrations(db, migrationDirectories(dialect, ROOT));
    const provider = await db
      .prepare("SELECT id FROM providers WHERE type = 'codex'")
      .first();
    const family = "gemini-3.8-flash";
    const start = Date.UTC(2026, 8, 14, 10);
    for (const level of ["low", "medium", "high"]) {
      const event = usage(`family-${level}`, start + 1000);
      event.provider_id = provider.id;
      event.model = family;
      event.upstream_model = `${family}-${level}`;
      if (level !== "low")
        event.upstream_observation = {
          request: {
            model: event.upstream_model,
            reasoning: { effort: level },
          },
          response: { model: `${family}-version` },
        };
      await ingestUsage(db, event);
    }
    const window = range(start, start + HOUR_MS);
    const result = await summary(db, window, {}, { group_by: "model" });
    assert.equal(result.ranking.items.length, 1);
    assert.equal(result.ranking.items[0].value, family);
    assert.equal(result.ranking.items[0].totals.requests_count, 3);
    const requests = await requestList(
      db,
      window,
      { model: family },
      { limit: 10 },
    );
    assert.equal(requests.items.length, 3);
    assert.ok(requests.items.every((item) => item.model === family));
    for (const item of requests.items) {
      if (item.request_id === "family-low")
        assert.equal(Object.hasOwn(item, "upstream_observation"), false);
      else
        assert.deepEqual(item.upstream_observation, {
          request: {
            model: item.upstream_model,
            reasoning: { effort: item.request_id.slice("family-".length) },
          },
          response: { model: `${family}-version` },
        });
      assert.deepEqual(
        (await requestDetail(db, item.request_id)).upstream_observation,
        item.upstream_observation,
      );
    }
    const stored = await db
      .prepare("SELECT model, details_json FROM requests")
      .all();
    assert.ok(stored.results.every((row) => row.model === family));
    assert.deepEqual(
      new Set(
        stored.results.map(
          (row) => JSON.parse(row.details_json).upstream_model,
        ),
      ),
      new Set(["low", "medium", "high"].map((level) => `${family}-${level}`)),
    );
    // Reports depend only on stored facts, not the current provider configuration.
    await db
      .prepare("UPDATE providers SET type = 'ai_gateway' WHERE id = ?")
      .bind(provider.id)
      .run();
    assert.deepEqual((await reportDimensions(db, window)).models, [family]);
    assert.equal(
      (await requestDetail(db, "family-high")).upstream_model,
      `${family}-high`,
    );
  });
  test(`${dialect}: saves touch only changed rows and swap aliases atomically`, async (t) => {
    const db = await create();
    t.after(() => db.close());
    await applyMigrations(db, migrationDirectories(dialect, ROOT));
    await checkIncrementalConfiguration(db, KEY);
  });
  test(`${dialect}: correction migration marks historical inferred failures without changing rollups`, async (t) => {
    const db = await create();
    t.after(() => db.close());
    const directory = migrationDirectories(dialect, ROOT)[0];
    await db.exec(
      await readFile(`${directory}/0001_control_and_usage.sql`, "utf8"),
    );
    for (const [id, code, duration] of [
      ["expired", "worker_terminated", null],
      ["observed", "worker_terminated", 19_000],
      ["upstream", "upstream_error", null],
    ]) {
      await db
        .prepare(
          `INSERT INTO requests (
        request_id, event_sequence, started_at, finished_at, endpoint, protocol,
        transport, outcome, duration_ms, usage_status, billing_status, event_json
      ) VALUES (?, 2, ?, ?, 'responses', 'openai', 'http', 'failed', ?, 'missing', 'incomplete', ?)`,
        )
        .bind(
          id,
          Date.UTC(2026, 8, 14, 10),
          Date.UTC(2026, 8, 14, 11),
          duration,
          JSON.stringify({
            diagnostic_code: code,
            observation_issue: "stream_abandoned",
          }),
        )
        .run();
    }
    const before = (await db.prepare("SELECT * FROM usage_hourly").all())
      .results;
    await db.exec(
      await readFile(`${directory}/0011_correct_expired_usage.sql`, "utf8"),
    );
    assert.deepEqual(
      (
        await db
          .prepare(
            "SELECT request_id, is_provisional FROM requests ORDER BY request_id",
          )
          .all()
      ).results,
      [
        { request_id: "expired", is_provisional: 1 },
        { request_id: "observed", is_provisional: 0 },
        { request_id: "upstream", is_provisional: 0 },
      ],
    );
    assert.deepEqual(
      (await db.prepare("SELECT * FROM usage_hourly").all()).results,
      before,
    );
  });
  test(`${dialect}: late terminal usage corrects provisional failures atomically`, async (t) => {
    const db = await create();
    t.after(() => db.close());
    await applyMigrations(db, migrationDirectories(dialect, ROOT));
    await checkExpiredUsageCorrection(db);
  });
  test(`${dialect}: existing models and snapshots without a disabled flag remain enabled`, async (t) => {
    const db = await create();
    t.after(() => db.close());
    const directory = migrationDirectories(dialect, ROOT)[0];
    const migration = "0022_provider_model_disabled.sql";
    for (const name of (await readdir(directory)).sort())
      if (name.endsWith(".sql") && name < migration)
        await db.exec(await readFile(`${directory}/${name}`, "utf8"));
    const { id } = await db
      .prepare("SELECT id FROM providers WHERE type = 'codex'")
      .first();
    const modelId = crypto.randomUUID();
    await db
      .prepare(
        "INSERT INTO provider_models (id, provider_id, model, position, version, created_at, updated_at) VALUES (?, ?, 'model', 0, 1, 1, 1)",
      )
      .bind(modelId, id)
      .run();
    const provider = {
      ...newCodexProvider(),
      id,
      models: ["model"],
      model_settings: { model: { id: modelId } },
    };
    await db
      .prepare(
        "INSERT INTO config_snapshots (version, config_json, actor, created_at) VALUES (1, ?, 'test', 1)",
      )
      .bind(JSON.stringify({ providers: [provider], api_keys: [] }))
      .run();
    await db.exec("UPDATE config_meta SET version = 1 WHERE id = 1");
    await db.exec(await readFile(`${directory}/${migration}`, "utf8"));
    assert.deepEqual(
      await db.prepare("SELECT id, disabled FROM provider_models").first(),
      { id: modelId, disabled: 0 },
    );
    const store = new ControlStore(db, KEY);
    await db.exec("UPDATE provider_models SET disabled = 1");
    const restored = await store.restore(1, 1, "test");
    assert.deepEqual(restored.config.providers[0].model_settings.model, {
      id: modelId,
      disabled: false,
    });
    assert.deepEqual(
      (await store.revision(1)).providers[0].model_settings,
      provider.model_settings,
    );
  });

  test(`${dialect}: migrations apply once`, async (t) => {
    const db = await create();
    t.after(() => db.close());
    const first = await applyMigrations(
      db,
      migrationDirectories(dialect, ROOT),
    );
    assert.deepEqual(first, [
      "0001_control_and_usage.sql",
      "0007_oauth_accounts.sql",
      "0011_correct_expired_usage.sql",
      "0012_entity_configuration.sql",
      "0015_native_provider_defaults.sql",
      "0016_remove_history_notes.sql",
      "0017_siwc_host.sql",
      "0018_cache_write_durations.sql",
      "0021_enforce_provider_types.sql",
      "0022_provider_model_disabled.sql",
      "1001_object_storage.sql",
    ]);
    assert.deepEqual(
      await applyMigrations(db, migrationDirectories(dialect, ROOT)),
      [],
    );
  });

  test(`${dialect}: usage ingestion, rollup and reports`, async (t) => {
    const db = await create();
    t.after(() => db.close());
    await applyMigrations(db, migrationDirectories(dialect, ROOT));
    const base = Date.UTC(2026, 8, 12, 10);
    const finished = usage("req-finished", base + 60_000);
    finished.attempts[0].retry_diagnostic = {
      reason: "output_observed",
      event_type: "response.output_text.delta",
    };
    const started = {
      ...finished,
      sequence: 0,
      phase: "started",
      finished_at: null,
      outcome: "pending",
      first_response_ms: null,
    };
    await ingestUsage(db, started);
    await ingestUsage(db, finished);
    await ingestUsage(db, finished);
    const rollup = await db
      .prepare("SELECT requests_count, success_count FROM usage_hourly")
      .all();
    assert.equal(rollup.results.length, 1);
    assert.equal(Number(rollup.results[0].requests_count), 1);
    assert.equal(Number(rollup.results[0].success_count), 1);

    const detail = await requestDetail(db, "req-finished");
    assert.equal(detail?.request_id, "req-finished");
    assert.deepEqual(
      detail.attempts[0].retry_diagnostic,
      finished.attempts[0].retry_diagnostic,
    );

    const window = range(base, base + 2 * HOUR_MS);
    const report = await summary(db, window, {});
    assert.equal(report.totals.requests_count, 1);
    const dims = await reportDimensions(db, window);
    assert.deepEqual(dims.providers, ["provider"]);
    const list = await requestList(db, window, {}, { limit: 10 });
    assert.equal(list.items.length, 1);

    const pending = usage("req-pending", base + 120_000);
    const pendingStart = {
      ...pending,
      sequence: 0,
      phase: "started",
      finished_at: null,
      outcome: "pending",
      first_response_ms: null,
    };
    await ingestUsage(db, pendingStart);
    await ingestUsage(db, {
      ...pendingStart,
      request_id: "req-background",
      background_deadline_at: base + 48 * HOUR_MS,
    });
    const expired = await expirePendingRequests(db, 1000, base + HOUR_MS);
    assert.equal(expired, 1);
    const reaped = await requestDetail(db, "req-pending");
    assert.equal(reaped?.phase, "finished");
    assert.equal(reaped?.diagnostic_code, "worker_terminated");
    assert.equal(reaped?.duration_ms, null);
    assert.equal(
      (await requestDetail(db, "req-background"))?.outcome,
      "pending",
    );
    assert.equal(await expirePendingRequests(db, 1000, base + 48 * HOUR_MS), 1);
    const background = await requestDetail(db, "req-background");
    assert.equal(background?.outcome, "incomplete");
    assert.equal(background?.diagnostic_code, "background_unobserved");
    await ingestUsage(db, { ...finished, request_id: "req-background" });
    assert.equal(
      (await requestDetail(db, "req-background"))?.outcome,
      "success",
    );

    await cleanupRequests(db, 0);
    const remaining = await db
      .prepare("SELECT COUNT(*) AS count FROM requests")
      .first();
    assert.equal(Number(remaining?.count), 0);
  });

  test(`${dialect}: configuration entities and snapshots commit atomically`, async (t) => {
    const db = await create();
    t.after(() => db.close());
    await applyMigrations(db, migrationDirectories(dialect, ROOT));
    const store = new ControlStore(db, KEY);
    assert.equal((await store.state()).version, 0);
    const config = configFixture();
    for (const provider of config.providers) {
      provider.name = provider.id;
      for (const credential of provider.credentials)
        credential.name = credential.id;
    }
    for (const client of config.api_keys) client.name = client.id;
    const view = await store.save(config, 0, "tester");
    assert.equal(view.version, 1);
    await assert.rejects(
      store.save(config, 0, "tester"),
      /Configuration changed/,
    );
    assert.equal(
      (await store.current()).providers[0].id,
      view.config.providers[0].id,
    );
    assert.equal((await store.revision(1)).revision, 1);
    assert.equal(
      Number(
        (
          await db
            .prepare(
              "SELECT COUNT(*) AS count FROM audit_log WHERE action = 'save_configuration'",
            )
            .first()
        ).count,
      ),
      1,
    );
  });
}

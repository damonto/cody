# Configuration and resource APIs

Read this guide for configuration schemas, SQL entities, resource services, pricing or migrations. For runtime database behavior, also read [Platforms and persistence](platforms.md).

## Ownership and write path

Start with `src/config/schema.ts`, `src/control/resource-input.ts`, `src/admin/resource-schema.ts`, `src/control/services/`, `src/control/store.ts`, `src/control/unit-of-work.ts` and `src/control/compiler.ts`.

- SQL entities are authoritative on every platform. Keep HTTP routes thin: resource services edit typed entities through the configuration unit of work; only the one-way compiler builds runtime configuration.
- Save entities, encrypted secret versions, immutable compiled snapshots, configuration version, price history and audit in one fenced transaction. Writes require the current version and an idempotent operation ID.
- Runtime checks SQL version on every request and WebSocket turn. SQL failures fail closed.
- Generate UUID identities on the server and preserve them across renames. Soft-delete entities and relations; retain historical references without exposing archive browsing or per-entity restoration.
- Management reads query their resource tables without decrypting unrelated secrets. Query projections may access only selected tables. Document projection is reserved for historical recovery and test seeding.
- Configuration restoration keeps current secrets and never restores OAuth token/session state. No persisted drafts, manual publish, publisher object, KV config distribution, whole-config mutation or import/export endpoint.
- The offline [instance transfer CLI](../data-transfer.md) is an operations exception: it copies authoritative tables and encrypted OAuth account state into a fresh instance with the same encryption key. It is not a console configuration workflow and does not create or change schema migrations.
- Keep resource API schemas, runtime schema, compiler and tests consistent. Validate at API and snapshot boundaries; there is no generated JSON Schema or file-based configuration workflow.
- Management request bodies use `MAX_ADMIN_BODY_BYTES` (16 MiB) in `src/shared/payload-limits.ts`, narrowed by the runtime's `REQUEST_BODY_LIMIT_BYTES` when present. Oversized bodies return 413 with the effective limit. The compiled configuration's separate `MAX_COMPILED_CONFIG_BYTES` (1 MiB) still applies.

## Current configuration shape

- Use `providers` directly, without a schema-version field. Only `ai_gateway`, `codex` and `claude` are implemented. Do not accept another native type before its adapter and credential resolver exist.
- AI Gateway permits multiple providers. Native providers are optional singletons by type, with editable names and server-generated IDs. `0015_native_provider_defaults.sql` seeds missing native providers disabled without replacing existing providers or immutable snapshots; the console does not create/delete native providers.
- Deleting an AI Gateway provider atomically soft-deletes its credentials, models, prices and owned routes, and detaches client/route relations. Retain clients with an empty provider list (no upstream access). Soft-delete global/client routes that lose all explicitly allowed providers or whose target is no longer supported; never turn an empty restriction into unrestricted access. Preserve historical identities, snapshots and price versions.
- `providers[].models` contains real upstream model names. AI Gateway always requires non-empty models and credentials. Enabled native providers require both; disabled native providers may save empty arrays so settings and OAuth setup can happen independently. Unsaved forms may be incomplete.
- `model_settings[model].disabled` controls inference for that provider's physical model and its aliases. All configured models may be disabled. Keep those models in management reads, route validation and pricing. Provider saves retain omitted settings on existing models. New models and snapshots without the flag default to enabled. Only removal triggers route and price cleanup.
- Every credential has an ID and explicit `priority` and `disabled`. AI Gateway uses `auth: { type: "api_key", api_key: string }`; native providers use `auth: { type: "oauth", account_ref: UUID }`. An OAuth reference must belong to its provider. Codex owns a provider-wide `use_siwc` switch (default false), persisted in its existing `providers.settings_json` through the native settings API; credentials and other provider types do not accept this field. Reject flat `api_key` fields and mismatched authentication types.
- Native providers use their implemented official endpoints and reject `base_url`. Codex also rejects enabling `anthropic_1m_context` or `emulate_claude_code`; do not broaden native capabilities by inheriting AI Gateway settings.
- Providers do not declare a protocol. Reject `providers[].protocol`; derive the dialect per request in `src/gateway/protocol.ts`.
- SOCKS5 nodes live in top-level `proxy_groups` with `random`, `sticky` or `priority` strategy. Provider and credential `proxy_group` fields reference groups; omitted credential fields inherit, while `null` selects direct access. Reject inline `proxy` fields.
- `PUT /console/api/providers/:id/models/:modelId/pricing` saves the provider model’s `context_window` and `pricing` in one fenced transaction. Check model ownership by UUID. Require both fields with `version` and `operation_id`. A null context clears the annotation and null pricing removes the current price.
- Prices live in `model_prices` and `model_price_versions`; versions have generated UUIDs, a `model_price_id` foreign key and unique `(revision, model_price_id)`. Compiled snapshots carry `version_id`; metering never reconstructs identities from names.
- Model pricing can store a positive decimal `fast_multiplier` alongside its context tiers. OpenAI usage prices each attempt from its observed service tier. For `fast` and `priority`, select the context tier, scale its Standard token rates by the saved multiplier, and round once per charge. `default` uses Standard rates. When the multiplier is absent, Standard and Fast use the same rates. An unsupported service tier yields an unknown cost, as does an undetermined tier when a multiplier is configured. Prices and multipliers remain operator-configured and versioned.
- Global reporting and web-search settings live in `settings`, keyed by name, with encrypted credentials referenced by `secret_id`.

## Cache write duration pricing

- Wire references: [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching) and [Claude prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching). Prices remain operator-configured; public multipliers are not applied automatically.
- Price tiers optionally set `cache_write_30m` / `cache_write_12h` for OpenAI usage and `cache_write_5m` / `cache_write_1h` for Claude usage. Omitted duration prices inherit `cache_write`; explicit zero is free. Shared field/label definitions live in `src/shared/cache-durations.ts`.
- Meter actual response counters: OpenAI `cache_write_tokens_details.ttl_30m_tokens` / `ttl_12h_tokens`, or Claude `cache_creation.ephemeral_5m_input_tokens` / `ephemeral_1h_input_tokens`. Keep unknown counters distinct from zero; never assign writes from a request TTL or model name. Complete duration splits must equal the write total, without double-counting input.
- `0018_cache_write_durations.sql` adds nullable request counters and hourly totals on both SQL dialects. Old v2 events default missing new counters to null; do not reinterpret or reprice historical usage.
- The operator-run PostgreSQL exception in `scripts/sql/migrate-codex-cache-durations.postgres.sql` migrates only current live Codex prices, preserving amounts and preferring existing new fields. Stop traffic/configuration writers, apply schema migrations, deploy the updated application, then run the script before resuming traffic. It atomically commits a new snapshot, price versions, operation and audit; previous snapshots and bills stay immutable. AI Gateway prices require an explicit edit because their provider type does not identify the upstream model's caching format. This is not a runtime compatibility path.

Tests: `tests/cache-durations.test.mjs`, `tests/cache-durations-sql.test.mjs` and `console/e2e/pricing.spec.ts`.

## Image token pricing

- Each price tier optionally sets `image_input`, `image_output`, `image_cache_read` and `image_cache_write` in currency units per million tokens. Omitted rates retain the ordinary charge and rounding; explicit zero is free. Total input still selects the context tier.
- Image input includes cache-read and cache-write images. Charge uncached images separately from ordinary input, and cached images separately from ordinary cache reads/writes, without adding them to token totals again. Missing modality counters (including ambiguous cache writes) leave affected charges unknown when a separate rate is configured. Retain independently known image charges when the corresponding total is missing, and reject contradictory cached text/image subtotals. Do not estimate modality shares.
- Image cache writes use `image_cache_write_tokens`, read from OpenAI-compatible `input_tokens_details.cache_write_tokens_details.image_tokens` (or `prompt_tokens_details`). Only explicit counters or provable zero totals determine the image share. The image write rate applies across durations; differing duration-specific text rates require enough information to assign text writes to durations, otherwise that charge stays unknown.
- Image details are additive v2 metadata stored in request/attempt JSON, not additional SQL aggregate columns. Preserve old price versions and recorded costs.

## Routes and retry validation

- Optional global `model_routes` map client-facing names to upstream models supported by at least one provider. When a route specifies `providers`, each must exist and list the upstream model; routing intersects that list with the authenticated client's allowed providers.
- Optional provider-level `model_routes` target real models in that provider's `models` and must not include a `providers` field. Client API keys may reference only declared providers through `api_keys[].providers`.
- Resolve routes for each candidate provider: provider route > client API key route > global route. The selected provider's route determines the rewritten upstream model.
- Removing a configured physical model soft-deletes unchanged provider-level routes that targeted it and detaches that provider from matching global/client routes. Retire unsupported routes and routes whose explicit allowed-provider list becomes empty, keeping the empty restriction from becoming unrestricted. Newly added or edited invalid routes still fail validation; validate route identities before automatic cleanup.
- Optional provider `retry` enables retries only when explicitly configured. At least one of `status_codes` or `error_codes` must be non-empty exactly when `delays_ms` is non-empty; delays define the shared retry count. Runtime limits are in [Gateway](gateway.md).

## Migration baseline

Inspect the matching files in `migrations/d1/` and `migrations/postgres/`, plus `tests/configuration-cleanup.test.mjs`, `tests/entity-configuration.test.mjs` and `tests/native-provider-defaults.test.mjs` before editing the schema.

- Keep `0001_control_and_usage.sql` stable. Fresh databases initialize the current OAuth account types in `0007_oauth_accounts.sql`. Existing databases retain their applied migration records.
- `0012_entity_configuration.sql` initializes the final entity schema, including `settings` and UUID price versions, and removes old document stores without creating conversion tables.
- The Provider conversion, entity cutover, manual `0013` cleanup and one-time `0014` price migration are retired. Do not recreate their files, parsers, converters or runtime compatibility upgrades.
- Existing databases retain their migration history. Never rerun `0012` to repair an older schema. If a database still has the old `configuration_settings` name, reconcile that schema explicitly before running the updated application; do not add an automatic runtime rename or conversion.
- `0021_enforce_provider_types.sql` applies the current provider type constraints on new and existing databases.
- `0022_provider_model_disabled.sql` adds `provider_models.disabled` with a default of `0` on both dialects. Existing snapshots remain immutable.
- New schema changes go in new migrations. Match D1/PostgreSQL behavior and retain atomicity; SQLite/libSQL reuse D1 migrations plus `migrations/sqlite/`.
- Native history/notes configuration is removed. For existing PostgreSQL installations, run [the manual cleanup SQL](../../scripts/sql/remove-history-notes.postgres.sql) with traffic and configuration writers stopped before starting the new build. It removes `supports_context_management` from provider settings and compiled snapshots; runtime parsing does not normalize removed fields. Migration `0016` cleans provider entities, including defaults seeded by `0015`, without rewriting snapshots.

import {
  bindings,
  defineConfig,
  defineWorker,
  exports,
  triggers,
} from "cf/config";
import * as entrypoint from "./src/worker.ts" with { type: "cf-worker" };

const worker = defineWorker({
  name: "cody",
  compatibilityDate: "2026-08-04",
  entrypoint,
  exports: {
    ServiceHealth: exports.durableObject({
      renamedTo: "ProviderHealth",
      state: "renamed",
    }),
    SessionAffinity: exports.durableObject({ storage: "sqlite" }),
    ResponsesWebSocketProxy: exports.durableObject({ storage: "sqlite" }),
    SessionAffinityIndex: exports.durableObject({ storage: "sqlite" }),
    UsageOutbox: exports.durableObject({ storage: "sqlite" }),
    ConfigPublisher: exports.durableObject({
      state: "deleted",
    }),
    ProviderHealth: exports.durableObject({ storage: "sqlite" }),
    ProxyGroup: exports.durableObject({ storage: "sqlite" }),
    ProviderOAuthAccount: exports.durableObject({ storage: "sqlite" }),
    HttpExecution: exports.durableObject({ storage: "sqlite" }),
    BackgroundResponse: exports.durableObject({ storage: "sqlite" }),
  },
});

export default defineConfig({
  worker: {
    ...worker,
    compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
    workersDev: true,
    observability: {
      enabled: true,
      logs: {
        headSamplingRate: 1,
        persist: true,
      },
      traces: {
        enabled: true,
        headSamplingRate: 0.01,
      },
    },
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: true,
    },
    triggers: [
      triggers.scheduled({
        schedule: "17 * * * *",
      }),
      triggers.queue({
        deadLetterQueue: "cody-usage-dlq",
        maxBatchSize: 25,
        maxBatchTimeout: 2,
        maxRetries: 10,
        name: "cody-usage",
      }),
    ],
    env: {
      MODELS_CACHE_TTL_SECONDS: bindings.text<string>("30"),
      LOG_LEVEL: bindings.text<string>("info"),
      ACCESS_TEAM_DOMAIN: bindings.text<string>(
        "https://damonto.cloudflareaccess.com",
      ),
      ACCESS_AUD: bindings.text<string>(
        "67f224db541b57523a0d49a02d41ee179b19bae02b4f9bc3eee2a5801fda8df4",
      ),
      ADMIN_LOCAL_DEV: bindings.text<string>("false"),
      CONFIG_ENCRYPTION_KEY: bindings.secret(),
      CODY_DB: bindings.d1({
        name: "cody",
        id: "78c229f6-390b-4ffc-815f-ced5f5563277",
      }),
      USAGE_QUEUE: bindings.queue({
        name: "cody-usage",
      }),
      BACKGROUND_RESPONSE: bindings.durableObject({
        worker,
        exportName: "BackgroundResponse",
      }),
      HTTP_EXECUTION: bindings.durableObject({
        worker,
        exportName: "HttpExecution",
      }),
      HEALTH: bindings.durableObject({
        worker,
        exportName: "ProviderHealth",
      }),
      SESSION_AFFINITY: bindings.durableObject({
        worker,
        exportName: "SessionAffinity",
      }),
      SESSION_AFFINITY_INDEX: bindings.durableObject({
        worker,
        exportName: "SessionAffinityIndex",
      }),
      RESPONSES_WEBSOCKET: bindings.durableObject({
        worker,
        exportName: "ResponsesWebSocketProxy",
      }),
      USAGE_OUTBOX: bindings.durableObject({
        worker,
        exportName: "UsageOutbox",
      }),
      PROXY_GROUP: bindings.durableObject({
        worker,
        exportName: "ProxyGroup",
      }),
      PROVIDER_OAUTH_ACCOUNT: bindings.durableObject({
        worker,
        exportName: "ProviderOAuthAccount",
      }),
      ASSETS: bindings.assets(),
    },
  },
});

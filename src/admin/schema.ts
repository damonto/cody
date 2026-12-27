import { validImageUsage } from "../billing/image-usage.ts";
import { validCacheWriteUsage } from "../billing/cache-usage.ts";
import { HealthScope } from "../gateway/health/values.ts";

import { z } from "zod";
import {
  modelPriceSchema,
  modelPricingSchema,
  tokenCountSchema,
} from "../billing/schema.ts";

export const versionSchema = z.strictObject({
  version: tokenCountSchema,
});
export const configurationOperationSchema = versionSchema.extend({
  operation_id: z.uuid(),
});
export const modelPricingBody = configurationOperationSchema.extend({
  context_window: tokenCountSchema.positive().nullable(),
  pricing: modelPricingSchema.nullable(),
});
export const rollbackSchema = configurationOperationSchema.extend({
  revision: tokenCountSchema.positive(),
});
export const priceHistoryQuerySchema = z.object({
  provider_id: z.string().min(1).max(256),
  model: z.string().min(1).max(256),
});
export const priceVersionQuerySchema = z.object({
  id: z.string().min(1).max(4096),
});
export const requestIdSchema = z.object({ id: z.string().min(1).max(256) });
export const runtimeQuerySchema = z.object({
  model: z
    .string()
    .refine((value) => value.trim().length > 0)
    .optional(),
  client_id: z.string().min(1).max(256),
  scope: z.enum(HealthScope).optional(),
  cursor: z.string().min(1).max(2048).optional(),
  limit: z.string().regex(/^\d+$/).optional(),
});
export const sessionListQuerySchema = runtimeQuerySchema.extend({
  session_id_contains: z.string().trim().min(1).optional(),
});
export const healthListSchema = z.object({
  object: z.literal("list"),
  scope: z.enum(HealthScope),
  data: z.array(
    z.object({
      provider_id: z.string(),
      credential_id: z.string().optional(),
      failures: z.number(),
      cooling_until: z.number().nullable(),
    }),
  ),
});
export const sessionListSchema = z.object({
  object: z.literal("list"),
  data: z.array(
    z.object({
      session_id: z.string(),
      model: z.string().nullable(),
      provider_id: z.string(),
      credential_id: z.string(),
      created_at: z.number(),
      updated_at: z.number(),
      expires_at: z.number(),
    }),
  ),
  next_cursor: z.string().nullable(),
});

const nullableCounter = tokenCountSchema
  .nullish()
  .transform((value) => value ?? null);
export const previewSchema = z.strictObject({
  price: modelPriceSchema,
  service_tier: z.enum(["standard", "fast"]).optional(),
  usage: z
    .strictObject({
      image_input_tokens: nullableCounter,
      image_output_tokens: nullableCounter,
      image_cache_read_tokens: nullableCounter,
      image_cache_write_tokens: nullableCounter,
      input_tokens: nullableCounter,
      output_tokens: nullableCounter,
      cache_read_tokens: nullableCounter,
      cache_write_tokens: nullableCounter,
      cache_write_5m_tokens: nullableCounter,
      cache_write_1h_tokens: nullableCounter,
      cache_write_30m_tokens: nullableCounter,
      cache_write_12h_tokens: nullableCounter,
      reasoning_tokens: nullableCounter,
    })
    .superRefine((usage, context) => {
      if (!validImageUsage(usage))
        context.addIssue({
          code: "custom",
          path: ["image_input_tokens"],
          message:
            "Image counters must fit their input, output and cache totals",
        });
      const {
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: read,
        cache_write_tokens: write,
        reasoning_tokens: reasoning,
      } = usage;
      if (
        input !== null &&
        read !== null &&
        write !== null &&
        read + write > input
      ) {
        context.addIssue({
          code: "custom",
          path: ["input_tokens"],
          message: "Cache tokens cannot exceed total input",
        });
      }
      if (output !== null && reasoning !== null && reasoning > output) {
        context.addIssue({
          code: "custom",
          path: ["reasoning_tokens"],
          message: "Reasoning tokens cannot exceed output",
        });
      }
      if (!validCacheWriteUsage(usage)) {
        context.addIssue({
          code: "custom",
          path: ["cache_write_tokens"],
          message:
            "Use one cache duration format; its counters must fit and, when complete, equal total cache writes",
        });
      }
    })
    .transform((usage) => ({
      ...usage,
      uncached_input_tokens:
        usage.input_tokens !== null &&
        usage.cache_read_tokens !== null &&
        usage.cache_write_tokens !== null
          ? usage.input_tokens -
            usage.cache_read_tokens -
            usage.cache_write_tokens
          : null,
    })),
});

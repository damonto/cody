import { z } from "zod";
import { resourceKeys } from "@/lib/resources";
import { ApiError, rpc, read } from "@/lib/api";
import { useConfigurationMutation } from "@/lib/configuration-mutation";
import {
  modelPriceSchema,
  modelPricingSchema,
  tokenCountSchema,
} from "../../../../src/billing/schema";
import type { PriceEditorValues } from "./form-options";

const savedPricingSchema = z.strictObject({
  version: tokenCountSchema.positive(),
  item: z.strictObject({
    context_window: tokenCountSchema.positive().nullable(),
    price: modelPriceSchema.extend({ pricing: modelPricingSchema }).nullable(),
  }),
});

export const priceHistoryKey = (providerId: string, model: string) =>
  ["price-history", providerId, model] as const;

export function useSaveModelPricing(providerId: string, model: string) {
  return useConfigurationMutation<
    { version: number; item: PriceEditorValues },
    PriceEditorValues
  >(
    [
      resourceKeys.providers,
      resourceKeys.native,
      resourceKeys.prices,
      priceHistoryKey(providerId, model),
    ],
    async ({ version, operation_id, item }) => {
      const response = await read(
        rpc.providers[":id"].models[":modelId"].pricing.$put({
          param: { id: providerId, modelId: item.modelId },
          json: {
            version,
            operation_id,
            context_window: item.context_window ?? null,
            pricing: item.pricing ?? null,
          },
        }),
      );
      const saved = savedPricingSchema.safeParse(response);
      if (!saved.success || saved.data.version !== version + 1)
        throw new ApiError(
          "Could not confirm the pricing save. Try again.",
          502,
        );
      const { context_window, price } = saved.data.item;
      if (price && (price.provider_id !== providerId || price.model !== model))
        throw new ApiError(
          "The saved price belongs to another model. Reload the configuration.",
          502,
        );
      return {
        version: saved.data.version,
        item: {
          modelId: item.modelId,
          context_window: context_window ?? undefined,
          pricing: price?.pricing,
        },
      };
    },
  );
}

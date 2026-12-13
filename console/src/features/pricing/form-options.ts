import { z } from "zod";
import { formOptions } from "@tanstack/react-form";
import {
  modelPricingSchema,
  tokenCountSchema,
} from "../../../../src/billing/schema";
import type { PriceTier } from "../../../../src/billing/types";

export const emptyTier = (): PriceTier => ({
  up_to_input_tokens: null,
  input: "",
  output: "",
  cache_write: "",
  cache_read: "",
});
const priceEditorSchema = z.strictObject({
  modelId: z.uuid(),
  context_window: tokenCountSchema.positive().optional(),
  pricing: modelPricingSchema.optional(),
});
export type PriceEditorValues = z.input<typeof priceEditorSchema>;
const defaultPrice: PriceEditorValues = { modelId: "" };
export const priceFormOptions = formOptions({
  defaultValues: defaultPrice,
  validators: { onBlur: priceEditorSchema, onSubmit: priceEditorSchema },
});

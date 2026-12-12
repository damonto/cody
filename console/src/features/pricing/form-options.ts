import type { z } from "zod";
import { formOptions } from "@tanstack/react-form";
import { modelPriceSchema } from "../../../../src/billing/schema";
import type { PriceTier, TokenRates } from "../../../../src/billing/types";

export const tokenRateFields = [
  ["input", "Input"],
  ["output", "Output"],
  ["cache_write", "Cache write"],
  ["cache_read", "Cache read"],
  ["image_input", "Image input"],
  ["image_output", "Image output"],
  ["image_cache_write", "Image cache write"],
  ["image_cache_read", "Image cache read"],
  ["cache_write_30m", "30-minute cache write"],
  ["cache_write_12h", "12-hour cache write"],
  ["cache_write_5m", "5-minute cache write"],
  ["cache_write_1h", "1-hour cache write"],
] as const satisfies readonly (readonly [keyof TokenRates, string])[];

export const emptyTier = (): PriceTier => ({
  up_to_input_tokens: null,
  input: "",
  output: "",
  cache_write: "",
  cache_read: "",
});
export const priceEditorSchema = modelPriceSchema;
const defaultPrice: z.input<typeof priceEditorSchema> = {
  provider_id: "",
  model: "",
};
export const priceFormOptions = formOptions({
  defaultValues: defaultPrice,
  validators: { onBlur: priceEditorSchema, onSubmit: priceEditorSchema },
});

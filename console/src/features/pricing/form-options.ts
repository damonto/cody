import type { z } from "zod";
import { formOptions } from "@tanstack/react-form";
import {
  modelPriceSchema,
  rateSchema,
  tokenRatesSchema,
} from "../../../../src/billing/schema";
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

function micros(value: string): bigint {
  const [whole = "0", fraction = ""] = rateSchema.parse(value).split(".");
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
}

export function fastRatesFromMultiplier(
  tier: PriceTier,
  multiplier: string,
): TokenRates {
  const factor = micros(multiplier);
  if (factor <= 0n) throw new Error("Enter a positive Fast multiplier");
  const rates: Partial<TokenRates> = {};
  for (const [field] of tokenRateFields) {
    const rate = tier[field];
    if (rate !== undefined) {
      const scaled = (micros(rate) * factor + 500_000n) / 1_000_000n;
      const fraction = String(scaled % 1_000_000n)
        .padStart(6, "0")
        .replace(/0+$/, "");
      rates[field] = `${scaled / 1_000_000n}${fraction ? `.${fraction}` : ""}`;
    }
  }
  return tokenRatesSchema.parse(rates);
}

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

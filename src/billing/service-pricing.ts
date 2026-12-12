import type { ModelPricing, TokenRates } from "./types.ts";

export type ServicePricing = "standard" | "fast" | "unknown";

export function hasFastPricing(pricing: ModelPricing | undefined): boolean {
  if (!pricing) return false;
  return (
    pricing.fast_multiplier !== undefined ||
    pricing.tiers.some((tier) => tier.fast !== undefined)
  );
}

function explicitTier(tier: string | undefined): ServicePricing | undefined {
  switch (tier) {
    case "fast":
    case "priority":
      return "fast";
    case "default":
    case "standard":
      return "standard";
    case "auto":
    case undefined:
      return undefined;
    default:
      return "unknown";
  }
}

export function servicePricing(
  pricing: ModelPricing | undefined,
  requested: string | undefined,
  observed: string | undefined,
): ServicePricing {
  const effective = explicitTier(observed);
  if (effective) return effective;
  const intent = explicitTier(requested);
  if (intent === "fast" || intent === "unknown" || hasFastPricing(pricing))
    return "unknown";
  return "standard";
}

export function contextTierIndex(
  pricing: ModelPricing,
  inputTokens: number,
): number {
  return pricing.tiers.findIndex(
    (tier) =>
      tier.up_to_input_tokens === null ||
      inputTokens <= tier.up_to_input_tokens,
  );
}

interface ServiceRates {
  rates: TokenRates;
  multiplier?: string;
}

export function serviceRates(
  pricing: ModelPricing | undefined,
  tierIndex: number | null,
  mode: ServicePricing,
): ServiceRates | undefined {
  if (!pricing || tierIndex === null || mode === "unknown") return undefined;
  const tier = pricing.tiers[tierIndex];
  if (!tier) return undefined;
  if (mode === "standard") return { rates: tier };
  if (pricing.fast_multiplier !== undefined)
    return { rates: tier, multiplier: pricing.fast_multiplier };
  if (tier.fast) return { rates: tier.fast };
  return undefined;
}

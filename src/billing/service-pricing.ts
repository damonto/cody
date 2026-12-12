import type { ModelPricing, TokenRates } from "./types.ts";

export type ServicePricing = "standard" | "fast" | "unknown";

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
  if (
    explicitTier(requested) === "unknown" ||
    pricing?.fast_multiplier !== undefined
  )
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
  tierIndex: number,
  mode: ServicePricing,
): ServiceRates | undefined {
  if (!pricing || mode === "unknown") return undefined;
  const tier = pricing.tiers[tierIndex];
  if (!tier) return undefined;
  if (mode === "fast" && pricing.fast_multiplier !== undefined)
    return { rates: tier, multiplier: pricing.fast_multiplier };
  return { rates: tier };
}

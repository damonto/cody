import type { PricingResources } from "@/lib/resources";
import type { ModelPrice, ModelPricing } from "../../../../src/billing/types";

export interface PricingSource {
  contextWindow: number | undefined;
  pricing: ModelPricing;
}

export interface SourceProvider {
  value: string;
  label: string;
  models: Map<string, PricingSource>;
}

export function pricingView(
  { providers, prices }: Pick<PricingResources, "providers" | "prices">,
  providerId: string,
  model: string,
) {
  const currentPrices = new Map<string, ModelPrice>();
  const byProvider = new Map(
    providers.map((provider) => [
      provider.id,
      { provider, models: new Map<string, PricingSource>() },
    ]),
  );
  for (const price of prices ?? []) {
    if (price.provider_id === providerId) {
      currentPrices.set(price.model, price);
      if (price.model === model) continue;
    }
    const source = byProvider.get(price.provider_id);
    const settings = source?.provider.model_settings?.[price.model];
    if (!source || !settings?.id || !price.pricing) continue;
    source.models.set(price.model, {
      contextWindow: settings.context_window,
      pricing: price.pricing,
    });
  }
  const sources: SourceProvider[] = [];
  for (const { provider, models } of byProvider.values()) {
    if (provider.id === providerId || models.size > 0)
      sources.push({
        value: provider.id,
        label: provider.name ?? provider.id,
        models,
      });
  }
  return { currentPrices, sources };
}

export function copyPricing(source: PricingSource, allowsFastPricing: boolean) {
  const copy = structuredClone(source);
  if (!allowsFastPricing) delete copy.pricing.fast_multiplier;
  return copy;
}

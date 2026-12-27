import type { ProviderConfig } from "../config/types.ts";

export function isProviderModelDisabled(
  provider: ProviderConfig,
  model: string,
): boolean {
  return provider.model_settings?.[model]?.disabled === true;
}

export function hasEnabledProviderModel(provider: ProviderConfig): boolean {
  return provider.models.some(
    (model) => !isProviderModelDisabled(provider, model),
  );
}

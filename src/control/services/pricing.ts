import type { ConfigurationOperation } from "../unit-of-work.ts";
import type { ModelPricing } from "../../billing/types.ts";
import type { ControlStore } from "../store.ts";
import { priceTables } from "../repository.ts";
import { live, pricesFromEntities } from "../compiler.ts";
import { required } from "../errors.ts";
import { modelFor, put } from "./shared.ts";

interface ModelPricingInput {
  context_window: number | null;
  pricing: ModelPricing | null;
}

export class PricingService {
  constructor(private readonly store: ControlStore) {}
  list() {
    return this.store.resource(priceTables, pricesFromEntities);
  }
  get(id: string) {
    return this.store.resource(priceTables, (rows) => {
      const model = required(
        live(rows.provider_models).find((row) => row.id === id),
        "Provider model",
      );
      return (
        pricesFromEntities(rows).find(
          (row) =>
            row.provider_id === model.provider_id && row.model === model.model,
        ) ?? null
      );
    });
  }
  saveModelPricing(
    operation: ConfigurationOperation,
    providerId: string,
    modelId: string,
    { context_window, pricing }: ModelPricingInput,
  ) {
    return this.store.mutate(
      operation,
      (work) => {
        const model = required(
          live(work.rows.provider_models).find(
            (row) => row.id === modelId && row.provider_id === providerId,
          ),
          "Provider model",
        );
        Object.assign(model, {
          context_window,
          version: work.version,
          updated_at: work.now,
        });
        if (pricing === null) {
          work.rows.model_prices = work.rows.model_prices.filter(
            (row) => row.provider_model_id !== model.id,
          );
          return;
        }
        const old = work.rows.model_prices.find(
          (row) => row.provider_model_id === model.id,
        );
        put(work.rows.model_prices, {
          ...work.metadata(old),
          provider_model_id: model.id,
          pricing_json: JSON.stringify(pricing),
        });
      },
      (config) => {
        const model = modelFor(config, modelId);
        const price = config.model_prices?.find(
          (row) =>
            row.provider_id === model.provider.id && row.model === model.name,
        );
        const context_window = model.settings.context_window ?? null;
        if (!price) return { context_window, price: null };
        const { version_id: _version, ...item } = price;
        return { context_window, price: item };
      },
    );
  }
}

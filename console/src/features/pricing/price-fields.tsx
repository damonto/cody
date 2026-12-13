import { Calculator } from "lucide-react";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field";
import { withForm } from "@/lib/form";
import { fieldErrors } from "@/lib/form-errors";
import { ProviderType } from "../../../../src/config/values";
import { emptyTier, priceFormOptions } from "./form-options";
import { PriceTiers } from "./price-tiers";

const props: {
  providerType: ProviderType;
  allowsFastPricing: boolean;
  testPricing: () => void;
} = {
  providerType: ProviderType.AiGateway,
  allowsFastPricing: true,
  testPricing: () => {},
};

export const PriceFields = withForm({
  ...priceFormOptions,
  props,
  render: function PriceFields({
    form,
    providerType,
    allowsFastPricing,
    testPricing,
  }) {
    return (
      <>
        <form.AppField name="context_window">
          {(field) => (
            <field.NumberField
              label="Context window (tokens)"
              placeholder="e.g. 1000000"
              hint="Leave empty when unknown. This annotates usage and does not enforce a request limit."
            />
          )}
        </form.AppField>
        <form.AppField name="pricing">
          {(pricing) => (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-5">
                <div>
                  <h3 className="text-sm font-medium">Token prices</h3>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Unconfigured prices are marked as unpriced.
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() =>
                    pricing.handleChange(
                      pricing.state.value
                        ? undefined
                        : { currency: "USD", tiers: [emptyTier()] },
                    )
                  }
                >
                  {pricing.state.value ? "Remove pricing" : "Configure prices"}
                </Button>
              </div>
              {pricing.state.value && (
                <>
                  <div className="flex flex-wrap items-end gap-4">
                    <div className="w-40">
                      <form.AppField name="pricing.currency">
                        {(field) => (
                          <field.TextField label="Currency" placeholder="USD" />
                        )}
                      </form.AppField>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={testPricing}
                    >
                      <Calculator />
                      Test pricing
                    </Button>
                  </div>
                  <div className="rounded-lg bg-muted/50 p-4 text-xs leading-relaxed text-muted-foreground">
                    The total input context, including cache reads and writes,
                    selects one tier for the entire request. Each upper bound is
                    inclusive. Reasoning is already included in the Output
                    charge.
                  </div>
                  {allowsFastPricing && (
                    <form.AppField name="pricing.fast_multiplier">
                      {(field) => (
                        <field.TextField
                          label="Fast multiplier"
                          placeholder="e.g. 2"
                          hint="Multiplies Standard rates in every context tier. Leave blank to use Standard rates for Fast requests."
                          emptyAsUndefined
                        />
                      )}
                    </form.AppField>
                  )}
                  <PriceTiers form={form} providerType={providerType} />
                  <FieldError errors={fieldErrors(pricing)} />
                </>
              )}
            </>
          )}
        </form.AppField>
      </>
    );
  },
});

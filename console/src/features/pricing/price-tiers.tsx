import { withForm } from "@/lib/form";
import { useState } from "react";
import { fieldErrors } from "@/lib/form-errors";
import { number } from "@/lib/format";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { FieldError } from "@/components/ui/field";
import {
  fastRatesFromMultiplier,
  priceFormOptions,
  tokenRateFields,
} from "./form-options";
import { Input } from "@/components/ui/input";
import { CACHE_WRITE_DURATION_GROUPS } from "../../../../src/shared/cache-durations.ts";
import { pricingDurationFormats } from "./cache-durations";
import type { ProviderType } from "../../../../src/config/values.ts";

const durationProps: { providerType: ProviderType } = {
  providerType: "ai_gateway",
};

export const PriceTiers = withForm({
  ...priceFormOptions,
  props: durationProps,
  render: function PriceTiers({ form, providerType }) {
    const [multiplier, setMultiplier] = useState("2");
    const [scaleError, setScaleError] = useState<string>();
    return (
      <form.AppField name="pricing.tiers" mode="array">
        {(tiers) => (
          <div className="space-y-4">
            <div className="flex flex-wrap items-end gap-3">
              <label className="space-y-1 text-sm">
                <span>Fast multiplier</span>
                <Input
                  value={multiplier}
                  inputMode="decimal"
                  onChange={(event) => {
                    setMultiplier(event.target.value);
                    setScaleError(undefined);
                  }}
                />
              </label>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  try {
                    tiers.handleChange(
                      (tiers.state.value ?? []).map((tier) => ({
                        ...tier,
                        fast: fastRatesFromMultiplier(tier, multiplier),
                      })),
                    );
                    setScaleError(undefined);
                  } catch {
                    setScaleError(
                      "Enter valid standard prices and a positive multiplier within the supported price range.",
                    );
                  }
                }}
              >
                Apply Fast multiplier to all tiers
              </Button>
            </div>
            {scaleError && (
              <p role="alert" className="text-sm text-destructive">
                {scaleError}
              </p>
            )}
            {(tiers.state.value ?? []).map((tier, index) => (
              <div key={index} className="space-y-4 rounded-lg border p-4">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <Badge variant="secondary">Tier {index + 1}</Badge>
                    <span className="text-xs text-muted-foreground">
                      {index === 0
                        ? "From 0 tokens"
                        : `Above ${number(tiers.state.value?.[index - 1]?.up_to_input_tokens)} tokens`}
                    </span>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Remove tier ${index + 1}`}
                    disabled={(tiers.state.value?.length ?? 0) === 1}
                    onClick={() => {
                      const next = structuredClone(tiers.state.value ?? []);
                      next.splice(index, 1);
                      next[next.length - 1].up_to_input_tokens = null;
                      tiers.handleChange(next);
                    }}
                  >
                    <Trash2 />
                  </Button>
                </div>
                {tier.up_to_input_tokens === null ? (
                  <p className="rounded-md bg-muted/50 p-2 text-xs">
                    All remaining context sizes · No upper bound
                  </p>
                ) : (
                  <form.AppField
                    name={`pricing.tiers[${index}].up_to_input_tokens`}
                  >
                    {(field) => (
                      <field.NumberField label="Up to input tokens (inclusive)" />
                    )}
                  </form.AppField>
                )}
                <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                  {(
                    [
                      ["input", "Input"],
                      ["output", "Output"],
                      ["cache_write", "Cache write"],
                      ["cache_read", "Cache read"],
                    ] as const
                  ).map(([key, title]) => (
                    <form.AppField
                      key={key}
                      name={`pricing.tiers[${index}].${key}`}
                    >
                      {(field) => (
                        <field.TextField label={title} placeholder="0.00" />
                      )}
                    </form.AppField>
                  ))}
                </div>
                <details className="text-xs">
                  <summary className="cursor-pointer text-muted-foreground">
                    Optional image token prices
                  </summary>
                  <div className="mt-4 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                    {(
                      [
                        ["image_input", "Image input", "input"],
                        ["image_output", "Image output", "output"],
                        [
                          "image_cache_write",
                          "Image cache write",
                          "cache_write",
                        ],
                        ["image_cache_read", "Image cache read", "cache_read"],
                      ] as const
                    ).map(([key, label, fallback]) => (
                      <form.AppField
                        key={key}
                        name={`pricing.tiers[${index}].${key}`}
                      >
                        {(field) => (
                          <field.TextField
                            label={label}
                            emptyAsUndefined
                            placeholder={tier[fallback] || "Use standard rate"}
                          />
                        )}
                      </form.AppField>
                    ))}
                  </div>
                  <p className="mt-3 text-muted-foreground">
                    Per million tokens. Leave blank to use the standard rate; 0
                    means free. Separate prices require image counters. Missing
                    counters produce an incomplete cost. Image cache writes use
                    one rate across durations; mixed cache durations may leave
                    the standard write cost unknown.
                  </p>
                </details>
                {pricingDurationFormats(providerType, [tier]).map((format) => (
                  <details key={format} className="text-xs">
                    <summary className="cursor-pointer text-muted-foreground">
                      Optional {CACHE_WRITE_DURATION_GROUPS[format].label} cache
                      duration prices
                    </summary>
                    <div className="mt-4 grid gap-4 sm:grid-cols-2">
                      {CACHE_WRITE_DURATION_GROUPS[format].durations.map(
                        ({ price, label }) => (
                          <form.AppField
                            key={price}
                            name={`pricing.tiers[${index}].${price}`}
                          >
                            {(field) => (
                              <field.TextField
                                label={label}
                                emptyAsUndefined
                                placeholder={
                                  tier.cache_write || "Use cache write rate"
                                }
                              />
                            )}
                          </form.AppField>
                        ),
                      )}
                    </div>
                    <p className="mt-3 text-muted-foreground">
                      Separate rates require the upstream to report cache
                      duration counters.
                    </p>
                  </details>
                ))}
                <div className="space-y-3 border-t pt-3">
                  <form.AppField name={`pricing.tiers[${index}].fast`}>
                    {(field) => (
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() =>
                          field.handleChange(
                            tier.fast
                              ? undefined
                              : {
                                  input: "",
                                  output: "",
                                  cache_write: "",
                                  cache_read: "",
                                },
                          )
                        }
                      >
                        {tier.fast
                          ? "Remove Fast prices"
                          : "Configure Fast prices"}
                      </Button>
                    )}
                  </form.AppField>
                  {tier.fast && (
                    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                      {tokenRateFields.map(([key, title], fieldIndex) => (
                        <form.AppField
                          key={key}
                          name={`pricing.tiers[${index}].fast.${key}`}
                        >
                          {(field) => (
                            <field.TextField
                              label={`Fast ${title.toLowerCase()}`}
                              emptyAsUndefined={fieldIndex >= 4}
                            />
                          )}
                        </form.AppField>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ))}
            <FieldError errors={fieldErrors(tiers)} />
            <Button
              type="button"
              variant="outline"
              disabled={(tiers.state.value?.length ?? 0) >= 20}
              onClick={() => {
                const next = structuredClone(tiers.state.value ?? []);
                const last = next.at(-1);
                if (last) {
                  last.up_to_input_tokens =
                    (next.at(-2)?.up_to_input_tokens ?? 0) + 200000;
                  next.push({
                    ...last,
                    up_to_input_tokens: null,
                  });
                }
                tiers.handleChange(next);
              }}
            >
              <Plus />
              Add context tier
            </Button>
          </div>
        )}
      </form.AppField>
    );
  },
});

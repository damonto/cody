import assert from "node:assert/strict";
import test from "node:test";
import {
  copyPricing,
  pricingView,
} from "../console/src/features/pricing/pricing-view.ts";

const pricing = {
  currency: "USD",
  fast_multiplier: "2",
  tiers: [
    {
      up_to_input_tokens: null,
      input: "1",
      output: "4",
      cache_read: "0",
      cache_write: "2",
      cache_write_30m: "0",
      image_output: "6",
    },
  ],
};

test("pricing separates the target price from copy sources across provider refreshes", () => {
  const target = { provider_id: "one", model: "shared", pricing };
  const other = { ...target, provider_id: "two" };
  const providers = ["one", "two"].map((id) => ({
    id,
    model_settings: { shared: { id: crypto.randomUUID() } },
  }));
  const { currentPrices, sources } = pricingView(
    {
      providers,
      prices: [
        target,
        other,
        { ...other, model: "removed-model" },
        { ...other, provider_id: "removed-provider" },
      ],
    },
    "one",
    "shared",
  );
  assert.equal(currentPrices.get("shared"), target);
  assert.equal(sources[0].models.size, 0);
  assert.deepEqual([...sources[1].models.keys()], ["shared"]);
  assert.deepEqual(sources[1].models.get("shared"), {
    contextWindow: undefined,
    pricing,
  });
});

test("copied tiers are independent and dropping Fast never mutates the source", () => {
  const source = { contextWindow: 4096, pricing };
  const standard = copyPricing(source, false);
  const fast = copyPricing(source, true);
  assert.equal(standard.pricing.fast_multiplier, undefined);
  assert.equal(fast.pricing.fast_multiplier, "2");
  assert.deepEqual(fast, source);
  standard.pricing.tiers[0].input = "7";
  fast.pricing.tiers[0].image_output = "0";
  assert.equal(source.pricing.tiers[0].input, "1");
  assert.equal(source.pricing.tiers[0].image_output, "6");
});

import { validImageUsage, uncachedImageTokens } from "./image-usage.ts";
import { BillingStatus } from "./values.ts";
import { CACHE_WRITE_DURATIONS } from "../shared/cache-durations.ts";
import { observedCacheDurations, validCacheWriteUsage } from "./cache-usage.ts";
import { parseRate } from "./config.ts";
import {
  contextTierIndex,
  serviceRates,
  type ServicePricing,
} from "./service-pricing.ts";
import type {
  CostBreakdown,
  ModelPrice,
  TokenUsage,
  TokenRates,
} from "./types.ts";

const DECIMAL_SCALE = 1_000_000n;
// Two six-place decimals, then currency per million tokens to nanounits.
const NANOUNIT_DIVISOR = DECIMAL_SCALE * 1_000n;

function fixedDecimal(value: string): bigint {
  const [whole = "0", fraction = ""] = parseRate(value).split(".");
  return BigInt(whole) * DECIMAL_SCALE + BigInt(fraction.padEnd(6, "0"));
}

// Round half-up once per charge, after applying the factor and token count.
function tokenCostCalculator(multiplier?: string) {
  const factor =
    multiplier === undefined ? DECIMAL_SCALE : fixedDecimal(multiplier);
  function charge(tokens: number, rate: string): number;
  function charge(tokens: number | null, rate: string): number | null;
  function charge(tokens: number | null, rate: string): number | null {
    if (tokens === null) return null;
    if (!Number.isSafeInteger(tokens) || tokens < 0)
      throw new Error("Invalid token count");
    const numerator = BigInt(tokens) * fixedDecimal(rate) * factor;
    const nanos = (numerator + NANOUNIT_DIVISOR / 2n) / NANOUNIT_DIVISOR;
    if (nanos > BigInt(Number.MAX_SAFE_INTEGER))
      throw new Error("Cost exceeds supported monetary precision");
    return Number(nanos);
  }
  return charge;
}

export const tokenCost = tokenCostCalculator();

interface TokenCharge {
  standard: number | null;
  image: number | null;
}

function splitTokenCost(
  total: number | null,
  image: number | null,
  rate: string,
  imageRate: string | undefined,
  charge: typeof tokenCost,
): TokenCharge {
  // Inherited rates retain the single legacy charge and its rounding.
  if (imageRate === undefined)
    return { standard: charge(total, rate), image: 0 };
  if (total === 0 && image === null) image = 0;
  if (total !== null && image !== null && image > total)
    throw new Error("Image tokens exceed total");
  return {
    standard:
      total !== null && image !== null ? charge(total - image, rate) : null,
    image: charge(image, imageRate),
  };
}

interface CacheWriteCharge {
  tokens: number | null;
  rate: string;
}

function cacheWriteDurationCharges(
  usage: TokenUsage,
  tier: TokenRates,
): CacheWriteCharge[] | undefined {
  const durations =
    observedCacheDurations(usage)[0]?.durations ?? CACHE_WRITE_DURATIONS;
  if (durations.every(({ price }) => tier[price] === undefined))
    return undefined;
  return durations.map(({ price, tokens }) => ({
    tokens: usage[tokens] ?? null,
    rate: tier[price] ?? tier.cache_write,
  }));
}

/** Called after duration validation; complete buckets already match the total. */
function ordinaryCacheWriteCost(
  total: number | null,
  rate: string,
  charges: readonly CacheWriteCharge[] | undefined,
  charge: typeof tokenCost,
): number | null {
  if (total === 0) return 0;
  if (!charges) return charge(total, rate);
  if (total === null) return null;
  let cost = 0;
  for (const entry of charges) {
    if (entry.tokens === null) return null;
    cost += charge(entry.tokens, entry.rate);
  }
  return cost;
}

function cacheWriteCost(
  usage: TokenUsage,
  tier: TokenRates,
  charge: typeof tokenCost,
): TokenCharge {
  const total = usage.cache_write_tokens;
  const charges = cacheWriteDurationCharges(usage, tier);
  const image =
    usage.image_cache_write_tokens ??
    (total === 0 || usage.image_input_tokens === 0 ? 0 : null);
  if (tier.image_cache_write === undefined || image === 0)
    return {
      standard: ordinaryCacheWriteCost(
        total,
        tier.cache_write,
        charges,
        charge,
      ),
      image: 0,
    };
  if (total !== null && image === total)
    return { standard: 0, image: charge(image, tier.image_cache_write) };
  if (!charges)
    return splitTokenCost(
      total,
      image,
      tier.cache_write,
      tier.image_cache_write,
      charge,
    );
  const [first, ...remaining] = charges;
  if (
    first &&
    remaining.every(({ rate }) => Number(rate) === Number(first.rate))
  )
    return splitTokenCost(
      total,
      image,
      first.rate,
      tier.image_cache_write,
      charge,
    );
  if (total !== null && charges.every(({ tokens }) => tokens !== null)) {
    const nonzero = charges.filter(({ tokens }) => tokens !== 0);
    const duration = nonzero.length === 1 ? nonzero[0] : undefined;
    if (duration)
      return splitTokenCost(
        total,
        image,
        duration.rate,
        tier.image_cache_write,
        charge,
      );
  }
  // A mixed-duration write total does not reveal the duration of its text tokens.
  return { standard: null, image: charge(image, tier.image_cache_write) };
}

export function emptyCost(
  status: CostBreakdown["status"] = BillingStatus.Unpriced,
): CostBreakdown {
  return {
    status,
    currency: "",
    price_version: null,
    tier_index: null,
    context_tokens: null,
    image_input_nano: null,
    image_output_nano: null,
    image_cache_read_nano: null,
    image_cache_write_nano: null,
    input_nano: null,
    output_nano: null,
    cache_write_nano: null,
    cache_read_nano: null,
    total_nano: null,
  };
}

export function calculateCost(
  usage: TokenUsage,
  price: ModelPrice | undefined,
  version: string | null = null,
  mode: ServicePricing = "standard",
): CostBreakdown {
  if (!validImageUsage(usage)) throw new Error("Invalid image token counts");
  if (!validCacheWriteUsage(usage))
    throw new Error("Invalid cache duration token counts");
  const result = emptyCost(
    price?.pricing ? BillingStatus.Unknown : BillingStatus.Unpriced,
  );
  result.price_version = version;
  result.context_tokens = usage.input_tokens;
  const pricing = price?.pricing;
  if (!pricing) return result;
  result.currency = pricing.currency;
  if (usage.input_tokens === null || mode === "unknown") return result;
  const tierIndex = contextTierIndex(pricing, usage.input_tokens);
  const selected = serviceRates(pricing, tierIndex, mode);
  if (!selected) {
    if (mode === "fast") result.status = BillingStatus.Unpriced;
    return result;
  }
  const { rates: tier, multiplier } = selected;
  const charge =
    multiplier === undefined ? tokenCost : tokenCostCalculator(multiplier);
  result.tier_index = tierIndex;
  const input = splitTokenCost(
    usage.uncached_input_tokens,
    uncachedImageTokens(usage),
    tier.input,
    tier.image_input,
    charge,
  );
  const output = splitTokenCost(
    usage.output_tokens,
    usage.image_output_tokens,
    tier.output,
    tier.image_output,
    charge,
  );
  const cacheRead = splitTokenCost(
    usage.cache_read_tokens,
    usage.image_cache_read_tokens ??
      (usage.image_input_tokens === 0 ? 0 : null),
    tier.cache_read,
    tier.image_cache_read,
    charge,
  );
  result.input_nano = input.standard;
  result.image_input_nano = input.image;
  result.output_nano = output.standard;
  result.image_output_nano = output.image;
  result.cache_read_nano = cacheRead.standard;
  result.image_cache_read_nano = cacheRead.image;
  const cacheWrite = cacheWriteCost(usage, tier, charge);
  result.cache_write_nano = cacheWrite.standard;
  result.image_cache_write_nano = cacheWrite.image;
  const parts = [
    result.input_nano,
    ...(tier.image_input === undefined ? [] : [result.image_input_nano]),
    ...(tier.image_output === undefined ? [] : [result.image_output_nano]),
    ...(tier.image_cache_read === undefined
      ? []
      : [result.image_cache_read_nano]),
    ...(tier.image_cache_write === undefined
      ? []
      : [result.image_cache_write_nano]),
    result.output_nano,
    result.cache_write_nano,
    result.cache_read_nano,
  ];
  const known = parts.filter((value): value is number => value !== null);
  const total = known.reduce((sum, value) => sum + value, 0);
  if (!Number.isSafeInteger(total))
    throw new Error("Cost exceeds supported monetary precision");
  result.total_nano = known.length === 0 ? null : total;
  if (known.length === parts.length) result.status = BillingStatus.Complete;
  else if (known.length > 0) result.status = BillingStatus.Partial;
  else result.status = BillingStatus.Unknown;
  return result;
}

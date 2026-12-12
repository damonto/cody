import { useQuery } from "@tanstack/react-query";
import type { PriceTier } from "../../../../src/billing/types";
import { CACHE_WRITE_DURATIONS } from "../../../../src/shared/cache-durations.ts";
import { read, rpc } from "@/lib/api";
import { date, number } from "@/lib/format";
import { DataTable, Empty, ErrorNotice, Loading } from "@/components/common";
import { tokenRateFields } from "./form-options";

export function PriceHistory({
  providerId,
  model,
  enabled,
  timeZone,
}: {
  providerId: string;
  model: string;
  enabled: boolean;
  timeZone?: string;
}) {
  const history = useQuery({
    queryKey: ["price-history", providerId, model],
    queryFn: ({ signal }) =>
      read(
        rpc.pricing.history.$get(
          { query: { provider_id: providerId, model } },
          { init: { signal } },
        ),
      ),
    enabled,
  });
  if (history.isPending) return <Loading />;
  if (history.error) return <ErrorNotice error={history.error} />;
  return (
    <div className="space-y-3 pt-4">
      {history.data.items.length ? (
        history.data.items.map((item) => {
          const pricing = item.price.pricing;
          const tiers = pricing?.tiers ?? [];
          return (
            <details key={item.id} className="rounded-lg border p-4">
              <summary className="cursor-pointer text-sm font-medium">
                Revision {item.revision}
                <span className="ml-3 text-xs font-normal text-muted-foreground">
                  {date(item.created_at, timeZone)}
                </span>
              </summary>
              <div className="mt-4">
                <p className="mb-2 text-xs text-muted-foreground">
                  {pricing?.currency ?? "Unpriced"} / million tokens
                  {pricing?.fast_multiplier !== undefined && (
                    <> · Fast multiplier ×{pricing.fast_multiplier}</>
                  )}
                </p>
                <DataTable
                  data={tiers}
                  columns={[
                    {
                      id: "bound",
                      header: "Up to",
                      cell: ({ row }) =>
                        row.original.up_to_input_tokens === null
                          ? "Unlimited"
                          : number(row.original.up_to_input_tokens),
                    },
                    ...(
                      [
                        ["input", "Input"],
                        ["output", "Output"],
                        ["cache_write", "Cache write"],
                        ["cache_read", "Cache read"],
                      ] as const
                    ).map(([key, title]) => ({
                      id: key,
                      header: title,
                      cell: ({ row }: { row: { original: PriceTier } }) =>
                        row.original[key],
                    })),
                    ...CACHE_WRITE_DURATIONS.filter(({ price }) =>
                      tiers.some((tier) => tier[price] !== undefined),
                    ).map(({ price, label }) => ({
                      id: price,
                      header: label,
                      cell: ({ row }: { row: { original: PriceTier } }) =>
                        row.original[price] ?? "Use cache write rate",
                    })),
                    ...tokenRateFields
                      .filter(
                        ([field]) =>
                          pricing?.fast_multiplier === undefined &&
                          tiers.some(
                            (tier) => tier.fast?.[field] !== undefined,
                          ),
                      )
                      .map(([field, label]) => ({
                        id: `fast-${field}`,
                        header: `Fast ${label.toLowerCase()}`,
                        cell: ({ row }: { row: { original: PriceTier } }) =>
                          row.original.fast?.[field] ?? "—",
                      })),
                  ]}
                  empty="No pricing in this revision"
                />
              </div>
            </details>
          );
        })
      ) : (
        <Empty title="No saved prices yet">
          Save model prices to create the first price version.
        </Empty>
      )}
    </div>
  );
}

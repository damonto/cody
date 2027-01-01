import { CACHE_WRITE_DURATIONS } from "../../../src/shared/cache-durations.ts";
import {
  servicePricing,
  serviceRates,
} from "../../../src/billing/service-pricing.ts";
import { UpstreamMismatchIndicator } from "@/features/requests/upstream-observation";
import { RetryDecision } from "@/features/requests/retry-diagnostic";
import { useReporting } from "@/lib/resources";
import { useEntityNames } from "@/lib/api";
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ChevronLeft,
  ChevronRight,
  Clock,
  Coins,
  Layers,
  RefreshCw,
} from "lucide-react";
import { read, rpc, params, type UsageEvent } from "@/lib/api";
import { compact, date, duration, label, money, number } from "@/lib/format";
import {
  CopyButton,
  DataTable,
  DetailLink,
  ErrorNotice,
  Loading,
  PageHeading,
  Status,
  type DataColumn,
} from "@/components/common";
import { ReportFilters, useReportFilters } from "@/components/report-filters";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Progress } from "@/components/ui/progress";

export default function Requests() {
  const names = useEntityNames();
  const { values, invalid } = useReportFilters();
  const reporting = useReporting();
  const [cursor, setCursor] = useState<{ filter: string; history: string[] }>({
    filter: "",
    history: [""],
  });
  const filter = params(values);
  const history = cursor.filter === filter ? cursor.history : [""];
  const current = history.at(-1) ?? "";
  const [selected, setSelected] = useState<string | null>(null);
  const report = useQuery({
    queryKey: ["requests", filter, current],
    queryFn: ({ signal }) =>
      read(
        rpc.requests.$get(
          { query: { ...values, cursor: current || undefined } },
          { init: { signal } },
        ),
      ),
    enabled: !invalid,
  });
  const timeZone =
    report.data?.range?.time_zone ?? reporting.data?.item.time_zone;
  const columns = useMemo<DataColumn<UsageEvent>[]>(
    () => [
      {
        id: "request",
        header: "Request / started",
        cell: ({ row }) => (
          <div>
            <DetailLink onClick={() => setSelected(row.original.request_id)}>
              <span className="font-mono text-xs">
                {row.original.request_id.slice(0, 12)}
              </span>
            </DetailLink>
            <p className="mt-1 whitespace-nowrap text-[11px] text-muted-foreground">
              {date(row.original.started_at, timeZone)}
            </p>
          </div>
        ),
      },
      {
        id: "route",
        header: "Provider / model",
        cell: ({ row }) => (
          <div className="max-w-52">
            <p className="truncate font-medium">
              {names[row.original.provider_id] ??
                (row.original.provider_id || "Unrouted")}
            </p>
            <div className="flex items-center gap-1.5">
              <p
                className="min-w-0 truncate text-xs text-muted-foreground"
                title={row.original.model}
              >
                {row.original.model ||
                  row.original.requested_model ||
                  row.original.endpoint}
              </p>
              <UpstreamMismatchIndicator
                observation={row.original.upstream_observation}
              />
            </div>
          </div>
        ),
      },
      {
        id: "status",
        header: "Outcome",
        cell: ({ row }) => <Status value={row.original.outcome} />,
      },
      {
        id: "first_response",
        header: "First response",
        cell: ({ row }) => (
          <span className="whitespace-nowrap tabular-nums">
            {duration(row.original.first_response_ms)}
          </span>
        ),
      },
      {
        id: "duration",
        header: "Duration",
        cell: ({ row }) => (
          <span className="whitespace-nowrap tabular-nums">
            {duration(row.original.duration_ms)}
          </span>
        ),
      },
      ...(
        [
          ["input_tokens", "Input"],
          ["output_tokens", "Output"],
          ["cache_read_tokens", "Cache read"],
          ["cache_write_tokens", "Cache write"],
          ["reasoning_tokens", "Reasoning"],
        ] as const
      ).map(([key, title]) => ({
        id: key,
        header: title,
        cell: ({ row }: { row: { original: UsageEvent } }) => (
          <span className="tabular-nums">
            {number(row.original.usage.tokens[key])}
          </span>
        ),
      })),
      {
        id: "context",
        header: "Context / window",
        cell: ({ row }) => (
          <span className="whitespace-nowrap text-xs tabular-nums">
            {compact(row.original.context_tokens)} /{" "}
            {compact(row.original.context_window)}
          </span>
        ),
      },
      {
        id: "cost",
        header: "Cost",
        cell: ({ row }) => (
          <div className="whitespace-nowrap">
            <p className="tabular-nums">
              {money(
                row.original.billing.total_nano,
                row.original.billing.currency,
              )}
            </p>
            <p className="text-[11px] capitalize text-muted-foreground">
              {label(row.original.billing.status)}
            </p>
          </div>
        ),
      },
    ],
    [timeZone, names],
  );
  return (
    <>
      <PageHeading
        title="Request log"
        description="Inspect timing, token usage, context, and the price applied to each retained request."
      />
      <ReportFilters
        timeZone={timeZone}
        range={report.data?.range}
        requests
        fetching={report.isFetching}
        refresh={() => void report.refetch()}
      />
      {report.error && (
        <ErrorNotice error={report.error} retry={() => void report.refetch()} />
      )}
      {report.data?.range && (
        <p className="text-xs text-muted-foreground">
          {report.data.range.period === "total"
            ? "All time through "
            : date(report.data.range.from, timeZone) + " – "}
          {date(report.data.range.to, timeZone)}
          {report.data.retention &&
          report.data.range.from < report.data.retention.from
            ? " · Request details are retained for " +
              report.data.retention.days +
              " days; older aggregates remain in Overview."
            : ""}
        </p>
      )}
      <Card className="overflow-hidden py-0 shadow-none">
        {report.isPending && !invalid ? (
          <Loading />
        ) : (
          <DataTable
            data={report.data?.items ?? []}
            columns={columns}
            empty="No requests in this period"
          />
        )}
      </Card>
      <div className="flex flex-wrap items-center justify-between gap-4 text-xs text-muted-foreground">
        <span>
          Unknown counters are shown as —. Input includes caches; Output
          includes Reasoning.
        </span>
        <div className="flex items-center gap-3">
          <span>Page {history.length}</span>
          <Button
            variant="outline"
            size="sm"
            disabled={history.length <= 1 || report.isFetching}
            onClick={() => setCursor({ filter, history: history.slice(0, -1) })}
          >
            <ChevronLeft />
            Previous
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={!report.data?.next_cursor || report.isFetching}
            onClick={() => {
              if (report.data?.next_cursor)
                setCursor({
                  filter,
                  history: [...history, report.data.next_cursor],
                });
            }}
          >
            Next
            <ChevronRight />
          </Button>
        </div>
      </div>
      <Sheet
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
      >
        {/* Finish dismissing with the overlay so the next row click opens a fresh sheet. */}
        <SheetContent className="w-full overflow-y-auto p-0 data-closed:duration-100 sm:max-w-2xl">
          <SheetHeader className="border-b p-6">
            <SheetTitle>Request details</SheetTitle>
            <SheetDescription>
              Usage and pricing captured when the request ran.
            </SheetDescription>
          </SheetHeader>
          {selected && <RequestDetail id={selected} timeZone={timeZone} />}
        </SheetContent>
      </Sheet>
    </>
  );
}
function Details({ rows }: { rows: Array<[string, React.ReactNode]> }) {
  return (
    <dl className="divide-y">
      {rows.map(([title, value]) => (
        <div
          key={title}
          className="flex items-start justify-between gap-6 py-3 text-sm"
        >
          <dt className="shrink-0 text-muted-foreground">{title}</dt>
          <dd className="min-w-0 break-all text-right font-medium tabular-nums">
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}
function RequestDetail({ id, timeZone }: { id: string; timeZone?: string }) {
  const names = useEntityNames();
  const detail = useQuery({
    queryKey: ["request", id],
    queryFn: ({ signal }) =>
      read(rpc.requests[":id"].$get({ param: { id } }, { init: { signal } })),
  });
  if (detail.isPending) return <Loading />;
  if (detail.error)
    return (
      <div className="p-6">
        <ErrorNotice error={detail.error} retry={() => void detail.refetch()} />
      </div>
    );
  const item = detail.data;
  const observation = item.upstream_observation;
  const effort =
    observation?.request.effective_reasoning_effort ??
    observation?.request.reasoning?.effort;
  let reasoningEffort = "Not recorded";
  if (typeof effort === "number") reasoningEffort = number(effort);
  else if (effort)
    reasoningEffort = effort.charAt(0).toUpperCase() + effort.slice(1);
  else if (observation) reasoningEffort = "Not specified";
  return (
    <div className="space-y-5 p-6">
      <div className="flex items-center justify-between">
        <Status value={item.outcome} />
        <div className="flex items-center gap-3">
          <span className="text-xs text-muted-foreground">
            {item.protocol} · {item.transport}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={detail.isFetching}
            onClick={() => void detail.refetch()}
          >
            <RefreshCw />
            Refresh
          </Button>
        </div>
      </div>
      <div className="flex items-center gap-2 rounded-lg border bg-muted/30 px-3 py-2">
        <code className="min-w-0 flex-1 truncate text-xs">
          {item.request_id}
        </code>
        <CopyButton value={item.request_id} title="Copy request ID" />
      </div>
      <Tabs defaultValue="usage">
        <TabsList className="w-full">
          <TabsTrigger value="usage">
            <Layers />
            Usage
          </TabsTrigger>
          <TabsTrigger value="billing">
            <Coins />
            Pricing
          </TabsTrigger>
          <TabsTrigger value="routing">
            <Clock />
            Routing & attempts
          </TabsTrigger>
        </TabsList>
        <TabsContent value="usage">
          <Details
            rows={[
              ["Started", date(item.started_at, timeZone)],
              ["First response", duration(item.first_response_ms)],
              ["First generation event", duration(item.ttft_ms)],
              ["First text", duration(item.first_text_ms)],
              ["Total duration", duration(item.duration_ms)],
              [
                "Usage status",
                <Status key="usage-status" value={item.usage.status} />,
              ],
              [
                "Input (including caches)",
                number(item.usage.tokens.input_tokens),
              ],
              [
                "Uncached input",
                number(item.usage.tokens.uncached_input_tokens),
              ],
              [
                "Output (including reasoning)",
                number(item.usage.tokens.output_tokens),
              ],
              [
                "Image input (including cached images)",
                number(item.usage.tokens.image_input_tokens),
              ],
              ["Image output", number(item.usage.tokens.image_output_tokens)],
              [
                "Image cache write",
                number(item.usage.tokens.image_cache_write_tokens),
              ],
              [
                "Image cache read",
                number(item.usage.tokens.image_cache_read_tokens),
              ],
              ["Cache read", number(item.usage.tokens.cache_read_tokens)],
              ["Cache write", number(item.usage.tokens.cache_write_tokens)],
              ...CACHE_WRITE_DURATIONS.map(
                ({ tokens, label }): [string, string] => [
                  label,
                  number(item.usage.tokens[tokens]),
                ],
              ),
              ["Reasoning", number(item.usage.tokens.reasoning_tokens)],
              ["Context size", compact(item.context_tokens)],
              ["Context window", compact(item.context_window)],
            ]}
          />
          {item.context_tokens !== null && item.context_window !== null && (
            <div className="mt-3 space-y-2">
              <Progress
                value={Math.min(
                  100,
                  (item.context_tokens / item.context_window) * 100,
                )}
              />
              <p className="text-xs text-muted-foreground">
                {((item.context_tokens / item.context_window) * 100).toFixed(1)}
                % of configured context window
              </p>
            </div>
          )}
        </TabsContent>
        <TabsContent value="billing">
          <Details
            rows={[
              [
                "Pricing status",
                <Status key="billing-status" value={item.billing.status} />,
              ],
              [
                "Known total",
                money(item.billing.total_nano, item.billing.currency),
              ],
              ["Input", money(item.billing.input_nano, item.billing.currency)],
              [
                "Image input",
                money(item.billing.image_input_nano, item.billing.currency),
              ],
              [
                "Image output",
                money(item.billing.image_output_nano, item.billing.currency),
              ],
              [
                "Image cache write",
                money(
                  item.billing.image_cache_write_nano,
                  item.billing.currency,
                ),
              ],
              [
                "Image cache read",
                money(
                  item.billing.image_cache_read_nano,
                  item.billing.currency,
                ),
              ],
              [
                "Output",
                money(item.billing.output_nano, item.billing.currency),
              ],
              [
                "Cache write",
                money(item.billing.cache_write_nano, item.billing.currency),
              ],
              [
                "Cache read",
                money(item.billing.cache_read_nano, item.billing.currency),
              ],
              [
                "Selected tier",
                item.billing.tier_index === null
                  ? "—"
                  : String(item.billing.tier_index + 1),
              ],
              ["Tier input size", number(item.billing.context_tokens)],
              ["Price version", item.billing.price_version ?? "—"],
              ["Configuration revision", item.config_revision ?? "—"],
            ]}
          />
          {item.billing.price_version && item.billing.tier_index !== null && (
            <AppliedRates
              version={item.billing.price_version}
              tierIndex={item.billing.tier_index}
              protocol={item.protocol}
              requestedTier={observation?.request.service_tier}
              observedTier={observation?.response.service_tier}
              hasRetries={item.attempts.length > 1}
            />
          )}
          <p className="mt-4 text-xs leading-relaxed text-muted-foreground">
            Prices are snapshotted per provider and model. Editing prices does
            not recalculate historical requests. Each retry is priced
            separately; the request total includes known attempt costs.
          </p>
        </TabsContent>
        <TabsContent value="routing">
          <Details
            rows={[
              ["Client", names[item.client_id] ?? (item.client_id || "—")],
              [
                "Provider",
                names[item.provider_id] ?? (item.provider_id || "—"),
              ],
              [
                "Credential",
                names[item.credential_id] ?? (item.credential_id || "—"),
              ],
              ...(item.codex_auth_mode
                ? [
                    ["Codex authorization", item.codex_auth_mode] satisfies [
                      string,
                      string,
                    ],
                  ]
                : []),
              ["Requested model", item.requested_model || "—"],
              [
                "Routed model",
                <span
                  key="routed-model"
                  className="inline-flex items-center justify-end gap-1.5"
                >
                  <span>{item.model || "—"}</span>
                  <UpstreamMismatchIndicator
                    observation={observation}
                    field="model"
                  />
                </span>,
              ],
              ...(item.upstream_model && item.upstream_model !== item.model
                ? [
                    ["Upstream model", item.upstream_model] satisfies [
                      string,
                      string,
                    ],
                  ]
                : []),
              [
                "Reasoning Effort",
                <span
                  key="reasoning-effort"
                  className="inline-flex items-center justify-end gap-1.5"
                >
                  <span>{reasoningEffort}</span>
                  <UpstreamMismatchIndicator
                    observation={observation}
                    field="effort"
                  />
                </span>,
              ],
              ["Endpoint", `${item.method} /${item.endpoint}`],
              ...(observation?.request.service_tier ||
              observation?.response.service_tier
                ? [
                    [
                      "Requested service tier",
                      observation.request.service_tier ?? "—",
                    ] satisfies [string, string],
                    [
                      "Upstream service tier",
                      observation.response.service_tier ?? "—",
                    ] satisfies [string, string],
                  ]
                : []),
              ["HTTP status", item.http_status ?? "—"],
              ["Response ID", item.response_id ?? "—"],
              ["Connection ID", item.connection_id ?? "—"],
              ["Diagnostic", item.diagnostic_code ?? "—"],
              ["Observation issue", item.observation_issue ?? "—"],
            ]}
          />
          <h3 className="mb-2 mt-6 text-sm font-medium">Upstream attempts</h3>
          <DataTable
            data={item.attempts}
            columns={[
              {
                id: "attempt",
                header: "Attempt",
                cell: ({ row }) => row.original.attempt,
              },
              {
                id: "status",
                header: "HTTP",
                cell: ({ row }) => row.original.status ?? "—",
              },
              {
                id: "duration",
                header: "Duration",
                cell: ({ row }) => duration(row.original.duration_ms),
              },
              {
                id: "delay",
                header: "Retry delay",
                cell: ({ row }) => duration(row.original.retry_delay_ms),
              },
              {
                id: "retry-decision",
                header: "Retry decision",
                cell: ({ row }) => (
                  <RetryDecision value={row.original.retry_diagnostic} />
                ),
              },
              ...(item.attempts.some(
                (attempt) =>
                  attempt.service_tier || attempt.requested_service_tier,
              )
                ? [
                    {
                      id: "service-tier",
                      header: "Upstream service tier",
                      cell: ({
                        row,
                      }: {
                        row: { original: (typeof item.attempts)[number] };
                      }) => row.original.service_tier ?? "—",
                    },
                  ]
                : []),
              {
                id: "cost",
                header: "Known cost",
                cell: ({ row }) =>
                  money(
                    row.original.billing?.total_nano,
                    row.original.billing?.currency ?? "",
                  ),
              },
              {
                id: "cache-durations",
                header: "Cache writes",
                cell: ({ row }) =>
                  row.original.usage ? (
                    <details>
                      <summary className="cursor-pointer">
                        {number(row.original.usage.tokens.cache_write_tokens)}{" "}
                        tokens
                      </summary>
                      <Details
                        rows={CACHE_WRITE_DURATIONS.map(({ tokens, label }) => [
                          label,
                          number(row.original.usage?.tokens[tokens]),
                        ])}
                      />
                    </details>
                  ) : (
                    "—"
                  ),
              },
            ]}
            empty="No upstream attempt recorded"
          />
        </TabsContent>
      </Tabs>
    </div>
  );
}

function AppliedRates({
  version,
  tierIndex,
  protocol,
  requestedTier,
  observedTier,
  hasRetries,
}: {
  version: string;
  tierIndex: number;
  protocol: UsageEvent["protocol"];
  requestedTier: string | undefined;
  observedTier: string | undefined;
  hasRetries: boolean;
}) {
  const price = useQuery({
    queryKey: ["price-version", version],
    queryFn: ({ signal }) =>
      read(
        rpc.pricing.version.$get(
          { query: { id: version } },
          { init: { signal } },
        ),
      ),
    staleTime: Infinity,
  });
  if (price.isPending) return <Loading />;
  if (price.error) return <ErrorNotice error={price.error} />;
  const pricing = price.data.price.pricing;
  const mode =
    protocol === "openai"
      ? servicePricing(pricing, requestedTier, observedTier)
      : "standard";
  const selected = serviceRates(pricing, tierIndex, mode);
  if (!selected) return null;
  const { rates, multiplier } = selected;
  const applied = (rate: string) =>
    multiplier === undefined ? rate : `${rate} × ${multiplier}`;
  return (
    <div className="mt-4 rounded-lg border p-4">
      <h3 className="text-sm font-medium">
        {hasRetries ? "Final attempt rates" : "Applied rates"} per million
        tokens
      </h3>
      <Details
        rows={[
          ["Input", applied(rates.input)],
          ["Output", applied(rates.output)],
          ["Cache write", applied(rates.cache_write)],
          ["Cache read", applied(rates.cache_read)],
          ...CACHE_WRITE_DURATIONS.flatMap(
            ({ price, label }): [string, string][] => {
              const rate = rates[price];
              return rate === undefined ? [] : [[label, applied(rate)]];
            },
          ),
        ]}
      />
    </div>
  );
}

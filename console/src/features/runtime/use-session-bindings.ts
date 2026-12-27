import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { InferResponseType } from "hono/client";
import { read, rpc } from "@/lib/api";

const PAGE_SIZE = 100;
const FIRST_PAGE = { cursor: "", offset: 0 };
type TimeField = "updated_at" | "expires_at";
type SessionSort = {
  field: TimeField;
  direction: "ascending" | "descending";
};

function nextSort(
  field: TimeField,
  sort?: SessionSort,
): SessionSort | undefined {
  const initial = field === "updated_at" ? "descending" : "ascending";
  if (sort?.field !== field) return { field, direction: initial };
  if (sort.direction !== initial) return undefined;
  return {
    field,
    direction: initial === "ascending" ? "descending" : "ascending",
  };
}

type SessionList = InferResponseType<typeof rpc.runtime.sessions.$get, 200>;

interface SessionRequest {
  filter: string;
  cursor: string;
  allPages: boolean;
}

async function loadSessions(
  clientId: string,
  { filter, cursor, allPages }: SessionRequest,
  signal: AbortSignal,
) {
  // Filtered index scans may return empty pages with a continuation.
  // Timestamps live on bindings, so only sorting requires every match.
  const rows: SessionList["data"] = [];
  do {
    const limit = allPages ? PAGE_SIZE : PAGE_SIZE - rows.length;
    const page = await read(
      rpc.runtime.sessions.$get(
        {
          query: {
            client_id: clientId,
            session_id_contains: filter || undefined,
            cursor: cursor || undefined,
            limit: String(limit),
          },
        },
        { init: { signal } },
      ),
    );
    rows.push(...page.data);
    cursor = page.next_cursor ?? "";
  } while (cursor && (allPages || (filter && rows.length < PAGE_SIZE)));
  return { rows, cursor };
}

export function useSessionBindings(clientId: string) {
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<SessionSort>();
  const [page, setPage] = useState(FIRST_PAGE);
  const filter = search.trim().toLowerCase();
  const [debouncedFilter, setDebouncedFilter] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedFilter(filter), 250);
    return () => clearTimeout(timer);
  }, [filter]);

  const request = { filter, cursor: page.cursor, allPages: !!sort };
  const { data, error, isFetching, isPending } = useQuery({
    queryKey: ["runtime-sessions", clientId, request],
    queryFn: ({ signal }) => loadSessions(clientId, request, signal),
    enabled: !!clientId && (!filter || filter === debouncedFilter),
  });

  const rows = useMemo(() => {
    if (!data) return [];
    if (!sort) return data.rows;
    const { field, direction } = sort;
    const sign = direction === "ascending" ? 1 : -1;
    return data.rows.toSorted((a, b) => sign * (a[field] - b[field]));
  }, [data, sort]);
  const lastOffset =
    Math.max(0, Math.ceil(rows.length / PAGE_SIZE) - 1) * PAGE_SIZE;
  const offset = Math.min(page.offset, lastOffset);
  const first = () => setPage(FIRST_PAGE);
  let empty = "No active session bindings";
  if (page.cursor) empty = "No more session bindings";
  else if (filter) empty = "No matching session bindings";

  return {
    error,
    isFetching,
    loading: isPending,
    rows: rows.slice(offset, offset + PAGE_SIZE),
    search,
    empty,
    filter(value: string) {
      setSearch(value);
      first();
    },
    sortHeader(field: TimeField) {
      return {
        direction: sort?.field === field ? sort.direction : undefined,
        toggle() {
          setSort(nextSort(field, sort));
          first();
        },
      };
    },
    hasPrevious: !!page.cursor || offset > 0,
    hasNext: !!data?.cursor || offset < lastOffset,
    first,
    next: () => {
      if (data?.cursor) setPage({ cursor: data.cursor, offset: 0 });
      else if (offset < lastOffset)
        setPage({ cursor: "", offset: offset + PAGE_SIZE });
    },
  };
}

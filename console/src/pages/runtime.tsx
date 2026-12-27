import { useReporting } from "@/lib/resources";
import { useEntityNames } from "@/lib/api";
import { HealthScope } from "../../../src/gateway/health/values.ts";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, ShieldCheck, Unplug } from "lucide-react";
import { toast } from "sonner";
import { read, rpc, useConfigurationState } from "@/lib/api";
import { date } from "@/lib/format";
import {
  Choice,
  DataTable,
  Empty,
  ErrorNotice,
  Loading,
  PageHeading,
} from "@/components/common";
import { useSessionBindings } from "@/features/runtime/use-session-bindings";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

type ClearAction =
  | { kind: "health"; providerId: string; credentialId?: string }
  | { kind: "session"; sessionId: string; model: string | null };
export default function Runtime() {
  const names = useEntityNames();
  const [tab, setTab] = useState("health");
  const [selected, setSelected] = useState("");
  const [scope, setScope] = useState<"inference" | "catalog">(
    HealthScope.Inference,
  );
  const [confirmation, setConfirmation] = useState<{
    action: ClearAction;
    title: string;
    description: string;
  } | null>(null);
  const queryClient = useQueryClient();
  const configuration = useConfigurationState();
  const reporting = useReporting();
  const clients = useQuery({
    queryKey: ["runtime-clients", configuration.data?.version],
    queryFn: ({ signal }) =>
      read(rpc.runtime.clients.$get({}, { init: { signal } })),
  });
  const clientId =
    clients.data?.items.find((client) => client.id === selected)?.id ??
    clients.data?.items[0]?.id ??
    "";
  const health = useQuery({
    queryKey: ["runtime-health", clientId, scope],
    queryFn: ({ signal }) =>
      read(
        rpc.runtime.health.$get(
          { query: { client_id: clientId, scope } },
          { init: { signal } },
        ),
      ),
    enabled: !!clientId && tab === "health",
  });
  const sessions = useSessionBindings(tab === "sessions" ? clientId : "");
  const clear = useMutation({
    mutationFn: (action: ClearAction) => {
      const query = { client_id: clientId, scope };
      if (action.kind === "session") {
        return read(
          rpc.runtime.sessions[":id"].$delete({
            param: { id: encodeURIComponent(action.sessionId) },
            query: { ...query, model: action.model ?? undefined },
          }),
        );
      }
      const param = { id: action.providerId };
      if (action.credentialId)
        return read(
          rpc.runtime.health[":id"][":credentialId"].$delete({
            param: { ...param, credentialId: action.credentialId },
            query,
          }),
        );
      return read(rpc.runtime.health[":id"].$delete({ param, query }));
    },
    onSuccess: (_, action) => {
      toast.success("Runtime state updated");
      setConfirmation(null);
      const resource =
        action.kind === "session" ? "runtime-sessions" : "runtime-health";
      void queryClient.invalidateQueries({ queryKey: [resource] });
    },
    onError: (error) => toast.error(error.message),
  });
  const timeZone = reporting.data?.item.time_zone;
  return (
    <>
      <PageHeading
        title="Runtime"
        description="Inspect cooldowns and session bindings through a current client identity."
      >
        <Button
          variant="outline"
          onClick={() => {
            if (tab === "sessions")
              void queryClient.invalidateQueries({
                queryKey: ["runtime-sessions", clientId],
              });
            else void health.refetch();
          }}
          disabled={!clientId || health.isFetching || sessions.isFetching}
        >
          <RefreshCw />
          Refresh
        </Button>
      </PageHeading>
      {clients.error && <ErrorNotice error={clients.error} />}
      {!clients.error && clients.isPending && <Loading />}
      {!clients.error && !clients.isPending && !clientId && (
        <Card>
          <Empty title="Create a client first">
            Runtime operations use the current providers and clients.
          </Empty>
        </Card>
      )}
      {!clients.error && !clients.isPending && !!clientId && (
        <>
          <div className="flex gap-3">
            <Choice
              label="Client identity"
              value={clientId}
              onChange={(value) => {
                setSelected(value);
                sessions.first();
              }}
              options={clients.data.items.map((client) => ({
                value: client.id,
                label: names[client.id] ?? client.id,
              }))}
            />
            <Choice
              label="Health scope"
              value={scope}
              onChange={(value) =>
                setScope(
                  value === HealthScope.Catalog
                    ? HealthScope.Catalog
                    : HealthScope.Inference,
                )
              }
              options={[
                { value: HealthScope.Inference, label: "Inference health" },
                { value: HealthScope.Catalog, label: "Model catalog health" },
              ]}
            />
          </div>
          <Tabs value={tab} onValueChange={setTab}>
            <TabsList>
              <TabsTrigger value="health">
                <ShieldCheck />
                Cooldowns
              </TabsTrigger>
              <TabsTrigger value="sessions">
                <Unplug />
                Session bindings
              </TabsTrigger>
            </TabsList>
            <TabsContent value="health" className="mt-4">
              <Card className="overflow-hidden py-0 shadow-none">
                {health.error && (
                  <div className="p-4">
                    <ErrorNotice error={health.error} />
                  </div>
                )}
                {!health.error && health.isPending && <Loading />}
                {!health.error &&
                  !health.isPending &&
                  health.data.data.length > 0 && (
                    <DataTable
                      data={health.data.data}
                      columns={[
                        {
                          id: "provider",
                          header: "Provider",
                          cell: ({ row }) =>
                            names[row.original.provider_id] ??
                            row.original.provider_id,
                        },
                        {
                          id: "credential",
                          header: "Credential",
                          cell: ({ row }) =>
                            names[row.original.credential_id ?? ""] ??
                            row.original.credential_id ??
                            "Provider-wide",
                        },
                        {
                          id: "failures",
                          header: "Failure streak",
                          cell: ({ row }) => row.original.failures,
                        },
                        {
                          id: "until",
                          header: "Cooling until",
                          cell: ({ row }) =>
                            date(row.original.cooling_until, timeZone),
                        },
                        {
                          id: "clear",
                          header: "Actions",
                          meta: { variant: "actions" },
                          cell: ({ row }) => (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() =>
                                setConfirmation({
                                  action: {
                                    kind: "health",
                                    providerId: row.original.provider_id,
                                    credentialId: row.original.credential_id,
                                  },
                                  title: "Clear this cooldown?",
                                  description:
                                    "The selected provider or credential becomes eligible for traffic again. Its next requests will determine its health.",
                                })
                              }
                            >
                              Clear cooldown
                            </Button>
                          ),
                        },
                      ]}
                    />
                  )}
                {!health.error &&
                  !health.isPending &&
                  health.data.data.length === 0 && (
                    <Empty title="No active cooldowns">
                      No {scope} cooldowns are visible to this client.
                    </Empty>
                  )}
              </Card>
            </TabsContent>
            <TabsContent value="sessions" className="mt-4 space-y-3">
              <Input
                type="search"
                className="max-w-sm"
                aria-label="Search by session ID"
                placeholder="Search by session ID"
                value={sessions.search}
                onChange={(event) => sessions.filter(event.target.value)}
              />
              <Card className="overflow-hidden py-0 shadow-none">
                {sessions.error && (
                  <div className="p-4">
                    <ErrorNotice error={sessions.error} />
                  </div>
                )}
                {!sessions.error && (
                  <DataTable
                    loading={sessions.loading}
                    data={sessions.rows}
                    columns={[
                      {
                        id: "session",
                        header: "Session",
                        cell: ({ row }) => (
                          <span
                            className="inline-block max-w-60 truncate font-mono text-xs"
                            title={row.original.session_id}
                          >
                            {row.original.session_id}
                          </span>
                        ),
                      },
                      {
                        id: "model",
                        header: "Model",
                        cell: ({ row }) => row.original.model ?? "—",
                      },
                      {
                        id: "route",
                        header: "Provider / credential",
                        cell: ({ row }) => (
                          <div>
                            {names[row.original.provider_id] ??
                              row.original.provider_id}
                            <p className="text-xs text-muted-foreground">
                              {names[row.original.credential_id] ??
                                row.original.credential_id}
                            </p>
                          </div>
                        ),
                      },
                      {
                        id: "updated",
                        header: "Last updated",
                        meta: { sort: sessions.sortHeader("updated_at") },
                        cell: ({ row }) => (
                          <span className="text-xs">
                            {date(row.original.updated_at, timeZone)}
                          </span>
                        ),
                      },
                      {
                        id: "expires",
                        header: "Expires",
                        meta: { sort: sessions.sortHeader("expires_at") },
                        cell: ({ row }) => (
                          <span className="text-xs">
                            {date(row.original.expires_at, timeZone)}
                          </span>
                        ),
                      },
                      {
                        id: "clear",
                        header: "Actions",
                        meta: { variant: "actions" },
                        cell: ({ row }) => (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              setConfirmation({
                                action: {
                                  kind: "session",
                                  sessionId: row.original.session_id,
                                  model: row.original.model,
                                },
                                title: "Clear this session binding?",
                                description:
                                  "The next ordinary request may select a new route. Native context ownership remains protected.",
                              })
                            }
                          >
                            Clear binding
                          </Button>
                        ),
                      },
                    ]}
                    empty={sessions.empty}
                  />
                )}
              </Card>
              <div className="flex justify-end gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!sessions.hasPrevious}
                  onClick={sessions.first}
                >
                  First page
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!sessions.hasNext}
                  onClick={sessions.next}
                >
                  Next page
                </Button>
              </div>
            </TabsContent>
          </Tabs>
          <Card className="shadow-none">
            <CardHeader>
              <CardTitle>Health scopes are independent</CardTitle>
              <CardDescription>
                Catalog failures do not change inference routing. Requests are
                retried only under a provider’s explicit retry policy.
              </CardDescription>
            </CardHeader>
          </Card>
        </>
      )}
      <AlertDialog
        open={confirmation !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmation(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirmation?.title}</AlertDialogTitle>
            <AlertDialogDescription>
              {confirmation?.description}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={clear.isPending}
              onClick={() => {
                if (confirmation) clear.mutate(confirmation.action);
              }}
            >
              Confirm
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

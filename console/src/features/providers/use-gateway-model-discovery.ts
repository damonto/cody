import { useEffect, useState } from "react";
import type { DiscoveryResult } from "../../../../src/admin/model-discovery-schema";
import { discoverProviderModels, type DiscoveryConnection } from "./api";

type DiscoveryState = {
  connection: DiscoveryConnection;
  models?: DiscoveryResult["models"];
  pending?: AbortController;
  error?: string;
};

// Renaming a credential or editing a lower-priority key leaves the catalog valid.
function sameConnection(a: DiscoveryConnection, b: DiscoveryConnection) {
  return (
    a.version === b.version &&
    a.id === b.id &&
    a.base_url === b.base_url &&
    a.credential?.id === b.credential?.id &&
    a.credential?.auth.api_key === b.credential?.auth.api_key &&
    a.credential?.proxy_group === b.credential?.proxy_group &&
    (a.credential?.proxy_group !== undefined || a.proxy_group === b.proxy_group)
  );
}

// Keep draft credentials out of query keys and the shared mutation cache.
export function useGatewayModelDiscovery(connection: DiscoveryConnection) {
  const [state, setState] = useState<DiscoveryState>();
  if (state && !sameConnection(state.connection, connection))
    setState(undefined);
  const pending = state?.pending;
  useEffect(() => () => pending?.abort(), [pending]);

  const discover = async () => {
    if (pending) return;
    const controller = new AbortController();
    setState({ connection, models: state?.models, pending: controller });
    try {
      const models = await discoverProviderModels(
        connection,
        controller.signal,
      );
      if (!controller.signal.aborted) setState({ connection, models });
    } catch (error) {
      if (!controller.signal.aborted)
        setState({
          connection,
          models: state?.models,
          error:
            error instanceof Error ? error.message : "Model discovery failed.",
        });
    }
  };

  return {
    models: state?.models,
    error: state?.error,
    loading: !!pending,
    discover: () => void discover(),
  };
}

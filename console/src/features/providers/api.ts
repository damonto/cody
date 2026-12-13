import { resourceKeys } from "@/lib/resources";
import type {
  AiGatewayProviderConfig,
  OAuthProviderConfig,
  OAuthCredentialConfig,
} from "../../../../src/config/types";
import { discoveryResultSchema } from "../../../../src/admin/model-discovery-schema";
import type { ProviderFormValues } from "./form-options";
import { rpc, read } from "@/lib/api";
import {
  useConfigurationMutation,
  withoutId,
} from "@/lib/configuration-mutation";

export type DiscoveryConnection = Pick<
  ProviderFormValues,
  "id" | "base_url" | "proxy_group"
> & {
  version: number;
  credential: ProviderFormValues["credentials"][number] | undefined;
};

export async function discoverProviderModels(
  { credential: selected, ...connection }: DiscoveryConnection,
  signal: AbortSignal,
) {
  // Submit only the winning credential. Other unsaved keys stay in the editor.
  if (!selected?.auth.api_key.trim())
    throw new Error(
      "Enter an API key for the highest-priority enabled credential.",
    );
  const { rowId: _rowId, name: _name, ...credential } = selected;
  const json = { ...connection, credentials: [credential] };
  const result = discoveryResultSchema.safeParse(
    await read(
      rpc.providers["discover-models"].$post({ json }, { init: { signal } }),
    ),
  );
  if (!result.success)
    throw new Error("Could not read the model list. Try again.");
  return result.data.models;
}

const providerResources = [
  resourceKeys.providers,
  resourceKeys.prices,
  resourceKeys.clients,
  resourceKeys.routes,
  ["entity-names"],
];

export function useSaveProvider() {
  return useConfigurationMutation<{
    version: number;
    id: string | null;
    provider: AiGatewayProviderConfig;
  }>(providerResources, (input) => {
    const json = {
      version: input.version,
      operation_id: input.operation_id,
      provider: withoutId(input.provider),
    };
    return input.id === null
      ? read(rpc.providers.$post({ json }))
      : read(rpc.providers[":id"].$put({ param: { id: input.id }, json }));
  });
}
export function useDeleteProvider() {
  return useConfigurationMutation<{ version: number; id: string }>(
    providerResources,
    ({ id, version, operation_id }) =>
      read(
        rpc.providers[":id"].$delete({
          param: { id },
          json: { version, operation_id },
        }),
      ),
  );
}

type NativeChange = { version: number } & (
  | { action: "settings"; provider: OAuthProviderConfig }
  | {
      action: "create-credential";
      providerId: string;
      credential: OAuthCredentialConfig;
    }
  | {
      action: "update-credential";
      providerId: string;
      credential: OAuthCredentialConfig;
    }
  | { action: "delete-credential"; providerId: string; credentialId: string }
  | { action: "reorder-credentials"; providerId: string; ids: string[] }
);
export function useNativeProviderMutation(type: OAuthProviderConfig["type"]) {
  return useConfigurationMutation<NativeChange>(
    (input) => [
      resourceKeys.providers,
      [...resourceKeys.native, type],
      ["entity-names"],
      ...(input.action === "settings" ? [resourceKeys.prices] : []),
    ],
    (input) => {
      const operation = {
        version: input.version,
        operation_id: input.operation_id,
      };
      if (input.action === "settings") {
        const {
          id: _id,
          credentials: _credentials,
          ...settings
        } = input.provider;
        return read(
          rpc["native-providers"][":type"].$put({
            param: { type: settings.type },
            json: { ...operation, settings },
          }),
        );
      }
      const provider = rpc.providers[":id"];
      const param = { id: input.providerId };
      if (input.action === "reorder-credentials")
        return read(
          provider.credentials.order.$put({
            param,
            json: { ...operation, ids: input.ids },
          }),
        );
      if (input.action === "delete-credential")
        return read(
          provider.credentials[":credentialId"].$delete({
            param: { ...param, credentialId: input.credentialId },
            json: operation,
          }),
        );
      const json = { ...operation, credential: withoutId(input.credential) };
      return input.action === "create-credential"
        ? read(provider.credentials.$post({ param, json }))
        : read(
            provider.credentials[":credentialId"].$put({
              param: { ...param, credentialId: input.credential.id },
              json,
            }),
          );
    },
  );
}

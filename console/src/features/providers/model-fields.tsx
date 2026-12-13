import { useStore } from "@tanstack/react-form";
import { RefreshCw } from "lucide-react";
import { ErrorNotice } from "@/components/common";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field";
import { TabsContent } from "@/components/ui/tabs";
import { withForm } from "@/lib/form";
import { fieldErrors } from "@/lib/form-errors";
import { selectProviderCredential } from "../../../../src/shared/credential-selection";
import { ModelPicker } from "./model-picker";
import { providerFormOptions } from "./form-options";
import { useGatewayModelDiscovery } from "./use-gateway-model-discovery";

export const ModelFields = withForm({
  ...providerFormOptions,
  props: { version: 0, saved: new Array<string>() },
  render: function ModelFields({ form, version, saved }) {
    const baseUrl = useStore(form.store, (s) => s.values.base_url);
    const proxy = useStore(form.store, (s) => s.values.proxy_group);
    const credential = useStore(form.store, (s) =>
      selectProviderCredential(s.values),
    );
    const { models, discover, error, loading } = useGatewayModelDiscovery({
      id: form.state.values.id,
      version,
      base_url: baseUrl,
      proxy_group: proxy,
      credential,
    });
    return (
      <TabsContent
        value="models"
        forceMount
        className="space-y-4 data-[state=inactive]:hidden"
      >
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant="outline"
            onClick={discover}
            disabled={loading || !baseUrl.trim() || !credential}
          >
            <RefreshCw className={loading ? "animate-spin" : ""} /> Discover
            models
          </Button>
          <p className="min-w-40 flex-1 text-xs text-muted-foreground">
            Uses the highest-priority enabled credential
            {credential?.name && (
              <strong className="wrap-anywhere"> ({credential.name})</strong>
            )}
            . Selections take effect when you save.
          </p>
        </div>
        {error && <ErrorNotice error={error} retry={discover} />}
        {models?.length === 0 && (
          <p role="status">No models returned by the upstream.</p>
        )}
        <form.AppField name="models">
          {(field) => (
            <>
              <ModelPicker
                saved={saved}
                catalog={models}
                value={field.state.value}
                onChange={field.handleChange}
              />
              <FieldError errors={fieldErrors(field)} />
            </>
          )}
        </form.AppField>
      </TabsContent>
    );
  },
});

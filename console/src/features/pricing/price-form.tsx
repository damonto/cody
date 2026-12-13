import { useResourceEditor } from "@/lib/use-resource-editor";
import { ResourceConflict } from "@/components/form/resource-conflict";
import { useState } from "react";
import { useStore } from "@tanstack/react-form";
import { History } from "lucide-react";
import { useAppForm } from "@/lib/form";
import { ApiError } from "@/lib/api";
import { modelPriceSchema } from "../../../../src/billing/schema";
import type { ModelPrice } from "../../../../src/billing/types";
import { ProviderType } from "../../../../src/config/values";
import type { PricingResources } from "@/lib/resources";
import { ErrorNotice } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { priceFormOptions, type PriceEditorValues } from "./form-options";
import { useSaveModelPricing } from "./api";
import { CopyPricingDialog } from "./copy-pricing-dialog";
import { copyPricing, type SourceProvider } from "./pricing-view";
import { PriceFields } from "./price-fields";
import { PriceTrial } from "./price-trial";
import { PriceHistory } from "./price-history";

export function PriceForm({
  version,
  timeZone,
  provider,
  price,
  sources,
  model,
  onConflict,
}: {
  version: number;
  timeZone?: string;
  provider: PricingResources["providers"][number];
  price: ModelPrice | undefined;
  sources: SourceProvider[];
  model: string;
  onConflict: () => Promise<unknown>;
}) {
  const save = useSaveModelPricing(provider.id, model);
  const [trial, setTrial] = useState<ModelPrice | null>(null);
  const [tab, setTab] = useState("rates");
  const providerId = provider.id;
  const allowsFastPricing = provider.type !== ProviderType.Claude;
  const settings = provider.model_settings?.[model];
  const modelId = settings?.id;
  if (!modelId)
    throw new Error("Provider model is missing from the configuration");
  const initial: PriceEditorValues = {
    modelId,
    context_window: settings.context_window,
    pricing: price?.pricing,
  };
  const editor = useResourceEditor({ version, item: initial });
  const form = useAppForm({
    ...priceFormOptions,
    defaultValues: editor.initial,
    onSubmit: async ({ value, formApi }) => {
      const saved = await save
        .mutateAsync({ version: editor.version, item: value })
        .catch(async (error: unknown) => {
          if (error instanceof ApiError && error.status === 409)
            await onConflict();
          return null;
        });
      if (!saved) return;
      editor.accept(saved);
      formApi.reset(saved.item);
    },
  });
  const saving = useStore(form.store, (state) => state.isSubmitting);
  const unchanged = useStore(form.store, (state) => state.isDefaultValue);
  const locked = saving || editor.conflict;
  const canSave = !locked && !unchanged;

  function testPricing() {
    const result = modelPriceSchema.safeParse({
      provider_id: providerId,
      model,
      pricing: form.state.values.pricing,
    });
    if (result.success) setTrial(result.data);
    else void form.validate("submit");
  }

  return (
    <Card className="min-w-0 overflow-visible shadow-none">
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle>{model}</CardTitle>
            <CardDescription className="mt-1.5">
              {provider.name ?? providerId} · Prices per 1 million tokens
            </CardDescription>
          </div>
          <Badge variant="outline">Provider + model</Badge>
        </div>
      </CardHeader>
      <CardContent>
        <Tabs value={tab} onValueChange={setTab}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <TabsList>
              <TabsTrigger value="rates">Rates & context</TabsTrigger>
              <TabsTrigger value="history">
                <History />
                Price history
              </TabsTrigger>
            </TabsList>
            {tab === "rates" && (
              <CopyPricingDialog
                sources={sources}
                providerId={providerId}
                model={model}
                allowsFastPricing={allowsFastPricing}
                disabled={locked}
                onCopy={(source) => {
                  const { contextWindow, pricing } = copyPricing(
                    source,
                    allowsFastPricing,
                  );
                  form.setFieldValue("context_window", contextWindow);
                  form.setFieldValue("pricing", pricing);
                }}
              />
            )}
          </div>
          <TabsContent
            value="rates"
            forceMount
            className="data-[state=inactive]:hidden"
          >
            <form
              className="pt-4"
              onSubmit={(event) => {
                event.preventDefault();
                if (canSave) void form.handleSubmit();
              }}
            >
              <fieldset disabled={locked} className="min-w-0 space-y-6">
                <PriceFields
                  form={form}
                  providerType={provider.type}
                  allowsFastPricing={allowsFastPricing}
                  testPricing={testPricing}
                />
              </fieldset>
              <div className="sticky bottom-0 z-10 -mx-4 -mb-4 mt-6 flex flex-col gap-3 rounded-b-xl border-t bg-card p-4">
                <ResourceConflict
                  conflict={editor.conflict}
                  reload={() => {
                    editor.accept({ version, item: initial });
                    form.reset(initial);
                    save.reset();
                  }}
                />
                {save.error && !editor.conflict && (
                  <ErrorNotice error={save.error} />
                )}
                <Button className="self-end" type="submit" disabled={!canSave}>
                  Save changes
                </Button>
              </div>
            </form>
          </TabsContent>
          <TabsContent value="history">
            <PriceHistory
              providerId={providerId}
              model={model}
              enabled={tab === "history"}
              timeZone={timeZone}
            />
          </TabsContent>
        </Tabs>
        <Dialog
          open={trial !== null}
          onOpenChange={(open) => {
            if (!open) setTrial(null);
          }}
        >
          <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
            <DialogHeader>
              <DialogTitle>Pricing calculator</DialogTitle>
              <DialogDescription>
                Test the rates currently in this editor. Input is the total
                context including cache tokens.
              </DialogDescription>
            </DialogHeader>
            {trial && (
              <PriceTrial
                price={trial}
                providerType={provider.type}
                allowsFastPricing={allowsFastPricing}
              />
            )}
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  );
}

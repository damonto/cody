import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { Choice } from "@/components/common";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { number } from "@/lib/format";
import type { PricingSource, SourceProvider } from "./pricing-view";

interface CopyPricingProps {
  sources: SourceProvider[];
  providerId: string;
  model: string;
  allowsFastPricing: boolean;
  disabled: boolean;
  onCopy: (source: PricingSource) => void;
}

export function CopyPricingDialog(props: CopyPricingProps) {
  const empty = !props.sources.some(({ models }) => models.size > 0);
  return (
    <Dialog>
      <div className="flex flex-wrap items-center gap-2">
        {empty && (
          <span className="text-xs text-muted-foreground">
            No other models have prices yet.
          </span>
        )}
        <DialogTrigger asChild>
          <Button
            type="button"
            variant="outline"
            disabled={empty || props.disabled}
          >
            <Copy />
            Copy From
          </Button>
        </DialogTrigger>
      </div>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Copy rates and context</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            Copying replaces unsaved edits for {props.model}. Review the changes
            before saving.
          </DialogDescription>
        </DialogHeader>
        <SourcePicker {...props} />
      </DialogContent>
    </Dialog>
  );
}

function SourcePicker({
  sources,
  providerId,
  model,
  allowsFastPricing,
  disabled,
  onCopy,
}: CopyPricingProps) {
  const [selection, setSelection] = useState({ providerId, model: "" });
  const [query, setQuery] = useState("");
  const provider = sources.find(({ value }) => value === selection.providerId);
  const selected = provider?.models.get(selection.model);
  const matches = sources.filter(({ models }) => models.has(model));
  const search = query.trim().toLowerCase();
  const models = Array.from(provider?.models.keys() ?? []).filter((name) =>
    name.toLowerCase().includes(search),
  );

  function selectProvider(providerId: string, model = "") {
    setSelection({ providerId, model });
    setQuery("");
  }

  return (
    <>
      {matches.length > 0 && (
        <div className="space-y-2">
          <p className="font-medium">Same model on other providers</p>
          <div className="flex flex-wrap gap-2">
            {matches.map(({ value, label }) => (
              <Button
                key={value}
                type="button"
                size="sm"
                variant="outline"
                className="max-w-full"
                onClick={() => selectProvider(value, model)}
              >
                <span className="truncate">{label}</span>
              </Button>
            ))}
          </div>
        </div>
      )}
      <div className="space-y-2">
        <p className="font-medium">Source provider</p>
        <Choice
          label="Source provider"
          className="w-full"
          value={selection.providerId}
          onChange={selectProvider}
          options={sources}
        />
      </div>
      <div className="space-y-2">
        <label className="grid gap-2 font-medium">
          Source model
          <Input
            type="search"
            placeholder="Search models"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelection({ ...selection, model: "" });
            }}
          />
        </label>
        <div className="max-h-40 overflow-y-auto rounded-lg border p-1">
          {models.map((name) => (
            <Button
              key={name}
              type="button"
              variant={name === selection.model ? "secondary" : "ghost"}
              aria-pressed={name === selection.model}
              className="w-full justify-between"
              onClick={() => setSelection({ ...selection, model: name })}
            >
              <span className="truncate">{name}</span>
              {name === selection.model && <Check />}
            </Button>
          ))}
          {!models.length && (
            <p className="p-2 text-muted-foreground">
              {provider?.models.size
                ? "No matching models."
                : "No other priced models here. Choose another provider."}
            </p>
          )}
        </div>
      </div>
      {selected && (
        <SourcePreview
          model={selection.model}
          source={selected}
          allowsFastPricing={allowsFastPricing}
        />
      )}
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline">
            Cancel
          </Button>
        </DialogClose>
        <DialogClose asChild>
          <Button
            type="button"
            disabled={disabled || !selected}
            onClick={() => {
              if (selected) onCopy(selected);
            }}
          >
            Copy
          </Button>
        </DialogClose>
      </DialogFooter>
    </>
  );
}

function SourcePreview({
  model,
  source: { contextWindow, pricing },
  allowsFastPricing,
}: {
  model: string;
  source: PricingSource;
  allowsFastPricing: boolean;
}) {
  return (
    <div className="space-y-2 rounded-lg bg-muted/50 p-3" aria-live="polite">
      <p className="font-medium wrap-anywhere">{model}</p>
      <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-sm">
        <dt>Context window</dt>
        <dd>{contextWindow ? `${number(contextWindow)} tokens` : "Unset"}</dd>
        <dt>Currency</dt>
        <dd>{pricing.currency}</dd>
        <dt>Fast multiplier</dt>
        <dd>{pricing.fast_multiplier ?? "Unset"}</dd>
        <dt>Price tiers</dt>
        <dd>{pricing.tiers.length}</dd>
      </dl>
      {!allowsFastPricing && pricing.fast_multiplier && (
        <p className="text-xs text-muted-foreground">
          The Fast multiplier won’t be copied to Claude.
        </p>
      )}
    </div>
  );
}

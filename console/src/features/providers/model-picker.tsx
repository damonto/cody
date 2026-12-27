import { useId, useMemo, useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import type { ProviderConfig } from "../../../../src/config/types";
import type { DiscoveryResult } from "../../../../src/admin/model-discovery-schema";

const PAGE_SIZE = 100;

export type ModelPickerOptions = {
  saved: readonly string[];
  catalog?: DiscoveryResult["models"];
  allowManual?: boolean;
};

export function ModelPicker({
  saved,
  catalog,
  value,
  onChange,
  settings,
  onEnabledChange,
  allowManual = false,
}: ModelPickerOptions & {
  value: string[];
  onChange: (update: (ids: string[]) => string[]) => void;
  settings: ProviderConfig["model_settings"];
  onEnabledChange: (id: string, enabled: boolean) => void;
}) {
  const [draftOptions, setDraftOptions] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const selected = new Set(value);
  const enabled = value.filter((id) => !settings?.[id]?.disabled).length;
  const options = useMemo(() => {
    const discovered = new Map(
      catalog?.map(({ id, display_name }) => [id, display_name]),
    );
    const byId = new Map(saved.map((id) => [id, id]));
    for (const id of draftOptions) if (!discovered.has(id)) byId.set(id, id);
    for (const [id, label] of discovered) byId.set(id, label);
    return byId;
  }, [saved, draftOptions, catalog]);

  const query = search.trim().toLowerCase();
  const matches: [string, string][] = [];
  for (const [id, label] of options) {
    if (
      query &&
      !id.toLowerCase().includes(query) &&
      !label.toLowerCase().includes(query)
    )
      continue;
    matches.push([id, label]);
    if (matches.length > limit) break;
  }
  const filter = (text: string) => {
    setSearch(text);
    setLimit(PAGE_SIZE);
  };
  const remember = (ids: string[]) => {
    setDraftOptions((current) => [...new Set([...current, ...ids])]);
  };
  const setConfigured = (id: string, checked: boolean) => {
    // A selection stays available for undo even if a later catalog omits it.
    if (checked) remember([id]);
    onChange((current) =>
      checked
        ? [...new Set([...current, id])]
        : current.filter((model) => model !== id),
    );
  };
  const add = (ids: string[]) => {
    remember(ids);
    onChange((current) => [...new Set([...current, ...ids])]);
    filter("");
  };

  return (
    <>
      {options.size > 0 && (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <Input
              type="search"
              className="min-w-36 flex-1"
              aria-label="Search models"
              placeholder="Search by name or ID"
              value={search}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.preventDefault();
              }}
              onChange={(event) => filter(event.target.value)}
            />
            <span className="shrink-0 text-xs text-muted-foreground">
              {enabled} enabled / {selected.size} configured
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            Turn off the switch to pause new requests and keep prices and
            routes. Uncheck the model to remove it.
          </p>
          <div className="relative grid max-h-72 gap-3 overflow-auto rounded-md border p-3">
            {!matches.length && (
              <p className="text-muted-foreground">No matching models.</p>
            )}
            {matches.slice(0, limit).map(([id, label]) => {
              const configured = selected.has(id);
              const disabled = configured && settings?.[id]?.disabled;
              return (
                <div
                  key={id}
                  className="flex items-center justify-between gap-3"
                >
                  <Label className="min-w-0 cursor-pointer gap-3">
                    <Checkbox
                      checked={configured}
                      onCheckedChange={(checked) =>
                        setConfigured(id, checked === true)
                      }
                    />
                    <span
                      className={
                        disabled
                          ? "text-muted-foreground wrap-anywhere"
                          : "wrap-anywhere"
                      }
                    >
                      {label}
                      {label !== id && (
                        <span className="ml-2 font-mono text-xs text-muted-foreground">
                          {id}
                        </span>
                      )}
                    </span>
                  </Label>
                  {configured && (
                    <Switch
                      aria-label={`Enabled for ${id}`}
                      checked={!disabled}
                      onCheckedChange={(checked) =>
                        onEnabledChange(id, checked)
                      }
                    />
                  )}
                </div>
              );
            })}
            {matches.length > limit && (
              <Button
                type="button"
                variant="ghost"
                onClick={() => setLimit(limit + PAGE_SIZE)}
              >
                Show more models
              </Button>
            )}
          </div>
        </>
      )}
      {saved.some((id) => !selected.has(id)) && (
        <p role="alert" className="text-sm text-destructive">
          Saving may remove prices and routes for unchecked models.
        </p>
      )}
      {allowManual && !selected.size && (
        <p className="text-sm text-muted-foreground">
          Select at least one model or add a model ID manually.
        </p>
      )}
      {allowManual && <ManualModels onAdd={add} />}
      {!allowManual && !options.size && (
        <p className="text-sm text-muted-foreground">
          Authorize an account to discover models.
        </p>
      )}
    </>
  );
}

function ManualModels({ onAdd }: { onAdd: (ids: string[]) => void }) {
  const id = useId();
  const [text, setText] = useState("");
  const additions = text
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>Add models manually</Label>
      <div className="flex items-end gap-2">
        <Textarea
          id={id}
          placeholder="One model ID per line"
          rows={2}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        <Button
          type="button"
          variant="outline"
          disabled={!additions.length}
          onClick={() => {
            onAdd(additions);
            setText("");
          }}
        >
          <Plus /> Add models
        </Button>
      </div>
    </div>
  );
}

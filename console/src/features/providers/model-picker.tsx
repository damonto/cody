import { useId, useMemo, useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { DiscoveryResult } from "../../../../src/admin/model-discovery-schema";

const PAGE_SIZE = 100;

export function ModelPicker({
  saved,
  catalog,
  value,
  onChange,
}: {
  saved: string[];
  catalog?: DiscoveryResult["models"];
  value: string[];
  onChange: (ids: string[]) => void;
}) {
  const [manual, setManual] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const selected = new Set(value);
  const options = useMemo(() => {
    const byId = new Map([...saved, ...manual].map((id) => [id, id]));
    for (const { id, display_name } of catalog ?? [])
      byId.set(id, display_name);
    // A refresh can omit models the user already checked.
    for (const id of value) if (!byId.has(id)) byId.set(id, id);
    return byId;
  }, [saved, manual, catalog, value]);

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
  const add = (ids: string[]) => {
    setManual([...new Set([...manual, ...ids])]);
    onChange([...new Set([...value, ...ids])]);
    filter("");
  };

  return (
    <>
      {options.size > 0 && (
        <>
          <div className="flex items-center gap-3">
            <Input
              type="search"
              aria-label="Search models"
              placeholder="Search by name or ID"
              value={search}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.preventDefault();
              }}
              onChange={(event) => filter(event.target.value)}
            />
            <span className="shrink-0 text-xs text-muted-foreground">
              {selected.size} enabled
            </span>
          </div>
          <div className="relative grid max-h-72 gap-3 overflow-auto rounded-md border p-3">
            {!matches.length && (
              <p className="text-muted-foreground">No matching models.</p>
            )}
            {matches.slice(0, limit).map(([id, label]) => (
              <Label
                key={id}
                className="flex cursor-pointer items-center gap-3"
              >
                <Checkbox
                  checked={selected.has(id)}
                  onCheckedChange={(checked) =>
                    onChange(
                      checked
                        ? [...value, id]
                        : value.filter((model) => model !== id),
                    )
                  }
                />
                <span className="min-w-0 wrap-anywhere">
                  {label}
                  {label !== id && (
                    <span className="ml-2 font-mono text-xs text-muted-foreground">
                      {id}
                    </span>
                  )}
                </span>
              </Label>
            ))}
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
          Saving may remove prices and routes for disabled models.
        </p>
      )}
      {!selected.size && (
        <p className="text-sm text-muted-foreground">
          Enable at least one model or add a model ID manually.
        </p>
      )}
      <ManualModels onAdd={add} />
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

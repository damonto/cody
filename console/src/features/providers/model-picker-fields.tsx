import { FieldError } from "@/components/ui/field";
import { withFieldGroup } from "@/lib/form";
import { fieldErrors } from "@/lib/form-errors";
import type { ProviderConfig } from "../../../../src/config/types";
import { ModelPicker, type ModelPickerOptions } from "./model-picker";

const defaultValues: Pick<ProviderConfig, "models" | "model_settings"> = {
  models: [],
  model_settings: undefined,
};
const props: ModelPickerOptions = { saved: [] };

export const ModelPickerFields = withFieldGroup({
  defaultValues,
  props,
  render: function ModelPickerFields({ group, ...options }) {
    return (
      <group.AppField name="model_settings">
        {(settings) => (
          <group.AppField name="models">
            {(models) => (
              <>
                <ModelPicker
                  {...options}
                  value={models.state.value}
                  onChange={models.handleChange}
                  settings={settings.state.value}
                  onEnabledChange={(id, enabled) =>
                    settings.handleChange((current) => ({
                      ...current,
                      [id]: { ...current?.[id], disabled: !enabled },
                    }))
                  }
                />
                <FieldError errors={fieldErrors(models)} />
              </>
            )}
          </group.AppField>
        )}
      </group.AppField>
    );
  },
});

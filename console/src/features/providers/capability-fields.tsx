import { withForm } from "@/lib/form";
import { providerFormOptions } from "./form-options";
import { TabsContent } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field";
import { fieldErrors } from "@/lib/form-errors";

export const CapabilityFields = withForm({
  ...providerFormOptions,

  render: function CapabilityFields({ form }) {
    return (
      <TabsContent
        value="routing"
        forceMount
        className="space-y-6 data-[state=inactive]:hidden"
      >
        <form.AppField name="supports_websocket">
          {(field) => (
            <field.ToggleField
              label="Responses WebSocket"
              hint="This upstream supports the Responses WebSocket protocol."
            />
          )}
        </form.AppField>
        <form.AppField name="supports_background_responses">
          {(field) => (
            <field.ToggleField
              label="Background Responses"
              hint="Allow background creation, retrieval, and cancellation on this upstream."
            />
          )}
        </form.AppField>
        <form.AppField name="supports_web_search">
          {(field) => (
            <field.ToggleField
              label="Native web search"
              hint="Allow this AI Gateway provider to handle alpha/search requests; configured search settings still apply."
            />
          )}
        </form.AppField>
        <form.AppField name="anthropic_1m_context">
          {(field) => (
            <field.ToggleField
              label="Default to 1M context"
              hint="Add the context-1m-2025-08-07 beta header to Anthropic-dialect requests."
            />
          )}
        </form.AppField>
        <form.AppField name="emulate_claude_code">
          {(field) => (
            <field.ToggleField
              label="Emulate Claude Code requests"
              hint="For upstreams that only serve Claude Code traffic: Anthropic messages requests that do not look like Claude Code (permission classifiers, connection tests, other clients) gain its prompt prefix, a device and session id, and its core tools."
            />
          )}
        </form.AppField>
        <form.AppField name="retry">
          {(field) => (
            <div className="space-y-4 border-t pt-5">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium">Retry policy</span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    field.handleChange(
                      field.state.value
                        ? undefined
                        : { status_codes: [503], delays_ms: [1000] },
                    )
                  }
                >
                  {field.state.value ? "Disable retries" : "Enable retries"}
                </Button>
              </div>
              {field.state.value && (
                <>
                  <form.AppField name="retry.status_codes">
                    {(codes) => (
                      <codes.NumberListField
                        label="Retry HTTP status codes"
                        hint="400–599, separated by commas."
                      />
                    )}
                  </form.AppField>
                  <form.AppField name="retry.error_codes">
                    {(codes) => (
                      <codes.StringListField
                        label="Retry error codes"
                        hint="Optional, e.g. rate_limit_exceeded. Match JSON or early SSE errors, including HTTP 200, before output starts. Separate with commas or newlines."
                      />
                    )}
                  </form.AppField>
                  <form.AppField name="retry.delays_ms">
                    {(delays) => (
                      <delays.NumberListField
                        label="Retry delays (milliseconds)"
                        hint="One delay per retry, at most 10 retries. No provider or key switching."
                      />
                    )}
                  </form.AppField>
                  <FieldError errors={fieldErrors(field)} />
                </>
              )}
            </div>
          )}
        </form.AppField>
      </TabsContent>
    );
  },
});

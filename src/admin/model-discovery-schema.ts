import { z } from "zod";

export const discoveryResultSchema = z.strictObject({
  models: z.array(
    z.strictObject({
      id: z.string().min(1).max(256),
      display_name: z.string().min(1),
    }),
  ),
});

export type DiscoveryResult = z.output<typeof discoveryResultSchema>;

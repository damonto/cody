import { loadAndParseConfig } from "@cloudflare/config";
import { fileURLToPath } from "node:url";

export const cf = fileURLToPath(
  new URL("bin/cf", import.meta.resolve("cf/package.json")),
);
export const defaultConfig = fileURLToPath(
  new URL("../cloudflare.config.ts", import.meta.url),
);

export async function projectDatabase(configPath = defaultConfig, mode) {
  const { config } = await loadAndParseConfig(configPath, {
    mode,
    isPreview: false,
  });
  const binding = config.worker?.env?.CODY_DB;
  if (binding?.type !== "d1" || !binding.id) {
    throw new Error(
      "The selected Cloudflare configuration must bind CODY_DB to a D1 database ID.",
    );
  }
  return binding.id;
}

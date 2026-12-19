import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
  types: { generate: false },
  dev: {
    ip: "127.0.0.1",
    port: 8787,
  },
  assetsDirectory: "./console/dist",
});

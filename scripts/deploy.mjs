import { spawnSync } from "node:child_process";
import { join, dirname, basename, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { cf, defaultConfig, projectDatabase } from "./cf-project.mjs";
import { parseArgs, parseEnv } from "node:util";

function runCf(args, cwd) {
  const result = spawnSync(process.execPath, [cf, ...args], {
    cwd,
    stdio: ["ignore", "inherit", "inherit"],
    // Run this publish pipeline non-interactively so migrations cannot be skipped.
    env: { ...process.env, CI: "true" },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

try {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      "dry-run": { type: "boolean", default: false },
      "secrets-file": { type: "string" },
      mode: { type: "string" },
      env: { type: "string", short: "e" },
      config: { type: "string", short: "c" },
      "env-file": { type: "string", multiple: true },
    },
  });
  const config = resolve(values.config ?? defaultConfig);
  if (basename(config) !== "cloudflare.config.ts")
    throw new Error(
      "--config must select a cloudflare.config.ts project file.",
    );
  const cwd = dirname(config);
  const overrides = {};
  for (const file of values["env-file"] ?? [])
    Object.assign(overrides, parseEnv(readFileSync(file, "utf8")));
  for (const [key, value] of Object.entries(overrides))
    process.env[key] ??= value;
  if (values.mode && values.env && values.mode !== values.env)
    throw new Error("Conflicting --mode and --env values");
  const mode = values.mode ?? values.env;
  const target = mode ? ["--mode", mode] : [];
  if (values["dry-run"]) {
    runCf(["build", ...target], cwd);
  } else {
    const database = await projectDatabase(config, mode);
    runCf(
      [
        "d1",
        "migrations",
        "apply",
        database,
        "--dir",
        join(dirname(defaultConfig), "migrations/d1"),
        ...target,
      ],
      cwd,
    );
    const secrets = values["secrets-file"]
      ? ["--secrets-file", resolve(values["secrets-file"])]
      : [];
    runCf(["deploy", ...target, ...secrets], cwd);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

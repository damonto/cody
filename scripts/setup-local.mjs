import { randomBytes } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { cf, projectDatabase } from "./cf-project.mjs";
import { parseEnv } from "node:util";
import { z } from "zod";

const localDataSchema = z.tuple([
  z.object({
    success: z.literal(true),
    results: z.object({
      columns: z.tuple([z.literal("has_encrypted_data")]),
      rows: z.tuple([z.tuple([z.union([z.literal(0), z.literal(1)])])]),
    }),
  }),
]);
const localDataQuery = `SELECT (
  EXISTS (SELECT 1 FROM oauth_accounts)
  OR EXISTS (SELECT 1 FROM secret_versions)
  OR EXISTS (SELECT 1 FROM config_snapshots)
) AS has_encrypted_data`;

async function readSettings() {
  try {
    return await readFile(".dev.vars", "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return "";
  }
}

function runCf(args, capture = false) {
  const result = spawnSync(process.execPath, [cf, ...args], {
    encoding: "utf8",
    stdio: capture
      ? ["ignore", "pipe", "pipe"]
      : ["ignore", "inherit", "inherit"],
    env: { ...process.env, CI: "true" },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (capture && result.stderr) process.stderr.write(result.stderr);
    process.exit(result.status ?? 1);
  }
  return result.stdout;
}

const local = ["--local", "--persist-to", ".wrangler/state"];

function hasEncryptedData(database) {
  const output = runCf(
    [
      "d1",
      "raw",
      database,
      ...local,
      "--batch",
      JSON.stringify([{ sql: localDataQuery }]),
    ],
    true,
  );
  try {
    const [result] = localDataSchema.parse(JSON.parse(output));
    return result.results.rows[0][0] === 1;
  } catch {
    throw new Error(
      "Could not check local encrypted data; no key was generated.",
    );
  }
}

try {
  const existing = await readSettings();
  const settings = parseEnv(existing);
  if (settings.CONFIG_ENCRYPTION_KEY !== undefined) {
    let valid = false;
    try {
      valid = atob(settings.CONFIG_ENCRYPTION_KEY).length === 32;
    } catch {
      /* Invalid base64 is reported without exposing the value. */
    }
    if (!valid)
      throw new Error(
        "CONFIG_ENCRYPTION_KEY in .dev.vars must be a base64-encoded 32-byte key. Restore the original key if local data already exists.",
      );
  }

  const database = await projectDatabase();
  runCf([
    "d1",
    "migrations",
    "apply",
    database,
    "--dir",
    "migrations/d1",
    ...local,
  ]);

  const additions = [];
  if (settings.CONFIG_ENCRYPTION_KEY === undefined) {
    // A replacement key cannot decrypt existing secret versions or OAuth tokens.
    if (hasEncryptedData(database))
      throw new Error(
        "Local configuration or OAuth data already exists, but CONFIG_ENCRYPTION_KEY is missing from .dev.vars. Restore the original key; no replacement was generated.",
      );
    additions.push(
      `CONFIG_ENCRYPTION_KEY=${randomBytes(32).toString("base64")}`,
    );
  }
  if (settings.ADMIN_LOCAL_DEV === undefined)
    additions.push("ADMIN_LOCAL_DEV=true");
  if (additions.length) {
    if ((await readSettings()) !== existing)
      throw new Error(".dev.vars changed during setup; run the command again.");
    await appendFile(
      ".dev.vars",
      `${existing.endsWith("\n") || !existing ? "" : "\n"}${additions.join("\n")}\n`,
      { mode: 0o600 },
    );
  }
  console.log("Local settings and D1 migrations are ready.");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

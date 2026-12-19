import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { projectDatabase } from "../scripts/cf-project.mjs";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const execute = promisify(execFile);
const script = new URL("../scripts/deploy.mjs", import.meta.url);
const migrationsDir = fileURLToPath(
  new URL("../migrations/d1", import.meta.url),
);
const migration = [
  "d1",
  "migrations",
  "apply",
  await projectDatabase(),
  "--dir",
  migrationsDir,
];
const stagingId = "00000000-0000-4000-8000-000000000002";
const target = ["--mode", "staging"];

for (const { name, args, statuses, expected, code = 0, errorPattern } of [
  {
    name: "deployment applies migrations before publishing",
    args: [],
    statuses: [0, 0],
    expected: [migration, ["deploy"]],
  },
  {
    name: "migration failure prevents deployment and preserves the failure code",
    args: [],
    statuses: [7],
    expected: [migration],
    code: 7,
  },
  {
    name: "deployment failures propagate after a successful migration",
    args: [],
    statuses: [0, 8],
    expected: [migration, ["deploy"]],
    code: 8,
  },
  {
    name: "an interrupted migration cannot proceed to deployment",
    args: [],
    statuses: [null],
    expected: [migration],
    code: 1,
  },
  {
    name: "dry runs never apply remote migrations",
    args: ["--dry-run"],
    statuses: [0],
    expected: [["build"]],
  },
  {
    name: "migration and deployment use the same environment and config",
    args: ["-e", "staging", "-c", "config folder/cloudflare.config.ts"],
    statuses: [0, 0],
    expected: [
      [
        "d1",
        "migrations",
        "apply",
        stagingId,
        "--dir",
        migrationsDir,
        ...target,
      ],
      ["deploy", ...target],
    ],
  },
  {
    name: "env files are forwarded without shell interpolation",
    args: [
      "--env-file",
      "env files/base.env",
      "--env-file",
      "env files/staging.env",
    ],
    statuses: [0, 0],
    expected: [migration, ["deploy"]],
  },
  {
    name: "invalid release flags fail before any remote command",
    args: ["--dryrun"],
    statuses: [],
    expected: [],
    code: 1,
    errorPattern: /Unknown option '--dryrun'/,
  },
]) {
  test(name, async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "cody-deploy-"));
    t.after(() => rm(cwd, { force: true, recursive: true }));
    if (args.includes("-c")) {
      await mkdir(join(cwd, "config folder"));
      await writeFile(
        join(cwd, "config folder/cloudflare.config.ts"),
        `export default ({ mode }) => ({ worker: { name: "fixture", compatibilityDate: "2026-08-04", env: { CODY_DB: { type: "d1", id: mode === "staging" ? "${stagingId}" : undefined } } } });`,
      );
    }
    if (args.includes("--env-file")) {
      await mkdir(join(cwd, "env files"));
      await writeFile(join(cwd, "env files/base.env"), "DEPLOY_FIXTURE=base");
      await writeFile(
        join(cwd, "env files/staging.env"),
        "DEPLOY_FIXTURE=staging",
      );
    }
    const harness = `
      import assert from "node:assert/strict";
      import childProcess from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      const statuses = ${JSON.stringify(statuses)};
      childProcess.spawnSync = (command, args, options) => {
        assert.equal(command, process.execPath);
        assert.ok(args[0].endsWith("/cf/bin/cf"));
        if (${args.includes("--env-file")}) assert.equal(options.env.DEPLOY_FIXTURE, "staging");
        if (${args.includes("-c")}) assert.equal(options.cwd, ${JSON.stringify(join(cwd, "config folder"))});
        assert.equal(options.env.CI, "true");
        assert.notEqual(options.shell, true);
        console.log("RELEASE_CALL " + JSON.stringify(args.slice(1)));
        return { status: statuses.shift() };
      };
      syncBuiltinESMExports();
      process.argv = [process.execPath, ${JSON.stringify(fileURLToPath(script))},
        ...${JSON.stringify(args)}];
      await import(${JSON.stringify(script.href)});
    `;
    let result;
    try {
      result = {
        ...(await execute(
          process.execPath,
          ["--input-type=module", "--eval", harness],
          { cwd },
        )),
        code: 0,
      };
    } catch (error) {
      result = error;
    }
    assert.equal(result.code, code, result.stderr);
    if (errorPattern) assert.match(result.stderr, errorPattern);
    const calls = result.stdout
      .split("\n")
      .filter((line) => line.startsWith("RELEASE_CALL "))
      .map((line) => JSON.parse(line.slice("RELEASE_CALL ".length)));
    assert.deepEqual(calls, expected);
  });
}

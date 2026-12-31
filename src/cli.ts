#!/usr/bin/env node
import fs from "node:fs";
import { Command, CommanderError, Option } from "commander";
import { loadConfig } from "./core/config.js";
import { type CheckName, exitCode, VerdictError } from "./core/finding.js";
import { runChecks } from "./engine.js";
import { type DiffMode, GitRepo } from "./git/repo.js";
import { CachedRegistry, defaultCacheDir } from "./packages/cache.js";
import { HttpRegistryClient } from "./packages/registry.js";
import { formatPretty } from "./report/pretty.js";

interface CheckOptions {
  packages?: true;
  static?: true;
  spec?: string;
  specFile?: string;
  staged?: true;
  unstaged?: true;
  base?: string;
  format: "pretty" | "json";
  output?: string;
  cache: boolean;
}

function readSpec(options: CheckOptions): string | undefined {
  let spec = options.spec;
  if (options.specFile !== undefined) {
    try {
      spec = fs.readFileSync(options.specFile, "utf8");
    } catch (error) {
      throw new VerdictError(`Could not read the spec file: ${(error as Error).message}`);
    }
  }
  if (spec !== undefined && spec.trim() === "") throw new VerdictError("The spec is empty.");
  return spec;
}

async function check(options: CheckOptions): Promise<void> {
  const spec = readSpec(options);
  const repo = await GitRepo.open(process.cwd());
  const config = loadConfig(repo.root);
  const mode: DiffMode = options.base !== undefined ? { kind: "base", ref: options.base } : options.staged ? { kind: "staged" } : options.unstaged ? { kind: "unstaged" } : { kind: "all" };
  const picked: CheckName[] = [...(options.packages ? (["packages"] as const) : []), ...(options.static ? (["static"] as const) : [])];
  const http = new HttpRegistryClient();
  const report = await runChecks({
    change: await repo.change(mode),
    config,
    checks: picked.length > 0 ? picked : ["packages", "static"],
    registry: options.cache ? new CachedRegistry(http, defaultCacheDir()) : http,
    ...(spec === undefined ? {} : { spec }),
  });
  const text = options.format === "json" ? `${JSON.stringify(report, null, 2)}\n` : formatPretty(report);
  if (options.output === undefined) process.stdout.write(text);
  else {
    try {
      fs.writeFileSync(options.output, text);
    } catch (error) {
      throw new VerdictError(`Could not write the report: ${(error as Error).message}`);
    }
  }
  process.exitCode = exitCode(report);
}

const program = new Command("verdict")
  .description("Verify AI-generated code before it is committed")
  .version("0.1.0")
  .exitOverride();

program
  .command("check", { isDefault: true })
  .description("check the current change (default command)")
  .option("--packages", "run the package check")
  .option("--static", "run the static check")
  .addOption(new Option("--spec <text>", "what was asked for; flags dependencies it does not mention").conflicts("specFile"))
  .option("--spec-file <path>", "read the spec from a file")
  .addOption(new Option("--staged", "check staged changes only").conflicts(["unstaged", "base"]))
  .addOption(new Option("--unstaged", "check unstaged changes only").conflicts("base"))
  .option("--base <ref>", "check everything since this branch left <ref>")
  .addOption(new Option("--format <format>", "output format").choices(["pretty", "json"]).default("pretty"))
  .option("--output <file>", "write the report to a file")
  .option("--no-cache", "ignore cached registry answers")
  .action(check);

try {
  await program.parseAsync();
} catch (error) {
  if (error instanceof CommanderError) process.exitCode = error.exitCode === 0 ? 0 : 2;
  else {
    process.stderr.write(`verdict: ${error instanceof VerdictError ? error.message : ((error as Error).stack ?? String(error))}\n`);
    process.exitCode = 2;
  }
}

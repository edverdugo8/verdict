#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { Command, CommanderError, Option } from "commander";
import { type Config, loadConfig, PROVIDERS } from "./core/config.js";
import { type CheckName, exitCode, VerdictError } from "./core/finding.js";
import { leftOut, runChecks } from "./engine.js";
import { type DiffMode, GitRepo } from "./git/repo.js";
import { CachedRegistry, defaultCacheDir } from "./packages/cache.js";
import { HttpRegistryClient } from "./packages/registry.js";
import { formatPretty, printable } from "./report/pretty.js";
import { buildPrompt } from "./spec/prompt.js";
import { chooseProvider, createProvider } from "./spec/providers/select.js";
import type { LlmProvider } from "./spec/providers/types.js";

interface CheckOptions {
  packages?: true;
  static?: true;
  spec?: string;
  specFile?: string;
  staged?: true;
  unstaged?: true;
  base?: string;
  provider?: string;
  model?: string;
  dryRun?: true;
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

function write(text: string, output: string | undefined): void {
  if (output === undefined) process.stdout.write(text);
  else {
    try {
      fs.writeFileSync(output, text);
    } catch (error) {
      throw new VerdictError(`Could not write the report: ${(error as Error).message}`);
    }
  }
}

/** The spec file's path inside the repo, for reports. */
function specLabel(root: string, file: string | undefined): string | undefined {
  if (file === undefined || !fs.existsSync(file)) return undefined;
  const relative = path.relative(root, fs.realpathSync(file));
  return relative.startsWith("..") || path.isAbsolute(relative) ? path.basename(file) : relative.split(path.sep).join("/");
}

/** A missing key must not hide what the free checks find, so it surfaces as an unfinished audit. */
async function providerOrFailure(options: CheckOptions, config: Config): Promise<LlmProvider> {
  try {
    return await createProvider(chooseProvider(options, config, process.env), process.env);
  } catch (error) {
    if (!(error instanceof VerdictError)) throw error;
    return { name: "anthropic", model: "", audit: () => Promise.reject(error) };
  }
}

async function check(options: CheckOptions): Promise<void> {
  const spec = readSpec(options);
  if (options.dryRun && spec === undefined) throw new VerdictError("--dry-run shows the spec audit's prompt, so it needs --spec or --spec-file.");
  const repo = await GitRepo.open(process.cwd());
  const config = loadConfig(repo.root);
  const mode: DiffMode = options.base !== undefined ? { kind: "base", ref: options.base } : options.staged ? { kind: "staged" } : options.unstaged ? { kind: "unstaged" } : { kind: "all" };
  const picked: CheckName[] = [...(options.packages ? (["packages"] as const) : []), ...(options.static ? (["static"] as const) : [])];
  const change = await repo.change(mode);

  if (options.dryRun && spec !== undefined) {
    let target = "no provider configured";
    try {
      const { name, model } = chooseProvider(options, config, process.env);
      target = `${name}, ${model}`;
    } catch (error) {
      if (options.provider !== undefined) throw error;
    }
    const prompt = buildPrompt(spec, change.files, leftOut(config));
    process.stderr.write(`Dry run: nothing was sent. Target: ${target}. Size: about ${prompt.estimatedTokens.toLocaleString("en-US")} tokens (limit ${config.spec.maxInputTokens.toLocaleString("en-US")}).\n`);
    write(printable(`${prompt.system}\n\n${prompt.user}\n`), options.output);
    return;
  }

  let audit: Parameters<typeof runChecks>[0]["audit"];
  if (spec !== undefined) {
    const specFile = specLabel(repo.root, options.specFile);
    const provider = await providerOrFailure(options, config);
    audit = { provider, ...(specFile === undefined ? {} : { specFile }) };
    if (process.stderr.isTTY && provider.model !== "" && change.files.length > 0) process.stderr.write(`Comparing the change with the spec using ${provider.model}. This can take a minute or two.\n`);
  }
  const http = new HttpRegistryClient();
  const report = await runChecks({
    change,
    config,
    checks: [...(picked.length > 0 ? picked : (["packages", "static"] as const)), ...(audit ? (["spec"] as const) : [])],
    registry: options.cache ? new CachedRegistry(http, defaultCacheDir()) : http,
    ...(spec === undefined ? {} : { spec }),
    ...(audit ? { audit } : {}),
  });
  write(options.format === "json" ? `${JSON.stringify(report, null, 2)}\n` : formatPretty(report), options.output);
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
  .addOption(new Option("--spec <text>", "compare the change with what was asked for (uses an LLM)").conflicts("specFile"))
  .option("--spec-file <path>", "read the spec from a file")
  .addOption(new Option("--provider <name>", "LLM provider for the spec audit").choices(PROVIDERS))
  .option("--model <id>", "model for the spec audit")
  .option("--dry-run", "print the prompt for the spec audit without sending it")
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

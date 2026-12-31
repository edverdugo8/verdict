#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { Argument, Command, CommanderError, Option } from "commander";
import { type Config, loadConfig, PROVIDERS } from "./core/config.js";
import { type CheckName, exitCode, VerdictError } from "./core/finding.js";
import { leftOut, runChecks } from "./engine.js";
import { type DiffMode, GitRepo } from "./git/repo.js";
import { CachedRegistry, defaultCacheDir } from "./packages/cache.js";
import { HttpRegistryClient } from "./packages/registry.js";
import { onPrompt, onStop, providerFromEnv } from "./hooks/claude.js";
import { type InitOptions, runInit } from "./init/run.js";
import { formatPretty, printable, useColor } from "./report/pretty.js";
import { formatSarif } from "./report/sarif.js";
import { buildPrompt } from "./spec/prompt.js";
import { chooseProvider, createProvider } from "./spec/providers/select.js";
import type { LlmProvider } from "./spec/providers/types.js";
import { VERSION } from "./version.js";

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
  format: "pretty" | "json" | "sarif";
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

/** The spec file's path inside the repo, or undefined when it lies outside. */
function specLabel(root: string, file: string | undefined): string | undefined {
  if (file === undefined || !fs.existsSync(file)) return undefined;
  const relative = path.relative(root, fs.realpathSync(file));
  return relative.startsWith("..") || path.isAbsolute(relative) ? undefined : relative.split(path.sep).join("/");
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
  const pretty = (stream: NodeJS.WriteStream) => formatPretty(report, { color: useColor(stream, process.env), ...(stream.columns ? { width: stream.columns } : {}) });
  if (options.format === "json") write(`${JSON.stringify(report, null, 2)}\n`, options.output);
  else if (options.format === "sarif") write(formatSarif(report, change.files[0]?.path), options.output);
  else write(options.output === undefined ? pretty(process.stdout) : formatPretty(report), options.output);
  // The file is for a machine; whoever reads the log still wants to know what happened.
  if (options.output !== undefined) process.stderr.write(pretty(process.stderr));
  process.exitCode = exitCode(report);
}

/** Hooks answer on stdout. Any problem exits 1: Claude Code would treat 2 as "block". */
async function hook(event: string): Promise<void> {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    const input: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (event === "claude-prompt") await onPrompt(input);
    else {
      const output = await onStop(input, { registry: new CachedRegistry(new HttpRegistryClient(), defaultCacheDir()), provider: providerFromEnv });
      if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
    }
  } catch (error) {
    process.stderr.write(`verdict hook failed: ${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}

const program = new Command("verdict")
  .description("Verify AI-generated code before it is committed")
  .version(VERSION)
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
  .addOption(new Option("--format <format>", "output format").choices(["pretty", "json", "sarif"]).default("pretty"))
  .option("--output <file>", "write the report to a file")
  .option("--no-cache", "ignore cached registry answers")
  .action(check);

program
  .command("init")
  .description("set up the git hook, the Claude Code hooks and the GitHub workflow")
  .option("--pre-commit", "check staged changes before each commit")
  .option("--claude", "make Claude Code verify its own changes before it finishes")
  .option("--github", "add a GitHub Actions workflow for pull requests")
  .option("--print", "show the changes without making them")
  .option("--yes", "do not ask for confirmation")
  .action((options: InitOptions) => runInit(options, process.argv[1] ?? ""));

program
  .command("hook", { hidden: true })
  .addArgument(new Argument("<event>").choices(["claude-prompt", "claude-stop"]))
  .action(hook);

try {
  await program.parseAsync();
} catch (error) {
  if (error instanceof CommanderError) process.exitCode = error.exitCode === 0 ? 0 : process.argv[2] === "hook" ? 1 : 2;
  else {
    process.stderr.write(`verdict: ${error instanceof VerdictError ? error.message : ((error as Error).stack ?? String(error))}\n`);
    process.exitCode = 2;
  }
}

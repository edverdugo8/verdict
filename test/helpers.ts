import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";
import { type Config, parseConfig } from "../src/core/config.js";
import type { CheckName, Finding, RawFinding, Report } from "../src/core/finding.js";
import { runChecks } from "../src/engine.js";
import { type DiffMode, GitRepo, type Snapshot } from "../src/git/repo.js";
import { RegistryError, type PackageInfo, type RegistryClient } from "../src/packages/registry.js";
import type { AuditPrompt } from "../src/spec/prompt.js";
import type { LlmProvider } from "../src/spec/providers/types.js";
import { makeSourceFile, type SourceFile } from "../src/source/file.js";

export const NOW = Date.parse("2026-12-30T12:00:00Z");
export const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString();
export const HEALTHY: PackageInfo = { exists: true, createdAt: "2015-01-01T00:00:00Z", weeklyDownloads: 5_000_000, hasRepository: true };

/** Built at runtime so that no scanner, ours included, sees a key in this repo. */
export const FAKE = {
  aws: ["AKIA", "Q7RM2XKD5VJT3WNB"].join(""),
  github: ["ghp", "_", "a8Kq2ZxV7mNw4RtY6uJp1LsD9fGh3CbE5oXi"].join(""),
  anthropic: ["sk", "ant", "api03", "R7tq9LmZx2Vb8NcKw4YpHd6JfGs3Ae5U"].join("-"),
  random: ["q9Zr7Lm2", "Xv4Tb8Wk", "Ns6Yd3Hf"].join(""),
};

export class FakeRegistry implements RegistryClient {
  readonly calls: string[] = [];
  constructor(private readonly packages: Record<string, PackageInfo | "down">) {}
  async lookup(ecosystem: string, name: string): Promise<PackageInfo> {
    this.calls.push(`${ecosystem}:${name}`);
    const info = this.packages[name];
    if (info === "down") throw new RegistryError("registry timed out");
    return info ?? { exists: false };
  }
}

const tempDirs: string[] = [];
// Per file, not per test: with concurrent tests, onTestFinished can attach to the wrong one.
afterAll(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

export function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "verdict-test-")));
  tempDirs.push(dir);
  return dir;
}

export interface Repo {
  root: string;
  git: (...args: string[]) => string;
  write: (file: string, text: string) => void;
}

/** A real git repo in a temporary folder. `files` become the first commit; pass null for no commits. */
export function tempRepo(files: Record<string, string> | null = {}): Repo {
  const root = tempDir();
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] });
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  if (files) {
    for (const [file, text] of Object.entries({ "README.md": "hello\n", ...files })) write(file, text);
    git("add", "-A");
    git("commit", "-q", "-m", "init");
  }
  return { root, git, write };
}

/** Applies a diff from test/fixtures. `replace` fills in values that must not be stored in the repo. */
export function applyFixture(repo: Repo, name: string, replace: Record<string, string> = {}): void {
  let text = fs.readFileSync(path.join(import.meta.dirname, "fixtures", name), "utf8");
  for (const [from, to] of Object.entries(replace)) text = text.replaceAll(from, to);
  const file = path.join(tempDir(), name);
  fs.writeFileSync(file, text);
  repo.git("apply", file);
}

export async function verify(
  repo: Repo,
  options: { packages?: Record<string, PackageInfo | "down">; mode?: DiffMode; spec?: string; config?: unknown; checks?: CheckName[]; audit?: Parameters<typeof runChecks>[0]["audit"] } = {},
): Promise<Report> {
  const opened = await GitRepo.open(repo.root);
  return runChecks({
    change: await opened.change(options.mode ?? { kind: "all" }),
    config: config(options.config),
    checks: options.checks ?? ["packages", "static", ...(options.audit ? (["spec"] as const) : [])],
    registry: new FakeRegistry(options.packages ?? {}),
    now: () => NOW,
    ...(options.audit ? { audit: options.audit } : {}),
    ...(options.spec === undefined ? {} : { spec: options.spec }),
  });
}

export const config = (value: unknown = {}): Config => parseConfig(value);

/** A source file in which every line is new, unless `added` says otherwise. */
export function source(file: string, text: string, added?: number[]): SourceFile {
  return makeSourceFile(file, text, new Set(added ?? text.split("\n").map((_, i) => i + 1)));
}

/** An in-memory repo for tests that do not need git. */
export function snapshot(files: Record<string, string>, old: Record<string, string> = {}): Snapshot {
  return {
    readNew: async (f) => files[f] ?? null,
    readOld: async (f) => old[f] ?? null,
    list: async () => Object.keys(files),
  };
}

/** Compact form for assertions: `rule file:line`. */
export const brief = (findings: readonly (RawFinding | Finding)[]) => findings.map((f) => `${f.ruleId} ${f.file}:${f.line ?? "-"}`);
export const rules = (findings: readonly RawFinding[]) => findings.map((f) => f.ruleId);

/** A provider that returns a fixed answer and records the prompts it was given. */
export function mockProvider(answer: unknown): LlmProvider & { prompts: AuditPrompt[] } {
  const prompts: AuditPrompt[] = [];
  return {
    name: "anthropic",
    model: "mock-model",
    prompts,
    async audit(prompt) {
      prompts.push(prompt);
      if (answer instanceof Error) throw answer;
      return { text: typeof answer === "string" ? answer : JSON.stringify(answer), model: "mock-model" };
    },
  };
}

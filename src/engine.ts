import type { Config } from "./core/config.js";
import type { CheckName, CheckStatus, RawFinding, Report } from "./core/finding.js";
import { globMatcher } from "./core/glob.js";
import { applyPolicy } from "./core/policy.js";
import { mapPool } from "./core/pool.js";
import type { DiffFile } from "./git/parse-diff.js";
import type { Change } from "./git/repo.js";
import { checkPackages } from "./packages/check.js";
import type { RegistryClient } from "./packages/registry.js";
import { makeSourceFile, type SourceFile } from "./source/file.js";
import { checkGate, checkStatic } from "./static/check.js";

const MAX_BYTES = 1_000_000;
/** Generated or third-party files. Lockfiles repeat what the manifests already say. */
const GENERATED = globMatcher([
  "node_modules/**", "**/node_modules/**", "vendor/**", "**/.venv/**",
  "*.min.js", "*.min.css", "*.map", "*.snap",
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "poetry.lock", "uv.lock", "Pipfile.lock", "pdm.lock",
]);

export interface EngineOptions {
  change: Change;
  config: Config;
  checks: readonly CheckName[];
  registry: RegistryClient;
  spec?: string;
  now?: () => number;
}

export async function runChecks(options: EngineOptions): Promise<Report> {
  const { change, config, checks } = options;
  const ignored = globMatcher(config.ignore);
  const skipped: Report["skipped"] = [];
  const files = change.files.filter((f) => !ignored(f.path) && !GENERATED(f.path));
  const sources = await loadSources(files, change, skipped);

  const run = async (name: CheckName, fn: () => Promise<RawFinding[]> | RawFinding[]): Promise<{ status: CheckStatus; findings: RawFinding[] } | null> => {
    if (!checks.includes(name)) return null;
    try {
      return { status: { name, status: "ok" }, findings: await fn() };
    } catch (error) {
      return { status: { name, status: "error", detail: (error as Error).message }, findings: [] };
    }
  };
  const results = (
    await Promise.all([
      run("packages", () =>
        checkPackages({
          files,
          sources,
          snapshot: change.snapshot,
          config,
          registry: options.registry,
          ...(options.spec === undefined ? {} : { spec: options.spec }),
          ...(options.now ? { now: options.now } : {}),
        }),
      ),
      run("static", () => checkStatic(sources)),
    ])
  ).filter((r) => r !== null);

  const byPath = new Map(sources.map((s) => [s.path, s.lines]));
  // Checked against the unfiltered list: ignoring the config file must not hide a change to it.
  const raw = [...checkGate(change.files), ...results.flatMap((r) => r.findings)];
  const findings = applyPolicy(raw, config, (file) => byPath.get(file));
  const summary = { fail: 0, warn: 0, info: 0 };
  for (const f of findings) summary[f.severity] += 1;
  const statuses = results.map((r) => r.status);
  const status = summary.fail > 0 ? "fail" : statuses.some((s) => s.status === "error") ? "error" : summary.warn > 0 ? "warn" : "pass";
  return { schemaVersion: 1, status, summary, checks: statuses, findings, filesChecked: files.length, skipped };
}

async function loadSources(files: readonly DiffFile[], change: Change, skipped: Report["skipped"]): Promise<SourceFile[]> {
  const changed = files.filter((f) => !f.binary && f.status !== "deleted" && f.addedLines.size > 0);
  const loaded = await mapPool(changed, 8, async (file) => {
    const text = await change.snapshot.readNew(file.path);
    if (text === null) skipped.push({ file: file.path, reason: "could not be read as a regular file" });
    else if (text.length > MAX_BYTES) skipped.push({ file: file.path, reason: "larger than 1 MB" });
    else return makeSourceFile(file.path, text, file.addedLines);
    return null;
  });
  return loaded.filter((s) => s !== null);
}

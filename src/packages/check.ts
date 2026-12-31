import type { Config } from "../core/config.js";
import type { RawFinding } from "../core/finding.js";
import { mapPool } from "../core/pool.js";
import type { DiffFile } from "../git/parse-diff.js";
import type { Snapshot } from "../git/repo.js";
import type { SourceFile } from "../source/file.js";
import { addedImports } from "./imports.js";
import { dependencyLine, type Dependency, manifestKind, parseManifest } from "./manifests.js";
import { type Ecosystem, normalizePy, npmPackageOf, PY_ALIASES, PY_NAMESPACES, PY_STDLIB } from "./names.js";
import { Project } from "./project.js";
import type { PackageInfo, RegistryClient } from "./registry.js";

const DAY = 86_400_000;
const REGISTRY = { npm: "npm", pypi: "PyPI" } as const;

interface Candidate {
  ecosystem: Ecosystem;
  name: string;
  file: string;
  line: number | null;
  origin: "manifest" | "import";
  /** Import name, when it differs from the package name or came from Python code. */
  module?: string;
  privateIndex?: boolean;
}

export interface PackageCheckInput {
  files: DiffFile[];
  sources: SourceFile[];
  snapshot: Snapshot;
  config: Config;
  registry: RegistryClient;
  spec?: string;
  now?: () => number;
}

export async function checkPackages(input: PackageCheckInput): Promise<RawFinding[]> {
  const { config, registry, spec } = input;
  const project = new Project(input.snapshot);
  const findings: RawFinding[] = [];
  const manifest = await fromManifests(input, findings);
  const candidates = [...manifest, ...(await fromImports(input.sources, project))];

  if (spec !== undefined) {
    for (const c of manifest) if (!mentions(spec, c.name)) findings.push(unrequested(c));
  }

  const ignored = new Set(config.packages.ignore);
  const wanted = new Map<string, Candidate[]>();
  for (const c of candidates) {
    if (ignored.has(c.name) || (c.module !== undefined && ignored.has(c.module))) continue;
    if (c.ecosystem === "npm") {
      if (config.packages.privateScopes.some((scope) => c.name.startsWith(`${scope}/`))) continue;
      if (await project.npmPrivate(c.name)) continue;
    }
    const key = `${c.ecosystem}:${c.name}`;
    // One report per package. Manifests come first, so they win over imports.
    wanted.set(key, [...(wanted.get(key) ?? []), c]);
  }

  const now = input.now?.() ?? Date.now();
  const results = await mapPool([...wanted.values()], 8, async (group) => {
    const c = group[0] as Candidate;
    try {
      return assess(c, await registry.lookup(c.ecosystem, c.name), config, now);
    } catch (error) {
      return [at(c, "package-unverified", `Could not verify ${REGISTRY[c.ecosystem]} package "${c.name}": ${(error as Error).message}`)];
    }
  });
  return [...findings, ...results.flat()];
}

function at(c: Candidate, ruleId: RawFinding["ruleId"], message: string, hint?: string): RawFinding {
  return { ruleId, file: c.file, line: c.line, message, ...(hint ? { hint } : {}) };
}

async function fromManifests({ files, snapshot }: PackageCheckInput, findings: RawFinding[]): Promise<Candidate[]> {
  const candidates: Candidate[] = [];
  for (const file of files) {
    const kind = manifestKind(file.path);
    if (!kind || file.status === "deleted" || file.addedLines.size === 0) continue;
    const text = await snapshot.readNew(file.path);
    if (text === null) continue;
    let after: ReturnType<typeof parseManifest>;
    try {
      after = parseManifest(kind, text);
    } catch (error) {
      const reason = (error as Error).message.split("\n")[0];
      findings.push({ ruleId: "manifest-invalid", file: file.path, line: null, message: `Dependencies were not checked, because the file could not be parsed: ${reason}` });
      continue;
    }
    const before = new Set<string>();
    const oldText = file.oldPath === null ? null : await snapshot.readOld(file.oldPath);
    if (oldText !== null) {
      try {
        for (const d of parseManifest(kind, oldText).dependencies) before.add(d.name);
      } catch {
        // An unreadable old version means every dependency counts as new.
      }
    }
    const lines = text.split("\n");
    for (const d of after.dependencies as Dependency[]) {
      if (before.has(d.name)) continue;
      before.add(d.name);
      candidates.push({
        ecosystem: d.ecosystem,
        name: d.name,
        file: file.path,
        line: dependencyLine(lines, file.addedLines, d.key),
        origin: "manifest",
        privateIndex: after.privateIndex,
      });
    }
  }
  return candidates;
}

async function fromImports(sources: SourceFile[], project: Project): Promise<Candidate[]> {
  const candidates: Candidate[] = [];
  for (const file of sources) {
    for (const ref of addedImports(file)) {
      const base = { file: file.path, line: ref.line, origin: "import" as const };
      if (file.source?.lang === "js") {
        const name = npmPackageOf(ref.name);
        if (!name || (await project.npmDeclared(file.path, name)) || (await project.npmLocal(ref.name, name))) continue;
        candidates.push({ ...base, ecosystem: "npm", name });
      } else {
        const module = ref.name;
        if (PY_STDLIB.has(module) || PY_NAMESPACES.has(module) || (await project.pyLocal(module))) continue;
        const name = normalizePy(PY_ALIASES[module] ?? module);
        const declared = await project.pyPackages();
        const variants = [name, normalizePy(module), `python-${normalizePy(module)}`, `py${normalizePy(module)}`, `${name.replace(/-binary$/, "")}`];
        if (variants.some((v) => declared.has(v))) continue;
        candidates.push({ ...base, ecosystem: "pypi", name, module });
      }
    }
  }
  return candidates;
}

function assess(c: Candidate, info: PackageInfo, config: Config, now: number): RawFinding[] {
  const where = REGISTRY[c.ecosystem];
  if (!info.exists) {
    if (c.module !== undefined) {
      return [at(c, "package-unknown-import", `"${c.module}" is not declared in this project, and PyPI has no package called "${c.name}"`, "Declare the package that provides it, or check that the module is real.")];
    }
    if (c.privateIndex) {
      return [at(c, "package-unverified", `"${c.name}" is not on public ${where}. This manifest also uses another index, which verdict cannot check`)];
    }
    const why = info.removed ? `is no longer available: ${info.removed}` : "does not exist";
    const hint = c.name.startsWith("@")
      ? `If it is private, add "${c.name.split("/")[0]}" to packages.privateScopes.`
      : info.removed
        ? "Do not install it. Check the spelling of the package you meant."
        : "Likely a made-up name. Anyone could register it, so do not install it.";
    return [at(c, "package-not-found", `${where} package "${c.name}" ${why}`, hint)];
  }
  const { minAgeDays, minWeeklyDownloads } = config.packages;
  const signals: string[] = [];
  const days = info.createdAt === undefined ? null : Math.floor((now - Date.parse(info.createdAt)) / DAY);
  if (days !== null && days < minAgeDays) signals.push(`first published ${days <= 0 ? "today" : days === 1 ? "1 day ago" : `${days} days ago`}`);
  if (info.weeklyDownloads !== undefined && info.weeklyDownloads < minWeeklyDownloads) {
    signals.push(info.weeklyDownloads === 1 ? "1 download last week" : `${info.weeklyDownloads} downloads last week`);
  }
  if (signals.length > 0) {
    if (info.hasRepository === false) signals.push("no source repository link");
    return [at(c, "package-slopsquat", `${where} package "${c.name}" looks risky: ${signals.join(", ")}`, "Check that this is the package you meant before installing it.")];
  }
  if (info.hasRepository === false) return [at(c, "package-no-repository", `${where} package "${c.name}" has no source repository link`)];
  return [];
}

function unrequested(c: Candidate): RawFinding {
  return at(c, "package-unrequested", `"${c.name}" was added, but the spec does not mention it`);
}

/** Does the spec name this package? Punctuation is ignored, so "React Query" covers `@tanstack/react-query`. */
export function mentions(spec: string, name: string): boolean {
  const words = (text: string) => ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
  const haystack = words(spec);
  const bare = name.replace(/^@types\//, "").replace(/^@[^/]+\//, "");
  return [name, bare, bare.replace(/(?:[-.]?js|-python)$/, ""), bare.replace(/^python-/, "")].some((n) => words(n).trim() !== "" && haystack.includes(words(n)));
}

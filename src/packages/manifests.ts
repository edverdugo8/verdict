import path from "node:path/posix";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";
import { type Ecosystem, isNpmName, normalizePy } from "./names.js";

export interface Dependency {
  ecosystem: Ecosystem;
  /** Name as looked up on the registry. */
  name: string;
  /** Name as written in the manifest, used to find its line. */
  key: string;
}

export interface Manifest {
  dependencies: Dependency[];
  /** The project's own name, if it has one. */
  ownName: string | null;
  /** True when the file points at a package index other than the public one. */
  privateIndex: boolean;
}

export type ManifestKind = "package.json" | "requirements" | "pyproject";

export function manifestKind(file: string): ManifestKind | null {
  const base = path.basename(file);
  if (base === "package.json") return "package.json";
  if (base === "pyproject.toml") return "pyproject";
  if (/^(?:.*[-_.])?(?:requirements|constraints)(?:[-_.].*)?\.(?:txt|in)$/i.test(base)) return "requirements";
  return /(?:^|\/)requirements\/[^/]+\.(?:txt|in)$/.test(file) ? "requirements" : null;
}

const Deps = z.record(z.string(), z.unknown()).optional().catch(undefined);
const PackageJson = z.object({
  name: z.string().optional().catch(undefined),
  dependencies: Deps,
  devDependencies: Deps,
  peerDependencies: Deps,
  optionalDependencies: Deps,
});

function parsePackageJson(text: string): Manifest {
  const json = PackageJson.parse(JSON.parse(text));
  const dependencies: Dependency[] = [];
  const all = [json.dependencies, json.devDependencies, json.peerDependencies, json.optionalDependencies];
  for (const [key, value] of all.flatMap((group) => Object.entries(group ?? {}))) {
    if (typeof value !== "string") continue;
    const alias = /^npm:(@?[^@]+)/.exec(value);
    // Anything else with a colon or slash is a path, git URL, tarball or workspace link.
    if (!alias && /[:/]/.test(value)) continue;
    const name = alias?.[1] ?? key;
    if (isNpmName(name)) dependencies.push({ ecosystem: "npm", name, key });
  }
  return { dependencies, ownName: json.name ?? null, privateIndex: false };
}

/** The package name at the start of a PEP 508 requirement, or null for URLs, paths and options. */
function requirementName(requirement: string): string | null {
  const text = requirement.trim();
  const match = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(?:\[[^\]]*\])?\s*(.*)$/.exec(text);
  if (!match || !/^(?:$|[<>=!~;,(\\]|--)/.test(match[2] ?? "")) return null;
  return match[1] ?? null;
}

const pyDep = (key: string): Dependency => ({ ecosystem: "pypi", name: normalizePy(key), key });

function parseRequirements(text: string): Manifest {
  const dependencies: Dependency[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/(?:^|\s)#.*$/, "").trim();
    if (line === "" || line.startsWith("-")) continue;
    const name = requirementName(line);
    if (name && !/\.(?:whl|zip|gz)$/.test(name)) dependencies.push(pyDep(name));
  }
  return { dependencies, ownName: null, privateIndex: /^\s*(?:-i|--index-url|--extra-index-url)\b/m.test(text) };
}

const Strings = z.array(z.unknown()).optional().catch(undefined);
const Groups = z.record(z.string(), z.unknown()).optional().catch(undefined);
const PoetryGroup = z.object({ dependencies: Groups }).optional().catch(undefined);
const PyProject = z.object({
  project: z
    .object({ name: z.string().optional().catch(undefined), dependencies: Strings, "optional-dependencies": Groups })
    .optional()
    .catch(undefined),
  "build-system": z.object({ requires: Strings }).optional().catch(undefined),
  "dependency-groups": Groups,
  tool: z
    .object({
      poetry: z
        .object({
          name: z.string().optional().catch(undefined),
          dependencies: Groups,
          "dev-dependencies": Groups,
          group: z.record(z.string(), PoetryGroup).optional().catch(undefined),
          source: z.unknown().optional(),
        })
        .optional()
        .catch(undefined),
      uv: z.object({ index: z.unknown().optional(), sources: Groups, "dev-dependencies": Strings }).optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
});

function parsePyproject(text: string): Manifest {
  const toml = PyProject.parse(parseToml(text));
  const poetry = toml.tool?.poetry;
  const uv = toml.tool?.uv;
  const names: string[] = [];
  const lists = [
    toml.project?.dependencies,
    toml["build-system"]?.requires,
    uv?.["dev-dependencies"],
    ...Object.values(toml.project?.["optional-dependencies"] ?? {}),
    ...Object.values(toml["dependency-groups"] ?? {}),
  ];
  for (const item of lists.flatMap((list) => (Array.isArray(list) ? list : []))) {
    const name = typeof item === "string" ? requirementName(item) : null;
    if (name) names.push(name);
  }
  const tables = [
    poetry?.dependencies,
    poetry?.["dev-dependencies"],
    ...Object.values(poetry?.group ?? {}).map((group) => group?.dependencies),
  ];
  for (const [name, spec] of tables.flatMap((table) => Object.entries(table ?? {}))) {
    const elsewhere = typeof spec === "object" && spec !== null && ["path", "git", "url"].some((k) => k in spec);
    if (name !== "python" && !elsewhere) names.push(name);
  }
  // uv can point a listed dependency at a workspace, path or git source.
  const redirected = new Set(Object.keys(uv?.sources ?? {}).map(normalizePy));
  return {
    dependencies: names.filter((name) => !redirected.has(normalizePy(name))).map(pyDep),
    ownName: toml.project?.name ?? poetry?.name ?? null,
    privateIndex: poetry?.source !== undefined || uv?.index !== undefined,
  };
}

/** Throws when the file is not valid JSON or TOML. */
export function parseManifest(kind: ManifestKind, text: string): Manifest {
  const clean = text.replace(/^\uFEFF/, "");
  if (kind === "package.json") return parsePackageJson(clean);
  return kind === "pyproject" ? parsePyproject(clean) : parseRequirements(clean);
}

/** Finds the line that declares `key`, preferring lines added by this change. */
export function dependencyLine(lines: readonly string[], added: ReadonlySet<number>, key: string): number | null {
  const name = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?:^|["'\\s])${name}(?=$|["'\\s\\[<>=!~;,@])`, "i");
  let fallback: number | null = null;
  for (const [index, text] of lines.entries()) {
    if (!pattern.test(text)) continue;
    if (added.has(index + 1)) return index + 1;
    fallback ??= index + 1;
  }
  return fallback;
}

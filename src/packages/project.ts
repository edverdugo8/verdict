import path from "node:path/posix";
import type { Snapshot } from "../git/repo.js";
import { type Manifest, manifestKind, parseManifest } from "./manifests.js";
import { normalizePy } from "./names.js";

const BUNDLER_CONFIG = /(?:^|\/)(?:(?:vite|vitest|webpack|rollup|next|nuxt|astro|svelte|babel|metro|jest)\.config\.[cm]?[jt]s|\.babelrc|(?:tsconfig|jsconfig)[^/]*\.json|deno\.json|import_?map\.json)$/;

/** Answers "is this import something other than a missing registry package?" from files in the repo. Everything is lazy. */
export class Project {
  private readonly manifests = new Map<string, Promise<Manifest | null>>();
  private files?: Promise<{ all: string[]; set: Set<string>; pyModules: Set<string> }>;
  private aliasText?: Promise<string>;
  private workspace?: Promise<Set<string>>;
  private npmrc?: Promise<{ scopes: Set<string>; registry: boolean }>;
  private pyDeclared?: Promise<Set<string>>;

  constructor(private readonly snapshot: Snapshot) {}

  private listing() {
    this.files ??= this.snapshot.list().then((all) => {
      const pyModules = new Set<string>();
      for (const file of all) {
        if (!/\.pyi?$/.test(file)) continue;
        const parts = file.replace(/\.pyi?$/, "").split("/");
        for (const part of parts) pyModules.add(part);
      }
      return { all, set: new Set(all), pyModules };
    });
    return this.files;
  }

  private manifest(file: string): Promise<Manifest | null> {
    let result = this.manifests.get(file);
    if (!result) {
      const kind = manifestKind(file);
      result = this.snapshot.readNew(file).then((text) => {
        if (!kind || text === null) return null;
        try {
          return parseManifest(kind, text);
        } catch {
          return null;
        }
      });
      this.manifests.set(file, result);
    }
    return result;
  }

  /** Declared in a package.json next to the file or in any folder above it. */
  async npmDeclared(file: string, name: string): Promise<boolean> {
    const types = `@types/${name.replace(/^@([^/]+)\//, "$1__")}`;
    for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
      const manifest = await this.manifest(path.join(dir, "package.json"));
      if (manifest?.ownName === name || manifest?.dependencies.some((d) => d.key === name || d.key === types)) return true;
      if (dir === "." || dir === "/") break;
    }
    // Links to workspaces, paths and git are left out of `dependencies`, so look for the raw key too.
    const own = await this.snapshot.readNew("package.json");
    return own?.includes(`"${name}":`) ?? false;
  }

  /** A workspace package, a path alias, or a folder reachable through baseUrl. */
  async npmLocal(specifier: string, name: string): Promise<boolean> {
    const { all } = await this.listing();
    this.workspace ??= Promise.all(
      all.filter((f) => path.basename(f) === "package.json").map(async (f) => (await this.manifest(f))?.ownName),
    ).then((names) => new Set(names.filter((n) => typeof n === "string")));
    if ((await this.workspace).has(name)) return true;

    this.aliasText ??= Promise.all(all.filter((f) => BUNDLER_CONFIG.test(f)).map((f) => this.snapshot.readNew(f))).then((t) => t.join("\n"));
    const aliases = await this.aliasText;
    const first = specifier.split("/")[0] ?? specifier;
    for (const prefix of new Set([specifier, name, first])) {
      const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`["'\`]${escaped}(?:/\\*{0,2})?["'\`]\\s*:|(?:find\\s*:\\s*["'\`])${escaped}["'\`/]|[{,\\s]${escaped}\\s*:\\s*(?:path|resolve|fileURLToPath|["'\`][./])`).test(aliases)) return true;
    }
    if (!/"baseUrl"|modules\s*:|moduleDirectories/.test(aliases)) return false;
    return all.some((f) => f.startsWith(`${first}/`) || f.includes(`/${first}/`) || new RegExp(`(?:^|/)${first.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.[cm]?[jt]sx?$`).test(f));
  }

  /** Is this npm name served by a private registry, according to the repo's .npmrc? */
  async npmPrivate(name: string): Promise<boolean> {
    this.npmrc ??= this.snapshot.readNew(".npmrc").then((text) => {
      const scopes = new Set<string>();
      let registry = false;
      for (const line of (text ?? "").split("\n")) {
        const match = /^\s*(?:(@[^:\s]+):)?registry\s*=\s*(\S+)/.exec(line);
        if (!match || /^https?:\/\/registry\.npmjs\.org\/?$/.test(match[2] ?? "")) continue;
        if (match[1]) scopes.add(match[1]);
        else registry = true;
      }
      return { scopes, registry };
    });
    const { scopes, registry } = await this.npmrc;
    return registry || scopes.has(name.split("/")[0] ?? "");
  }

  async pyLocal(module: string): Promise<boolean> {
    return (await this.listing()).pyModules.has(module);
  }

  /** All Python packages declared anywhere in the repo, normalised. */
  pyPackages(): Promise<Set<string>> {
    this.pyDeclared ??= this.listing().then(async ({ all }) => {
      const files = all.filter((f) => (manifestKind(f) ?? "package.json") !== "package.json");
      const manifests = await Promise.all(files.map((f) => this.manifest(f)));
      return new Set(manifests.flatMap((m) => [...(m?.dependencies.map((d) => d.name) ?? []), ...(m?.ownName ? [normalizePy(m.ownName)] : [])]));
    });
    return this.pyDeclared;
  }
}

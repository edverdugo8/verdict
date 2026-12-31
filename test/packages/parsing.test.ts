import { expect, test } from "vitest";
import { addedImports } from "../../src/packages/imports.js";
import { dependencyLine, manifestKind, parseManifest } from "../../src/packages/manifests.js";
import { npmPackageOf } from "../../src/packages/names.js";
import { source } from "../helpers.js";

const names = (kind: Parameters<typeof parseManifest>[0], text: string) => parseManifest(kind, text).dependencies.map((d) => d.name);

test("which files are manifests", () => {
  expect(["package.json", "a/pyproject.toml", "requirements.txt", "requirements-dev.txt", "requirements/base.txt", "dev-requirements.in"].map(manifestKind)).not.toContain(null);
  expect(["package-lock.json", "notes.txt", "src/requirements.ts"].map(manifestKind)).toEqual([null, null, null]);
});

test("package.json skips links and resolves aliases", () => {
  const text = JSON.stringify({ dependencies: { a: "^1", "@s/b": "latest", c: "workspace:*", d: "file:../d", e: "github:u/r", f: "u/r", g: "npm:real@1", h: "npm:@s/real@^2" }, devDependencies: { i: "*" } });
  expect(names("package.json", text)).toEqual(["a", "@s/b", "real", "@s/real", "i"]);
});

test("requirements.txt", () => {
  const text = "# c\nFlask_Cors==1.0 # x\nrequests[socks]>=2 ; python_version > '3'\n-r other.txt\n-e .\ngit+https://x/y\npkg @ https://x/y.whl\n./local\nuvicorn\n";
  expect(names("requirements", text)).toEqual(["flask-cors", "requests", "uvicorn"]);
  expect(parseManifest("requirements", "--extra-index-url https://x\na").privateIndex).toBe(true);
});

test("pyproject.toml", () => {
  const text = `[project]\nname = "me"\ndependencies = ["httpx>=0.2", "own-lib"]\n[project.optional-dependencies]\ndev = ["pytest"]\n[dependency-groups]\nlint = ["ruff", {include-group = "x"}]\n[tool.uv.sources]\nown-lib = { workspace = true }\n[tool.poetry.dependencies]\npython = "^3.12"\nrich = "^13"\nlocal = { path = "../l" }\n[build-system]\nrequires = ["hatchling"]\n`;
  expect(names("pyproject", text).sort()).toEqual(["hatchling", "httpx", "pytest", "rich", "ruff"]);
});

test("broken manifests throw", () => {
  expect(() => parseManifest("package.json", "{")).toThrow();
  expect(() => parseManifest("pyproject", "[x")).toThrow();
});

test("dependency lines prefer the added one", () => {
  const lines = ['{ "a": {', '"left-pad": "1",', '"left-pad-x": "1",', '"left-pad": "2"'];
  expect(dependencyLine(lines, new Set([4]), "left-pad")).toBe(4);
  expect(dependencyLine(lines, new Set(), "left-pad")).toBe(2);
  expect(dependencyLine(["requests[socks]>=2"], new Set([1]), "requests")).toBe(1);
});

test("specifiers to package names", () => {
  expect(["react", "react/jsx-runtime", "@a/b/c", "lodash.get"].map(npmPackageOf)).toEqual(["react", "react", "@a/b", "lodash.get"]);
  expect(["./a", "../a", "/a", "node:fs", "fs/promises", "@/x", "~/x", "#x", "bun:test", "virtual:pwa", "https://x/y", "@a", "a b", ""].map(npmPackageOf)).toEqual(Array(14).fill(null));
});

test("javascript imports", () => {
  const text = [
    'import a, { b } from "p1";', 'import type { T } from "p2";', 'import "p3";', 'export * from "p4";', 'const x = require("p5");',
    'await import("p6");', "require(`p7`);", "import(`p8/${x}`);", '// import z from "no"', 'const s = "import q from \'no\'";', "import {", "  c,", '} from "p9";', 'foo.require("no"); Array.from("no");',
  ].join("\n");
  expect(addedImports(source("a.ts", text)).map((r) => r.name).sort()).toEqual(["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p9"]);
  expect(addedImports(source("a.ts", text, [13]))).toEqual([{ name: "p9", line: 13 }]);
});

test("python imports", () => {
  const text = 'import a.b as c, d\nfrom e.f import g\nfrom . import no\nfrom .x import no\n"""\nimport no\n"""\nif x: pass\n    import h; import i\nfrom_import = 1\n';
  expect(addedImports(source("a.py", text)).map((r) => r.name)).toEqual(["a", "d", "e", "h", "i"]);
});

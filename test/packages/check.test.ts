import { expect, test } from "vitest";
import { checkPackages, mentions } from "../../src/packages/check.js";
import type { PackageInfo } from "../../src/packages/registry.js";
import { brief, config, daysAgo, FakeRegistry, HEALTHY, NOW, rules, snapshot, source } from "../helpers.js";

/** Runs the package check on files that are all new, next to `existing` ones. */
async function run(files: Record<string, string>, packages: Record<string, PackageInfo | "down"> = {}, options: { existing?: Record<string, string>; config?: unknown; spec?: string } = {}) {
  const registry = new FakeRegistry(packages);
  const sources = Object.entries(files).map(([path, text]) => source(path, text));
  const findings = await checkPackages({
    files: sources.map((s) => ({ path: s.path, oldPath: null, status: "added", binary: false, hunks: [], addedLines: new Set(s.added) })),
    sources,
    snapshot: snapshot({ ...options.existing, ...files }),
    config: config(options.config),
    registry,
    now: () => NOW,
    ...(options.spec === undefined ? {} : { spec: options.spec }),
  });
  return { findings, calls: registry.calls };
}
const pkg = (deps: Record<string, string>, extra = {}) => JSON.stringify({ ...extra, dependencies: deps }, null, 2);

test("a made-up package fails, whether declared or imported", async () => {
  const both = await run({ "package.json": pkg({ "react-turbo-hooks": "^1.0.0" }), "a.ts": 'import x from "react-turbo-hooks";' });
  expect(brief(both.findings)).toEqual(["package-not-found package.json:3"]);
  expect(brief((await run({ "a.ts": 'import x from "react-turbo-hooks";' })).findings)).toEqual(["package-not-found a.ts:1"]);
  expect(brief((await run({ "requirements.txt": "flask-ultra\n" })).findings)).toEqual(["package-not-found requirements.txt:1"]);
});

test("removed packages count as missing", async () => {
  const { findings } = await run({ "a.ts": 'import "evil";' }, { evil: { exists: false, removed: "npm removed it for security reasons" } });
  expect(findings[0]).toMatchObject({ ruleId: "package-not-found", message: expect.stringContaining("security reasons") });
});

test.each<[string, PackageInfo, string[]]>([
  ["fresh", { ...HEALTHY, createdAt: daysAgo(3) }, ["package-slopsquat"]],
  ["day 29", { ...HEALTHY, createdAt: daysAgo(29) }, ["package-slopsquat"]],
  ["day 30", { ...HEALTHY, createdAt: daysAgo(30) }, []],
  ["few downloads", { ...HEALTHY, weeklyDownloads: 12 }, ["package-slopsquat"]],
  ["no repository", { ...HEALTHY, hasRepository: false }, ["package-no-repository"]],
  ["unknown signals are not guessed", { exists: true }, []],
  ["healthy", HEALTHY, []],
])("risk: %s", async (_name, info, expected) => {
  expect(rules((await run({ "a.ts": 'import "p";' }, { p: info })).findings)).toEqual(expected);
});

test("thresholds are configurable", async () => {
  const options = { config: { packages: { minAgeDays: 1, minWeeklyDownloads: 5 } } };
  expect((await run({ "a.ts": 'import "p";' }, { p: { ...HEALTHY, createdAt: daysAgo(3), weeklyDownloads: 12 } }, options)).findings).toEqual([]);
});

test("an unreachable registry is a warning, not a pass and not a failure", async () => {
  expect(rules((await run({ "a.ts": 'import "p";' }, { p: "down" })).findings)).toEqual(["package-unverified"]);
});

test("imports that need no lookup", async () => {
  const existing = {
    "package.json": pkg({ react: "^19", linked: "file:../linked" }, { name: "root", devDependencies: { "@types/estree": "1" } }),
    "packages/ui/package.json": pkg({ clsx: "2" }, { name: "@acme/ui" }),
    "tsconfig.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@lib/*": ["lib/*"] } } }',
    "vite.config.ts": 'export default { resolve: { alias: { "@components": "/src/c", store: path.resolve("s") } } }',
    "helpers/a.ts": "",
  };
  const code = ["react/jsx-runtime", "linked", "root", "@acme/ui", "@lib/x", "@components/x", "store", "helpers/a", "estree", "node:fs", "path", "./x"].map((s) => `import "${s}";`).join("\n");
  expect((await run({ "src/a.ts": code, "packages/ui/b.ts": 'import "clsx";' }, {}, { existing })).calls).toEqual([]);
  expect((await run({ "src/b.ts": 'import "clsx";' }, { clsx: HEALTHY }, { existing })).calls).toEqual(["npm:clsx"]);
});

test("private packages are never sent to the public registry", async () => {
  const files = { "package.json": pkg({ "@acme/x": "1", "@corp/y": "1", internal: "1" }) };
  const options = { existing: { ".npmrc": "@acme:registry=https://npm.acme.io\n" }, config: { packages: { privateScopes: ["@corp"], ignore: ["internal"] } } };
  expect((await run(files, {}, options)).calls).toEqual([]);
  expect((await run(files, {}, { existing: { ".npmrc": "registry=https://npm.acme.io" } })).calls).toEqual([]);
});

test("python imports: stdlib, local modules, aliases and declared packages are fine", async () => {
  const existing = { "app/db.py": "", "requirements.txt": "opencv-python\npython-dotenv\nPyYAML\n" };
  const ok = await run({ "app/main.py": "import os, json\nimport app.db\nfrom db import x\nimport cv2\nfrom dotenv import y\nimport yaml\nfrom google.cloud import z\n" }, {}, { existing });
  expect(ok.calls).toEqual([]);
  const bad = await run({ "app/main.py": "import sklearn\nimport fastjsonx\n" }, { "scikit-learn": HEALTHY }, { existing });
  expect(bad.calls).toEqual(["pypi:scikit-learn", "pypi:fastjsonx"]);
  expect(brief(bad.findings)).toEqual(["package-unknown-import app/main.py:2"]);
});

test("a manifest with a private index is only unverified", async () => {
  expect(rules((await run({ "requirements.txt": "--extra-index-url https://pypi.acme.io\nacme-core\n" })).findings)).toEqual(["package-unverified"]);
});

test("unrequested dependencies need a spec", async () => {
  const files = { "package.json": pkg({ zod: "4", lodash: "4" }) };
  const packages = { zod: HEALTHY, lodash: HEALTHY };
  expect((await run(files, packages)).findings).toEqual([]);
  const { findings } = await run(files, packages, { spec: "Validate the form with Zod." });
  expect(findings.map((f) => [f.ruleId, f.message])).toEqual([["package-unrequested", expect.stringContaining('"lodash"')]]);
});

test("mentions", () => {
  expect(mentions("Use React Query", "@tanstack/react-query")).toBe(true);
  expect(mentions("add three.js", "three")).toBe(true);
  expect(mentions("reactive forms", "react")).toBe(false);
});

test("broken manifests are reported", async () => {
  expect(rules((await run({ "package.json": "{ nope" })).findings)).toEqual(["manifest-invalid"]);
});

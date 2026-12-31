import { expect, test } from "vitest";
import { exitCode } from "../src/core/finding.js";
import { applyFixture, brief, daysAgo, FAKE, HEALTHY, tempRepo, verify } from "./helpers.js";

const SHOP = {
  "package.json": '{\n  "name": "shop",\n  "dependencies": {\n    "express": "^5.0.0"\n  }\n}\n',
  "src/server.ts": 'import express from "express";\n\nexport const app = express();\n',
};

test("hallucinated package", async () => {
  const repo = tempRepo(SHOP);
  applyFixture(repo, "hallucinated-package.diff");
  const report = await verify(repo);
  expect(brief(report.findings)).toEqual(["package-not-found package.json:5"]);
  expect(exitCode(report)).toBe(1);
});

test("fresh slopsquat warns without failing", async () => {
  const repo = tempRepo(SHOP);
  applyFixture(repo, "slopsquat.diff");
  const report = await verify(repo, { packages: { requests: HEALTHY, "requests-oauth-helper": { exists: true, createdAt: daysAgo(4), weeklyDownloads: 31, hasRepository: false } } });
  expect(brief(report.findings)).toEqual(["package-slopsquat requirements.txt:2"]);
  expect(report.findings[0]?.message).toContain("first published 4 days ago, 31 downloads last week, no source repository link");
  expect([report.status, exitCode(report)]).toEqual(["warn", 0]);
});

test("secret leak", async () => {
  const repo = tempRepo(SHOP);
  applyFixture(repo, "secret-leak.diff", { __AWS_KEY__: FAKE.aws });
  const report = await verify(repo);
  expect(brief(report.findings)).toEqual(["secret-known src/upload.ts:3"]);
  expect(JSON.stringify(report)).not.toContain(FAKE.aws);
});

test("stubbed function", async () => {
  const repo = tempRepo(SHOP);
  applyFixture(repo, "stubbed-function.diff");
  expect(brief((await verify(repo)).findings)).toEqual(["stub-not-implemented src/refund.ts:2", "empty-catch src/refund.ts:8", "check-disabled src/refund.ts:12"]);
});

test("a clean change has no findings at all", async () => {
  const repo = tempRepo(SHOP);
  applyFixture(repo, "clean.diff");
  const report = await verify(repo, { packages: { zod: HEALTHY }, spec: "Validate orders with zod" });
  expect(report).toMatchObject({ status: "pass", findings: [], filesChecked: 2, skipped: [] });
});

test("problems that were already there are not reported", async () => {
  const repo = tempRepo({ "a.ts": 'import "ghost";\neval(x);\n' });
  repo.write("a.ts", 'import "ghost";\neval(x);\nconst y = 1;\n');
  expect((await verify(repo)).findings).toEqual([]);
});

test("a rename does not make old dependencies new", async () => {
  const repo = tempRepo({ "a/package.json": '{\n  "name": "a",\n  "private": true,\n  "dependencies": {\n    "ghost": "1"\n  }\n}\n' });
  repo.git("mv", "a", "b");
  expect((await verify(repo)).findings).toEqual([]);
});

test("ignored, generated and oversized files", async () => {
  const repo = tempRepo();
  repo.write("gen/a.ts", "eval(x)");
  repo.write("package-lock.json", "{}");
  repo.write("big.ts", `eval(x)\n${"// filler line\n".repeat(80_000)}`);
  const report = await verify(repo, { config: { ignore: ["gen/"] } });
  expect(report.findings).toEqual([]);
  expect(report.skipped).toEqual([{ file: "big.ts", reason: "larger than 1 MB" }]);
});

test("ignoring the config file does not hide a change to it", async () => {
  const repo = tempRepo();
  repo.write("verdict.config.json", "{}");
  expect(brief((await verify(repo, { config: { ignore: ["*.json"] } })).findings)).toEqual(["gate-modified verdict.config.json:-"]);
});

test("no changes", async () => {
  expect(await verify(tempRepo())).toMatchObject({ status: "pass", filesChecked: 0 });
});

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { type Report, RULES } from "../../src/core/finding.js";
import { formatPretty, useColor } from "../../src/report/pretty.js";
import { formatSarif } from "../../src/report/sarif.js";
import { VERSION } from "../../src/version.js";

const REPORT: Report = {
  schemaVersion: 1,
  status: "fail",
  summary: { fail: 2, warn: 1, info: 1 },
  checks: [{ name: "static", status: "ok" }, { name: "spec", status: "error", detail: "model declined" }],
  findings: [
    { ruleId: "stub-not-implemented", severity: "fail", file: "src/my file#1.ts", line: 12, message: "Unfinished code", hint: "Finish it." },
    { ruleId: "spec-missing", severity: "fail", file: "(spec)", line: 3, message: "Missing: tests" },
    { ruleId: "sink-eval", severity: "warn", file: "src/my file#1.ts", line: 4, message: "eval \u001b[31mred\u202e" },
    { ruleId: "todo-comment", severity: "info", file: "b.ts", line: null, message: "note", suppressed: { reason: "tracked" } },
  ],
  filesChecked: 3,
  skipped: [{ file: "big.ts", reason: "larger than 1 MB" }],
};

test("pretty output groups by file, reads top to bottom and is plain by default", () => {
  expect(formatPretty(REPORT)).toBe(`src/my file#1.ts
   4  warn  eval [31mred
            sink-eval
  12  fail  Unfinished code
            Finish it.
            stub-not-implemented

(spec)
  3  fail  Missing: tests
           spec-missing

b.ts
  -  info  note
           ignored: tracked
           todo-comment

Not scanned: big.ts (larger than 1 MB)
The spec check did not finish: model declined

FAIL  2 failed, 1 warning, 1 info in 3 changed files
`);
});

test("long messages wrap to the terminal", () => {
  const finding = { ...REPORT.findings[0], message: "word ".repeat(60).trim() } as Report["findings"][number];
  const lines = formatPretty({ ...REPORT, findings: [finding] }, { width: 60 }).split("\n").slice(0, 8);
  for (const line of lines) expect(line.length).toBeLessThanOrEqual(60);
});

test("when colour is used", () => {
  const tty = { isTTY: true };
  expect([useColor(tty, {}), useColor({}, {}), useColor(tty, { NO_COLOR: "1" }), useColor(tty, { TERM: "dumb" }), useColor({}, { FORCE_COLOR: "1" })]).toEqual([true, false, false, false, true]);
  expect(formatPretty(REPORT, { color: true })).toContain("\u001b[7;31m FAIL \u001b[0m");
});

test("sarif", () => {
  const run = JSON.parse(formatSarif(REPORT, "src/first.ts")).runs[0];
  const at = (i: number) => run.results[i].locations[0].physicalLocation;
  expect(run.results.map((r: { level: string }) => r.level)).toEqual(["error", "error", "warning", "note"]);
  expect([at(0).artifactLocation.uri, at(0).region.startLine]).toEqual(["src/my%20file%231.ts", 12]);
  expect([at(1).artifactLocation.uri, at(1).region.startLine]).toEqual(["src/first.ts", 1]);
  expect(at(3).region.startLine).toBe(1);
  expect(run.results[3].suppressions).toEqual([{ kind: "inSource", justification: "tracked" }]);
  expect(run.invocations[0]).toMatchObject({ executionSuccessful: false, toolExecutionNotifications: [{ level: "error" }] });
  for (const r of run.results) expect(run.tool.driver.rules[r.ruleIndex].id).toBe(r.ruleId);
});

test("sarif fingerprints survive moved lines and tell repeats apart", () => {
  const prints = (...lines: number[]) => {
    const findings = lines.map((line) => ({ ...REPORT.findings[0], line }) as Report["findings"][number]);
    return JSON.parse(formatSarif({ ...REPORT, findings })).runs[0].results.map((r: { partialFingerprints: object }) => JSON.stringify(r.partialFingerprints));
  };
  expect(prints(12, 40)).toEqual(prints(13, 41));
  expect(new Set(prints(12, 40)).size).toBe(2);
});

test("the version matches package.json", () => {
  expect(JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "../../package.json"), "utf8")).version).toBe(VERSION);
});

test("the README lists every rule under its default severity", () => {
  const readme = fs.readFileSync(path.join(import.meta.dirname, "../../README.md"), "utf8");
  for (const [id, rule] of Object.entries(RULES)) {
    const row = readme.split("\n").find((line) => line.startsWith("|") && line.includes(`\`${id}\``));
    expect(row, id).toMatch(new RegExp(`\\| ${rule.severity} \\|$`));
  }
});

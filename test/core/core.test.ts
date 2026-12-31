import { expect, test } from "vitest";
import { exitCode, type Report } from "../../src/core/finding.js";
import { globMatcher } from "../../src/core/glob.js";
import { applyPolicy } from "../../src/core/policy.js";
import { redact } from "../../src/core/secrets.js";
import { config, FAKE } from "../helpers.js";

test("globs", () => {
  const match = globMatcher(["*.min.js", "docs/", "src/**/gen-?.ts", "a.{js,ts}"]);
  expect(["x/y.min.js", "docs/a/b.md", "src/gen-1.ts", "src/a/b/gen-2.ts", "z/a.ts"].map(match)).toEqual(Array(5).fill(true));
  expect(["y.js", "xdocs/a", "src/gen-12.ts", "aXts"].map(match)).toEqual(Array(4).fill(false));
});

const raw = (ruleId: "sink-eval" | "secret-known" | "gate-modified", line = 2) => ({ ruleId, file: "a.ts", line, message: "m" });

test("severity comes from config, and off removes the finding", () => {
  expect(applyPolicy([raw("sink-eval")], config(), () => [])[0]?.severity).toBe("warn");
  expect(applyPolicy([raw("sink-eval")], config({ rules: { "sink-eval": "fail" } }), () => [])[0]?.severity).toBe("fail");
  expect(applyPolicy([raw("sink-eval")], config({ rules: { "sink-eval": "off" } }), () => [])).toEqual([]);
});

test("the gate rule cannot be turned off", () => {
  expect(applyPolicy([raw("gate-modified")], config({ rules: { "gate-modified": "off" } }), () => [])[0]?.severity).toBe("warn");
});

test("suppressions need the right rule and a reason, and stay visible", () => {
  const policy = (comment: string) => applyPolicy([raw("sink-eval")], config(), () => [comment, "eval(x)"])[0];
  expect(policy("// verdict-ignore sink-eval -- trusted input")).toMatchObject({ severity: "info", suppressed: { reason: "trusted input" } });
  expect(policy("/* verdict-ignore sink-html, sink-eval -- ok */")).toMatchObject({ severity: "info", suppressed: { reason: "ok" } });
  expect(policy("// verdict-ignore sink-eval")?.severity).toBe("warn");
  expect(policy("// verdict-ignore sink-html -- wrong rule")?.severity).toBe("warn");
});

test("findings are de-duplicated and sorted by severity", () => {
  const found = applyPolicy([raw("sink-eval", 9), raw("sink-eval", 9), raw("secret-known", 20), raw("sink-eval", 1)], config(), () => undefined);
  expect(found.map((f) => [f.severity, f.line])).toEqual([["fail", 20], ["warn", 1], ["warn", 9]]);
});

test("config errors name the problem", () => {
  expect(() => config({ rules: { nope: "fail" } })).toThrow(/invalid/);
  expect(() => config({ unknown: 1 })).toThrow(/unknown/);
  expect(() => config({ packages: { privateScopes: ["acme"] } })).toThrow(/@scope/);
});

test("exit codes: a failure beats an unfinished check", () => {
  const report = (fail: number, status: "ok" | "error") => ({ summary: { fail, warn: 3, info: 0 }, checks: [{ name: "static", status }] }) as unknown as Report;
  expect([report(0, "ok"), report(0, "error"), report(1, "ok"), report(1, "error")].map(exitCode)).toEqual([0, 2, 1, 1]);
});

test("redact removes secrets and keeps line numbers", () => {
  const key = `-----BEGIN ${"PRIVATE"} KEY-----\nabc123\n-----END ${"PRIVATE"} KEY-----`;
  const text = `a\nk = "${FAKE.aws}"\nAPI_KEY=${FAKE.random}\n${key}\nend`;
  const out = redact(text);
  expect(out).not.toContain(FAKE.aws);
  expect(out).not.toContain(FAKE.random);
  expect(out).not.toContain("abc123");
  expect(out.split("\n")).toHaveLength(text.split("\n").length);
  expect(redact("const a = 1;")).toBe("const a = 1;");
});

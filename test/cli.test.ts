import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { tempDir, tempRepo } from "./helpers.js";

const CLI = path.join(import.meta.dirname, "../src/cli.ts");
const TSX = import.meta.resolve("tsx");

function cli(cwd: string, ...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", TSX, CLI, ...args], { cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** None of these add an import or dependency, so nothing goes to the network. */
describe.concurrent("cli", () => {
  test("0 for a clean change, 1 for a failure", async () => {
    const repo = tempRepo();
    repo.write("a.ts", "export const a = 1;\n");
    const [clean, json] = await Promise.all([cli(repo.root), cli(repo.root, "check", "--static", "--format", "json")]);
    expect([clean.code, clean.stdout]).toEqual([0, "PASS  0 failed, 0 warnings, 0 info · 1 file checked\n"]);
    expect(JSON.parse(json.stdout)).toMatchObject({ schemaVersion: 1, status: "pass", checks: [{ name: "static", status: "ok" }] });
    repo.write("a.ts", "// TODO: implement this\n");
    const failed = await cli(repo.root);
    expect(failed.code).toBe(1);
    expect(failed.stdout).toContain("a.ts:1");
  });

  test("2 for usage, config and environment errors", async () => {
    const repo = tempRepo({ "verdict.config.json": '{ "rules": { "nope": "off" } }' });
    const good = tempRepo();
    const results = await Promise.all([cli(repo.root), cli(good.root, "--bogus"), cli(good.root, "--staged", "--base", "main"), cli(good.root, "--base", "nope"), cli(good.root, "--spec-file", "missing.md"), cli(tempDir())]);
    expect(results.map((r) => r.code)).toEqual([2, 2, 2, 2, 2, 2]);
    expect(results[0]?.stderr).toContain("verdict.config.json is invalid");
    for (const r of results) expect(r.stderr).not.toMatch(/\n\s+at /);
  });

  test("help exits 0, and --output writes a file from a subfolder", async () => {
    const repo = tempRepo({ "sub/x.txt": "x" });
    const [help, out] = await Promise.all([cli(repo.root, "--help"), cli(path.join(repo.root, "sub"), "--format", "json", "--output", "r.json")]);
    expect([help.code, out.code, out.stdout]).toEqual([0, 0, ""]);
    expect(JSON.parse(fs.readFileSync(path.join(repo.root, "sub/r.json"), "utf8")).status).toBe("pass");
  });
});

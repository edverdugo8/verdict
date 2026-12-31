import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { FAKE, tempDir, tempRepo } from "./helpers.js";

const CLI = path.join(import.meta.dirname, "../src/cli.ts");
const TSX = import.meta.resolve("tsx");

/** No keys from the developer's shell, so nothing here can reach a real provider. */
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:ANTHROPIC|OPENAI|OLLAMA|VERDICT)_/.test(name)));

const cli = (cwd: string, ...args: string[]) => cliWithInput("", cwd, ...args);
function cliWithInput(input: string, cwd: string, ...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", TSX, CLI, ...args], { cwd, env });
    child.stdin.end(input);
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
    expect([clean.code, clean.stdout]).toEqual([0, "PASS  no problems in 1 changed file\n"]);
    expect(JSON.parse(json.stdout)).toMatchObject({ schemaVersion: 1, status: "pass", checks: [{ name: "static", status: "ok" }] });
    repo.write("a.ts", "// TODO: implement this\n");
    const failed = await cli(repo.root);
    expect(failed.code).toBe(1);
    expect(failed.stdout).toMatch(/^a\.ts\n {2}1 {2}fail {2}Unfinished code/);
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

  test("--dry-run prints the redacted prompt, needs no key and sends nothing", async () => {
    const repo = tempRepo();
    repo.write("a.ts", `export const k = "${FAKE.aws}";\n`);
    const run = await cli(repo.root, "--spec", "Add a key", "--dry-run");
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("1| Add a key");
    expect(run.stdout).not.toContain(FAKE.aws);
    expect(run.stderr).toContain("nothing was sent. Target: no provider configured");
  });

  test("a missing key does not hide other findings", async () => {
    const repo = tempRepo();
    repo.write("a.ts", "export const a = 1;\n");
    const clean = await cli(repo.root, "--spec", "x");
    expect([clean.code, clean.stdout.includes("ANTHROPIC_API_KEY")]).toEqual([2, true]);
    repo.write("a.ts", "// TODO: implement\n");
    const bad = await cli(repo.root, "--spec", "x");
    expect([bad.code, bad.stdout.includes("stub-not-implemented")]).toEqual([1, true]);
  });

  test("--format sarif, with the readable report on stderr", async () => {
    const repo = tempRepo();
    repo.write("a.ts", "// TODO: implement\n");
    const run = await cli(repo.root, "--format", "sarif", "--output", "out.sarif");
    expect([run.code, run.stdout]).toEqual([1, ""]);
    expect(run.stderr).toContain("FAIL  1 failed");
    expect(JSON.parse(fs.readFileSync(path.join(repo.root, "out.sarif"), "utf8")).runs[0].results).toHaveLength(1);
  });

  test("init needs to be told what to do when nobody can answer", async () => {
    const repo = tempRepo();
    const runs = await Promise.all([cli(repo.root, "init"), cli(repo.root, "init", "--github"), cli(repo.root, "init", "--github", "--print")]);
    expect(runs.map((r) => r.code)).toEqual([2, 2, 0]);
    expect(fs.existsSync(path.join(repo.root, ".github"))).toBe(false);
  });

  test("hooks never exit 2, because Claude Code would take that as a block", async () => {
    const repo = tempRepo({ "verdict.config.json": "{ broken" });
    repo.write("a.ts", "x");
    const payload = JSON.stringify({ session_id: "s", cwd: repo.root });
    const runs = await Promise.all([cliWithInput("not json", repo.root, "hook", "claude-stop"), cliWithInput(payload, repo.root, "hook", "claude-stop"), cliWithInput("", repo.root, "hook", "nope")]);
    expect(runs.map((r) => [r.code, r.stdout])).toEqual([[1, ""], [1, ""], [1, ""]]);
  });
});

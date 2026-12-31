import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { GitRepo } from "../../src/git/repo.js";
import { selfCommand, shellQuote } from "../../src/init/command.js";
import { applyChange, planClaude, planGitHub, planPreCommit } from "../../src/init/plan.js";
import { type Repo, tempDir, tempRepo } from "../helpers.js";

const COMMAND = { preCommit: "verdict", claude: "verdict" };
const read = (repo: Repo, file: string) => fs.readFileSync(path.join(repo.root, file), "utf8");

describe("pre-commit", () => {
  const install = async (repo: Repo, command = COMMAND) => {
    const change = await planPreCommit(await GitRepo.open(repo.root), command);
    applyChange(change);
    return change;
  };

  test("creates an executable hook, and a second run changes nothing", async () => {
    const repo = tempRepo();
    expect((await install(repo)).action).toBe("create");
    const hook = path.join(repo.root, ".git/hooks/pre-commit");
    const text = fs.readFileSync(hook, "utf8");
    expect(text).toMatch(/^#!\/bin\/sh\n# >>> verdict >>>/);
    expect(fs.statSync(hook).mode & 0o111).toBe(0o111);
    expect((await install(repo)).action).toBe("none");
    expect(fs.readFileSync(hook, "utf8")).toBe(text);
  });

  test("keeps an existing hook, runs before it, and updates only its own part", async () => {
    const repo = tempRepo();
    repo.write(".git/hooks/pre-commit", "#!/usr/bin/env bash\nnpm test\nexit 0\n");
    await install(repo);
    await install(repo, { ...COMMAND, preCommit: "other" });
    const text = read(repo, ".git/hooks/pre-commit");
    expect(text).toMatch(/^#!\/usr\/bin\/env bash\n# >>> verdict >>>[\s\S]*other --staged[\s\S]*<<<\nnpm test\nexit 0\n$/);
    expect(text).not.toContain("verdict --staged");
  });

  test("refuses hooks it cannot safely edit", async () => {
    const python = tempRepo();
    python.write(".git/hooks/pre-commit", "#!/usr/bin/env python3\nprint(1)\n");
    await expect(install(python)).rejects.toThrow("not a shell script");
    const shared = tempRepo();
    shared.git("config", "core.hooksPath", tempDir());
    await expect(install(shared)).rejects.toThrow("other repos too");
  });

  test("husky", async () => {
    const repo = tempRepo({ ".husky/pre-commit": "npm test\n" });
    repo.git("config", "core.hooksPath", ".husky/_");
    await install(repo);
    expect(read(repo, ".husky/pre-commit")).toMatch(/^# >>> verdict >>>[\s\S]*<<<\nnpm test\n$/);
  });

  test("a real commit is blocked, then allowed once fixed", async () => {
    const repo = tempRepo();
    // Runs from source, through the same quoting an absolute install uses.
    const cli = [process.execPath, "--import", import.meta.resolve("tsx"), path.join(import.meta.dirname, "../../src/cli.ts")].map(shellQuote).join(" ");
    await install(repo, { ...COMMAND, preCommit: cli });
    const commit = (...args: string[]) => spawnSync("git", ["commit", "-m", "x", ...args], { cwd: repo.root, encoding: "utf8" });
    repo.write("a.ts", "// TODO: implement\n");
    repo.git("add", "a.ts");
    const blocked = commit();
    expect(blocked.status).not.toBe(0);
    expect(blocked.stdout + blocked.stderr).toContain("stub-not-implemented");
    // `-a` makes git use a temporary index, which the hook has to respect.
    repo.write("a.ts", "export const a = 1;\n");
    const allowed = commit("-a");
    expect([allowed.status, repo.git("show", "HEAD:a.ts")]).toEqual([0, "export const a = 1;\n"]);
  });
});

describe("claude", () => {
  const install = async (repo: Repo, command = COMMAND) => {
    const changes = await planClaude(await GitRepo.open(repo.root), command);
    changes.forEach(applyChange);
    return changes.map((c) => c.action);
  };
  const FILE = ".claude/settings.local.json";

  test("adds both hooks, stays out of commits, and is safe to repeat", async () => {
    const repo = tempRepo();
    expect(await install(repo)).toEqual(["create", expect.stringMatching(/create|update/)]);
    const text = read(repo, FILE);
    expect(JSON.parse(text).hooks).toEqual({
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "verdict hook claude-prompt", timeout: 30 }] }],
      Stop: [{ hooks: [{ type: "command", command: "verdict hook claude-stop", timeout: 600 }] }],
    });
    expect(repo.git("status", "--porcelain")).toBe("");
    expect(await install(repo)).toEqual(["none"]);
    expect(read(repo, FILE)).toBe(text);
  });

  test("keeps other settings and hooks, and replaces its own old entry", async () => {
    const mine = { hooks: [{ type: "command", command: "say done" }] };
    const repo = tempRepo({ ".gitignore": ".claude/settings.local.json\n" });
    repo.write(FILE, JSON.stringify({ permissions: { allow: ["Bash(ls)"] }, hooks: { Stop: [mine, { hooks: [{ type: "command", command: "/old/verdict hook claude-stop" }] }], PreToolUse: [{ matcher: "Bash", hooks: [] }] } }));
    expect(await install(repo)).toEqual(["update"]);
    const settings = JSON.parse(read(repo, FILE));
    expect(settings.permissions).toEqual({ allow: ["Bash(ls)"] });
    expect(settings.hooks.PreToolUse).toHaveLength(1);
    expect(settings.hooks.Stop).toEqual([mine, expect.objectContaining({ hooks: [expect.objectContaining({ command: "verdict hook claude-stop" })] })]);
  });

  test("never touches a settings file it cannot read", async () => {
    const repo = tempRepo();
    repo.write(FILE, "{ // comment\n}");
    await expect(install(repo)).rejects.toThrow("nothing was changed");
    expect(read(repo, FILE)).toBe("{ // comment\n}");
  });
});

test("github workflow: created once, never overwritten", async () => {
  const repo = tempRepo();
  const git = await GitRepo.open(repo.root);
  const first = planGitHub(git);
  applyChange(first);
  expect(first.action).toBe("create");
  expect(planGitHub(git).action).toBe("none");
  // Pull request text may only appear as an environment variable, never inside the script.
  const script = first.after.slice(first.after.indexOf("run: |"), first.after.indexOf("# Pull requests from forks"));
  expect(script).not.toContain("${{");
  repo.write(".github/workflows/verdict.yml", "mine");
  applyChange(planGitHub(git));
  expect(read(repo, ".github/workflows/verdict.yml")).toBe("mine");
});

test("how hooks find verdict", () => {
  const root = tempDir();
  const bin = tempDir();
  const script = path.join(bin, "it's cli.js");
  fs.writeFileSync(script, "");
  const absolute = selfCommand(root, script, { PATH: "/usr/bin" });
  expect(execFileSync("sh", ["-c", `printf '%s|' ${absolute.claude}`], { encoding: "utf8" })).toBe(`${process.execPath}|${script}|`);
  fs.symlinkSync(script, path.join(bin, "verdict"));
  expect(selfCommand(root, script, { PATH: bin }).claude).toBe("verdict");
  fs.mkdirSync(path.join(root, "node_modules/.bin"), { recursive: true });
  fs.writeFileSync(path.join(root, "node_modules/.bin/verdict"), "");
  expect(selfCommand(root, script, { PATH: bin }).preCommit).toBe("./node_modules/.bin/verdict");
  const npx = path.join(tempDir(), "_npx");
  fs.mkdirSync(npx);
  fs.writeFileSync(path.join(npx, "cli.js"), "");
  expect(() => selfCommand(tempDir(), path.join(npx, "cli.js"), {})).toThrow("npx");
});

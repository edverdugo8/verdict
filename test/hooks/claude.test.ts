import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { type HookDeps, onPrompt, onStop } from "../../src/hooks/claude.js";
import type { LlmProvider } from "../../src/spec/providers/types.js";
import { FAKE, FakeRegistry, mockProvider, type Repo, tempDir, tempRepo } from "../helpers.js";

const requirement = (status: string) => ({ requirement: "Add a", spec_line: 2, status, explanation: "why", file: null, line: null });
const answer = (status: string) => ({ requirements: [requirement(status)], scope_creep: [], risks: [] });

function session(repo: Repo, provider: LlmProvider | null, id = "s1") {
  const deps: HookDeps = { registry: new FakeRegistry({}), provider: async () => provider };
  return {
    say: (prompt: string) => onPrompt({ session_id: id, cwd: repo.root, prompt, hook_event_name: "UserPromptSubmit" }),
    stop: () => onStop({ session_id: id, cwd: repo.root, hook_event_name: "Stop", stop_hook_active: false }, deps),
  };
}

test("compares the session's changes with all of its prompts", async () => {
  const repo = tempRepo();
  repo.write("before.ts", "// TODO: implement\n"); // Already there, so not Claude's doing.
  const provider = mockProvider(answer("implemented"));
  const { say, stop } = session(repo, provider);
  await say("Add a");
  await say("Actually, call it b");
  repo.write("b.ts", "export const b = 1;\n");
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "claude committed this");
  expect(await stop()).toEqual({ systemMessage: "verdict: no failures\n1 of 1 requirements implemented (mock-model)." });
  const { user } = provider.prompts[0] ?? { user: "" };
  expect(user).toContain("[Message 1]\n2| Add a");
  expect(user).toContain("Actually, call it b");
  expect(user).toContain("=== b.ts (added)");
  expect(user).not.toContain("before.ts");
});

test("blocks twice at most, then lets Claude stop and tells the user", async () => {
  const repo = tempRepo();
  const provider = mockProvider(answer("missing"));
  const { say, stop } = session(repo, provider);
  await say("Add a");
  repo.write("x.ts", "export const x = 1;\n");
  const first = await stop();
  expect(first).toMatchObject({ decision: "block", reason: expect.stringContaining("Missing: Add a") });
  expect(await stop()).toMatchObject({ decision: "block" });
  const third = await stop();
  expect(third?.decision).toBeUndefined();
  expect(third?.systemMessage).toContain("1 problem still there after 2 attempts");
  expect(provider.prompts).toHaveLength(1); // The diff never changed, so only one call was paid for.
});

test("a new prompt resets the limit, but a question without new code costs nothing", async () => {
  const repo = tempRepo();
  const provider = mockProvider(answer("missing"));
  const { say, stop } = session(repo, provider);
  await say("Add a");
  repo.write("x.ts", "export const x = 1;\n");
  await stop();
  await say("What does x do?");
  expect(await stop()).toBeNull();
  await say("Now add a");
  repo.write("x.ts", "export const x = 2;\n");
  expect(await stop()).toMatchObject({ decision: "block" });
  expect(provider.prompts).toHaveLength(2);
});

test("without a key, the free checks still run and the user is told once", async () => {
  const repo = tempRepo();
  const { say, stop } = session(repo, null);
  await say("Add a");
  repo.write("a.ts", "export const a = 1;\n");
  expect((await stop())?.systemMessage).toContain("no API key is set");
  repo.write("a.ts", "export const a = 2;\n");
  expect(await stop()).toBeNull();
  repo.write("a.ts", "// TODO: implement\n");
  expect(await stop()).toMatchObject({ decision: "block", reason: expect.stringContaining("a.ts:1") });
});

test("a failed audit is reported, does not block, and is tried again", async () => {
  const repo = tempRepo();
  const { say, stop } = session(repo, mockProvider(new Error("rate limit reached")));
  await say("Add a");
  repo.write("a.ts", "export const a = 1;\n");
  for (let i = 0; i < 2; i += 1) {
    const output = await stop();
    expect(output?.decision).toBeUndefined();
    expect(output?.systemMessage).toContain("The spec check did not finish: rate limit reached");
  }
});

test("nothing to say: no changes, no repo, or audit turned off", async () => {
  const provider = mockProvider(answer("missing"));
  const repo = tempRepo({ "verdict.config.json": '{ "hook": { "audit": false } }' });
  const { say, stop } = session(repo, provider);
  await say("Hello");
  expect(await stop()).toBeNull();
  repo.write("a.ts", "export const a = 1;\n");
  expect(await stop()).toBeNull();
  expect(provider.prompts).toEqual([]);
  const outside = tempDir();
  await onPrompt({ session_id: "s", cwd: outside, prompt: "x" });
  expect(await onStop({ session_id: "s", cwd: outside }, { registry: new FakeRegistry({}), provider: async () => provider })).toBeNull();
});

test("prompts are stored privately, without secrets, and sessions stay apart", async () => {
  const repo = tempRepo();
  await session(repo, null, "one").say(`Use ${FAKE.github}`);
  await session(repo, null, "../../two").say("Other");
  const dir = path.join(repo.root, ".git/verdict/sessions");
  const files = fs.readdirSync(dir);
  expect(files).toHaveLength(2);
  for (const file of files) {
    expect(fs.statSync(path.join(dir, file)).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(path.join(dir, file), "utf8")).not.toContain(FAKE.github);
  }
  expect(repo.git("status", "--porcelain")).toBe("");
});

test("messages stay under Claude Code's limit", async () => {
  const repo = tempRepo();
  const { say, stop } = session(repo, null);
  await say("Add a");
  for (let i = 0; i < 60; i += 1) repo.write(`${"long-name-".repeat(15)}${i}.ts`, "// TODO: implement\n");
  const output = await stop();
  expect(output?.reason?.length).toBeLessThan(10_000);
  expect(output?.reason).toContain("60 problems");
});

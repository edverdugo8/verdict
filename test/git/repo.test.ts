import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { VerdictError } from "../../src/core/finding.js";
import { type DiffMode, GitRepo } from "../../src/git/repo.js";
import { tempDir, tempRepo } from "../helpers.js";

const changed = async (root: string, mode: DiffMode) => {
  const { files } = await (await GitRepo.open(root)).change(mode);
  return files.map((f) => `${f.status} ${f.path}`).sort();
};

test("each mode sees the right changes, and the index is left alone", async () => {
  const repo = tempRepo({ "a.txt": "a\n", "b.txt": "b\n", ".gitignore": "ignored\n" });
  repo.write("a.txt", "staged\n");
  repo.git("add", "a.txt");
  repo.write("b.txt", "unstaged\n");
  repo.write("sub dir/né w.txt", "new\n");
  repo.write("ignored", "x\n");
  const before = repo.git("status", "--porcelain");
  expect(await changed(repo.root, { kind: "all" })).toEqual(["added sub dir/né w.txt", "modified a.txt", "modified b.txt"]);
  expect(await changed(repo.root, { kind: "staged" })).toEqual(["modified a.txt"]);
  expect(await changed(repo.root, { kind: "unstaged" })).toEqual(["added sub dir/né w.txt", "modified b.txt"]);
  expect(repo.git("status", "--porcelain")).toBe(before);
});

test("staged mode reads the staged content, not the working tree", async () => {
  const repo = tempRepo({ "a.txt": "old\n" });
  repo.write("a.txt", "staged\n");
  repo.git("add", "a.txt");
  repo.write("a.txt", "later\n");
  const { snapshot } = await (await GitRepo.open(repo.root)).change({ kind: "staged" });
  expect(await snapshot.readNew("a.txt")).toBe("staged\n");
  expect(await snapshot.readOld("a.txt")).toBe("old\n");
});

test("base mode compares with the merge base", async () => {
  const repo = tempRepo({ "a.txt": "a\n" });
  repo.git("switch", "-q", "-c", "feature");
  repo.write("mine.txt", "m\n");
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "mine");
  repo.git("switch", "-q", "main");
  repo.write("theirs.txt", "t\n");
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "theirs");
  repo.git("switch", "-q", "feature");
  expect(await changed(repo.root, { kind: "base", ref: "main" })).toEqual(["added mine.txt"]);
  await expect(changed(repo.root, { kind: "base", ref: "nope" })).rejects.toThrow(VerdictError);
  await expect(changed(repo.root, { kind: "base", ref: "--output=x" })).rejects.toThrow("Unknown base");
});

test("file names are never read as patterns", async () => {
  const repo = tempRepo({});
  repo.write("[a].txt", "1\n");
  repo.write(":(glob)x.txt", "2\n");
  expect(await changed(repo.root, { kind: "all" })).toEqual(["added :(glob)x.txt", "added [a].txt"]);
});

test("a repo without commits", async () => {
  const repo = tempRepo(null);
  repo.write("a.txt", "a\n");
  expect(await changed(repo.root, { kind: "all" })).toEqual(["added a.txt"]);
  repo.git("add", "-A");
  expect(await changed(repo.root, { kind: "staged" })).toEqual(["added a.txt"]);
});

test("symlinks are never followed out of the repo", async () => {
  const outside = tempDir();
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
  const repo = tempRepo({});
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(repo.root, "link.txt"));
  fs.symlinkSync(outside, path.join(repo.root, "dir"));
  const { snapshot } = await (await GitRepo.open(repo.root)).change({ kind: "all" });
  expect(await snapshot.readNew("link.txt")).toBeNull();
  expect(await snapshot.readNew("dir/secret.txt")).toBeNull();
});

test("outside a git repo", async () => {
  await expect(GitRepo.open(tempDir())).rejects.toThrow(VerdictError);
});

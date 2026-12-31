import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VerdictError } from "../core/finding.js";
import { type DiffFile, parseDiff } from "./parse-diff.js";

export type DiffMode =
  /** Everything since the last commit, including new files. */
  | { kind: "all" }
  | { kind: "staged" }
  | { kind: "unstaged" }
  /** Everything since this branch left `ref`, including uncommitted work. */
  | { kind: "base"; ref: string }
  /** Everything that differs from an earlier `snapshotTree`, committed or not. */
  | { kind: "tree"; tree: string };

/** The files on both sides of a change. */
export interface Snapshot {
  readNew(file: string): Promise<string | null>;
  readOld(file: string): Promise<string | null>;
  /** Every file in the new version, ignored files excluded. */
  list(): Promise<string[]>;
}

export interface Change {
  files: DiffFile[];
  snapshot: Snapshot;
}

const DIFF_ARGS = [
  "-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--find-renames",
  "--unified=3", "--inter-hunk-context=0", "--ignore-submodules=all", "--src-prefix=a/", "--dst-prefix=b/",
];

function run(cwd: string, args: string[], options: { env?: NodeJS.ProcessEnv; input?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      args,
      { cwd, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", ...options.env }, maxBuffer: 256 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return reject(new VerdictError("git was not found. Install it and make sure it is on your PATH."));
        }
        reject(new VerdictError(`git ${args.find((a) => /^[a-z]/.test(a) && !a.includes("=")) ?? ""} failed: ${(stderr || error.message).trim()}`));
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input ?? "");
  });
}

export class GitRepo {
  private constructor(readonly root: string) {}

  static async open(cwd: string): Promise<GitRepo> {
    if (!fs.existsSync(cwd)) throw new VerdictError(`Folder not found: ${cwd}`);
    return new GitRepo((await run(cwd, ["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, ""));
  }

  /** Like `open`, but null when the folder is not in a git repo. */
  static async find(cwd: string): Promise<GitRepo | null> {
    try {
      return await GitRepo.open(cwd);
    } catch (error) {
      if (/not a git repository|must be run in a work tree/.test((error as Error).message)) return null;
      throw error;
    }
  }

  /** Absolute path of something inside the git folder. Follows worktrees and core.hooksPath. */
  async gitPath(name: string): Promise<string> {
    return path.resolve(this.root, (await run(this.root, ["rev-parse", "--git-path", name])).replace(/\r?\n$/, ""));
  }

  /** The git folder shared by all worktrees. */
  async commonDir(): Promise<string> {
    return path.resolve(this.root, (await run(this.root, ["rev-parse", "--git-common-dir"])).replace(/\r?\n$/, ""));
  }

  async isIgnored(file: string): Promise<boolean> {
    return run(this.root, ["check-ignore", "--quiet", "--no-index", file]).then(
      () => true,
      () => false,
    );
  }

  async hasObject(id: string): Promise<boolean> {
    return run(this.root, ["cat-file", "-e", id]).then(
      () => true,
      () => false,
    );
  }

  /** Records the working folder, new files included, as a git tree. Changes neither the index nor any branch. */
  async snapshotTree(): Promise<string> {
    return this.withIndexCopy(async (env) => {
      await run(this.root, ["add", "--all"], { env });
      return (await run(this.root, ["write-tree"], { env })).trim();
    });
  }

  async change(mode: DiffMode): Promise<Change> {
    const base = await this.baseOf(mode);
    const text =
      mode.kind === "staged"
        ? await run(this.root, [...DIFF_ARGS, "--cached", base, "--"])
        : await this.withUntracked((env) => run(this.root, [...DIFF_ARGS, ...(base ? [base] : []), "--"], { env }));
    return { files: parseDiff(text), snapshot: this.snapshot(mode, base) };
  }

  /** The old side when there are no commits yet. */
  private async emptyTree(): Promise<string> {
    return (await run(this.root, ["hash-object", "-w", "-t", "tree", "--stdin"])).trim();
  }

  private resolve(ref: string): Promise<string | null> {
    return run(this.root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]).then(
      (s) => s.trim(),
      () => null,
    );
  }

  /** The old side as a commit or tree. Empty string means "the index". */
  private async baseOf(mode: DiffMode): Promise<string> {
    if (mode.kind === "unstaged") return "";
    if (mode.kind === "tree") return mode.tree;
    const head = await this.resolve("HEAD");
    if (mode.kind !== "base") return head ?? this.emptyTree();
    const target = await this.resolve(mode.ref);
    if (!target) throw new VerdictError(`Unknown base "${mode.ref}". In CI, fetch the full history first (fetch-depth: 0).`);
    if (!head) throw new VerdictError("This repo has no commits yet, so there is nothing to compare with a base.");
    return run(this.root, ["merge-base", target, head]).then(
      (s) => s.trim(),
      () => {
        throw new VerdictError(`"${mode.ref}" and HEAD share no history. In CI, fetch the full history first (fetch-depth: 0).`);
      },
    );
  }

  /** Runs `fn` with a copy of the index in which untracked files are marked as new. The real index is untouched. */
  private async withUntracked<T>(fn: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
    const untracked = await run(this.root, ["ls-files", "--others", "--exclude-standard", "-z"]);
    if (untracked === "") return fn({});
    // Nested repositories are listed with a trailing slash; they are not part of this change.
    const input = untracked.split("\0").filter((f) => f !== "" && !f.endsWith("/")).join("\0");
    if (input === "") return fn({});
    return this.withIndexCopy(async (env) => {
      await run(this.root, ["--literal-pathspecs", "add", "--intent-to-add", "--pathspec-from-file=-", "--pathspec-file-nul"], { env, input });
      return fn(env);
    });
  }

  private async withIndexCopy<T>(fn: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-index-"));
    try {
      const index = await this.gitPath("index");
      const copy = path.join(dir, "index");
      if (fs.existsSync(index)) fs.copyFileSync(index, copy);
      return await fn({ GIT_INDEX_FILE: copy });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  private snapshot(mode: DiffMode, base: string): Snapshot {
    const show = (spec: string) => run(this.root, ["show", "--no-textconv", spec]).catch(() => null);
    let list: Promise<string[]> | undefined;
    return {
      readNew: async (file) => (mode.kind === "staged" ? show(`:${file}`) : this.readWorking(file)),
      readOld: (file) => show(`${base}:${file}`),
      list: () => {
        const extra = mode.kind === "staged" ? [] : ["--others", "--exclude-standard"];
        list ??= run(this.root, ["ls-files", "--cached", ...extra, "-z"]).then((s) => s.split("\0").filter(Boolean));
        return list;
      },
    };
  }

  /** Reads a working-tree file. Symlinks are not followed, so a diff cannot point the scan outside the repo. */
  private async readWorking(file: string): Promise<string | null> {
    try {
      const full = path.join(this.root, file);
      const real = await fs.promises.realpath(path.dirname(full));
      const root = await fs.promises.realpath(this.root);
      if (real !== root && !real.startsWith(root + path.sep)) return null;
      if (!(await fs.promises.lstat(full)).isFile()) return null;
      return await fs.promises.readFile(full, "utf8");
    } catch {
      return null;
    }
  }
}

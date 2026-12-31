import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { writeAtomic } from "../core/atomic.js";
import { VerdictError } from "../core/finding.js";
import type { GitRepo } from "../git/repo.js";
import type { SelfCommand } from "./command.js";
import { workflow } from "./workflow.js";

export interface FileChange {
  file: string;
  action: "create" | "update" | "none";
  after: string;
  /** The part worth showing to the user. */
  preview: string;
  executable?: boolean;
  note?: string;
}

const START = "# >>> verdict >>>";
const END = "# <<< verdict <<<";

function read(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new VerdictError(`Could not read ${file}: ${(error as Error).message}`);
  }
}

function change(file: string, before: string | null, after: string, preview: string, extra: Pick<FileChange, "executable" | "note"> = {}): FileChange {
  return { file, action: before === null ? "create" : before === after ? "none" : "update", after, preview, ...extra };
}

export async function planPreCommit(repo: GitRepo, command: SelfCommand): Promise<FileChange> {
  let dir = await repo.gitPath("hooks");
  // Husky points git at its own folder and keeps the user's hooks one level up.
  const husky = path.basename(dir) === "_" && path.basename(path.dirname(dir)) === ".husky";
  if (husky) dir = path.dirname(dir);
  const inside = [repo.root, await repo.gitPath(""), await repo.commonDir()].some((base) => dir.startsWith(path.resolve(base) + path.sep));
  if (!inside) throw new VerdictError(`Git hooks for this repo live in a shared folder (${dir}), so a hook there would run for other repos too. Add \`${command.preCommit} --staged\` to it yourself if you want that.`);

  const file = path.join(dir, "pre-commit");
  const before = read(file);
  const block = `${START}\n# Checks staged changes. Skip once with: git commit --no-verify\n${command.preCommit} --staged || exit $?\n${END}\n`;
  if (before === null || before.trim() === "") return change(file, before, `${husky ? "" : "#!/bin/sh\n"}${block}`, block, { executable: true });
  const start = before.indexOf(START);
  const end = before.indexOf(END);
  if (start !== -1 && end > start) {
    return change(file, before, before.slice(0, start) + block + before.slice(end + END.length).replace(/^\n/, ""), block, { executable: true });
  }
  const shebang = /^#!.*\n?/.exec(before)?.[0] ?? "";
  if (shebang && !/\b(?:sh|bash|zsh|dash|ksh)\b/.test(shebang)) {
    throw new VerdictError(`${file} is not a shell script. Add this to it yourself: ${command.preCommit} --staged`);
  }
  // First, because an existing hook may end with `exec` or `exit`.
  const head = shebang && !shebang.endsWith("\n") ? `${shebang}\n` : shebang;
  return change(file, before, head + block + before.slice(shebang.length), block, { executable: true, note: "Runs before your existing hook." });
}

const HookGroups = z.array(z.looseObject({ hooks: z.array(z.looseObject({ command: z.unknown().optional() })).optional() }));
const Settings = z.looseObject({ hooks: z.record(z.string(), z.unknown()).optional() });
const OURS = /\bhook claude-(?:prompt|stop)\b/;

export async function planClaude(repo: GitRepo, command: SelfCommand): Promise<FileChange[]> {
  const file = path.join(repo.root, ".claude/settings.local.json");
  const before = read(file);
  let settings: z.infer<typeof Settings> = {};
  if (before !== null && before.trim() !== "") {
    try {
      settings = Settings.parse(JSON.parse(before));
    } catch {
      throw new VerdictError(`${file} is not valid settings JSON. Fix it first; nothing was changed.`);
    }
  }
  const ours = {
    UserPromptSubmit: { hooks: [{ type: "command", command: `${command.claude} hook claude-prompt`, timeout: 30 }] },
    Stop: { hooks: [{ type: "command", command: `${command.claude} hook claude-stop`, timeout: 600 }] },
  };
  const hooks: Record<string, unknown> = { ...settings.hooks };
  for (const [event, group] of Object.entries(ours)) {
    const current = HookGroups.safeParse(hooks[event] ?? []);
    if (!current.success) throw new VerdictError(`${file} has an unexpected "hooks.${event}" value. Nothing was changed.`);
    const others = current.data
      .map((g) => (g.hooks?.some((h) => OURS.test(String(h.command))) ? { ...g, hooks: g.hooks.filter((h) => !OURS.test(String(h.command))) } : g))
      .filter((g) => g.hooks === undefined || g.hooks.length > 0);
    hooks[event] = [...others, group];
  }
  const after = `${JSON.stringify({ ...settings, hooks }, null, 2)}\n`;
  const same = before !== null && JSON.stringify(settings) === JSON.stringify({ ...settings, hooks });
  const changes = [change(file, before, same ? before : after, `${JSON.stringify({ hooks: ours }, null, 2)}\n`, { note: "Personal settings for this project. Restart Claude Code to load them." })];

  // Claude Code ignores this file when it creates it. Nobody has done that if we are first.
  if (!(await repo.isIgnored(".claude/settings.local.json"))) {
    const exclude = await repo.gitPath("info/exclude");
    const text = read(exclude);
    const line = "/.claude/settings.local.json\n";
    changes.push(change(exclude, text, `${text ?? ""}${text && !text.endsWith("\n") ? "\n" : ""}${line}`, line, { note: "Keeps the personal settings out of commits." }));
  }
  return changes;
}

export function planGitHub(repo: GitRepo): FileChange {
  const file = path.join(repo.root, ".github/workflows/verdict.yml");
  const before = read(file);
  const after = workflow();
  if (before !== null && before !== after) return { file, action: "none", after: before, preview: "", note: "Already exists with different content, so it was left alone." };
  return change(file, before, after, after, { note: "Needs verdict-gate on npm. Add an ANTHROPIC_API_KEY repository secret to turn on the spec audit." });
}

export function applyChange(c: FileChange): void {
  if (c.action === "none") {
    if (c.executable) fs.chmodSync(c.file, 0o755);
    return;
  }
  // Follow a symlinked file rather than replacing the link.
  const target = fs.existsSync(c.file) ? fs.realpathSync(c.file) : c.file;
  const mode = c.executable ? 0o755 : fs.existsSync(target) ? fs.statSync(target).mode & 0o777 : undefined;
  writeAtomic(target, c.after, mode);
}

import path from "node:path";
import { createInterface } from "node:readline/promises";
import { VerdictError } from "../core/finding.js";
import { GitRepo } from "../git/repo.js";
import { selfCommand } from "./command.js";
import { applyChange, type FileChange, planClaude, planGitHub, planPreCommit } from "./plan.js";

export interface InitOptions {
  preCommit?: true;
  claude?: true;
  github?: true;
  print?: true;
  yes?: true;
}

export async function runInit(options: InitOptions, script: string): Promise<void> {
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
  const chosen = options.preCommit || options.claude || options.github;
  if (!chosen && !interactive) throw new VerdictError("Say what to set up: --pre-commit, --claude or --github.");
  if (!options.yes && !options.print && !interactive) throw new VerdictError("Nobody is here to confirm. Add --yes to make the changes, or --print to see them.");

  const repo = await GitRepo.open(process.cwd());
  const terminal = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  const ask = async (question: string) => /^y(?:es)?$/i.test((await terminal?.question(`${question} [y/N] `))?.trim() ?? "");
  try {
    const want = chosen
      ? options
      : {
          preCommit: await ask("Check staged changes before each commit?"),
          claude: await ask("Make Claude Code verify its changes before it finishes? With an API key, this costs one LLM call per turn that changes code."),
          github: await ask("Add a GitHub Actions workflow for pull requests?"),
        };
    const needsCommand = want.preCommit || want.claude;
    const command = needsCommand ? selfCommand(repo.root, script) : null;
    const changes: FileChange[] = [
      ...(want.preCommit && command ? [await planPreCommit(repo, command)] : []),
      ...(want.claude && command ? await planClaude(repo, command) : []),
      ...(want.github ? [planGitHub(repo)] : []),
    ];
    for (const c of changes) process.stdout.write(`${show(c, repo.root)}\n`);
    const pending = changes.filter((c) => c.action !== "none");
    if (options.print || changes.length === 0) return;
    if (pending.length === 0) {
      changes.forEach(applyChange);
      process.stdout.write("Everything is already set up.\n");
      return;
    }
    if (!options.yes && !(await ask(`Make ${pending.length === 1 ? "this change" : `these ${pending.length} changes`}?`))) {
      process.stdout.write("Nothing was changed.\n");
      return;
    }
    changes.forEach(applyChange);
    process.stdout.write(`Done. ${pending.length === 1 ? "1 file" : `${pending.length} files`} written.\n`);
  } finally {
    terminal?.close();
  }
}

function show(c: FileChange, root: string): string {
  const relative = path.relative(root, c.file);
  const name = relative.startsWith("..") ? c.file : relative;
  const head = { create: `Create ${name}`, update: `Update ${name}, adding:`, none: `No change to ${name}` }[c.action];
  const body = c.action === "none" ? "" : c.preview.trimEnd().replace(/^(?=.)/gm, "    ");
  return [head, ...(body ? [body] : []), ...(c.note ? [`  ${c.note}`] : []), ""].join("\n");
}

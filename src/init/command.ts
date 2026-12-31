import fs from "node:fs";
import path from "node:path";
import { VerdictError } from "../core/finding.js";

/** How the installed hooks start verdict, as shell text for each place it runs from. */
export interface SelfCommand {
  /** Runs in the repo root. */
  preCommit: string;
  /** May run in any folder of the project. */
  claude: string;
}

export const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** Prefers the project's own copy, then a global install, then this exact file. */
export function selfCommand(root: string, script: string, env: NodeJS.ProcessEnv = process.env): SelfCommand {
  if (fs.existsSync(path.join(root, "node_modules/.bin/verdict"))) {
    return { preCommit: "./node_modules/.bin/verdict", claude: '"$CLAUDE_PROJECT_DIR"/node_modules/.bin/verdict' };
  }
  const self = fs.realpathSync(script);
  if (/[\\/]_npx[\\/]/.test(self)) throw new VerdictError("npx runs a temporary copy, which hooks cannot rely on. Install it first: npm install --save-dev verdict-gate");
  if (self.endsWith(".ts")) throw new VerdictError("Run the built version (npm run build) to install hooks.");
  for (const dir of (env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    try {
      if (fs.realpathSync(path.join(dir, "verdict")) === self) return { preCommit: "verdict", claude: "verdict" };
    } catch {
      // Not in this folder.
    }
  }
  const full = `${shellQuote(process.execPath)} ${shellQuote(self)}`;
  return { preCommit: full, claude: full };
}

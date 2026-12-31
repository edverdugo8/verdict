import { CONFIG_FILE } from "../core/config.js";
import type { RawFinding } from "../core/finding.js";
import type { DiffFile } from "../git/parse-diff.js";
import type { SourceFile } from "../source/file.js";
import { checkSecrets } from "./secrets.js";
import { checkShortcuts } from "./shortcuts.js";
import { checkSinks } from "./sinks.js";

export function checkStatic(sources: readonly SourceFile[]): RawFinding[] {
  return sources.flatMap((file) => [...checkSecrets(file), ...checkShortcuts(file), ...checkSinks(file)]);
}

/** Flags changes that touch the gate itself, so an agent cannot loosen it unnoticed. */
export function checkGate(files: readonly DiffFile[]): RawFinding[] {
  const findings: RawFinding[] = [];
  for (const file of files) {
    if (file.path === CONFIG_FILE || file.oldPath === CONFIG_FILE) {
      findings.push({ ruleId: "gate-modified", file: file.path, line: null, message: "This change edits verdict's configuration", hint: "Check that no rule was loosened to make the change pass." });
    } else if (/(?:^|\/)\.(?:claude\/settings[^/]*\.json|github\/workflows\/[^/]+|husky\/[^/]+)$/.test(file.path)) {
      if (file.hunks.some((h) => h.lines.some((l) => l.type === "del" && /\bverdict\b/.test(l.text)))) {
        findings.push({ ruleId: "gate-modified", file: file.path, line: null, message: "This change removes or edits a line that runs verdict" });
      }
    }
  }
  return findings;
}

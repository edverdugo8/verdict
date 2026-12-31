import type { RawFinding } from "../core/finding.js";
import { findSecrets, mask } from "../core/secrets.js";
import type { SourceFile } from "../source/file.js";

const CONFIG_FILE = /(?:^|\/)\.env[^/]*$|\.(?:env|ya?ml|toml|ini|cfg|conf|properties|npmrc|pypirc)$/i;

export function checkSecrets(file: SourceFile): RawFinding[] {
  const findings: RawFinding[] = [];
  for (const m of findSecrets(file.text, { config: CONFIG_FILE.test(file.path) })) {
    const line = file.addedIn(m.start, m.end);
    if (line === null) continue;
    findings.push(
      m.confidence === "known"
        ? {
            ruleId: "secret-known",
            file: file.path,
            line,
            message: `Hardcoded ${m.kind} (${mask(m.value)})`,
            hint: "Load it from the environment. If it was ever shared or committed, revoke it.",
          }
        : { ruleId: "secret-suspected", file: file.path, line, message: `Possible hardcoded ${m.kind} (${mask(m.value)})` },
    );
  }
  return findings;
}

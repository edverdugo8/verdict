import { createHash } from "node:crypto";
import { type Finding, NO_FILE, type Report, RULE_IDS, RULES, type Severity } from "../core/finding.js";
import { VERSION } from "../version.js";
import { printable } from "./pretty.js";

const LEVEL: Record<Severity, "error" | "warning" | "note"> = { fail: "error", warn: "warning", info: "note" };

/**
 * SARIF 2.1.0 for GitHub code scanning. `fallbackFile` stands in for findings about a spec that is
 * not a file in the repo, because GitHub drops results without a real location.
 */
export function formatSarif(report: Report, fallbackFile = "README.md"): string {
  const seen = new Map<string, number>();
  const result = (f: Finding) => {
    const identity = JSON.stringify([f.ruleId, f.file, f.message]);
    const nth = seen.get(identity) ?? 0;
    seen.set(identity, nth + 1);
    const uri = (f.file === NO_FILE ? fallbackFile : f.file).split("/").map(encodeURIComponent).join("/");
    return {
      ruleId: f.ruleId,
      ruleIndex: RULE_IDS.indexOf(f.ruleId),
      level: LEVEL[f.severity],
      message: { text: printable(f.hint ? `${f.message}\n${f.hint}` : f.message) },
      locations: [{ physicalLocation: { artifactLocation: { uri, uriBaseId: "%SRCROOT%" }, region: { startLine: f.file === NO_FILE ? 1 : (f.line ?? 1) } } }],
      // No line number: the same problem keeps its identity when code above it moves.
      partialFingerprints: { "verdict/v1": createHash("sha256").update(`${identity}#${nth}`).digest("hex").slice(0, 32) },
      ...(f.suppressed ? { suppressions: [{ kind: "inSource", justification: printable(f.suppressed.reason) }] } : {}),
    };
  };
  const unfinished = report.checks.filter((c) => c.status === "error");
  const log = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "verdict",
            semanticVersion: VERSION,
            rules: RULE_IDS.map((id) => ({ id, shortDescription: { text: RULES[id].title }, defaultConfiguration: { level: LEVEL[RULES[id].severity] } })),
          },
        },
        invocations: [
          {
            executionSuccessful: unfinished.length === 0,
            ...(unfinished.length > 0 ? { toolExecutionNotifications: unfinished.map((c) => ({ level: "error", message: { text: printable(`The ${c.name} check did not finish: ${c.detail ?? "unknown error"}`) } })) } : {}),
          },
        ],
        results: report.findings.map(result),
      },
    ],
  };
  return `${JSON.stringify(log, null, 2)}\n`;
}

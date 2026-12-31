import type { Config } from "./config.js";
import { type Finding, type RawFinding, RULES, type Severity } from "./finding.js";

const IGNORE = /(?:\/\/|\/\*|#|<!--|--)\s*verdict-ignore\s+([a-z][a-z-]*(?:\s*,\s*[a-z][a-z-]*)*)\s+--\s+(\S.*)/;
const ORDER: Record<Severity, number> = { fail: 0, warn: 1, info: 2 };

/** Finds a `verdict-ignore <rule> -- reason` comment on the line itself or the line above. */
function suppression(lines: readonly string[], line: number, ruleId: string): string | null {
  for (const text of [lines[line - 1], lines[line - 2]]) {
    const match = text === undefined ? null : IGNORE.exec(text);
    if (match?.[1]?.split(",").some((r) => r.trim() === ruleId)) {
      return (match[2] ?? "").replace(/\s*(?:\*\/\}?|-->)\s*$/, "").trim();
    }
  }
  return null;
}

/** Turns raw findings into final ones: severity from config, suppressions, de-duplication, order. */
export function applyPolicy(
  raw: readonly RawFinding[],
  config: Config,
  linesOf: (file: string) => readonly string[] | undefined,
): Finding[] {
  const seen = new Set<string>();
  const findings: Finding[] = [];
  for (const item of raw) {
    let severity = config.rules[item.ruleId] ?? RULES[item.ruleId].severity;
    // The change under review must not be able to hide that it weakened the gate.
    if (item.ruleId === "gate-modified" && (severity === "off" || severity === "info")) severity = "warn";
    if (severity === "off") continue;
    const key = JSON.stringify([item.ruleId, item.file, item.line, item.message]);
    if (seen.has(key)) continue;
    seen.add(key);
    const lines = item.line === null ? undefined : linesOf(item.file);
    const reason =
      lines && item.line !== null && item.ruleId !== "gate-modified"
        ? suppression(lines, item.line, item.ruleId)
        : null;
    findings.push(reason === null ? { ...item, severity } : { ...item, severity: "info", suppressed: { reason } });
  }
  return findings.sort(
    (a, b) =>
      ORDER[a.severity] - ORDER[b.severity] ||
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
      (a.line ?? 0) - (b.line ?? 0),
  );
}

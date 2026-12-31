export type Severity = "fail" | "warn" | "info";
export type CheckName = "packages" | "static" | "spec";

interface RuleDef {
  severity: Severity;
  title: string;
}

/** Every rule, with its default ("balanced") severity. Config can override these. */
export const RULES = {
  "package-not-found": { severity: "fail", title: "Package does not exist on the registry" },
  "package-slopsquat": { severity: "warn", title: "Package looks like a possible slopsquat" },
  "package-no-repository": { severity: "info", title: "Package has no source repository link" },
  "package-unknown-import": { severity: "warn", title: "Import matches no declared or known package" },
  "package-unrequested": { severity: "warn", title: "New dependency was not mentioned in the spec" },
  "package-unverified": { severity: "warn", title: "Package could not be verified" },
  "manifest-invalid": { severity: "warn", title: "Dependency manifest could not be parsed" },
  "secret-known": { severity: "fail", title: "Hardcoded secret with a known format" },
  "secret-suspected": { severity: "warn", title: "String that looks like a secret" },
  "stub-not-implemented": { severity: "fail", title: "Unimplemented stub" },
  "stub-empty-function": { severity: "warn", title: "Function with an empty body" },
  "todo-comment": { severity: "warn", title: "TODO left in the code" },
  "placeholder-comment": { severity: "warn", title: "Comment admits the code is a placeholder" },
  "mock-data": { severity: "warn", title: "Mock data outside of tests" },
  "empty-catch": { severity: "warn", title: "Error is silently swallowed" },
  "check-disabled": { severity: "warn", title: "Linter or type checker is disabled" },
  "sink-eval": { severity: "warn", title: "Dynamic code execution" },
  "sink-shell": { severity: "warn", title: "Shell command built from dynamic input" },
  "sink-html": { severity: "warn", title: "Unescaped HTML injection point" },
  "spec-missing": { severity: "fail", title: "Requirement was not implemented" },
  "spec-partial": { severity: "warn", title: "Requirement is only partly implemented" },
  "spec-unverified": { severity: "info", title: "Requirement or claim that could not be checked against the diff" },
  "spec-unclear": { severity: "warn", title: "No concrete requirements found in the spec" },
  "spec-scope-creep": { severity: "warn", title: "Change that the spec did not ask for" },
  "spec-risk": { severity: "warn", title: "Likely bug in the change" },
  "spec-risk-unsure": { severity: "info", title: "Possible bug in the change" },
  "gate-modified": { severity: "warn", title: "Change touches verdict's own configuration" },
} as const satisfies Record<string, RuleDef>;

export type RuleId = keyof typeof RULES;
export const RULE_IDS = Object.keys(RULES) as [RuleId, ...RuleId[]];

/** Stands in for a file when a finding is about a spec that is not a file in the repo. */
export const NO_FILE = "(spec)";

/** What a check returns. Severity is decided later, by policy. */
export interface RawFinding {
  ruleId: RuleId;
  file: string;
  /** 1-based line in the new version of the file, or null for the whole file. */
  line: number | null;
  message: string;
  hint?: string;
}

export interface Finding extends RawFinding {
  severity: Severity;
  suppressed?: { reason: string };
}

export interface CheckStatus {
  name: CheckName;
  status: "ok" | "error";
  detail?: string;
}

export interface Report {
  schemaVersion: 1;
  status: "pass" | "warn" | "fail" | "error";
  summary: Record<Severity, number>;
  checks: CheckStatus[];
  findings: Finding[];
  filesChecked: number;
  /** Files that were not scanned, and why. */
  skipped: { file: string; reason: string }[];
}

/** 1 beats 2: a real failure is reported even when another check could not finish. */
export function exitCode(report: Report): 0 | 1 | 2 {
  if (report.summary.fail > 0) return 1;
  return report.checks.some((c) => c.status === "error") ? 2 : 0;
}

/** A problem with the setup or environment. The CLI prints the message and exits 2. */
export class VerdictError extends Error {
  override name = "VerdictError";
}

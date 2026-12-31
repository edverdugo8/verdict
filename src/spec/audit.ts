import path from "node:path/posix";
import { z } from "zod";
import { NO_FILE, type RawFinding, type RuleId } from "../core/finding.js";
import type { DiffFile } from "../git/parse-diff.js";
import { buildPrompt } from "./prompt.js";
import type { LlmProvider } from "./providers/types.js";
import { type Audit, AuditSchema } from "./schema.js";

export interface AuditInput {
  provider: LlmProvider;
  spec: string;
  /** Path of the spec file relative to the repo, when there is one. */
  specFile?: string;
  files: readonly DiffFile[];
  isLeftOut: (path: string) => string | null;
  maxInputTokens: number;
}

export interface AuditOutcome {
  findings: RawFinding[];
  detail: string;
  omitted: { file: string; reason: string }[];
}

/** Throws whenever the audit did not fully happen. A missing answer must never look like a clean one. */
export async function auditSpec(input: AuditInput): Promise<AuditOutcome> {
  if (input.files.length === 0) {
    throw new Error("there are no changes to compare with the spec. Use --base <ref> to include commits");
  }
  const prompt = buildPrompt(input.spec, input.files, input.isLeftOut);
  if (prompt.estimatedTokens > input.maxInputTokens) {
    throw new Error(
      `the change is too large to audit: about ${prompt.estimatedTokens.toLocaleString("en-US")} tokens, limit ${input.maxInputTokens.toLocaleString("en-US")}. Audit a smaller change, ignore files, or raise spec.maxInputTokens`,
    );
  }
  const answer = await input.provider.audit(prompt);
  let value: unknown;
  try {
    value = JSON.parse(answer.text);
  } catch {
    throw new Error(`${answer.model} did not return valid JSON`);
  }
  const parsed = AuditSchema.safeParse(value);
  if (!parsed.success) throw new Error(`${answer.model} returned an answer in the wrong shape: ${z.prettifyError(parsed.error).split("\n").slice(0, 2).join(" ")}`);

  const met = parsed.data.requirements.filter((r) => r.status === "implemented").length;
  const usage = answer.inputTokens === undefined ? "" : `, ${answer.inputTokens.toLocaleString("en-US")} tokens in, ${(answer.outputTokens ?? 0).toLocaleString("en-US")} out`;
  return {
    findings: toFindings(parsed.data, input),
    detail: `${met} of ${parsed.data.requirements.length} requirements implemented (${answer.model}${usage})`,
    omitted: prompt.omitted,
  };
}

const RULE_OF: Record<Exclude<Audit["requirements"][number]["status"], "implemented">, RuleId> = {
  missing: "spec-missing",
  partial: "spec-partial",
  cannot_tell: "spec-unverified",
};
const LABEL = { missing: "Missing", partial: "Partly done", cannot_tell: "Could not check" } as const;

/** Converts the answer to findings, trusting none of its locations. */
export function toFindings(audit: Audit, input: Pick<AuditInput, "files" | "spec" | "specFile">): RawFinding[] {
  const specName = input.specFile ?? NO_FILE;
  const specLines = input.spec.trimEnd().split("\n").length;
  const byPath = new Map(input.files.map((f) => [f.path, f]));

  /** A place in the diff, or null when the model named a file that is not part of the change. */
  const locate = (name: string | null, line: number | null): { file: string; line: number | null } | null => {
    if (name === null) return null;
    const clean = path.normalize(name.trim());
    const file = byPath.get(name) ?? byPath.get(clean) ?? byPath.get(clean.replace(/^[ab]\//, ""));
    if (!file) return null;
    const shown = line !== null && file.hunks.some((h) => h.lines.some((l) => l.newLine === line));
    return { file: file.path, line: shown ? line : null };
  };
  const inSpec = (line: number | null) => ({ file: specName, line: line !== null && Number.isInteger(line) && line >= 1 && line <= specLines ? line : null });

  const findings: RawFinding[] = [];
  if (audit.requirements.length === 0) {
    findings.push({ ruleId: "spec-unclear", ...inSpec(null), message: "The model found no concrete requirements in the spec, so nothing was compared" });
  }
  for (const r of audit.requirements) {
    if (r.status === "implemented") continue;
    findings.push({ ruleId: RULE_OF[r.status], ...(locate(r.file, r.line) ?? inSpec(r.spec_line)), message: `${LABEL[r.status]}: ${tidy(r.requirement)}`, hint: tidy(r.explanation) });
  }
  const claims = [
    ...audit.scope_creep.map((c) => ({ ...c, ruleId: "spec-scope-creep" as const, label: "Not requested" })),
    ...audit.risks.map((c) => ({ ...c, ruleId: c.confidence === "high" ? ("spec-risk" as const) : ("spec-risk-unsure" as const), label: "Possible bug" })),
  ];
  for (const c of claims) {
    const place = locate(c.file, c.line);
    findings.push(
      place
        ? { ruleId: c.ruleId, ...place, message: `${c.label}: ${tidy(c.explanation)}` }
        : { ruleId: "spec-unverified", ...inSpec(null), message: `${c.label}, but in a file that is not part of this change (${tidy(c.file, 100)}): ${tidy(c.explanation)}` },
    );
  }
  return findings;
}

function tidy(text: string, max = 600): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

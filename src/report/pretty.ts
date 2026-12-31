import type { Report } from "../core/finding.js";

const LABEL = { fail: "FAIL", warn: "WARN", info: "INFO" } as const;

/** Removes control characters, so text from a diff cannot drive the terminal. */
export function printable(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
}

export function formatPretty(report: Report): string {
  const out: string[] = [];
  for (const f of report.findings) {
    out.push(`${LABEL[f.severity]}  ${f.file}${f.line === null ? "" : `:${f.line}`}  ${f.message}  [${f.ruleId}]`);
    if (f.suppressed) out.push(`      ignored: ${f.suppressed.reason}`);
    else if (f.hint) out.push(`      ${f.hint}`);
  }
  for (const s of report.skipped) out.push(`NOTE  ${s.file} was not scanned: ${s.reason}`);
  for (const c of report.checks) if (c.status === "error") out.push(`ERROR ${c.name} check did not finish: ${c.detail ?? "unknown error"}`);
  for (const c of report.checks) if (c.status === "ok" && c.detail) out.push(`NOTE  ${c.name}: ${c.detail}`);
  if (out.length > 0) out.push("");
  const { fail, warn, info } = report.summary;
  const files = `${report.filesChecked} ${report.filesChecked === 1 ? "file" : "files"} checked`;
  out.push(report.filesChecked === 0 && out.length === 0 ? "PASS  no changes to check" : `${report.status.toUpperCase()}  ${fail} failed, ${warn} warnings, ${info} info · ${files}`);
  return `${printable(out.join("\n"))}\n`;
}

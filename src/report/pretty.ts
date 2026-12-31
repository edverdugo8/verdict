import type { Finding, Report, Severity } from "../core/finding.js";

export interface PrettyOptions {
  color?: boolean;
  /** Terminal width. Long messages wrap to it. */
  width?: number;
}

const CODES = { red: 31, green: 32, yellow: 33, bold: 1, dim: 2 } as const;
type Style = keyof typeof CODES;
const STYLE: Record<Severity, Style> = { fail: "red", warn: "yellow", info: "dim" };
const BADGE: Record<Report["status"], { text: string; style: Style }> = {
  pass: { text: "PASS", style: "green" },
  warn: { text: "WARN", style: "yellow" },
  fail: { text: "FAIL", style: "red" },
  error: { text: "ERROR", style: "red" },
};

/** Removes control characters, so text from a diff or a model cannot drive the terminal. */
export function printable(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
}

export function useColor(stream: { isTTY?: boolean }, env: NodeJS.ProcessEnv): boolean {
  if (env.NO_COLOR) return false;
  if (env.FORCE_COLOR) return env.FORCE_COLOR !== "0";
  return stream.isTTY === true && env.TERM !== "dumb";
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    if (line !== "" && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else line = line === "" ? word : `${line} ${word}`;
  }
  return [...lines, line];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function formatPretty(report: Report, options: PrettyOptions = {}): string {
  const paint = (style: Style, text: string) => (options.color ? `\u001b[${CODES[style]}m${text}\u001b[0m` : text);
  const width = Math.max(50, Math.min(options.width ?? 100, 110));
  const out: string[] = [];

  // Findings arrive with failures first. Keep that order for files too, and read each file top to bottom.
  const files = new Map<string, Finding[]>();
  for (const f of report.findings) files.set(f.file, [...(files.get(f.file) ?? []), f]);
  for (const [file, findings] of files) {
    out.push(paint("bold", printable(file)));
    const gutter = Math.max(...findings.map((f) => String(f.line ?? "-").length));
    const indent = " ".repeat(gutter + 10);
    for (const f of [...findings].sort((a, b) => (a.line ?? 0) - (b.line ?? 0))) {
      const [first = "", ...rest] = wrap(printable(f.message), width - indent.length);
      out.push(`  ${paint("dim", String(f.line ?? "-").padStart(gutter))}  ${paint(STYLE[f.severity], f.severity)}  ${first}`);
      for (const line of rest) out.push(indent + line);
      const note = f.suppressed ? `ignored: ${f.suppressed.reason}` : f.hint;
      if (note) for (const line of wrap(printable(note), width - indent.length)) out.push(indent + paint("dim", line));
      out.push(indent + paint("dim", f.ruleId));
    }
    out.push("");
  }

  for (const s of report.skipped) out.push(paint("dim", printable(`Not scanned: ${s.file} (${s.reason})`)));
  for (const c of report.checks) {
    if (c.status === "error") out.push(paint("red", printable(`The ${c.name} check did not finish: ${c.detail ?? "unknown error"}`)));
    else if (c.detail) out.push(printable(`${c.name.charAt(0).toUpperCase()}${c.name.slice(1)}: ${c.detail}`));
  }
  if (out.length > 0 && out.at(-1) !== "") out.push("");

  const badge = BADGE[report.status];
  const label = options.color ? `\u001b[7;${CODES[badge.style]}m ${badge.text} \u001b[0m` : badge.text;
  const { fail, warn, info } = report.summary;
  const counts = [fail > 0 ? `${fail} failed` : "", warn > 0 ? plural(warn, "warning") : "", info > 0 ? `${info} info` : ""].filter(Boolean);
  const summary = report.filesChecked === 0 && counts.length === 0 ? "no changes to check" : `${counts.join(", ") || "no problems"} in ${plural(report.filesChecked, "changed file")}`;
  out.push(`${label}  ${summary}`);
  return `${out.join("\n")}\n`;
}

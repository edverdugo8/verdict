import type { RawFinding, RuleId } from "../core/finding.js";
import type { SourceFile } from "../source/file.js";
import { closing, type Scan } from "../source/scan.js";

/** Is the first argument one plain string with nothing mixed in? */
function literalFirstArg({ code, strings }: Scan, open: number): boolean {
  let i = open + 1;
  while (/\s/.test(code.charAt(i))) i += 1;
  while (/[a-zA-Z]/.test(code.charAt(i))) i += 1; // Python string prefixes
  const token = strings.get(i);
  return token !== undefined && !token.interpolated && /^\s*[,)]/.test(code.slice(token.end));
}

export function checkSinks(file: SourceFile): RawFinding[] {
  const source = file.source;
  if (!source) return [];
  const { code } = source;
  const findings: RawFinding[] = [];
  const add = (ruleId: RuleId, start: number, end: number, message: string, hint?: string) => {
    const line = file.addedIn(start, end);
    if (line !== null) findings.push({ ruleId, file: file.path, line, message, ...(hint ? { hint } : {}) });
  };
  const calls = function* (pattern: RegExp) {
    for (const m of code.matchAll(pattern)) {
      const open = m.index + m[0].length - 1;
      yield { m, open, end: closing(code, open) + 1 };
    }
  };

  if (source.lang === "js") {
    for (const { m, end } of calls(/(?<![\w$.])(?:eval|new\s+Function)\s*\(/g)) {
      if (!/\bfunction\s+$/.test(code.slice(0, m.index))) add("sink-eval", m.index, end, `\`${m[0].replace(/\s*\($/, "")}\` runs a string as code`);
    }
    for (const shell of shellNames(source)) {
      const name = shell.replace(/[.$]/g, "\\$&");
      for (const { m, open, end } of calls(new RegExp(`(?<![\\w$.])${name}\\s*\\(`, "g"))) {
        if (!literalFirstArg(source, open)) add("sink-shell", m.index, end, `\`${shell}\` runs a shell command built at runtime`, "Use execFile or spawn with an argument array.");
      }
    }
    if (childProcess(source).length > 0) {
      for (const { m, open, end } of calls(/\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(/g)) {
        if (/\bshell\s*:\s*(?!false\b)/.test(code.slice(open, end)) && !literalFirstArg(source, open)) add("sink-shell", m.index, end, "Process is started through a shell with a dynamic command");
      }
    }
    for (const m of code.matchAll(/\bdangerouslySetInnerHTML\b/g)) add("sink-html", m.index, m.index + m[0].length, "`dangerouslySetInnerHTML` skips React's escaping", "Sanitise the HTML first, or render it as text.");
    for (const m of code.matchAll(/\.(innerHTML|outerHTML)\s*\+?=(?!=)\s*/g)) {
      const token = source.strings.get(m.index + m[0].length);
      if (!token || token.interpolated) add("sink-html", m.index, m.index + m[0].length, `\`${m[1]}\` is set from a dynamic value`, "Use textContent, or sanitise the HTML first.");
    }
    for (const { m, open, end } of calls(/\bdocument\.write(?:ln)?\s*\(/g)) if (!literalFirstArg(source, open)) add("sink-html", m.index, end, "`document.write` is called with a dynamic value");
    return findings;
  }

  for (const { m, open, end } of calls(/(?<![\w.])(?:eval|exec)\s*\(/g)) {
    if (!/\bdef\s+$/.test(code.slice(0, m.index)) && !literalFirstArg(source, open)) add("sink-eval", m.index, end, `\`${m[0].replace(/\s*\($/, "")}\` runs a string as code`);
  }
  for (const { m, open, end } of calls(/(?<![\w.])os\.(?:system|popen)\s*\(/g)) {
    if (!literalFirstArg(source, open)) add("sink-shell", m.index, end, `\`${m[0].replace(/\s*\($/, "")}\` runs a shell command built at runtime`, "Use subprocess.run with an argument list.");
  }
  for (const { m, open, end } of calls(/(?<![\w.])(?:subprocess\.)?(?:run|call|check_call|check_output|Popen)\s*\(/g)) {
    if (/\bshell\s*=\s*True\b/.test(code.slice(open, end)) && !literalFirstArg(source, open)) add("sink-shell", m.index, end, "Subprocess uses `shell=True` with a dynamic command", "Pass an argument list and drop shell=True.");
  }
  return findings;
}

/** Offsets of the quotes in `from "child_process"` and `require("child_process")`. */
function childProcess(source: Scan): number[] {
  return [...source.strings.values()].filter((s) => /^(?:node:)?child_process$/.test(s.value)).map((s) => s.start);
}

/** Every local name that runs a shell command: `exec`, `cp.exec`, renamed imports, promisified versions. */
function shellNames(source: Scan): Set<string> {
  const names = new Set<string>();
  for (const at of childProcess(source)) {
    const before = source.code.slice(Math.max(0, at - 400), at);
    const statement = /(?:\bimport\b|\b(?:const|let|var)\b)(?![\s\S]*(?:\bimport\s|\b(?:const|let|var)\s))\s*([\s\S]*?)(?:\bfrom\s*|=\s*(?:await\s+)?(?:require|import)\s*\(\s*)$/.exec(before)?.[1] ?? "";
    const named = /\{([^}]*)\}/.exec(statement)?.[1] ?? "";
    for (const m of named.matchAll(/\b(exec|execSync)\b(?:\s*(?:\bas\b|:)\s*([\w$]+))?/g)) names.add(m[2] ?? (m[1] as string));
    const whole = /(?:\*\s*as\s+)?([\w$]+)/.exec(statement.replace(/\{[^}]*\}/, ""))?.[1];
    if (whole) for (const fn of ["exec", "execSync"]) names.add(`${whole}.${fn}`);
  }
  for (const m of source.code.matchAll(/([\w$]+)\s*=\s*(?:[\w$]+\.)?promisify\s*\(\s*([\w$.]+)\s*\)/g)) if (names.has(m[2] ?? "")) names.add(m[1] ?? "");
  return names;
}

import type { RawFinding, RuleId } from "../core/finding.js";
import type { SourceFile } from "../source/file.js";
import { closing } from "../source/scan.js";

const NOT_IMPLEMENTED = /\bnot (?:yet )?(?:been )?implemented\b|\bunimplemented\b/i;
const STUB_COMMENT =
  /\b(?:TODO|FIXME|XXX)\b.*\b(?:implement|finish|complete|fill (?:in|this)|wire up|replace (?:this|with)|add (?:the )?(?:real|actual|logic))\b|\bnot (?:yet )?implemented\b|\.\.\.\s*(?:rest of|existing|remaining|other) (?:the )?(?:code|implementation|logic|methods|imports)|\b(?:rest of (?:the )?(?:code|implementation)|existing code) (?:here|remains|unchanged|goes here|stays)/i;
const PLACEHOLDER_COMMENT =
  /\b(?:placeholder|stub|simplified|dummy) (?:implementation|version|logic|for now)\b|\bin (?:a )?(?:real|production|actual) (?:app|application|implementation|world|system|environment|scenario|code)\b|\bfor now,? (?:just|we|we'll|return|simply|this)\b|\b(?:your|actual|real) (?:code|logic|implementation) (?:here|goes here)\b/i;
const MOCK = /\b(?:mock(?:ed)?|dummy|fake|hard-?coded)[ _-]?(?:data|responses?|values?|users?|results?|api|records?|items?)\b/i;
const FIXTURE_NAME = /\b(?:mock|dummy|fake)(?:Data|Response|Users?|Results?|Items?|Records?|Api|Values?)\b|\b(?:MOCK|DUMMY|FAKE)_[A-Z_]+\b|\b(?:mock|dummy|fake)_(?:data|response|users?|results?|items?|records?|api|values?)\b/g;

const JS_DISABLE = /^\/[/*]+\s*(@ts-(?:ignore|nocheck|expect-error)|eslint-disable(?:-next-line|-line)?|biome-ignore(?:-all)?|oxlint-disable(?:-next-line)?)\b/;
const PY_DISABLE = /#\s*(type:\s*ignore|noqa|pylint:\s*disable|pyright:\s*ignore|mypy:\s*ignore-errors|ruff:\s*noqa)\b/;

export function checkShortcuts(file: SourceFile): RawFinding[] {
  const source = file.source;
  if (!source) return [];
  const { code, comments, strings, lang } = source;
  const findings: RawFinding[] = [];
  const add = (ruleId: RuleId, start: number, end: number, message: string, hint?: string) => {
    const line = file.addedIn(start, end);
    if (line !== null) findings.push({ ruleId, file: file.path, line, message, ...(hint ? { hint } : {}) });
  };
  const hasComment = (start: number, end: number) => comments.some((c) => c.start >= start && c.start < end);

  for (const comment of comments) {
    // Report each line of a block comment on its own.
    let offset = comment.start;
    for (const text of comment.text.split("\n")) {
      const end = offset + text.length;
      const quote = text.replace(/^[\s/*#]+|[\s*/]+$/g, "").slice(0, 80);
      const disabled = (lang === "js" ? JS_DISABLE : PY_DISABLE).exec(text);
      if (disabled) {
        if (!(file.isTest && disabled[1] === "@ts-expect-error")) add("check-disabled", offset, end, `\`${disabled[1]}\` turns off a safety check`, "Fix the underlying problem, or explain why it is safe to ignore.");
      } else if (STUB_COMMENT.test(text)) add("stub-not-implemented", offset, end, `Unfinished code: "${quote}"`);
      else if (/\b(?:TODO|FIXME|XXX|HACK)\b/.test(text)) add("todo-comment", offset, end, `Leftover note: "${quote}"`);
      else if (!file.isTest && MOCK.test(text)) add("mock-data", offset, end, `Comment describes mock data: "${quote}"`);
      else if (PLACEHOLDER_COMMENT.test(text)) add("placeholder-comment", offset, end, `Placeholder: "${quote}"`);
      offset = end + 1;
    }
  }

  if (!file.isTest) {
    const reported = new Set<string>();
    for (const m of code.matchAll(FIXTURE_NAME)) {
      if (reported.has(m[0]) || file.addedIn(m.index, m.index + 1) === null) continue;
      reported.add(m[0]);
      add("mock-data", m.index, m.index + m[0].length, `\`${m[0]}\` is used outside of tests`);
    }
  }

  if (lang === "js") {
    for (const m of code.matchAll(/\bthrow\s+(?:new\s+)?([\w.]*Error)\s*\(\s*/g)) {
      const message = strings.get(m.index + m[0].length)?.value ?? "";
      if (m[1] === "NotImplementedError" || NOT_IMPLEMENTED.test(message)) add("stub-not-implemented", m.index, m.index + m[0].length, "Function throws \"not implemented\"");
    }
    for (const pattern of [/\bcatch\s*(?:\([^)]*\)\s*)?\{\s*\}/g, /\.catch\s*\(\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>\s*\{\s*\}\s*\)/g]) {
      for (const m of code.matchAll(pattern)) {
        const end = m.index + m[0].length;
        // A comment inside means someone explained why the error is ignored.
        if (!hasComment(m.index, end)) add("empty-catch", m.index, end, "Empty catch block hides the error", "Handle it, rethrow it, or add a comment saying why it is safe to ignore.");
      }
    }
    return findings;
  }

  const stubFile = file.path.endsWith(".pyi");
  if (!stubFile) {
    for (const m of code.matchAll(/^[^\S\n]*raise\s+NotImplementedError\b/gm)) {
      const start = m.index + m[0].search(/\S/);
      if (!isAbstract(code, start)) add("stub-not-implemented", start, m.index + m[0].length, "Function raises NotImplementedError");
    }
    for (const m of code.matchAll(/^[^\S\n]*(?:async\s+)?def\s+(\w+)\s*\(/gm)) {
      const start = m.index + m[0].search(/\S/);
      const signature = closing(code, m.index + m[0].length - 1) + 1;
      const body = /^[^:\n]*:\s*(?:(?:"{3}\s*"{3}|'{3}\s*'{3}|"\s*"|'\s*')\s*)?(?:pass|\.\.\.)[^\S\n]*(?=\n|$)/.exec(code.slice(signature));
      if (!body) continue;
      const end = signature + body[0].length;
      if (!isAbstract(code, end) && !hasComment(start, end)) add("stub-empty-function", start, end, `\`${m[1]}\` has no body`);
    }
  }
  for (const m of code.matchAll(/^[^\S\n]*except\b[^\n]*:\s*(?:pass|\.\.\.)[^\S\n]*(?=\n|$)/gm)) {
    const start = m.index + m[0].search(/\S/);
    const end = m.index + m[0].length;
    const lineEnd = code.indexOf("\n", end);
    if (!hasComment(start, lineEnd === -1 ? code.length : lineEnd)) add("empty-catch", start, end, "Exception is swallowed with `pass`", "Handle it, re-raise it, or add a comment saying why it is safe to ignore.");
  }
  return findings;
}

/** Is this Python offset inside an abstract or overloaded method, or a Protocol/ABC class? */
function isAbstract(code: string, offset: number): boolean {
  const before = code.slice(0, offset).split("\n");
  let indent = (/^\s*/.exec(before.at(-1) ?? "")?.[0] ?? "").length;
  let inDef = false;
  for (let i = before.length - (/\bdef\b/.test(before.at(-1) ?? "") ? 1 : 2); i >= 0; i -= 1) {
    const line = before[i] ?? "";
    if (line.trim() === "") continue;
    const own = (/^\s*/.exec(line)?.[0] ?? "").length;
    if (inDef && own === indent && /^\s*@/.test(line)) {
      if (/@(?:[\w.]*\.)?(?:abstractmethod|overload|abstractproperty)\b/.test(line)) return true;
      continue;
    }
    if (own > indent || (own === indent && !/^\s*(?:async\s+)?def\b/.test(line))) {
      if (inDef && own === indent) inDef = false;
      continue;
    }
    if (/^\s*(?:async\s+)?def\b/.test(line)) {
      inDef = true;
      indent = own;
    } else if (/^\s*class\b/.test(line)) {
      return /\b(?:Protocol|ABC|ABCMeta)\b/.test(line);
    } else if (own < indent) indent = own;
  }
  return false;
}

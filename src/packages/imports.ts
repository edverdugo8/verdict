import type { SourceFile } from "../source/file.js";

export interface ImportRef {
  /** Module specifier in JS, top-level module name in Python. */
  name: string;
  line: number;
}

const JS_FROM = /\b(?:import|export)\b(?!\s*\()[^;'"`()]*?\bfrom\s*(["'])/g;
const JS_BARE = /(?<![\w$.])import\s*(["'])/g;
const JS_CALL = /(?<![\w$.])(?:require(?:\.resolve)?|import)\s*\(\s*(["'`])/g;

/** Imports on lines added by this change. */
export function addedImports(file: SourceFile): ImportRef[] {
  const source = file.source;
  if (!source) return [];
  const refs: ImportRef[] = [];
  if (source.lang === "js") {
    for (const pattern of [JS_FROM, JS_BARE, JS_CALL]) {
      for (const match of source.code.matchAll(pattern)) {
        const token = source.strings.get(match.index + match[0].length - 1);
        if (!token || token.interpolated) continue;
        const line = file.lineAt(token.start);
        if (file.added.has(line)) refs.push({ name: token.value, line });
      }
    }
    return refs;
  }
  for (const match of source.code.matchAll(/(?:^|;)[^\S\n]*(?:from[^\S\n]+([\w.]+)[^\S\n]+import\b|import[^\S\n]+([^\n;]+))/gm)) {
    const line = file.lineAt(match.index + match[0].search(/\S/));
    if (!file.added.has(line)) continue;
    const modules = match[1] ? [match[1]] : (match[2] ?? "").split(",").map((part) => part.trim().split(/\s/)[0] ?? "");
    for (const module of modules) {
      const name = module.split(".")[0];
      if (name && /^[A-Za-z_]\w*$/.test(name)) refs.push({ name, line });
    }
  }
  return refs;
}

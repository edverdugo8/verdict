/** Small glob matcher: `*`, `?`, `**`, `{a,b}`. A pattern without `/` matches at any depth. */
export function globMatcher(patterns: readonly string[]): (path: string) => boolean {
  const regexes = patterns.map(toRegex);
  return (path) => regexes.some((r) => r.test(path));
}

function toRegex(pattern: string): RegExp {
  let glob = pattern.replace(/^\.?\//, "");
  if (glob.endsWith("/")) glob += "**";
  if (!glob.includes("/")) glob = `**/${glob}`;
  let out = "";
  let braces = 0;
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob.charAt(i);
    if (glob.startsWith("**/", i)) {
      out += "(?:[^/]+/)*";
      i += 2;
    } else if (glob.startsWith("**", i)) {
      out += ".*";
      i += 1;
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (c === "{" && glob.includes("}", i)) {
      out += "(?:";
      braces += 1;
    } else if (c === "}" && braces > 0) {
      out += ")";
      braces -= 1;
    } else if (c === "," && braces > 0) out += "|";
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}${")".repeat(braces)}$`);
}

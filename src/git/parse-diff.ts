export interface DiffLine {
  type: "add" | "del" | "context";
  text: string;
  /** Line number in the old file; null for added lines. */
  oldLine: number | null;
  /** Line number in the new file; null for deleted lines. */
  newLine: number | null;
}

export interface Hunk {
  oldStart: number;
  newStart: number;
  lines: DiffLine[];
}

export interface DiffFile {
  /** Path in the new version, or the old path for a deleted file. */
  path: string;
  oldPath: string | null;
  status: "added" | "modified" | "deleted" | "renamed";
  binary: boolean;
  hunks: Hunk[];
  addedLines: Set<number>;
}

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** Reads one C-quoted git path starting at `"`. Returns the path and the index after it. */
function unquote(text: string, start: number): { value: string; end: number } {
  const bytes: number[] = [];
  let i = start + 1;
  while (i < text.length && text[i] !== '"') {
    if (text[i] === "\\") {
      const octal = /^[0-7]{3}/.exec(text.slice(i + 1, i + 4));
      if (octal) {
        bytes.push(Number.parseInt(octal[0], 8));
        i += 4;
      } else {
        bytes.push(ESCAPES[text.charAt(i + 1)] ?? text.charCodeAt(i + 1));
        i += 2;
      }
    } else {
      const char = String.fromCodePoint(text.codePointAt(i) as number);
      bytes.push(...Buffer.from(char));
      i += char.length;
    }
  }
  return { value: Buffer.from(bytes).toString("utf8"), end: i + 1 };
}

/** A path from a `---`, `+++` or `rename` line, without its a/ or b/ prefix. */
function readPath(raw: string, prefix: string): string | null {
  const text = raw.startsWith('"') ? unquote(raw, 0).value : raw.replace(/\t$/, "");
  if (text === "/dev/null") return null;
  return text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

/** Paths from `diff --git a/x b/x`. Only relied on when no other header line names the file. */
function readGitHeader(rest: string): string | null {
  if (rest.startsWith('"')) {
    const value = unquote(rest, 0).value;
    return value.startsWith("a/") ? value.slice(2) : value;
  }
  // Both halves are the same path here, so the line is `a/P b/P`.
  const length = (rest.length - 5) / 2;
  const path = rest.slice(2, 2 + length);
  return rest === `a/${path} b/${path}` ? path : null;
}

/** Parses `git diff` output. Hunk line counts drive the parser, so content can never look like a header. */
export function parseDiff(text: string): DiffFile[] {
  const lines = text.split("\n");
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    i += 1;
    if (line.startsWith("diff --git ")) {
      const path = readGitHeader(line.slice(11)) ?? "";
      file = { path, oldPath: path, status: "modified", binary: false, hunks: [], addedLines: new Set() };
      files.push(file);
      continue;
    }
    if (!file) continue;
    if (line.startsWith("new file mode")) {
      file.status = "added";
      file.oldPath = null;
    } else if (line.startsWith("deleted file mode")) file.status = "deleted";
    else if (line.startsWith("rename from ")) {
      file.status = "renamed";
      file.oldPath = readPath(line.slice(12), "");
    } else if (line.startsWith("rename to ")) file.path = readPath(line.slice(10), "") ?? file.path;
    else if (line.startsWith("--- ")) file.oldPath = readPath(line.slice(4), "a/");
    else if (line.startsWith("+++ ")) file.path = readPath(line.slice(4), "b/") ?? file.oldPath ?? file.path;
    else if (line.startsWith("Binary files ") || line === "GIT binary patch") file.binary = true;
    else {
      const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!header) continue;
      let oldLine = Number(header[1]);
      let newLine = Number(header[3]);
      let oldLeft = Number(header[2] ?? 1);
      let newLeft = Number(header[4] ?? 1);
      const hunk: Hunk = { oldStart: oldLine, newStart: newLine, lines: [] };
      while ((oldLeft > 0 || newLeft > 0) && i < lines.length) {
        const raw = lines[i] as string;
        i += 1;
        const body = raw.slice(1);
        if (raw.startsWith("+")) {
          hunk.lines.push({ type: "add", text: body, oldLine: null, newLine });
          file.addedLines.add(newLine);
          newLine += 1;
          newLeft -= 1;
        } else if (raw.startsWith("-")) {
          hunk.lines.push({ type: "del", text: body, oldLine, newLine: null });
          oldLine += 1;
          oldLeft -= 1;
        } else if (!raw.startsWith("\\")) {
          hunk.lines.push({ type: "context", text: body, oldLine, newLine });
          oldLine += 1;
          newLine += 1;
          oldLeft -= 1;
          newLeft -= 1;
        }
      }
      file.hunks.push(hunk);
    }
  }
  return files;
}

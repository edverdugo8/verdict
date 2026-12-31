import { type Lang, langOf, lineIndex, type Scan, scan } from "./scan.js";

/** One changed text file, read in full. Checks may only report on `added` lines. */
export interface SourceFile {
  path: string;
  text: string;
  lines: string[];
  added: ReadonlySet<number>;
  isTest: boolean;
  source: (Scan & { lang: Lang }) | null;
  lineAt(offset: number): number;
  /** The first added line within a character range, or null when the range was not touched. */
  addedIn(start: number, end: number): number | null;
}

const TEST_PATH =
  /(?:^|\/)(?:tests?|__tests__|__mocks__|spec|e2e|fixtures?|mocks?|stories)\/|(?:^|[/._-])(?:test|spec|mock|stories|conftest)\.[^/]+$|(?:^|\/)test_[^/]*\.py$|_test\.py$/i;

export function makeSourceFile(path: string, text: string, added: ReadonlySet<number>): SourceFile {
  const lang = langOf(path);
  const lineAt = lineIndex(text);
  return {
    path,
    text,
    lines: text.split("\n"),
    added,
    isTest: TEST_PATH.test(path),
    source: lang ? { ...scan(text, lang), lang } : null,
    lineAt,
    addedIn(start, end) {
      const last = lineAt(Math.max(start, end - 1));
      for (let line = lineAt(start); line <= last; line += 1) if (added.has(line)) return line;
      return null;
    },
  };
}

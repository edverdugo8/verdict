import { expect, test } from "vitest";
import { parseDiff } from "../../src/git/parse-diff.js";

test("tracks line numbers on both sides", () => {
  const [file] = parseDiff("diff --git a/a.ts b/a.ts\nindex 1..2 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -1,3 +1,4 @@ fn\n one\n-two\n+TWO\n+2.5\n three\n@@ -10 +11,2 @@\n ten\n+eleven\n\\ No newline at end of file\n");
  expect(file).toMatchObject({ path: "a.ts", status: "modified" });
  expect([...(file?.addedLines ?? [])]).toEqual([2, 3, 12]);
  expect(file?.hunks[0]?.lines[1]).toEqual({ type: "del", text: "two", oldLine: 2, newLine: null });
});

test("content that looks like a header stays content", () => {
  const files = parseDiff("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n--- a/old\n+++ b/evil\n diff --git a/q b/q\n");
  expect(files).toHaveLength(1);
  expect(files[0]?.path).toBe("x");
  expect(files[0]?.hunks[0]?.lines.map((l) => l.text)).toEqual(["-- a/old", "++ b/evil", "diff --git a/q b/q"]);
});

test("added, deleted, renamed, binary and mode-only files", () => {
  const files = parseDiff(
    [
      "diff --git a/new b/new", "new file mode 100644", "--- /dev/null", "+++ b/new", "@@ -0,0 +1 @@", "+hi",
      "diff --git a/gone b/gone", "deleted file mode 100644", "--- a/gone", "+++ /dev/null", "@@ -1 +0,0 @@", "-bye",
      "diff --git a/from.ts b/to dir/to.ts", "similarity index 100%", "rename from from.ts", "rename to to dir/to.ts",
      "diff --git a/i.png b/i.png", "index 1..2 100644", "Binary files a/i.png and b/i.png differ",
      "diff --git a/run me.sh b/run me.sh", "old mode 100644", "new mode 100755", "",
    ].join("\n"),
  );
  expect(files.map((f) => [f.path, f.oldPath, f.status, f.binary])).toEqual([
    ["new", null, "added", false],
    ["gone", "gone", "deleted", false],
    ["to dir/to.ts", "from.ts", "renamed", false],
    ["i.png", "i.png", "modified", true],
    ["run me.sh", "run me.sh", "modified", false],
  ]);
});

test("quoted paths", () => {
  const [file] = parseDiff('diff --git "a/t\\tab \\"q\\".ts" "b/t\\tab \\"q\\".ts"\n--- "a/t\\tab \\"q\\".ts"\n+++ "b/t\\tab \\"q\\".ts"\n@@ -1 +1 @@\n-a\n+b\n');
  expect(file?.path).toBe('t\tab "q".ts');
});

test("empty diff", () => expect(parseDiff("")).toEqual([]));

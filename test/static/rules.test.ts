import { expect, test } from "vitest";
import { checkGate, checkStatic } from "../../src/static/check.js";
import { parseDiff } from "../../src/git/parse-diff.js";
import { FAKE, rules, source } from "../helpers.js";

const run = (file: string, text: string, added?: number[]) => rules(checkStatic([source(file, text, added)]));

test.each([
  ["known key", "a.ts", `const k = "${FAKE.aws}";`, "secret-known"],
  ["key in any file type", "notes.md", `use ${FAKE.github} here`, "secret-known"],
  ["anthropic key", "a.py", `KEY = "${FAKE.anthropic}"`, "secret-known"],
  ["private key", "a.txt", `-----BEGIN RSA ${"PRIVATE"} KEY-----`, "secret-known"],
  ["random password", "a.ts", `const dbPassword = "${FAKE.random}";`, "secret-suspected"],
  ["env file", ".env.local", `API_KEY=${FAKE.random}`, "secret-suspected"],
  ["password in a URL", "a.ts", `connect("postgres://admin:${FAKE.random}@db.acme.io/x")`, "secret-suspected"],
  ["TODO implement", "a.ts", "// TODO: implement retry", "stub-not-implemented"],
  ["elided code", "a.ts", "// ... rest of the code", "stub-not-implemented"],
  ["throws not implemented", "a.ts", 'throw new Error("Not implemented yet");', "stub-not-implemented"],
  ["raises NotImplementedError", "a.py", "def f(a: int) -> int:\n    raise NotImplementedError", "stub-not-implemented"],
  ["empty function", "a.py", "def f(a: int, b: str = ':') -> int:\n    pass\n", "stub-empty-function"],
  ["empty function with docstring", "a.py", 'def f():\n    """Does\n    it."""\n    ...\n', "stub-empty-function"],
  ["plain TODO", "a.py", "x = 1  # TODO tidy", "todo-comment"],
  ["placeholder", "a.ts", "// In a real app, this would call the API", "placeholder-comment"],
  ["mock comment", "a.ts", "// return mock data", "mock-data"],
  ["mock identifier", "a.ts", "return mockUsers;", "mock-data"],
  ["empty catch", "a.ts", "try { a() } catch (e) {\n}", "empty-catch"],
  ["empty promise catch", "a.ts", "a().catch(() => {});", "empty-catch"],
  ["except pass", "a.py", "try:\n    a()\nexcept Exception:\n    pass\n", "empty-catch"],
  ["ts-ignore", "a.ts", "// @ts-ignore", "check-disabled"],
  ["eslint block", "a.js", "/* eslint-disable no-eval */", "check-disabled"],
  ["type: ignore", "a.py", "x = f()  # type: ignore[arg-type]", "check-disabled"],
  ["eval", "a.ts", "eval(input)", "sink-eval"],
  ["new Function", "a.ts", "new Function(body)", "sink-eval"],
  ["python exec", "a.py", "exec(code)", "sink-eval"],
  ["exec with template", "a.ts", 'import { exec } from "node:child_process";\nexec(`ls ${dir}`);', "sink-shell"],
  ["renamed exec", "a.ts", 'import { exec as run } from "child_process";\nrun("ls " + dir);', "sink-shell"],
  ["namespace exec", "a.js", 'const cp = require("child_process");\ncp.execSync(cmd);', "sink-shell"],
  ["promisified exec", "a.ts", 'import { exec } from "child_process";\nconst sh = promisify(exec);\nsh(cmd);', "sink-shell"],
  ["spawn with shell", "a.ts", 'import { spawn } from "child_process";\nspawn(cmd, { shell: true });', "sink-shell"],
  ["os.system", "a.py", 'os.system(f"rm {path}")', "sink-shell"],
  ["shell=True", "a.py", "subprocess.run(cmd,\n  shell=True)", "sink-shell"],
  ["dangerouslySetInnerHTML", "a.tsx", "<p dangerouslySetInnerHTML={{ __html: x }} />", "sink-html"],
  ["innerHTML", "a.ts", "el.innerHTML = html;", "sink-html"],
])("fires: %s", (_name, file, text, rule) => expect(run(file, text)).toEqual([rule]));

test.each([
  ["documented example key", "a.ts", `const k = "${["AKIA", "IOSFODNN7EXAMPLE"].join("")}";`],
  ["key from env", "a.ts", "const apiKey = process.env.API_KEY_FOR_SERVICE_1;"],
  ["placeholder key", ".env.example", "API_KEY=your_api_key_goes_here_123"],
  ["local database", "a.ts", 'connect("postgres://user:hunter2secret@localhost/x")'],
  ["integrity hash", "a.html", 'integrity="sha512-aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA7bC9dE1fG3"'],
  ["git hash", "a.ts", 'const sha = "3f786850e387550fdab836ed7e6dc881de23001b";'],
  ["i18n key", "a.ts", 'const token = "settings.password.reset.title2";'],
  ["eval in a string", "a.ts", 'log("eval(x) // TODO: implement");'],
  ["method called eval", "a.ts", "model.eval(); redis.eval(x);"],
  ["regex exec", "a.ts", 'import { spawn } from "child_process";\n/a/.exec(b); pattern.exec(text);'],
  ["literal exec", "a.ts", 'import { exec } from "child_process";\nexec("git status", cb);'],
  ["spawn with array", "a.ts", 'import { spawn } from "child_process";\nspawn("git", [ref], { shell: false });'],
  ["catch with a reason", "a.ts", "try { a() } catch {\n  // Already closed.\n}"],
  ["catch that handles", "a.ts", "try { a() } catch (e) { log(e) }"],
  ["except with a reason", "a.py", "try:\n    a()\nexcept KeyError:\n    pass  # optional\n"],
  ["abstract method", "a.py", "class A(ABC):\n    @abstractmethod\n    def f(self):\n        raise NotImplementedError\n"],
  ["protocol", "a.py", "class A(Protocol):\n    def f(self) -> int: ...\n    def g(self) -> int:\n        ...\n"],
  ["type stub", "a.pyi", "def f() -> int: ..."],
  ["mocks in a test", "src/a.test.ts", "// mock data\nconst mockUsers = [];"],
  ["expected error in a test", "test/a.ts", "// @ts-expect-error wrong on purpose"],
  ["prose about ts-ignore", "a.ts", "// We never use @ts-ignore here."],
  ["innerHTML cleared", "a.ts", 'el.innerHTML = "";\nif (el.innerHTML === x) y();'],
  ["python literal eval", "a.py", "ast.literal_eval(x)\nmodel.eval()"],
  ["unknown language", "a.go", "// TODO: implement"],
])("stays quiet: %s", (_name, file, text) => expect(run(file, text)).toEqual([]));

test("only added lines are reported", () => {
  const text = "eval(a)\nok()\neval(b)";
  expect(checkStatic([source("a.ts", text, [3])]).map((f) => f.line)).toEqual([3]);
  expect(run("a.ts", text, [2])).toEqual([]);
});

test("messages never contain the secret", () => {
  const all = Object.values(FAKE).map((v) => `password = "${v}"`).join("\n");
  const text = JSON.stringify(checkStatic([source("a.ts", all)]));
  for (const value of Object.values(FAKE)) expect(text).not.toContain(value.slice(0, 12));
});

test("changes to the gate are reported", () => {
  const diff = (file: string, line: string) => parseDiff(`diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +0,0 @@\n-${line}\n`);
  expect(rules(checkGate(diff("verdict.config.json", "{}")))).toEqual(["gate-modified"]);
  expect(rules(checkGate(diff(".github/workflows/ci.yml", "run: npx verdict")))).toEqual(["gate-modified"]);
  expect(checkGate(diff(".github/workflows/ci.yml", "run: npm test"))).toEqual([]);
});

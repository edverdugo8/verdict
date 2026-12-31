// Runs the built CLI in temporary repos against the real npm and PyPI registries.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const cli = path.join(import.meta.dirname, "../dist/cli.js");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-smoke-"));
const env = { ...process.env, XDG_CACHE_HOME: path.join(temp, "cache") };
let failed = false;

function scenario(name, files, expected, mustContain = []) {
  const root = path.join(temp, name.replace(/\W+/g, "-"));
  fs.mkdirSync(root);
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(root, file), text);
  for (const cache of ["cold", "warm"]) {
    const start = performance.now();
    const run = spawnSync(process.execPath, [cli], { cwd: root, env, encoding: "utf8" });
    const ms = Math.round(performance.now() - start);
    const missing = mustContain.filter((text) => !run.stdout.includes(text));
    const ok = run.status === expected && missing.length === 0 && !run.stdout.includes("Could not verify");
    if (!ok) failed = true;
    console.log(`${ok ? "ok  " : "FAIL"} ${name} (${cache}, ${ms} ms): exit ${run.status}, expected ${expected}${missing.length ? `, missing ${missing}` : ""}`);
    if (cache === "cold" || !ok) console.log((run.stdout + run.stderr).replace(/^/gm, "     "));
  }
}

try {
  scenario(
    "bad change",
    {
      "package.json": JSON.stringify({ dependencies: { zod: "^4", "zod-ultra-validator-pro-x9": "^1" } }, null, 2),
      "requirements.txt": "requests\nnumpy\nflask-quantum-session-x9\n",
      "pay.ts": 'import { z } from "zod";\nimport crossenv from "crossenv";\nexport function pay() {\n  // TODO: implement payment\n}\n',
    },
    1,
    ["zod-ultra-validator-pro-x9", "flask-quantum-session-x9", "Unfinished code"],
  );
  scenario("clean change", { "package.json": JSON.stringify({ dependencies: { zod: "^4", "@types/node": "^20", commander: "^14" } }), "requirements.txt": "requests\nnumpy\n", "a.ts": 'import { z } from "zod";\nexport const Id = z.string();\n' }, 0, ["PASS"]);
  scenario("broken config", { "verdict.config.json": "{ oops" }, 2);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;

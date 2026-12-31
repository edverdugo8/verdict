# verdict

Checks AI-generated code before it is committed. One command looks at your git diff and tells you about:

- **Packages that don't exist**, or that look like someone registered a name an AI made up
- **Shortcuts**: unfinished stubs, swallowed errors, disabled type checks, mock data
- **Leaked secrets** and risky calls such as `eval`
- **Requirements that were dropped**, and changes nobody asked for (optional, uses an LLM)

The first three are free, need no account and usually take under two seconds. JavaScript, TypeScript and Python are supported.

```
$ verdict
package.json
  5  fail  npm package "express-rate-shield-x9" does not exist
           Likely a made-up name. Anyone could register it, so do not install it.
           package-not-found

pay.ts
  4  fail  Unfinished code: "TODO: implement refunds"
           stub-not-implemented

FAIL  2 failed in 2 changed files
```

## Install

Needs Node 20.19 or newer, and git. It is not on npm yet, so install it from source:

```
git clone https://github.com/edverdugo8/verdict.git
cd verdict
npm ci --legacy-peer-deps
npm run build
npm install --global .
```

The npm package will be called `verdict-gate`. Until this page says it is published, do not install that name from npm.

## Use

```
verdict                              everything since the last commit, including new files
verdict --staged                     only what you are about to commit
verdict --base main                  everything since this branch left main
verdict --spec "Add rate limiting"   also compare the change with what you asked for
verdict --spec-file spec.md
verdict --format json                or sarif, for GitHub code scanning
```

| Exit code | Meaning |
|---|---|
| 0 | Nothing failed. There may be warnings. |
| 1 | At least one failure |
| 2 | A check could not finish, or the setup is wrong |

## Set it up once

```
verdict init
```

It asks what you want, shows every change, and keeps your existing hooks and settings.

- **`--pre-commit`** checks staged changes before each commit. No LLM.
- **`--claude`** makes [Claude Code](https://code.claude.com) check its own work before it finishes, and sends it back when something fails, at most twice per prompt. If an API key is set, your prompts are the spec, which costs one LLM call per turn that changes code. Set `hook.audit` to `false` to keep only the free checks.
- **`--github`** adds a workflow that reports on pull requests. It installs `verdict-gate` from npm, so it will not work until that is published.

## The spec audit

| Provider | Setup | Default model |
|---|---|---|
| Anthropic | `ANTHROPIC_API_KEY` | `claude-opus-5-6` |
| OpenAI | `OPENAI_API_KEY` | `gpt-6.3-astra` |
| Ollama | `--provider ollama --model <name>`, recent version | none |

Choose with `--provider` and `--model`, the variables `VERDICT_PROVIDER` and `VERDICT_MODEL`, or the config file. Add `--dry-run` to see exactly what would be sent.

An audit is a second opinion from a model. It can miss things and it can be wrong. Refusals, cut-off answers and malformed replies count as unfinished, never as a pass.

## What leaves your computer

| Goes to | What | When |
|---|---|---|
| npm, PyPI, pypistats | Names of new packages | Package check |
| Your chosen LLM provider | The diff and the spec | Only with a spec, or through the Claude hook with a key set |

- Secrets are replaced before anything is sent, and files such as `.env` and `.pem` are left out entirely. Detection works by pattern, so an unusual secret can slip through.
- Names in private npm scopes are never looked up, if the scope is in `.npmrc` or `packages.privateScopes`.
- With Anthropic, if a model declines to review a change, the API may retry it on another Claude model. Claude Opus 5.6 requires 30-day data retention; pick another model if your organisation does not allow that.
- The Claude hook keeps your prompts, with secrets replaced, in `.git/verdict/` for two weeks.

## Configure

Optional `verdict.config.json` in the repo root. These are the defaults:

```json
{
  "rules": {},
  "ignore": [],
  "packages": { "minAgeDays": 30, "minWeeklyDownloads": 500, "privateScopes": [], "ignore": [] },
  "spec": { "maxInputTokens": 100000 },
  "hook": { "audit": true, "maxBlocks": 2 }
}
```

Set any rule to `fail`, `warn`, `info` or `off`: `"rules": { "empty-catch": "fail" }`.

To accept one finding, give a reason on the same line or the line above. It stays visible as info.

```ts
// verdict-ignore sink-eval -- input comes from our own build script
```

## Rules

| Rule | Default |
|---|---|
| `package-not-found`, `secret-known`, `stub-not-implemented`, `spec-missing` | fail |
| `package-slopsquat`, `package-unknown-import`, `package-unrequested`, `package-unverified`, `manifest-invalid` | warn |
| `secret-suspected`, `stub-empty-function`, `todo-comment`, `placeholder-comment`, `mock-data`, `empty-catch`, `check-disabled` | warn |
| `sink-eval`, `sink-shell`, `sink-html` | warn |
| `spec-partial`, `spec-scope-creep`, `spec-risk`, `spec-unclear` | warn |
| `gate-modified`: the change edits verdict's own setup. Cannot be turned off. | warn |
| `package-no-repository`, `spec-unverified`, `spec-risk-unsure` | info |

## Limits

- The free checks match patterns. They do not follow data through the program.
- An unknown Python import only warns, because import names and package names often differ.
- It does not look for known vulnerabilities. Use `npm audit` or `pip-audit` for that.

MIT licence.

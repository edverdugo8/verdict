# verdict
CLI that verifies AI-generated diffs. TypeScript strict, ESM, Node 20+.

## Commands
- Setup on this Mac: `export PATH=~/.local/node/bin:$PATH`. Tests need `git` on the PATH.
- `npm run typecheck`, `npm test`, `npm run build`: all must pass before a phase is done. Typecheck and tests are independent, so run them at the same time.
- `npx vitest run test/static`: one area
- `npm run dev -- --staged`: run from source
- `npm run smoke`: built CLI in temporary repos against the live registries (not part of `npm test`)
- Install with `npm i --legacy-peer-deps`; plain `npm i` can crash on vitest's peer dependencies.

## Layout
- `src/engine.ts` runs checks and builds the Report. `src/core/policy.ts` is the only place severity is decided.
- `src/source/scan.ts` blanks out strings and comments, so rules match code only.
- `src/packages/project.ts` decides which imports are not registry packages.
- `src/spec/` is the LLM audit: `prompt.ts` redacts and numbers the diff, `providers/` only move text, `audit.ts` validates the answer and its locations.
- `src/hooks/claude.ts` is the Claude Code adapter. Hooks must never exit 2, which Claude Code reads as "block"; they answer with JSON instead.
- `src/init/plan.ts` works out file changes without making them. `applyChange` is the only writer.

## Rules
- `cli.ts` only parses arguments and sets exit codes. Checks return findings and never print.
- All git commands go through `src/git/`, with argument arrays and never a shell string.
- Validate config, registry and LLM data with Zod.
- Tests never use the network or real keys. Every rule needs a case that fires and one that must not.
- Never print, store or send an unredacted secret. Test secrets are assembled at runtime.
- A check that could not run is never reported as a pass.
- LLM providers throw on refusals and cut-off answers. Test them against the local server in `test/spec/providers.test.ts`, never a mocked SDK.
- API addresses come from environment variables only, never from `verdict.config.json`.
- Ask before adding a runtime dependency.

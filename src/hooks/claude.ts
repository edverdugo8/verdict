import { createHash } from "node:crypto";
import { z } from "zod";
import { type Config, loadConfig } from "../core/config.js";
import type { Finding } from "../core/finding.js";
import { redact } from "../core/secrets.js";
import { runChecks } from "../engine.js";
import { type Change, GitRepo } from "../git/repo.js";
import type { RegistryClient } from "../packages/registry.js";
import { printable } from "../report/pretty.js";
import { chooseProvider, createProvider, NoProviderError } from "../spec/providers/select.js";
import type { LlmProvider } from "../spec/providers/types.js";
import { type Session, SessionStore } from "./session.js";

const PromptInput = z.object({ session_id: z.string().min(1), cwd: z.string(), prompt: z.string() });
const StopInput = z.object({ session_id: z.string().min(1), cwd: z.string() });

/** What Claude Code reads from the hook's stdout. `reason` goes to Claude, `systemMessage` to the user. */
export interface HookOutput {
  decision?: "block";
  reason?: string;
  systemMessage?: string;
}

export interface HookDeps {
  registry: RegistryClient;
  /** Returns null when no provider is set up. */
  provider: (config: Config) => Promise<LlmProvider | null>;
  now?: () => number;
}

export async function providerFromEnv(config: Config): Promise<LlmProvider | null> {
  try {
    return await createProvider(chooseProvider({}, config, process.env), process.env);
  } catch (error) {
    if (error instanceof NoProviderError) return null;
    throw error;
  }
}

/** Claude Code caps hook messages at 10,000 characters. */
const MAX_TEXT = 8000;
const MAX_ITEMS = 25;

/** Null outside of a git repo, where the hooks have nothing to do. */
async function open(cwd: string): Promise<{ repo: GitRepo; store: SessionStore } | null> {
  const repo = await GitRepo.find(cwd);
  return repo && { repo, store: new SessionStore(await repo.gitPath("verdict/sessions")) };
}

const fresh = (base: string | null): Session => ({ version: 1, base, prompts: [], blocks: 0, toldNoAudit: false, last: null });

/** UserPromptSubmit: remembers what was asked, and what the code looked like before the first request. */
export async function onPrompt(raw: unknown, now = Date.now()): Promise<void> {
  const input = PromptInput.parse(raw);
  const opened = await open(input.cwd);
  if (!opened || input.prompt.trim() === "") return;
  const { repo, store } = opened;
  store.prune(now);
  // Without a snapshot, changes are measured from the last commit instead.
  const session = store.load(input.session_id) ?? fresh(await repo.snapshotTree().catch(() => null));
  store.save(input.session_id, { ...session, prompts: [...session.prompts, redact(input.prompt.trim())], blocks: 0 });
}

/** Stop: checks the session's changes. Returns null when there is nothing to say. */
export async function onStop(raw: unknown, deps: HookDeps): Promise<HookOutput | null> {
  const input = StopInput.parse(raw);
  const opened = await open(input.cwd);
  if (!opened) return null;
  const { repo, store } = opened;
  const session = store.load(input.session_id) ?? fresh(null);
  const config = loadConfig(repo.root);
  const change = await sessionChange(repo, session.base);
  if (change.files.length === 0) return null;

  const diff = createHash("sha256").update(JSON.stringify([change.files.map((f) => [f.path, f.status, f.hunks]), config])).digest("hex");
  if (session.last?.diff === diff) {
    // A new message without new code, such as a question. The user has already seen this result.
    if (session.last.prompts !== session.prompts.length) return null;
    return conclude(session.last.problems, "", session, config, () => store.save(input.session_id, session));
  }

  const provider = config.hook.audit && session.prompts.length > 0 ? await deps.provider(config) : null;
  const spec = session.prompts.map((p, i) => `[Message ${i + 1}]\n${p}`).join("\n\n");
  const report = await runChecks({
    change,
    // A conversation is not a spec document, so "no concrete requirements" is normal here.
    config: { ...config, rules: { ...config.rules, "spec-unclear": "off" } },
    checks: ["packages", "static", ...(provider ? (["spec"] as const) : [])],
    registry: deps.registry,
    ...(provider ? { spec, audit: { provider } } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  });

  const notes: string[] = [];
  const warnings = report.findings.filter((f) => f.severity === "warn");
  if (warnings.length > 0) notes.push(`${warnings.length === 1 ? "1 warning" : `${warnings.length} warnings`}:\n${list(warnings.map(describe))}`);
  const unfinished = report.checks.filter((c) => c.status === "error");
  for (const c of unfinished) notes.push(`The ${c.name} check did not finish: ${c.detail}`);
  for (const c of report.checks) if (c.status === "ok" && c.detail) notes.push(`${c.detail}.`);
  if (!provider && config.hook.audit && !session.toldNoAudit) {
    notes.push("Your requests are not being compared with the code, because no API key is set. Only the free checks ran.");
    session.toldNoAudit = true;
  }
  const problems = report.findings.filter((f) => f.severity === "fail").map(describe);
  // An unfinished check is tried again next time.
  session.last = unfinished.length > 0 ? null : { diff, prompts: session.prompts.length, problems };
  return conclude(problems, notes.join("\n"), session, config, () => store.save(input.session_id, session));
}

async function sessionChange(repo: GitRepo, base: string | null): Promise<Change> {
  if (base !== null && (await repo.hasObject(base))) return repo.change({ kind: "tree", tree: base });
  return repo.change({ kind: "all" });
}

/** Decides whether to send Claude back. State is saved first, so a crash can never cause an endless loop. */
function conclude(problems: string[], notes: string, session: Session, config: Config, save: () => void): HookOutput | null {
  const block = problems.length > 0 && session.blocks < config.hook.maxBlocks;
  if (block) session.blocks += 1;
  save();
  const message = (head: string) => clip(`verdict: ${head}${notes ? `\n${notes}` : ""}`);
  if (block) {
    return {
      decision: "block",
      reason: clip(
        `verdict checked your changes and found ${count(problems.length)} to fix before you finish:\n${list(problems)}\n\nFix the code itself. Do not hide a finding by editing verdict's config or adding an ignore comment. If a finding is wrong, or you left something out on purpose, tell the user so and say why.`,
      ),
      systemMessage: message(`sent Claude back to fix ${count(problems.length)}`),
    };
  }
  if (problems.length > 0) return { systemMessage: message(`${count(problems.length)} still there after ${session.blocks} attempts:\n${list(problems)}`) };
  return notes ? { systemMessage: message("no failures") } : null;
}

const count = (n: number) => (n === 1 ? "1 problem" : `${n} problems`);
const clip = (text: string) => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n[shortened; run verdict to see everything]` : text);
const list = (items: string[]) => [...items.slice(0, MAX_ITEMS).map((i) => `- ${i}`), ...(items.length > MAX_ITEMS ? [`- and ${items.length - MAX_ITEMS} more`] : [])].join("\n");
const describe = (f: Finding) => printable(`${f.file}${f.line === null ? "" : `:${f.line}`} ${f.message}${f.hint ? ` ${f.hint}` : ""} [${f.ruleId}]`).replace(/\s+/g, " ");


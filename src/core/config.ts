import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { RULE_IDS, VerdictError } from "./finding.js";

export const CONFIG_FILE = "verdict.config.json";

export const PROVIDERS = ["anthropic", "openai", "ollama"] as const;
export type ProviderName = (typeof PROVIDERS)[number];

// API addresses are deliberately not configurable here: a repo must not be able to redirect your key.
const ConfigSchema = z.strictObject({
  $schema: z.string().optional(),
  rules: z.partialRecord(z.enum(RULE_IDS), z.enum(["fail", "warn", "info", "off"])).default({}),
  /** Globs of files to leave out of every check. */
  ignore: z.array(z.string()).default([]),
  packages: z
    .strictObject({
      minAgeDays: z.number().int().nonnegative().default(30),
      minWeeklyDownloads: z.number().int().nonnegative().default(500),
      /** npm scopes that live on a private registry, e.g. "@acme". Never looked up. */
      privateScopes: z.array(z.string().regex(/^@[^/]+$/, 'must look like "@scope"')).default([]),
      /** Package names to skip, e.g. private packages or bundler aliases. */
      ignore: z.array(z.string()).default([]),
    })
    .prefault({}),
  spec: z
    .strictObject({
      provider: z.enum(PROVIDERS).optional(),
      model: z.string().min(1).optional(),
      /** The audit stops with an error above this size. It never trims the diff on its own. */
      maxInputTokens: z.number().int().positive().default(100_000),
    })
    .prefault({}),
  /** Behaviour of the Claude Code Stop hook. */
  hook: z
    .strictObject({
      /** Compare each turn's changes with your prompts. Costs one LLM call per turn that changes code. */
      audit: z.boolean().default(true),
      /** How often Claude may be sent back per prompt before it is allowed to stop. */
      maxBlocks: z.number().int().min(0).max(5).default(2),
    })
    .prefault({}),
});

export type Config = z.infer<typeof ConfigSchema>;

export function parseConfig(value: unknown): Config {
  const result = ConfigSchema.safeParse(value);
  if (!result.success) throw new VerdictError(`${CONFIG_FILE} is invalid:\n${z.prettifyError(result.error)}`);
  return result.data;
}

export function loadConfig(root: string): Config {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, CONFIG_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return parseConfig({});
    throw new VerdictError(`Could not read ${CONFIG_FILE}: ${(error as Error).message}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new VerdictError(`${CONFIG_FILE} is not valid JSON: ${(error as Error).message}`);
  }
  return parseConfig(value);
}

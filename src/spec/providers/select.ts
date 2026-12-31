import { type Config, PROVIDERS, type ProviderName } from "../../core/config.js";
import { VerdictError } from "../../core/finding.js";
import type { LlmProvider } from "./types.js";

export interface ProviderChoice {
  name: ProviderName;
  model: string;
}

/** Nothing was configured, as opposed to configured wrongly. */
export class NoProviderError extends VerdictError {
  override name = "NoProviderError";
}

const DEFAULT_MODEL = { anthropic: "claude-opus-5-6", openai: "gpt-6.3-astra", ollama: null } as const;

/** Flag, then VERDICT_* variables, then config, then whichever API key is set. */
export function chooseProvider(flags: { provider?: string; model?: string }, config: Config, env: NodeJS.ProcessEnv): ProviderChoice {
  const wanted = flags.provider ?? (env.VERDICT_PROVIDER || undefined);
  if (wanted !== undefined && !(PROVIDERS as readonly string[]).includes(wanted)) {
    throw new VerdictError(`Unknown provider "${wanted}". Use one of: ${PROVIDERS.join(", ")}.`);
  }
  const name = (wanted as ProviderName | undefined) ?? config.spec.provider ?? (env.ANTHROPIC_API_KEY ? "anthropic" : env.OPENAI_API_KEY ? "openai" : undefined);
  if (!name) {
    throw new NoProviderError(
      "The spec audit needs a model. Set ANTHROPIC_API_KEY or OPENAI_API_KEY, or use a local one: --provider ollama --model <name>.\nTo see what would be sent without sending it, add --dry-run.",
    );
  }
  // A model from the config belongs to the config's provider, not to one picked by a flag.
  const configured = config.spec.provider === undefined || config.spec.provider === name ? config.spec.model : undefined;
  const model = flags.model ?? (env.VERDICT_MODEL || undefined) ?? configured ?? DEFAULT_MODEL[name];
  if (!model) throw new VerdictError("Ollama needs a model name. Add --model <name>, for one you have pulled.");
  return { name, model };
}

/** Loads only the chosen provider, so runs without an audit never pay for the SDK. */
export async function createProvider({ name, model }: ProviderChoice, env: NodeJS.ProcessEnv): Promise<LlmProvider> {
  if (name === "anthropic") return new (await import("./anthropic.js")).AnthropicProvider(model);
  if (name === "openai") {
    if (!env.OPENAI_API_KEY) throw new VerdictError("OPENAI_API_KEY is not set.");
    return new (await import("./openai.js")).OpenAiProvider(model, env.OPENAI_API_KEY, env.OPENAI_BASE_URL || undefined);
  }
  const { OllamaProvider, ollamaUrl } = await import("./ollama.js");
  return new OllamaProvider(model, ollamaUrl(env.OLLAMA_HOST));
}

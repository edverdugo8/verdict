import type { ProviderName } from "../../core/config.js";
import type { AuditPrompt } from "../prompt.js";

export interface AuditAnswer {
  /** The model's raw JSON text. The caller validates it. */
  text: string;
  /** The model that actually answered. */
  model: string;
  inputTokens?: number;
  outputTokens?: number;
}

export interface LlmProvider {
  readonly name: ProviderName;
  readonly model: string;
  /** Throws on refusals, cut-off answers and transport errors. Never returns a partial answer. */
  audit(prompt: AuditPrompt): Promise<AuditAnswer>;
}

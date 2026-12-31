import Anthropic, { type ClientOptions } from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { AuditPrompt } from "../prompt.js";
import { AuditSchema } from "../schema.js";
import type { AuditAnswer, LlmProvider } from "./types.js";

export class AnthropicProvider implements LlmProvider {
  readonly name = "anthropic";

  constructor(
    readonly model: string,
    private readonly options: ClientOptions = {},
  ) {}

  async audit(prompt: AuditPrompt): Promise<AuditAnswer> {
    try {
      // The API can end a response with this stop reason in rare cases, and resending can succeed.
      return (await this.send(prompt)) ?? (await this.send(prompt)) ?? fail("could not produce an answer in the required format");
    } catch (error) {
      throw explain(error, this.model);
    }
  }

  /** Returns null when the API reports that the output did not match the schema. */
  private async send(prompt: AuditPrompt): Promise<AuditAnswer | null> {
    const client = new Anthropic(this.options);
    // Only the schema is passed on. The helper's own parser would run before stop_reason can be checked.
    const { type, schema } = betaZodOutputFormat(AuditSchema);
    const supportsEffort = !/haiku-4|sonnet-4-5/.test(this.model);
    const message = await client.beta.messages
      .stream({
        model: this.model,
        max_tokens: 64_000,
        betas: ["server-side-fallback-2026-07-01"],
        // Security-related diffs can trip a safety classifier. This lets the API retry on another model.
        fallbacks: "default",
        output_config: { format: { type, schema }, ...(supportsEffort ? { effort: "medium" as const } : {}) },
        system: prompt.system,
        messages: [{ role: "user", content: prompt.user }],
      })
      .finalMessage();

    if (message.stop_reason === "schema_enforcement_failed") return null;
    if (message.stop_reason === "refusal") fail(`declined to review this change${message.stop_details?.type === "refusal" && message.stop_details.category ? ` (${message.stop_details.category})` : ""}`);
    if (message.stop_reason !== "end_turn") fail(`stopped before finishing its answer (${message.stop_reason})`);
    // After a fallback, text before the marker belongs to the model that declined.
    const from = message.content.findLastIndex((block) => block.type === "fallback") + 1;
    const text = message.content.slice(from).flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
    const { input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens } = message.usage;
    return {
      text,
      model: message.model,
      inputTokens: input_tokens + (cache_creation_input_tokens ?? 0) + (cache_read_input_tokens ?? 0),
      outputTokens: output_tokens,
    };
  }
}

class AnswerError extends Error {}
function fail(message: string): never {
  throw new AnswerError(message);
}

function explain(error: unknown, model: string): Error {
  if (error instanceof AnswerError) return new Error(`${model} ${error.message}`);
  if (error instanceof Anthropic.AuthenticationError) return new Error("Anthropic rejected the credentials. Check ANTHROPIC_API_KEY");
  if (error instanceof Anthropic.PermissionDeniedError) return new Error(`this Anthropic account may not use ${model}`);
  if (error instanceof Anthropic.NotFoundError) return new Error(`Anthropic has no model called "${model}"`);
  if (error instanceof Anthropic.RateLimitError) return new Error("Anthropic's rate limit was reached. Try again shortly");
  if (error instanceof Anthropic.APIConnectionError) return new Error("could not reach the Anthropic API");
  if (error instanceof Anthropic.APIError && error.status !== undefined) return new Error(`the Anthropic API answered ${error.status}: ${bodyMessage(error.error) ?? error.message}`);
  if (error instanceof Anthropic.AnthropicError) return new Error(`Anthropic request failed: ${error.message}`);
  return error instanceof Error ? error : new Error(String(error));
}

function bodyMessage(body: unknown): string | undefined {
  const message = (body as { error?: { message?: unknown } } | undefined)?.error?.message;
  return typeof message === "string" ? message : undefined;
}

import { z } from "zod";
import type { AuditPrompt } from "../prompt.js";
import { auditJsonSchema } from "../schema.js";
import { postJson } from "./http.js";
import type { AuditAnswer, LlmProvider } from "./types.js";

const Reply = z.object({
  message: z.object({ content: z.string() }),
  done: z.boolean(),
  done_reason: z.string().optional(),
  prompt_eval_count: z.number().optional(),
  eval_count: z.number().optional(),
});
const Failure = z.object({ error: z.string() });
const ANSWER_TOKENS = 8192;

/** Accepts the forms OLLAMA_HOST allows: `host`, `host:port`, `:port` and full URLs. */
export function ollamaUrl(host: string | undefined): string {
  let value = host?.trim() || "127.0.0.1:11434";
  if (!/^https?:\/\//.test(value)) {
    if (value.startsWith(":")) value = `127.0.0.1${value}`;
    if (!/:\d+$/.test(value)) value += ":11434";
    value = `http://${value}`;
  }
  // The server's "listen everywhere" address is not one you can connect to on every system.
  return value.replace("//0.0.0.0", "//127.0.0.1").replace(/\/+$/, "");
}

export class OllamaProvider implements LlmProvider {
  readonly name = "ollama";

  constructor(
    readonly model: string,
    private readonly baseUrl = ollamaUrl(undefined),
  ) {}

  async audit(prompt: AuditPrompt): Promise<AuditAnswer> {
    const reply = await postJson(`${this.baseUrl}/api/chat`, {}, {
      model: this.model,
      stream: false,
      format: auditJsonSchema(),
      // By default Ollama uses a small context and silently drops what does not fit.
      // Ask for enough room, and for an error instead of a trimmed prompt.
      truncate: false,
      shift: false,
      options: { num_ctx: Math.ceil((prompt.estimatedTokens * 1.2 + ANSWER_TOKENS) / 4096) * 4096, temperature: 0 },
      messages: [
        { role: "system", content: prompt.system },
        { role: "user", content: prompt.user },
      ],
    });
    if (reply.status !== 200) {
      const detail = Failure.safeParse(reply.body);
      if (reply.status === 404) throw new Error(`Ollama does not have "${this.model}". Run: ollama pull ${this.model}`);
      throw new Error(`Ollama answered ${reply.status}${detail.success ? `: ${detail.data.error}` : ""}`);
    }
    const parsed = Reply.safeParse(reply.body);
    if (!parsed.success) throw new Error("Ollama sent an unexpected response");
    const { message, done, done_reason, prompt_eval_count, eval_count } = parsed.data;
    if (!done || (done_reason !== undefined && done_reason !== "stop")) throw new Error(`${this.model} stopped before finishing its answer (${done_reason ?? "not done"})`);
    return {
      text: message.content,
      model: this.model,
      ...(prompt_eval_count === undefined ? {} : { inputTokens: prompt_eval_count }),
      ...(eval_count === undefined ? {} : { outputTokens: eval_count }),
    };
  }
}

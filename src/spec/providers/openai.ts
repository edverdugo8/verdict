import { z } from "zod";
import type { AuditPrompt } from "../prompt.js";
import { auditJsonSchema } from "../schema.js";
import { postJson } from "./http.js";
import type { AuditAnswer, LlmProvider } from "./types.js";

const Reply = z.object({
  status: z.string(),
  model: z.string().optional(),
  error: z.object({ message: z.string() }).nullish(),
  incomplete_details: z.object({ reason: z.string().optional() }).nullish(),
  output: z.array(
    z.object({
      type: z.string(),
      content: z.array(z.object({ type: z.string(), text: z.string().optional(), refusal: z.string().optional() })).nullish().catch(undefined),
    }),
  ),
  usage: z.object({ input_tokens: z.number(), output_tokens: z.number() }).nullish().catch(undefined),
});
const Failure = z.object({ error: z.object({ message: z.string() }) });

export class OpenAiProvider implements LlmProvider {
  readonly name = "openai";

  constructor(
    readonly model: string,
    private readonly apiKey: string,
    private readonly baseUrl = "https://api.openai.com/v1",
  ) {}

  async audit(prompt: AuditPrompt): Promise<AuditAnswer> {
    const reply = await postJson(
      `${this.baseUrl.replace(/\/+$/, "")}/responses`,
      { authorization: `Bearer ${this.apiKey}` },
      {
        model: this.model,
        instructions: prompt.system,
        input: prompt.user,
        store: false,
        // Older chat models reject this field.
        ...(/^(?:gpt-[5-9]|o\d)/.test(this.model) ? { reasoning: { effort: "medium" } } : {}),
        text: { format: { type: "json_schema", name: "spec_audit", strict: true, schema: auditJsonSchema() } },
      },
    );
    if (reply.status !== 200) {
      if (reply.status === 401) throw new Error("OpenAI rejected the credentials. Check OPENAI_API_KEY");
      const detail = Failure.safeParse(reply.body);
      throw new Error(`the OpenAI API answered ${reply.status}${detail.success ? `: ${detail.data.error.message}` : ""}`);
    }
    const parsed = Reply.safeParse(reply.body);
    if (!parsed.success) throw new Error("the OpenAI API sent an unexpected response");
    const { status, error, incomplete_details, output, usage, model } = parsed.data;
    const parts = output.filter((item) => item.type === "message").flatMap((item) => item.content ?? []);
    if (parts.some((part) => part.type === "refusal")) throw new Error(`${this.model} declined to review this change`);
    if (status !== "completed") throw new Error(`${this.model} stopped before finishing its answer (${error?.message ?? incomplete_details?.reason ?? status})`);
    return {
      text: parts.flatMap((part) => (part.type === "output_text" ? [part.text ?? ""] : [])).join(""),
      model: model ?? this.model,
      ...(usage ? { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens } : {}),
    };
  }
}

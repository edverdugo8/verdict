import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, test } from "vitest";
import type { AuditPrompt } from "../../src/spec/prompt.js";
import { AnthropicProvider } from "../../src/spec/providers/anthropic.js";
import { OllamaProvider, ollamaUrl } from "../../src/spec/providers/ollama.js";
import { OpenAiProvider } from "../../src/spec/providers/openai.js";
import { chooseProvider } from "../../src/spec/providers/select.js";
import { config } from "../helpers.js";

const PROMPT: AuditPrompt = { system: "SYS", user: "USER", estimatedTokens: 1000, omitted: [] };
const JSON_TEXT = '{"requirements":[],"scope_creep":[],"risks":[]}';

interface Call {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, any>;
}
const servers: http.Server[] = [];
afterAll(() => servers.forEach((s) => (s.closeAllConnections(), s.close())));

/** A local stand-in for a provider's API. The last reply repeats. */
async function api(...replies: { status?: number; json?: unknown; sse?: object[] }[]) {
  const calls: Call[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const reply = replies[Math.min(calls.length, replies.length - 1)] ?? {};
      calls.push({ path: req.url ?? "", headers: req.headers, body: JSON.parse(raw) });
      res.writeHead(reply.status ?? 200, { "content-type": reply.sse ? "text/event-stream" : "application/json", "retry-after-ms": "1" });
      res.end(reply.sse ? reply.sse.map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join("") : JSON.stringify(reply.json));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls };
}

/** The events of one streamed message. */
function message(stop_reason: string, blocks: object[], stop_details: object | null = null) {
  return {
    sse: [
      { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-opus-5-6", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } },
      ...blocks.flatMap((block, index) => {
        const text = (block as { text?: string }).text;
        return [
          { type: "content_block_start", index, content_block: text === undefined ? block : { type: "text", text: "" } },
          ...(text === undefined ? [] : [{ type: "content_block_delta", index, delta: { type: "text_delta", text } }]),
          { type: "content_block_stop", index },
        ];
      }),
      { type: "message_delta", delta: { stop_reason, stop_sequence: null, stop_details }, usage: { output_tokens: 42 } },
      { type: "message_stop" },
    ],
  };
}
const text = (t: string) => ({ type: "text", text: t });

describe("anthropic", () => {
  const audit = (url: string, model = "claude-opus-5-6") => new AnthropicProvider(model, { baseURL: url, apiKey: "test" }).audit(PROMPT);

  test("sends the schema, effort and fallback, and reads the answer", async () => {
    const { url, calls } = await api(message("end_turn", [text(JSON_TEXT)]));
    expect(await audit(url)).toEqual({ text: JSON_TEXT, model: "claude-opus-5-6", inputTokens: 100, outputTokens: 42 });
    expect(calls[0]?.body).toMatchObject({ model: "claude-opus-5-6", stream: true, fallbacks: "default", system: "SYS", output_config: { effort: "medium", format: { type: "json_schema", schema: { type: "object", additionalProperties: false } } } });
    expect(calls[0]?.headers["anthropic-beta"]).toContain("server-side-fallback-2026-07-01");
  });

  test("after a fallback, only the second model's text counts", async () => {
    const { url } = await api(message("end_turn", [text('{"requ'), { type: "fallback", from: { model: "claude-opus-5-6" }, to: { model: "claude-opus-4-8" } }, text(JSON_TEXT)]));
    expect((await audit(url)).text).toBe(JSON_TEXT);
  });

  test("a schema failure is resent once", async () => {
    const once = await api(message("schema_enforcement_failed", [text("{")]), message("end_turn", [text(JSON_TEXT)]));
    expect((await audit(once.url)).text).toBe(JSON_TEXT);
    const always = await api(message("schema_enforcement_failed", [text("{")]));
    await expect(audit(always.url)).rejects.toThrow("required format");
    expect(always.calls).toHaveLength(2);
  });

  test("refusals and cut-off answers are errors", async () => {
    await expect(audit((await api(message("refusal", [], { type: "refusal", category: "cyber", explanation: null }))).url)).rejects.toThrow("claude-opus-5-6 declined to review this change (cyber)");
    await expect(audit((await api(message("max_tokens", [text('{"requirements":[')]))).url)).rejects.toThrow("stopped before finishing its answer (max_tokens)");
  });

  test("api errors are explained", async () => {
    const error = (status: number, msg = "nope") => api({ status, json: { type: "error", error: { type: "x", message: msg } } });
    await expect(audit((await error(401)).url)).rejects.toThrow("ANTHROPIC_API_KEY");
    await expect(audit((await error(404)).url, "claude-nope")).rejects.toThrow('no model called "claude-nope"');
    await expect(audit((await error(400, "credit balance is too low")).url)).rejects.toThrow("answered 400: credit balance is too low");
    await expect(audit("http://127.0.0.1:1")).rejects.toThrow("could not reach");
  });

  test("older small models get no effort setting", async () => {
    const { url, calls } = await api(message("end_turn", [text(JSON_TEXT)]));
    await audit(url, "claude-haiku-4-5");
    expect(calls[0]?.body.output_config).not.toHaveProperty("effort");
  });
});

describe("openai", () => {
  const audit = (url: string, model = "gpt-6.3-astra") => new OpenAiProvider(model, "sk-test", `${url}/v1/`).audit(PROMPT);
  const reply = (content: object[], extra = {}) => ({ json: { status: "completed", model: "gpt-6.3-astra-x", error: null, incomplete_details: null, output: [{ type: "reasoning", summary: [] }, { type: "message", content }], usage: { input_tokens: 9, output_tokens: 3 }, ...extra } });

  test("sends a strict schema, does not store, and reads the answer", async () => {
    const { url, calls } = await api(reply([{ type: "output_text", text: JSON_TEXT }]));
    expect(await audit(url)).toEqual({ text: JSON_TEXT, model: "gpt-6.3-astra-x", inputTokens: 9, outputTokens: 3 });
    expect(calls[0]).toMatchObject({ path: "/v1/responses", headers: { authorization: "Bearer sk-test" }, body: { instructions: "SYS", input: "USER", store: false, reasoning: { effort: "medium" }, text: { format: { type: "json_schema", strict: true } } } });
    await audit(url, "gpt-4o");
    expect(calls[1]?.body).not.toHaveProperty("reasoning");
  });

  test("refusals, cut-off answers and api errors", async () => {
    await expect(audit((await api(reply([{ type: "refusal", refusal: "no" }]))).url)).rejects.toThrow("declined");
    await expect(audit((await api(reply([{ type: "output_text", text: "{" }], { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }))).url)).rejects.toThrow("(max_output_tokens)");
    await expect(audit((await api({ status: 401, json: {} })).url)).rejects.toThrow("OPENAI_API_KEY");
    await expect(audit((await api({ status: 429, json: { error: { message: "quota" } } })).url)).rejects.toThrow("answered 429: quota");
    await expect(audit((await api({ json: "?" })).url)).rejects.toThrow("unexpected response");
    await expect(audit("http://127.0.0.1:1")).rejects.toThrow("could not reach 127.0.0.1:1 (ECONNREFUSED)");
  });
});

describe("ollama", () => {
  const audit = (url: string) => new OllamaProvider("qwen", url).audit(PROMPT);

  test("asks for enough context and forbids trimming", async () => {
    const { url, calls } = await api({ json: { message: { role: "assistant", content: JSON_TEXT }, done: true, done_reason: "stop", prompt_eval_count: 5, eval_count: 6 } });
    expect(await audit(url)).toEqual({ text: JSON_TEXT, model: "qwen", inputTokens: 5, outputTokens: 6 });
    expect(calls[0]).toMatchObject({ path: "/api/chat", body: { stream: false, truncate: false, shift: false, format: { type: "object" }, options: { num_ctx: 12288 } } });
  });

  test("missing models and cut-off answers", async () => {
    await expect(audit((await api({ status: 404, json: { error: "model 'qwen' not found" } })).url)).rejects.toThrow("ollama pull qwen");
    await expect(audit((await api({ json: { message: { content: "{" }, done: true, done_reason: "length" } })).url)).rejects.toThrow("(length)");
    await expect(audit((await api({ status: 400, json: { error: "exceeds context" } })).url)).rejects.toThrow("answered 400: exceeds context");
  });

  test("host formats", () => {
    expect([undefined, "", "box", "box:1", ":99", "0.0.0.0", "https://x.io/"].map(ollamaUrl)).toEqual(["http://127.0.0.1:11434", "http://127.0.0.1:11434", "http://box:11434", "http://box:1", "http://127.0.0.1:99", "http://127.0.0.1:11434", "https://x.io"]);
  });
});

test("which provider and model are chosen", () => {
  const pick = (flags: object, conf: object, env: object) => {
    const { name, model } = chooseProvider(flags, config({ spec: conf }), env as NodeJS.ProcessEnv);
    return `${name} ${model}`;
  };
  const both = { ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "b" };
  expect(pick({}, {}, both)).toBe("anthropic claude-opus-5-6");
  expect(pick({}, {}, { OPENAI_API_KEY: "b" })).toBe("openai gpt-6.3-astra");
  expect(pick({}, { provider: "ollama", model: "q" }, both)).toBe("ollama q");
  expect(pick({}, { model: "claude-sonnet-5-6" }, both)).toBe("anthropic claude-sonnet-5-6");
  expect(pick({ provider: "openai" }, { provider: "ollama", model: "q" }, both)).toBe("openai gpt-6.3-astra");
  expect(pick({ model: "m" }, { model: "c" }, { ...both, VERDICT_PROVIDER: "openai", VERDICT_MODEL: "e" })).toBe("openai m");
  expect(() => pick({}, {}, {})).toThrow("ANTHROPIC_API_KEY");
  expect(() => pick({ provider: "ollama" }, {}, {})).toThrow("--model");
  expect(() => pick({}, {}, { VERDICT_PROVIDER: "nope" })).toThrow("Unknown provider");
});

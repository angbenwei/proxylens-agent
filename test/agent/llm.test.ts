import { describe, expect, it, vi } from "vitest";
import { createAnthropicLlm } from "../../src/agent/llm/anthropic.js";
import { createOpenAiLlm } from "../../src/agent/llm/openai.js";
import { TOOL_DEFS } from "../../src/agent/tools.js";

const request = {
  system: "system prompt",
  messages: [
    { role: "user" as const, content: "start" },
    {
      role: "assistant" as const,
      text: "Searching.",
      reasoning: "prior reasoning",
      toolCalls: [{ id: "call-1", name: "lookupCompany", input: { ticker: "TSLA" } }]
    },
    { role: "tool_results" as const, results: [{ id: "call-1", name: "lookupCompany", content: "{\"cik\":\"1318605\"}" }] }
  ],
  tools: TOOL_DEFS,
  toolChoice: { name: "finish" } as const
};

describe("LLM provider adapters", () => {
  it("maps Anthropic request/response, including assistant calls and tool results", async () => {
    let url = "";
    let init: RequestInit | undefined;
    const fetch = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      url = String(input);
      init = options;
      return new Response(JSON.stringify({
        content: [
          { type: "text", text: "Next step." },
          { type: "tool_use", id: "call-2", name: "finish", input: { summary: "done" } }
        ]
      }));
    }) as typeof globalThis.fetch;
    const llm = createAnthropicLlm({ apiKey: "test-key", fetch });
    const result = await llm.next(request);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const messages = body.messages as Array<Record<string, unknown>>;
    const assistant = messages[1]!;
    const toolReply = messages[2]!;

    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(new Headers(init?.headers).get("x-api-key")).toBe("test-key");
    expect(new Headers(init?.headers).get("anthropic-version")).toBe("2023-06-01");
    expect(body.tool_choice).toEqual({ type: "tool", name: "finish" });
    expect((body.tools as unknown[]).length).toBe(TOOL_DEFS.length);
    expect(assistant).toMatchObject({ role: "assistant", content: [
      { type: "text", text: "Searching." },
      { type: "tool_use", id: "call-1", name: "lookupCompany" }
    ] });
    expect(toolReply).toMatchObject({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "call-1", content: "{\"cik\":\"1318605\"}" }]
    });
    expect(result).toEqual({
      text: "Next step.",
      toolCalls: [{ id: "call-2", name: "finish", input: { summary: "done" } }]
    });
  });

  it("maps OpenAI-compatible request/response and tolerates invalid tool arguments", async () => {
    let url = "";
    let init: RequestInit | undefined;
    const fetch = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      url = String(input);
      init = options;
      return new Response(JSON.stringify({
        choices: [{
          message: {
          content: "Next step.",
          reasoning_content: "next reasoning",
            tool_calls: [{ id: "call-2", function: { name: "finish", arguments: "{bad json" } }]
          }
        }]
      }));
    }) as typeof globalThis.fetch;
    const llm = createOpenAiLlm({ baseUrl: "https://api.example/v1///", apiKey: "test-key", model: "test-model", fetch });
    const result = await llm.next(request);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const messages = body.messages as Array<Record<string, unknown>>;

    expect(url).toBe("https://api.example/v1/chat/completions");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-key");
    expect(body.tool_choice).toEqual({ type: "function", function: { name: "finish" } });
    expect(messages[0]).toEqual({ role: "system", content: "system prompt" });
    expect(messages[2]).toMatchObject({ role: "assistant", content: "Searching.", tool_calls: [
      { id: "call-1", function: { name: "lookupCompany", arguments: "{\"ticker\":\"TSLA\"}" } }
    ] });
    expect(messages[2]?.reasoning_content).toBe("prior reasoning");
    expect(messages.slice(3)).toEqual([{ role: "tool", tool_call_id: "call-1", content: "{\"cik\":\"1318605\"}" }]);
    expect(result.text).toBe("Next step.");
    expect(result.reasoning).toBe("next reasoning");
    expect(result.toolCalls[0]?.input.__parseError).toContain("valid JSON");
  });

  it("maps any tool choice for Anthropic", async () => {
    let init: RequestInit | undefined;
    const fetch = vi.fn(async (_input: RequestInfo | URL, options?: RequestInit) => {
      init = options;
      return new Response(JSON.stringify({ content: [] }));
    }) as typeof globalThis.fetch;
    const llm = createAnthropicLlm({ apiKey: "test-key", fetch });
    await llm.next({ ...request, toolChoice: "any" });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;

    expect(body.tool_choice).toEqual({ type: "any" });
  });

  it("retries forced tool_choice with auto when the provider rejects it", async () => {
    const requests: RequestInit[] = [];
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(init!);
      if (requests.length === 1) {
        return new Response('{"error":"unsupported tool_choice in thinking mode"}', { status: 400 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "done" } }] }));
    }) as typeof globalThis.fetch;
    const llm = createOpenAiLlm({
      baseUrl: "https://api.example/v1",
      apiKey: "test-key",
      model: "test-model",
      extraBody: { thinking: { type: "disabled" } },
      fetch
    });
    const result = await llm.next({ ...request, toolChoice: "any" });
    const first = JSON.parse(String(requests[0]?.body)) as Record<string, unknown>;
    const second = JSON.parse(String(requests[1]?.body)) as Record<string, unknown>;

    expect(requests).toHaveLength(2);
    expect(first.tool_choice).toBe("required");
    expect(second.tool_choice).toBe("auto");
    expect(second.thinking).toEqual({ type: "disabled" });
    expect(result.text).toBe("done");
  });
});

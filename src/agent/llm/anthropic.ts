import type { Llm, Msg, ToolCall, ToolDef } from "./types.js";

function asInput(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new Error("Request aborted"));
    }, { once: true });
  });
}

function mapMessages(messages: Msg[]): Array<{ role: "user" | "assistant"; content: unknown }> {
  return messages.map((message) => {
    if (message.role === "user") return { role: "user", content: message.content };
    if (message.role === "assistant") {
      const content: Array<Record<string, unknown>> = [];
      if (message.text) content.push({ type: "text", text: message.text });
      for (const call of message.toolCalls) {
        content.push({ type: "tool_use", id: call.id, name: call.name, input: call.input });
      }
      return { role: "assistant", content };
    }
    return {
      role: "user",
      content: message.results.map((result) => ({
        type: "tool_result",
        tool_use_id: result.id,
        content: result.content,
        is_error: result.isError ?? false
      }))
    };
  });
}

export function createAnthropicLlm(options: {
  apiKey: string;
  model?: string;
  fetch?: typeof fetch;
}): Llm {
  const fetchImpl = options.fetch ?? fetch;
  return {
    name: "anthropic",
    async next(req) {
      const body = {
        model: options.model ?? "claude-haiku-5-5",
        max_tokens: 1500,
        system: req.system,
        tools: req.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          input_schema: tool.input_schema
        })),
        tool_choice: req.toolChoice === "auto" || !req.toolChoice
          ? { type: "auto" }
          : req.toolChoice === "any"
            ? { type: "any" }
            : { type: "tool", name: req.toolChoice.name },
        messages: mapMessages(req.messages)
      };
      let response: Response | undefined;
      let errorBody = "";
      for (let attempt = 0; attempt < 2; attempt++) {
        response = await fetchImpl("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: {
            "x-api-key": options.apiKey,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json"
          },
          body: JSON.stringify(body),
          signal: req.signal
        });
        if (response.ok) break;
        errorBody = (await response.text()).slice(0, 500);
        const retryable = response.status === 429 || response.status === 529 || response.status >= 500;
        if (attempt === 0 && retryable) {
          await pause(2_000, req.signal);
          continue;
        }
        throw new Error(`Anthropic API returned ${response.status}: ${errorBody}`);
      }
      if (!response?.ok) throw new Error(`Anthropic API request failed: ${errorBody}`);
      const data = await response.json() as { content?: Array<Record<string, unknown>> };
      const blocks = data.content ?? [];
      const text = blocks.filter((block) => block.type === "text")
        .map((block) => String(block.text ?? "")).join("\n");
      const toolCalls: ToolCall[] = blocks
        .filter((block) => block.type === "tool_use")
        .map((block) => ({
          id: String(block.id ?? ""),
          name: String(block.name ?? ""),
          input: asInput(block.input)
        }));
      return { ...(text ? { text } : {}), toolCalls };
    }
  };
}

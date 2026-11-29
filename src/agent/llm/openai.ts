import type { Llm, Msg, ToolCall } from "./types.js";

function asInput(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function mapMessages(messages: Msg[]): Array<Record<string, unknown>> {
  return messages.flatMap((message): Array<Record<string, unknown>> => {
    if (message.role === "user") return [{ role: "user", content: message.content }];
    if (message.role === "assistant") {
      return [{
        role: "assistant",
        content: message.text ?? null,
        ...(message.reasoning !== undefined ? { reasoning_content: message.reasoning } : {}),
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.input) }
        }))
      }];
    }
    return message.results.map((result) => ({
      role: "tool",
      tool_call_id: result.id,
      content: result.content
    }));
  });
}

export function createOpenAiLlm(options: {
  baseUrl: string;
  apiKey: string;
  model: string;
  extraBody?: Record<string, unknown>;
  fetch?: typeof fetch;
}): Llm {
  const fetchImpl = options.fetch ?? fetch;
  const endpoint = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  return {
    name: "openai-compatible",
    async next(req) {
      const baseBody = {
        model: options.model,
        messages: [{ role: "system", content: req.system }, ...mapMessages(req.messages)],
        tools: req.tools.map((tool) => ({
          type: "function",
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.input_schema
          }
        })),
      };
      const forcedTool = req.toolChoice !== undefined && req.toolChoice !== "auto";
      const requestedChoice = req.toolChoice === "any"
        ? "required"
        : typeof req.toolChoice === "object"
          ? { type: "function", function: { name: req.toolChoice.name } }
          : "auto";
      const makeBody = (toolChoice: unknown): Record<string, unknown> => ({
        ...baseBody,
        ...options.extraBody,
        tool_choice: toolChoice
      });
      const makeRequest = (toolChoice: unknown): Promise<Response> => fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          "content-type": "application/json"
        },
        body: JSON.stringify(makeBody(toolChoice)),
        signal: req.signal
      });
      let response = await makeRequest(requestedChoice);
      let detail = "";
      if (!response.ok) {
        detail = await response.text();
        if (response.status === 400 && forcedTool && /tool_choice/i.test(detail)) {
          response = await makeRequest("auto");
          if (!response.ok) detail = await response.text();
        }
        if (!response.ok) {
          throw new Error(`OpenAI-compatible API returned ${response.status}: ${detail.slice(0, 500)}`);
        }
      }
      const data = await response.json() as {
        choices?: Array<{ message?: {
          content?: string | null;
          reasoning_content?: string;
          tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
        } }>;
      };
      const message = data.choices?.[0]?.message;
      const toolCalls: ToolCall[] = (message?.tool_calls ?? []).map((call) => {
        let input: Record<string, unknown>;
        try {
          input = asInput(JSON.parse(call.function?.arguments ?? "{}"));
        } catch {
          input = { __parseError: "Tool arguments were not valid JSON" };
        }
        return {
          id: String(call.id ?? ""),
          name: String(call.function?.name ?? ""),
          input
        };
      });
      return {
        ...(message?.content ? { text: message.content } : {}),
        ...(typeof message?.reasoning_content === "string" ? { reasoning: message.reasoning_content } : {}),
        toolCalls
      };
    }
  };
}

export type ToolCall = {
  id: string;
  name: string;
  input: Record<string, unknown>;
};

export type Msg =
  | { role: "user"; content: string }
  | { role: "assistant"; text?: string; reasoning?: string; toolCalls: ToolCall[] }
  | {
      role: "tool_results";
      results: { id: string; name: string; content: string; isError?: boolean }[];
    };

export type ToolDef = {
  name: string;
  description: string;
  input_schema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
};

export interface Llm {
  name: string;
  next(req: {
    system: string;
    messages: Msg[];
    tools: ToolDef[];
    toolChoice?: "auto" | "any" | { name: string };
    signal?: AbortSignal;
  }): Promise<{ text?: string; reasoning?: string; toolCalls: ToolCall[] }>;
}

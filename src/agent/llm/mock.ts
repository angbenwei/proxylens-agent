import type { Llm, Msg, ToolCall } from "./types.js";

type HistoryItem = { call: ToolCall; result?: unknown; isError?: boolean };

function parseResult(content: string): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch {
    return undefined;
  }
}

function getHistory(messages: Msg[]): HistoryItem[] {
  const calls = messages.flatMap((message) => message.role === "assistant" ? message.toolCalls : []);
  const results = new Map<string, { result: unknown; isError?: boolean }>();
  for (const message of messages) {
    if (message.role !== "tool_results") continue;
    for (const result of message.results) {
      results.set(result.id, { result: parseResult(result.content), isError: result.isError });
    }
  }
  return calls.map((call) => ({ call, ...results.get(call.id) }));
}

function arrayValue(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> =>
    item !== null && typeof item === "object"
  ) : [];
}

function firstHtmlUrl(result: unknown): string | undefined {
  return arrayValue(result)
    .map((item) => String(item.url ?? ""))
    .find((url) => /\.html?$/i.test(new URL(url).pathname));
}

function firstPassage(result: unknown): Record<string, unknown> | undefined {
  return arrayValue(result)[0];
}

function getText(item: Record<string, unknown> | undefined): string {
  return typeof item?.text === "string" ? item.text : "";
}

function words(text: string): string[] {
  return text.trim().split(/\s+/).filter(Boolean);
}

function trimWords(text: string, limit: number): string {
  return words(text).slice(0, limit).join(" ");
}

function resultCall(history: HistoryItem[], name: string, index: number): HistoryItem | undefined {
  return history.filter((item) => item.call.name === name)[index];
}

function makeCall(id: number, name: string, input: Record<string, unknown>): ToolCall {
  return { id: `mock-${id}`, name, input };
}

function parseCik(messages: Msg[]): string {
  const initial = messages.find((message) => message.role === "user");
  const match = initial?.role === "user" ? initial.content.match(/CIK\s+(\d+)/i) : undefined;
  return match?.[1] ?? "";
}

function finishCall(id: number, history: HistoryItem[]): ToolCall {
  const records = history.filter((item) => item.call.name === "recordFinding");
  const accepted = (seedId: string): boolean => records.some((item) =>
    item.call.input.seedId === seedId
    && item.result !== null
    && typeof item.result === "object"
    && (item.result as { ok?: boolean }).ok === true
  );
  return makeCall(id, "finish", {
    summary: "The mock reviewed Tesla filings for evidence related to the selected flags.",
    outcomes: [
      { seedId: "s1", outcome: "nothing_found", note: "Mock run: not investigated." },
      {
        seedId: "s2",
        outcome: accepted("s2") ? "confirmed" : "nothing_found",
        note: accepted("s2") ? "Verified filing evidence was recorded." : "No verified finding was recorded."
      },
      {
        seedId: "s3",
        outcome: accepted("s3") ? "confirmed" : "nothing_found",
        note: accepted("s3") ? "Verified filing evidence was recorded." : "No verified finding was recorded."
      }
    ]
  });
}

function findingInput(seedId: string, passage: string, title: string, claim: string, severity: string, edge: { from: string; to: string; type: string }): Record<string, unknown> {
  const sentence = passage.split(/(?<=[.;])\s+/).find((part) => /xai/i.test(part)) ?? passage;
  let quote = trimWords(sentence, 35);
  if (words(quote).length < 5) quote = trimWords(passage, 30);
  return {
    seedId,
    docId: "",
    quote,
    claim,
    title,
    severity,
    edge
  };
}

function makeBadQuote(passage: string): string {
  const selected = words(passage).slice(0, 12);
  if (selected.length < 5) return "This deliberately fabricated filing quote.";
  selected[Math.min(5, selected.length - 1)] = "definitely_fabricated";
  return selected.join(" ");
}

function callResponse(id: number, call: ToolCall, text?: string): { text?: string; toolCalls: ToolCall[] } {
  return { ...(text ? { text } : {}), toolCalls: [call] };
}

export function createMockLlm(delayMs = 300): Llm {
  return {
    name: "mock",
    async next(req) {
      if (delayMs > 0) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, delayMs);
          req.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new Error("Mock LLM request aborted"));
          }, { once: true });
        });
      }
      const history = getHistory(req.messages);
      const id = history.length + 1;
      const cik = parseCik(req.messages);
      const searches = history.filter((item) => item.call.name === "fullTextSearch");
      const fetches = history.filter((item) => item.call.name === "fetchDocument");
      const passageSearches = history.filter((item) => item.call.name === "searchDocument");
      const findings = history.filter((item) => item.call.name === "recordFinding");
      const last = history.at(-1);

      if (!last) {
        return callResponse(id, makeCall(id, "fullTextSearch", {
          seedId: "s2",
          query: "xAI Holdings",
          cik,
          forms: ["10-K", "10-K/A", "10-Q", "8-K", "DEF 14A"]
        }), "s2: How did Tesla describe the xAI Holdings investment in its filings?");
      }

      if (last.call.name === "fullTextSearch") {
        const searchIndex = searches.length - 1;
        const url = firstHtmlUrl(last.result);
        if (searchIndex === 0 && url) {
          return callResponse(id, makeCall(id, "fetchDocument", { seedId: "s2", url }));
        }
        if (searchIndex === 0) {
          return callResponse(id, makeCall(id, "fullTextSearch", {
            seedId: "s3",
            query: "Redwood Materials",
            cik,
            forms: ["10-K", "10-K/A", "10-Q", "8-K", "DEF 14A"]
          }), "s3: What does Tesla disclose about its dealings with Redwood Materials?");
        }
        if (url) return callResponse(id, makeCall(id, "fetchDocument", { seedId: "s3", url }));
        return callResponse(id, finishCall(id, history));
      }

      if (last.call.name === "fetchDocument") {
        const docId = String((last.result as { docId?: string } | undefined)?.docId ?? "");
        const seedId = fetches.length === 1 ? "s2" : "s3";
        return callResponse(id, makeCall(id, "searchDocument", {
          seedId,
          docId,
          query: seedId === "s2" ? "xAI Holdings investment" : "Redwood Materials"
        }));
      }

      if (last.call.name === "searchDocument") {
        const passage = getText(firstPassage(last.result));
        const seedId = passageSearches.length === 1 ? "s2" : "s3";
        const docId = String(passageSearches.at(-1)?.call.input.docId ?? "");
        if (seedId === "s2") {
          const quote = makeBadQuote(passage);
          return callResponse(id, makeCall(id, "recordFinding", {
            seedId,
            docId,
            quote,
            claim: "A deliberately altered quote should be rejected.",
            title: "Deliberately invalid quote",
            severity: "low"
          }));
        }
        const input = findingInput(
          seedId,
          passage,
          "Tesla's disclosure of dealings with Redwood Materials",
          "Tesla's filing describes its dealings with Redwood Materials.",
          "medium",
          { from: "JB Straubel", to: "Redwood Materials", type: "related_party" }
        );
        input.docId = docId;
        const redwoodSentence = passage.split(/(?<=[.;])\s+/).find((part) => /redwood/i.test(part)) ?? passage;
        input.quote = trimWords(redwoodSentence, 35);
        if (words(String(input.quote)).length < 5) input.quote = trimWords(passage, 30);
        return callResponse(id, makeCall(id, "recordFinding", input));
      }

      if (last.call.name === "recordFinding") {
        if (findings.length === 1) {
          const searchResult = resultCall(history, "searchDocument", 0)?.result;
          const passage = getText(firstPassage(searchResult));
          const searchCall = resultCall(history, "searchDocument", 0)?.call;
          const docId = String(searchCall?.input.docId ?? "");
          const input = findingInput(
            "s2",
            passage,
            "Tesla's disclosure of the xAI Holdings investment",
            "Tesla's own filing describes the xAI Holdings investment.",
            "high",
            { from: "Tesla", to: "xAI Holdings", type: "investment" }
          );
          input.docId = docId;
          return callResponse(id, makeCall(id, "recordFinding", input));
        }
        if (findings.length === 2) {
          return callResponse(id, makeCall(id, "fullTextSearch", {
            seedId: "s3",
            query: "Redwood Materials",
            cik,
            forms: ["10-K", "10-K/A", "10-Q", "8-K", "DEF 14A"]
          }), "s3: What does Tesla disclose about its dealings with Redwood Materials?");
        }
        return callResponse(id, finishCall(id, history));
      }

      return callResponse(id, finishCall(id, history));
    }
  };
}

import { describe, expect, it, vi } from "vitest";
import { runAgent } from "../../src/agent/runAgent.js";
import type { Llm, ToolCall } from "../../src/agent/llm/types.js";
import type { Edgar } from "../../src/edgar/index.js";
import type { Seed } from "../../src/agent/types.js";
import { fakeEdgar, fixtureSeeds, xaiText } from "./helpers.js";

function toolCall(id: string, name: string, input: Record<string, unknown>): ToolCall {
  return { id, name, input };
}

function resultMessages(messages: Parameters<Llm["next"]>[0]["messages"]): Array<Record<string, unknown>> {
  return messages.flatMap((message) => {
    if (message.role !== "tool_results") return [];
    return message.results.map((result) => {
      try {
        return JSON.parse(result.content) as Record<string, unknown>;
      } catch {
        return {};
      }
    });
  });
}

describe("runAgent", () => {
  it("accepts verified evidence, rejects invalid quotes, fills outcomes, and emits every event type", async () => {
    const { edgar } = fakeEdgar();
    const docId = "000000001/xai.htm";
    const calls = [
      toolCall("1", "fullTextSearch", { seedId: "s2", query: "xAI Holdings", cik: "1318605" }),
      toolCall("2", "fetchDocument", {
        seedId: "s2",
        url: "https://www.sec.gov/Archives/edgar/data/1318605/000000001/xai.htm"
      }),
      toolCall("3", "searchDocument", { seedId: "s2", docId, query: "xAI investment" }),
      toolCall("4", "recordFinding", {
        seedId: "s2",
        docId,
        quote: "This fabricated sentence is nowhere in the filing.",
        claim: "fabricated",
        title: "Bad quote",
        severity: "low"
      }),
      toolCall("5", "recordFinding", {
        seedId: "s2",
        docId,
        quote: "The board considered a transaction only after a detailed review",
        claim: "copied seed",
        title: "Copied seed text",
        severity: "low"
      }),
      toolCall("6", "recordFinding", {
        seedId: "s2",
        docId: "missing/doc.htm",
        quote: "Tesla disclosed its xAI Holdings investment after an independent board review.",
        claim: "missing document",
        title: "Missing doc",
        severity: "low"
      }),
      toolCall("7", "recordFinding", {
        seedId: "s2",
        docId,
        quote: xaiText,
        claim: "The filing describes Tesla's xAI Holdings investment.",
        title: "xAI investment disclosure",
        severity: "high",
        edge: { from: "Tesla", to: "xAI Holdings", type: "investment" }
      }),
      toolCall("8", "finish", {
        summary: "The filing contains verified evidence for the xAI flag.",
        outcomes: [
          { seedId: "s2", outcome: "confirmed", note: "Verified evidence supports the flag." },
          { seedId: "s1", outcome: "confirmed", note: "No finding was recorded for this seed." }
        ]
      })
    ];
    const requests: Parameters<Llm["next"]>[0][] = [];
    let index = 0;
    const llm: Llm = {
      name: "scripted",
      async next(req) {
        requests.push(req);
        if (index === calls.length - 1) {
          const priorResults = resultMessages(req.messages);
          expect(priorResults[3]).toMatchObject({ ok: false, reason: expect.stringContaining("Quote not found") });
          expect(priorResults[4]).toMatchObject({
            ok: false,
            reason: "Quotes must come from a filing, not from the seed text."
          });
          expect(priorResults[5]).toMatchObject({ ok: false, reason: expect.stringContaining("has not been fetched") });
        }
        return { text: index === 0 ? "Let's investigate this filing. More detail." : undefined, toolCalls: [calls[index++]!] };
      }
    };
    const events: Array<{ t: number; type: string }> = [];
    const result = await runAgent({
      ticker: "TSLA",
      seeds: fixtureSeeds,
      llm,
      edgar,
      onStep: (event) => events.push({ t: event.t, type: event.type })
    });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ id: "f1", seedId: "s2", verified: true, severity: "high" });
    expect(result.edges).toEqual([{ findingId: "f1", from: "Tesla", to: "xAI Holdings", type: "investment" }]);
    expect(result.outcomes).toEqual([
      { seedId: "s1", outcome: "nothing_found", note: "No finding was recorded for this seed. (downgraded: no verified finding)" },
      { seedId: "s2", outcome: "confirmed", note: "Verified evidence supports the flag." },
      { seedId: "s3", outcome: "nothing_found", note: "No outcome given by the model; inferred from findings." }
    ]);
    expect(new Set(events.map((event) => event.type))).toEqual(new Set([
      "plan", "tool_call", "tool_result", "rejected", "finding", "seed_done", "done"
    ]));
    expect(events.every((event, index) => index === 0 || event.t > events[index - 1]!.t)).toBe(true);
    expect(requests).toHaveLength(8);
  });

  it("forces finish when the tool-call budget is exhausted", async () => {
    const { edgar } = fakeEdgar();
    const toolChoice: Array<unknown> = [];
    let calls = 0;
    const llm: Llm = {
      name: "budget-test",
      async next(req) {
        toolChoice.push(req.toolChoice);
        if (req.toolChoice && typeof req.toolChoice === "object" && req.toolChoice.name === "finish") {
          return {
            toolCalls: [toolCall("finish", "finish", {
              summary: "Finished at the budget.",
              outcomes: fixtureSeeds.map((seed) => ({ seedId: seed.id, outcome: "nothing_found", note: "No findings." }))
            })]
          };
        }
        return { toolCalls: [toolCall(`call-${++calls}`, "lookupCompany", { ticker: "TSLA" })] };
      }
    };
    const result = await runAgent({ ticker: "TSLA", seeds: fixtureSeeds, llm, edgar, budget: { toolCalls: 3, seconds: 30 } });

    expect(result.usage.toolCalls).toBe(3);
    expect(toolChoice.slice(0, 3)).toEqual(["auto", "auto", "auto"]);
    expect(toolChoice[3]).toEqual({ name: "finish" });
    expect(result.summary).toBe("Finished at the budget.");
  });

  it("returns a stopped result when the LLM misses the deadline", async () => {
    const { edgar } = fakeEdgar();
    const llm: Llm = {
      name: "slow",
      async next() {
        await new Promise((resolve) => setTimeout(resolve, 500));
        return { toolCalls: [] };
      }
    };
    const result = await runAgent({
      ticker: "TSLA",
      seeds: fixtureSeeds,
      llm,
      edgar,
      budget: { toolCalls: 12, seconds: 0.2 }
    });

    expect(result.summary).toMatch(/^Stopped early: deadline exceeded\./);
    expect(result.outcomes).toHaveLength(fixtureSeeds.length);
  });

  it("allows research before forcing finish with a short time budget", async () => {
    const { edgar } = fakeEdgar();
    const listFilings = vi.spyOn(edgar, "listFilings");
    const toolChoices: Array<unknown> = [];
    let turn = 0;
    const llm: Llm = {
      name: "short-budget-test",
      async next(req) {
        toolChoices.push(req.toolChoice);
        if (turn++ === 0) {
          return { toolCalls: [toolCall("filings", "listFilings", { cik: "1318605", limit: 1 })] };
        }
        return {
          toolCalls: [toolCall("finish", "finish", {
            summary: "Finished after researching.",
            outcomes: fixtureSeeds.map((seed) => ({ seedId: seed.id, outcome: "nothing_found", note: "No evidence." }))
          })]
        };
      }
    };

    const result = await runAgent({
      ticker: "TSLA",
      seeds: fixtureSeeds,
      llm,
      edgar,
      budget: { toolCalls: 12, seconds: 10 }
    });

    expect(toolChoices[0]).toBe("auto");
    expect(listFilings).toHaveBeenCalledTimes(1);
    expect(result.usage.toolCalls).toBe(1);
  });

  it("applies the run deadline to the initial company lookup", async () => {
    const { edgar } = fakeEdgar();
    const lookupCompany = vi.spyOn(edgar, "lookupCompany").mockImplementation(() => new Promise(() => {}));
    const llm: Llm = {
      name: "lookup-deadline-test",
      async next() {
        return { toolCalls: [] };
      }
    };

    const result = await runAgent({
      ticker: "TSLA",
      seeds: fixtureSeeds,
      llm,
      edgar,
      budget: { toolCalls: 12, seconds: 0.05 }
    });

    expect(lookupCompany).toHaveBeenCalledTimes(1);
    expect(result.summary).toBe("Stopped early: deadline exceeded.");
  });

  it("applies the run deadline to SEC tool execution", async () => {
    const { edgar } = fakeEdgar();
    const listFilings = vi.spyOn(edgar, "listFilings").mockImplementation(() => new Promise(() => {}));
    const llm: Llm = {
      name: "tool-deadline-test",
      async next() {
        return { toolCalls: [toolCall("slow", "listFilings", { cik: "1318605" })] };
      }
    };

    const result = await runAgent({
      ticker: "TSLA",
      seeds: fixtureSeeds,
      llm,
      edgar,
      budget: { toolCalls: 12, seconds: 0.05 }
    });

    expect(listFilings).toHaveBeenCalledTimes(1);
    expect(result.summary).toBe("Stopped early: deadline exceeded.");
    expect(result.usage.toolCalls).toBe(1);
  });

  it("downgrades confirmed outcomes without a verified finding", async () => {
    const { edgar } = fakeEdgar();
    const llm: Llm = {
      name: "overconfident",
      async next() {
        return {
          toolCalls: [toolCall("finish", "finish", {
            summary: "Finished.",
            outcomes: [{ seedId: "s1", outcome: "confirmed", note: "Claimed confirmed." }]
          })]
        };
      }
    };
    const result = await runAgent({ ticker: "TSLA", seeds: fixtureSeeds, llm, edgar });

    expect(result.outcomes[0]).toEqual({
      seedId: "s1",
      outcome: "nothing_found",
      note: "Claimed confirmed. (downgraded: no verified finding)"
    });
  });

  it("rejects non-sec.gov document URLs before fetching", async () => {
    const { edgar } = fakeEdgar();
    const fetchDocument = vi.spyOn(edgar, "fetchDocument");
    let turn = 0;
    const llm: Llm = {
      name: "url-restriction-test",
      async next() {
        if (turn++ === 0) {
          return {
            toolCalls: [toolCall("external", "fetchDocument", { url: "https://example.com/filing.htm" })]
          };
        }
        return {
          toolCalls: [toolCall("finish", "finish", {
            summary: "Finished.",
            outcomes: fixtureSeeds.map((seed) => ({ seedId: seed.id, outcome: "nothing_found", note: "No evidence." }))
          })]
        };
      }
    };
    const result = await runAgent({ ticker: "TSLA", seeds: fixtureSeeds, llm, edgar });

    expect(fetchDocument).not.toHaveBeenCalled();
    expect(result.steps.some((event) => event.summary.includes("Only sec.gov filing URLs can be fetched."))).toBe(true);
  });
});

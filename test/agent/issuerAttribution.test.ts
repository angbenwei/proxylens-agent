import { describe, expect, it, vi } from "vitest";
import { runAgent } from "../../src/agent/runAgent.js";
import type { Llm, ToolCall } from "../../src/agent/llm/types.js";
import { fakeEdgar, fixtureSeeds } from "./helpers.js";

function toolCall(id: string, name: string, input: Record<string, unknown>): ToolCall {
  return { id, name, input };
}

describe("issuer attribution", () => {
  it("uses issuer names or CIK labels instead of the run company for other CIKs", async () => {
    const { edgar } = fakeEdgar();
    const listUrl = "https://www.sec.gov/Archives/edgar/data/98765/0000000001234567891/list.htm";
    const namedUrl = "https://www.sec.gov/Archives/edgar/data/98765/0000000001234567892/named.htm";
    const unnamedUrl = "https://www.sec.gov/Archives/edgar/data/12345/0000000001234567893/unnamed.htm";
    vi.spyOn(edgar, "listFilings").mockResolvedValue([{
      form: "8-K",
      filedAt: "2026-01-02",
      accession: "0000000001234567891",
      url: listUrl
    }]);
    vi.spyOn(edgar, "fullTextSearch").mockResolvedValue([
      { company: "Other issuer", cik: "00098765", form: "8-K", filedAt: "2026-02-03", url: namedUrl },
      { company: "  ", cik: "00012345", form: "10-Q", filedAt: "2026-02-04", url: unnamedUrl }
    ]);
    vi.spyOn(edgar, "fetchDocument").mockImplementation(async (url) => ({
      docId: `${url.split("/").at(-2)}/${url.split("/").at(-1)}`,
      url,
      pages: 1,
      chunks: [{ id: "c0", page: 1, text: "Filing text." }]
    }));
    let turn = 0;
    const llm: Llm = {
      name: "issuer-attribution-test",
      async next() {
        if (turn++ === 0) {
          return {
            toolCalls: [
              toolCall("list", "listFilings", { cik: "00098765" }),
              toolCall("search", "fullTextSearch", { query: "issuer", cik: "98765" })
            ]
          };
        }
        if (turn === 2) {
          return {
            toolCalls: [
              toolCall("fetch-list", "fetchDocument", { url: listUrl }),
              toolCall("fetch-named", "fetchDocument", { url: namedUrl }),
              toolCall("fetch-unnamed", "fetchDocument", { url: unnamedUrl })
            ]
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
    const toolCalls = result.steps.filter((event) => event.type === "tool_call");
    const listCall = toolCalls.find((event) => event.tool === "listFilings");
    const searchResult = result.steps.find((event) => event.type === "tool_result" && event.tool === "fullTextSearch");
    const fetchCalls = toolCalls.filter((event) => event.tool === "fetchDocument");

    expect(listCall?.summary).toContain("CIK 98765's");
    expect(listCall?.summary).not.toContain("Tesla");
    expect(searchResult?.summary).toContain("Other issuer");
    expect(fetchCalls.map((event) => event.summary)).toEqual([
      "Opening CIK 98765's 8-K filed 2026-01-02.",
      "Opening Other issuer's 8-K filed 2026-02-03.",
      "Opening CIK 12345's 10-Q filed 2026-02-04."
    ]);
  });
});

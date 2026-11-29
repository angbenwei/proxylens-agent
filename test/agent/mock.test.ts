import { describe, expect, it } from "vitest";
import { runAgent } from "../../src/agent/runAgent.js";
import { createMockLlm } from "../../src/agent/llm/mock.js";
import { fakeEdgar, fixtureSeeds } from "./helpers.js";

describe("scripted mock LLM", () => {
  it("follows real tool results and accepts findings for the xAI and Redwood seeds", async () => {
    const { edgar } = fakeEdgar();
    const result = await runAgent({
      ticker: "TSLA",
      seeds: fixtureSeeds,
      llm: createMockLlm(0),
      edgar,
      budget: { toolCalls: 12, seconds: 30 }
    });

    expect(result.provider).toBe("mock");
    expect(result.findings.length).toBeGreaterThanOrEqual(1);
    expect(result.steps.some((event) => event.type === "rejected")).toBe(true);
    expect(result.outcomes).toHaveLength(3);
    expect(result.outcomes.map((outcome) => outcome.seedId)).toEqual(["s1", "s2", "s3"]);
    expect(result.findings.some((finding) => finding.seedId === "s2")).toBe(true);
    expect(result.findings.some((finding) => finding.seedId === "s3")).toBe(true);
  });
});

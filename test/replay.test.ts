import { describe, expect, it } from "vitest";
import { replayDelays } from "../cli/replayDelays.js";
import type { StepEvent } from "../src/agent/types.js";

function steps(times: number[]): StepEvent[] {
  return times.map((t) => ({ t, type: "plan", summary: "step" }));
}

describe("replayDelays", () => {
  it("keeps original offsets at speed 1", () => {
    expect(replayDelays(steps([0, 1_000, 2_500]), 1)).toEqual([0, 1_000, 2_500]);
  });

  it("divides original offsets by speed 4", () => {
    expect(replayDelays(steps([0, 1_000, 2_500]), 4)).toEqual([0, 250, 625]);
  });

  it("clamps zero, negative, and non-monotonic elapsed times", () => {
    expect(replayDelays(steps([-100, 0, 500, 200, 0]), 1)).toEqual([0, 0, 500, 500, 500]);
  });

  it("uses speed 1 for invalid speeds", () => {
    const events = steps([0, 1_000]);
    expect(replayDelays(events, 0)).toEqual([0, 1_000]);
    expect(replayDelays(events, Number.NaN)).toEqual([0, 1_000]);
  });
});

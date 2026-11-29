import type { StepEvent } from "../src/agent/types.js";

export function replayDelays(steps: readonly StepEvent[], speed = 1): number[] {
  const safeSpeed = Number.isFinite(speed) && speed > 0 ? speed : 1;
  let elapsed = 0;
  return steps.map((step) => {
    const time = Number.isFinite(step.t) ? Math.max(0, step.t) : 0;
    elapsed = Math.max(elapsed, time);
    return elapsed / safeSpeed;
  });
}

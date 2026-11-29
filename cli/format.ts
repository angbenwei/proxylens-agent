import type { Result, StepEvent } from "../src/agent/types.js";

export function formatEvent(step: StepEvent): string {
  const seconds = (step.t / 1_000).toFixed(1).padStart(5);
  const seedId = (step.seedId ?? "--").padEnd(2);
  const type = step.type.padEnd(11);
  return `[${seconds}s] ${seedId}  ${type} ${step.summary}`;
}

export function printResult(result: Result): void {
  console.log("\nFindings:");
  if (!result.findings.length) console.log("None");
  for (const finding of result.findings) {
    console.log(`${finding.id} ${finding.seedId} ${finding.severity} ${finding.title}`);
    console.log(`  Quote: "${finding.quote}"`);
    console.log(`  Source: ${finding.source.form} filed ${finding.source.filedAt}, page ${finding.source.page}`);
    console.log(`  ${finding.source.url}`);
  }
  console.log("\nOutcomes:");
  for (const outcome of result.outcomes) {
    console.log(`${outcome.seedId}: ${outcome.outcome} — ${outcome.note}`);
  }
  console.log(`\nSummary: ${result.summary}`);
  console.log(`Usage: ${result.usage.toolCalls} tool calls, ${result.usage.findingAttempts} finding attempts, ${result.usage.seconds.toFixed(1)}s (${result.provider})`);
}

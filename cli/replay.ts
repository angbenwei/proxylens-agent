import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { formatEvent, printResult } from "./format.js";
import { replayDelays } from "./replayDelays.js";
import type { Result } from "../src/agent/types.js";

type Trace = Result & { label?: string };

function parseArgs(args: string[]): { tracePath: string; speed: number } {
  const tracePath = args[0];
  if (!tracePath || tracePath.startsWith("--")) {
    throw new Error("Usage: npm run replay -- <trace.json> [--speed N]");
  }
  let speed = 1;
  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--speed") speed = Number(args[++index]);
    else throw new Error(`Unknown replay option: ${arg}`);
  }
  return { tracePath, speed };
}

async function main(): Promise<void> {
  const { tracePath, speed } = parseArgs(process.argv.slice(2));
  const trace = JSON.parse(await readFile(tracePath, "utf8")) as Trace;
  if (trace.label) console.log(trace.label);
  if (!Array.isArray(trace.steps)) throw new Error("Trace must contain a steps array.");

  const offsets = replayDelays(trace.steps, speed);
  const startedAt = Date.now();
  for (let index = 0; index < trace.steps.length; index++) {
    const eventAt = startedAt + offsets[index]!;
    const remaining = eventAt - Date.now();
    if (remaining > 0) await delay(remaining);
    console.log(formatEvent(trace.steps[index]!));
  }
  printResult(trace);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

import { readFile } from "node:fs/promises";
import { createEdgarFromEnv, loadEnv } from "./env.js";
import { DiskCache } from "./diskCache.js";
import { saveTrace } from "./saveTrace.js";
import { createLlm, type LlmConfig } from "../src/agent/llm/index.js";
import { runAgent } from "../src/agent/runAgent.js";
import type { Seed } from "../src/agent/types.js";

type CliOptions = { ticker: string; seedsPath: string; calls: number; seconds: number };

function parseArgs(args: string[]): CliOptions {
  const ticker = args[0] ?? "TSLA";
  const options: CliOptions = {
    ticker,
    seedsPath: ticker.toUpperCase() === "TSLA" ? "seeds/tsla.json" : "",
    calls: 12,
    seconds: 120
  };
  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--seeds") options.seedsPath = args[++index] ?? options.seedsPath;
    else if (arg === "--calls") options.calls = Number(args[++index] ?? options.calls);
    else if (arg === "--seconds") options.seconds = Number(args[++index] ?? options.seconds);
  }
  if (!options.seedsPath) throw new Error("--seeds <path> is required for non-TSLA tickers.");
  return options;
}

function buildLlm(): ReturnType<typeof createLlm> {
  const provider = process.env.LLM_PROVIDER ?? "mock";
  let extraBody: Record<string, unknown> | undefined;
  if (process.env.LLM_EXTRA_BODY?.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(process.env.LLM_EXTRA_BODY);
    } catch (error) {
      throw new Error(`LLM_EXTRA_BODY must contain valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("LLM_EXTRA_BODY must be a JSON object.");
    }
    extraBody = parsed as Record<string, unknown>;
  }
  const config: LlmConfig = {
    provider: provider as LlmConfig["provider"],
    anthropicApiKey: process.env.ANTHROPIC_API_KEY,
    anthropicModel: process.env.ANTHROPIC_MODEL,
    baseUrl: process.env.LLM_BASE_URL,
    apiKey: process.env.LLM_API_KEY,
    model: process.env.LLM_MODEL,
    extraBody
  };
  return createLlm(config);
}

async function main(): Promise<void> {
  await loadEnv();
  const options = parseArgs(process.argv.slice(2));
  const seeds = JSON.parse(await readFile(options.seedsPath, "utf8")) as Seed[];
  const edgar = createEdgarFromEnv(new DiskCache());
  const result = await runAgent({
    ticker: options.ticker,
    seeds,
    budget: { toolCalls: options.calls, seconds: options.seconds },
    edgar,
    llm: buildLlm(),
    onStep(event) {
      const seconds = (event.t / 1_000).toFixed(1).padStart(5);
      const seedId = (event.seedId ?? "--").padEnd(2);
      const type = event.type.padEnd(11);
      console.log(`[${seconds}s] ${seedId}  ${type} ${event.summary}`);
    }
  });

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
  const tracePath = await saveTrace(options.ticker, result);
  console.log(`Trace: ${tracePath}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

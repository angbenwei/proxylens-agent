# ProxyLens EDGAR research agent

ProxyLens is a TypeScript research toolkit and provider-neutral agent for finding and verifying investor-relevant evidence in SEC EDGAR filings. The EDGAR client fetches SEC filings, extracts searchable text and pages, and verifies quotes; the agent uses supplied red-flag seeds to gather evidence and produce a structured research result.

## Setup

Requires Node.js 20.

```sh
npm install
cp .env.example .env
```

Set `SEC_USER_AGENT` in `.env` or the process environment to a descriptive SEC-compliant value that includes contact information. Live SEC commands require it. Keep all API keys server-side and never commit `.env`.

## Commands

```sh
npm test
npm run typecheck
npm run check:portable
LIVE=1 npx vitest run test/live.test.ts
npm run fetch -- TSLA
npm run agent -- TSLA --seeds seeds/tsla.json --calls 12 --seconds 120
npm run replay -- traces/TSLA-deepseek-real.json --speed 4
```

The agent defaults to `seeds/tsla.json` only for TSLA (case-insensitive); other tickers require an explicit `--seeds <path>`. The default research budget is 12 calls and 120 seconds.
Replay speed defaults to 1; `--speed 4` replays the run four times faster.

## LLM providers

`LLM_PROVIDER` defaults to `mock`, which requires no API key. For Anthropic, set `LLM_PROVIDER=anthropic` and `ANTHROPIC_API_KEY`; the default model is `claude-haiku-5-5`, configurable with `ANTHROPIC_MODEL`.

For an OpenAI-compatible provider, set `LLM_PROVIDER=openai-compatible`, `LLM_BASE_URL`, `LLM_API_KEY`, and `LLM_MODEL`. Example DeepSeek configuration:

```sh
LLM_PROVIDER=openai-compatible
LLM_BASE_URL=https://api.deepseek.com
LLM_API_KEY=your-deepseek-api-key
LLM_MODEL=deepseek-flash
LLM_EXTRA_BODY='{"thinking":{"type":"disabled"}}'
```

DeepSeek thinking mode returns `reasoning_content`, which the adapter preserves across turns, but thinking mode does not accept forced `tool_choice`. Disabling thinking allows forced finish calls and generally makes steps faster. `LLM_EXTRA_BODY` is optional JSON merged into the OpenAI-compatible request body.

## Seeds and result schema

Seed files are JSON arrays of `{ "id": string, "flag": string }` objects. For example:

```json
[
  { "id": "s1", "flag": "A director may have a material outside business relationship." }
]
```

The agent returns a `Result`. These public types are defined in `src/agent/types.ts`:

```ts
export type Seed = { id: string; flag: string };

export type StepEvent = {
  t: number;
  seedId?: string;
  type: "plan" | "tool_call" | "tool_result" | "finding" | "rejected" | "seed_done" | "done";
  tool?: string;
  summary: string;
};

export type Severity = "high" | "medium" | "low";

export type Finding = {
  id: string;
  seedId: string;
  docId: string;
  quote: string;
  claim: string;
  title: string;
  severity: Severity;
  verified: true;
  source: {
    company: string;
    form: string;
    filedAt: string;
    url: string;
    page: number;
  };
};

export type EdgeType = "board_seat" | "related_party" | "family" | "investment";

export type Edge = {
  findingId: string;
  from: string;
  to: string;
  type: EdgeType;
};

export type Outcome = {
  seedId: string;
  outcome: "confirmed" | "context_added" | "nothing_found";
  note: string;
};

export type Result = {
  ticker: string;
  startedAt: string;
  provider: string;
  seeds: Seed[];
  outcomes: Outcome[];
  steps: StepEvent[];
  findings: Finding[];
  edges: Edge[];
  summary: string;
  usage: { toolCalls: number; findingAttempts: number; seconds: number };
};
```

## Budget and guarantees

The default budget is 12 research-tool calls shared across all seeds. `recordFinding` and `finish` do not consume those calls. Finding attempts have a separate per-run limit of `max(3, floor(research calls / 2))`. After the research budget is spent, if time and finding attempts remain, the model gets a restricted turn with only `recordFinding` and `finish`, allowing it to record evidence from passages already returned. The agent hard-forces `finish` when time is below `min(15 seconds, 15% of the time budget)`, the finding-attempt limit is reached, or a restricted evidence turn does not record a finding. Two forced turns without `finish` stop the run.

Findings are accepted only when their quote exact-matches (after normalization) text from a document fetched by the run; seed text itself cannot be used as evidence. The agent gathers evidence and does not grade a company. `fetchDocument` accepts only HTTPS filing URLs on `sec.gov` or `www.sec.gov`.

Known limitations: HTML extraction is regex-based and may not preserve every filing layout; EDGAR does not contain filings for private companies; exact quote verification does not establish that a claim is complete or material; provider output quality varies. SEC access is limited to 10 requests per second per IP. An EDGAR instance's document store and response cache are in-memory and scoped to that instance/run; the CLI's optional disk cache persists immutable Archives documents only.

## Porting into Lovable (TanStack Start + Supabase)

Copy `src/edgar` and `src/agent` verbatim. They use standard JavaScript and `fetch`, with no Node APIs or `process.env`; `npm run check:portable` checks this boundary. Pass SEC and LLM configuration as arguments, and keep all credentials in server-only environment variables.

A TanStack Start server function can run the agent on the server and stream newline-delimited JSON step events to a client. Keep the response on a route/server-function transport that supports streaming:

```ts
import { createServerFn } from "@tanstack/react-start";
import { createEdgar } from "./src/edgar/index.js";
import { createLlm } from "./src/agent/llm/index.js";
import { runAgent } from "./src/agent/runAgent.js";
import type { Seed } from "./src/agent/types.js";

const encoder = new TextEncoder();

export const research = createServerFn({ method: "POST" })
  .inputValidator((input: { ticker: string; seeds: Seed[] }) => input)
  .handler(async ({ data }) => {
    const edgar = createEdgar({ userAgent: process.env.SEC_USER_AGENT! });
    const llm = createLlm({
      provider: process.env.LLM_PROVIDER as "mock" | "anthropic" | "openai-compatible",
      anthropicApiKey: process.env.ANTHROPIC_API_KEY,
      anthropicModel: process.env.ANTHROPIC_MODEL,
      baseUrl: process.env.LLM_BASE_URL,
      apiKey: process.env.LLM_API_KEY,
      model: process.env.LLM_MODEL,
      extraBody: process.env.LLM_EXTRA_BODY
        ? JSON.parse(process.env.LLM_EXTRA_BODY)
        : undefined
    });
    const stream = new ReadableStream({
      async start(controller) {
        const send = (value: unknown) => controller.enqueue(
          encoder.encode(`${JSON.stringify(value)}\n`)
        );
        try {
          const result = await runAgent({
            ticker: data.ticker,
            seeds: data.seeds,
            edgar,
            llm,
            onStep: (event) => send({ type: "step", event })
          });
          send({ type: "result", result });
          controller.close();
        } catch (error) {
          send({ type: "error", message: error instanceof Error ? error.message : String(error) });
          controller.close();
        }
      }
    });
    return new Response(stream, {
      headers: { "Content-Type": "application/x-ndjson" }
    });
  });
```

Optionally persist completed results to Supabase, for example in a `research_runs` table with a `jsonb result` column; apply authentication and row-level security appropriate to the application. For a persistent cache, provide `createEdgar` with a Supabase-backed or KV-backed `Cache` implementation. The built-in in-memory cache is only per instance/run, and SEC's 10-requests-per-second limit is per IP, so coordinate rate limits across deployed instances.

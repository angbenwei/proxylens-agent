import type { Edgar } from "../edgar/index.js";
import { SYSTEM_PROMPT, userPrompt } from "./prompt.js";
import { summarizeFinding, summarizeRejected, summarizeToolCall, summarizeToolResult } from "./summaries.js";
import { executeTool, TOOL_DEFS, type ToolEnvironment } from "./tools.js";
import type { Llm, Msg, ToolCall } from "./llm/types.js";
import type { Outcome, Result, Seed, StepEvent } from "./types.js";

export type RunAgentOptions = {
  ticker: string;
  seeds: Seed[];
  budget?: { toolCalls: number; seconds: number };
  onStep?: (event: StepEvent) => void;
  llm: Llm;
  edgar: Edgar;
  now?: () => number;
};

function messageForText(text: string): string {
  const sentence = text.trim().split(/(?<=[.!?])\s+/)[0] ?? text.trim();
  return sentence.length <= 200 ? sentence : `${sentence.slice(0, 197).trimEnd()}...`;
}

function validOutcome(value: unknown): Outcome["outcome"] | undefined {
  return value === "confirmed" || value === "context_added" || value === "nothing_found" ? value : undefined;
}

export async function runAgent(options: RunAgentOptions): Promise<Result> {
  const clock = options.now ?? Date.now;
  const t0 = clock();
  const startedAt = new Date(t0).toISOString();
  const budget = {
    toolCalls: Math.max(0, Math.floor(options.budget?.toolCalls ?? 12)),
    seconds: Math.max(0, options.budget?.seconds ?? 120)
  };
  const findingAttemptLimit = Math.max(3, Math.floor(budget.toolCalls / 2));
  const deadline = t0 + budget.seconds * 1_000;
  const forcedFinishThresholdMs = Math.min(15_000, budget.seconds * 1_000 * 0.15);
  const steps: StepEvent[] = [];
  const findings: ToolEnvironment["findings"] = [];
  const edges: ToolEnvironment["edges"] = [];
  const companiesByCik = new Map<string, string>();
  const urlMeta: ToolEnvironment["urlMeta"] = new Map();
  const docMeta: ToolEnvironment["docMeta"] = new Map();
  const context: ToolEnvironment = {
    edgar: options.edgar,
    seeds: options.seeds,
    ticker: options.ticker,
    primaryCik: "",
    companyName: options.ticker,
    companiesByCik,
    urlMeta,
    docMeta,
    fetchedDocs: new Set(),
    docs: new Map(),
    findings,
    edges
  };
  let toolCallsUsed = 0;
  let findingAttempts = 0;
  let summary = "";
  let modelOutcomes: unknown[] = [];
  let stoppedReason: string | undefined;
  let lastEventTime = -1;

  const runWithDeadline = <T>(operation: () => Promise<T>): Promise<T> => {
    const remainingMs = deadline - clock();
    if (remainingMs <= 0) return Promise.reject(new Error("deadline exceeded"));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("deadline exceeded")), remainingMs);
    });
    return Promise.race([Promise.resolve().then(operation), timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  };

  const elapsedMs = (): number => Math.max(0, clock() - t0);
  const emit = (event: Omit<StepEvent, "t">): void => {
    lastEventTime = Math.max(elapsedMs(), lastEventTime + 1);
    const complete: StepEvent = { ...event, t: lastEventTime };
    steps.push(complete);
    options.onStep?.(complete);
  };
  const outcomesFor = (given: unknown[]): Outcome[] => {
    const supplied = new Map<string, { outcome: Outcome["outcome"]; note: string }>();
    for (const item of given) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      const outcome = validOutcome(entry.outcome);
      if (typeof entry.seedId === "string" && outcome && !supplied.has(entry.seedId)) {
        supplied.set(entry.seedId, {
          outcome,
          note: typeof entry.note === "string" ? entry.note : ""
        });
      }
    }
    return options.seeds.map((seed) => {
      const known = supplied.get(seed.id);
      const findingCount = findings.filter((finding) => finding.seedId === seed.id).length;
      let outcome = known?.outcome ?? (findingCount ? "context_added" : "nothing_found");
      let note = known?.note ?? "No outcome given by the model; inferred from findings.";
      if ((outcome === "confirmed" || outcome === "context_added") && findingCount === 0) {
        outcome = "nothing_found";
        note = `${note}${note ? " " : ""}(downgraded: no verified finding)`;
      }
      return { seedId: seed.id, outcome, note };
    });
  };
  const finish = (): Result => {
    const outcomes = outcomesFor(modelOutcomes);
    for (const outcome of outcomes) {
      const count = findings.filter((finding) => finding.seedId === outcome.seedId).length;
      emit({
        type: "seed_done",
        seedId: outcome.seedId,
        summary: `Red flag ${outcome.seedId}: ${outcome.outcome} — ${count} verified finding${count === 1 ? "" : "s"}`
      });
    }
    const seconds = elapsedMs() / 1_000;
    const done = `Finished in ${Math.round(seconds)}s using ${toolCallsUsed} of ${budget.toolCalls} tool calls; ${findings.length} verified finding${findings.length === 1 ? "" : "s"}`;
    emit({ type: "done", summary: done });
    return {
      ticker: options.ticker,
      startedAt,
      provider: options.llm.name,
      seeds: options.seeds,
      outcomes,
      steps,
      findings,
      edges,
      summary: summary || (stoppedReason ? `Stopped early: ${stoppedReason}.` : "Research finished."),
      usage: {
        toolCalls: toolCallsUsed,
        findingAttempts,
        seconds: Math.round(seconds * 10) / 10
      }
    };
  };

  let company: { cik: string; name: string };
  try {
    company = await runWithDeadline(() => options.edgar.lookupCompany(options.ticker));
  } catch (error) {
    stoppedReason = error instanceof Error ? error.message : String(error);
    summary = `Stopped early: ${stoppedReason}.`;
    emit({ type: "plan", summary });
    return finish();
  }
  context.primaryCik = company.cik;
  context.companyName = company.name;
  companiesByCik.set(company.cik.replace(/\D/g, "").replace(/^0+/, ""), company.name);
  emit({
    type: "plan",
    summary: `Researching ${company.name} (CIK ${company.cik}) for ${options.seeds.length} red flags`
  });

  const messages: Msg[] = [{
    role: "user",
    content: userPrompt(options.ticker, company.cik, company.name, options.seeds, budget)
  }];
  let noToolNudges = 0;
  let forcedFinishTurnsWithoutFinish = 0;
  let restrictedTurnNeedsFinish = false;

  for (let turn = 0; turn < 100; turn++) {
    const remainingMs = deadline - clock();
    if (remainingMs <= 0) {
      stoppedReason = "deadline exceeded";
      summary = `Stopped early: ${stoppedReason}.`;
      return finish();
    }
    const forceFinish = remainingMs < forcedFinishThresholdMs
      || findingAttempts >= findingAttemptLimit
      || restrictedTurnNeedsFinish;
    const restrictedFindingTurn = !forceFinish && toolCallsUsed >= budget.toolCalls;
    if (forceFinish) {
      messages.push({
        role: "user",
        content: "Budget nearly spent: call finish now with outcomes for every seed."
      });
    } else if (restrictedFindingTurn) {
      messages.push({
        role: "user",
        content: "The research-call budget is exhausted. You may record findings using only passages already returned, then call finish with outcomes for every seed."
      });
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectTimeout!: (error: Error) => void;
    const timeout = new Promise<never>((_resolve, reject) => {
      rejectTimeout = reject;
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("deadline exceeded"));
      }, Math.max(0, deadline - clock()));
    });
    let response: { text?: string; reasoning?: string; toolCalls: ToolCall[] };
    try {
      response = await Promise.race([
        options.llm.next({
          system: SYSTEM_PROMPT,
          messages,
          tools: restrictedFindingTurn
            ? TOOL_DEFS.filter((tool) => tool.name === "recordFinding" || tool.name === "finish")
            : TOOL_DEFS,
          toolChoice: forceFinish ? { name: "finish" } : restrictedFindingTurn ? "any" : "auto",
          signal: controller.signal
        }),
        timeout
      ]);
    } catch (error) {
      stoppedReason = error instanceof Error ? error.message : String(error);
      summary = `Stopped early: ${stoppedReason}.`;
      return finish();
    } finally {
      if (timer) clearTimeout(timer);
      void rejectTimeout;
    }

    const toolCalls = response.toolCalls ?? [];
    if (response.text?.trim()) {
      const seedId = typeof toolCalls[0]?.input.seedId === "string" ? toolCalls[0].input.seedId : undefined;
      emit({ type: "plan", ...(seedId ? { seedId } : {}), summary: messageForText(response.text) });
    }
    messages.push({
      role: "assistant",
      ...(response.text ? { text: response.text } : {}),
      ...(response.reasoning !== undefined ? { reasoning: response.reasoning } : {}),
      toolCalls
    });

    if (!toolCalls.length) {
      if (restrictedFindingTurn) {
        restrictedTurnNeedsFinish = true;
        messages.push({ role: "user", content: "Use a tool, or call finish." });
        continue;
      }
      noToolNudges++;
      if (forceFinish) {
        forcedFinishTurnsWithoutFinish++;
        if (forcedFinishTurnsWithoutFinish >= 2) {
          stoppedReason = "tool-call budget exhausted";
          summary = `Stopped early: ${stoppedReason}.`;
          return finish();
        }
      } else {
        forcedFinishTurnsWithoutFinish = 0;
      }
      if (noToolNudges >= 2) {
        if (forceFinish) {
          stoppedReason = "tool-call budget exhausted";
          summary = `Stopped early: ${stoppedReason}.`;
          return finish();
        }
        summary = "Research finished without a model outcome.";
        return finish();
      }
      messages.push({ role: "user", content: "Use a tool, or call finish." });
      continue;
    }
    noToolNudges = 0;

    const toolResults: Array<{ id: string; name: string; content: string; isError?: boolean }> = [];
    let finished = false;
    let recordFindingCalledThisTurn = false;
    let deadlineExceeded = false;
    for (const call of toolCalls) {
      if (call.name === "finish") {
        const input = call.input;
        summary = typeof input.summary === "string" ? input.summary : "Research finished.";
        modelOutcomes = Array.isArray(input.outcomes) ? input.outcomes : [];
        finished = true;
        break;
      }
      if (call.name === "recordFinding") recordFindingCalledThisTurn = true;
      const seedId = typeof call.input.seedId === "string" ? call.input.seedId : undefined;
      if (call.name === "recordFinding" && findingAttempts >= findingAttemptLimit) {
        const reason = "Finding limit reached; call finish.";
        const value = { ok: false, reason };
        emit({
          type: "tool_call",
          ...(seedId ? { seedId } : {}),
          tool: call.name,
          summary: summarizeToolCall(call.name, call.input, context)
        });
        toolResults.push({ id: call.id, name: call.name, content: JSON.stringify(value) });
        emit({
          type: "rejected",
          ...(seedId ? { seedId } : {}),
          tool: call.name,
          summary: summarizeRejected(reason)
        });
        continue;
      }
      if (call.name !== "recordFinding" && toolCallsUsed >= budget.toolCalls) {
        const value = { error: "Budget exhausted" };
        toolResults.push({ id: call.id, name: call.name, content: JSON.stringify(value), isError: true });
        emit({
          type: "tool_result",
          ...(typeof call.input.seedId === "string" ? { seedId: call.input.seedId } : {}),
          tool: call.name,
          summary: "Budget exhausted; this tool call was not executed."
        });
        continue;
      }
      emit({
        type: "tool_call",
        ...(seedId ? { seedId } : {}),
        tool: call.name,
        summary: summarizeToolCall(call.name, call.input, context)
      });
      let value: unknown;
      let isError = false;
      let eventType: "finding" | "rejected" | undefined;
      try {
        if (call.name === "recordFinding") findingAttempts++;
        const execution = await runWithDeadline(() => executeTool(context, call));
        value = execution.value;
        isError = execution.isError ?? false;
        eventType = execution.eventType;
      } catch (error) {
        value = { error: error instanceof Error ? error.message : String(error) };
        isError = true;
        if (error instanceof Error && error.message === "deadline exceeded") {
          stoppedReason = "deadline exceeded";
          summary = `Stopped early: ${stoppedReason}.`;
          deadlineExceeded = true;
        }
      }
      if (call.name !== "recordFinding") toolCallsUsed++;
      toolResults.push({
        id: call.id,
        name: call.name,
        content: JSON.stringify(value),
        ...(isError ? { isError: true } : {})
      });
      if (eventType === "finding") {
        const findingId = (value as { findingId?: string }).findingId;
        const finding = findings.find((item) => item.id === findingId);
        emit({
          type: "finding",
          ...(seedId ? { seedId } : {}),
          tool: call.name,
          summary: finding
            ? summarizeFinding(finding, context)
            : summarizeToolResult(call.name, call.input, value, context)
        });
      } else if (eventType === "rejected") {
        const reason = String((value as { reason?: string }).reason ?? "Finding rejected.");
        emit({
          type: "rejected",
          ...(seedId ? { seedId } : {}),
          tool: call.name,
          summary: summarizeRejected(reason)
        });
      } else {
        emit({
          type: "tool_result",
          ...(seedId ? { seedId } : {}),
          tool: call.name,
          summary: summarizeToolResult(
            call.name,
            call.input,
            isError ? (value as { error?: string }).error ?? "Request failed" : value,
            context,
            isError
          )
        });
      }
      if (deadlineExceeded) break;
    }

    if (toolResults.length) messages.push({ role: "tool_results", results: toolResults });
    if (deadlineExceeded) return finish();
    if (finished) return finish();
    if (forceFinish) {
      forcedFinishTurnsWithoutFinish++;
    } else {
      forcedFinishTurnsWithoutFinish = 0;
    }
    if (restrictedFindingTurn) restrictedTurnNeedsFinish = !recordFindingCalledThisTurn;
    if (forcedFinishTurnsWithoutFinish >= 2) {
      stoppedReason = "tool-call budget exhausted";
      summary = `Stopped early: ${stoppedReason}.`;
      return finish();
    }
  }

  stoppedReason = "turn limit reached";
  summary = `Stopped early: ${stoppedReason}.`;
  return finish();
}

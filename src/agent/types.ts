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

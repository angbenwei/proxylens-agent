import { createEdgar, normalize, type Edgar } from "../edgar/index.js";
import type { Edge, Finding, Seed, Severity } from "./types.js";
import { isEdge, type FilingMeta, type SummaryContext } from "./summaries.js";
import type { ToolCall, ToolDef } from "./llm/types.js";

const seedIdProperty = { type: "string", description: "Which seed this step serves." };

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[] = []): ToolDef {
  return {
    name,
    description,
    input_schema: {
      type: "object",
      properties,
      ...(required.length ? { required } : {}),
      additionalProperties: false
    }
  };
}

const stringProperty = { type: "string" };
const stringArrayProperty = { type: "array", items: { type: "string" } };

export const TOOL_DEFS: ToolDef[] = [
  tool("lookupCompany", "Look up an SEC company by ticker symbol. Returns its CIK and legal name.", {
    ticker: stringProperty, seedId: seedIdProperty
  }, ["ticker"]),
  tool("listFilings", "List recent SEC filings for a CIK, optionally filtered by exact form type. Returns up to 10 filings, newest first.", {
    cik: stringProperty, forms: stringArrayProperty, limit: { type: "integer", maximum: 10 }, seedId: seedIdProperty
  }, ["cik"]),
  tool("fullTextSearch", "Full-text search across all EDGAR filings since 2001 for an exact phrase. Use cik to restrict to one company, forms to restrict form types. Returns up to 5 filings.", {
    query: stringProperty, forms: stringArrayProperty, from: stringProperty, to: stringProperty,
    cik: stringProperty, seedId: seedIdProperty
  }, ["query"]),
  tool("fetchDocument", "Fetch one filing document by URL. Returns document metadata and a short preview, never the full filing text.", {
    url: stringProperty, seedId: seedIdProperty
  }, ["url"]),
  tool("searchDocument", "Search a fetched filing for relevant passages. Returns up to 5 passages, each no longer than 1200 characters.", {
    docId: stringProperty, query: stringProperty, k: { type: "integer", maximum: 5 }, seedId: seedIdProperty
  }, ["docId", "query"]),
  tool("verifyQuote", "Check whether a quote matches a fetched filing exactly after normalization. Returns the matching page when verified.", {
    docId: stringProperty, quote: stringProperty, seedId: seedIdProperty
  }, ["docId", "quote"]),
  tool("recordFinding", "Record a finding only when its quote is verified in a filing fetched during this run and is not copied from a seed.", {
    seedId: stringProperty, docId: stringProperty, quote: stringProperty, claim: stringProperty,
    title: stringProperty, severity: { type: "string", enum: ["high", "medium", "low"] },
    edge: {
      type: "object",
      properties: {
        from: stringProperty, to: stringProperty,
        type: { type: "string", enum: ["board_seat", "related_party", "family", "investment"] }
      },
      required: ["from", "to", "type"],
      additionalProperties: false
    }
  }, ["seedId", "docId", "quote", "claim", "title", "severity"]),
  tool("finish", "Finish the research and report one outcome for every seed. Use confirmed only when a verified finding supports it.", {
    summary: stringProperty,
    outcomes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          seedId: stringProperty,
          outcome: { type: "string", enum: ["confirmed", "context_added", "nothing_found"] },
          note: stringProperty
        },
        required: ["seedId", "outcome", "note"],
        additionalProperties: false
      }
    }
  }, ["summary", "outcomes"])
];

export type ToolEnvironment = SummaryContext & {
  edgar: Edgar;
  seeds: Seed[];
  ticker: string;
  primaryCik: string;
  fetchedDocs: Set<string>;
  docs: Map<string, { url: string; pages: number; chunks: Array<{ id: string; page: number; text: string }> }>;
  findings: Finding[];
  edges: Edge[];
};

export type ToolExecution = {
  value: unknown;
  isError?: boolean;
  eventType?: "finding" | "rejected";
  seedId?: string;
};

function recordRejected(reason: string, seedId?: string): ToolExecution {
  return { value: { ok: false, reason }, eventType: "rejected", seedId };
}

function normalizedCik(value: string): string {
  return value.replace(/\D/g, "").replace(/^0+/, "");
}

function issuerName(context: ToolEnvironment, cik: string, fallback?: string): string {
  const key = normalizedCik(cik);
  return context.companiesByCik.get(key) ?? (fallback?.trim() || `CIK ${key || cik}`);
}

function isSecFilingUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:"
      && (url.host === "www.sec.gov" || url.host === "sec.gov")
      && !url.username
      && !url.password;
  } catch {
    return false;
  }
}

function quoteSharesEightWords(quote: string, flag: string): boolean {
  const quoteWords = normalize(quote).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const flagWords = normalize(flag).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  if (quoteWords.length < 8) return false;
  for (let start = 0; start <= flagWords.length - 8; start++) {
    const sequence = flagWords.slice(start, start + 8).join(" ");
    for (let quoteStart = 0; quoteStart <= quoteWords.length - 8; quoteStart++) {
      if (quoteWords.slice(quoteStart, quoteStart + 8).join(" ") === sequence) return true;
    }
  }
  return false;
}

function rejectSeedText(quote: string, seeds: Seed[]): boolean {
  const normalizedQuote = normalize(quote).toLowerCase();
  return seeds.some((seed) => {
    const normalizedFlag = normalize(seed.flag).toLowerCase();
    return Boolean(normalizedQuote && normalizedFlag.includes(normalizedQuote))
      || quoteSharesEightWords(quote, seed.flag);
  });
}

export async function executeTool(context: ToolEnvironment, call: ToolCall): Promise<ToolExecution> {
  const input = call.input;
  if (typeof input.__parseError === "string") throw new Error(input.__parseError);
  const seedId = typeof input.seedId === "string" ? input.seedId : undefined;

  if (call.name === "lookupCompany") {
    const company = await context.edgar.lookupCompany(String(input.ticker ?? ""));
    context.companiesByCik.set(normalizedCik(company.cik), company.name);
    return { value: company, seedId };
  }
  if (call.name === "listFilings") {
    const cik = String(input.cik ?? "");
    const forms = Array.isArray(input.forms) ? input.forms.map(String) : undefined;
    const limit = Math.min(10, Math.max(0, Number(input.limit ?? 5)));
    const filings = await context.edgar.listFilings(cik, forms, limit);
    const company = issuerName(context, cik);
    for (const filing of filings) {
      context.urlMeta.set(filing.url, { company, form: filing.form, filedAt: filing.filedAt, url: filing.url });
    }
    return { value: filings, seedId };
  }
  if (call.name === "fullTextSearch") {
    const rows = (await context.edgar.fullTextSearch(String(input.query ?? ""), {
      forms: Array.isArray(input.forms) ? input.forms.map(String) : undefined,
      from: typeof input.from === "string" ? input.from : undefined,
      to: typeof input.to === "string" ? input.to : undefined,
      cik: typeof input.cik === "string" ? input.cik : undefined,
      limit: 5
    })).map((row) => ({
      ...row,
      company: issuerName(context, row.cik, row.company)
    }));
    for (const row of rows) {
      const meta = { company: row.company, form: row.form, filedAt: row.filedAt, url: row.url };
      context.urlMeta.set(row.url, meta);
    }
    return { value: rows, seedId };
  }
  if (call.name === "fetchDocument") {
    const url = String(input.url ?? "");
    if (!isSecFilingUrl(url)) throw new Error("Only sec.gov filing URLs can be fetched.");
    const document = await context.edgar.fetchDocument(url);
    context.fetchedDocs.add(document.docId);
    context.docs.set(document.docId, document);
    const meta = context.urlMeta.get(url) ?? {
      company: context.companyName,
      form: "unknown",
      filedAt: "unknown",
      url
    };
    context.docMeta.set(document.docId, meta);
    return {
      value: {
        docId: document.docId,
        url: document.url,
        pages: document.pages,
        chunks: document.chunks.length,
        preview: document.chunks[0]?.text.slice(0, 300) ?? ""
      },
      seedId
    };
  }
  if (call.name === "searchDocument") {
    const k = Math.min(5, Math.max(0, Number(input.k ?? 5)));
    const rows = await context.edgar.searchDocument(String(input.docId ?? ""), String(input.query ?? ""), k);
    return { value: rows, seedId };
  }
  if (call.name === "verifyQuote") {
    return {
      value: await context.edgar.verifyQuote(String(input.docId ?? ""), String(input.quote ?? "")),
      seedId
    };
  }
  if (call.name === "recordFinding") {
    const docId = String(input.docId ?? "");
    const quote = String(input.quote ?? "");
    if (!context.fetchedDocs.has(docId)) {
      return recordRejected(`Document ${docId} has not been fetched in this run; call fetchDocument first.`, seedId);
    }
    if (rejectSeedText(quote, context.seeds)) {
      return recordRejected("Quotes must come from a filing, not from the seed text.", seedId);
    }
    const verification = await context.edgar.verifyQuote(docId, quote);
    if (!verification.ok) return recordRejected(verification.reason ?? "Quote not found.", seedId);
    const seed = context.seeds.find((candidate) => candidate.id === seedId);
    if (!seed) return recordRejected(`Unknown seedId ${seedId ?? "(missing)"}.`, seedId);
    const severity = input.severity;
    if (severity !== "high" && severity !== "medium" && severity !== "low") {
      return recordRejected("Severity must be high, medium, or low.", seedId);
    }
    const meta = context.docMeta.get(docId) ?? {
      company: context.companyName,
      form: "unknown",
      filedAt: "unknown",
      url: context.docs.get(docId)?.url ?? ""
    };
    const finding: Finding = {
      id: `f${context.findings.length + 1}`,
      seedId: seed.id,
      docId,
      quote,
      claim: String(input.claim ?? ""),
      title: String(input.title ?? ""),
      severity: severity as Severity,
      verified: true,
      source: {
        company: meta.company || context.companyName,
        form: meta.form,
        filedAt: meta.filedAt,
        url: meta.url,
        page: verification.page ?? 1
      }
    };
    context.findings.push(finding);
    if (isEdge(input.edge)) context.edges.push({ ...input.edge, findingId: finding.id });
    return { value: { ok: true, findingId: finding.id, page: finding.source.page }, eventType: "finding", seedId };
  }
  throw new Error(`Unknown tool: ${call.name}`);
}

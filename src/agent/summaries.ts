import type { Edge, Finding } from "./types.js";

export type FilingMeta = { company: string; form: string; filedAt: string; url: string };

export type SummaryContext = {
  companyName: string;
  companiesByCik: Map<string, string>;
  urlMeta: Map<string, FilingMeta>;
  docMeta: Map<string, FilingMeta>;
};

function cikKey(value: unknown): string {
  return String(value ?? "").replace(/\D/g, "").replace(/^0+/, "");
}

function companyForCik(context: SummaryContext, value: unknown): string {
  const key = cikKey(value);
  return context.companiesByCik.get(key) ?? (key ? `CIK ${key}` : "all EDGAR");
}

function formsText(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return "filings";
  const forms = value.map(String);
  if (forms.length === 1) return forms[0]!;
  if (forms.length === 2) return `${forms[0]} and ${forms[1]}`;
  return `${forms.slice(0, -1).join(", ")}, and ${forms.at(-1)}`;
}

function metaForUrl(context: SummaryContext, value: unknown): FilingMeta | undefined {
  return context.urlMeta.get(String(value ?? ""));
}

function metaForDoc(context: SummaryContext, value: unknown): FilingMeta | undefined {
  return context.docMeta.get(String(value ?? ""));
}

export function summarizeToolCall(
  name: string,
  input: Record<string, unknown>,
  context: SummaryContext
): string {
  if (name === "fullTextSearch") {
    const query = String(input.query ?? "");
    const filters = formsText(input.forms);
    const company = companyForCik(context, input.cik);
    return `Searching ${company === "all EDGAR" ? company : `${company}'s`} ${filters} for '${query}'.`;
  }
  if (name === "listFilings") {
    const company = companyForCik(context, input.cik);
    const forms = formsText(input.forms);
    return `Listing ${company === "all EDGAR" ? company : `${company}'s`} recent ${forms} filings.`;
  }
  if (name === "fetchDocument") {
    const meta = metaForUrl(context, input.url);
    return meta
      ? `Opening ${meta.company}'s ${meta.form} filed ${meta.filedAt}.`
      : `Opening the filing document for ${context.companyName}.`;
  }
  if (name === "searchDocument") {
    const meta = metaForDoc(context, input.docId);
    return `Looking inside ${meta?.form ?? "the filing"} for '${String(input.query ?? "")}'.`;
  }
  if (name === "verifyQuote") {
    const meta = metaForDoc(context, input.docId);
    return `Checking a quote word-for-word against ${meta?.form ?? "the filing"}.`;
  }
  if (name === "lookupCompany") return `Looking up ${String(input.ticker ?? "the ticker")} with the SEC.`;
  if (name === "recordFinding") return `Checking proposed evidence for seed ${String(input.seedId ?? "unknown")}.`;
  if (name === "finish") return "Preparing the research summary.";
  return `Running ${name}.`;
}

export function summarizeToolResult(
  name: string,
  _input: Record<string, unknown>,
  value: unknown,
  context: SummaryContext,
  isError = false
): string {
  if (isError) return `${name} failed: ${String(value)}.`;
  if (name === "lookupCompany") {
    const company = value as { name?: string; cik?: string };
    return `Found ${company.name ?? "the company"} (CIK ${company.cik ?? "unknown"}).`;
  }
  if (name === "fullTextSearch") {
    const rows = Array.isArray(value) ? value as Array<Record<string, unknown>> : [];
    const query = String(_input.query ?? "");
    if (!rows.length) return `No filings mention '${query}' in that range.`;
    const top = rows[0]!;
    return `Found ${rows.length} filings mentioning '${query}'; top hit: ${String(top.company ?? "Unknown company")} ${String(top.form ?? "filing")} filed ${String(top.filedAt ?? "unknown")}.`;
  }
  if (name === "listFilings") {
    const rows = Array.isArray(value) ? value as Array<Record<string, unknown>> : [];
    return rows.length
      ? `Found ${rows.length} filings, latest filed ${String(rows[0]?.filedAt ?? "unknown")}.`
      : "Found no filings.";
  }
  if (name === "fetchDocument") {
    const document = value as { pages?: number; chunks?: number };
    return `Read ${document.pages ?? 0} pages (${document.chunks ?? 0} passages).`;
  }
  if (name === "searchDocument") {
    const matches = Array.isArray(value) ? value as Array<Record<string, unknown>> : [];
    return matches.length ? `Best match on page ${String(matches[0]?.page ?? "unknown")}.` : "No matching passage.";
  }
  if (name === "verifyQuote") {
    const verification = value as { ok?: boolean; page?: number };
    return verification.ok
      ? `Quote verified on page ${verification.page ?? "unknown"}.`
      : "Quote not found.";
  }
  if (name === "recordFinding") {
    const result = value as { ok?: boolean; reason?: string };
    return result.ok ? "Finding recorded." : `Quote rejected: ${result.reason ?? "invalid finding"}.`;
  }
  if (name === "finish") return String((value as { summary?: string })?.summary ?? "Research finished.");
  void context;
  return `${name} completed.`;
}

export function summarizeFinding(finding: Finding, context: SummaryContext): string {
  const meta = context.docMeta.get(finding.docId);
  return `Verified evidence on page ${finding.source.page} of ${meta?.company ?? finding.source.company}'s ${meta?.form ?? finding.source.form}: ${finding.title}.`;
}

export function summarizeRejected(reason: string): string {
  return `Quote rejected: ${reason}.`;
}

export function isEdge(value: unknown): value is Omit<Edge, "findingId"> {
  if (!value || typeof value !== "object") return false;
  const edge = value as Record<string, unknown>;
  return typeof edge.from === "string"
    && typeof edge.to === "string"
    && ["board_seat", "related_party", "family", "investment"].includes(String(edge.type));
}

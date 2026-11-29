import { createSecFetch } from "./http.js";

export type Cache = {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
};

export type Edgar = {
  lookupCompany(ticker: string): Promise<{ cik: string; name: string }>;
  listFilings(cik: string, forms?: string[], limit?: number): Promise<Array<{
    form: string;
    filedAt: string;
    accession: string;
    url: string;
  }>>;
  fetchDocument(url: string): Promise<{
    docId: string;
    url: string;
    pages: number;
    chunks: Array<{ id: string; page: number; text: string }>;
  }>;
  searchDocument(docId: string, query: string, k?: number): Promise<Array<{
    id: string;
    page: number;
    score: number;
    text: string;
  }>>;
  fullTextSearch(query: string, options?: {
    forms?: string[];
    from?: string;
    to?: string;
    cik?: string;
    limit?: number;
  }): Promise<Array<{ company: string; cik: string; form: string; filedAt: string; url: string }>>;
  verifyQuote(docId: string, quote: string): Promise<{
    ok: boolean;
    chunkId?: string;
    page?: number;
    reason?: string;
  }>;
};

type Chunk = { id: string; page: number; text: string };
type StoredDoc = { docId: string; url: string; pages: number; chunks: Chunk[] };

const COMPANY_TICKERS_URL = "https://www.sec.gov/files/company_tickers.json";
const ARCHIVES = "https://www.sec.gov/Archives/edgar/data";
const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "in", "is",
  "it", "of", "on", "or", "that", "the", "this", "to", "was", "were", "with"
]);
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\ufe30-\ufe4f]/u;
const CJK_CHAR_CLASS = String.raw`[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\ufe30-\ufe4f]`;

export function normalize(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, "")
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[‐‑‒–—―−]/g, "-")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(new RegExp(`(${CJK_CHAR_CLASS})\\s+(?=${CJK_CHAR_CLASS})`, "gu"), "$1");
}

function digits(value: string): string {
  return value.replace(/\D/g, "").replace(/^0+(?=\d)/, "");
}

function paddedCik(value: string): string {
  return value.replace(/\D/g, "").padStart(10, "0");
}

function archiveUrl(cik: string, accession: string, filename: string): string {
  return `${ARCHIVES}/${digits(cik)}/${accession.replace(/-/g, "")}/${filename}`;
}

function decodeEntities(value: string): string {
  const named: Record<string, string> = {
    amp: "&", apos: "'", gt: ">", lt: "<", nbsp: " ", quot: '"',
    rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", mdash: "—", ndash: "–",
    copy: "©", reg: "®", trade: "™"
  };
  return value.replace(/&(#(?:x[\da-f]+|\d+)|[a-z]+);?/gi, (entity, key: string) => {
    if (key[0] === "#") {
      const hexadecimal = key[1]?.toLowerCase() === "x";
      const codePoint = Number.parseInt(key.slice(hexadecimal ? 2 : 1), hexadecimal ? 16 : 10);
      try {
        return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : entity;
      } catch {
        return entity;
      }
    }
    return named[key.toLowerCase()] ?? entity;
  });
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

function htmlToText(source: string): string {
  let value = source.replace(/[\u200b-\u200d\u2060\ufeff]/g, "");
  value = value.replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  value = value.replace(/<ix:header\b[^>]*>[\s\S]*?<\/ix:header\s*>/gi, " ");
  value = value.replace(/<([a-z][\w:-]*)\b(?=[^>]*\bstyle\s*=\s*(?:"[^"]*display\s*:\s*none[^"]*"|'[^']*display\s*:\s*none[^']*'|[^\s>]*display\s*:\s*none))[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  value = value.replace(/<([a-z][\w:-]*)\b(?=[^>]*\bstyle\s*=\s*(?:"[^"]*display\s*:\s*none[^"]*"|'[^']*display\s*:\s*none[^']*'|[^\s>]*display\s*:\s*none))[^>]*\/?>/gi, " ");
  value = value.replace(/<!--[\s\S]*?-->/g, " ");
  value = value.replace(/<\?xml\b[\s\S]*?\?>/gi, " ");
  value = value.replace(/<![^>]*>/g, " ");
  value = value.replace(/<([a-z][\w:-]*)\b([^>]*)>/gi, (tag, name: string, attributes: string) => {
    const style = attributes.match(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const styleText = style?.[1] ?? style?.[2] ?? style?.[3] ?? "";
    const pageBreak = /(?:page-break-(?:before|after)\s*:|break-(?:before|after)\s*:\s*page\b)/i.test(styleText);
    if (name.toLowerCase() === "hr" || pageBreak) return "\f";
    if (/^(td|th)$/i.test(name)) return " ";
    if (/^(p|div|br|tr|li|h[1-6]|table)$/i.test(name)) return "\n";
    if (/^sup$/i.test(name)) return " ";
    if (/^sub$/i.test(name)) return "";
    if (/^(span|b|strong|i|em|u|a|font|small|ix:[\w-]+)$/i.test(name)) return "";
    return " ";
  });
  value = value.replace(/<\/([a-z][\w:-]*)\s*>/gi, (tag, name: string) => {
    if (/^(p|div|br|tr|li|h[1-6]|table)$/i.test(name)) return "\n";
    if (/^(td|th)$/i.test(name)) return " ";
    if (/^sup$/i.test(name)) return " ";
    if (/^sub$/i.test(name)) return "";
    if (/^(span|b|strong|i|em|u|a|font|small|ix:[\w-]+)$/i.test(name)) return "";
    return " ";
  });
  value = decodeEntities(value);
  return value
    .replace(/[ \t\r\n]+/g, (run) => run.includes("\n") ? "\n" : " ")
    .split("\n")
    .map((line) => line.replace(/^[ \t]+|[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function splitChunks(text: string, page: number, firstId: number): Chunk[] {
  const chunks: Chunk[] = [];
  let remaining = text.trim();
  let id = firstId;
  while (remaining) {
    if (remaining.length <= 1_500) {
      chunks.push({ id: `c${id++}`, page, text: remaining });
      break;
    }

    const hardLimit = Math.min(1_800, remaining.length);
    const preferredStart = Math.floor(1_500 * 0.55);
    let cut = Math.max(
      remaining.lastIndexOf("\n\n", 1_500),
      remaining.lastIndexOf(". ", 1_500) + 1,
      remaining.lastIndexOf("! ", 1_500) + 1,
      remaining.lastIndexOf("? ", 1_500) + 1
    );
    if (cut < preferredStart) {
      const nextBoundary = [
        remaining.indexOf("\n\n", 1_500),
        remaining.indexOf(". ", 1_500) + 1,
        remaining.indexOf("! ", 1_500) + 1,
        remaining.indexOf("? ", 1_500) + 1
      ].filter((index) => index > 0 && index <= hardLimit);
      if (nextBoundary.length) {
        cut = Math.min(...nextBoundary);
      } else {
        const lastWhitespace = remaining.slice(0, 1_500).match(/[\s\S]*\s/u);
        cut = lastWhitespace && lastWhitespace[0].length > 1
          ? lastWhitespace[0].length - 1
          : 1_500;
      }
    }
    if (cut > hardLimit || cut <= 0) cut = 1_500;
    const chunkText = remaining.slice(0, cut).trim();
    if (chunkText) chunks.push({ id: `c${id++}`, page, text: chunkText });
    remaining = remaining.slice(cut).trim();
  }
  return chunks;
}

function estimatePages(text: string): string[] {
  const pages: string[] = [];
  let remaining = text.trim();
  while (remaining.length > 3_000) {
    const before = remaining.slice(0, 3_000).match(/[\s\S]*\s/u);
    const afterIndex = remaining.slice(3_000).search(/\s/u);
    const beforeCut = before ? before[0].length - 1 : -1;
    const afterCut = afterIndex < 0 ? -1 : 3_000 + afterIndex;
    let cut: number;
    if (beforeCut < 0) cut = afterCut < 0 ? 3_000 : afterCut;
    else if (afterCut < 0 || 3_000 - beforeCut <= afterCut - 3_000) cut = beforeCut;
    else cut = afterCut;
    pages.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) pages.push(remaining);
  return pages;
}

function tokenize(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token && !STOPWORDS.has(token));
}

function excerpt(text: string, terms: string[]): string {
  if (text.length <= 1_200) return text;
  const lower = text.toLowerCase();
  const firstHit = terms
    .map((term) => lower.indexOf(term))
    .filter((index) => index >= 0)
    .sort((a, b) => a - b)[0] ?? 0;
  let start = Math.max(0, firstHit - 150);
  if (start > 0) {
    const boundary = text.lastIndexOf(" ", start);
    if (boundary >= firstHit - 300) start = boundary + 1;
  }
  return text.slice(start, start + 1_200);
}

export function createEdgar(opts: {
  userAgent: string;
  fetch?: typeof fetch;
  cache?: Cache;
  minIntervalMs?: number;
}): Edgar {
  const secFetch = createSecFetch(opts.userAgent, opts.fetch ?? fetch, opts.minIntervalMs ?? 110);
  const responseCache = new Map<string, string>();
  const documents = new Map<string, StoredDoc>();

  const fetchText = async (url: string): Promise<string> => {
    const inMemory = responseCache.get(url);
    if (inMemory !== undefined) return inMemory;
    const persistentUrl = new URL(url).pathname.startsWith("/Archives/edgar/data/");
    const persisted = persistentUrl ? await opts.cache?.get(url) : undefined;
    if (persisted !== undefined) {
      responseCache.set(url, persisted);
      return persisted;
    }
    const response = await secFetch(url);
    const body = await response.text();
    responseCache.set(url, body);
    if (persistentUrl) await opts.cache?.set(url, body);
    return body;
  };

  return {
    async lookupCompany(ticker) {
      const body = JSON.parse(await fetchText(COMPANY_TICKERS_URL)) as Record<string, {
        cik_str: number;
        ticker: string;
        title: string;
      }>;
      const match = Object.values(body).find((company) => company.ticker.toLowerCase() === ticker.toLowerCase());
      if (!match) throw new Error(`Unknown SEC ticker: ${ticker}`);
      return { cik: String(match.cik_str), name: match.title };
    },

    async listFilings(cik, forms, limit = 10) {
      const padded = paddedCik(cik);
      const url = `https://data.sec.gov/submissions/CIK${padded}.json`;
      const body = JSON.parse(await fetchText(url)) as {
        filings: { recent: Record<string, Array<string | null>> };
      };
      const recent = body.filings.recent;
      const results = [];
      for (let index = 0; index < recent.form.length && results.length < limit; index++) {
        const form = recent.form[index];
        if (!form || (forms && !forms.includes(form))) continue;
        const accession = recent.accessionNumber[index];
        const filename = recent.primaryDocument[index];
        const filedAt = recent.filingDate[index];
        if (!accession || !filename || !filedAt) continue;
        results.push({
          form,
          filedAt,
          accession,
          url: archiveUrl(cik, accession, filename)
        });
      }
      return results;
    },

    async fetchDocument(url) {
      if (!isSecFilingUrl(url)) throw new Error("Only sec.gov filing URLs can be fetched.");
      const parsedUrl = new URL(url);
      const segments = parsedUrl.pathname.split("/").filter(Boolean);
      const filename = decodeURIComponent(segments.at(-1) ?? "");
      const accessionSegment = segments.at(-2) ?? "";
      const accession = accessionSegment.replace(/-/g, "");
      const docId = `${accession || segments.at(-2)}/${filename || segments.at(-1)}`;
      const source = await fetchText(url);
      const htmlDocument = /\.(?:html?|xhtml)$/i.test(parsedUrl.pathname)
        || /<(?:!doctype\s+html|html|head|body|script|style|ix:header|p|div|table|tr|td|th|br|span|hr)\b/i.test(source);
      const text = htmlDocument ? htmlToText(source) : source.trim();
      const pageTexts = text.includes("\f")
        ? text.split("\f").map((pageText) => pageText.trim()).filter(Boolean)
        : estimatePages(text);
      let nextId = 0;
      const chunks: Chunk[] = [];
      pageTexts.forEach((pageText, index) => {
        const pageChunks = splitChunks(pageText, index + 1, nextId);
        chunks.push(...pageChunks);
        nextId += pageChunks.length;
      });
      const document: StoredDoc = { docId, url, pages: pageTexts.length, chunks };
      documents.set(docId, document);
      return document;
    },

    async searchDocument(docId, query, k = 5) {
      const document = documents.get(docId);
      if (!document) throw new Error(`Document ${docId} has not been fetched in this Edgar instance`);
      const queryTerms = [...new Set(tokenize(query))];
      if (!queryTerms.length) return [];
      const tokenized = document.chunks.map((chunk) => tokenize(chunk.text));
      const averageLength = tokenized.reduce((sum, tokens) => sum + tokens.length, 0) / (tokenized.length || 1);
      const scores = tokenized.map((tokens) => {
        const frequencies = new Map<string, number>();
        tokens.forEach((token) => frequencies.set(token, (frequencies.get(token) ?? 0) + 1));
        let score = 0;
        for (const term of queryTerms) {
          const frequency = frequencies.get(term) ?? 0;
          if (!frequency) continue;
          const documentFrequency = tokenized.filter((candidate) => candidate.includes(term)).length;
          const inverse = Math.log(1 + (tokenized.length - documentFrequency + 0.5) / (documentFrequency + 0.5));
          score += inverse * (frequency * 2.2) /
            (frequency + 1.2 * (0.25 + 0.75 * tokens.length / averageLength));
        }
        return score;
      });
      const resultCount = Math.min(5, Math.max(0, k));
      return document.chunks
        .map((chunk, index) => ({ chunk, score: scores[index], index }))
        .filter(({ score }) => score > 0)
        .sort((a, b) => b.score - a.score || a.index - b.index)
        .slice(0, resultCount)
        .map(({ chunk, score }) => ({
          id: chunk.id,
          page: chunk.page,
          score,
          text: excerpt(chunk.text, queryTerms)
        }));
    },

    async fullTextSearch(query, options = {}) {
      const limit = Math.min(5, Math.max(0, options.limit ?? 5));
      if (!limit) return [];
      const today = new Date();
      const defaultTo = today.toISOString().slice(0, 10);
      const defaultFromDate = new Date(today);
      defaultFromDate.setFullYear(defaultFromDate.getFullYear() - 2);
      const params = new URLSearchParams();
      params.set("q", query.includes("\"") ? query : `"${query}"`);
      if (options.forms?.length) params.set("forms", options.forms.join(","));
      params.set("dateRange", "custom");
      params.set("startdt", options.from ?? defaultFromDate.toISOString().slice(0, 10));
      params.set("enddt", options.to ?? defaultTo);
      if (options.cik) params.set("ciks", paddedCik(options.cik));
      const body = JSON.parse(await fetchText(`https://efts.sec.gov/LATEST/search-index?${params}`)) as {
        hits?: { hits?: Array<{ _id: string; _source: Record<string, unknown> }> };
      };
      const results: Array<{ company: string; cik: string; form: string; filedAt: string; url: string }> = [];
      const seen = new Set<string>();
      for (const hit of body.hits?.hits ?? []) {
        const source = hit._source;
        const sourceCiks = Array.isArray(source.ciks) ? source.ciks.map(String) : [];
        if (options.cik && !sourceCiks.some((value) => paddedCik(value) === paddedCik(options.cik!))) continue;
        const cik = digits(sourceCiks[0] ?? "");
        const colon = hit._id.indexOf(":");
        const accession = String(source.adsh ?? (colon >= 0 ? hit._id.slice(0, colon) : "")).replace(/-/g, "");
        const filename = colon >= 0 ? hit._id.slice(colon + 1) : "";
        if (!cik || !accession || !filename) continue;
        const url = archiveUrl(cik, accession, filename);
        if (seen.has(url)) continue;
        seen.add(url);
        const displayNames = Array.isArray(source.display_names) ? source.display_names : [];
        const company = String(displayNames[0] ?? "").replace(/\s+\([^()]*\)\s+\(CIK\s+\d+\)\s*$/i, "").trim();
        results.push({
          company,
          cik,
          form: String(source.form ?? ""),
          filedAt: String(source.file_date ?? ""),
          url
        });
        if (results.length >= limit) break;
      }
      return results;
    },

    async verifyQuote(docId, quote) {
      const document = documents.get(docId);
      if (!document) {
        return { ok: false, reason: `Document ${docId} has not been fetched in this Edgar instance` };
      }
      const normalizedQuote = normalize(quote);
      const cjk = CJK_CHAR.test(normalizedQuote);
      if (cjk) {
        const characters = Array.from(normalizedQuote.replace(/\s/gu, "")).length;
        if (characters < 5) return { ok: false, reason: `Quote too short (${characters} characters; minimum 5)` };
        if (characters > 120) return { ok: false, reason: `Quote too long (${characters} characters; maximum 120)` };
      } else {
        const words = normalizedQuote ? normalizedQuote.split(" ").length : 0;
        if (words < 5) return { ok: false, reason: `Quote too short (${words} words; minimum 5)` };
        if (words > 40) return { ok: false, reason: `Quote too long (${words} words; maximum 40)` };
      }
      let fullText = "";
      const starts: Array<{ offset: number; chunk: Chunk }> = [];
      for (const chunk of document.chunks) {
        const normalizedChunk = normalize(chunk.text);
        const separator = fullText && !(CJK_CHAR.test(fullText.at(-1) ?? "") && CJK_CHAR.test(normalizedChunk[0] ?? "")) ? " " : "";
        if (separator) fullText += separator;
        starts.push({ offset: fullText.length, chunk });
        fullText += normalizedChunk;
      }
      const offset = fullText.indexOf(normalizedQuote);
      if (offset < 0) {
        return { ok: false, reason: `Quote not found in document ${docId} (exact-match after normalisation)` };
      }
      let match: { offset: number; chunk: Chunk } | undefined;
      for (const item of starts) {
        if (item.offset <= offset) match = item;
        else break;
      }
      return { ok: true, chunkId: match?.chunk.id, page: match?.chunk.page };
    }
  };
}

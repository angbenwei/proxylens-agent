import { normalize, type Edgar } from "../../src/edgar/index.js";
import type { Seed } from "../../src/agent/types.js";

export const fixtureSeeds: Seed[] = [
  { id: "s1", flag: "The board considered a transaction only after a detailed review by independent directors." },
  { id: "s2", flag: "Tesla invested in xAI Holdings following a board review." },
  { id: "s3", flag: "Director JB Straubel leads Redwood Materials, which works with Tesla." }
];

export const xaiText = "Tesla disclosed its xAI Holdings investment after an independent board review.";
export const redwoodText = "Tesla disclosed that Redwood Materials supplies battery recycling services.";

export function fakeEdgar(): { edgar: Edgar; docs: Map<string, string> } {
  const docs = new Map<string, string>();
  const edgar = {
    lookupCompany: async () => ({ cik: "1318605", name: "Tesla, Inc." }),
    listFilings: async () => [],
    fullTextSearch: async (query: string) => [{
      company: "Tesla, Inc.",
      cik: "1318605",
      form: "10-K/A",
      filedAt: "2026-04-30",
      url: query.toLowerCase().includes("redwood")
        ? "https://www.sec.gov/Archives/edgar/data/1318605/000000001/redwood.htm"
        : "https://www.sec.gov/Archives/edgar/data/1318605/000000001/xai.htm"
    }],
    fetchDocument: async (url: string) => {
      const isRedwood = url.includes("redwood");
      const docId = isRedwood ? "000000001/redwood.htm" : "000000001/xai.htm";
      const text = isRedwood ? redwoodText : xaiText;
      docs.set(docId, text);
      return { docId, url, pages: 1, chunks: [{ id: "c0", page: 1, text }] };
    },
    searchDocument: async (docId: string) => {
      const text = docs.get(docId) ?? "";
      return text ? [{ id: "c0", page: 1, score: 1, text }] : [];
    },
    verifyQuote: async (docId: string, quote: string) => {
      const text = docs.get(docId) ?? "";
      const normalizedQuote = normalize(quote);
      const ok = Boolean(text && normalizedQuote && normalize(text).includes(normalizedQuote));
      return ok
        ? { ok: true, chunkId: "c0", page: 1 }
        : { ok: false, reason: `Quote not found in document ${docId} (exact-match after normalisation)` };
    }
  };
  return { edgar: edgar as unknown as Edgar, docs };
}

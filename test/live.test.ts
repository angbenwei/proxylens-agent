import { describe, expect, it } from "vitest";
import { DiskCache } from "../cli/diskCache.js";
import { createEdgar } from "../src/edgar/index.js";

describe.skipIf(process.env.LIVE !== "1")("live SEC EDGAR", () => {
  it("fetches Tesla's latest proxy and verifies sourced and fabricated quotes", async () => {
    const userAgent = process.env.SEC_USER_AGENT;
    if (!userAgent) throw new Error("SEC_USER_AGENT must be set for live tests");
    const edgar = createEdgar({ userAgent, cache: new DiskCache() });
    const company = await edgar.lookupCompany("TSLA");
    expect(company.cik).toBe("1318605");
    const filing = (await edgar.listFilings(company.cik, ["DEF 14A"], 1))[0];
    expect(filing).toBeDefined();
    const document = await edgar.fetchDocument(filing!.url);
    const sourced = await edgar.verifyQuote(
      document.docId,
      "PricewaterhouseCoopers LLP has audited Tesla's financial statements since 2005"
    );
    if (!sourced.ok) {
      const matches = await edgar.searchDocument(document.docId, "PricewaterhouseCoopers", 5);
      console.error("LIVE PricewaterhouseCoopers search matches:", matches.map((match) => match.text));
    }
    expect(sourced.ok).toBe(true);
    expect(await edgar.verifyQuote(
      document.docId,
      "Tesla's board unanimously resolved to relocate its headquarters to the Moon in 2026"
    )).toMatchObject({ ok: false });
  }, 60_000);
});

import { describe, expect, it, vi } from "vitest";
import { createEdgar, normalize } from "../src/edgar/index.js";

function mockFetch(responses: Record<string, string>): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const body = responses[url];
    if (body === undefined) throw new Error(`Unexpected URL: ${url}`);
    return new Response(body);
  }) as typeof fetch;
}

describe("EDGAR company and filing lookups", () => {
  it("looks up ticker case-insensitively and sends the User-Agent", async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("User-Agent")).toBe("ProxyLens test contact@example.com");
      return new Response(JSON.stringify({
        "0": { cik_str: 1318605, ticker: "TSLA", title: "Tesla, Inc." }
      }));
    }) as typeof globalThis.fetch;
    const edgar = createEdgar({ userAgent: "ProxyLens test contact@example.com", fetch, minIntervalMs: 0 });

    await expect(edgar.lookupCompany("tsla")).resolves.toEqual({ cik: "1318605", name: "Tesla, Inc." });
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(edgar.lookupCompany("NOPE")).rejects.toThrow("Unknown SEC ticker: NOPE");
  });

  it("uses persistent response caching only for immutable Archives documents", async () => {
    const urls = {
      tickers: "https://www.sec.gov/files/company_tickers.json",
      submissions: "https://data.sec.gov/submissions/CIK0000000001.json",
      search: "https://efts.sec.gov/LATEST/search-index",
      archive: "https://www.sec.gov/Archives/edgar/data/1/000000000126000001/report.txt"
    };
    const cached = new Map<string, string>();
    const cache = {
      get: vi.fn(async (key: string) => cached.get(key)),
      set: vi.fn(async (key: string, value: string) => { cached.set(key, value); })
    };
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === urls.tickers) {
        return new Response(JSON.stringify({ "0": { cik_str: 1, ticker: "ONE", title: "One, Inc." } }));
      }
      if (url === urls.submissions) {
        return new Response(JSON.stringify({ filings: { recent: {
          form: [], filingDate: [], accessionNumber: [], primaryDocument: []
        } } }));
      }
      if (url.startsWith(urls.search)) return new Response(JSON.stringify({ hits: { hits: [] } }));
      if (url === urls.archive) return new Response("immutable filing text");
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof globalThis.fetch;
    const edgar = createEdgar({ userAgent: "test", fetch, cache, minIntervalMs: 0 });

    await edgar.lookupCompany("ONE");
    await edgar.listFilings("1");
    await edgar.fullTextSearch("query", { from: "2025-01-01", to: "2025-12-31" });
    await edgar.fetchDocument(urls.archive);

    expect(cache.get.mock.calls.map(([key]) => key)).toEqual([urls.archive]);
    expect(cache.set.mock.calls.map(([key]) => key)).toEqual([urls.archive]);
  });

  it("pads the submissions CIK, filters exact forms, applies limit, and builds archive URLs", async () => {
    const url = "https://data.sec.gov/submissions/CIK0000000123.json";
    const fetch = mockFetch({
      [url]: JSON.stringify({
        filings: {
          recent: {
            form: ["8-K", "DEF 14A", "DEF 14A"],
            filingDate: ["2026-04-01", "2026-03-01", "2025-03-01"],
            accessionNumber: ["0000000123-26-000003", "0000000123-26-000002", "0000000123-25-000001"],
            primaryDocument: ["report.htm", "proxy.htm", "old-proxy.htm"]
          }
        }
      })
    });
    const edgar = createEdgar({ userAgent: "test", fetch, minIntervalMs: 0 });

    const filings = await edgar.listFilings("0000000123", ["DEF 14A"], 1);
    expect(filings).toEqual([{
      form: "DEF 14A",
      filedAt: "2026-03-01",
      accession: "0000000123-26-000002",
      url: "https://www.sec.gov/Archives/edgar/data/123/000000012326000002/proxy.htm"
    }]);
    expect(fetch).toHaveBeenCalledWith(url, expect.anything());
  });
});

describe("document fetching and search", () => {
  it("only fetches SEC documents from HTTPS SEC hosts", async () => {
    const allowedUrl = "https://sec.gov/Archives/edgar/data/123/abc/filing.txt";
    const fetch = mockFetch({ [allowedUrl]: "SEC filing text" });
    const edgar = createEdgar({ userAgent: "test", fetch, minIntervalMs: 0 });

    await expect(edgar.fetchDocument(allowedUrl)).resolves.toMatchObject({ pages: 1 });
    await expect(edgar.fetchDocument("http://www.sec.gov/Archives/edgar/data/123/abc/filing.txt"))
      .rejects.toThrow("Only sec.gov filing URLs can be fetched.");
    await expect(edgar.fetchDocument("https://example.com/filing.txt"))
      .rejects.toThrow("Only sec.gov filing URLs can be fetched.");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("strips hidden markup, keeps table text, decodes entities, and splits pages", async () => {
    const url = "https://www.sec.gov/Archives/edgar/data/123/000000012326000002/proxy.htm";
    const html = `
      <!DOCTYPE html>
      <?xml version="1.0" encoding="UTF-8"?>
      <!CUSTOM declaration>
      <html><head>head noise</head><body>
      <script>script noise</script><style>.x { color: red }</style>
      <ix:header><ix:hidden>ix noise</ix:hidden></ix:header>
      <p>First &amp; second &lt;word&gt; &#39; &#x1F642; &nbsp; &mdash; &ndash; &rsquo; &ldquo;yes&rdquo; zero​width⁠clean﻿</p>
      <p>Pricewater<b>house</b>Coopers and $<ix:nonFraction>2.0</ix:nonFraction> billion.</p>
      <p>Footnoted amount $2.0<sup>1</sup> and index X<sub>2</sub>.</p>
      <div style="display:none">hidden display content</div>
      <table><tr><td>Revenue</td><td>$12</td></tr></table>
      <div style="page-break-before: always">Second page</div>
      <hr><p>Third page</p>
      </body></html>
    `;
    const fetch = mockFetch({ [url]: html });
    const edgar = createEdgar({ userAgent: "test", fetch, minIntervalMs: 0 });
    const document = await edgar.fetchDocument(url);

    expect(document.docId).toBe("000000012326000002/proxy.htm");
    expect(document.pages).toBe(3);
    expect(document.chunks.map((chunk) => chunk.page)).toEqual([1, 2, 3]);
    const text = document.chunks.map((chunk) => chunk.text).join(" ");
    expect(text).toContain("First & second <word> ' 🙂 — – ’ “yes”");
    expect(text).toContain("Revenue $12");
    expect(text).toContain("zerowidthclean");
    expect(text).toContain("PricewaterhouseCoopers");
    expect(text).toContain("$2.0 billion");
    expect(text).toContain("$2.0 1 and index X 2");
    expect(text).not.toMatch(/DOCTYPE|xml version|CUSTOM declaration/i);
    expect(text).toContain("Second page");
    expect(text).not.toMatch(/noise|hidden display content/);
  });

  it("estimates pages without markers and keeps chunks within pages and target size", async () => {
    const url = "https://www.sec.gov/Archives/edgar/data/123/abc/report.txt";
    const text = Array.from({ length: 6_400 }, (_, index) => index % 80 === 79 ? "." : "x").join("");
    const edgar = createEdgar({ userAgent: "test", fetch: mockFetch({ [url]: text }), minIntervalMs: 0 });
    const document = await edgar.fetchDocument(url);

    expect(document.pages).toBe(3);
    expect(document.chunks.length).toBeGreaterThan(3);
    expect(document.chunks.every((chunk) => chunk.text.length <= 1_800)).toBe(true);
    expect(document.chunks.map((chunk) => chunk.page)).toEqual(
      document.chunks.map((chunk) => Math.ceil((Number(chunk.id.slice(1)) + 1) / 2))
    );
  });

  it("keeps estimated pages and fallback chunks on whitespace boundaries", async () => {
    const url = "https://www.sec.gov/Archives/edgar/data/123/abc/words.txt";
    const text = Array(1_000).fill("word").join(" ");
    const edgar = createEdgar({ userAgent: "test", fetch: mockFetch({ [url]: text }), minIntervalMs: 0 });
    const document = await edgar.fetchDocument(url);

    expect(document.pages).toBe(2);
    expect(document.chunks.length).toBeGreaterThan(2);
    expect(document.chunks.every((chunk) => chunk.text.split(/\s+/).every((word) => word === "word"))).toBe(true);
  });

  it("leaves plain-text angle-bracket content untouched", async () => {
    const url = "https://www.sec.gov/Archives/edgar/data/123/abc/plain.txt";
    const text = "A < B and C > D";
    const edgar = createEdgar({ userAgent: "test", fetch: mockFetch({ [url]: text }), minIntervalMs: 0 });

    expect((await edgar.fetchDocument(url)).chunks[0]?.text).toBe(text);
  });

  it("ranks relevant chunks first, caps k at five, and limits returned text", async () => {
    const url = "https://www.sec.gov/Archives/edgar/data/123/abc/search.txt";
    const content = `${"filler ".repeat(230)}\n\nRelated person transactions include compensation and benefits. `
      + Array.from({ length: 12 }, (_, index) => `Paragraph ${index}: related person transactions.`).join("\n\n")
      + "x".repeat(2_000);
    const edgar = createEdgar({ userAgent: "test", fetch: mockFetch({ [url]: content }), minIntervalMs: 0 });
    const document = await edgar.fetchDocument(url);
    const results = await edgar.searchDocument(document.docId, "related person transactions", 100);

    expect(results.length).toBeLessThanOrEqual(5);
    expect(results[0]?.text.toLowerCase()).toContain("related person");
    expect(results.every((result) => result.text.length <= 1_200)).toBe(true);
    expect(await edgar.searchDocument(document.docId, "zzznotfound")).toEqual([]);
  });
});

describe("full text search", () => {
  it("sends requested parameters, maps hits, and filters CIK client-side", async () => {
    let requestedUrl = "";
    const fetch: typeof globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      requestedUrl = String(input);
      return new Response(JSON.stringify({
        hits: {
          hits: [
            {
              _id: "0001628280-26-043411:exhibit101-8xk.htm",
              _source: {
                display_names: ["SPACE EXPLORATION TECHNOLOGIES CORP  (SPCX)  (CIK 0001181412)"],
                form: "8-K",
                file_date: "2026-04-02",
                ciks: ["0001181412"],
                adsh: "0001628280-26-043411"
              }
            },
            {
              _id: "0001628280-26-043412:other.htm",
              _source: {
                display_names: ["Other Corp (OTHR) (CIK 0000000123)"],
                form: "8-K",
                file_date: "2026-04-02",
                ciks: ["0000000123"],
                adsh: "0001628280-26-043412"
              }
            }
          ]
        }
      }));
    }) as typeof globalThis.fetch;
    const edgar = createEdgar({ userAgent: "test", fetch, minIntervalMs: 0 });
    const results = await edgar.fullTextSearch("xAI investment", {
      forms: ["8-K", "DEF 14A"],
      from: "2025-01-01",
      to: "2026-12-31",
      cik: "1181412",
      limit: 5
    });
    const params = new URL(requestedUrl).searchParams;

    expect(params.get("q")).toBe('"xAI investment"');
    expect(params.get("forms")).toBe("8-K,DEF 14A");
    expect(params.get("dateRange")).toBe("custom");
    expect(params.get("startdt")).toBe("2025-01-01");
    expect(params.get("enddt")).toBe("2026-12-31");
    expect(params.get("ciks")).toBe("0001181412");
    expect(results).toEqual([{
      company: "SPACE EXPLORATION TECHNOLOGIES CORP",
      cik: "1181412",
      form: "8-K",
      filedAt: "2026-04-02",
      url: "https://www.sec.gov/Archives/edgar/data/1181412/000162828026043411/exhibit101-8xk.htm"
    }]);
  });
});

describe("quote verification", () => {
  it("ignores zero-width characters during quote normalization", () => {
    expect(normalize("a\u200bb\u200cc\u200dd\u2060e\ufefff")).toBe("abcdef");
  });

  it("normalizes punctuation, nbsp, and whitespace before matching", async () => {
    const url = "https://www.sec.gov/Archives/edgar/data/123/abc/quotes.txt";
    const text = "The board’s “careful” review—was completed after the meeting.";
    const edgar = createEdgar({ userAgent: "test", fetch: mockFetch({ [url]: text }), minIntervalMs: 0 });
    const document = await edgar.fetchDocument(url);
    const result = await edgar.verifyQuote(
      document.docId,
      "The board's \"careful\" review—was   completed after the meeting."
    );

    expect(result).toMatchObject({ ok: true, chunkId: "c0", page: 1 });
    expect(normalize("腾讯 控股 有限公司 年度 报告")).toBe("腾讯控股有限公司年度报告");
  });

  it("matches across chunks and supports CJK quote matching", async () => {
    const url = "https://www.sec.gov/Archives/edgar/data/123/abc/cross.txt";
    const phrase = "The board approved the related party transaction after independent review";
    const splitAt = phrase.indexOf(" transaction");
    const text = `${"filler ".repeat(220)} ${phrase.slice(0, splitAt)}\n\n${phrase.slice(splitAt)} in the annual report.`;
    const edgar = createEdgar({ userAgent: "test", fetch: mockFetch({ [url]: text }), minIntervalMs: 0 });
    const document = await edgar.fetchDocument(url);
    expect(document.chunks.length).toBeGreaterThan(1);
    expect(await edgar.verifyQuote(document.docId, phrase)).toMatchObject({ ok: true });

    const cjkUrl = "https://www.sec.gov/Archives/edgar/data/123/abc/cjk.txt";
    const cjkEdgar = createEdgar({
      userAgent: "test",
      fetch: mockFetch({ [cjkUrl]: "腾讯 控股 有限公司 年度 报告" }),
      minIntervalMs: 0
    });
    const cjkDoc = await cjkEdgar.fetchDocument(cjkUrl);
    expect(await cjkEdgar.verifyQuote(cjkDoc.docId, "腾讯控股有限公司年度报告")).toMatchObject({ ok: true });
  });

  it("rejects made-up, too-short, too-long, and unknown-document quotes", async () => {
    const url = "https://www.sec.gov/Archives/edgar/data/123/abc/reject.txt";
    const edgar = createEdgar({
      userAgent: "test",
      fetch: mockFetch({ [url]: "Tesla disclosed the transaction in its annual proxy statement for shareholders." }),
      minIntervalMs: 0
    });
    const document = await edgar.fetchDocument(url);
    expect(await edgar.verifyQuote(document.docId, "This invented sentence is completely not present")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("exact-match")
    });
    expect(await edgar.verifyQuote(document.docId, "only four words")).toMatchObject({
      ok: false,
      reason: "Quote too short (3 words; minimum 5)"
    });
    expect(await edgar.verifyQuote(document.docId, Array(41).fill("word").join(" "))).toMatchObject({
      ok: false,
      reason: "Quote too long (41 words; maximum 40)"
    });
    expect(await edgar.verifyQuote("missing/doc.txt", "a quote that is long enough")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("has not been fetched")
    });
  });
});

describe("SEC request throttling", () => {
  it("keeps requests at least minIntervalMs apart", async () => {
    const started: number[] = [];
    const fetch: typeof globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      started.push(Date.now());
      return new Response(String(input).includes("submissions")
        ? JSON.stringify({ filings: { recent: { form: [], filingDate: [], accessionNumber: [], primaryDocument: [] } } })
        : JSON.stringify({ "0": { cik_str: 1318605, ticker: "TSLA", title: "Tesla, Inc." } }));
    }) as typeof globalThis.fetch;
    const edgar = createEdgar({ userAgent: "test", fetch, minIntervalMs: 50 });
    await Promise.all([
      edgar.listFilings("1"),
      edgar.lookupCompany("TSLA")
    ]);

    expect(started).toHaveLength(2);
    expect(started[1]! - started[0]!).toBeGreaterThanOrEqual(50);
  });
});

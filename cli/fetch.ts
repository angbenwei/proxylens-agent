import { createEdgarFromEnv, loadEnv } from "./env.js";
import { DiskCache } from "./diskCache.js";

async function main(): Promise<void> {
  await loadEnv();
  const edgar = createEdgarFromEnv(new DiskCache());
  const ticker = process.argv[2] ?? "TSLA";
  const company = await edgar.lookupCompany(ticker);
  console.log(`${company.name} (CIK ${company.cik})`);
  const filing = (await edgar.listFilings(company.cik, ["DEF 14A"], 1))[0];
  if (!filing) throw new Error(`No DEF 14A filing found for ${ticker}`);
  console.log(`Latest DEF 14A: ${filing.url} (${filing.filedAt})`);
  const document = await edgar.fetchDocument(filing.url);
  console.log(`Document: ${document.pages} pages, ${document.chunks.length} chunks`);
  const results = await edgar.searchDocument(document.docId, "related person transactions", 3);
  console.log('Top chunks for "related person transactions":');
  for (const result of results) {
    console.log(`${result.id} page ${result.page}: ${result.text.slice(0, 200).replace(/\s+/g, " ")}`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

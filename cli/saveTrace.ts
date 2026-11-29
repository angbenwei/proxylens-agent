import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Result } from "../src/agent/types.js";

export async function saveTrace(ticker: string, result: Result): Promise<string> {
  const safeTicker = ticker.replace(/[^A-Za-z0-9._-]/g, "_");
  const timestamp = result.startedAt.replace(/:/g, "-");
  const directory = join(process.cwd(), "traces");
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${safeTicker}-${timestamp}.json`);
  await writeFile(path, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  return path;
}

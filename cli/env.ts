import { readFile } from "node:fs/promises";
import { createEdgar, type Cache, type Edgar } from "../src/edgar/index.js";

export async function loadEnv(path = ".env"): Promise<void> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }

  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || match[1] in process.env) continue;
    let value = match[2] ?? "";
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "");
    }
    process.env[match[1]] = value;
  }
}

export function createEdgarFromEnv(cache?: Cache): Edgar {
  const userAgent = process.env.SEC_USER_AGENT;
  if (!userAgent?.trim()) {
    throw new Error("SEC_USER_AGENT is missing; set it in your environment or .env file.");
  }
  return createEdgar({ userAgent, cache });
}

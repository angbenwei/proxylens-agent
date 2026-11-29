import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Cache } from "../src/edgar/index.js";

export class DiskCache implements Cache {
  constructor(private readonly directory = join(process.cwd(), ".cache")) {}

  private fileFor(key: string): string {
    const hash = createHash("sha1").update(key).digest("hex");
    return join(this.directory, `${hash}.txt`);
  }

  async get(key: string): Promise<string | undefined> {
    try {
      return await readFile(this.fileFor(key), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async set(key: string, value: string): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    await writeFile(this.fileFor(key), value, "utf8");
  }
}

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { Ecosystem } from "./names.js";
import { type PackageInfo, PackageInfoSchema, type RegistryClient } from "./registry.js";

const HOUR = 3_600_000;
const Entry = z.object({ name: z.string(), at: z.number(), info: PackageInfoSchema });

export function defaultCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.XDG_CACHE_HOME) return path.join(env.XDG_CACHE_HOME, "verdict");
  if (process.platform === "win32" && env.LOCALAPPDATA) return path.join(env.LOCALAPPDATA, "verdict", "cache");
  return path.join(os.homedir(), ".cache", "verdict");
}

/** Remembers registry answers on disk. "Not found" expires quickly, since a name can be registered any minute. */
export class CachedRegistry implements RegistryClient {
  constructor(
    private readonly inner: RegistryClient,
    private readonly dir: string,
    private readonly now: () => number = Date.now,
  ) {}

  async lookup(ecosystem: Ecosystem, name: string): Promise<PackageInfo> {
    const hash = createHash("sha256").update(name).digest("hex").slice(0, 40);
    const file = path.join(this.dir, "v1", ecosystem, `${hash}.json`);
    try {
      const entry = Entry.parse(JSON.parse(await fs.readFile(file, "utf8")));
      const age = this.now() - entry.at;
      if (entry.name === name && age >= 0 && age < (entry.info.exists ? 24 * HOUR : HOUR / 6)) return entry.info;
    } catch {
      // Missing or damaged entries are simply looked up again.
    }
    const info = await this.inner.lookup(ecosystem, name);
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const temp = `${file}.${randomUUID()}.tmp`;
      await fs.writeFile(temp, JSON.stringify({ name, at: this.now(), info }));
      await fs.rename(temp, file);
    } catch {
      // A read-only home folder only costs speed.
    }
    return info;
  }
}

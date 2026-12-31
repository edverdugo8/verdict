import { z } from "zod";
import type { Ecosystem } from "./names.js";

export const PackageInfoSchema = z.object({
  exists: z.boolean(),
  /** Set when the name exists only as a tombstone: removed for security, or fully unpublished. */
  removed: z.string().optional(),
  createdAt: z.iso.datetime({ offset: true }).optional(),
  weeklyDownloads: z.number().optional(),
  /** True or false when known; absent when the registry did not say. */
  hasRepository: z.boolean().optional(),
});
export type PackageInfo = z.infer<typeof PackageInfoSchema>;

export interface RegistryClient {
  /** Throws when the registry cannot be reached or answers with something unexpected. */
  lookup(ecosystem: Ecosystem, name: string): Promise<PackageInfo>;
}

export type Fetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

/** Above this many weekly downloads a package is established, so its age is not worth a large download. */
const ESTABLISHED = 100_000;

const NpmVersion = z.object({
  version: z.string(),
  repository: z.union([z.string(), z.object({ url: z.string().optional() })]).nullish().catch(undefined),
});
const NpmDocument = z.object({
  time: z.object({ created: z.string().optional(), unpublished: z.unknown().optional() }).optional(),
});
const NpmDownloads = z.object({ downloads: z.number() });
const PyPiProject = z.object({
  info: z.object({
    home_page: z.string().nullish(),
    project_urls: z.record(z.string(), z.string().nullable()).nullish(),
  }),
  releases: z.record(z.string(), z.array(z.object({ upload_time_iso_8601: z.string() }))).optional(),
  urls: z.array(z.object({ upload_time_iso_8601: z.string() })).default([]),
});
const PyPiDownloads = z.object({ data: z.object({ last_week: z.number() }) });

const CODE_HOST = /(?:github|gitlab|bitbucket|codeberg|sourcehut|sr\.ht|gitee|launchpad|sourceforge|git\.)/i;

function isRepositoryLink(value: string | undefined | null): boolean {
  if (!value) return false;
  if (/^(?:(?:github|gitlab|bitbucket):)?[\w.-]+\/[\w.-]+$/.test(value)) return true;
  const url = value.replace(/^git\+/, "").replace(/^(?:ssh:\/\/)?git@([^:/]+)[:/]/, "https://$1/").replace(/^git:/, "https:");
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) && parsed.hostname.includes(".") && parsed.pathname.length > 1;
  } catch {
    return false;
  }
}

function earliest(times: string[]): string | undefined {
  return times.reduce<string | undefined>((min, t) => (min === undefined || Date.parse(t) < Date.parse(min) ? t : min), undefined);
}

export class HttpRegistryClient implements RegistryClient {
  constructor(
    private readonly fetch: Fetch = globalThis.fetch,
    private readonly timeoutMs = 5000,
  ) {}

  lookup(ecosystem: Ecosystem, name: string): Promise<PackageInfo> {
    return ecosystem === "npm" ? this.npm(name) : this.pypi(name);
  }

  /** Returns null for 404. Retries once on network errors, 429 and 5xx. */
  private async json<T>(url: string, schema: z.ZodType<T>): Promise<T | null> {
    for (let attempt = 0; ; attempt += 1) {
      let problem: string;
      try {
        const response = await this.fetch(url, {
          headers: { accept: "application/json", "user-agent": "verdict-gate" },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (response.ok) {
          const parsed = schema.safeParse(await response.json());
          if (parsed.success) return parsed.data;
          throw new RegistryError(`${new URL(url).host} sent an unexpected response`);
        }
        await response.body?.cancel();
        if (response.status === 404) return null;
        problem = `${new URL(url).host} answered ${response.status}`;
        if (response.status !== 429 && response.status < 500) throw new RegistryError(problem);
      } catch (error) {
        if (error instanceof RegistryError) throw error;
        const timedOut = (error as Error).name === "TimeoutError";
        problem = `${new URL(url).host} ${timedOut ? "timed out" : "could not be reached"}`;
      }
      if (attempt >= 1) throw new RegistryError(problem);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  private async npm(name: string): Promise<PackageInfo> {
    const encoded = name.replace("/", "%2f");
    const [latest, downloads] = await Promise.all([
      this.json(`https://registry.npmjs.org/${encoded}/latest`, NpmVersion),
      this.json(`https://api.npmjs.org/downloads/point/last-week/${name}`, NpmDownloads).catch(() => null),
    ]);
    const weeklyDownloads = downloads?.downloads;
    const document = async () => this.json(`https://registry.npmjs.org/${encoded}`, NpmDocument);
    if (!latest) {
      const doc = await document();
      if (!doc) return { exists: false };
      if (doc.time?.unpublished !== undefined) return { exists: false, removed: "it was unpublished" };
      return { exists: true, ...(weeklyDownloads === undefined ? {} : { weeklyDownloads }) };
    }
    const url = typeof latest.repository === "string" ? latest.repository : latest.repository?.url;
    if (latest.version.endsWith("-security") || /npm\/security-holder/.test(url ?? "")) {
      return { exists: false, removed: "npm removed it for security reasons" };
    }
    const created = (weeklyDownloads ?? 0) >= ESTABLISHED ? undefined : (await document())?.time?.created;
    return {
      exists: true,
      hasRepository: isRepositoryLink(url),
      ...(weeklyDownloads === undefined ? {} : { weeklyDownloads }),
      ...(created === undefined ? {} : { createdAt: created }),
    };
  }

  private async pypi(name: string): Promise<PackageInfo> {
    const [project, downloads] = await Promise.all([
      this.json(`https://pypi.org/pypi/${name}/json`, PyPiProject),
      // pypistats is a small volunteer service with a low rate limit, so this signal is optional.
      this.json(`https://pypistats.org/api/packages/${name}/recent`, PyPiDownloads).catch(() => null),
    ]);
    if (!project) return { exists: false };
    const files = project.releases ? Object.values(project.releases).flat() : [];
    const created = earliest(files.map((f) => f.upload_time_iso_8601));
    const links = Object.entries(project.info.project_urls ?? {});
    const hasRepository =
      [project.info.home_page, ...links.map(([, url]) => url)].some((url) => CODE_HOST.test(url ?? "") && isRepositoryLink(url)) ||
      links.some(([label, url]) => /source|repo|code/i.test(label) && isRepositoryLink(url));
    return {
      exists: true,
      hasRepository,
      ...(downloads ? { weeklyDownloads: downloads.data.last_week } : {}),
      ...(created === undefined ? {} : { createdAt: created }),
    };
  }
}

export class RegistryError extends Error {
  override name = "RegistryError";
}

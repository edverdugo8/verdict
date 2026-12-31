import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { CachedRegistry } from "../../src/packages/cache.js";
import { type Fetch, HttpRegistryClient } from "../../src/packages/registry.js";
import { FakeRegistry, HEALTHY, tempDir } from "../helpers.js";

type Reply = unknown | { status: number };
function client(routes: Record<string, Reply | Reply[]>) {
  const calls: string[] = [];
  const fetch: Fetch = async (url) => {
    calls.push(url);
    const route = routes[url];
    const reply = Array.isArray(route) ? route.shift() : route;
    if (reply instanceof Error) throw reply;
    if (reply === undefined) return new Response("{}", { status: 404 });
    const status = (reply as { status?: number }).status;
    return typeof status === "number" ? new Response("", { status }) : Response.json(reply);
  };
  return { http: new HttpRegistryClient(fetch), calls };
}
const NPM = "https://registry.npmjs.org";
const STATS = "https://api.npmjs.org/downloads/point/last-week";

test("npm: a new scoped package", async () => {
  const { http } = client({
    [`${NPM}/@a%2fb/latest`]: { version: "1.0.0", repository: { url: "git+https://github.com/a/b.git" } },
    [`${NPM}/@a%2fb`]: { time: { created: "2026-12-20T00:00:00.000Z" } },
    [`${STATS}/@a/b`]: { downloads: 7 },
  });
  expect(await http.lookup("npm", "@a/b")).toEqual({ exists: true, hasRepository: true, weeklyDownloads: 7, createdAt: "2026-12-20T00:00:00.000Z" });
});

test("npm: popular packages skip the large document", async () => {
  const { http, calls } = client({ [`${NPM}/zod/latest`]: { version: "4.0.0" }, [`${STATS}/zod`]: { downloads: 9e7 } });
  expect(await http.lookup("npm", "zod")).toMatchObject({ exists: true, hasRepository: false });
  expect(calls).not.toContain(`${NPM}/zod`);
});

test("npm: missing, unpublished and security placeholders", async () => {
  expect(await client({}).http.lookup("npm", "x")).toEqual({ exists: false });
  expect(await client({ [`${NPM}/x`]: { time: { unpublished: {} } } }).http.lookup("npm", "x")).toMatchObject({ exists: false, removed: expect.any(String) });
  expect(await client({ [`${NPM}/x/latest`]: { version: "0.0.1-security", repository: "npm/security-holder" } }).http.lookup("npm", "x")).toMatchObject({ exists: false, removed: expect.any(String) });
});

test("pypi: earliest upload, links, and optional download counts", async () => {
  const { http } = client({
    "https://pypi.org/pypi/x/json": {
      info: { home_page: null, project_urls: { Source: "https://github.com/x/x" } },
      releases: { "2.0": [{ upload_time_iso_8601: "2026-02-01T00:00:00Z" }], "1.0": [{ upload_time_iso_8601: "2025-02-01T00:00:00Z" }], "0.1": [] },
    },
    "https://pypistats.org/api/packages/x/recent": [{ status: 429 }, { status: 429 }],
  });
  expect(await http.lookup("pypi", "x")).toEqual({ exists: true, hasRepository: true, createdAt: "2025-02-01T00:00:00Z" });
});

test("one retry, then an error; odd responses are errors too", async () => {
  const down = { status: 503 };
  const ok = { version: "1.0.0" };
  expect(await client({ [`${NPM}/x/latest`]: [down, ok], [`${NPM}/x`]: {} }).http.lookup("npm", "x")).toMatchObject({ exists: true });
  await expect(client({ [`${NPM}/x/latest`]: [down, down] }).http.lookup("npm", "x")).rejects.toThrow("answered 503");
  await expect(client({ [`${NPM}/x/latest`]: [new Error("dns"), new Error("dns")] }).http.lookup("npm", "x")).rejects.toThrow("could not be reached");
  await expect(client({ [`${NPM}/x/latest`]: { hello: 1 } }).http.lookup("npm", "x")).rejects.toThrow("unexpected response");
});

test("cache: hits last a day, misses ten minutes, errors are not kept", async () => {
  const dir = tempDir();
  const inner = new FakeRegistry({ good: HEALTHY, down: "down" });
  let now = 1e12;
  const cache = new CachedRegistry(inner, dir, () => now);
  const lookup = async (name: string) => {
    const before = inner.calls.length;
    await cache.lookup("npm", name).catch(() => {});
    return inner.calls.length > before ? "fetched" : "cached";
  };
  expect([await lookup("good"), await lookup("good"), await lookup("bad"), await lookup("bad"), await lookup("down"), await lookup("down")]).toEqual(["fetched", "cached", "fetched", "cached", "fetched", "fetched"]);
  now += 11 * 60_000;
  expect([await lookup("good"), await lookup("bad")]).toEqual(["cached", "fetched"]);
  now += 24 * 3_600_000;
  expect(await lookup("good")).toBe("fetched");
  for (const file of fs.readdirSync(path.join(dir, "v1/npm"))) fs.writeFileSync(path.join(dir, "v1/npm", file), "{broken");
  expect(await lookup("good")).toBe("fetched");
});

import http from "node:http";
import https from "node:https";

export interface HttpReply {
  status: number;
  body: unknown;
}

const MAX_REPLY = 20_000_000;

/**
 * POSTs JSON. Uses node:http because fetch gives up when headers take over five minutes, which a
 * local model can. Redirects are not followed, so an API key only ever goes to the given address.
 */
export function postJson(url: string, headers: Record<string, string>, body: unknown, timeoutMs = 900_000): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    let target: URL;
    try {
      target = new URL(url);
      if (!/^https?:$/.test(target.protocol)) throw new Error("not http");
    } catch {
      return reject(new Error(`"${url}" is not a valid address`));
    }
    const payload = Buffer.from(JSON.stringify(body));
    const request = (target.protocol === "https:" ? https : http).request(
      target,
      { method: "POST", headers: { "content-type": "application/json", "content-length": payload.length, ...headers }, signal: AbortSignal.timeout(timeoutMs) },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_REPLY) request.destroy(new Error(`${target.host} sent too much data`));
          else chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () => {
          let parsed: unknown = null;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            // Callers treat null as "not JSON".
          }
          resolve({ status: response.statusCode ?? 0, body: parsed });
        });
      },
    );
    request.on("error", (error: NodeJS.ErrnoException) => {
      if (error.name === "AbortError" || error.name === "TimeoutError") reject(new Error(`${target.host} did not answer in time`));
      else reject(new Error(error.code ? `could not reach ${target.host} (${error.code})` : error.message));
    });
    request.end(payload);
  });
}

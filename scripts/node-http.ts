/**
 * HttpFn for the Node scripts built on node:http / node:https.
 *
 * Why not global fetch: Node's fetch (undici) aborts a request when no response headers arrive
 * within 5 minutes (UND_ERR_HEADERS_TIMEOUT, surfaced as "fetch failed"). Ollama with
 * `stream: false` sends nothing until the whole report is generated, which on a 14B local model
 * takes longer than that. node:http has no such default; we set a generous socket timeout instead.
 */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { HttpFn, HttpResponse } from "../src/provider";

export const NODE_HTTP_TIMEOUT_MS = 60 * 60 * 1000;

export const nodeHttp: HttpFn = (req) =>
  new Promise<HttpResponse>((resolve, reject) => {
    const url = new URL(req.url);
    const fn = url.protocol === "https:" ? httpsRequest : httpRequest;
    const body = Buffer.from(req.body, "utf8");
    const r = fn(
      url,
      {
        method: req.method,
        headers: { ...req.headers, "content-length": String(body.byteLength) },
        timeout: NODE_HTTP_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    r.on("timeout", () => r.destroy(new Error(`沒有在 ${NODE_HTTP_TIMEOUT_MS / 60000} 分鐘內收到回應`)));
    r.on("error", reject);
    r.end(body);
  });

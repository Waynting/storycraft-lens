import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { nodeHttp } from "../scripts/node-http";

test("nodeHttp: posts the body, returns status and text, waits for a slow response", async () => {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString("utf8")));
    req.on("end", () => {
      // respond only after a delay, with no headers sent before: exactly the Ollama stream:false shape
      setTimeout(() => {
        res.statusCode = req.url === "/err" ? 404 : 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ echoed: JSON.parse(body), ct: req.headers["content-type"] }));
      }, 300);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    const ok = await nodeHttp({ url: `http://127.0.0.1:${port}/api/chat`, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hi: "你好" }) });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.text), { echoed: { hi: "你好" }, ct: "application/json" });
    const err = await nodeHttp({ url: `http://127.0.0.1:${port}/err`, method: "POST", headers: {}, body: "{}" });
    assert.equal(err.status, 404);
  } finally {
    server.close();
  }
});

test("nodeHttp: connection refused rejects", async () => {
  await assert.rejects(nodeHttp({ url: "http://127.0.0.1:1/x", method: "POST", headers: {}, body: "{}" }));
});

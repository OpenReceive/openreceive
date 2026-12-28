import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { fetchFixedFloatRatesIndex } from "../packages/js/node/src/swap/fixedfloat-rates.ts";
import { FixedFloatTransport } from "../packages/js/node/src/swap/fixedfloat-transport.ts";

// A swap provider that answers every call with a redirect to another path. A
// followed 307 repeats the POST with its body, its key and its signature, to
// whatever address the answer names. Node's own fetch follows by default, so
// this runs against a real server and that fetch.
async function redirectingServer(status) {
  const asked = [];
  const server = createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`);
    request.resume();
    if (request.url.startsWith("/elsewhere")) {
      response.writeHead(403, { "content-type": "application/json" });
      response.end('{"code":403,"msg":"a note from another service"}');
      return;
    }
    response.writeHead(status, { location: "/elsewhere" });
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    asked,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

for (const status of [301, 302, 303, 307, 308]) {
  test(`a signed swap provider call does not follow a ${status}`, async () => {
    const server = await redirectingServer(status);
    try {
      const transport = new FixedFloatTransport({
        provider: "fixedfloat",
        key: "test-key",
        secret: "test-secret",
        baseUrl: server.url,
        fetch: globalThis.fetch,
        requestTimeoutMs: 5_000,
      });
      await assert.rejects(transport.post("ccies", {}), (error) => {
        assert.equal(error.kind, "http");
        assert.equal(error.status, status);
        assert.equal(error.message, `FixedFloat ccies failed with HTTP ${status}.`);
        return true;
      });
      assert.deepEqual(server.asked, ["POST /api/v2/ccies"]);
    } finally {
      await server.close();
    }
  });
}

test("the swap provider's public rates are not read from a redirect's target", async () => {
  const server = await redirectingServer(302);
  try {
    await assert.rejects(
      fetchFixedFloatRatesIndex({
        baseUrl: server.url,
        fetch: globalThis.fetch,
        now: () => 1_700_000_000,
        requestTimeoutMs: 5_000,
      }),
      /fixed\.xml failed with HTTP 302/,
    );
    assert.deepEqual(server.asked, ["GET /rates/fixed.xml"]);
  } finally {
    await server.close();
  }
});

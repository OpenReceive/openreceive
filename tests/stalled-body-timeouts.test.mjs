import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { HttpSimplePriceProvider } from "../packages/js/core/src/rates/http.ts";
import { fetchFixedFloatRatesIndex } from "../packages/js/node/src/swap/fixedfloat-rates.ts";
import { FixedFloatTransport } from "../packages/js/node/src/swap/fixedfloat-transport.ts";

// A server that answers with headers and then never sends the body. Every
// outbound request with a timeout must still fail within that timeout: the
// abort timer has to stay armed until the body is read, not only until the
// headers arrive.
async function stallingServer() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.flushHeaders();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

async function settlesWithin(promise, ms) {
  let timer;
  const hung = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`still pending after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        (value) => ({ value }),
        (error) => ({ error }),
      ),
      hung,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("a price feed that stalls after its headers times out", async () => {
  const server = await stallingServer();
  try {
    const provider = new HttpSimplePriceProvider({
      url: `${server.url}/simple-price`,
      source: "primary",
      timeoutMs: 100,
    });
    const { error } = await settlesWithin(provider.getAllBtcFiatRates(), 3_000);
    assert.ok(error, "the read must fail");
    assert.equal(error.name, "PriceFeedError");
    assert.match(error.message, /did not respond within 100ms/);
  } finally {
    await server.close();
  }
});

test("a FixedFloat API call that stalls after its headers times out", async () => {
  const server = await stallingServer();
  try {
    const transport = new FixedFloatTransport({
      provider: "fixedfloat",
      key: "test-key",
      secret: "test-secret",
      baseUrl: server.url,
      fetch: globalThis.fetch,
      requestTimeoutMs: 100,
    });
    const { error } = await settlesWithin(transport.post("order", { id: "x" }), 3_000);
    assert.ok(error, "the call must fail");
    assert.equal(error.name, "FixedFloatApiError");
    assert.equal(error.kind, "timeout");
  } finally {
    await server.close();
  }
});

test("a FixedFloat rates XML read that stalls after its headers times out", async () => {
  const server = await stallingServer();
  try {
    const { error } = await settlesWithin(
      fetchFixedFloatRatesIndex({
        baseUrl: server.url,
        fetch: globalThis.fetch,
        now: () => 1_000,
        requestTimeoutMs: 100,
      }),
      3_000,
    );
    assert.ok(error, "the read must fail");
    assert.match(error.message, /FixedFloat rates fixed\.xml request timed out/);
  } finally {
    await server.close();
  }
});

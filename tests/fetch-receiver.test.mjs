import assert from "node:assert/strict";
import test from "node:test";
import { HttpSimplePriceProvider } from "../packages/js/core/src/rates/http.ts";
import { fixedFloatProvider } from "../packages/js/node/src/swap/fixedfloat.ts";

// Cloudflare Workers and browsers refuse a fetch that is called as a method of
// another object: "Illegal invocation: function called with incorrect `this`
// reference". Node's fetch does not mind, so a call such as
// `this.fetcher(...)` or `options.fetch(...)` passes every Node test and then
// fails on Workers, where a shop lost its swap coins with no error shown.
// The fetch here refuses the way those runtimes do. tests/workers/swap.test.mjs
// is the same check inside workerd.
const ILLEGAL = "Illegal invocation: function called with incorrect `this` reference";

function strictFetch(respond) {
  const asked = [];
  function fetch(url, init = {}) {
    if (this !== undefined && this !== globalThis) throw new TypeError(ILLEGAL);
    asked.push(`${init.method ?? "GET"} ${new URL(String(url)).pathname}`);
    return Promise.resolve(respond(new URL(String(url))));
  }
  return { fetch, asked };
}

const CCIES = [
  { code: "USDTSOL", coin: "USDT", network: "SOL", recv: true, send: true },
  { code: "BTCLN", coin: "BTC", network: "LIGHTNING", recv: false, send: true },
];
const RATES_XML = `<?xml version="1.0"?>
<rates>
  <item>
    <from>USDTSOL</from>
    <to>BTCLN</to>
    <in>101</in>
    <out>0.001</out>
    <amount>1000</amount>
    <minamount>10</minamount>
    <maxamount>10000</maxamount>
  </item>
</rates>`;

function swapProviderAnswer(url) {
  if (url.pathname === "/api/v2/ccies") return Response.json({ code: 0, msg: "OK", data: CCIES });
  if (url.pathname === "/rates/fixed.xml") return new Response(RATES_XML);
  return new Response("not found", { status: 404 });
}

async function quoteUsdtOnSolana(options = {}) {
  const provider = fixedFloatProvider({
    key: "test-key",
    secret: "test-secret",
    baseUrl: "https://swap.example",
    ...options,
  });
  // The coin list is a signed POST, the price a public GET: both calls.
  return await provider.quote({ payInAsset: "USDT_SOL", invoiceAmountMsats: 21_000_000 });
}

test("the swap provider calls a host's own fetch with no receiver", async () => {
  const { fetch, asked } = strictFetch(swapProviderAnswer);
  const quote = await quoteUsdtOnSolana({ fetch });
  assert.equal(quote.available, true, JSON.stringify(quote));
  assert.equal(quote.pay_amount, "21.21");
  assert.deepEqual(asked, ["POST /api/v2/ccies", "GET /rates/fixed.xml"]);
});

test("the swap provider's default fetch works where fetch refuses another receiver", async () => {
  const { fetch, asked } = strictFetch(swapProviderAnswer);
  const original = globalThis.fetch;
  globalThis.fetch = fetch;
  try {
    const quote = await quoteUsdtOnSolana();
    assert.equal(quote.available, true, JSON.stringify(quote));
    assert.equal(quote.pay_amount, "21.21");
    assert.deepEqual(asked, ["POST /api/v2/ccies", "GET /rates/fixed.xml"]);
  } finally {
    globalThis.fetch = original;
  }
});

for (const timeoutMs of [undefined, 5_000]) {
  const timed = timeoutMs === undefined ? "without a timeout" : "with a timeout";
  test(`the price feed calls a host's own fetch with no receiver, ${timed}`, async () => {
    const { fetch, asked } = strictFetch(() => Response.json({ bitcoin: { usd: "68000.00" } }));
    const feed = new HttpSimplePriceProvider({
      url: "https://feed.example/simple-price",
      source: "primary",
      fetch,
      timeoutMs,
    });
    const rates = await feed.getBtcFiatRates(["USD"]);
    assert.equal(rates.bitcoin.usd, "68000.00");
    assert.deepEqual(asked, ["GET /simple-price"]);
  });
}

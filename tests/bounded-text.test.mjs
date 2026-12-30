import assert from "node:assert/strict";
import test from "node:test";
import { AnswerTooLongError, readTextUpTo } from "../packages/js/core/src/bounded-text.ts";
import { HttpSimplePriceProvider } from "../packages/js/core/src/rates/http.ts";
import { fetchFixedFloatRatesIndex } from "../packages/js/node/src/swap/fixedfloat-rates.ts";
import { FixedFloatTransport } from "../packages/js/node/src/swap/fixedfloat-transport.ts";

// A swap provider and a price feed are other parties' servers. Their answers
// are read up to a bound, as the Go and .NET engines read them: one endless or
// oversized answer must not fill the process's memory.

// An answer that never ends and declares no length. `pulled` counts the chunks
// the reader asked for: a bounded read stops asking soon after the bound.
function endlessAnswer(chunkBytes = 64 * 1024) {
  const state = { pulled: 0, cancelled: false };
  const chunk = new Uint8Array(chunkBytes).fill(0x20);
  const body = new ReadableStream({
    pull(controller) {
      state.pulled += 1;
      controller.enqueue(chunk);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { response: new Response(body, { status: 200 }), state };
}

test("an answer within the bound is read whole, across chunks and multi-byte characters", async () => {
  const text = `{"note":"${"é€😀".repeat(5000)}"}`;
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream({
    start(controller) {
      // Odd-sized chunks split characters across reads.
      for (let at = 0; at < bytes.length; at += 7) controller.enqueue(bytes.slice(at, at + 7));
      controller.close();
    },
  });
  assert.equal(await readTextUpTo(new Response(body), bytes.length), text);
  assert.equal(await readTextUpTo(new Response(""), 10), "");
});

test("an answer that passes the bound stops the read", async () => {
  const { response, state } = endlessAnswer();
  await assert.rejects(readTextUpTo(response, 1024 * 1024), AnswerTooLongError);
  assert.ok(state.cancelled, "the rest of the answer is not read");
  assert.ok(state.pulled < 40, `asked for ${state.pulled} chunks of 64 KiB for a 1 MiB bound`);
});

test("an answer that declares a length past the bound is refused before it is read", async () => {
  let read = false;
  const response = {
    headers: new Headers({ "content-length": "5000" }),
    body: {
      getReader() {
        read = true;
        throw new Error("the body must not be read");
      },
      async cancel() {},
    },
    async text() {
      read = true;
      return "";
    },
  };
  await assert.rejects(readTextUpTo(response, 4999), AnswerTooLongError);
  assert.equal(read, false);
});

test("a host's own fetch with no stream is still held to the bound", async () => {
  const answer = (text) => ({ ok: true, status: 200, text: async () => text });
  assert.equal(await readTextUpTo(answer("12345"), 5), "12345");
  await assert.rejects(readTextUpTo(answer("123456"), 5), AnswerTooLongError);
});

test("a swap provider's endless answer is a provider failure", async () => {
  const { response, state } = endlessAnswer(1024 * 1024);
  const transport = new FixedFloatTransport({
    provider: "fixedfloat",
    baseUrl: "https://ff.example",
    key: "key",
    secret: "secret",
    fetch: async () => response,
    requestTimeoutMs: 10_000,
  });
  await assert.rejects(transport.post("ccies", {}), (error) => {
    assert.equal(error.name, "FixedFloatApiError");
    assert.equal(error.kind, "network");
    return true;
  });
  assert.ok(state.cancelled);
  assert.ok(state.pulled < 12, `asked for ${state.pulled} MiB of a 4 MiB bound`);
});

test("an endless rates list is a provider failure", async () => {
  const { response, state } = endlessAnswer(8 * 1024 * 1024);
  await assert.rejects(
    fetchFixedFloatRatesIndex({ baseUrl: "https://ff.example", fetch: async () => response }),
    (error) => {
      assert.equal(error.name, "FixedFloatApiError");
      assert.equal(error.kind, "network");
      return true;
    },
  );
  assert.ok(state.cancelled);
  assert.ok(state.pulled < 16, `asked for ${state.pulled * 8} MiB of a 64 MiB bound`);
});

test("a price feed's endless answer is a price feed failure", async () => {
  const { response, state } = endlessAnswer();
  const provider = new HttpSimplePriceProvider({
    url: "https://prices.example/simple/price",
    source: "primary",
    fetch: async () => response,
  });
  await assert.rejects(provider.getBtcFiatRates(["USD"]), (error) => {
    assert.equal(error.name, "PriceFeedError");
    assert.match(error.message, /too long/);
    return true;
  });
  assert.ok(state.cancelled);
});

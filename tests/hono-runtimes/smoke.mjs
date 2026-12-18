// @openreceive/hono on Bun or Deno (tools/ci/hono-runtimes.sh): a real socket, one checkout, one refusal.
import { Hono } from "/repo/node_modules/hono/dist/index.js";
import { openReceiveHono } from "/repo/packages/js/hono/dist/index.js";
import { createOpenReceive } from "/repo/packages/js/node/dist/index.js";
import { createTestkitReceiveClient } from "/repo/packages/js/testkit/dist/index.js";

const runtime = typeof Bun !== "undefined" ? `bun ${Bun.version}` : `deno ${Deno.version.deno}`;
const service = await createOpenReceive({
  client: createTestkitReceiveClient({ now: () => 1000 }),
  clock: () => 1000,
});
const host = {
  resolveCheckout: () => ({ amount: { sats: 1 } }),
  onCheckoutCreated: () => undefined,
  onPaid: async () => undefined,
  payments: {
    listForReference: async () => [],
    commitAttempt: () => undefined,
    listReconcilableAttempts: async () => [],
    recordReconciliation: async () => undefined,
    claimReconcileGate: async () => ({ token: "t", scheduler: { cursor: null, windows: [] } }),
    checkpointReconcileGate: async () => true,
  },
};
const app = new Hono();
app.use(
  "/openreceive/*",
  openReceiveHono({
    service,
    host,
    authorize: ({ native }) => native.req.header("x-buyer") === "yes",
  }),
);
app.get("/", (c) => c.text("shop"));

let server, port;
if (typeof Bun !== "undefined") {
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
  port = server.port;
} else {
  server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, app.fetch);
  port = server.addr.port;
}
const base = `http://127.0.0.1:${port}`;
const post = (headers) =>
  fetch(`${base}/openreceive/checkouts`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ reference: "order-rt" }),
  });
const results = {
  page: await (await fetch(base)).text(),
  buyer: (await post({ "x-buyer": "yes" })).status,
  stranger: (await post({})).status,
};
console.log(runtime, JSON.stringify(results));
await (typeof Bun !== "undefined" ? server.stop() : server.shutdown());
await service.close?.();
const ok = results.page === "shop" && results.buyer === 201 && results.stranger === 403;
if (typeof Bun !== "undefined") process.exit(ok ? 0 : 1);
else Deno.exit(ok ? 0 : 1);

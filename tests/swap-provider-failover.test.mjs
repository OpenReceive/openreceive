import assert from "node:assert/strict";
import test from "node:test";
import { createOpenReceive, formatLscUri } from "../packages/js/node/src/index.ts";
import { createLscSwapProvidersFromEnvironment } from "../packages/js/node/src/lsc-uri.ts";
import { createTestkitReceiveClient } from "../packages/js/testkit/src/index.ts";

const PRIMARY_URI = formatLscUri({
  baseUrl: "https://primary.example",
  key: "primary-key",
  secret: "primary-secret",
});
const BACKUP_URI = formatLscUri({
  baseUrl: "https://backup.example",
  key: "backup-key",
  secret: "backup-secret",
});

const SAMPLE_CCIES = [
  { code: "USDTTRC", coin: "USDT", network: "TRC20", recv: true, send: true },
  { code: "SOL", coin: "SOL", network: "SOL", recv: true, send: true },
  { code: "BTCLN", coin: "BTC", network: "LIGHTNING", recv: false, send: true },
];

const SAMPLE_RATES_XML = `<?xml version="1.0"?>
<rates>
  <item>
    <from>USDTTRC</from>
    <to>BTCLN</to>
    <in>315</in>
    <out>0.005</out>
    <amount>1000</amount>
    <minamount>10</minamount>
    <maxamount>11340</maxamount>
  </item>
  <item>
    <from>SOL</from>
    <to>BTCLN</to>
    <in>1</in>
    <out>0.001</out>
    <amount>100</amount>
    <minamount>0.01</minamount>
    <maxamount>50</maxamount>
  </item>
  <item>
    <from>DOGE</from>
    <to>BTC</to>
    <in>1</in>
    <out>0.000001</out>
    <amount>100000</amount>
    <minamount>10</minamount>
    <maxamount>500000</maxamount>
  </item>
  <item>
    <from>ETH</from>
    <to>USDT</to>
    <in>1</in>
    <out>3000</out>
    <amount>10</amount>
    <minamount>0.01</minamount>
    <maxamount>5</maxamount>
  </item>
</rates>`;

function mockProviderFetch(input = {}) {
  const { hostBehavior = {}, fetchCalls = [] } = input;
  return async (url, init = {}) => {
    const href = String(url);
    fetchCalls.push({ url: href, method: init.method ?? "GET" });
    const host = new URL(href).host;
    const behavior = hostBehavior[host] ?? { mode: "ok" };
    if (behavior.mode === "down") {
      throw new TypeError(`connect ECONNREFUSED ${host}`);
    }
    if (href.endsWith("/rates/fixed.xml")) {
      return new Response(behavior.ratesXml ?? SAMPLE_RATES_XML, {
        status: 200,
        headers: { "content-type": "application/xml" },
      });
    }
    if (href.includes("/api/v2/ccies")) {
      return Response.json({ code: 0, msg: "OK", data: behavior.ccies ?? SAMPLE_CCIES });
    }
    return Response.json({ code: 1, msg: `unexpected ${href}` }, { status: 500 });
  };
}

async function createService(input) {
  const fetchCalls = [];
  const events = [];
  const [provider, ...failoverProviders] = createLscSwapProvidersFromEnvironment(
    {
      LSC_URI_PRIMARY: PRIMARY_URI,
      LSC_URI_BACKUP: BACKUP_URI,
    },
    {
      fetch: mockProviderFetch({ hostBehavior: input.hostBehavior, fetchCalls }),
      now: () => 1_700_000_000,
    },
  );
  const service = await createOpenReceive({
    client: createTestkitReceiveClient({ now: () => 1_700_000_000 }),
    clock: () => 1_700_000_000,
    env: {},
    logger: (entry) => events.push(entry),
    swap: { provider, failoverProviders },
  });
  return { service, fetchCalls, events };
}

test("listSwapOptions uses only primary while primary is healthy", async () => {
  const { service, fetchCalls, events } = await createService({
    hostBehavior: {
      "primary.example": { mode: "ok" },
      "backup.example": { mode: "ok" },
    },
  });
  try {
    const options = await service.listSwapOptions({ amountMsats: 20_000_000 });
    assert.equal(options.enabled, true);
    const usdt = options.options.find((option) => option.payInAsset === "USDT_TRON");
    assert.equal(usdt?.provider, "primary-example");
    assert.equal(
      fetchCalls.some((call) => call.url.includes("backup.example")),
      false,
      "backup must not be contacted while primary is healthy",
    );
    assert.equal(
      events.some((entry) => entry.event === "swap.provider.failover"),
      false,
    );
    const ratesResponse = events.find(
      (entry) =>
        entry.event === "swap.provider.response" &&
        entry.path === "rates/fixed.xml" &&
        entry.ok === true,
    );
    // DOGE→BTC and ETH→USDT are ignored; only OpenReceive LN pairs remain.
    assert.equal(ratesResponse?.pair_count, 2);
  } finally {
    await service.close();
  }
});

test("listSwapOptions fails over to backup only when primary is down", async () => {
  const { service, fetchCalls, events } = await createService({
    hostBehavior: {
      "primary.example": { mode: "down" },
      "backup.example": { mode: "ok" },
    },
  });
  try {
    const options = await service.listSwapOptions({ amountMsats: 20_000_000 });
    const usdt = options.options.find((option) => option.payInAsset === "USDT_TRON");
    assert.equal(usdt?.provider, "backup-example");
    assert.ok(fetchCalls.some((call) => call.url.includes("primary.example")));
    assert.ok(fetchCalls.some((call) => call.url.includes("backup.example")));
    assert.ok(events.some((entry) => entry.event === "swap.provider.failover"));
  } finally {
    await service.close();
  }
});

// A provider behind a challenge page answers its rates export with 200 and a
// page. That is a provider that did not answer, so the backup is asked.
for (const [name, ratesXml] of Object.entries({
  "a page": "<!DOCTYPE html><html><body>Checking your browser</body></html>",
  nothing: "",
  "an empty list": '<?xml version="1.0"?><rates></rates>',
})) {
  test(`a primary whose rates answer is ${name} hands over to the backup`, async () => {
    const { service, events } = await createService({
      hostBehavior: {
        "primary.example": { mode: "ok", ratesXml },
        "backup.example": { mode: "ok" },
      },
    });
    try {
      const options = await service.listSwapOptions({ amountMsats: 20_000_000 });
      const usdt = options.options.find((option) => option.payInAsset === "USDT_TRON");
      assert.equal(usdt?.available, true);
      assert.equal(usdt?.provider, "backup-example");
      assert.ok(events.some((entry) => entry.event === "swap.provider.failover"));
    } finally {
      await service.close();
    }
  });
}

test("a rates answer with no rate in it and no backup reads as unreachable", async () => {
  const { service } = await createService({
    hostBehavior: {
      "primary.example": { mode: "ok", ratesXml: "<html>maintenance</html>" },
      "backup.example": { mode: "down" },
    },
  });
  try {
    const options = await service.listSwapOptions({ amountMsats: 20_000_000 });
    assert.ok(options.options.length > 0);
    for (const option of options.options) {
      assert.equal(option.available, false);
      assert.equal(option.unavailableReason, "provider_unreachable");
    }
  } finally {
    await service.close();
  }
});

test("healthy primary that omits an asset does not fall through to backup", async () => {
  const { service, fetchCalls } = await createService({
    hostBehavior: {
      "primary.example": {
        mode: "ok",
        // Primary is up but only lists SOL — no USDT_TRON mapping.
        ccies: [
          { code: "SOL", coin: "SOL", network: "SOL", recv: true, send: true },
          { code: "BTCLN", coin: "BTC", network: "LIGHTNING", recv: false, send: true },
        ],
      },
      "backup.example": { mode: "ok" },
    },
  });
  try {
    const options = await service.listSwapOptions({ amountMsats: 20_000_000 });
    const usdt = options.options.find((option) => option.payInAsset === "USDT_TRON");
    assert.equal(usdt?.available, false);
    assert.equal(usdt?.provider, "");
    assert.equal(
      fetchCalls.some((call) => call.url.includes("backup.example")),
      false,
      "backup must stay idle when primary answered",
    );
  } finally {
    await service.close();
  }
});

// Two different unavailable answers, and the difference is not cosmetic: the
// label is cached per amount for up to 60s, so "not configured" during a
// provider blip outlasts the blip and reads as a permanent capability gap.
test("all providers down reads as unreachable, not unconfigured", async () => {
  const { service } = await createService({
    hostBehavior: {
      "primary.example": { mode: "down" },
      "backup.example": { mode: "down" },
    },
  });
  try {
    const options = await service.listSwapOptions({ amountMsats: 20_000_000 });
    assert.ok(options.options.length > 0);
    for (const option of options.options) {
      assert.equal(option.available, false);
      assert.equal(option.provider, "");
      assert.equal(option.unavailableReason, "provider_unreachable");
      assert.equal(option.unavailableMessage, "The swap provider is temporarily unreachable.");
    }
  } finally {
    await service.close();
  }
});

// A healthy provider that simply does not list an asset IS a configuration
// gap, and keeps saying so.
test("an asset absent from a healthy provider's catalog reads as unconfigured", async () => {
  const { service } = await createService({
    hostBehavior: {
      "primary.example": {
        mode: "ok",
        ccies: [
          { code: "SOL", coin: "SOL", network: "SOL", recv: true, send: true },
          { code: "BTCLN", coin: "BTC", network: "LIGHTNING", recv: false, send: true },
        ],
      },
      "backup.example": { mode: "ok" },
    },
  });
  try {
    const options = await service.listSwapOptions({ amountMsats: 20_000_000 });
    const usdt = options.options.find((option) => option.payInAsset === "USDT_TRON");
    assert.equal(usdt?.unavailableReason, "provider_unconfigured");
    const sol = options.options.find((option) => option.payInAsset === "SOL_SOL");
    assert.equal(sol?.available, true);
  } finally {
    await service.close();
  }
});

// ---------------------------------------------------------------------------
// The quote and the order follow the provider the payer was shown.
//
// A provider's currency list is cached for a day and served for two after a
// failed refresh, so "the list answered" says nothing about the provider now.
// The payment-method list already judged a provider by its whole catalog
// (currencies and rates); the quote and the order did not, so with the
// primary gone and a healthy backup the payer saw the backup's options and
// then got "Internal server error." for each of them.

const TRX_ADDRESS = "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf";

/** Hosts whose behaviour and clock a test changes while the service runs. */
async function createChangingService() {
  const state = {
    now: 1_700_000_000,
    hosts: { "primary.example": "ok", "backup.example": "ok" },
    calls: [],
    events: [],
  };
  const fetch = async (url, init = {}) => {
    const href = String(url);
    const host = new URL(href).host;
    const mode = state.hosts[host];
    state.calls.push({ host, path: new URL(href).pathname, mode });
    if (mode === "down") throw new TypeError(`connect ECONNREFUSED ${host}`);
    if (href.endsWith("/rates/fixed.xml")) {
      if (mode === "rates-down") return new Response("upstream error", { status: 503 });
      return new Response(SAMPLE_RATES_XML, { status: 200 });
    }
    if (href.includes("/api/v2/ccies")) {
      return Response.json({ code: 0, msg: "OK", data: SAMPLE_CCIES });
    }
    if (href.includes("/api/v2/create")) {
      const body = JSON.parse(init.body);
      return Response.json({
        code: 0,
        msg: "OK",
        data: {
          id: `ORDER-${host}`,
          token: "TOKEN1",
          status: "NEW",
          from: { code: body.fromCcy, amount: "12.5", address: TRX_ADDRESS, usd: "12.60" },
          to: { code: "BTCLN", amount: body.amount, usd: "12.40" },
          time: { expiration: state.now + 550 },
        },
      });
    }
    return Response.json({ code: 1, msg: `unexpected ${href}` }, { status: 500 });
  };
  const [provider, ...failoverProviders] = createLscSwapProvidersFromEnvironment(
    { LSC_URI_PRIMARY: PRIMARY_URI, LSC_URI_BACKUP: BACKUP_URI },
    { fetch, now: () => state.now },
  );
  const service = await createOpenReceive({
    client: createTestkitReceiveClient({ now: () => state.now }),
    clock: () => state.now,
    env: {},
    logger: (entry) => state.events.push(entry),
    swap: { provider, failoverProviders },
  });
  const quote = () =>
    service.quoteSwap({ amount: { currency: "SATS", value: "20000" }, payInAsset: "USDT_TRON" });
  return { service, state, quote };
}

for (const outage of ["rates-down", "down"]) {
  test(`a primary that is ${outage} after its currency list was cached hands the quote and the order to the backup`, async () => {
    const { service, state, quote } = await createChangingService();
    try {
      assert.equal((await quote()).provider, "primary-example");
      assert.equal(
        state.calls.some((call) => call.host === "backup.example"),
        false,
      );

      state.hosts["primary.example"] = outage;
      state.now += 3600; // the rates are due again; the currency list is not

      const options = await service.listSwapOptions({ amountMsats: 20_000_000 });
      const shown = options.options.find((option) => option.payInAsset === "USDT_TRON");
      assert.equal(shown?.provider, "backup-example");

      const quoted = await quote();
      assert.equal(quoted.provider, "backup-example");
      assert.equal(quoted.available, true);

      const swap = await service.createSwap({
        reference: `order-${outage}`,
        amount: { sats: 20_000 },
        payInAsset: "USDT_TRON",
      });
      assert.equal(swap.provider, "backup-example");
      assert.equal(
        state.calls.some(
          (call) => call.host === "primary.example" && call.path.endsWith("/create"),
        ),
        false,
        "no order is asked of the provider that is away",
      );
      assert.ok(state.events.some((entry) => entry.event === "swap.provider.failover"));

      // Back again: the primary takes the next quote once its rates are due.
      state.hosts["primary.example"] = "ok";
      state.now += 3600;
      assert.equal((await quote()).provider, "primary-example");
    } finally {
      await service.close();
    }
  });
}

test("a rates outage with no backup to turn to is a 503 the payer can retry, on every call", async () => {
  const { service, state, quote } = await createChangingService();
  try {
    await quote();
    state.hosts["primary.example"] = "rates-down";
    state.hosts["backup.example"] = "down";
    state.now += 3600;
    // The second call is answered from the remembered failure, not a new fetch:
    // it must be the same answer, not "Internal server error.".
    for (const later of [0, 5]) {
      state.now += later;
      await assert.rejects(quote(), (error) => {
        assert.equal(error.name, "ServiceError", error.message);
        assert.equal(error.status, 503);
        assert.equal(error.body.retryable, true);
        assert.match(error.message, /temporarily unreachable/);
        return true;
      });
    }
    // The currency list still answers from its cache, so an order is still
    // asked of the primary, as before: its rates feed is not needed for one.
    const swap = await service.createSwap({
      reference: "order-rates-only",
      amount: { sats: 20_000 },
      payInAsset: "USDT_TRON",
    });
    assert.equal(swap.provider, "primary-example");
  } finally {
    await service.close();
  }
});

test("a healthy backup that does not list the asset does not take it from the primary", async () => {
  const { service, state, quote } = await createChangingService();
  try {
    await quote();
    state.hosts["primary.example"] = "rates-down";
    state.now += 3600;
    const original = SAMPLE_CCIES.splice(0, 1); // the backup learns its list now, without USDT
    try {
      await assert.rejects(quote(), { status: 503 });
      const swap = await service.createSwap({
        reference: "order-backup-lacks",
        amount: { sats: 20_000 },
        payInAsset: "USDT_TRON",
      });
      assert.equal(swap.provider, "primary-example");
    } finally {
      SAMPLE_CCIES.unshift(...original);
    }
  } finally {
    await service.close();
  }
});

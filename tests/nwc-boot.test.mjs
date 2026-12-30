import assert from "node:assert/strict";
import test from "node:test";
import { VALID_NWC } from "./helpers/factories.mjs";
import {
  OPENRECEIVE_NWC_CODE_HELP_URL,
  formatSpendCapabilityWarningMessage,
} from "../packages/js/core/src/index.ts";
import {
  ConfigError,
  createNwcReceiveClient,
  createOpenReceive,
  readNwcFromEnvironment,
} from "../packages/js/node/src/index.ts";
import { readRequiredShopNwcConnectionString } from "../examples/buttons/shared/server-node/nwc.ts";

async function withEnv(overrides, run) {
  const previous = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("createOpenReceive refuses a missing NWC_URI with the help URL", async () => {
  await withEnv({ NWC_URI: undefined }, async () => {
    await assert.rejects(
      () => createOpenReceive({}),
      (error) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(error.code, "MISSING_NWC");
        assert.match(error.message, /needs a receive-only NWC code/);
        assert.match(
          error.message,
          new RegExp(OPENRECEIVE_NWC_CODE_HELP_URL.replace(/\./g, "\\.")),
        );
        return true;
      },
    );
  });
});

test("createOpenReceive refuses an invalid NWC URI with the help URL", async () => {
  await withEnv({ NWC_URI: "https://example.com" }, async () => {
    await assert.rejects(
      () => createOpenReceive({}),
      (error) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(error.code, "INVALID_NWC");
        assert.match(error.message, /not a valid NWC code/);
        assert.match(error.message, /nostr\+walletconnect/);
        assert.match(
          error.message,
          new RegExp(OPENRECEIVE_NWC_CODE_HELP_URL.replace(/\./g, "\\.")),
        );
        return true;
      },
    );
  });
});

test("the demo NWC gate uses the demo subject and help URL", async () => {
  await withEnv({ NWC_URI: undefined }, () => {
    assert.throws(
      () => readRequiredShopNwcConnectionString(),
      /The Buy a Button demo needs a receive-only NWC code[\s\S]*https:\/\/openreceive\.org\/get_a_nwc_code_to_receive_payments/,
    );
  });
  await withEnv({ NWC_URI: "not-a-uri" }, () => {
    assert.throws(
      () => readNwcFromEnvironment({ subject: "The Buy a Button demo" }),
      /not a valid NWC code[\s\S]*https:\/\/openreceive\.org\/get_a_nwc_code_to_receive_payments/,
    );
  });
});

// The nwc-info vector walk lives in tests/crosslang.test.mjs ("nwc-info vectors
// summarize through the production preflight summary"); this file keeps only the
// boot-time behavior around those summaries.

const SPEND_CAPABLE_WALLET_INFO = {
  getWalletServiceInfo: async () => ({
    capabilities: ["make_invoice", "list_transactions", "pay_invoice"],
    encryptions: ["nip44_v2"],
    notifications: [],
  }),
};

test("preflight fails closed when the info event advertises pay_invoice", async () => {
  const warnings = [];
  const client = createNwcReceiveClient({
    connectionString: VALID_NWC,
    client: SPEND_CAPABLE_WALLET_INFO,
    spendCapabilityWarningDelayMs: 0,
    spendCapabilityWarning: (message) => warnings.push(message),
  });

  await assert.rejects(
    () => client.preflight(),
    (error) => {
      assert.equal(error.name, "WalletPreflightError");
      assert.equal(error.code, "spend_capability_advertised");
      assert.match(error.message, /NOT receive-only/);
      assert.match(error.message, /pay_invoice/);
      assert.match(error.message, new RegExp(OPENRECEIVE_NWC_CODE_HELP_URL.replace(/\./g, "\\.")));
      assert.match(error.message, /allowSpendCapableWallet/);
      return true;
    },
  );
  assert.equal(warnings.length, 0);
});

test("preflight warns and continues only with the explicit spend-capable override", async () => {
  const warnings = [];
  const client = createNwcReceiveClient({
    connectionString: VALID_NWC,
    client: SPEND_CAPABLE_WALLET_INFO,
    allowSpendCapableWallet: true,
    spendCapabilityWarningDelayMs: 0,
    spendCapabilityWarning: (message) => warnings.push(message),
  });

  const summary = await client.preflight();
  assert.equal(summary.spendCapabilityAdvertised, true);
  assert.equal(summary.receiveCheckoutReady, true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /NOT receive-only/);
  assert.match(warnings[0], /pay_invoice/);
  assert.match(warnings[0], /override is explicitly set/);
  assert.match(warnings[0], new RegExp(OPENRECEIVE_NWC_CODE_HELP_URL.replace(/\./g, "\\.")));
  assert.equal(warnings[0], formatSpendCapabilityWarningMessage({ spendMethods: ["pay_invoice"] }));
});

// NIP-47 keeps the kind-13194 info event (what the wallet SERVICE offers) apart
// from get_info.methods (what THIS connection may call). A receive-only
// connection on a service that also serves spend-capable apps must boot.
test("preflight proves receive-only from get_info.methods, not the service-wide event", async () => {
  let infoEventCalls = 0;
  const client = createNwcReceiveClient({
    connectionString: VALID_NWC,
    client: {
      getWalletServiceInfo: async () => {
        infoEventCalls += 1;
        return {
          capabilities: ["make_invoice", "list_transactions", "pay_invoice"],
          encryptions: ["nip44_v2"],
          notifications: [],
        };
      },
      getInfo: async () => ({ methods: ["make_invoice", "list_transactions"] }),
    },
    spendCapabilityWarningDelayMs: 0,
  });

  const summary = await client.preflight();
  assert.equal(summary.spendCapabilityAdvertised, false);
  assert.deepEqual(summary.methods, ["make_invoice", "list_transactions"]);
  // Encryption is negotiated service-wide, so it still comes from the event.
  assert.equal(summary.encryption, "nip44_v2");
  assert.equal(infoEventCalls, 1);
});

test("preflight refuses a connection whose own get_info.methods carries pay_invoice", async () => {
  const client = createNwcReceiveClient({
    connectionString: VALID_NWC,
    client: {
      getWalletServiceInfo: async () => ({
        capabilities: ["make_invoice", "list_transactions"],
        encryptions: ["nip44_v2"],
      }),
      getInfo: async () => ({ methods: ["make_invoice", "list_transactions", "pay_invoice"] }),
    },
    spendCapabilityWarningDelayMs: 0,
  });

  await assert.rejects(
    () => client.preflight(),
    (error) => {
      assert.equal(error.code, "spend_capability_advertised");
      return true;
    },
  );
});

test("createOpenReceive wraps a spend-capable refusal in WALLET_PREFLIGHT_FAILED", async () => {
  await withEnv(
    { NWC_URI: VALID_NWC, OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC: undefined },
    async () => {
      await assert.rejects(
        () =>
          createOpenReceive({
            client: createNwcReceiveClient({
              connectionString: VALID_NWC,
              client: SPEND_CAPABLE_WALLET_INFO,
              spendCapabilityWarningDelayMs: 0,
            }),
            logging: { enabled: false, console: false },
          }),
        (error) => {
          assert.ok(error instanceof ConfigError);
          assert.equal(error.code, "WALLET_PREFLIGHT_FAILED");
          assert.equal(error.cause?.code, "spend_capability_advertised");
          return true;
        },
      );
    },
  );
});

// Trial finding F15 (2026-11-08): with the relay refusing connections, the
// boot error told the operator to "Use a receive-only NWC connection
// advertising make_invoice and list_transactions", which sends them after a
// code that was never checked.
test("createOpenReceive says the relay was not reached, without the receive-only advice", async () => {
  const { Nip47NetworkError } = await import("@getalby/sdk/nwc");
  await withEnv({ NWC_URI: VALID_NWC }, async () => {
    await assert.rejects(
      () =>
        createOpenReceive({
          client: createNwcReceiveClient({
            connectionString: VALID_NWC,
            client: {
              getInfo: async () => {
                throw new Nip47NetworkError("Failed to connect to wss://relay.example/v1", "OTHER");
              },
              make_invoice: async () => ({}),
              list_transactions: async () => ({ transactions: [] }),
            },
          }),
          logging: { enabled: false, console: false },
        }),
      (error) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(error.code, "WALLET_PREFLIGHT_FAILED");
        assert.equal(
          error.message,
          "OpenReceive could not reach the wallet's relay at start-up (Failed to connect to wss://relay.example/v1).",
        );
        assert.equal(
          error.hint,
          "The relay did not answer, so the NWC code was not checked. Try again once it answers; the framework adapters try again on a later request.",
        );
        assert.doesNotMatch(`${error.message} ${error.hint}`, /receive-only/);
        return true;
      },
    );
  });
});

// createStack retries a failed boot; a client left open by each attempt would be
// one relay socket per retry for the life of the process.
test("a failed wallet check closes the client createOpenReceive built, not one the host passed", async (t) => {
  const { NWCClient, Nip47NetworkError } = await import("@getalby/sdk/nwc");
  let closed = 0;
  t.mock.method(NWCClient.prototype, "getInfo", async () => {
    throw new Nip47NetworkError("Failed to connect to wss://relay.example/v1", "OTHER");
  });
  t.mock.method(NWCClient.prototype, "close", () => {
    closed += 1;
  });
  await withEnv({ NWC_URI: VALID_NWC }, async () => {
    await assert.rejects(
      () => createOpenReceive({ logging: { enabled: false, console: false } }),
      (error) => error instanceof ConfigError && error.code === "WALLET_PREFLIGHT_FAILED",
    );
  });
  assert.equal(closed, 1, "the client this call built is closed when its check fails");

  let hostClosed = 0;
  await withEnv({ NWC_URI: VALID_NWC }, async () => {
    await assert.rejects(
      () =>
        createOpenReceive({
          client: {
            preflight: async () => {
              throw new Nip47NetworkError("Failed to connect to wss://relay.example/v1", "OTHER");
            },
            close: async () => {
              hostClosed += 1;
            },
          },
          logging: { enabled: false, console: false },
        }),
      (error) => error instanceof ConfigError,
    );
  });
  assert.equal(hostClosed, 0, "a client the host passed in stays the host's to close");
});

test("a wallet that answers without the receive methods keeps the receive-only advice", async () => {
  await withEnv({ NWC_URI: VALID_NWC }, async () => {
    await assert.rejects(
      () =>
        createOpenReceive({
          client: createNwcReceiveClient({
            connectionString: VALID_NWC,
            client: {
              getInfo: async () => ({ methods: ["get_info", "get_balance"] }),
              make_invoice: async () => ({}),
              list_transactions: async () => ({ transactions: [] }),
            },
          }),
          logging: { enabled: false, console: false },
        }),
      (error) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(error.message, "OpenReceive wallet preflight failed.");
        assert.match(error.hint, /Use a receive-only NWC connection advertising make_invoice/);
        assert.equal(error.cause?.code, "missing_required_method");
        return true;
      },
    );
  });
});

test("a caught spend-capability refusal never unlocks the client for later calls", async () => {
  let walletCalls = 0;
  let infoCalls = 0;
  const client = createNwcReceiveClient({
    connectionString: VALID_NWC,
    client: {
      getWalletServiceInfo: async () => {
        infoCalls += 1;
        return {
          capabilities: ["make_invoice", "list_transactions", "pay_invoice"],
          encryptions: ["nip44_v2"],
        };
      },
      make_invoice: async () => {
        walletCalls += 1;
        return { invoice: "lnbc1", payment_hash: "f".repeat(64), amount_msats: 1000 };
      },
      list_transactions: async () => {
        walletCalls += 1;
        return { transactions: [] };
      },
    },
    spendCapabilityWarningDelayMs: 0,
  });

  const refused = (error) => {
    assert.equal(error.name, "WalletPreflightError");
    assert.equal(error.code, "spend_capability_advertised");
    return true;
  };

  await assert.rejects(() => client.preflight(), refused);
  // Swallowing the boot refusal must not leave a cached "preflight passed"
  // summary behind for the receive endpoints to sail through.
  await assert.rejects(() => client.makeInvoice({ amount_msats: 1000n }), refused);
  await assert.rejects(() => client.listTransactions({}), refused);
  assert.equal(walletCalls, 0, "no wallet endpoint may run after a refused preflight");
  assert.equal(infoCalls, 3, "each call re-checks the refusal");
});

test("a passing preflight is cached, so receive calls do not re-fetch the info event", async () => {
  let infoCalls = 0;
  const client = createNwcReceiveClient({
    connectionString: VALID_NWC,
    client: {
      getWalletServiceInfo: async () => {
        infoCalls += 1;
        return { methods: ["make_invoice", "list_transactions"], encryption: ["nip44_v2"] };
      },
      list_transactions: async () => ({ transactions: [] }),
    },
  });

  await client.preflight();
  await client.listTransactions({});
  await client.listTransactions({});
  assert.equal(infoCalls, 1);
});

test("preflight still fails when the info event omits make_invoice", async () => {
  const client = createNwcReceiveClient({
    connectionString: VALID_NWC,
    client: {
      getWalletServiceInfo: async () => ({
        capabilities: ["list_transactions", "pay_invoice"],
        encryptions: ["nip44_v2"],
        notifications: [],
      }),
    },
    spendCapabilityWarningDelayMs: 0,
  });
  await assert.rejects(() => client.preflight(), /make_invoice and list_transactions/);
});

test("preflight rejects a wallet advertising only unsupported encryption modes", async () => {
  const client = createNwcReceiveClient({
    connectionString: VALID_NWC,
    client: {
      getWalletServiceInfo: async () => ({
        methods: ["make_invoice", "list_transactions"],
        encryption: ["nip44_v3"],
      }),
    },
  });
  await assert.rejects(
    () => client.preflight(),
    (error) => {
      assert.equal(error.name, "WalletPreflightError");
      assert.equal(error.code, "unsupported_encryption");
      return true;
    },
  );
});

test("the client's public connection view never carries the secret", () => {
  const client = createNwcReceiveClient({
    connectionString: VALID_NWC,
    client: {
      getWalletServiceInfo: async () => ({ methods: ["make_invoice", "list_transactions"] }),
    },
  });
  assert.equal(client.connection.walletPubkey, "a".repeat(64));
  assert.equal(client.connection.clientSecret, undefined);
  assert.doesNotMatch(JSON.stringify(client.connection), new RegExp("b".repeat(64)));
  assert.match(client.connection.redacted, /secret=/);
  assert.doesNotMatch(client.connection.redacted, new RegExp("b".repeat(64)));
});

test("a wallet code written in capitals is read as the lowercase key", () => {
  const written = VALID_NWC.replace("a".repeat(64), "A".repeat(64));
  assert.notEqual(written, VALID_NWC);
  const client = createNwcReceiveClient({
    connectionString: written,
    client: {
      getWalletServiceInfo: async () => ({ methods: ["make_invoice", "list_transactions"] }),
    },
  });
  assert.equal(client.connection.walletPubkey, "a".repeat(64));
  assert.match(
    client.connection.redacted,
    new RegExp(`^nostr\\+walletconnect://${"a".repeat(64)}\\?`),
  );
  assert.doesNotMatch(client.connection.redacted, new RegExp("b".repeat(64)));
});

// The two defensible tolerances, and nothing more. A float `settled_at` is a
// real interop quirk (wallets stamp sub-second precision), and
// list_transactions legitimately returns rows minted by OTHER apps through the
// same wallet — those carry no fields we require. Junk in a field the wallet
// DID send (a "not-hex" hash, a "NaN-ish" amount) is not something to survive:
// the wallet is trusted, so that row is skipped and counted.
test("a float timestamp is floored and an unrelated row keeps the scan usable", async () => {
  const rows = [
    // Our own settled row, with a sub-second wallet timestamp.
    {
      type: "incoming",
      payment_hash: "c".repeat(64),
      amount: 1000,
      settled_at: 1000.5,
      state: "settled",
      preimage: "d".repeat(64),
    },
    // Another app's row through the same wallet: no hash, no amount, no state.
    { type: "incoming", created_at: 900 },
  ];
  const client = createNwcReceiveClient({
    connectionString: VALID_NWC,
    client: {
      getWalletServiceInfo: async () => ({ methods: ["make_invoice", "list_transactions"] }),
      list_transactions: async () => ({ transactions: rows }),
    },
  });
  const result = await client.listTransactions({});
  assert.equal(result.transactions.length, 2);
  assert.equal(result.transactions[0].settled_at, 1000); // floored
  assert.equal(result.transactions[1].payment_hash, undefined);
  assert.equal(result.skippedRows, undefined);
});

test("a skipped row's readable payment hash is reported, so a scan knows whose row it was", async () => {
  const rows = [
    { type: "incoming", payment_hash: "c".repeat(64), amount: 1000, state: "settled" },
    // Readable hash, unreadable amount: skipped, but the scan can still tell
    // whether it could be one of the attempts it checks.
    { type: "incoming", payment_hash: "E".repeat(64), amount: "lots" },
    // No readable hash at all: skipped and NOT listed, so it counts as unreadable.
    { type: "incoming", payment_hash: "not-hex", amount: 1000 },
  ];
  const client = createNwcReceiveClient({
    connectionString: VALID_NWC,
    client: {
      getWalletServiceInfo: async () => ({ methods: ["make_invoice", "list_transactions"] }),
      list_transactions: async () => ({ transactions: rows }),
    },
  });
  const result = await client.listTransactions({});
  assert.equal(result.transactions.length, 1);
  assert.equal(result.skippedRows, 2);
  assert.deepEqual(result.skippedPaymentHashes, ["e".repeat(64)]);
});

test("a page where every row is unusable fails the scan, like an unrecognized shape", async () => {
  // An empty-looking scan at expiry+grace closes pending attempts as expired,
  // so "non-empty page, nothing usable" must never read as "empty wallet".
  const client = createNwcReceiveClient({
    connectionString: VALID_NWC,
    client: {
      getWalletServiceInfo: async () => ({ methods: ["make_invoice", "list_transactions"] }),
      list_transactions: async () => ({
        transactions: [{ payment_hash: "not-hex" }, { amount: "NaN-ish" }],
      }),
    },
  });
  await assert.rejects(
    () => client.listTransactions({}),
    (error) => {
      assert.match(String(error.message), /no usable rows|Wallet/i);
      return true;
    },
  );
});

test("an unrecognized non-empty list_transactions reply fails the scan loudly", async () => {
  const client = createNwcReceiveClient({
    connectionString: VALID_NWC,
    client: {
      getWalletServiceInfo: async () => ({ methods: ["make_invoice", "list_transactions"] }),
      list_transactions: async () => ({ rows: [{ payment_hash: "e".repeat(64) }] }),
    },
  });
  await assert.rejects(
    () => client.listTransactions({}),
    (error) => {
      assert.match(String(error.message), /unrecognized|Wallet/i);
      return true;
    },
  );
});

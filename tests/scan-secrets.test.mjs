import assert from "node:assert/strict";
import test from "node:test";
import { secretFindings } from "../tools/validate/scan-secrets.mjs";

// The codes are put together here, at run time: written out, they would be
// what the scan exists to refuse, in this very file.
const hex = "a1b2c3d4".repeat(8);
const pubkey = "e5f6a7b8".repeat(8);
const relay = "relay=wss%3A%2F%2Frelay.example.com";
const nwc = (slashes, secret = hex) =>
  `nostr+walletconnect:${slashes}${pubkey}?${relay}&secret=${secret}`;
const providerKey = "Zx9".repeat(14);
const lsc = (slashes, query) => `lightning+swapconnect:${slashes}swap.example/v2?${query}`;

test("a wallet code is found with and without the slashes", () => {
  // Both spellings connect: the parsers take `nostr+walletconnect:<pubkey>` too.
  for (const slashes of ["//", ""]) {
    assert.deepEqual(secretFindings(`code: ${nwc(slashes)}\n`), ["NWC URI with 64 hex secret"]);
    assert.deepEqual(secretFindings(`NWC_URI=${nwc(slashes)}\n`), [
      "NWC URI with 64 hex secret",
      "NWC_URI assignment with 64 hex secret",
    ]);
  }
});

test("a swap provider code is found wherever it stands, not only after LSC_URI_*=", () => {
  for (const slashes of ["//", ""]) {
    for (const query of [
      `key=${providerKey}&secret=short`,
      `key=short&secret=${providerKey}`,
      `secret=${providerKey}&key=short`,
    ]) {
      assert.deepEqual(
        secretFindings(`"swapProvider": "${lsc(slashes, query)}"`),
        ["LSC URI with real-looking credential"],
        `${slashes} ${query.replaceAll(providerKey, "<long>")}`,
      );
    }
  }
  assert.deepEqual(
    secretFindings(`LSC_URI_BACKUP=${lsc("//", `key=${providerKey}&secret=${providerKey}`)}`),
    ["LSC URI with real-looking credential", "LSC_URI assignment with real-looking credential"],
  );
});

test("made-up codes in tests and docs still pass", () => {
  for (const text of [
    // Placeholders and short made-up words, as tests and guides write them.
    lsc("//", "key=primary-key&secret=primary-secret"),
    lsc("//", "key=synthetic-key&secret=synthetic-secret"),
    lsc("", "key=YOUR_KEY&secret=YOUR_SECRET"),
    `LSC_URI_PRIMARY=${lsc("//", "key=...&secret=...")}`,
    "nostr+walletconnect://<pubkey>?relay=<relay>&secret=<secret>",
    // The published example codes of the specs and the shared vectors.
    nwc("//", "b".repeat(64)),
    nwc("", "9".repeat(64)),
    nwc("", "d".repeat(64).toUpperCase()),
    // A redacted code is no code.
    `nostr+walletconnect:${pubkey}?${relay}&secret=[REDACTED]`,
  ]) {
    assert.deepEqual(secretFindings(text), [], text);
  }
});

test("an example secret earlier in a file does not hide a real one after it", () => {
  assert.deepEqual(secretFindings(`${nwc("//", "b".repeat(64))}\n${nwc("")}\n`), [
    "NWC URI with 64 hex secret",
  ]);
});

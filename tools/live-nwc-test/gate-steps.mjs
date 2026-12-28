// The steps of the live wallet gate (gate.mjs), kept apart from the runner so
// `release:stamp` and the tests can read them without running anything.
//
// Each step is [name, command, args, proof, retries]. A step passes only when
// it exits 0 AND prints its proof line. An exit code of 0 is not enough: a
// smoke that skips also exits 0, and the first run of this gate passed its
// Ruby step that way, with no wallet call made.
//
// A wallet step's proof is the status `pending`, and nothing else. The invoice
// was made seconds earlier and nobody paid it, so `pending` is the one answer
// that shows the wallet was asked and found it. The smokes print
// `scan_incomplete` when the walk through the wallet's history did not finish,
// and exit 0: that is no proof, and a pattern such as `\w+` took it for one.
//
// `retries` is how many times a step may run again after a failure. Only the
// swap steps have one: they change nothing at the provider, so a second try
// costs nothing. A wallet step is never repeated; each try is an invoice.

/** Text as a pattern: ".NET" holds the one character a proof line must not read as a wildcard. */
const literal = (text) => text.replaceAll(".", "\\.");

const walletStep = (name, script, label) => [
  name,
  "npm",
  ["run", "-s", script],
  new RegExp(`^Initial ${literal(label)}: pending$`, "m"),
  0,
];

const swapStep = (engine, script) => [
  `Swap service, ${engine} engine`,
  "npm",
  ["run", "-s", script],
  new RegExp(
    `^Swap service answered the ${literal(engine)} engine: \\d+ provider\\(s\\), no order made\\.$`,
    "m",
  ),
  1,
];

/** One step per engine. The strict wallet step runs every engine listed here too. */
export const ENGINE_WALLET_STEPS = [
  walletStep("Node engine", "test:live:nwc", "payment status"),
  walletStep("Ruby engine", "test:live:ruby:nwc", "Ruby payment status via production reconcile"),
  walletStep(
    "Python engine",
    "test:live:python:nwc",
    "Python payment status via production reconcile",
  ),
  walletStep("PHP engine", "test:live:php:nwc", "PHP payment status via production reconcile"),
  walletStep(".NET engine", "test:live:dotnet:nwc", ".NET payment status via production reconcile"),
  walletStep("Go engine", "test:live:go:nwc", "Go payment status via production reconcile"),
];

export const LIVE_GATE_STEPS = [
  // First, before any invoice is made. The test wallet answers on Rizful's relay
  // too, so with its code every step after this one would pass and prove nothing.
  [
    "The wallet is a Rizful wallet",
    "npm",
    ["run", "-s", "test:live:identity"],
    /^Wallet identity: a receive-only Rizful wallet on mainnet\.$/m,
    0,
  ],
  ...ENGINE_WALLET_STEPS,
  swapStep("Node", "test:live:swap"),
  swapStep("Ruby", "test:live:ruby:swap"),
  swapStep("Python", "test:live:python:swap"),
  swapStep("PHP", "test:live:php:swap"),
  swapStep(".NET", "test:live:dotnet:swap"),
  swapStep("Go", "test:live:go:swap"),
  [
    "Every engine on the strict test wallet",
    "npm",
    ["run", "-s", "test:live:engines:strict"],
    new RegExp(
      `^Strict test wallet: all ${ENGINE_WALLET_STEPS.length} engines made an invoice and found it\\.$`,
      "m",
    ),
    0,
  ],
  [
    "A new WordPress shop",
    "bash",
    ["tools/live-nwc-test/wordpress-fresh-site.sh"],
    /^Fresh WordPress site: a new shop saved the wallet code, passed the doctor and made an invoice\.$/m,
    0,
  ],
  [
    "A new WordPress shop on the strict test wallet",
    "bash",
    ["tools/live-nwc-test/wordpress-strict-wallet.sh"],
    /^Strict test wallet: the new shop's requests were accepted by a wallet that refuses a malformed one\.$/m,
    0,
  ],
];

/** The names a passing gate records, in order. `release:stamp` requires every one. */
export const LIVE_GATE_CHECKS = LIVE_GATE_STEPS.map(([name]) => name);

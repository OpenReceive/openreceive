# Contributing to OpenReceive

Thanks for helping build OpenReceive. The short version:

## Setup

- Node ≥ 22 and Ruby ≥ 3.2 (every gemspec's `required_ruby_version`; CI tests 3.2 and 3.4).
- `npm ci`, then `npm test` for the JS suite and `npm run test:ruby` for the
  Ruby engine + cross-language conformance harness.
- `npm run check` runs the contract validators and secret scan; `npm run lint`
  and `npm run typecheck` must both be clean.
- `npm run test:dotnet` builds and tests in Docker; no local .NET SDK is needed.
  Start Docker and initialize the BTCPay submodule as described below. The full
  `npm run test:ci` gate includes this suite and requires those prerequisites.
- `npm run test:go` tests the Go engine with Go 1.26 or newer, or in Docker when
  Go is not installed.
- `npm run test:python` tests the Python engine (pytest, the cross-language
  conformance harness, ruff and mypy). It needs only
  [uv](https://docs.astral.sh/uv/); CI runs Python 3.10 and 3.13.
- `npm run test:php` runs every package under `packages/php/`: PHPUnit,
  PHPStan where the package has a `phpstan.neon`, then the conformance harness.
  It needs PHP 8.2 or newer and Composer; CI runs 8.2 and 8.4. A package that
  needs a newer PHP than the one you run is named and skipped.
- `npm run test:odoo` tests the Odoo module in Odoo's official image, and
  `npm run test:dotnet:nopcommerce` the nopCommerce plugin. Both need Docker.

## Repository layout

- `spec/` — the source of truth: schemas, shared data, test vectors, and the
  shipped HTTP and event contracts.
- `packages/js/` — core contracts, the Node NWC wallet client, HTTP routes,
  Express/Fastify/Hono/Next adapters, the Nuxt module, the Medusa and Vendure
  plugins, browser helpers, provider data, testkit, elements, and the
  React/Vue/Svelte/Angular packages.
- `packages/ruby/` — the dependency-free core, the Service and Rack app, and
  the mountable Rails engine: a second settlement implementation checked
  against the shared vectors.
- `packages/python/` — `openreceive`, the Python engine with its FastAPI and
  Django integrations, and `odoo`, the Odoo payment module.
- `packages/php/` — `openreceive`, the PHP engine, the Laravel package and the
  Symfony bundle, and the shop and billing plugins built on the engine:
  WordPress (WooCommerce and Easy Digital Downloads), Magento, Shopware,
  Sylius, PrestaShop, thirty bees, HikaShop, LiteCart, Grav, Paymenter and
  FOSSBilling.
- `packages/dotnet/` — the .NET engine (`OpenReceive`), its ASP.NET Core
  integration (`OpenReceive.AspNetCore`), the BTCPay Server plugin and the
  nopCommerce plugin, their xunit suites, the NIP-47 testkit wallet service,
  the fake swap provider and the Docker regtest stack. The BTCPay plugin
  builds against the pinned BTCPay submodule (`git submodule update --init
  --depth 1 packages/dotnet/submodules/btcpayserver`) or `BTCPAY_SERVER_ROOT`.
- `packages/go/` — the Go engine, its `net/http` handler and its test fakes, with
  the database tests and the examples as nested modules.
- `examples/` — starter apps (Express, Hono, NestJS, Next.js, Nuxt, Flask,
  Symfony, ASP.NET Core, Vercel Functions) and, under `examples/buttons/server/`,
  the demo shops for Express, Fastify, Next.js, static HTML, Rails, Django,
  FastAPI, Laravel and plain PHP. Demo order models are ordinary application
  code.
- `tools/` — validation, conformance, package-smoke, documentation, and
  live-wallet helpers.

Versions are independent per domain: the workspace/package release version
([Release process](docs/internal/release-process.md)), the OpenAPI HTTP
contract (`spec/openapi/openreceive-http.v1.yaml`), and the AsyncAPI event
contract (`spec/asyncapi/openreceive-events.v1.yaml`) are each versioned inside
their own file, and none tracks the others.

## Ground rules

- Read `AGENTS.md` first — it holds the non-negotiable invariants (exact
  integer/decimal money math, fail-closed wallet handling, the JS/Ruby
  second-settlement-engine parity mandate, and the vector-update rule:
  schema or route changes update their spec vectors in the same change).
- The wire contract is `spec/openapi/openreceive-http.v1.yaml`; shared
  behavior lives in `spec/test-vectors/` and must stay green in every engine
  (`docs/internal/conformance.md` lists them).
- Public docs live in `docs/guides/`; contributor/operator docs in
  `docs/internal/` (`docs/internal/README.md` is the index).

## Pull requests

- Keep changes focused; include tests for behavior changes.
- CI runs `npm run test:ci:core` on every push and PR (JS suite, package
  smoke, lint, typecheck, the public-API snapshot, and the validators) plus
  `npm run test:ruby` — run the same two commands locally. A change to another
  engine also runs that engine's command: `npm run test:python`,
  `npm run test:php`, `npm run test:go` or `npm run test:dotnet`.
- Security reports: see `SECURITY.md` (do not open public issues for
  vulnerabilities).

### CI on pull requests from forks

- Every PR runs `.github/workflows/ci.yml` automatically: the core gate, the
  Ruby engine on 3.2 and 3.4, the browser smoke spec, and the Rails example.
- On a first-time contributor's PR, GitHub holds that run until a maintainer
  approves it. A run reported as awaiting approval is expected, not a failure.
- Fork PRs run with a read-only token and no repository secrets. Every lane is
  built to pass without them (the live-wallet lanes read an empty `NWC_URI`
  and self-skip), so a fork PR sees the same result a maintainer's branch does.

# Package Ownership Map

This map records who owns each package today and which areas are safe for
parallel work. Changes to shared contract files still need the lead to coordinate.

| Area | Package or Path | Status | Owner |
| --- | --- | --- | --- |
| Contract schemas | `spec/schemas/**` | Active | Lead |
| Test vectors | `spec/test-vectors/**` | Active | Lead |
| JS core contracts | `packages/js/core` | Implemented, lead-owned | Lead |
| Node receive SDK | `packages/js/node` | Implemented | JS lane |
| HTTP handler + adapters | `packages/js/http`, `express`, `fastify`, `next` | Implemented | JS lane |
| CLI package | `packages/js/openreceive` (`npx openreceive`, a bin forwarding to `@openreceive/node/cli`) | Implemented | JS lane |
| Browser helpers | `packages/js/browser` | Implemented | Browser lane |
| Elements package | `packages/js/elements` | Implemented | Browser lane |
| React package | `packages/js/react` | Implemented | Frontend lane |
| Vue binding package | `packages/js/vue` | Initial web-component bindings | Frontend lane |
| Svelte binding package | `packages/js/svelte` | Initial web-component bindings | Frontend lane |
| Angular binding package | `packages/js/angular` | Initial web-component bindings | Frontend lane |
| Provider data package | `packages/js/provider-data` | Implemented | Data lane |
| Testkit package | `packages/js/testkit` | Implemented | Conformance lane |
| Ruby core package | `packages/ruby/openreceive` | Implemented (vector-backed) | Ecosystem lane |
| Ruby server + Rails | `packages/ruby/openreceive-server`, `openreceive-rails` | Implemented | Ecosystem lane |
| BTCPay Server plugin | `packages/dotnet/BTCPayServer.Plugins.OpenReceive` | Implemented (vector-backed, third engine) | Ecosystem lane |
| BTCPay plugin tests | `packages/dotnet/BTCPayServer.Plugins.OpenReceive.Tests` | Implemented | Conformance lane |
| Testkit NWC wallet service + fake LSC provider | `packages/dotnet/OpenReceive.TestkitNwc`, `packages/dotnet/OpenReceive.FakeLsc` | Implemented | Conformance lane |
| BTCPay regtest stack | `packages/dotnet/docker/**` | Implemented | Conformance lane |
| BTCPay source pin | `packages/dotnet/submodules/btcpayserver` (submodule, v2.4.4) | Pinned per release | Lead |
| Buy a Button examples | `examples/buttons/**` | Implemented | Example lane |
| PHP engine (`openreceive/openreceive`) | `packages/php/openreceive` | Implemented (vector-backed, fourth engine): kernel + PSR-15 server + PDO repository + FixedFloat + `Testing\` fakes | Ecosystem lane |
| Laravel adapter (`openreceive/laravel`) | `packages/php/laravel` | Implemented: service provider, artisan commands, migration + Host stubs | Ecosystem lane |
| WooCommerce plugin | `packages/php/wordpress` | WooCommerce gateway, REST mount, encrypted settings, Action Scheduler and `$wpdb` adapter; consumes the shared PHP engine | Ecosystem lane |
| Python engine (`openreceive` with `[django]` / `[fastapi]` extras) | `packages/python/openreceive` | Implemented (vector-backed, fifth engine): kernel + framework-free handler + SQLAlchemy and Django ORM repositories + in-repo NWC transport + `openreceive.testing` fakes; `openreceive.django`, `openreceive.fastapi`, the `openreceive` CLI | Ecosystem lane |
| Go engine (`github.com/OpenReceive/openreceive/packages/go`) | `packages/go`, with the nested modules `integration` and `examples` | Implemented (vector-backed, sixth engine): engine over `database/sql` + in-repo NWC transport + FixedFloat + `openreceivehttp` + `testkit`; not tagged yet | Ecosystem lane |

`packages/dotnet/OpenReceive/Generated/OpenReceiveTables.cs`,
`packages/php/openreceive/src/Generated/Tables.php`,
`packages/python/openreceive/src/openreceive/_generated/tables.py` and
`packages/go/internal/generated/tables.go` are generated from
`spec/data/kernel-tables.json`. They follow the lead-owned contract files, not the engine lanes.

Why there are this many packages: each framework adapter (`express`, `fastify`, `next`,
`react`, `vue`, `svelte`, `angular`) carries its own framework as a peer
dependency. A host therefore installs exactly one framework's peer set and nothing
else. The unscoped `openreceive` package is only the CLI. The library ships as
the scoped packages.

The Python NWC client stays inside `openreceive` (`openreceive.nwc`), receive
side only. The Ruby engine uses the separate nwc-ruby gem; a separate Python
package would mirror that, but it is not worth a second release pipeline until
something besides OpenReceive needs the client.

Work that is safe to do in parallel:

- Provider-data API/test/doc polish that does not edit canonical provider data.
- Testkit conformance helpers that do not change production package behavior.
- API and security docs that use specs as source of truth.
- Read-only conformance and security review.

Parallel contributors must not edit these on their own without the lead
coordinating: shared schemas, vectors, settlement semantics, idempotency rules,
or OpenAPI/AsyncAPI behavior.

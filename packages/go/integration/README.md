# Tests of the Go engine that need a database

These tests run the [Go package](../README.md) against real databases, a real
relay connection and the vectors that every OpenReceive engine shares: Lightning
checkouts, and the optional swaps in which a configured provider converts USDT,
USDC, SOL or ETH to BTC over Lightning. To use the package in your own
application, start with the
[Go quickstart](https://openreceive.org/guides/quickstart-go).

They are a module of their own, so that no database driver becomes a
requirement of the library.

## Run them

From the top of the repository, with Go 1.26 or newer, or only Docker:

```sh
npm run test:go                                      # everything, SQLite only
GO_TEST_FLAGS="-race -count=3" npm run test:go       # as CI does
```

SQLite always runs. Name a server to run the same tests there. Each test makes
a database or schema of its own on it and removes it afterwards, so use a
server for tests:

| Variable | Example |
| --- | --- |
| `OPENRECEIVE_TEST_POSTGRES_URL` | `postgres://postgres:test@127.0.0.1:5432/postgres?sslmode=disable` |
| `OPENRECEIVE_TEST_MYSQL_DSN` | `root:test@tcp(127.0.0.1:3306)/` |
| `OPENRECEIVE_TEST_MARIADB_DSN` | `root:test@tcp(127.0.0.1:3307)/` |
| `OPENRECEIVE_REQUIRE_DATABASES=1` | fail when one of the three is missing |

CI runs PostgreSQL 18, MySQL 8.4 and MariaDB 11.8 on Go 1.26 and 1.27.

## What is here

| Path | What it does |
| --- | --- |
| `engine_test.go`, `swap_test.go`, `http_test.go` | The engine and the routes as an application uses them |
| `http_golden_test.go`, `progress_test.go`, `joint_test.go`, `lossy_test.go` | The shared vectors that need a database |
| `storage_test.go`, `shop_test.go` | Two processes, a killed process, one connection, rollbacks |
| `consumer_test.go` | Packs the module as a proxy does and builds an application outside the repository on it |
| `attemptmodel` | Runs the shared random sequences: `node tools/attempt-model/cli.mjs run --engine go` |
| `livesmoke` | One invoice in a real or strict wallet, or one price from a real provider, for `npm run test:live:gate` |
| `evidence` | Measures the table below |
| `dbtest`, `rawwallet` | A fresh database for each test, and a wallet that answers whatever a test says |

## What it costs

Measured on 2026-12-27 with Go 1.27.5 on linux/amd64 (24 CPUs) and
`modernc.org/sqlite` 1.64.0 on a local disk. The wallet answers over a real TLS
connection after 30 ms. The small wallet has 5 orders waiting and 20 other
payments, the busy one 201 orders waiting and 10,000 other payments.

| Measurement | Small wallet | Busy wallet |
| --- | ---: | ---: |
| First invoice, with the wallet check and TLS | 62 ms | 58 ms |
| Each further invoice | 51 ms | 50 ms |
| Allocations of `Lookup` | 65 (4 KB) | 64 (3 KB) |
| Allocations of `IssueLightning`, same invoice again | 66 (4 KB) | 66 (4 KB) |
| Allocations of `IssueLightning`, a new invoice | 1,289 (148 KB) | 1,282 (143 KB) |
| Added while idle, no worker | 0 goroutines, 0 sockets | 0 goroutines, 0 sockets |
| Added with `Run`, waiting | 4 goroutines, 1 socket | 4 goroutines, 1 socket |
| Memory of the whole process, with `Run` and SQLite | 22.7 MB | 24.7 MB |
| Restart until every payment is recorded | 0.4 s for 26 | 15.3 s for 222 |
| From cancel to stopped | under 1 ms | under 1 ms |
| Left after `Close` | 0 goroutines, 0 sockets | 0 goroutines, 0 sockets |

A look at the wallet stops after a fixed number of pages and saves its place.
The busy shop needed a second look, which `Run` makes 15 seconds later
(`Options.WorkerInterval`).

A small HTTP server grows from 6.1 MB to 9.1 MB with the engine and the routes
in it (`-ldflags="-s -w"`, no database driver in either). The packed module is
about 205 KB.

```sh
go run ./integration/evidence                                        # the table, in packages/go
go test -run TestAnApplicationOutside -v ./integration/              # the sizes
```

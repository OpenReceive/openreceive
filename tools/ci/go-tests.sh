#!/usr/bin/env bash
#
# The Go engine: formatting, vet and every test of its three modules (the
# library, its database tests and its examples), and then the library alone,
# the way an application gets it.
#
# This is the single source of truth for "run the Go tests": `npm run test:go`
# and CI's go-engine job both call it. It needs Go 1.26 or newer, or Docker
# (tools/ci/go.sh). SQLite always runs. Set OPENRECEIVE_TEST_POSTGRES_URL,
# OPENRECEIVE_TEST_MYSQL_DSN and OPENRECEIVE_TEST_MARIADB_DSN to run the same
# tests on those too, and OPENRECEIVE_REQUIRE_DATABASES=1 to fail when one of
# the three is missing.
#
#   GO_TEST_FLAGS="-race -count=3" tools/ci/go-tests.sh
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
go=tools/ci/go.sh
modules=(./... ./examples/... ./integration/...)
# A checkout without spec/test-vectors is a mistake here, not a reason to skip.
export OPENRECEIVE_REQUIRE_VECTORS=1

unformatted="$(GOTOOL=gofmt "$go" -l .)"
if [ -n "$unformatted" ]; then
  echo "go-tests.sh: gofmt would change these files:" >&2
  echo "$unformatted" >&2
  exit 1
fi
"$go" vet "${modules[@]}"
# shellcheck disable=SC2086 # the flags are words
"$go" test ${GO_TEST_FLAGS:-} "${modules[@]}"
GOWORK=off "$go" test -mod=readonly ./...

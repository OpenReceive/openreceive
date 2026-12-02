#!/usr/bin/env bash
# Build the solution and run the unit suites with no host SDK or regtest stack:
# the BTCPay plugin's tests and the OpenReceive engine's tests (OpenReceive.Tests).
#
# The engine's repository and gate tests run on SQLite always, and on PostgreSQL,
# MySQL and SQL Server in throwaway containers this script starts and removes.
# OPENRECEIVE_DOTNET_TEST_DATABASES picks them (default "pgsql mysql sqlserver";
# set it to "" to run SQLite only). Extra arguments go to both `dotnet test` runs.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

btcpay_source="${BTCPAY_SERVER_ROOT:-$DOTNET_DIR/submodules/btcpayserver}"
dotnet_source="${BTCPAY_DOTNET_ROOT:-$DOTNET_DIR}"
[ -f "$btcpay_source/BTCPayServer/BTCPayServer.csproj" ] || die "BTCPay source missing: run 'git submodule update --init --depth 1 packages/dotnet/submodules/btcpayserver' or set BTCPAY_SERVER_ROOT."
btcpay_source="$(cd "$btcpay_source" && pwd)"
command -v docker >/dev/null 2>&1 || die "Docker is required for test:dotnet. Install and start Docker Desktop; no host .NET SDK is needed."
docker info >/dev/null 2>&1 || die "Docker is not available. Start Docker Desktop and retry test:dotnet."

databases="${OPENRECEIVE_DOTNET_TEST_DATABASES-pgsql mysql sqlserver}"
run="openreceive-dotnet-tests-$$"
db_password="Openreceive-Test-$$"
cleanup() {
  docker rm -f "$run-pgsql" "$run-mysql" "$run-sqlserver" >/dev/null 2>&1 || true
  docker network rm "$run" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker network create "$run" >/dev/null

db_env=()
for dialect in $databases; do
  case "$dialect" in
    pgsql)
      log "starting a throwaway postgres:17-alpine"
      docker run -d --rm --name "$run-pgsql" --network "$run" \
        -e POSTGRES_PASSWORD="$db_password" -e POSTGRES_DB=openreceive postgres:17-alpine >/dev/null
      pgsql_conn="Host=$run-pgsql;Username=postgres;Password=$db_password;Database=openreceive"
      db_env+=(-e "OPENRECEIVE_TEST_PGSQL=$pgsql_conn" -e "OPENRECEIVE_DOTNET_POSTGRES=$pgsql_conn")
      ;;
    mysql)
      log "starting a throwaway mysql:8.4"
      docker run -d --rm --name "$run-mysql" --network "$run" \
        -e MYSQL_ROOT_PASSWORD="$db_password" -e MYSQL_DATABASE=openreceive mysql:8.4 >/dev/null
      db_env+=(-e "OPENRECEIVE_TEST_MYSQL=Server=$run-mysql;User ID=root;Password=$db_password;Database=openreceive;AllowPublicKeyRetrieval=true")
      ;;
    sqlserver)
      log "starting a throwaway mcr.microsoft.com/mssql/server:2022-latest"
      docker run -d --rm --name "$run-sqlserver" --network "$run" \
        -e ACCEPT_EULA=Y -e MSSQL_SA_PASSWORD="$db_password" mcr.microsoft.com/mssql/server:2022-latest >/dev/null
      db_env+=(-e "OPENRECEIVE_TEST_SQLSERVER=Server=$run-sqlserver,1433;User ID=sa;Password=$db_password;Database=openreceive;TrustServerCertificate=true;Encrypt=false")
      ;;
    *) die "unknown OPENRECEIVE_DOTNET_TEST_DATABASES entry: $dialect (use pgsql, mysql, sqlserver)" ;;
  esac
done

# Ready means reachable over TCP: each image's init runs a socket-only server first.
for dialect in $databases; do
  case "$dialect" in
    pgsql) wait_for "postgres" 90 docker exec "$run-pgsql" pg_isready -h 127.0.0.1 -U postgres -d openreceive ;;
    mysql) wait_for "mysql" 120 docker exec "$run-mysql" mysql -h 127.0.0.1 --protocol=tcp -uroot "-p$db_password" -e "SELECT 1" openreceive ;;
    sqlserver) wait_for "sql server" 120 docker exec "$run-sqlserver" /opt/mssql-tools18/bin/sqlcmd -C -S 127.0.0.1 -U sa -P "$db_password" \
      -Q "IF DB_ID('openreceive') IS NULL CREATE DATABASE openreceive" ;;
  esac
done

log "building the .NET solution and running unit tests in $SDK_IMAGE"
docker run --rm --network "$run" \
  -v "$REPO_ROOT":/work \
  -v "$dotnet_source":/work/packages/dotnet \
  -v "$btcpay_source":/work/packages/dotnet/submodules/btcpayserver \
  -v "$NUGET_VOLUME":/root/.nuget \
  ${db_env[@]+"${db_env[@]}"} \
  ${OPENRECEIVE_DOTNET_POSTGRES:+-e "OPENRECEIVE_DOTNET_POSTGRES=$OPENRECEIVE_DOTNET_POSTGRES"} \
  -e BTCPAY_SERVER_ROOT=/work/packages/dotnet/submodules/btcpayserver \
  -e DOTNET_CLI_TELEMETRY_OPTOUT=1 -e DOTNET_NOLOGO=1 \
  -w /work/packages/dotnet \
  "$SDK_IMAGE" \
  sh -ec '
    dotnet build BTCPayServer.Plugins.OpenReceive.slnx -nologo -v q \
      -p:BaseIntermediateOutputPath=obj-docker/ -p:BaseOutputPath=bin-docker/
    dotnet test BTCPayServer.Plugins.OpenReceive.Tests --no-build -nologo -v q \
      -p:BaseIntermediateOutputPath=obj-docker/ -p:BaseOutputPath=bin-docker/ "$@"
    dotnet test OpenReceive.Tests --no-build -nologo -v q \
      -p:BaseIntermediateOutputPath=obj-docker/ -p:BaseOutputPath=bin-docker/ "$@"
  ' dotnet-tests "$@"

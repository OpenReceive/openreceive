import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { makeCertificates, startTlsFront } from "../../tools/live-nwc-test/tls-front.mjs";
import { startFakeWallet } from "./fake-wallet.mjs";

// What every Workers test needs: a receive-only wallet on the local relay,
// reached through wss:// with a throwaway CA that workerd trusts (OpenReceive
// accepts wss relays only), and a Worker under `wrangler dev`.

const wrangler = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "node_modules",
  ".bin",
  "wrangler",
);

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

export async function freePort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitForWorker(worker, base, output) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (worker.exitCode !== null) throw new Error(`wrangler dev exited:\n${output.join("")}`);
    const up = await fetch(base).then(
      (response) => response.ok,
      () => false,
    );
    if (up) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`wrangler dev did not answer within 90 s:\n${output.join("")}`);
}

/**
 * A Simple Price feed on localhost serving the shared static_mock table
 * (spec/data/rates/price-sources.json): BTC/USD 50000.00 and BTC/AUD 80000.00.
 * `env` points both live feed URLs at it, so a real server prices orders
 * exactly and offline. `close()` stops it.
 */
export async function startStaticPriceFeed() {
  const spec = JSON.parse(
    readFileSync(
      fileURLToPath(new URL("../../spec/data/rates/price-sources.json", import.meta.url)),
      "utf8",
    ),
  );
  const body = JSON.stringify(spec.sources.find((source) => source.id === "static_mock").rates);
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(body);
  });
  const url = `http://127.0.0.1:${await listen(server)}/api/v3/simple/price`;
  return {
    env: { OPENRECEIVE_PRICE_FEED_PRIMARY_URL: url, OPENRECEIVE_PRICE_FEED_FALLBACK_URL: url },
    close() {
      server.close();
    },
  };
}

/** The fake wallet behind a TLS front; `ca` is the file workerd must trust. */
export async function startTlsWallet(relayUrl, scratch) {
  const certificates = makeCertificates(scratch);
  const front = await startTlsFront(certificates, new URL(relayUrl));
  const wallet = await startFakeWallet(relayUrl, {
    advertisedRelayUrl: `wss://localhost:${front.port}`,
  });
  return {
    wallet,
    ca: certificates.ca,
    certificates,
    close() {
      wallet.close();
      front.server.close();
    },
  };
}

const repo = fileURLToPath(new URL("../..", import.meta.url));
const SWAP_PROVIDER_IMAGE = "openreceive-workers-test-swap-provider";

export function dockerAvailable() {
  return spawnSync("docker", ["version"], { stdio: "ignore" }).status === 0;
}

/**
 * The repository's test swap provider (packages/dotnet/OpenReceive.FakeLsc: a
 * FixedFloat-compatible API with fixed prices, which nothing pays out of) in
 * its own container, built from this tree. A swap provider code always means
 * https, so the provider sits behind the TLS front too; `certificates` are
 * the ones the wallet's front uses. `lscUri` is the code for the Worker.
 */
export async function startSwapProvider(certificates) {
  const docker = (...args) =>
    execFileSync("docker", args, { encoding: "utf8", stdio: "pipe", timeout: 60_000 }).trim();
  // The first build takes minutes, and the wallet beside it must keep
  // answering its relay meanwhile: not a blocking call. Host networking for
  // the build only, as the trial wallet stack builds this image.
  await promisify(execFile)(
    "docker",
    [
      "build",
      "--quiet",
      "--network",
      "host",
      "-f",
      path.join(repo, "packages/dotnet/OpenReceive.FakeLsc/Dockerfile"),
      "-t",
      SWAP_PROVIDER_IMAGE,
      path.join(repo, "packages/dotnet"),
    ],
    { timeout: 900_000 },
  );
  const container = `openreceive-workers-swap-provider-${process.pid}`;
  const key = "workers-test-key";
  const secret = "workers-test-secret";
  docker(
    "run",
    "-d",
    "--rm",
    "--name",
    container,
    "-p",
    "127.0.0.1::7788",
    SWAP_PROVIDER_IMAGE,
    "--key",
    key,
    "--secret",
    secret,
  );
  const stop = () => spawnSync("docker", ["rm", "-f", container], { stdio: "ignore" });
  try {
    const upstream = new URL(`http://${docker("port", container, "7788/tcp").split("\n")[0]}`);
    const deadline = Date.now() + 60_000;
    for (;;) {
      const up = await fetch(new URL("/__testkit/health", upstream)).then(
        (response) => response.ok,
        () => false,
      );
      if (up) break;
      if (Date.now() > deadline) {
        throw new Error(`the test swap provider did not answer:\n${docker("logs", container)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const front = await startTlsFront(certificates, upstream);
    return {
      lscUri: `lightning+swapconnect://localhost:${front.port}/?key=${key}&secret=${secret}`,
      /** What the provider was asked, one line per call. */
      log: () => docker("logs", container),
      close() {
        front.server.close();
        stop();
      },
    };
  } catch (error) {
    stop();
    throw error;
  }
}

/**
 * `wrangler dev` for the Worker in `workerDir`, with `vars` as its
 * environment. Resolves once it answers; `stop()` ends it.
 */
export async function startWorker({ workerDir, vars, ca, scratch }) {
  // Values go through an env file: `--var KEY:VALUE` would split a URL's colons.
  const varsFile = path.join(scratch, `${path.basename(workerDir)}.env`);
  writeFileSync(
    varsFile,
    Object.entries(vars)
      .map(([name, value]) => `${name}=${value}\n`)
      .join(""),
  );
  const port = await freePort();
  // Its own devtools port too: two Workers under test at once (node --test
  // runs the files in parallel) would otherwise both bind the default.
  const inspectorPort = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const output = [];
  const worker = spawn(
    wrangler,
    [
      "dev",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--inspector-port",
      String(inspectorPort),
      "--env-file",
      varsFile,
    ],
    {
      cwd: workerDir,
      env: {
        ...process.env,
        // wrangler hands this CA to workerd, which verifies relay certificates.
        ...(ca === undefined ? {} : { NODE_EXTRA_CA_CERTS: ca }),
        WRANGLER_SEND_METRICS: "false",
        CI: "1",
      },
    },
  );
  worker.stdout.on("data", (chunk) => output.push(String(chunk)));
  worker.stderr.on("data", (chunk) => output.push(String(chunk)));
  await waitForWorker(worker, base, output);
  return {
    base,
    output,
    async stop() {
      if (worker.exitCode !== null) return;
      const exited = new Promise((resolve) => worker.once("exit", resolve));
      worker.kill("SIGTERM");
      await exited;
    },
  };
}

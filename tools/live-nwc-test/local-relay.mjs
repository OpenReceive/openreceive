#!/usr/bin/env node

// Runs a command against a wallet on a relay on this machine:
//
//   node local-relay.mjs <ws://host:port> <command> [args...]
//
// The wallet speaks to the relay in the clear, and so its code names a ws://
// relay, which every engine refuses. This puts TLS in front of the relay,
// rewrites the code in NWC_URI to that wss:// address, and has the command
// trust the certificate on top of the system's own (NODE_EXTRA_CA_CERTS for
// Node, SSL_CERT_FILE for OpenSSL: Ruby, Python, PHP and .NET). strict-wallet.sh
// uses it for OPENRECEIVE_STRICT_WALLET_RELAY=local.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeCertificates, startTlsFront } from "./tls-front.mjs";

const SYSTEM_CERTIFICATES = [
  "/etc/ssl/certs/ca-certificates.crt", // Debian, Ubuntu, Alpine
  "/etc/pki/tls/certs/ca-bundle.crt", // Fedora
  "/etc/ssl/cert.pem", // macOS
];

const [upstream, command, ...args] = process.argv.slice(2);
if (!upstream || !command || !process.env.NWC_URI) {
  console.error("usage: NWC_URI=<code> local-relay.mjs <ws://host:port> <command> [args...]");
  process.exit(2);
}

const scratch = mkdtempSync(path.join(tmpdir(), "openreceive-local-relay-"));
const certificates = makeCertificates(scratch);
const front = await startTlsFront(certificates, new URL(upstream));
const system = SYSTEM_CERTIFICATES.find((file) => existsSync(file));
const trusted = path.join(scratch, "trusted.pem");
writeFileSync(
  trusted,
  [system, certificates.ca].map((file) => (file ? readFileSync(file, "utf8") : "")).join("\n"),
);

// The code is a URI whose query holds the relay; it is never printed.
const code = process.env.NWC_URI.replace(
  /([?&]relay=)[^&]*/g,
  `$1${encodeURIComponent(`wss://localhost:${front.port}`)}`,
);
const child = spawn(command, args, {
  stdio: "inherit",
  env: {
    ...process.env,
    NWC_URI: code,
    NODE_EXTRA_CA_CERTS: certificates.ca,
    SSL_CERT_FILE: trusted,
  },
});
const finish = (status) => {
  rmSync(scratch, { recursive: true, force: true });
  process.exit(status);
};
child.on("error", (error) => {
  console.error(`local-relay.mjs: ${error.message}`);
  finish(1);
});
child.on("close", (status) => finish(status ?? 1));

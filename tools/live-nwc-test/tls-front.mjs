// A wss:// address for a plain relay on this machine, with a throwaway
// certificate. OpenReceive accepts wss relays only, so a test on a local relay
// needs one: the Workers and Medusa suites (tests/workers/harness.mjs) and the
// strict wallet on a local relay (local-relay.mjs).
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";

/** A CA and a localhost certificate it signed, made fresh with openssl. */
export function makeCertificates(directory) {
  const file = (name) => path.join(directory, name);
  const openssl = (...args) => execFileSync("openssl", args, { stdio: "pipe" });
  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"];
  openssl(
    "req",
    "-x509",
    ...ec,
    "-days",
    "1",
    "-subj",
    "/CN=OpenReceive test CA",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-addext",
    "keyUsage=critical,keyCertSign",
    "-keyout",
    file("ca.key"),
    "-out",
    file("ca.pem"),
  );
  openssl(
    "req",
    ...ec,
    "-subj",
    "/CN=localhost",
    "-keyout",
    file("relay.key"),
    "-out",
    file("relay.csr"),
  );
  writeFileSync(
    file("relay.ext"),
    "subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n",
  );
  openssl(
    "x509",
    "-req",
    "-in",
    file("relay.csr"),
    "-CA",
    file("ca.pem"),
    "-CAkey",
    file("ca.key"),
    "-CAcreateserial",
    "-days",
    "1",
    "-extfile",
    file("relay.ext"),
    "-out",
    file("relay.pem"),
  );
  return {
    ca: file("ca.pem"),
    key: readFileSync(file("relay.key")),
    cert: readFileSync(file("relay.pem")),
  };
}

/** wss:// in front of the plain relay: TLS ends here, bytes pass through. */
export async function startTlsFront({ key, cert }, upstream) {
  const server = tls.createServer({ key, cert }, (socket) => {
    const relay = net.connect(Number(upstream.port), upstream.hostname);
    socket.pipe(relay).pipe(socket);
    socket.on("error", () => relay.destroy());
    relay.on("error", () => socket.destroy());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: server.address().port };
}

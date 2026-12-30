import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { parse as parseYaml } from "yaml";
import { goldenBodiesAgainstOpenApi } from "../tools/validate/golden-openapi.mjs";

// `npm run validate` holds every golden HTTP body, 2xx too, to the OpenAPI
// file (tools/validate/golden-openapi.mjs). These prove the check sees what it
// is there for, on copies of the shipped vectors with one thing changed.

const openapi = parseYaml(readFileSync("spec/openapi/openreceive-http.v1.yaml", "utf8"));
const dir = "spec/test-vectors/http-golden";
const placeholders = JSON.parse(readFileSync(`${dir}/PLACEHOLDERS.json`, "utf8"));
const vectors = readdirSync(dir)
  .filter((name) => name.endsWith(".json") && name !== "PLACEHOLDERS.json")
  .sort()
  .map((name) => ({
    file: `${dir}/${name}`,
    vector: JSON.parse(readFileSync(`${dir}/${name}`, "utf8")),
  }));

/** A copy of one shipped vector, changed by `change`. */
function changed(name, change) {
  const found = vectors.find((entry) => entry.file.endsWith(`/${name}.json`));
  assert.ok(found, `no golden vector named ${name}`);
  const vector = structuredClone(found.vector);
  change(vector);
  return [{ file: found.file, vector }];
}

const check = (list) => goldenBodiesAgainstOpenApi(openapi, placeholders, list);

test("every shipped golden body is what the OpenAPI file says its route answers", () => {
  assert.deepEqual(check(vectors), []);
  // The check is worth something only while 2xx bodies are among them.
  const routes = new Set(
    vectors
      .filter(({ vector }) => vector.expected.status < 400 && vector.expected.body !== undefined)
      .map(({ vector }) => `${vector.request.method} ${vector.request.path}`),
  );
  for (const route of [
    "POST /openreceive/checkouts/prepare",
    "POST /openreceive/checkouts",
    "POST /openreceive/payments/check",
    "POST /openreceive/swaps/status",
    "POST /openreceive/swaps/refunds",
  ]) {
    assert.ok(routes.has(route), `no 2xx golden vector for ${route}`);
  }
});

test("a 2xx body with a field the OpenAPI file does not have is refused", () => {
  const failures = check(
    changed("20-repository-failed-settlement", (vector) => {
      vector.expected.body.coverage_started_at = 900;
    }),
  );
  assert.equal(failures.length, 1);
  assert.match(failures[0], /checkPayment answers with 200/);
  assert.match(failures[0], /coverage_started_at/);
});

test("a settled check whose observed_at is null is refused", () => {
  const failures = check(
    changed("08-settled-payment-check", (vector) => {
      vector.expected.body.details.observed_at = null;
    }),
  );
  assert.equal(failures.length, 1);
  assert.match(failures[0], /\/details\/observed_at must be integer/);
});

test("a placeholder stands for a value of its own type", () => {
  // The shipped vector has <unix_seconds> under created_at and <bolt11> under
  // bolt11, and passes above. A string placeholder where the schema wants a
  // number is refused like any other string.
  const failures = check(
    changed("07-create-checkout-body", (vector) => {
      vector.expected.body.checkout.amount_msats = "<bolt11>";
    }),
  );
  assert.equal(failures.length, 1);
  assert.match(failures[0], /amount_msats/);
});

test("a status the OpenAPI file does not list for the route is refused", () => {
  const failures = check(
    changed("06-prepare-checkout-body", (vector) => {
      vector.expected.status = 202;
    }),
  );
  assert.deepEqual(failures, [
    `${dir}/06-prepare-checkout-body.json: the OpenAPI file lists no 202 response for prepareCheckout`,
  ]);
});

test("a route outside the OpenAPI file answers the error envelope and never a success", () => {
  const success = check(
    changed("04-unknown-route", (vector) => {
      vector.expected.status = 200;
    }),
  );
  assert.equal(success.length, 1);
  assert.match(success[0], /is not in the OpenAPI file, yet it answers 200/);

  const badEnvelope = check(
    changed("04-unknown-route", (vector) => {
      vector.expected.body = { message: "no such route" };
    }),
  );
  assert.equal(badEnvelope.length, 1);
  assert.match(badEnvelope[0], /an error answers with 404/);
});

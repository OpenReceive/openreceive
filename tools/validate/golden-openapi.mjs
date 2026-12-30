// The golden HTTP vectors against the OpenAPI file. Called from
// validate-spec.mjs (npm run validate).
//
// Every engine answers a golden request with exactly the vector's
// `expected.body`, so a body the OpenAPI file does not describe is a response
// every engine sends and no client was told about. Until 0.6.19 the error
// bodies were checked against error.schema.json alone and every 2xx body was
// skipped. Here each body, 2xx or not, is validated against the schema the
// OpenAPI file gives for that route and that status. It reaches only what a
// vector covers: a response with no golden vector is still unchecked.

import Ajv2020 from "ajv/dist/2020.js";

// A value each placeholder of http-golden/PLACEHOLDERS.json stands for.
const PLACEHOLDER_SAMPLES = {
  "<request_id>": "req_00000000-0000-4000-8000-000000000000",
  "<payment_hash>": "0".repeat(64),
  "<bolt11>": "lnbc1golden",
  "<unix_seconds>": 1,
};

function withSamples(value, placeholders) {
  if (Array.isArray(value)) return value.map((entry) => withSamples(entry, placeholders));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, withSamples(entry, placeholders)]),
    );
  }
  if (typeof value === "string" && Object.hasOwn(placeholders, value)) {
    if (!Object.hasOwn(PLACEHOLDER_SAMPLES, value)) {
      throw new Error(`golden-openapi.mjs has no sample value for the placeholder ${value}`);
    }
    return PLACEHOLDER_SAMPLES[value];
  }
  return value;
}

/**
 * @param {object} openapi the parsed spec/openapi/openreceive-http.v1.yaml
 * @param {Record<string, unknown>} placeholders the parsed PLACEHOLDERS.json
 * @param {{ file: string, vector: any }[]} vectors every http-golden vector
 * @returns {string[]} one line per body the OpenAPI file does not describe
 */
export function goldenBodiesAgainstOpenApi(openapi, placeholders, vectors) {
  const failures = [];
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  ajv.addSchema({ $id: "openreceive-http", components: openapi.components });
  const prefix = openapi.servers?.[0]?.url ?? "";
  const validatorFor = (response) => {
    const resolved =
      response?.$ref === undefined
        ? response
        : openapi.components?.responses?.[response.$ref.replace("#/components/responses/", "")];
    const schema = resolved?.content?.["application/json"]?.schema;
    if (schema === undefined) return undefined;
    return schema.$ref === undefined
      ? ajv.compile(schema)
      : ajv.getSchema(`openreceive-http${schema.$ref}`);
  };

  for (const { file, vector } of vectors) {
    const status = vector.expected?.status;
    const body = vector.expected?.body;
    if (typeof status !== "number" || body === undefined) continue;
    const method = String(vector.request?.method ?? "").toLowerCase();
    const route = String(vector.request?.path ?? "").split("?")[0];
    const operation = route.startsWith(`${prefix}/`)
      ? openapi.paths?.[route.slice(prefix.length)]?.[method]
      : undefined;

    let validate;
    if (operation === undefined) {
      // No such route, or no such method on it: the answer is the shared error
      // envelope, and it cannot be a success.
      if (status < 400) {
        failures.push(
          `${file}: ${method.toUpperCase()} ${route} is not in the OpenAPI file, yet it answers ${status}`,
        );
        continue;
      }
      validate = validatorFor({ $ref: "#/components/responses/Error" });
    } else if (operation.responses?.[String(status)] === undefined) {
      failures.push(
        `${file}: the OpenAPI file lists no ${status} response for ${operation.operationId}`,
      );
      continue;
    } else {
      validate = validatorFor(operation.responses[String(status)]);
    }
    if (validate === undefined) {
      failures.push(
        `${file}: the OpenAPI file gives no JSON schema for ${operation?.operationId ?? "an error"} ${status}`,
      );
      continue;
    }
    if (validate(withSamples(body, placeholders))) continue;
    const detail = (validate.errors ?? [])
      .map(
        (error) =>
          `${error.instancePath || "/"} ${error.message}${
            error.params?.additionalProperty === undefined
              ? ""
              : ` (${error.params.additionalProperty})`
          }`,
      )
      .join("; ");
    failures.push(
      `${file}: expected.body is not what the OpenAPI file says ${operation?.operationId ?? "an error"} answers with ${status}: ${detail}`,
    );
  }
  return failures;
}

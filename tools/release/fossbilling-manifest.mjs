// The two forms of the FOSSBilling module's manifest.json.
//
// FOSSBilling's extension directory accepts only manifest version 1, with no
// other key (https://github.com/FOSSBilling/modules/blob/main/manifest.schema.json).
// That form is the source file, and the module-only ZIP ships it as it is.
//
// FOSSBilling 0.8 does not know version 1: its Extensions page prints the
// author object as "Array" and, with no icon_url, a missing icon. So the ZIP
// installed by hand ships the same facts under the keys 0.8 reads, which later
// releases still accept, with the version limits 0.9 checks.
//
// The limits stop below 0.9 because FOSSBilling's development code moves the
// core classes a module is built on (FOSSBilling\InjectionAwareInterface is
// the first one missing), so this module cannot load there.
import assert from "node:assert/strict";
import Ajv from "ajv/dist/2020.js";

const text = (maxLength) => ({ type: "string", minLength: 1, maxLength });
const url = { type: "string", pattern: "^https?://" };
const object = (required, properties) => ({
  type: "object",
  required,
  additionalProperties: false,
  properties,
});
const validate = new Ajv({ allErrors: true }).compile(
  object(
    [
      "manifest_version",
      "type",
      "id",
      "name",
      "version",
      "description",
      "author",
      "license",
      "requires",
    ],
    {
      manifest_version: { const: 1 },
      type: { const: "module" },
      id: { const: "openreceive" },
      name: text(100),
      version: { type: "string", pattern: "^\\d+\\.\\d+\\.\\d+(-[0-9A-Za-z.-]+)?$" },
      description: text(500),
      author: object(["name"], { name: text(100), url }),
      license: { const: "MIT" },
      homepage_url: url,
      requires: object(["fossbilling", "php"], {
        fossbilling: { type: "string", pattern: "^>=\\d+\\.\\d+\\.\\d+ <\\d+\\.\\d+\\.\\d+$" },
        php: { type: "string", pattern: "^>=\\d+\\.\\d+$" },
      }),
    },
  ),
);

/** Fails unless the extension directory would accept this manifest. */
export function assertDirectoryManifest(manifest) {
  assert(
    validate(manifest),
    `FOSSBilling's extension directory would refuse manifest.json: ${(validate.errors ?? [])
      .map(
        ({ instancePath, message, params }) =>
          `${instancePath || "/"} ${message}${params.additionalProperty ? ` (${params.additionalProperty})` : ""}`,
      )
      .join("; ")}`,
  );
}

/** The same manifest under the keys FOSSBilling 0.8 reads. */
export function manifestForFossbilling08(manifest) {
  return {
    id: manifest.id,
    type: "mod",
    name: manifest.name,
    description: manifest.description,
    icon_url: "icon.svg",
    homepage_url: manifest.homepage_url,
    author: manifest.author.name,
    author_url: manifest.author.url,
    license: manifest.license,
    version: manifest.version,
    minimum_fossbilling_version: manifest.requires.fossbilling.match(/^>=(\S+)/)[1],
    requires: manifest.requires,
  };
}

const DIRECTORY_LIMITS = { bytes: 5 * 1024 ** 2, entries: 500, unpacked: 16 * 1024 ** 2 };

/** Fails unless the archive is within the extension directory's upload limits. */
export function assertDirectoryLimits(archive) {
  for (const [name, limit] of Object.entries(DIRECTORY_LIMITS)) {
    assert(
      archive[name] <= limit,
      `FOSSBilling's extension directory allows ${limit} ${name}; the module ZIP has ${archive[name]}.`,
    );
  }
}

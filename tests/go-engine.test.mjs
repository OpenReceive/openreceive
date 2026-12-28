// What the Go module (packages/go) promises that only the repository can see:
// its tables are the ones every other engine makes, and what an application
// downloads refers to nothing on a maintainer's disk. Its behavior is tested
// in Go (npm run test:go).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { paymentsDdlStatements } from "../packages/js/core/src/payments-ddl.ts";
import { root } from "../tools/shared/root.mjs";

const tracked = execFileSync("git", ["ls-files", "packages/go"], { cwd: root, encoding: "utf8" })
  .split("\n")
  .filter(Boolean);
const read = (file) => readFileSync(path.join(root, file), "utf8");
const words = (sql) => sql.replaceAll(/\s+/g, " ").trim();

for (const dialect of ["sqlite", "postgres", "mysql"]) {
  test(`the Go module's ${dialect} tables are the JavaScript engine's`, () => {
    const statements = read(`packages/go/migrations/${dialect}.sql`)
      .replaceAll(/^--.*$/gm, "")
      .split(/;\s*$/m)
      .map(words)
      .filter(Boolean);
    assert.deepEqual(statements, paymentsDdlStatements({ dialect }).map(words));
  });
}

test("no committed go.mod replaces a module, and no workspace file is committed", () => {
  const modules = tracked.filter((file) => file.endsWith("go.mod"));
  assert.deepEqual(modules, [
    "packages/go/examples/go.mod",
    "packages/go/go.mod",
    "packages/go/integration/go.mod",
  ]);
  for (const file of modules) assert.doesNotMatch(read(file), /^\s*replace\b/m, file);
  assert.deepEqual(
    tracked.filter((file) => /go\.work(\.sum)?$/.test(file)),
    [],
  );
});

test("the library requires no database driver", () => {
  const required = [
    ...read("packages/go/go.mod").matchAll(/^\s*(?:require )?(\S+\.\S+\/\S+) v\S+/gm),
  ];
  assert.ok(required.length > 3);
  for (const [, name] of required) assert.doesNotMatch(name, /sql|pgx|lib\/pq|modernc|gorm/, name);
});

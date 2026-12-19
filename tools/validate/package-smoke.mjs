#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildPackageTarballs,
  localPackageDependency,
  localPackageDirectory,
} from "../package/build-artifacts.mjs";

const root = process.cwd();
const npmTimeoutMs = Number(process.env.OPENRECEIVE_PACKAGE_SMOKE_NPM_TIMEOUT_MS ?? 120_000);
// postcss is only here to parse the shipped stylesheets for the scope pin below.
const localSmokeDependencies = new Set([
  "@getalby/sdk",
  // @openreceive/nuxt's module entry runs in nuxt.config, on @nuxt/kit.
  "@nuxt/kit",
  "commander",
  "postcss",
  "qrcode",
  "react",
  "yaml",
]);

// The wrapper packages (angular/svelte/vue) all `export *` from
// @openreceive/elements/wrapper-shared, so these three strings ARE the wrapper
// surface contract: the binding factories plus the browser factories the
// wrappers re-export under their own names, and — negatively — no element
// factory and none of the deleted `createWrapper*` pass-throughs.
const importChecks = {
  "@openreceive/angular":
    "typeof mod.createWrapperCheckoutBinding === 'function' && typeof mod.createWrapperCheckoutShellBinding === 'function' && typeof mod.createWrapperThemeToggleBinding === 'function' && typeof mod.createCheckoutController === 'function' && typeof mod.createCheckoutShell === 'function' && typeof mod.createThemeModel === 'function' && typeof mod.createStoredThemeModel === 'function' && typeof mod.defineElements === 'function' && typeof mod.validateCheckoutProps === 'function' && mod.createCheckoutElement === undefined && mod.createThemeToggleElement === undefined && mod.createWrapperCheckoutController === undefined && mod.createWrapperCheckoutShell === undefined && mod.createWrapperThemeBinding === undefined && mod.createWrapperStoredThemeBinding === undefined",
  "@openreceive/browser":
    "typeof mod.requestCheckout === 'function' && typeof mod.deriveStatus === 'function' && typeof mod.createLightningUri === 'function' && typeof mod.createQrSvg === 'function' && typeof mod.createQrPngDataUrl === 'function' && typeof mod.copyInvoice === 'function' && typeof mod.createCheckoutController === 'function'",
  "@openreceive/core":
    "typeof mod.reconcilePaymentAttempts === 'function' && typeof mod.isTransactionSettled === 'function'",
  "@openreceive/elements":
    "typeof mod.renderCheckoutHtml === 'function' && typeof mod.renderThemeToggleHtml === 'function' && mod.OPENRECEIVE_THEME_TOGGLE_ELEMENT_TAG_NAME === 'openreceive-theme-toggle'",
  "@openreceive/express":
    "typeof mod.openReceiveExpress === 'function' && typeof mod.createStack === 'function' && typeof mod.HttpError === 'function' && mod.createSqlPayments === undefined && mod.maybeReconcilePayments === undefined",
  "@openreceive/fastify":
    "typeof mod.openReceiveFastify === 'function' && typeof mod.createStack === 'function' && typeof mod.HttpError === 'function' && mod.createSqlPayments === undefined && mod.maybeReconcilePayments === undefined",
  "@openreceive/hono":
    "typeof mod.openReceiveHono === 'function' && typeof mod.sendHostRouteError === 'function' && typeof mod.createStack === 'function' && typeof mod.HttpError === 'function' && mod.createSqlPayments === undefined && mod.maybeReconcilePayments === undefined",
  "@openreceive/http":
    "typeof mod.createHttpHandler === 'function' && typeof mod.HttpError === 'function'",
  "@openreceive/medusa":
    "typeof mod.openReceiveProviderId === 'function' && typeof mod.isOpenReceiveProvider === 'function' && mod.OPENRECEIVE_MEDUSA_ROUTE_PREFIX === '/store/openreceive' && mod.isOpenReceiveProvider(mod.openReceiveProviderId())",
  "@openreceive/next":
    "typeof mod.openReceiveNextHandlers === 'function' && typeof mod.createStack === 'function' && typeof mod.HttpError === 'function' && mod.createSqlPayments === undefined && mod.maybeReconcilePayments === undefined",
  "@openreceive/nuxt":
    "typeof mod.default === 'function' && typeof mod.default.getMeta === 'function'",
  "@openreceive/node":
    "typeof mod.createOpenReceive === 'function' && typeof mod.ServiceError === 'function' && typeof mod.ConfigError === 'function' && typeof mod.createNwcReceiveClient === 'function'",
  "@openreceive/provider-data":
    "typeof mod.getProviderRegistryMetadata === 'function' && typeof mod.providerIconUrl === 'function' && typeof mod.loadPayTutorialImages === 'function' && typeof mod.payTutorialImage === 'function' && mod.providerIconUrl(mod.providerRegistry.providers.strike).startsWith('data:image/webp;base64,') && mod.providerTutorialUrl === undefined && mod.payTutorialUrls === undefined && mod.createAssetBaseUrlResolver === undefined",
  "@openreceive/react":
    "typeof mod.createCheckoutViewModel === 'function' && typeof mod.ThemeScope === 'function' && typeof mod.ThemeToggle === 'function' && typeof mod.PaymentWizard === 'function' && typeof mod.WaitingState === 'function' && typeof mod.useTheme === 'function' && typeof mod.CheckoutProvider === 'function' && typeof mod.useCheckoutContext === 'function' && mod.OpenReceiveThemeToggle === undefined && mod.OpenReceivePaymentWizard === undefined && mod.OpenReceiveWaitingState === undefined && mod.useOpenReceiveTheme === undefined",
  "@openreceive/svelte":
    "typeof mod.createWrapperCheckoutBinding === 'function' && typeof mod.createWrapperCheckoutShellBinding === 'function' && typeof mod.createWrapperThemeToggleBinding === 'function' && typeof mod.createCheckoutController === 'function' && typeof mod.createCheckoutShell === 'function' && typeof mod.createThemeModel === 'function' && typeof mod.createStoredThemeModel === 'function' && typeof mod.defineElements === 'function' && typeof mod.validateCheckoutProps === 'function' && mod.createCheckoutElement === undefined && mod.createThemeToggleElement === undefined && mod.createWrapperCheckoutController === undefined && mod.createWrapperCheckoutShell === undefined && mod.createWrapperThemeBinding === undefined && mod.createWrapperStoredThemeBinding === undefined",
  "@openreceive/testkit": "typeof mod.createTestkitReceiveClient === 'function'",
  "@openreceive/vendure":
    "mod.OPENRECEIVE_VENDURE_HANDLER_CODE === 'openreceive' && mod.OPENRECEIVE_VENDURE_ROUTE_PREFIX === '/openreceive' && mod.parseOrderReference(mod.orderReference({ code: 'ABC', currency: 'usd', due: 1200 })).due === 1200",
  "@openreceive/vue":
    "typeof mod.createWrapperCheckoutBinding === 'function' && typeof mod.createWrapperCheckoutShellBinding === 'function' && typeof mod.createWrapperThemeToggleBinding === 'function' && typeof mod.createCheckoutController === 'function' && typeof mod.createCheckoutShell === 'function' && typeof mod.createThemeModel === 'function' && typeof mod.createStoredThemeModel === 'function' && typeof mod.defineElements === 'function' && typeof mod.validateCheckoutProps === 'function' && mod.createCheckoutElement === undefined && mod.createThemeToggleElement === undefined && mod.createWrapperCheckoutController === undefined && mod.createWrapperCheckoutShell === undefined && mod.createWrapperThemeBinding === undefined && mod.createWrapperStoredThemeBinding === undefined",
};

function writeInstallProject(installDir, tarballs, repoRoot) {
  const dependencies = Object.fromEntries(
    tarballs.map(({ name, tarball }) => [name, `file:${tarball}`]),
  );

  for (const dependency of localSmokeDependencies) {
    dependencies[dependency] ??= localPackageDependency(repoRoot, dependency);
  }

  writeFileSync(
    path.join(installDir, "package.json"),
    JSON.stringify(
      {
        name: "openreceive-package-smoke",
        private: true,
        type: "module",
        dependencies,
      },
      null,
      2,
    ),
  );
}

function packageInstallPath(installDir, packageName) {
  return path.join(installDir, "node_modules", ...packageName.split("/"));
}

function extractPackageTarball(tarball, destination) {
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(destination, { recursive: true });
  execFileSync("tar", ["-xzf", tarball, "-C", destination, "--strip-components=1"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function linkLocalDependency(installDir, packageName, repoRoot) {
  const target = localPackageDirectory(repoRoot, packageName);
  const linkPath = packageInstallPath(installDir, packageName);
  rmSync(linkPath, { recursive: true, force: true });
  mkdirSync(path.dirname(linkPath), { recursive: true });
  symlinkSync(target, linkPath, "dir");
}

function assembleOfflineInstall(installDir, tarballs, repoRoot) {
  mkdirSync(path.join(installDir, "node_modules"), { recursive: true });
  for (const { name, tarball } of tarballs) {
    extractPackageTarball(tarball, packageInstallPath(installDir, name));
  }
  for (const dependency of localSmokeDependencies) {
    linkLocalDependency(installDir, dependency, repoRoot);
  }
}

function writeImportSmoke(installDir, packages) {
  // The openreceive CLI package is bin-only; its check is the bin run below.
  const checks = packages
    .filter(({ manifest }) => manifest.exports !== undefined)
    .map(({ manifest }) => {
      const check = importChecks[manifest.name];
      assert(check !== undefined, `${manifest.name}: missing package smoke import check`);
      return {
        name: manifest.name,
        check,
      };
    });

  writeFileSync(
    path.join(installDir, "smoke.mjs"),
    `import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import postcss from "postcss";
import * as browserHeadless from "@openreceive/browser/headless";
import * as browserMain from "@openreceive/browser";
import providerRegistryJson from "@openreceive/provider-data/registry.json" with { type: "json" };

const checks = ${JSON.stringify(checks, null, 2)};

// ./headless is the one floor under the renderers AND the headless surface:
// the renderer plumbing and the curated engine names are both importable...
assert(
  typeof browserHeadless.createCheckoutController === "function" &&
    typeof browserHeadless.createCheckoutElementAttributes === "function" &&
    typeof browserHeadless.createCheckoutShell === "function" &&
    typeof browserHeadless.createStatusFetcher === "function" &&
    typeof browserHeadless.validateCheckoutProps === "function" &&
    typeof browserHeadless.checkoutElementStyles === "string" &&
    typeof browserHeadless.createCheckoutState === "function" &&
    typeof browserHeadless.createPaymentWizardModel === "function" &&
    typeof browserHeadless.deriveStatus === "function" &&
    typeof browserHeadless.checkoutLabels === "object" &&
    typeof browserHeadless.orClasses === "object",
  "@openreceive/browser/headless: renderer plumbing and the headless engine surface must be importable"
);
// ...and package-private engine names are not. CheckoutWatcher,
// refreshCheckoutState and readJsonResponse are engine internals: no wrapper,
// example or doc names them, on either entry point.
assert(
  browserHeadless.CheckoutWatcher === undefined &&
    browserHeadless.refreshCheckoutState === undefined &&
    browserHeadless.readJsonResponse === undefined,
  "@openreceive/browser/headless: package-private engine names must stay off the subpath"
);
assert(
  browserMain.readJsonResponse === undefined,
  "@openreceive/browser: readJsonResponse is an engine internal, not a public export"
);
assert(
  browserHeadless.paymentIconUrls.lightning.startsWith("data:image/svg+xml,") &&
    browserHeadless.paymentIconUrls.btc.startsWith("data:image/svg+xml,") &&
    browserHeadless.paymentIconSvgs.btc.startsWith("<svg") &&
    browserHeadless.paymentIconPaths === undefined &&
    browserHeadless.createAssetBaseUrlResolver === undefined,
  "@openreceive/browser/headless: payment icons must be compiled in (data: URIs + inline markup)"
);

const coreRoot = await import("@openreceive/core");
const scopedContracts = await import("@openreceive/core/contracts");
const scopedSwapAddress = await import("@openreceive/core/swap-address");
assert.equal(
  coreRoot.OPENRECEIVE_ERROR_CODES,
  undefined,
  "@openreceive/core: generated contracts must only be exported from the contracts subpath"
);
assert(
  Array.isArray(scopedContracts.OPENRECEIVE_ERROR_CODES),
  "@openreceive/core/contracts: generated contracts must be importable"
);
assert.equal(
  typeof scopedSwapAddress.isValidSwapAddressForPayInAsset,
  "function",
  "@openreceive/core/swap-address: address validation must be importable"
);


for (const item of checks) {
  const mod = await import(item.name);
  const packagePath = \`node_modules/\${item.name}/package.json\`;
  const manifest = JSON.parse(readFileSync(packagePath, "utf8"));
  assert(
    !JSON.stringify(manifest.exports).includes("./src/"),
    \`\${item.name}: packed exports must not point at raw source files\`
  );
  assert(
    JSON.stringify(manifest.exports).includes("./dist/"),
    \`\${item.name}: packed exports must point at dist artifacts\`
  );
  assert(
    typeof manifest.types === "string" && existsSync(\`node_modules/\${item.name}/\${manifest.types}\`),
    \`\${item.name}: root TypeScript declaration must be packaged\`
  );
  assert(
    Function("mod", \`return \${item.check};\`)(mod),
    \`\${item.name}: import check failed\`
  );
}

const browserStylesPath = "node_modules/@openreceive/browser/dist/styles.css";
assert(existsSync(browserStylesPath), "@openreceive/browser: styles.css export must be packaged");
assert(
  readFileSync(browserStylesPath, "utf8").includes(".btn") &&
    readFileSync(browserStylesPath, "utf8").includes("--color-base-100"),
  "@openreceive/browser: styles.css must contain daisyUI checkout styles"
);
// elements/react ship self-contained compiled sheets (usable from a plain
// <link>); the SFC wrappers stay bundler-consumed @import forwarders.
for (const packageName of ["elements", "react"]) {
  const stylesPath = \`node_modules/@openreceive/\${packageName}/dist/styles.css\`;
  assert(existsSync(stylesPath), \`@openreceive/\${packageName}: styles.css export must be packaged\`);
  const compiled = readFileSync(stylesPath, "utf8");
  assert(
    compiled.includes("Generated by tools/package/build-browser-css.mjs") &&
      compiled.includes(".btn") &&
      !compiled.includes('@import "@openreceive/browser/styles.css"'),
    \`@openreceive/\${packageName}: styles.css must be the self-contained compiled sheet\`
  );
}
// The no-bundler checkout ships inside the elements tarball, at the path the
// docs and the ./standalone/* export promise. elements' build ends with the
// standalone step because its own \`tsup --clean\` empties dist/ first.
{
  const standaloneDir = "node_modules/@openreceive/elements/dist/standalone";
  for (const file of ["openreceive-checkout.js", "openreceive-checkout.js.map", "openreceive-checkout.css", "MANIFEST.json"]) {
    assert(existsSync(\`\${standaloneDir}/\${file}\`), \`@openreceive/elements: dist/standalone/\${file} must be packaged\`);
  }
  assert(
    import.meta.resolve("@openreceive/elements/standalone/openreceive-checkout.js").endsWith(
      "/@openreceive/elements/dist/standalone/openreceive-checkout.js",
    ),
    "@openreceive/elements: the ./standalone/* export must resolve to the packaged file"
  );
  assert.equal(
    JSON.parse(readFileSync(\`\${standaloneDir}/MANIFEST.json\`, "utf8")).version,
    JSON.parse(readFileSync("node_modules/@openreceive/elements/package.json", "utf8")).version,
    "@openreceive/elements: the packaged standalone build must be this version's"
  );
}
// The shipped FILE sheets are inert outside OpenReceive-rendered subtrees:
// every selector of every rule, under every @layer/@media/@supports, carries
// the data-openreceive-root scope (tools/package/scope-styles.mjs). Loading
// one into a host page must restyle nothing the library did not render.
for (const packageName of ["browser", "elements", "react"]) {
  const stylesPath = \`node_modules/@openreceive/\${packageName}/dist/styles.css\`;
  const unscoped = [];
  postcss.parse(readFileSync(stylesPath, "utf8")).walkRules((rule) => {
    for (let node = rule.parent; node && node.type !== "root"; node = node.parent) {
      if (node.type === "atrule" && /keyframes$/i.test(node.name)) return;
    }
    for (const selector of rule.selectors) {
      if (!selector.includes("data-openreceive-")) unscoped.push(selector);
    }
  });
  assert.deepEqual(
    unscoped,
    [],
    \`@openreceive/\${packageName}: styles.css must be scoped to [data-openreceive-root]\`
  );
}
// ...while the copy the custom elements inject into their shadow roots keeps
// the unscoped preflight: there the shadow boundary is the scope.
assert(
  readdirSync("node_modules/@openreceive/browser/dist")
    .filter((name) => name.endsWith(".js"))
    .some((name) =>
      readFileSync(\`node_modules/@openreceive/browser/dist/\${name}\`, "utf8").includes(
        "*,:after,:before,::backdrop"
      )
    ),
  "@openreceive/browser: the shadow-DOM compile must keep the unscoped preflight"
);
for (const packageName of ["vue", "svelte", "angular"]) {
  const stylesPath = \`node_modules/@openreceive/\${packageName}/dist/styles.css\`;
  assert(existsSync(stylesPath), \`@openreceive/\${packageName}: styles.css export must be packaged\`);
  assert(
    readFileSync(stylesPath, "utf8").includes("@openreceive/browser/styles.css"),
    \`@openreceive/\${packageName}: styles.css must import the shared browser styles\`
  );
}
// Everything the checkout draws ships inside the JavaScript: no package
// carries a dist/assets tree, and nothing exports one.
for (const item of checks) {
  assert(
    !existsSync(\`node_modules/\${item.name}/dist/assets\`),
    \`\${item.name}: must not ship a dist/assets directory\`
  );
  assert(
    !JSON.stringify(JSON.parse(readFileSync(\`node_modules/\${item.name}/package.json\`, "utf8")).exports).includes("./assets/"),
    \`\${item.name}: must not export an ./assets/ subpath\`
  );
}
assert.equal(
  providerRegistryJson.schema_version,
  "4.0.0",
  "@openreceive/provider-data/registry.json: raw registry JSON must be importable"
);
assert(
  existsSync("node_modules/@openreceive/provider-data/dist/openreceive-providers.v4.json"),
  "@openreceive/provider-data: raw registry JSON must be packaged"
);
// The wallet logos are in provider-data's main bundle; the pay tutorials are a
// separate lazy chunk that index.js reaches only through a dynamic import().
{
  const providerDist = "node_modules/@openreceive/provider-data/dist";
  const index = readFileSync(\`\${providerDist}/index.js\`, "utf8");
  assert(
    index.includes('"assets/provider-icons/strike.webp": "data:image/webp;base64,'),
    "@openreceive/provider-data: wallet logos must be inlined in dist/index.js"
  );
  assert(
    !index.includes("assets/pay_tutorials/kraken-4.webp") && /import\\("\\.\\/[^"]+\\.js"\\)/.test(index),
    "@openreceive/provider-data: dist/index.js must reach the pay tutorials only through a dynamic import()"
  );
  const chunk = readdirSync(providerDist).find(
    (name) => name !== "index.js" && name.endsWith(".js") &&
      readFileSync(\`\${providerDist}/\${name}\`, "utf8").includes('"assets/pay_tutorials/kraken-4.webp": "data:image/webp;base64,')
  );
  assert(chunk !== undefined, "@openreceive/provider-data: the pay tutorials must ship as a separate lazy chunk");
  const providerData = await import("@openreceive/provider-data");
  await providerData.loadPayTutorialImages();
  assert(
    providerData.payTutorialImage(providerData.providerRegistry.providers.kraken.tutorials[3].path)?.startsWith("data:image/webp;base64,"),
    "@openreceive/provider-data: payTutorialImage must answer after loadPayTutorialImages"
  );
}
// The Vue component ships compiled (tools/package/compile-vue-sfc.mjs): the
// ./checkout.vue export is plain JavaScript with runtime props, so no shop's
// build resolves the imported prop type, and no shop needs TypeScript for it.
{
  const vueManifest = JSON.parse(readFileSync("node_modules/@openreceive/vue/package.json", "utf8"));
  const checkoutExport = vueManifest.exports["./checkout.vue"];
  assert.equal(
    checkoutExport.default,
    "./dist/Checkout.js",
    "@openreceive/vue: ./checkout.vue must export the compiled checkout component"
  );
  assert(
    existsSync("node_modules/@openreceive/vue/" + checkoutExport.types),
    "@openreceive/vue: checkout Vue component typings must be packaged"
  );
  const compiled = readFileSync("node_modules/@openreceive/vue/dist/Checkout.js", "utf8");
  assert(
    !/defineProps\\s*</.test(compiled) && /\\bprops: \\{/.test(compiled),
    "@openreceive/vue: the shipped component must declare runtime props, not a prop type"
  );
  assert(
    !existsSync("node_modules/@openreceive/vue/dist/Checkout.vue"),
    "@openreceive/vue: the raw SFC must not ship, nothing exports it"
  );
  assert(
    vueManifest.peerDependencies?.typescript === undefined,
    "@openreceive/vue: a shop needs no TypeScript for the component"
  );
}
assert(
  existsSync("node_modules/@openreceive/svelte/dist/Checkout.svelte"),
  "@openreceive/svelte: checkout Svelte component must be packaged"
);
assert(
  existsSync("node_modules/@openreceive/svelte/dist/Checkout.svelte.d.ts"),
  "@openreceive/svelte: checkout Svelte component typings must be packaged"
);
const angularComponentFesmPath =
  "node_modules/@openreceive/angular/dist/fesm2022/openreceive-angular-checkout-component.mjs";
assert(
  existsSync(angularComponentFesmPath),
  "@openreceive/angular: compiled checkout Angular component must be packaged"
);
const angularComponentFesm = readFileSync(angularComponentFesmPath, "utf8");
assert(
  angularComponentFesm.includes("ɵɵngDeclareComponent"),
  "@openreceive/angular: checkout component must ship partial-Ivy declarations for AOT linking"
);
assert(
  !angularComponentFesm.includes("@angular/compiler"),
  "@openreceive/angular: checkout component must not require @angular/compiler at runtime"
);
assert(
  existsSync(
    "node_modules/@openreceive/angular/dist/types/openreceive-angular-checkout-component.d.ts",
  ),
  "@openreceive/angular: checkout component typings must be packaged"
);
// The Nuxt app's server/openreceive.ts imports the server subpath, which
// must load without @nuxt/kit: the build tools stay out of the server bundle.
const nuxtServer = await import("@openreceive/nuxt/server");
assert(
  typeof nuxtServer.defineOpenReceive === "function" &&
    typeof nuxtServer.createStack === "function" &&
    readFileSync("node_modules/@openreceive/nuxt/dist/server.js", "utf8").includes("@nuxt/kit") === false,
  "@openreceive/nuxt/server: defineOpenReceive must load without @nuxt/kit"
);
assert(
  JSON.parse(readFileSync("node_modules/@openreceive/nuxt/dist/module.json", "utf8")).docs ===
    "https://openreceive.org/integrations/nuxt",
  "@openreceive/nuxt: dist/module.json must ship, with the docs link the Nuxt modules directory reads"
);
// One bin owner: only @openreceive/node ships the openreceive bin (the
// umbrella hard-depends on it, so the CLI is always installed either way).
const nodeCliPath = "node_modules/@openreceive/node/bin/openreceive.mjs";
const nodeCli = await import("@openreceive/node/cli");
assert(
  typeof nodeCli.runCli === "function",
  "@openreceive/node/cli: CLI runner must be importable from the CLI subpath"
);
assert(existsSync(nodeCliPath), "@openreceive/node: CLI bin must be packaged");
assert(
  execFileSync(process.execPath, [nodeCliPath, "help"], { encoding: "utf8" }).includes("Usage: openreceive"),
  "@openreceive/node: CLI bin must run help"
);
// The umbrella ships the command so installing it provides the CLI under
// package managers that never hoist a transitive dependency's bin (pnpm, Yarn
// PnP). It must stay a forwarder: a second CLI IMPLEMENTATION would drift.
const umbrellaCliPath = "node_modules/openreceive/bin/openreceive.mjs";
assert(existsSync(umbrellaCliPath), "openreceive: the umbrella must package its CLI bin");
const umbrellaCli = readFileSync(umbrellaCliPath, "utf8");
assert(
  umbrellaCli.includes('"@openreceive/node/cli"') && !umbrellaCli.includes("runCli"),
  "openreceive: the umbrella bin must execute the @openreceive/node CLI, not carry a copy of it"
);
assert(
  execFileSync(process.execPath, [umbrellaCliPath, "help"], { encoding: "utf8" }).includes("Usage: openreceive"),
  "openreceive: the umbrella CLI bin must run help"
);
assert(
  execFileSync(process.execPath, [nodeCliPath, "help"], { encoding: "utf8" }).includes("doctor"),
  "openreceive CLI must advertise doctor"
);
assert(
  execFileSync(process.execPath, [nodeCliPath, "help"], { encoding: "utf8" }).includes(
    "scaffold payments",
  ),
  "openreceive: CLI bin must advertise scaffold payments"
);
// \`doctor --db\` from the PUBLISHED bundle: tsup once rewrote node:sqlite to a
// bare "sqlite" import, which only the bundle (not the source tests) could show.
{
  const { paymentsSchemaSql } = await import("@openreceive/http");
  const dbPath = path.resolve("doctor.sqlite");
  const database = new DatabaseSync(dbPath);
  database.exec(paymentsSchemaSql("sqlite"));
  database.close();
  const nwc = \`nostr+walletconnect://\${"a".repeat(64)}?relay=wss%3A%2F%2Frelay.example.com&secret=\${"b".repeat(64)}\`;
  assert.match(
    execFileSync(process.execPath, [nodeCliPath, "doctor", "--offline", "--db", dbPath], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, NWC_URI: nwc },
    }),
    /database: openreceive_payments and openreceive_meta present/,
    "openreceive: the packaged doctor --db must read a migrated SQLite file"
  );
}
// The bin once loaded .env into process.env before doctor ran, so doctor used
// the file but reported "env files: none used", and .env beat .env.local.
{
  const envDir = path.resolve("doctor-env");
  mkdirSync(envDir, { recursive: true });
  const nwc = \`nostr+walletconnect://\${"a".repeat(64)}?relay=wss%3A%2F%2Frelay.example.com&secret=\${"b".repeat(64)}\`;
  writeFileSync(path.join(envDir, ".env"), \`NWC_URI=\${nwc}\\n\`);
  const out = execFileSync(process.execPath, [path.resolve(nodeCliPath), "doctor", "--offline"], {
    cwd: envDir,
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  assert.match(out, /env files: \\.env\\n/, "openreceive: the packaged doctor must name the .env it read");
  assert.match(out, /NWC_URI: present-redacted/, "openreceive: the packaged doctor must read NWC_URI from .env");
}

console.log(\`Imported \${checks.length} OpenReceive package tarballs.\`);
`,
  );
}

function runImportSmoke(installDir) {
  return execFileSync(process.execPath, ["smoke.mjs"], {
    cwd: installDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function smokePackageTarballs(result, repoRoot = root) {
  const installDir = path.join(result.workspace.baseDir, "install");
  rmSync(installDir, { recursive: true, force: true });
  mkdirSync(installDir, { recursive: true });
  writeInstallProject(installDir, result.tarballs, repoRoot);
  console.error("assembling offline package smoke project");
  assembleOfflineInstall(installDir, result.tarballs, repoRoot);
  writeImportSmoke(installDir, result.packages);
  console.error("running package import smoke");
  process.stdout.write(runImportSmoke(installDir));
  console.log(`Package smoke passed for ${result.packages.length} package(s).`);
}

async function main() {
  let workspace;
  try {
    const result = await buildPackageTarballs({ root, npmTimeoutMs });
    workspace = result.workspace;
    smokePackageTarballs(result);
  } finally {
    if (workspace?.temporary && process.env.OPENRECEIVE_KEEP_PACKAGE_SMOKE !== "1") {
      rmSync(workspace.baseDir, { recursive: true, force: true });
    } else if (workspace !== undefined) {
      console.error(`package smoke workspace kept at ${workspace.baseDir}`);
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

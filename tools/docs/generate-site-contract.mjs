#!/usr/bin/env node

// Writes docs/site-contract.json: the single file the openreceive.org repo
// reads to know everything it must publish for a given OpenReceive release.
//
// The site and the library ship from different repositories, so the coupling
// between them is a list of URLs. The agent directions hard-code that list —
// they tell an integrator's coding agent to fetch
// https://openreceive.org/guides/storage — and a paste that names a page the
// site does not serve is worse than no link at all, because the agent has no
// way to tell a 404 from a network failure and will invent the API instead.
//
// So the contract is generated from docs/manifest.json rather than maintained
// by hand on either side: every public doc becomes a route, the agent-direction
// payloads are listed with the bytes the copy button will serve, the pages the
// site owns are named, and the contributor docs are listed as never-publish.
// `tools/docs/generate-agent-directions.mjs` enforces the other half — no
// direction may link outside this contract.
//
// `--check` fails the gate when the committed contract is stale.

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { OPENRECEIVE_DEMOS } from "../shared/demo-catalog.mjs";
import {
  AGENT_PAYLOAD_PATHS,
  agentFullPath,
  markdownTwin,
  PLATFORM_INDEX_PATH,
  PLATFORM_PATHS,
  SITE_OWNED_PATHS,
  SITE_REDIRECTS,
} from "./site-paths.mjs";

const root = process.cwd();
const check = process.argv.includes("--check");
const TARGET = "docs/site-contract.json";

// Paths the site serves from a source in this repo under a name that is not
// /guides/<slug>. The site has published /api_docs since before the manifest
// existed, and the directions link to it.
const ALIASES = [{ path: "/api_docs", slug: "api-reference", kind: "api-docs" }];

const AGENT_PAYLOADS = [
  {
    path: "/agent-directions/woocommerce.md",
    source: "docs/agents/woocommerce.md",
    stack: "woocommerce",
  },
  {
    path: "/agent-directions/edd.md",
    source: "docs/agents/edd.md",
    stack: "edd",
  },
  { path: "/agent-directions/node.md", source: "docs/agents/node.md", stack: "node" },
  { path: "/agent-directions/fastify.md", source: "docs/agents/fastify.md", stack: "fastify" },
  { path: "/agent-directions/hono.md", source: "docs/agents/hono.md", stack: "hono" },
  { path: "/agent-directions/next.md", source: "docs/agents/next.md", stack: "next" },
  { path: "/agent-directions/nestjs.md", source: "docs/agents/nestjs.md", stack: "nestjs" },
  { path: "/agent-directions/fastapi.md", source: "docs/agents/fastapi.md", stack: "fastapi" },
  { path: "/agent-directions/django.md", source: "docs/agents/django.md", stack: "django" },
  { path: "/agent-directions/flask.md", source: "docs/agents/flask.md", stack: "flask" },
  { path: "/agent-directions/rails.md", source: "docs/agents/rails.md", stack: "rails" },
  { path: "/agent-directions/php.md", source: "docs/agents/php.md", stack: "php" },
  { path: "/agent-directions/laravel.md", source: "docs/agents/laravel.md", stack: "laravel" },
  { path: "/agent-directions/symfony.md", source: "docs/agents/symfony.md", stack: "symfony" },
  {
    path: "/agent-directions/aspnetcore.md",
    source: "docs/agents/aspnetcore.md",
    stack: "aspnetcore",
  },
  { path: "/agent-directions/go.md", source: "docs/agents/go.md", stack: "go" },
  { path: "/agent-directions/btcpay.md", source: "docs/agents/btcpay.md", stack: "btcpay" },
  {
    path: "/agent-directions/paymenter.md",
    source: "docs/agents/paymenter.md",
    stack: "paymenter",
  },
  {
    path: "/agent-directions/fossbilling.md",
    source: "docs/agents/fossbilling.md",
    stack: "fossbilling",
  },
  {
    path: "/agent-directions/prestashop.md",
    source: "docs/agents/prestashop.md",
    stack: "prestashop",
  },
  {
    path: "/agent-directions/thirtybees.md",
    source: "docs/agents/thirtybees.md",
    stack: "thirtybees",
  },
  {
    path: "/agent-directions/litecart.md",
    source: "docs/agents/litecart.md",
    stack: "litecart",
  },
  {
    path: "/agent-directions/hikashop.md",
    source: "docs/agents/hikashop.md",
    stack: "hikashop",
  },
  {
    path: "/agent-directions/grav.md",
    source: "docs/agents/grav.md",
    stack: "grav",
  },
  {
    path: "/agent-directions/shopware.md",
    source: "docs/agents/shopware.md",
    stack: "shopware",
  },
  {
    path: "/agent-directions/nopcommerce.md",
    source: "docs/agents/nopcommerce.md",
    stack: "nopcommerce",
  },
  {
    path: "/agent-directions/magento.md",
    source: "docs/agents/magento.md",
    stack: "magento",
  },
  {
    path: "/agent-directions/sylius.md",
    source: "docs/agents/sylius.md",
    stack: "sylius",
  },
  {
    path: "/agent-directions/odoo.md",
    source: "docs/agents/odoo.md",
    stack: "odoo",
  },
  {
    path: "/agent-directions/medusa.md",
    source: "docs/agents/medusa.md",
    stack: "medusa",
  },
  {
    path: "/agent-directions/vendure.md",
    source: "docs/agents/vendure.md",
    stack: "vendure",
  },
  { path: "/agent-directions/lovable.md", source: "docs/agents/lovable.md", stack: "lovable" },
  {
    path: "/agent-directions/sveltekit.md",
    source: "docs/agents/sveltekit.md",
    stack: "sveltekit",
  },
  { path: "/agent-directions/nuxt.md", source: "docs/agents/nuxt.md", stack: "nuxt" },
  { path: "/agent-directions/astro.md", source: "docs/agents/astro.md", stack: "astro" },
  {
    path: "/agent-directions/react-router.md",
    source: "docs/agents/react-router.md",
    stack: "react-router",
  },
  {
    path: "/agent-directions/tanstack-start.md",
    source: "docs/agents/tanstack-start.md",
    stack: "tanstack-start",
  },
  { path: "/agent-directions/mobile.md", source: "docs/agents/mobile.md", stack: "mobile" },
  { path: "/agent-directions/bolt.md", source: "docs/agents/bolt.md", stack: "bolt" },
  {
    path: "/agent-directions/vercel-functions.md",
    source: "docs/agents/vercel-functions.md",
    stack: "vercel-functions",
  },
];

// Pages served under agent-discovery paths: site-owned names whose content is
// nonetheless a markdown source here. Rendered and twinned like a guide, but
// sourced outside docs/guides so they join neither the guides index nor the
// payload reading-list gate.
const AGENT_PAGES = [
  {
    path: "/agents",
    source: "docs/site/agents.md",
    kind: "agents-page",
    slug: "agents",
    title: "Using OpenReceive with coding agents",
    category: "agents",
  },
];

// The BTCPay Server home (contract v4): the plugin README, rendered as a page
// and twinned like a guide. A BTCPay merchant lands here, so it is sourced
// from the README the plugin ships with rather than a second copy under docs/;
// the screenshots it embeds become the contract's `assets[]`.
const PLUGIN_PAGES = [
  {
    path: "/wordpress",
    source: "packages/php/wordpress/README.md",
    kind: "plugin-readme",
    slug: "wordpress",
    title: "OpenReceive for WordPress + WooCommerce",
    category: "woocommerce",
    video: null,
  },
  {
    path: "/btcpay",
    source: "packages/dotnet/BTCPayServer.Plugins.OpenReceive/README.md",
    kind: "plugin-readme",
    slug: "btcpay",
    title: "OpenReceive for BTCPay Server",
    category: "btcpay",
    // The demo video, played inline at the top of the page. GitHub renders a
    // README video only from an upload through github.com, so the README
    // carries that attachment URL and the site plays this copy instead.
    video: {
      source: "docs/assets/btcpayserver/basic-btcpayserver-demo-compressed.mp4",
      poster: "docs/assets/btcpayserver/basic-btcpayserver-demo-poster.webp",
    },
  },
];

// Images a published source embeds. Served verbatim at /assets/<path under
// docs/assets/>, so the renderer maps an <img src> (relative to the source
// file) to that URL. Collected from the source rather than listed by hand, so
// a screenshot added to the README cannot ship without its file — and a file
// outside docs/assets/ fails the build, because the site serves only that tree.
const ASSETS_ROOT = "docs/assets/";
const ASSET_TYPES = {
  ".webp": "image/webp",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".mp4": "video/mp4",
};
const assetPath = (file) => `/assets/${file.slice(ASSETS_ROOT.length)}`;
// A README a registry publishes must link by full URL (check:release), so it
// names a file of this repository by its raw GitHub address. Under
// docs/assets/ that is the same file as the relative form: the site serves it.
const REPOSITORY_RAW = "https://raw.githubusercontent.com/OpenReceive/openreceive/master/";
const isRepositoryAsset = (ref) => ref.startsWith(`${REPOSITORY_RAW}${ASSETS_ROOT}`);
function embeddedAssets(page) {
  const markdown = readFileSync(path.join(root, page.source), "utf8");
  // Embedded media must live under docs/assets/; a link (an <a href> or a
  // markdown link) is an asset only when it points there — GitHub plays a
  // linked .mp4 in place, which is how the README shows its demo video.
  const embedded = [
    ...[...markdown.matchAll(/<(?:img|video|source)\b[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]),
    ...[...markdown.matchAll(/!\[[^\]]*\]\(([^)\s]+)/g)].map((m) => m[1]),
  ];
  const linked = [
    ...[...markdown.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)].map((m) => m[1]),
    ...[...markdown.matchAll(/(?<!!)\[[^\]]*\]\(([^)\s]+)/g)].map((m) => m[1]),
  ];
  const resolve = (ref) =>
    isRepositoryAsset(ref)
      ? path.normalize(ref.slice(REPOSITORY_RAW.length))
      : path.normalize(path.join(path.dirname(page.source), ref));
  const isRemote = (ref) =>
    !isRepositoryAsset(ref) && (/^(https?:)?\/\//.test(ref) || ref.startsWith("#"));
  const refs = [
    ...embedded.filter((ref) => !isRemote(ref)),
    ...linked.filter((ref) => !isRemote(ref) && resolve(ref).startsWith(ASSETS_ROOT)),
  ];
  const assets = new Map();
  for (const ref of refs) {
    const file = resolve(ref);
    if (!file.startsWith(ASSETS_ROOT)) {
      throw new Error(
        `${TARGET}: ${page.source} embeds ${ref}, which resolves outside ${ASSETS_ROOT}; the site serves only that tree.`,
      );
    }
    const content_type = ASSET_TYPES[path.extname(file).toLowerCase()];
    if (!content_type)
      throw new Error(`${TARGET}: ${page.source} embeds ${ref}, an unknown asset type.`);
    const urlPath = assetPath(file);
    if (!assets.has(urlPath)) {
      assets.set(urlPath, {
        path: urlPath,
        source: file,
        content_type,
        bytes: statSync(path.join(root, file)).size,
        referenced_by: [page.path],
      });
    }
  }
  return [...assets.values()];
}

// Verbatim artifacts for machine discovery: serve `source`'s bytes at `path`
// with `content_type`, unrendered. /llms.txt is generated from the manifest by
// tools/docs/generate-llms-txt.mjs; /openapi.yaml is the normative HTTP
// contract, published as the exact repo file so the two can never drift.
const AGENT_ARTIFACTS = [
  {
    path: "/llms.txt",
    source: "docs/site/llms.txt",
    content_type: "text/markdown; charset=utf-8",
    kind: "llms-index",
  },
  {
    path: "/openapi.yaml",
    source: "spec/openapi/openreceive-http.v1.yaml",
    content_type: "application/yaml; charset=utf-8",
    kind: "openapi",
  },
];

// The framework table (contract v5): one row per landing page the site
// renders at /integrations/<id>. Generated here rather than hand-maintained on
// the site so that a demo, quickstart or payload that goes missing fails THIS
// build, not the site's. Everything derivable is derived — the demo directory
// and port from tools/shared/demo-catalog.mjs, the quickstart title from the
// manifest — and every reference is gated below: the quickstart must be a
// public doc, the agent stack a payload, the example path a directory on
// disk, and the video null, an absolute URL, or an assets[] entry.
//
// Since contract v9 each row also says what kind of integration it is, so a
// page never presents guide-only support as a package:
//   package     an OpenReceive adapter for this framework, from its registry
//   plugin      a store plugin, from the store's plugin directory
//   guide       a quickstart and agent directions over another row's package
//   recipe      a recipe page of code to copy, with no example app; since
//               v10 it may have agent directions that inline the recipe
//   via-btcpay  a store that takes payments through BTCPay Server and its plugin
// and carries a capability record for the page's "How it runs" list.
// `runtime` and `databases` are what CI and the agent trials (or, for a
// recipe, the check the recipe describes) ran it on; `requires` is the floor.
const GITHUB_TREE = "https://github.com/OpenReceive/openreceive/tree/master";
const INTEGRATION_TYPES = ["package", "plugin", "guide", "recipe", "via-btcpay"];
const CAPABILITY_FIELDS = ["runtime", "databases", "secrets", "refunds", "mobile"];
// Every server-side row says the same about secrets, refunds and mobile apps.
const SERVER_CAPABILITIES = {
  secrets:
    "NWC_URI, and LSC_URI_PRIMARY for swaps, in the server's environment or .env file, never in browser code",
  refunds:
    "Refund a settled Lightning payment from your own wallet: the wallet code is receive-only. A swap deposit that never converted goes back to the payer through the checkout's refund form.",
  mobile:
    "No app SDK. A mobile app opens your checkout page in a browser tab, which the app stores allow for physical goods and real-world services; digital goods need a link-out program.",
};
const STORE_MOBILE =
  "No app SDK. Payers pay on the store's web checkout, and an app that opens it follows the same app store rules as any web checkout.";
const NODE_CAPABILITIES = {
  runtime: "Node 22",
  databases: "PostgreSQL, directly or through a transaction pooler, MySQL 8, MariaDB 11 and SQLite",
  ...SERVER_CAPABILITIES,
};
const PYTHON_CAPABILITIES = {
  runtime: "Python 3.10 to 3.13",
  databases: "PostgreSQL, directly or through a transaction pooler, MySQL 8 and SQLite",
  ...SERVER_CAPABILITIES,
};
const PHP_CAPABILITIES = {
  runtime: "PHP 8.2 to 8.4",
  databases: "PostgreSQL, MySQL 8 and SQLite",
  ...SERVER_CAPABILITIES,
};
// The four recipes checked together on 2026-10-13 (docs/recipes/*.md say how).
const RECIPE_CAPABILITIES = {
  databases: "PostgreSQL",
  ...SERVER_CAPABILITIES,
};
const FRAMEWORKS = [
  {
    id: "woocommerce",
    label: "WordPress + WooCommerce",
    type: "plugin",
    family: "php",
    quickstart_slug: "quickstart-woocommerce",
    agent_stack: "woocommerce",
    adapter_package: "openreceive/wordpress",
    install: "wp plugin install openreceive --activate",
    requires: "WordPress ≥ 6.6, WooCommerce ≥ 9, PHP ≥ 8.2, GMP and sodium",
    demo: "wordpress",
    video: null,
    shared_checkout_demo: false,
    capabilities: {
      runtime: "WordPress 7.1 with WooCommerce, on PHP 8.2",
      databases: "MySQL 8, WordPress's own database",
      secrets:
        "The plugin's settings, encrypted with keys derived from WordPress's auth keys, or OPENRECEIVE_NWC_URI in wp-config.php",
      refunds:
        "Refund a settled Lightning payment from your own wallet: the wallet code is receive-only. A payer reclaims a swap deposit that never converted from the order's pay link.",
      mobile: STORE_MOBILE,
    },
  },
  // Easy Digital Downloads, in the same WordPress.org plugin as WooCommerce.
  {
    id: "easy-digital-downloads",
    label: "WordPress + Easy Digital Downloads",
    type: "plugin",
    family: "php",
    quickstart_slug: "quickstart-edd",
    agent_stack: "edd",
    adapter_package: "openreceive/wordpress",
    install: "wp plugin install openreceive --activate",
    requires: "WordPress ≥ 6.6, Easy Digital Downloads ≥ 3, PHP ≥ 8.2, GMP and sodium",
    demo: null,
    example_path: "packages/php/wordpress",
    video: null,
    shared_checkout_demo: false,
    capabilities: {
      runtime: "WordPress 7.1 with Easy Digital Downloads 3.7, on PHP 8.2",
      databases: "MySQL 8, WordPress's own database",
      secrets:
        "The plugin's settings, encrypted with keys derived from WordPress's auth keys, or OPENRECEIVE_NWC_URI in wp-config.php",
      refunds:
        "Refund a settled Lightning payment from your own wallet: the wallet code is receive-only. A customer reclaims a swap deposit that never converted from the order's purchase confirmation page.",
      mobile: STORE_MOBILE,
    },
  },
  {
    id: "express",
    label: "Express",
    type: "package",
    family: "node",
    quickstart_slug: "quickstart-node",
    agent_stack: "node",
    adapter_package: "@openreceive/express",
    install: "npm install @openreceive/express @openreceive/react",
    requires: "Node ≥ 22",
    demo: "node-express",
    video: null,
    shared_checkout_demo: true,
    capabilities: NODE_CAPABILITIES,
  },
  {
    id: "fastify",
    label: "Fastify",
    type: "package",
    family: "node",
    quickstart_slug: "quickstart-fastify",
    agent_stack: "fastify",
    adapter_package: "@openreceive/fastify",
    install: "npm install @openreceive/fastify @openreceive/react",
    requires: "Node ≥ 22",
    demo: "fastify",
    video: null,
    shared_checkout_demo: true,
    capabilities: NODE_CAPABILITIES,
  },
  {
    id: "hono",
    label: "Hono",
    type: "package",
    family: "node",
    quickstart_slug: "quickstart-hono",
    agent_stack: "hono",
    adapter_package: "@openreceive/hono",
    install: "npm install @openreceive/hono @openreceive/react",
    requires: "Hono ≥ 4.6, on Node ≥ 22 or Cloudflare Workers",
    demo: null,
    example_path: "examples/hono-starter",
    video: null,
    shared_checkout_demo: true,
    capabilities: {
      ...NODE_CAPABILITIES,
      runtime:
        "Node 22 with Hono 4.6 to 5 in tests/hono.test.mjs, and Cloudflare Workers (workerd) in the js-workers lane",
    },
  },
  {
    id: "nextjs",
    label: "Next.js",
    type: "package",
    family: "node",
    quickstart_slug: "quickstart-next",
    agent_stack: "next",
    adapter_package: "@openreceive/next",
    install: "npm install @openreceive/next @openreceive/react",
    requires: "Node ≥ 22, Next.js ≥ 15 (App Router)",
    demo: "nextjs",
    video: null,
    shared_checkout_demo: true,
    capabilities: NODE_CAPABILITIES,
  },
  // NestJS mounts the Express adapter in main.ts. It has no Buy a Button demo:
  // its example is the one-product starter.
  {
    id: "nestjs",
    label: "NestJS",
    type: "guide",
    family: "node",
    quickstart_slug: "quickstart-nestjs",
    agent_stack: "nestjs",
    adapter_package: "@openreceive/express",
    install: "npm install @openreceive/express @openreceive/http @openreceive/react",
    requires: "Node ≥ 22, NestJS ≥ 10 on the Express platform",
    demo: null,
    example_path: "examples/nestjs-starter",
    video: null,
    shared_checkout_demo: true,
    capabilities: NODE_CAPABILITIES,
  },
  {
    id: "rails",
    label: "Rails",
    type: "package",
    family: "rails",
    quickstart_slug: "quickstart-rails",
    agent_stack: "rails",
    adapter_package: "openreceive-rails",
    install: "bundle add openreceive-rails",
    requires: "Ruby ≥ 3.2, Rails ≥ 8.0",
    demo: "rails",
    video: null,
    shared_checkout_demo: true,
    capabilities: {
      runtime: "Ruby 3.2 to 3.4, Rails 8.1",
      databases: "PostgreSQL and SQLite",
      ...SERVER_CAPABILITIES,
    },
  },
  {
    id: "btcpay-server",
    label: "BTCPay Server",
    type: "plugin",
    family: "btcpay",
    quickstart_slug: "quickstart-btcpay",
    agent_stack: "btcpay",
    adapter_package: "BTCPayServer.Plugins.OpenReceive",
    install:
      'Plugins (the plug icon, top right) → Plugin Directory → search "openreceive" → Install',
    requires: "BTCPay Server ≥ 2.4.4",
    // Not a shop demo: the plugin's home is its README, and the landing page
    // shows the README's video and screenshots instead of the shared checkout.
    demo: null,
    example_path: "packages/dotnet/BTCPayServer.Plugins.OpenReceive",
    video: assetPath("docs/assets/btcpayserver/basic-btcpayserver-demo-compressed.mp4"),
    shared_checkout_demo: false,
    capabilities: {
      runtime: "BTCPay Server 2.4.5",
      databases: "BTCPay Server's own PostgreSQL",
      secrets: "The store's OpenReceive settings, in BTCPay Server's database",
      refunds:
        "Refund a settled Lightning payment from your own wallet: the wallet code is receive-only, so BTCPay's Lightning refunds are off. A payer reclaims a swap deposit that never converted from the invoice page.",
      mobile: STORE_MOBILE,
    },
  },
  // A billing panel for hosting companies. The extension is one folder from
  // the GitHub release; its Tested badge comes from agent trials like the
  // WooCommerce plugin's.
  {
    id: "paymenter",
    label: "Paymenter",
    type: "plugin",
    family: "php",
    quickstart_slug: "quickstart-paymenter",
    agent_stack: "paymenter",
    adapter_package: "openreceive-paymenter",
    install:
      "Upload openreceive-paymenter-<version>.zip in Admin → Extensions → Upload Extension, or unzip it into extensions/Gateways and run php artisan app:extension:install gateway OpenReceive",
    requires: "Paymenter ≥ 1.5, PHP ≥ 8.3, GMP and sodium",
    demo: null,
    example_path: "packages/php/paymenter",
    video: null,
    shared_checkout_demo: false,
    capabilities: {
      runtime: "Paymenter 1.5.9, its official Docker image, on PHP 8.3",
      databases: "MySQL or MariaDB, Paymenter's own database",
      secrets: "The gateway's settings, encrypted by Paymenter with its APP_KEY",
      refunds:
        "Refund a settled Lightning payment from your own wallet: the wallet code is receive-only. A client reclaims a swap deposit that never converted from the invoice's payment dialog.",
      mobile: STORE_MOBILE,
    },
  },
  // The other open-source billing panel. The release ZIP adds a FOSSBilling
  // module and a payment gateway; its Tested badge comes from agent trials.
  {
    id: "fossbilling",
    label: "FOSSBilling",
    type: "plugin",
    family: "php",
    quickstart_slug: "quickstart-fossbilling",
    agent_stack: "fossbilling",
    adapter_package: "openreceive-fossbilling",
    install:
      "Unzip openreceive-fossbilling-<version>.zip in FOSSBilling's folder, then php modules/Openreceive/activate.php",
    requires: "FOSSBilling ≥ 0.8, PHP ≥ 8.3, GMP and sodium",
    demo: null,
    example_path: "packages/php/fossbilling",
    video: null,
    shared_checkout_demo: false,
    capabilities: {
      runtime: "FOSSBilling 0.8.8, its official Docker image with GMP added, on PHP 8.5",
      databases: "MySQL or MariaDB, FOSSBilling's own database",
      secrets: "The module's settings, encrypted by FOSSBilling with its install's salt",
      refunds:
        "Refund a settled Lightning payment from your own wallet: the wallet code is receive-only. A client reclaims a swap deposit that never converted from the invoice's payment page.",
      mobile: STORE_MOBILE,
    },
  },
  // A PHP store. The release ZIP is a PrestaShop payment module; its Tested
  // badge comes from agent trials. PrestaShop through BTCPay Server stays a
  // guide (docs/guides/prestashop.md) that the quickstart links, and its
  // BTCPay-route run stays in trials/passed.json under its own key.
  {
    id: "prestashop",
    label: "PrestaShop",
    type: "plugin",
    family: "php",
    quickstart_slug: "quickstart-prestashop",
    agent_stack: "prestashop",
    adapter_package: "openreceive-prestashop",
    install:
      "Upload openreceive-prestashop-<version>.zip in Modules → Module Manager → Upload a module, or unzip it into modules/ and run php bin/console prestashop:module install openreceive",
    requires: "PrestaShop ≥ 9, PHP ≥ 8.2, GMP and sodium",
    demo: null,
    example_path: "packages/php/prestashop",
    video: null,
    shared_checkout_demo: false,
    capabilities: {
      runtime: "PrestaShop 9.2.0, its official Docker image with GMP added, on PHP 8.5",
      databases: "MySQL or MariaDB, PrestaShop's own database",
      secrets: "The module's configuration, encrypted by PrestaShop with the shop's own key",
      refunds:
        "Refund a settled Lightning payment from your own wallet: the wallet code is receive-only. A customer reclaims a swap deposit that never converted from the order's page.",
      mobile: STORE_MOBILE,
    },
  },
  // A PHP store grown from PrestaShop 1.6, with its own module. No agent
  // trial has run on it yet.
  {
    id: "thirtybees",
    label: "thirty bees",
    type: "plugin",
    family: "php",
    quickstart_slug: "quickstart-thirtybees",
    agent_stack: "thirtybees",
    adapter_package: "openreceive-thirtybees",
    install:
      "Upload openreceive-thirtybees-<version>.zip in Modules and Services → Add a new module, or unzip it into modules/ and run php modules/openreceive/cli.php install",
    requires: "thirty bees ≥ 1.7.0, PHP 8.2 or 8.3, GMP and sodium",
    demo: null,
    example_path: "packages/php/thirtybees",
    video: null,
    shared_checkout_demo: false,
    capabilities: {
      runtime: "thirty bees 1.7.0, on PHP 8.2 and 8.3",
      databases: "MySQL or MariaDB, thirty bees' own database",
      secrets: "The module's configuration, encrypted under the shop's own key",
      refunds:
        "Refund a settled Lightning payment from your own wallet: the wallet code is receive-only. A customer reclaims a swap deposit that never converted from the order's page.",
      mobile: STORE_MOBILE,
    },
  },
  // A small PHP store, with its own module. No agent trial has run on a
  // published release yet.
  {
    id: "litecart",
    label: "LiteCart",
    type: "plugin",
    family: "php",
    quickstart_slug: "quickstart-litecart",
    agent_stack: "litecart",
    adapter_package: "openreceive-litecart",
    install:
      "Unzip openreceive-litecart-<version>.zip into the shop's root folder, then save OpenReceive under Modules → Payment Modules, or run php ext/openreceive/cli.php install",
    requires: "LiteCart 2.7, PHP ≥ 8.2, GMP, sodium and mysqli",
    demo: null,
    example_path: "packages/php/litecart",
    video: null,
    shared_checkout_demo: false,
    capabilities: {
      runtime: "LiteCart 2.7.3, on PHP 8.3 and 8.4, on Apache and nginx",
      databases: "MySQL or MariaDB, LiteCart's own database",
      secrets: "Encrypted in the module's own table, under a key in the shop's data folder",
      refunds:
        "Refund a settled Lightning payment from your own wallet: the wallet code is receive-only. A customer reclaims a swap deposit that never converted from the order's payment page.",
      mobile: STORE_MOBILE,
    },
  },
  // A Joomla store. The release ZIP is a Joomla package: HikaShop's payment
  // plugin and its console commands, GPL-2.0-or-later as the Joomla
  // Extensions Directory requires. No agent trial has run on it yet.
  {
    id: "hikashop",
    label: "HikaShop",
    type: "plugin",
    family: "php",
    quickstart_slug: "quickstart-hikashop",
    agent_stack: "hikashop",
    adapter_package: "openreceive-hikashop",
    install:
      "Install openreceive-hikashop-<version>.zip in Joomla's System → Install → Extensions, or run php cli/joomla.php extension:install --path=openreceive-hikashop-<version>.zip",
    requires:
      "Joomla 5 or 6, HikaShop 6 (the free Starter edition is enough), PHP ≥ 8.2, GMP and sodium",
    demo: null,
    example_path: "packages/php/hikashop",
    video: null,
    shared_checkout_demo: false,
    capabilities: {
      runtime:
        "Joomla 6.2.0 (PHP 8.4) and 5.4.10 (PHP 8.3), their official Docker images, with HikaShop Starter 6.8.2",
      databases: "MySQL or MariaDB, Joomla's own database",
      secrets:
        "HikaShop's configuration table, sealed with a key derived from the site's own secret in configuration.php",
      refunds:
        "Refund a settled Lightning payment from your own wallet: the wallet code is receive-only. A customer reclaims a swap deposit that never converted from the order's page.",
      mobile: STORE_MOBILE,
    },
  },
  // A content site with no cart: tags in a page make a pay button, a paid
  // download or a paywall. No agent trial has run on a published release yet.
  {
    id: "grav",
    label: "Grav",
    type: "plugin",
    family: "php",
    quickstart_slug: "quickstart-grav",
    agent_stack: "grav",
    adapter_package: "openreceive-grav",
    install: "Unzip openreceive-grav-<version>.zip into user/plugins and run bin/grav clearcache",
    requires: "Grav ≥ 2.0, PHP ≥ 8.3, GMP, sodium and SQLite",
    demo: null,
    example_path: "packages/php/grav",
    video: null,
    shared_checkout_demo: false,
    capabilities: {
      runtime: "Grav 2.2.47 on PHP 8.3, on Apache and nginx",
      databases: "SQLite, in a file of the plugin's own under user/data",
      secrets:
        "The plugin's settings file, user/config/plugins/openreceive.yaml, which Grav's web server rules refuse to serve",
      refunds:
        "Refund a settled Lightning payment from your own wallet: the wallet code is receive-only. A visitor reclaims a swap deposit that never converted from the same page's button.",
      mobile: STORE_MOBILE,
    },
  },
  // A Sylius 2 shop: a Composer plugin on the Symfony bundle, its payment
  // method on Sylius's payment requests. No agent trial has run on it yet.
  {
    id: "sylius",
    label: "Sylius",
    type: "plugin",
    family: "php",
    quickstart_slug: "quickstart-sylius",
    agent_stack: "sylius",
    adapter_package: "openreceive/sylius-plugin",
    install: "composer require openreceive/sylius-plugin",
    requires: "Sylius 2.2 or 2.3 (2.3 needs PHP 8.3), PHP ≥ 8.2 with GMP, sodium and mbstring",
    demo: null,
    example_path: "packages/php/sylius",
    video: null,
    shared_checkout_demo: false,
    capabilities: {
      runtime: "Sylius 2.3.3 on MariaDB 11.4 end to end; the PHPUnit suite on PHP 8.2, 8.3 and 8.4",
      databases: "MySQL, MariaDB or PostgreSQL, Sylius's own database through Doctrine",
      secrets:
        "The payment method's gateway configuration, encrypted with Sylius's payment encryption key",
      refunds:
        "Refund a settled Lightning payment from your own wallet: the wallet code is receive-only. A customer reclaims a swap deposit that never converted from the order's pay page.",
      mobile: STORE_MOBILE,
    },
  },
  // Odoo's own payment provider: a module from the GitHub release plus the
  // openreceive package from PyPI. Its Tested badge comes from agent trials.
  // Odoo through BTCPay Server stays a guide (docs/guides/odoo.md) that the
  // quickstart links, and its BTCPay-route run stays in trials/passed.json
  // under its own key.
  {
    id: "odoo",
    label: "Odoo",
    type: "plugin",
    family: "python",
    quickstart_slug: "quickstart-odoo",
    agent_stack: "odoo",
    adapter_package: "openreceive-odoo",
    install:
      "Unzip openreceive-odoo-<version>.zip into an addons folder, pip install openreceive, then odoo -i payment_openreceive",
    requires: "Odoo 19 or 20, self-hosted or Odoo.sh, and the openreceive Python package",
    demo: null,
    example_path: "packages/python/odoo",
    video: null,
    shared_checkout_demo: false,
    capabilities: {
      runtime: "Odoo 19 and 20, their official Docker images, on Python 3.12",
      databases: "PostgreSQL, Odoo's own database",
      secrets:
        "The module's own settings table in Odoo's database, saved from the provider form or odoo openreceive configure",
      refunds:
        "Refund a settled Lightning payment from your own wallet: the wallet code is receive-only. A customer reclaims a swap deposit that never converted from the transaction's checkout page.",
      mobile: STORE_MOBILE,
    },
  },
  // A Node commerce platform. The npm package is a Medusa plugin with a
  // payment provider; the storefront shows the React checkout.
  {
    id: "medusa",
    label: "Medusa",
    type: "plugin",
    family: "node",
    quickstart_slug: "quickstart-medusa",
    agent_stack: "medusa",
    adapter_package: "@openreceive/medusa",
    install:
      "npm install @openreceive/medusa, register it in medusa-config, then npx medusa db:migrate",
    requires: "Medusa ≥ 2, Node ≥ 22.12, PostgreSQL",
    demo: null,
    example_path: "packages/js/medusa",
    video: null,
    shared_checkout_demo: false,
    capabilities: {
      runtime: "Medusa 2.21.2 on Node 22, with Medusa's Next.js starter",
      databases: "PostgreSQL, Medusa's own database",
      secrets:
        "NWC_URI, and LSC_URI_PRIMARY for swaps, in the Medusa server's environment or .env file, never in the storefront",
      refunds:
        "Refund a settled Lightning payment from your own wallet: the wallet code is receive-only, and a refund made in the Medusa admin is recorded only. A buyer reclaims a swap deposit that never converted from the same checkout.",
      mobile: STORE_MOBILE,
    },
  },
  // A Node commerce platform. The npm package is a Vendure plugin with a
  // payment method handler; the storefront shows the React checkout.
  {
    id: "vendure",
    label: "Vendure",
    type: "plugin",
    family: "node",
    quickstart_slug: "quickstart-vendure",
    agent_stack: "vendure",
    adapter_package: "@openreceive/vendure",
    install:
      "npm install @openreceive/vendure, add OpenReceivePlugin to vendure-config, then restart the server and the worker",
    requires: "Vendure ≥ 3.3, Node ≥ 22.12, PostgreSQL, MySQL or MariaDB",
    demo: null,
    example_path: "packages/js/vendure",
    video: null,
    shared_checkout_demo: false,
    capabilities: {
      runtime: "Vendure 3.8.0 on Node 22 with its worker, and Vendure's Next.js starter",
      databases: "PostgreSQL, MySQL or MariaDB, Vendure's own database (PostgreSQL tested)",
      secrets:
        "NWC_URI, and LSC_URI_PRIMARY for swaps, in the Vendure server's environment or .env file, never in the storefront",
      refunds:
        "Refund a settled Lightning payment from your own wallet: the wallet code is receive-only, and a refund made in the Vendure dashboard stays pending. A buyer reclaims a swap deposit that never converted from the same checkout.",
      mobile: STORE_MOBILE,
    },
  },
  // A Shopware 6 shop: a Composer plugin (a ZIP upload runs composer itself)
  // whose payment handler sends the customer to the order's pay page.
  {
    id: "shopware",
    label: "Shopware",
    type: "plugin",
    family: "php",
    quickstart_slug: "quickstart-shopware",
    agent_stack: "shopware",
    adapter_package: "openreceive/shopware-plugin",
    install:
      "composer require openreceive/shopware-plugin\nbin/console plugin:refresh\nbin/console plugin:install --activate OpenReceivePayment",
    requires: "Shopware 6.6.5+ or 6.7 with the Storefront, PHP ≥ 8.2 with GMP and sodium",
    demo: null,
    example_path: "packages/php/shopware",
    video: null,
    shared_checkout_demo: false,
    capabilities: {
      runtime: "Shopware 6.7.16.2 and 6.6.10.32 on MariaDB 11.4, in Docker",
      databases: "MySQL or MariaDB, Shopware's own database",
      secrets: "The plugin's configuration, sealed with a key derived from the shop's APP_SECRET",
      refunds:
        "Refund a settled Lightning payment from your own wallet: the wallet code is receive-only. A customer reclaims a swap deposit that never converted from the order's pay page.",
      mobile: STORE_MOBILE,
    },
  },
  // A nopCommerce store (C#/.NET, the `dotnet` family since contract v13): a
  // plugin ZIP per nopCommerce line, uploaded in the admin, which bundles the
  // .NET engine. The merchant saves the codes on its Configure page.
  {
    id: "nopcommerce",
    label: "nopCommerce",
    type: "plugin",
    family: "dotnet",
    quickstart_slug: "quickstart-nopcommerce",
    agent_stack: "nopcommerce",
    adapter_package: "openreceive-nopcommerce",
    install:
      "Upload openreceive-nopcommerce-<version>.zip (openreceive-nopcommerce-4.90-<version>.zip on 4.90) in Configuration → Local plugins → Upload plugin or theme, restart, then install and configure Bitcoin Lightning (OpenReceive)",
    requires: "nopCommerce 5.00 (.NET 10) or 4.90 (.NET 9)",
    demo: null,
    example_path: "packages/dotnet/Nop.Plugin.Payments.OpenReceive",
    video: null,
    shared_checkout_demo: false,
    capabilities: {
      runtime: "nopCommerce 5.00.1 and 4.90.8, their official Docker images, on SQL Server 2022",
      databases:
        "SQL Server, MySQL, MariaDB or PostgreSQL, nopCommerce's own database (SQL Server tested)",
      secrets: "nopCommerce's settings, encrypted with the installation's own encryption key",
      refunds:
        "Refund a settled Lightning payment from your own wallet: the wallet code is receive-only. A customer reclaims a swap deposit that never converted from the order's pay page.",
      mobile: STORE_MOBILE,
    },
  },
  // Magento's own payment method: a Composer module plus its prefixed engine
  // package. Magento through BTCPay Server stays a guide (docs/guides/magento.md)
  // that the quickstart links, and its BTCPay-route run stays in
  // trials/passed.json under its own key, as Odoo's and PrestaShop's do.
  {
    id: "magento",
    label: "Magento",
    type: "plugin",
    family: "php",
    quickstart_slug: "quickstart-magento",
    agent_stack: "magento",
    adapter_package: "openreceive/magento2-module",
    install: "composer require openreceive/magento2-module",
    requires:
      "Magento Open Source 2.4.7 or later with the Luma checkout, PHP ≥ 8.2 with GMP and sodium, Magento's cron",
    demo: null,
    example_path: "packages/php/magento",
    video: null,
    shared_checkout_demo: false,
    capabilities: {
      runtime:
        "Magento Open Source 2.4.8-p3 in production mode with MariaDB 11.4 and OpenSearch 2.19, in Docker",
      databases: "MySQL or MariaDB, Magento's own database",
      secrets: "Magento's configuration, encrypted with the store's own key",
      refunds:
        "Refund a settled Lightning payment from your own wallet: the wallet code is receive-only. A customer reclaims a swap deposit that never converted from the order's pay page.",
      mobile: STORE_MOBILE,
    },
  },
  // The `python` family (contract v6): the install line is `pip install`, the
  // adapter is an extra of the one `openreceive` distribution.
  {
    id: "django",
    label: "Django",
    type: "package",
    family: "python",
    quickstart_slug: "quickstart-django",
    agent_stack: "django",
    adapter_package: "openreceive[django]",
    install: 'pip install "openreceive[django]"',
    requires: "Python ≥ 3.10, Django ≥ 5.2",
    demo: "django",
    video: null,
    shared_checkout_demo: true,
    capabilities: { ...PYTHON_CAPABILITIES, runtime: "Python 3.10 to 3.13, Django 5.2 and 6.0" },
  },
  {
    id: "fastapi",
    label: "FastAPI",
    type: "package",
    family: "python",
    quickstart_slug: "quickstart-fastapi",
    agent_stack: "fastapi",
    adapter_package: "openreceive[fastapi]",
    install: 'pip install "openreceive[fastapi]"',
    requires: "Python ≥ 3.10, FastAPI ≥ 0.115",
    demo: "fastapi",
    video: null,
    shared_checkout_demo: true,
    capabilities: PYTHON_CAPABILITIES,
  },
  // Flask has no adapter package: the quickstart's one-file Blueprint over the
  // engine is the integration until it meets the promotion rule, so the
  // install line is the engine with its SQLAlchemy extra.
  {
    id: "flask",
    label: "Flask",
    type: "guide",
    family: "python",
    quickstart_slug: "quickstart-flask",
    agent_stack: "flask",
    adapter_package: "openreceive[sqlalchemy]",
    install: 'pip install "openreceive[sqlalchemy]"',
    requires: "Python ≥ 3.10, Flask ≥ 3",
    demo: null,
    example_path: "examples/flask-starter",
    video: null,
    shared_checkout_demo: true,
    capabilities: PYTHON_CAPABILITIES,
  },
  {
    id: "laravel",
    label: "Laravel",
    type: "package",
    family: "php",
    quickstart_slug: "quickstart-laravel",
    agent_stack: "laravel",
    adapter_package: "openreceive/laravel",
    install: "composer require openreceive/laravel",
    requires: "PHP ≥ 8.2 (64-bit), Laravel 11, 12 or 13, ext-gmp",
    demo: "laravel",
    video: null,
    shared_checkout_demo: true,
    capabilities: { ...PHP_CAPABILITIES, runtime: "PHP 8.2 to 8.4, Laravel 12 and 13" },
  },
  {
    id: "symfony",
    label: "Symfony",
    type: "package",
    family: "php",
    quickstart_slug: "quickstart-symfony",
    agent_stack: "symfony",
    adapter_package: "openreceive/symfony-bundle",
    install: "composer require openreceive/symfony-bundle",
    requires: "PHP ≥ 8.2 (64-bit), Symfony 6.4, 7 or 8, Doctrine DBAL, ext-gmp",
    demo: null,
    example_path: "examples/symfony-starter",
    video: null,
    shared_checkout_demo: true,
    capabilities: { ...PHP_CAPABILITIES, runtime: "PHP 8.2 to 8.4, Symfony 6.4 and 7.4" },
  },
  // ASP.NET Core (the `dotnet` family since contract v13): the C# engine
  // behind AddOpenReceive<THost>() and MapOpenReceive(), from NuGet.
  {
    id: "aspnetcore",
    label: "ASP.NET Core",
    type: "package",
    family: "dotnet",
    quickstart_slug: "quickstart-aspnetcore",
    agent_stack: "aspnetcore",
    adapter_package: "OpenReceive.AspNetCore",
    install: "dotnet add package OpenReceive.AspNetCore",
    requires: ".NET 10, and an ADO.NET driver for PostgreSQL, MySQL, SQLite or SQL Server",
    demo: null,
    example_path: "examples/aspnetcore-starter",
    video: null,
    shared_checkout_demo: false,
    capabilities: {
      runtime: ".NET 10",
      databases: "PostgreSQL, MySQL 8, SQLite and SQL Server",
      ...SERVER_CAPABILITIES,
      secrets:
        "NWC_URI, and LSC_URI_PRIMARY for swaps, in user-secrets, environment variables or .env under Compose, never in appsettings.json or browser code",
    },
  },
  // Go (the `go` family since contract v14): the native engine, and the
  // openreceivehttp handler for net/http and the routers on top of it.
  {
    id: "go",
    label: "Go",
    type: "package",
    family: "go",
    quickstart_slug: "quickstart-go",
    agent_stack: "go",
    adapter_package: "github.com/OpenReceive/openreceive/packages/go",
    install: "go get github.com/OpenReceive/openreceive/packages/go",
    requires:
      "Go 1.26, and a database/sql driver for PostgreSQL, MySQL, MariaDB or SQLite. The handler mounts in net/http, chi, Gin, Echo and Fiber",
    demo: null,
    example_path: "packages/go/examples",
    video: null,
    shared_checkout_demo: false,
    capabilities: {
      runtime: "Go 1.26 and 1.27",
      databases: "PostgreSQL, MySQL 8, MariaDB 11 and SQLite",
      ...SERVER_CAPABILITIES,
    },
  },
  {
    id: "php",
    label: "PHP",
    type: "package",
    family: "php",
    quickstart_slug: "quickstart-php",
    agent_stack: "php",
    adapter_package: "openreceive/openreceive",
    install: "composer require openreceive/openreceive nyholm/psr7 nyholm/psr7-server",
    requires: "PHP ≥ 8.2 (64-bit), ext-gmp",
    demo: "php-plain",
    video: null,
    shared_checkout_demo: true,
    capabilities: PHP_CAPABILITIES,
  },
  // Recipes (contract v9): the web-standard handler from @openreceive/http,
  // mounted by hand. The page links the recipe in place of a quickstart, and
  // there is no example app. Since v10 each has agent directions that inline
  // the recipe, so its page has a copy button too.
  {
    id: "sveltekit",
    label: "SvelteKit",
    type: "recipe",
    family: "node",
    quickstart_slug: "sveltekit-recipe",
    agent_stack: "sveltekit",
    adapter_package: "@openreceive/http",
    install: "npm install @openreceive/http @openreceive/svelte pg",
    requires: "Node ≥ 22, SvelteKit with @sveltejs/adapter-node",
    demo: null,
    example_path: null,
    video: null,
    shared_checkout_demo: true,
    capabilities: {
      runtime:
        "Node 22: agent trials on SvelteKit 3.0 with adapter-node 6, and the recipe's own check",
      ...RECIPE_CAPABILITIES,
    },
  },
  // Nuxt was a recipe until @openreceive/nuxt (2026-11-26): the module mounts
  // the route the recipe had the developer write, and registers the checkout.
  {
    id: "nuxt",
    label: "Nuxt",
    type: "package",
    family: "node",
    quickstart_slug: "quickstart-nuxt",
    agent_stack: "nuxt",
    adapter_package: "@openreceive/nuxt",
    install: "npm install @openreceive/nuxt pg",
    requires: "Node ≥ 22, Nuxt 4 on Nitro's node-server preset",
    demo: null,
    example_path: "examples/nuxt-starter",
    video: null,
    shared_checkout_demo: true,
    capabilities: {
      ...NODE_CAPABILITIES,
      runtime: "Node 22: Nuxt 4.7 (Nitro 2) in tests/nuxt, and agent trials",
    },
  },
  {
    id: "astro",
    label: "Astro",
    type: "recipe",
    family: "node",
    quickstart_slug: "astro-recipe",
    agent_stack: "astro",
    adapter_package: "@openreceive/http",
    install: "npx astro add node\nnpm install @openreceive/http @openreceive/elements pg",
    requires: "Node ≥ 22, Astro with @astrojs/node",
    demo: null,
    example_path: null,
    video: null,
    shared_checkout_demo: true,
    capabilities: {
      runtime:
        "Node 22: agent trials on Astro 7.3 with @astrojs/node 11.1, and the recipe's own check",
      ...RECIPE_CAPABILITIES,
    },
  },
  {
    id: "react-router",
    label: "React Router",
    type: "recipe",
    family: "node",
    quickstart_slug: "react-router-recipe",
    agent_stack: "react-router",
    adapter_package: "@openreceive/http",
    install: "npm install @openreceive/http @openreceive/react pg",
    requires: "Node ≥ 22, React Router in framework mode",
    demo: null,
    example_path: null,
    video: null,
    shared_checkout_demo: true,
    capabilities: {
      runtime:
        "Node 22: agent trials on React Router 8.4 (react-router-serve), and the recipe's own check",
      ...RECIPE_CAPABILITIES,
    },
  },
  // Lovable's stack. CI runs the recipe's Supabase route as a Worker.
  {
    id: "tanstack-start",
    label: "TanStack Start",
    type: "recipe",
    family: "node",
    quickstart_slug: "tanstack-start-recipe",
    agent_stack: "tanstack-start",
    adapter_package: "@openreceive/http",
    install: "npm install @openreceive/http @openreceive/react pg",
    requires: "Node ≥ 22, or Cloudflare Workers with Node compatibility",
    demo: null,
    example_path: null,
    video: null,
    shared_checkout_demo: true,
    capabilities: {
      runtime:
        "Node 22: agent trials on TanStack Start 1.169 (Nitro node-server). Cloudflare Workers (workerd): checked with TanStack Start 1.168, and CI runs its Supabase route as a Worker",
      databases: "PostgreSQL through a transaction pooler, or Supabase over its HTTPS API",
      ...SERVER_CAPABILITIES,
      secrets:
        "NWC_URI, and LSC_URI_PRIMARY for swaps, as server secrets (Worker secrets on Cloudflare), never with a VITE_ prefix",
    },
  },
];

const manifest = JSON.parse(readFileSync(path.join(root, "docs/manifest.json"), "utf8"));
const release = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
const bySlug = new Map(manifest.docs.map((doc) => [doc.slug, doc]));
const agentsPage = readFileSync(path.join(root, "docs/site/agents.md"), "utf8");
// The page offers the payloads to copy and paste, so it links the full files.
for (const fullPath of AGENT_PAYLOAD_PATHS.map(agentFullPath)) {
  if (!agentsPage.includes(`https://openreceive.org${fullPath}`)) {
    throw new Error(`docs/site/agents.md must link every agent payload: missing ${fullPath}`);
  }
}

const publish = [];
const assets = [];
for (const doc of manifest.docs) {
  if (!doc.public) continue;
  const urlPath = doc.slug === "guides" ? "/guides" : `/guides/${doc.slug}`;
  // A guide may embed screenshots too (the BTCPay quickstart carries the
  // plugin's four install steps), so its images join `assets[]` on the same
  // terms as a plugin README's: collected from the source, resolved relative
  // to it, and refused if they sit outside docs/assets/.
  const docAssets = embeddedAssets({ source: doc.source_path, path: urlPath });
  publish.push({
    path: urlPath,
    // The same document as raw markdown. The site renders `path` in the
    // browser, so `path` alone is unreadable to anything without a JS engine;
    // the directions link this one.
    markdown_path: markdownTwin(urlPath),
    source: doc.source_path,
    kind: doc.source_path.startsWith("docs/agents/") ? "agent-directions" : "guide",
    slug: doc.slug,
    title: doc.title,
    category: doc.category,
    bytes: statSync(path.join(root, doc.source_path)).size,
    // Only when the page has images to map: see `assets[]`.
    ...(docAssets.length > 0 && { assets_base: "/assets/" }),
  });
  assets.push(...docAssets);
}

for (const alias of ALIASES) {
  const doc = bySlug.get(alias.slug);
  if (!doc) throw new Error(`${TARGET}: alias ${alias.path} names unknown slug ${alias.slug}`);
  publish.push({
    path: alias.path,
    markdown_path: markdownTwin(alias.path),
    source: doc.source_path,
    kind: alias.kind,
    slug: doc.slug,
    title: doc.title,
    category: doc.category,
    bytes: statSync(path.join(root, doc.source_path)).size,
    alias_of: `/guides/${doc.slug}`,
  });
}

for (const page of AGENT_PAGES) {
  publish.push({
    path: page.path,
    markdown_path: markdownTwin(page.path),
    source: page.source,
    kind: page.kind,
    slug: page.slug,
    title: page.title,
    category: page.category,
    bytes: statSync(path.join(root, page.source)).size,
  });
}

for (const page of PLUGIN_PAGES) {
  publish.push({
    path: page.path,
    markdown_path: markdownTwin(page.path),
    source: page.source,
    kind: page.kind,
    slug: page.slug,
    title: page.title,
    category: page.category,
    bytes: statSync(path.join(root, page.source)).size,
    // Where the page's relative image references resolve: see `assets[]`.
    assets_base: "/assets/",
    ...(page.video && {
      video: {
        path: assetPath(page.video.source),
        poster: assetPath(page.video.poster),
      },
    }),
  });
  const pageAssets = embeddedAssets(page);
  // The site shows a plugin page with its screenshots from its own /assets/.
  // A README whose images all point elsewhere would leave the page with none.
  if (pageAssets.length === 0) {
    throw new Error(
      `${TARGET}: ${page.source} embeds no image under ${ASSETS_ROOT} (by relative path or by ${REPOSITORY_RAW}${ASSETS_ROOT}…); the site shows ${page.path} with its own copies.`,
    );
  }
  for (const source of page.video ? [page.video.source, page.video.poster] : []) {
    if (!pageAssets.some((asset) => asset.source === source)) {
      pageAssets.push({
        path: assetPath(source),
        source,
        content_type: ASSET_TYPES[path.extname(source).toLowerCase()],
        bytes: statSync(path.join(root, source)).size,
        referenced_by: [page.path],
      });
    }
  }
  assets.push(...pageAssets);
}

// The HikaShop package's Joomla update server. pkg_openreceive.xml names
// https://openreceive.org/assets/updates/hikashop.xml, and Joomla polls it to
// offer the next release in System → Update → Extensions (the Joomla
// Extensions Directory requires one). It is generated here from the release
// version, so a site sync after each release serves the new download URL,
// and `--check` fails when the committed copy is stale. The URL stays on one
// line: Joomla reports a newline around it as "malformed". `<client>site</client>`
// is required: without it Joomla files the update under the administrator
// (client 1), a package installs as site (client 0), and the update never
// matches the installed package.
const HIKASHOP_UPDATES = "docs/assets/updates/hikashop.xml";
const hikashopUpdates = `<?xml version="1.0" encoding="utf-8"?>
<updates>
	<update>
		<name>OpenReceive for HikaShop</name>
		<description>Bitcoin Lightning payments for HikaShop, paid straight into your own wallet.</description>
		<element>pkg_openreceive</element>
		<type>package</type>
		<client>site</client>
		<version>${release}</version>
		<infourl title="OpenReceive for HikaShop">https://openreceive.org/guides/quickstart-hikashop</infourl>
		<downloads>
			<downloadurl type="full" format="zip">https://github.com/OpenReceive/openreceive/releases/download/v${release}/openreceive-hikashop-${release}.zip</downloadurl>
		</downloads>
		<maintainer>OpenReceive</maintainer>
		<maintainerurl>https://openreceive.org</maintainerurl>
		<targetplatform name="joomla" version="(5|6)\\..*"/>
		<php_minimum>8.2</php_minimum>
	</update>
</updates>
`;
{
  const absolute = path.join(root, HIKASHOP_UPDATES);
  const current = existsSync(absolute) ? readFileSync(absolute, "utf8") : null;
  if (check && current !== hikashopUpdates) {
    console.error(`error: ${HIKASHOP_UPDATES} is stale. Run \`npm run generate:site-contract\`.`);
    process.exit(1);
  }
  if (!check && current !== hikashopUpdates) {
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, hikashopUpdates);
  }
  assets.push({
    path: assetPath(HIKASHOP_UPDATES),
    source: HIKASHOP_UPDATES,
    content_type: "application/xml",
    bytes: Buffer.byteLength(hikashopUpdates),
    referenced_by: ["/guides/quickstart-hikashop"],
  });
}

// One entry per served file, whoever embeds it: the BTCPay install
// screenshots are in both the plugin README and the quickstart guide, and the
// site serves those bytes once. `referenced_by` names every page that shows
// them.
const servedAssets = [];
for (const asset of assets) {
  const seen = servedAssets.find((entry) => entry.path === asset.path);
  if (!seen) {
    servedAssets.push(asset);
    continue;
  }
  for (const page of asset.referenced_by) {
    if (!seen.referenced_by.includes(page)) seen.referenced_by.push(page);
  }
}

// The public record of passing agent trials (trials/passed.json): one entry
// per platform, the date and release of its latest passing trials. The site
// shows them as Tested badges, so each must name a trial platform that exists.
// `runs`, `mode` and `directions` (the hash the trial's per-platform summary
// prints) say what was tested. A harness entry needs three trials, the hash,
// and the `agents` that ran them (`agent/model`), which `tested` carries to
// the site; a `builder` entry is one trial on the platform itself.
const passed = new Map(
  JSON.parse(readFileSync(path.join(root, "trials/passed.json"), "utf8")).passed.map((entry) => {
    // A BTCPay-route entry (contract v11) is one run of
    // `npm run trial:btcpay-route`: no agent, a store from trials/btcpay-route,
    // and `release` is the published BTCPay plugin's version.
    if (entry.mode === "btcpay-route") {
      if (
        !existsSync(path.join(root, "trials/btcpay-route", entry.trial)) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(entry.date) ||
        !/^\d+\.\d+\.\d+$/.test(entry.release) ||
        !/^\d+\.\d+\.\d+$/.test(entry.btcpay ?? "") ||
        typeof entry.store !== "string" ||
        !Number.isInteger(entry.runs) ||
        entry.runs < 1
      ) {
        throw new Error(`${TARGET}: invalid trials/passed.json entry ${JSON.stringify(entry)}`);
      }
      // Its own key: a store can have a BTCPay-route run and an agent
      // trial under the same name (PrestaShop has both routes).
      return [
        `btcpay-route/${entry.trial}`,
        {
          date: entry.date,
          release: entry.release,
          via: "btcpay-route",
          store: entry.store,
          btcpay: entry.btcpay,
        },
      ];
    }
    if (
      !existsSync(path.join(root, "trials/platforms", entry.trial, "platform.json")) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(entry.date) ||
      !/^\d+\.\d+\.\d+$/.test(entry.release) ||
      !["released", "candidate", "builder"].includes(entry.mode) ||
      !Number.isInteger(entry.runs) ||
      // A harness badge takes three passing runs in a row and names the
      // directions file it followed; a builder run is one run on the
      // platform itself, by the platform's own agent.
      (entry.mode !== "builder" &&
        (entry.runs < 3 ||
          !/^[0-9a-f]{12}$/.test(entry.directions ?? "") ||
          !Array.isArray(entry.agents) ||
          entry.agents.length === 0 ||
          !entry.agents.every((agent) => /^(cursor|codex|claude)\/\S+$/.test(agent)))) ||
      (entry.mode === "builder" && entry.runs < 1)
    ) {
      throw new Error(`${TARGET}: invalid trials/passed.json entry ${JSON.stringify(entry)}`);
    }
    return [
      entry.trial,
      {
        date: entry.date,
        release: entry.release,
        ...(entry.agents === undefined ? {} : { agents: entry.agents }),
      },
    ];
  }),
);

const frameworks = FRAMEWORKS.map((framework) => {
  const { demo: demoKey, ...row } = framework;
  const fail = (message) => {
    throw new Error(`${TARGET}: framework ${row.id} ${message}`);
  };
  if (!INTEGRATION_TYPES.includes(row.type)) {
    fail(`has type ${row.type}; it must be one of ${INTEGRATION_TYPES.join(", ")}`);
  }
  const capabilities = row.capabilities ?? {};
  const fields = Object.keys(capabilities);
  if (
    fields.length !== CAPABILITY_FIELDS.length ||
    !CAPABILITY_FIELDS.every((field) => typeof capabilities[field] === "string")
  ) {
    fail(`needs a capability record of exactly ${CAPABILITY_FIELDS.join(", ")} (got ${fields})`);
  }
  const demo =
    demoKey === null ? null : OPENRECEIVE_DEMOS.find((entry) => entry.keys.includes(demoKey));
  if (demoKey !== null && !demo) {
    fail(`names demo "${demoKey}", which is not in tools/shared/demo-catalog.mjs`);
  }
  const quickstart = bySlug.get(row.quickstart_slug);
  if (!quickstart?.public) {
    fail(
      `names quickstart ${row.quickstart_slug}, which is not a public doc in docs/manifest.json`,
    );
  }
  // A recipe has no example app: its page links the recipe where other rows
  // link their quickstart. Since contract v10 a recipe may carry agent
  // directions, which inline the recipe as their quickstart; every other
  // type must.
  const recipe = row.type === "recipe";
  if (recipe && (demo || row.example_path !== null)) {
    fail("is a recipe, so its demo and example_path must be null");
  }
  // A store on the BTCPay route (contract v11) has no example app either:
  // BTCPay's checkout and the platform's own module do the work. Its Tested
  // badge comes from its BTCPay-route run, never from an agent trial.
  const viaBtcpay = row.type === "via-btcpay";
  if (viaBtcpay && (demo || row.example_path !== null || row.shared_checkout_demo)) {
    fail("is via-btcpay, so its demo and example_path are null and it has no shared checkout demo");
  }
  // The site links every other row's example app, and refuses a row without
  // one (0.6.1's Nuxt row reached the site sync with none).
  if (!recipe && !viaBtcpay && !demo && row.example_path === null) {
    fail(`has type ${row.type}, so it needs a demo or an example_path`);
  }
  if (!recipe && row.agent_stack === null) {
    fail(`has type ${row.type}, so it needs an agent_stack`);
  }
  if (recipe !== (quickstart.category === "recipe")) {
    fail(`has type ${row.type}, but ${row.quickstart_slug} is in category ${quickstart.category}`);
  }
  const payloadPath = row.agent_stack === null ? null : `/agent-directions/${row.agent_stack}.md`;
  if (
    payloadPath !== null &&
    !AGENT_PAYLOADS.some((payload) => payload.stack === row.agent_stack)
  ) {
    fail(`names agent stack ${row.agent_stack}, which has no payload in AGENT_PAYLOADS`);
  }
  if (payloadPath !== null && !AGENT_PAYLOAD_PATHS.includes(payloadPath)) {
    fail(`needs ${payloadPath} in AGENT_PAYLOAD_PATHS (tools/docs/site-paths.mjs)`);
  }
  const example_path = recipe || viaBtcpay ? null : demo ? demo.dir : row.example_path;
  if (
    example_path !== null &&
    !(
      existsSync(path.join(root, example_path)) &&
      statSync(path.join(root, example_path)).isDirectory()
    )
  ) {
    fail(`names example ${example_path}, which is not a directory in this repo`);
  }
  const video = row.video;
  const videoOk =
    video === null ||
    /^https:\/\//.test(video) ||
    servedAssets.some((asset) => asset.path === video && asset.content_type === "video/mp4");
  if (!videoOk) {
    fail(
      `video must be null, an absolute https URL, or an assets[] mp4 under docs/assets/ (got ${video})`,
    );
  }
  return {
    id: row.id,
    label: row.label,
    family: row.family,
    type: row.type,
    heading: `Accept Bitcoin & Stablecoin Payments With ${row.label}`,
    quickstart_slug: row.quickstart_slug,
    quickstart_path: `/guides/${row.quickstart_slug}`,
    quickstart_title: quickstart.title,
    agent_stack: row.agent_stack,
    agent_payload_path: payloadPath,
    agent_full_path: payloadPath && agentFullPath(payloadPath),
    adapter_package: row.adapter_package,
    install: row.install,
    requires: row.requires,
    example_path,
    example_url: example_path && `${GITHUB_TREE}/${example_path}`,
    demo_port: demo ? demo.port : null,
    video,
    shared_checkout_demo: row.shared_checkout_demo,
    capabilities: Object.fromEntries(
      CAPABILITY_FIELDS.map((field) => [field, capabilities[field]]),
    ),
    tested: viaBtcpay
      ? (passed.get(`btcpay-route/${row.id}`) ?? null)
      : ((row.agent_stack && passed.get(row.agent_stack)) ?? null),
  };
});

// The platform pages (contract v8), from docs/site/platforms.json. A platform
// runs on a framework above; it adds where secrets live, which database URL to
// use, a starter and, for AI builders, the prompt to paste. The prompt is the
// block between platform-prompt markers in the platform's guide, the same text
// the agent trial sends, so the copied prompt is the tested one.
const PLATFORM_KINDS = ["ai-builder", "host", "database", "store"];
const PROMPT_BLOCK =
  /<!-- platform-prompt:begin -->\s*```text\n([\s\S]*?)\n```\s*<!-- platform-prompt:end -->/;
const platformIds = new Set();
const platforms = JSON.parse(
  readFileSync(path.join(root, "docs/site/platforms.json"), "utf8"),
).platforms.map((row) => {
  const fail = (message) => {
    throw new Error(`${TARGET}: platform ${row.id}: ${message} (docs/site/platforms.json)`);
  };
  if (!/^[a-z0-9-]+$/.test(row.id ?? "") || platformIds.has(row.id)) fail("needs a unique slug id");
  platformIds.add(row.id);
  if (!PLATFORM_KINDS.includes(row.kind)) fail(`kind must be one of ${PLATFORM_KINDS.join(", ")}`);
  if (typeof row.label !== "string" || typeof row.summary !== "string")
    fail("needs a label and a summary");
  if (row.framework !== null && !frameworks.some((entry) => entry.id === row.framework)) {
    fail(`names framework ${row.framework}, which is not in frameworks[]`);
  }
  // Contract v12: rows that are one platform built two ways (Vercel with
  // Next.js, Vercel with no framework) share one card. The variant names its
  // parent; both carry a short key for `?kind=` and the label the page's
  // chooser shows. Checked against the whole file below.
  for (const field of ["variant_of", "variant_key", "variant_label"]) {
    if (row[field] !== undefined && (typeof row[field] !== "string" || row[field] === "")) {
      fail(`${field} must be text when present`);
    }
  }
  if (row.variant_key !== undefined && !/^[a-z0-9-]+$/.test(row.variant_key)) {
    fail("variant_key must be a URL slug");
  }
  const base = {
    id: row.id,
    label: row.label,
    kind: row.kind,
    summary: row.summary,
    framework: row.framework,
    framework_path: row.framework === null ? null : `/integrations/${row.framework}`,
    variant_of: row.variant_of ?? null,
    variant_key: row.variant_key ?? null,
    variant_label: row.variant_label ?? null,
  };
  if (row.planned === true) {
    if (row.variant_of !== undefined) fail("a planned row cannot be a variant");
    return { ...base, status: "planned", path: null };
  }
  const guide = bySlug.get(row.guide);
  if (!guide?.public)
    fail(`names guide ${row.guide}, which is not a public doc in docs/manifest.json`);
  let prompt = null;
  if (row.prompt === true) {
    prompt =
      readFileSync(path.join(root, guide.source_path), "utf8").match(PROMPT_BLOCK)?.[1] ?? null;
    if (prompt === null) fail(`${guide.source_path} has no platform-prompt block`);
  }
  const starter = row.starter ?? null;
  if (
    starter !== null &&
    !(/^https:\/\//.test(starter.url) && /^https:\/\//.test(starter.source_url))
  ) {
    fail("starter needs https url and source_url");
  }
  // `trial: null` is a platform no trial runs on: v0 needs a paid plan, and the
  // Vercel trial does not drive v0's agent, so v0 carries no Tested badge.
  if (
    row.trial !== null &&
    !existsSync(path.join(root, "trials/platforms", row.trial, "platform.json"))
  ) {
    fail(`names trial ${row.trial}, which has no trials/platforms/${row.trial}/platform.json`);
  }
  const tested = row.trial === null ? null : (passed.get(row.trial) ?? null);
  return {
    ...base,
    status: tested === null ? "guide" : "tested",
    path: `/platforms/${row.id}`,
    markdown_path: markdownTwin(`/platforms/${row.id}`),
    database: row.database,
    secrets: row.secrets,
    settlement: row.settlement,
    guide_slug: row.guide,
    guide_path: `/guides/${row.guide}`,
    guide_source: guide.source_path,
    prompt,
    starter,
    // Published as `eval` since contract v8; the site reads that name.
    eval: row.trial,
    tested,
  };
});
// A variant's parent is a live row of the same kind that is not a variant
// itself, and every row in a group has a key and a label, unique in the group.
for (const row of platforms.filter((entry) => entry.variant_of !== null)) {
  const fail = (message) => {
    throw new Error(`${TARGET}: platform ${row.id}: ${message} (docs/site/platforms.json)`);
  };
  const parent = platforms.find((entry) => entry.id === row.variant_of);
  if (parent === undefined || parent.path === null)
    fail(`variant_of ${row.variant_of} is not a live row`);
  if (parent.variant_of !== null) fail(`variant_of ${row.variant_of} is itself a variant`);
  if (parent.kind !== row.kind)
    fail(`its parent ${parent.id} is a ${parent.kind}, not a ${row.kind}`);
  const group = [parent, ...platforms.filter((entry) => entry.variant_of === parent.id)];
  for (const member of group) {
    if (member.variant_key === null || member.variant_label === null) {
      fail(`${member.id} is in the ${parent.id} group, so it needs variant_key and variant_label`);
    }
  }
  if (new Set(group.map((member) => member.variant_key)).size !== group.length) {
    fail(`the ${parent.id} group repeats a variant_key`);
  }
}
for (const row of platforms.filter((entry) => entry.variant_of === null)) {
  const grouped = platforms.some((entry) => entry.variant_of === row.id);
  if (!grouped && (row.variant_key !== null || row.variant_label !== null)) {
    throw new Error(
      `${TARGET}: platform ${row.id}: variant_key and variant_label belong to a group, and ${row.id} has no variant (docs/site/platforms.json)`,
    );
  }
}
const platformPagePaths = platforms
  .filter((entry) => entry.path !== null)
  .map((entry) => entry.path)
  .sort();
if (JSON.stringify(platformPagePaths) !== JSON.stringify([...PLATFORM_PATHS].sort())) {
  throw new Error(
    `${TARGET}: PLATFORM_PATHS in tools/docs/site-paths.mjs disagrees with platforms[]`,
  );
}

// Each stack publishes two raw-markdown files (contract v7). The URL people
// paste, `/agent-directions/<stack>.md`, is a cover a few hundred bytes long
// whose one instruction is to download the full directions with the shell; the
// full directions are at `full_path`. The copy button copies the full file, so
// a paste is still complete with no network at all.
const copyButton = AGENT_PAYLOADS.flatMap(({ path: urlPath, source, stack }) => {
  const fullPath = agentFullPath(urlPath);
  const cover = `docs/agents/cover/${stack}.md`;
  return [
    {
      path: urlPath,
      source: cover,
      kind: "agent-directions-cover",
      stack,
      content_type: "text/markdown; charset=utf-8",
      bytes: statSync(path.join(root, cover)).size,
      copy_button: false,
      self_contained: false,
      full_path: fullPath,
    },
    {
      path: fullPath,
      source,
      kind: "agent-directions-payload",
      stack,
      content_type: "text/markdown; charset=utf-8",
      bytes: statSync(path.join(root, source)).size,
      copy_button: true,
      self_contained: true,
    },
  ];
});

// Redirects must land directly on a declared page and cannot shadow content.
const pagePaths = new Set([
  ...publish.flatMap((entry) => [entry.path, entry.markdown_path]),
  ...copyButton.map((entry) => entry.path),
  ...SITE_OWNED_PATHS,
  ...frameworks.map((entry) => `/integrations/${entry.id}`),
  PLATFORM_INDEX_PATH,
  ...platforms.flatMap((entry) => (entry.path === null ? [] : [entry.path, entry.markdown_path])),
]);
const redirectPaths = new Set();
for (const redirect of SITE_REDIRECTS) {
  if (
    !redirect.from.startsWith("/") ||
    redirect.from.startsWith("//") ||
    pagePaths.has(redirect.from) ||
    redirectPaths.has(redirect.from) ||
    !pagePaths.has(redirect.to) ||
    redirect.status !== 301
  ) {
    throw new Error(`${TARGET}: invalid permanent redirect ${JSON.stringify(redirect)}`);
  }
  redirectPaths.add(redirect.from);
}

const contract = {
  // v2 added `markdown_path` to every entry rendered from a source here: the
  // site must serve the raw markdown at that URL, because the agent directions
  // link it instead of the page. v3 adds `agent_discovery` — /llms.txt and
  // /openapi.yaml served verbatim from sources here, the /agents page, and the
  // head links. A version bump rather than an additive field both times,
  // because the skills and directions generated alongside the contract link
  // these URLs: a site that ignored the section would 404 links already
  // running in other people's editors. v4 adds the /btcpay page (the plugin
  // README rendered as the BTCPay Server home) and `assets[]`, the images a
  // published source embeds, served verbatim under /assets/. A bump again:
  // the README links nothing the site does not already serve, but a site that
  // ignored `assets[]` would render the BTCPay home with eight broken images.
  // v5 adds `frameworks[]`: one row per /integrations/<id> landing page, with
  // the quickstart, payload, install line, example and demo port the page
  // renders, each gated here against the manifest, the payload list, the
  // demo catalog and the filesystem. A bump because the site's landing
  // template reads the table instead of a hand-kept list: a site on v4 has
  // no framework pages, and one that half-read v5 would render a page for a
  // framework whose payload it does not serve. v7 turns each
  // /agent-directions/<stack>.md into a cover (kind `agent-directions-cover`)
  // and moves the full directions to /agent-directions/<stack>/full.md
  // (`full_path`, and `agent_full_path` on each framework row), which is what
  // the copy button copies. A bump because a site on v6 would serve no full
  // file, leaving every cover's curl line a 404, and its copy button would
  // copy the cover. v8 adds `platforms[]` (the /platforms index and one
  // /platforms/<id> page per row, each a header from the row above its guide)
  // and `tested` on every framework row, from trials/passed.json. A
  // bump because the published guides link /platforms: a site on v7 would
  // 404 them. v9 adds `type` and `capabilities` to every frameworks[] row,
  // and recipe rows whose agent_stack, agent_payload_path, agent_full_path,
  // example_path and example_url are null. A bump because a site on v8 would
  // draw a copy button and an example link from those nulls. v10 lets a
  // recipe row carry agent directions: the five recipes get an agent_stack
  // and a payload that inlines the recipe, and still no example app. A bump
  // because a site on v9 treats every recipe row as having no directions, so
  // it would publish the payloads but hide their copy buttons. v11 adds
  // via-btcpay rows (Odoo, Magento): no example app, no shared checkout
  // demo, and a `tested` from a BTCPay-route run (`via: "btcpay-route"`, the
  // `store` and `btcpay` versions, and the plugin's version as `release`). A
  // bump because a site on v10 requires an example on every non-recipe row.
  // v12 adds `variant_of`, `variant_key` and `variant_label` to platforms[]:
  // Vercel with no framework is a variant of Vercel, one card with a chooser
  // on its page and `?kind=<key>` to open a variant. A bump because a site
  // on v11 would draw two Vercel cards with one logo. v13 adds the `dotnet`
  // family (C# and .NET) to frameworks[], first for nopCommerce; the site
  // groups it under "C# & .NET" and renders `install` verbatim. A bump
  // because a site on v12 has no group for the new family value. v14 adds the
  // `go` family for the Go row, for the same reason: the site needs a "Go"
  // group before it can place the row.
  contract_version: 14,
  // The library release this documentation set belongs to. The site publishes
  // one release at a time; `docs_manifest_version` moves only when the shape of
  // the manifest itself changes.
  release_version: release,
  docs_manifest_version: manifest.version,
  generated_by: "tools/docs/generate-site-contract.mjs",
  how_to_update: "docs/internal/site-build.md",
  publish: [...publish, ...copyButton],
  // The framework landing pages (contract v5). Render one page per row at
  // /integrations/<id>; the copy button copies `agent_full_path`, a link for
  // an agent to follow is `agent_payload_path` (the cover), the
  // "read the guide" link is `quickstart_path`, the "finished example" link
  // is `example_url`. `video` is null until a speed-run exists (hide the
  // slot), an absolute URL, or an `assets[]` path to serve. When
  // `shared_checkout_demo` is false the page shows the video and screenshots
  // instead of the shared checkout panel. Since v9, show `type` on every card
  // and page and `capabilities` as the page's "How it runs" list; a recipe row
  // has no copy button and no example link, and `quickstart_path` is its recipe.
  frameworks,
  // Where people build and host (contract v8). Render /platforms as the index
  // and one page per row whose `path` is not null; docs/internal/site-build.md
  // has the layout. `status` is "tested" only when `tested` names a passing
  // live run; "guide" rows are documented, "planned" rows have no page yet.
  platforms_index: {
    path: PLATFORM_INDEX_PATH,
    method_guide_path: "/guides/how-we-test-platforms",
  },
  platforms,
  // Images embedded by a publish[] entry (contract v4). Serve `source`'s bytes
  // at `path` with `content_type`; the renderer maps the source's relative
  // <img src> to `path`, in the page and in the markdown twin alike.
  assets: servedAssets,
  // Pages openreceive.org authors and owns. The agent directions link to these,
  // so removing or renaming one breaks a payload that is already pasted into
  // other people's editors and cannot be recalled.
  site_owned: SITE_OWNED_PATHS.map((urlPath) => ({ path: urlPath, must_exist: true })),
  // Permanent redirects imported by the site alongside the framework routes.
  // The existing v6 shape is unchanged; each must_exist obligation is required.
  site_redirects: SITE_REDIRECTS.map((redirect) => ({ ...redirect, must_exist: true })),
  // Machine-discovery surface for coding agents (contract v3). `artifacts` are
  // served verbatim — the named source's exact bytes at `path`, with
  // `content_type`, no rendering and no chrome. `head_links` are obligations on
  // rendered pages: every page carries <link rel="describedby" href="/llms.txt">,
  // and every publish[] entry with a `markdown_path` links it as
  // <link rel="alternate" type="text/markdown" href="...">. `skills` points at
  // the installable agent skills this repo ships; the /agents page in
  // publish[] explains them to people.
  agent_discovery: {
    artifacts: AGENT_ARTIFACTS.map((artifact) => ({
      ...artifact,
      bytes: statSync(path.join(root, artifact.source)).size,
    })),
    head_links: {
      describedby: "/llms.txt",
      markdown_alternates: true,
    },
    skills: {
      repository: "https://github.com/OpenReceive/openreceive",
      names: ["integrate-openreceive", "debug-openreceive-payment"],
      claude_code: "/plugin marketplace add OpenReceive/openreceive",
      skills_cli: "npx skills add OpenReceive/openreceive",
    },
  },
  // Contributor documentation. Never publish these: they describe unreleased
  // internals, release keys and forbidden changes.
  never_publish: manifest.docs
    .filter((doc) => !doc.public)
    .map((doc) => ({ source: doc.source_path, slug: doc.slug })),
};

const serialized = `${JSON.stringify(contract, null, 2)}\n`;
const absolute = path.join(root, TARGET);
const current = (() => {
  try {
    return readFileSync(absolute, "utf8");
  } catch {
    return null;
  }
})();

if (check && current !== serialized) {
  console.error(`error: ${TARGET} is stale. Run \`npm run generate:site-contract\`.`);
  process.exit(1);
}
if (!check && current !== serialized) writeFileSync(absolute, serialized);

console.log(
  `${check ? "Checked" : "Wrote"} ${TARGET}: ${publish.length} routes, ` +
    `${copyButton.filter((entry) => entry.copy_button).length} copy payloads, ${copyButton.filter((entry) => !entry.copy_button).length} covers, ${frameworks.length} frameworks, ${platforms.length} platforms, ${servedAssets.length} assets, ${contract.never_publish.length} never-publish.`,
);

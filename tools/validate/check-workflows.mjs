#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { COMPOSER_PACKAGES } from "../release/composer-release.mjs";

const root = process.cwd();
const workflowDirectory = ".github/workflows";

// Every workflow file must be listed here: the validator scans the directory
// and fails on files it has no expectations for, so a new workflow cannot
// land unvalidated.
const requiredWorkflows = {
  "btcpay-compatibility.yml": ["npm ci", "npm run test:btcpay:latest"],
  "wordpress.yml": [
    "compose.testkit.yml up --build -d --wait",
    "npm run test:wordpress",
    "npm run check:wordpress",
    "npm run test:e2e:wordpress",
    "down -v",
    // A brand-new shop saving a wallet code against the strict test wallet:
    // the job that fails on the 0.6.8 to 0.6.10 plugin.
    "npm run test:live:wordpress:strict",
  ],
  // The one workflow that may hold a wallet or swap code (see liveWalletWorkflow).
  "live-wallet.yml": ["npm ci", "npm run build:packages", "npm run test:live:gate"],
  "ci.yml": [
    "bash packages/dotnet/docker/test-unit.sh",
    "npm run test:e2e:btcpay:smoke",
    "npm run test:dotnet:nopcommerce",
    // The per-push gate is package.json's test:ci:core, asserted by name so
    // its step list lives in exactly one place.
    "npm run test:ci:core",
    // Per-push browser smoke: one real checkout through the node-express
    // demo in Chromium (full spec matrix stays in the weekly demos lane).
    "npm run test:e2e:smoke",
    // Per-push browser lab: the checkout and its wrappers in Chromium, WebKit
    // and Firefox (tests/real-browser-*.test.mjs).
    "npm run test:browsers",
    "npm run test:package-assets",
    "npm run test:orms",
    // The Supabase repository over PostgREST, the storage Lovable apps use.
    "npm run test:supabase",
    // @openreceive/medusa in a real Medusa 2 server.
    "npm run test:medusa",
    "tools/ci/ruby-tests.sh",
    "tools/ci/ruby-gem-build.sh",
    // The Python engine (packages/python/openreceive): pytest on 3.10 and 3.13
    // against SQLite plus the Postgres and MySQL service containers, then the
    // cross-language conformance harness.
    "tools/ci/python-tests.sh",
    // The Rails example must run per-push, not only in the weekly demos lane
    // (a schema break in it once shipped unexecuted).
    "bin/ci",
    // The C# engine (BTCPay plugin): vector conformance + kernel tests, in its
    // own job because compiling BTCPay Server is slow.
    // The PHP engine (packages/php/openreceive): PHPUnit on 8.2 and 8.4 with
    // Postgres and MySQL service containers, plus the conformance harness.
    "tools/ci/php-tests.sh",
    // The Go engine (packages/go): every test under the race detector on SQLite,
    // Postgres, MySQL and MariaDB.
    "tools/ci/go-tests.sh",
    // Every engine's wallet client against a wallet that refuses a malformed
    // request (the 0.6.8 to 0.6.10 defect), on a relay inside the job.
    "npm run test:strict-wallet",
    // Advisories against the packages the PHP ZIPs bundle.
    "tools/ci/php-bundled-audit.sh",
  ],
  "conformance.yml": [
    "npm run validate",
    "npm run check:generated",
    "npm run test:js",
    "tools/ci/ruby-tests.sh",
  ],
  "demos.yml": [
    "npm run check:demo-containers",
    "npm run build:packages",
    "npm run build:demo",
    "npm run scan:client-bundles",
    // The standalone checkout build (build:packages' last step) stays
    // self-contained and its MANIFEST matches the workspace version.
    "npm run check:standalone",
    // Weekly full Playwright matrix (ci.yml runs only the smoke spec).
    "npm run test:e2e",
    "bin/ci",
    // The plain-PHP demo: its bin/ci HTTP smoke and the browser smoke spec
    // through the same Vite front door as the Node and Python stacks.
    "npm run test:e2e:smoke:php-plain",
  ],
  "provider-registry.yml": [
    "npm run validate",
    "node --import tsx --test tests/provider-data.test.mjs",
  ],
  "security.yml": ["npm run scan:secrets", "npm run check:workflows"],
  "release.yml": [
    "npm run check:release",
    "npm run build:standalone",
    "npm run test:package-smoke",
    // Together with ci.yml these cover all of `npm run test:ci`; release:publish
    // relies on that to skip the local suite when both are green on HEAD.
    "npm run check:demo-containers",
    "npm run test -w @openreceive/example-buttons-rails",
    "npm run build:demo",
    "npm run scan:client-bundles",
    "npm run check:standalone",
    "does not match package.json version",
    "Release dry run complete",
  ],
  // The one workflow that publishes. RubyGems trusts this filename (with the
  // `rubygems` environment) as the gems' trusted publisher, so its checks
  // below are part of the trust boundary.
  "publish-gems.yml": ["does not match package.json version", "gem build", "gem push"],
  // What the gems, PyPI, Composer and NuGet publishers call first: CI and
  // Release Dry Run green on the commit, or nothing is published.
  "require-green.yml": [
    "for workflow in ci.yml release.yml; do",
    '--commit "$GITHUB_SHA"',
    "refusing to publish",
  ],
  // The PyPI twin: trusted publishing through the `pypi` environment, the
  // same build the maintainer runs locally, one `uv publish`.
  "publish-pypi.yml": [
    "does not match package.json version",
    "tools/release/pypi-release.mjs build",
    "npm run build:standalone",
    "uv publish",
  ],
  // The NuGet twin: trusted publishing through the `nuget` environment
  // (NuGet/login exchanges the OIDC token for a short-lived key), both
  // project versions checked against the tag, the engine pushed first.
  "publish-nuget.yml": [
    "does not match package.json version",
    "dotnet pack",
    "--skip-duplicate",
    "dotnet nuget push",
  ],
  // The npm twin: trusted publishing through the `npm` environment, after CI
  // and Release Dry Run passed on the same commit, through the same publisher
  // the maintainer runs locally.
  "publish-npm.yml": [
    "does not match package.json version",
    '--commit "$GITHUB_SHA"',
    "npm ci",
    "tools/release/npm-release.mjs publish",
  ],
  // The Composer twin: no registry token exists — Packagist reads tags on the
  // two read-only split repositories, so the workflow builds the splits and
  // pushes them with deploy keys released by the `packagist` environment.
  "publish-composer.yml": [
    "does not match package.json version",
    "tools/release/composer-release.mjs build",
    "tools/release/composer-release.mjs publish",
  ],
  // The WordPress.org twin: no registry API — the plugin directory is a
  // Subversion repository, committed with the SVN password the `wordpress-org`
  // environment releases. It publishes the ZIP attached to the GitHub release.
  "publish-wordpress.yml": [
    "does not match package.json version",
    "gh release download",
    "tools/release/wordpress-plugin.mjs publish",
  ],
};

// RubyGems.org's three trusted-publisher entries name this file and this
// environment; the environment requires a human approval and admits only v*
// tags. Any other workflow that ran `gem push` would be a second, ungated
// publisher, so the string is allowed here and nowhere else.
const gemPublishWorkflow = "publish-gems.yml";
const gemPublishEnvironment = "rubygems";
// PyPI's trusted-publisher entry names this file and this environment the same
// way; `uv publish` (and `twine upload`) are allowed here and nowhere else.
const pypiPublishWorkflow = "publish-pypi.yml";
const pypiPublishEnvironment = "pypi";
const pypiPushTexts = ["uv publish", "twine upload"];
// nuget.org's trusted publishing policy names this file and this environment.
const nugetPublishWorkflow = "publish-nuget.yml";
const nugetPublishEnvironment = "nuget";
const nugetPushText = "dotnet nuget push";
// npm's trusted-publisher entries (one per package) name this file and this
// environment; the release script's publish command runs here and nowhere else.
const npmPublishWorkflow = "publish-npm.yml";
const npmPublishEnvironment = "npm";
const npmPushText = "npm-release.mjs publish";
// The split-repository push for Packagist: the deploy keys live in the
// `packagist` environment and only this workflow may run the publish command.
const composerPublishWorkflow = "publish-composer.yml";
const composerPublishEnvironment = "packagist";
const composerPushText = "composer-release.mjs publish";
// One deploy key per split repository the release tool pushes to.
const composerDeployKeys = COMPOSER_PACKAGES.map(
  (pkg) => `COMPOSER_${pkg.short.toUpperCase()}_SSH_KEY`,
);
// The Subversion commit to WordPress.org: the SVN password lives in the
// `wordpress-org` environment and only this workflow may run the publisher.
const wordpressPublishWorkflow = "publish-wordpress.yml";
const wordpressPublishEnvironment = "wordpress-org";
const wordpressPushText = "wordpress-plugin.mjs publish";

// The live wallet gate: the one workflow that may read a wallet code or a swap
// code. They live in the `live-wallet` environment, which admits v* tags and
// master only, so a pull request (a fork's or Dependabot's) can never read
// them. Every other workflow runs on the test wallet and holds no code.
const liveWalletWorkflow = "live-wallet.yml";
const liveWalletEnvironment = "live-wallet";
const liveCodeNames = ["NWC_URI", "LSC_URI_PRIMARY", "LSC_URI_BACKUP"];
// Wallet and swap codes from a workflow expression or secret: forbidden
// everywhere but liveWalletWorkflow.
const liveCodeText = [
  "NWC_URI: $",
  "NWC_URI: ${{",
  "secrets.NWC_URI",
  "LSC_URI_PRIMARY: $",
  "LSC_URI_BACKUP: $",
  "secrets.LSC_URI_PRIMARY",
  "secrets.LSC_URI_BACKUP",
];

const forbiddenText = [
  "pull_request_target",
  "secrets.CLOUDFLARE_API_TOKEN",
  "secrets.DEPLOY_SSH_KEY",
  "secrets.WIREGUARD",
  "npm publish",
  "docker push",
  "gh release create",
  // The repo's own npm/gem publish entry points: workflows may dry-run
  // releases but never publish through these; the gems publish only through
  // `gem push` in publish-gems.yml (see gemPublishWorkflow).
  "npm run release:publish",
  "npm run release:gem:publish",
  "npm run release:pypi:publish",
  "npm run release:composer:publish",
  "npm run release:wordpress:publish",
];
const gemPushText = "gem push";

// The Ruby engine lanes run only inside ruby:* containers.
const containerOnlyCommands = ["tools/ci/ruby-tests.sh", "tools/ci/ruby-gem-build.sh"];

const SHA_PINNED_USES = /^[\w.-]+\/[\w.-]+(?:\/[\w./-]+)?@[0-9a-f]{40}$/;

const findings = [];

function fail(message) {
  findings.push(message);
}

function expect(condition, message) {
  if (!condition) fail(message);
}

function readWorkflow(relativePath) {
  const absolute = path.join(root, relativePath);
  if (!existsSync(absolute)) {
    fail(`${relativePath}: missing workflow`);
    return { text: "", workflow: {} };
  }

  const text = readFileSync(absolute, "utf8");
  try {
    const workflow = parseYaml(text);
    return {
      text,
      workflow: workflow === null ? {} : workflow,
    };
  } catch (error) {
    fail(`${relativePath}: ${error.message}`);
    return { text, workflow: {} };
  }
}

/**
 * Every command a workflow runs, INCLUDING the ones inside the local composite
 * actions it uses. Without following `uses: ./.github/actions/*`, extracting a
 * shared setup block would silently drop its commands out of the per-workflow
 * expectations below — the check would keep passing while it stopped checking.
 */
function workflowCommands(workflow) {
  const commands = [];
  const jobs = workflow.jobs === undefined ? {} : workflow.jobs;
  for (const job of Object.values(jobs)) {
    for (const step of job.steps ?? []) {
      if (typeof step.run === "string") commands.push(step.run);
      if (typeof step.uses === "string" && step.uses.startsWith("./")) {
        commands.push(...localActionCommands(step.uses));
      }
    }
  }
  return commands;
}

function localActionCommands(uses) {
  for (const filename of ["action.yml", "action.yaml"]) {
    const actionPath = path.join(root, uses.slice(2), filename);
    if (!existsSync(actionPath)) continue;
    const action = parseYaml(readFileSync(actionPath, "utf8"));
    return (action.runs?.steps ?? [])
      .map((step) => step.run)
      .filter((run) => typeof run === "string");
  }
  throw new Error(`local action ${uses} has no action.yml`);
}

function containerImage(job) {
  if (typeof job.container === "string") return job.container;
  if (typeof job.container?.image === "string") return job.container.image;
  return undefined;
}

// A job that holds an environment or an OIDC token leaves no checkout token in .git/config.
function checkGatedCheckouts(relativePath, workflow) {
  for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
    if (job.environment === undefined && job.permissions?.["id-token"] !== "write") continue;
    for (const step of job.steps ?? []) {
      if (typeof step.uses !== "string" || !step.uses.startsWith("actions/checkout@")) continue;
      expect(
        step.with?.["persist-credentials"] === false,
        `${relativePath}: ${jobName} holds an environment or an OIDC token, so its checkout must set persist-credentials: false`,
      );
    }
  }
}

function checkActionPins(relativePath, workflow, text) {
  const jobs = workflow.jobs === undefined ? {} : workflow.jobs;
  for (const [jobName, job] of Object.entries(jobs)) {
    for (const step of job.steps ?? []) {
      if (typeof step.uses !== "string") continue;
      // Local composite actions have no remote ref to pin.
      if (step.uses.startsWith("./")) continue;
      expect(
        SHA_PINNED_USES.test(step.uses),
        `${relativePath}: ${jobName} uses ${step.uses} — actions must be pinned to a full commit SHA`,
      );
    }
  }

  // A pinned SHA is unreadable on its own: the source line must keep the
  // resolved version as a trailing comment.
  for (const line of text.split("\n")) {
    const uses = line.match(/^\s*-?\s*uses:\s*(\S+)/);
    if (uses === null || uses[1].startsWith("./")) continue;
    expect(
      /#\s*v\d/.test(line),
      `${relativePath}: "${line.trim()}" must keep a "# vX" comment naming the pinned version`,
    );
  }
}

// A local composite action runs inside every workflow that uses it, so the
// rules for a workflow's own steps hold for its steps too: each action it
// uses is pinned to a commit, and it carries none of the text that only one
// workflow may hold. Until 0.6.19 the pin check stopped at `uses: ./…` and
// never opened the action behind it.
function checkLocalActions() {
  const directory = ".github/actions";
  if (!existsSync(path.join(root, directory))) return;
  for (const entry of readdirSync(path.join(root, directory), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const filename =
      ["action.yml", "action.yaml"].find((name) =>
        existsSync(path.join(root, directory, entry.name, name)),
      ) ?? "action.yml";
    const relativePath = `${directory}/${entry.name}/${filename}`;
    const { text, workflow: action } = readWorkflow(relativePath);
    expect(
      action.runs?.using === "composite",
      `${relativePath}: a local action must be a composite action`,
    );
    checkActionPins(relativePath, { jobs: { steps: { steps: action.runs?.steps } } }, text);
    for (const forbidden of [
      ...forbiddenText,
      ...liveCodeText,
      "secrets.",
      gemPushText,
      composerPushText,
      wordpressPushText,
      npmPushText,
      ...pypiPushTexts,
      nugetPushText,
    ]) {
      expect(
        !text.includes(forbidden),
        `${relativePath}: forbidden text ${forbidden} (a local action runs in every workflow that uses it)`,
      );
    }
  }
}

function checkContainerLanes(relativePath, workflow) {
  const jobs = workflow.jobs === undefined ? {} : workflow.jobs;
  for (const [jobName, job] of Object.entries(jobs)) {
    if ((job.steps ?? []).some((step) => step.run?.includes("npm run test:package-assets"))) {
      const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8"));
      const version = lock.packages["node_modules/@playwright/test"].version;
      expect(
        containerImage(job) === `mcr.microsoft.com/playwright:v${version}-noble`,
        `${relativePath}: ${jobName} must use the Docker browser image matching locked Playwright`,
      );
    }
    const runsRubyLane = (job.steps ?? []).some(
      (step) =>
        typeof step.run === "string" &&
        containerOnlyCommands.some((command) => step.run.includes(command)),
    );
    if (!runsRubyLane) continue;
    const image = containerImage(job);
    expect(
      typeof image === "string" && image.startsWith("ruby:"),
      `${relativePath}: ${jobName} runs the Ruby lane and must run inside a ruby:* container`,
    );
    const usesHostRubySetup = (job.steps ?? []).some(
      (step) => typeof step.uses === "string" && step.uses.startsWith("ruby/setup-ruby"),
    );
    expect(
      !usesHostRubySetup,
      `${relativePath}: ${jobName} must not install Ruby on the runner host`,
    );
  }
}

// The trusted-publisher contract: every job runs in the gated environment,
// requests the OIDC token and nothing more, and only a v* tag can start it.
const requireGreenWorkflow = "require-green.yml";
const TAG_ONLY = "startsWith(github.ref, 'refs/tags/v')";

// A publishing workflow's first job is the call to require-green.yml, and
// every other job waits for it and runs for a v* tag only. Returns the
// workflow without that job, for the registry's own contract below.
function withoutGreenJob(relativePath, workflow) {
  const { green, ...publishing } = workflow.jobs ?? {};
  const permissions = green?.permissions ?? {};
  expect(
    green?.uses === `./.github/workflows/${requireGreenWorkflow}` &&
      Object.keys(green).sort().join(",") === "permissions,uses" &&
      permissions.actions === "read" &&
      permissions.contents === "read" &&
      Object.keys(permissions).length === 2,
    `${relativePath}: the green job must be exactly the call to ${requireGreenWorkflow} with actions: read + contents: read`,
  );
  expect(
    Object.keys(publishing).length > 0,
    `${relativePath}: no publishing job beside the green job`,
  );
  for (const [jobName, job] of Object.entries(publishing)) {
    expect(
      job.needs === "green" || (Array.isArray(job.needs) && job.needs.includes("green")),
      `${relativePath}: ${jobName} must need the green job, so nothing is published before CI and Release Dry Run passed`,
    );
    expect(
      job.if === TAG_ONLY,
      `${relativePath}: ${jobName} must run for v* tags only (if: ${TAG_ONLY})`,
    );
  }
  return { ...workflow, jobs: publishing };
}

// The check itself: it reads run results and nothing else. No environment, no
// secret, no checkout; one job whose token can read Actions and contents.
function checkRequireGreenWorkflow(relativePath, workflow) {
  const triggers = Object.keys(workflow.on ?? {}).sort();
  expect(
    triggers.join(",") === "workflow_call,workflow_dispatch",
    `${relativePath}: triggers must be exactly workflow_call and manual dispatch`,
  );
  const jobs = Object.entries(workflow.jobs ?? {});
  expect(jobs.length === 1, `${relativePath}: must have exactly one job`);
  for (const [jobName, job] of jobs) {
    const permissions = job.permissions ?? {};
    expect(
      permissions.actions === "read" &&
        permissions.contents === "read" &&
        Object.keys(permissions).length === 2,
      `${relativePath}: ${jobName} permissions must be exactly actions: read + contents: read`,
    );
    expect(
      job.environment === undefined && job.env === undefined,
      `${relativePath}: ${jobName} must hold no environment and no job-wide env`,
    );
    const steps = job.steps ?? [];
    expect(
      steps.length === 1 &&
        steps[0].uses === undefined &&
        Object.keys(steps[0].env ?? {}).join(",") === "GH_TOKEN",
      `${relativePath}: ${jobName} must be the one check step, with the workflow's own token and nothing else`,
    );
  }
}

function checkGemPublishWorkflow(relativePath, workflow) {
  const tags = workflow.on?.push?.tags;
  expect(
    Array.isArray(tags) && tags.length === 1 && tags[0] === "v*",
    `${relativePath}: push trigger must be exactly the v* tags`,
  );
  const jobs = workflow.jobs === undefined ? {} : workflow.jobs;
  for (const [jobName, job] of Object.entries(jobs)) {
    expect(
      job.environment === gemPublishEnvironment,
      `${relativePath}: ${jobName} must run in the ${gemPublishEnvironment} environment`,
    );
    const permissions = job.permissions === undefined ? {} : job.permissions;
    expect(
      permissions.contents === "read" &&
        permissions["id-token"] === "write" &&
        Object.keys(permissions).length === 2,
      `${relativePath}: ${jobName} permissions must be exactly contents: read + id-token: write`,
    );
    expect(
      typeof containerImage(job) === "string" && containerImage(job).startsWith("ruby:"),
      `${relativePath}: ${jobName} must build and push inside a ruby:* container`,
    );
  }
}

// The PyPI trusted-publisher contract: every job runs in the gated
// environment, requests the OIDC token and nothing more, and only a v* tag can
// start it. No container requirement — uv ships as a static binary and the
// build is `uv build`, so the runner host is the toolchain.
function checkPypiPublishWorkflow(relativePath, workflow) {
  const tags = workflow.on?.push?.tags;
  expect(
    Array.isArray(tags) && tags.length === 1 && tags[0] === "v*",
    `${relativePath}: push trigger must be exactly the v* tags`,
  );
  const jobs = workflow.jobs === undefined ? {} : workflow.jobs;
  for (const [jobName, job] of Object.entries(jobs)) {
    expect(
      job.environment === pypiPublishEnvironment,
      `${relativePath}: ${jobName} must run in the ${pypiPublishEnvironment} environment`,
    );
    const permissions = job.permissions === undefined ? {} : job.permissions;
    expect(
      permissions.contents === "read" &&
        permissions["id-token"] === "write" &&
        Object.keys(permissions).length === 2,
      `${relativePath}: ${jobName} permissions must be exactly contents: read + id-token: write`,
    );
    const publishes = (job.steps ?? []).some(
      (step) => typeof step.run === "string" && step.run.includes("uv publish"),
    );
    expect(
      !publishes ||
        (job.steps ?? []).some(
          (step) =>
            typeof step.run === "string" && step.run.includes("--trusted-publishing always"),
        ),
      `${relativePath}: ${jobName} must publish with --trusted-publishing always (never a stored token)`,
    );
  }
}

// The NuGet trusted-publishing contract, like PyPI's: every job runs in the
// gated environment, requests the OIDC token and nothing more, only a v* tag
// can start it, and the push uses the key NuGet/login minted, never a secret.
function checkNugetPublishWorkflow(relativePath, workflow, text) {
  const tags = workflow.on?.push?.tags;
  expect(
    Array.isArray(tags) && tags.length === 1 && tags[0] === "v*",
    `${relativePath}: push trigger must be exactly the v* tags`,
  );
  for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
    expect(
      job.environment === nugetPublishEnvironment,
      `${relativePath}: ${jobName} must run in the ${nugetPublishEnvironment} environment`,
    );
    const permissions = job.permissions ?? {};
    expect(
      permissions.contents === "read" &&
        permissions["id-token"] === "write" &&
        Object.keys(permissions).length === 2,
      `${relativePath}: ${jobName} permissions must be exactly contents: read + id-token: write`,
    );
  }
  expect(
    !text.includes("secrets."),
    `${relativePath}: must not read a stored secret (the API key comes from NuGet/login)`,
  );
  expect(
    text.includes("steps.login.outputs.NUGET_API_KEY"),
    `${relativePath}: must push with the key NuGet/login minted`,
  );
}

// The npm trusted-publisher contract: every job runs in the gated environment
// and only a v* tag can start it, also by hand. The job requests the OIDC token
// and may read Actions runs (to see CI and Release Dry Run pass on its commit),
// nothing more, and its publish step is handed no token: npm must take the
// upload on the OIDC identity alone.
function checkNpmPublishWorkflow(relativePath, workflow) {
  const tags = workflow.on?.push?.tags;
  expect(
    Array.isArray(tags) && tags.length === 1 && tags[0] === "v*",
    `${relativePath}: push trigger must be exactly the v* tags`,
  );
  const jobs = workflow.jobs === undefined ? {} : workflow.jobs;
  for (const [jobName, job] of Object.entries(jobs)) {
    expect(
      job.if === "startsWith(github.ref, 'refs/tags/v')",
      `${relativePath}: ${jobName} must restrict manual dispatch to v* tags too`,
    );
    expect(
      job.environment === npmPublishEnvironment,
      `${relativePath}: ${jobName} must run in the ${npmPublishEnvironment} environment`,
    );
    const permissions = job.permissions === undefined ? {} : job.permissions;
    expect(
      permissions.contents === "read" &&
        permissions["id-token"] === "write" &&
        permissions.actions === "read" &&
        Object.keys(permissions).length === 3,
      `${relativePath}: ${jobName} permissions must be exactly contents: read + id-token: write + actions: read`,
    );
    const steps = job.steps ?? [];
    const publishAt = steps.findIndex((step) => step.run?.includes(npmPushText));
    const gateAt = steps.findIndex((step) =>
      step.name?.includes("Require green CI and Release Dry Run"),
    );
    expect(
      publishAt === -1 || (gateAt !== -1 && gateAt < publishAt),
      `${relativePath}: ${jobName} must check CI and Release Dry Run before it publishes`,
    );
    for (const step of steps) {
      expect(
        step.env?.NODE_AUTH_TOKEN === undefined &&
          step.env?.NPM_TOKEN === undefined &&
          step.with?.["registry-url"] === undefined,
        `${relativePath}: ${jobName} must publish on the OIDC identity alone (no npm token, no registry-url)`,
      );
    }
  }
}

// The Composer split-push contract: every job runs in the gated environment
// with read-only contents (the deploy keys, not GITHUB_TOKEN, are what push),
// and only a v* tag can start it. The keys are secrets the environment releases
// after approval; GITHUB_TOKEN could never reach the split repositories anyway.
function checkComposerPublishWorkflow(relativePath, workflow) {
  const tags = workflow.on?.push?.tags;
  expect(
    Array.isArray(tags) && tags.length === 1 && tags[0] === "v*",
    `${relativePath}: push trigger must be exactly the v* tags`,
  );
  const bootstrap = workflow.on?.workflow_dispatch?.inputs?.bootstrap;
  expect(
    bootstrap?.type === "boolean" && bootstrap.default === false,
    `${relativePath}: bootstrap must be an opt-in boolean`,
  );
  const jobs = workflow.jobs === undefined ? {} : workflow.jobs;
  for (const [jobName, job] of Object.entries(jobs)) {
    expect(
      job.if === "startsWith(github.ref, 'refs/tags/v')",
      `${relativePath}: ${jobName} must restrict manual dispatch to v* tags too`,
    );
    expect(
      job.environment === composerPublishEnvironment,
      `${relativePath}: ${jobName} must run in the ${composerPublishEnvironment} environment`,
    );
    const permissions = job.permissions === undefined ? {} : job.permissions;
    expect(
      permissions.contents === "read" && Object.keys(permissions).length === 1,
      `${relativePath}: ${jobName} permissions must be exactly contents: read`,
    );
    const publisher = job.steps?.find((step) =>
      step.run?.includes("tools/release/composer-release.mjs publish"),
    );
    for (const secret of composerDeployKeys) {
      expect(
        publisher?.env?.[secret] === `\${{ secrets.${secret} }}`,
        `${relativePath}: ${jobName} must wire the ${secret} environment secret`,
      );
    }
    // The keys and the bootstrap switch, and no other value, reach the step.
    expect(
      Object.keys(publisher?.env ?? {}).length === composerDeployKeys.length + 1,
      `${relativePath}: ${jobName} publish step must receive the ${composerDeployKeys.length} deploy keys, COMPOSER_BOOTSTRAP and nothing else`,
    );
    expect(
      publisher?.env?.COMPOSER_BOOTSTRAP ===
        // biome-ignore lint/suspicious/noTemplateCurlyInString: Literal GitHub Actions expression.
        "${{ github.event_name == 'workflow_dispatch' && inputs.bootstrap || false }}",
      `${relativePath}: only explicit manual bootstrap may skip Packagist verification`,
    );
  }
}

// The WordPress.org contract: the job runs in the gated environment with
// read-only contents (the SVN password, not GITHUB_TOKEN, is what commits), and
// it starts when a release is published or by hand. The environment admits
// only v* tags, so a manual run from a branch waits for no approval: it fails.
function checkWordpressPublishWorkflow(relativePath, workflow) {
  const triggers = Object.keys(workflow.on ?? {}).sort();
  expect(
    triggers.join(",") === "release,workflow_dispatch" &&
      workflow.on.release?.types?.length === 1 &&
      workflow.on.release.types[0] === "published",
    `${relativePath}: triggers must be exactly a published release and manual dispatch`,
  );
  const dryRun = workflow.on?.workflow_dispatch?.inputs?.dry_run;
  expect(
    dryRun?.type === "boolean" && dryRun.default === false,
    `${relativePath}: dry_run must be an opt-in boolean`,
  );
  const jobs = workflow.jobs === undefined ? {} : workflow.jobs;
  for (const [jobName, job] of Object.entries(jobs)) {
    expect(
      job.environment === wordpressPublishEnvironment,
      `${relativePath}: ${jobName} must run in the ${wordpressPublishEnvironment} environment`,
    );
    const permissions = job.permissions === undefined ? {} : job.permissions;
    expect(
      permissions.contents === "read" && Object.keys(permissions).length === 1,
      `${relativePath}: ${jobName} permissions must be exactly contents: read`,
    );
    const publisher = job.steps?.find((step) =>
      step.run?.includes("tools/release/wordpress-plugin.mjs publish"),
    );
    expect(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Literal GitHub Actions expression.
      publisher?.env?.WPORG_SVN_PASSWORD === "${{ secrets.WPORG_SVN_PASSWORD }}",
      `${relativePath}: ${jobName} must wire the WPORG_SVN_PASSWORD environment secret`,
    );
    expect(
      publisher?.env?.WPORG_DRY_RUN ===
        // biome-ignore lint/suspicious/noTemplateCurlyInString: Literal GitHub Actions expression.
        "${{ github.event_name == 'workflow_dispatch' && inputs.dry_run || false }}",
      `${relativePath}: only an explicit manual dry run may skip the commit`,
    );
  }
}

// The live wallet contract: the codes reach one step of one job, that job runs
// in the environment that holds them, and nothing a pull request can start
// runs this file. A push trigger would run it per commit, and each run makes
// invoices on a real wallet.
function checkLiveWalletWorkflow(relativePath, workflow) {
  const triggers = Object.keys(workflow.on ?? {}).sort();
  expect(
    triggers.join(",") === "workflow_call,workflow_dispatch",
    `${relativePath}: triggers must be exactly workflow_call (from release.yml) and manual dispatch`,
  );
  const jobs = workflow.jobs === undefined ? {} : workflow.jobs;
  for (const [jobName, job] of Object.entries(jobs)) {
    expect(
      job.environment === liveWalletEnvironment,
      `${relativePath}: ${jobName} must run in the ${liveWalletEnvironment} environment`,
    );
    const permissions = job.permissions === undefined ? {} : job.permissions;
    expect(
      permissions.contents === "read" && Object.keys(permissions).length === 1,
      `${relativePath}: ${jobName} permissions must be exactly contents: read`,
    );
    expect(
      job.env === undefined,
      `${relativePath}: ${jobName} must not set job-wide env; the codes go to the gate step only`,
    );
    const gate = (job.steps ?? []).filter((step) => step.env !== undefined);
    expect(
      gate.length === 1 && gate[0].run === "npm run test:live:gate",
      `${relativePath}: ${jobName} must pass the codes to the gate step and to no other step`,
    );
    for (const name of liveCodeNames) {
      expect(
        gate[0]?.env?.[name] === `\${{ secrets.${name} }}`,
        `${relativePath}: ${jobName} must wire the ${name} environment secret`,
      );
    }
    expect(
      Object.keys(gate[0]?.env ?? {}).length === liveCodeNames.length,
      `${relativePath}: ${jobName} gate step must receive the three codes and nothing else`,
    );
  }
}

/**
 * The one job that runs other Nodes on purpose: ci.yml's node-floor, which
 * builds on .nvmrc and then runs the packages on the oldest Nodes their
 * engines field allows, from its matrix.
 */
const NODE_FLOOR_JOBS = new Set(["ci.yml node-floor"]);
/** The Actions expression the node-floor job sets its Node from. */
const NODE_FLOOR_VERSION = ["$", "{{ matrix.node }}"].join("");

function checkNodeSetup(relativePath, workflow) {
  const jobs = workflow.jobs === undefined ? {} : workflow.jobs;
  for (const [jobName, job] of Object.entries(jobs)) {
    for (const step of job.steps ?? []) {
      if (typeof step.uses !== "string" || !step.uses.startsWith("actions/setup-node")) continue;
      if (
        NODE_FLOOR_JOBS.has(`${path.basename(relativePath)} ${jobName}`) &&
        step.with?.["node-version"] === NODE_FLOOR_VERSION
      ) {
        continue;
      }
      expect(
        step.with?.["node-version-file"] === ".nvmrc" && step.with?.["node-version"] === undefined,
        `${relativePath}: ${jobName} setup-node must use node-version-file: .nvmrc (single source of truth)`,
      );
    }
  }
}

const presentWorkflows = existsSync(path.join(root, workflowDirectory))
  ? readdirSync(path.join(root, workflowDirectory)).filter(
      (entry) => entry.endsWith(".yml") || entry.endsWith(".yaml"),
    )
  : [];

for (const entry of presentWorkflows) {
  expect(
    requiredWorkflows[entry] !== undefined,
    `${workflowDirectory}/${entry}: unknown workflow — add expectations for it in tools/validate/check-workflows.mjs`,
  );
}

for (const [fileName, requiredCommands] of Object.entries(requiredWorkflows)) {
  const relativePath = `${workflowDirectory}/${fileName}`;
  const { text, workflow } = readWorkflow(relativePath);
  if (fileName === "release.yml") {
    expect(
      workflow.jobs?.["btcpay-compatibility"]?.uses ===
        "./.github/workflows/btcpay-compatibility.yml",
      `${relativePath}: releases must run the upstream BTCPay compatibility workflow`,
    );
    expect(
      workflow.jobs?.["live-wallet"]?.uses === `./.github/workflows/${liveWalletWorkflow}`,
      `${relativePath}: releases must run the live wallet gate`,
    );
    // A called workflow reads its environment's secrets only when the caller
    // passes them. Without this line the gate's codes are empty strings and
    // GitHub reports no error: v0.6.12's first release run failed that way.
    expect(
      workflow.jobs?.["live-wallet"]?.secrets === "inherit",
      `${relativePath}: the live-wallet job must say "secrets: inherit", or the gate's codes reach it empty`,
    );
  }
  if (fileName === "btcpay-compatibility.yml") {
    expect(
      workflow.on?.push?.tags?.includes("btcpay-v*"),
      `${relativePath}: BTCPay release tags must check latest upstream compatibility`,
    );
    expect(
      Object.hasOwn(workflow.on ?? {}, "pull_request") &&
        workflow.on?.push?.branches?.includes("master"),
      `${relativePath}: pull requests and master pushes must check latest upstream compatibility`,
    );
    expect(
      Object.hasOwn(workflow.on ?? {}, "workflow_call") &&
        Object.hasOwn(workflow.on ?? {}, "workflow_dispatch") &&
        workflow.on?.schedule?.length > 0,
      `${relativePath}: upstream compatibility must be reusable, manual and scheduled`,
    );
    expect(
      !workflow.jobs?.["latest-stable"]?.["continue-on-error"] &&
        (workflow.jobs?.["latest-stable"]?.steps ?? []).every((step) => !step["continue-on-error"]),
      `${relativePath}: compatibility failures must fail the workflow`,
    );
  }
  const commands = workflowCommands(workflow);
  const allCommands = commands.join("\n");

  expect(
    typeof workflow.name === "string" && workflow.name.length > 0,
    `${relativePath}: missing workflow name`,
  );
  expect(workflow.on !== undefined, `${relativePath}: missing triggers`);
  expect(
    workflow.permissions?.contents === "read",
    `${relativePath}: contents permission must be read-only`,
  );
  const permissions = workflow.permissions === undefined ? {} : workflow.permissions;
  const jobs = workflow.jobs === undefined ? {} : workflow.jobs;
  expect(
    Object.keys(permissions).length === 1,
    `${relativePath}: workflow must not request extra permissions`,
  );
  expect(workflow.concurrency !== undefined, `${relativePath}: missing concurrency group`);
  expect(Object.keys(jobs).length > 0, `${relativePath}: missing jobs`);

  for (const command of requiredCommands) {
    expect(allCommands.includes(command), `${relativePath}: missing command ${command}`);
  }

  for (const forbidden of forbiddenText) {
    expect(!text.includes(forbidden), `${relativePath}: forbidden workflow text ${forbidden}`);
  }
  // `secrets: inherit` hands a called workflow every secret its caller can
  // read. One job may say it: the release's call of the live wallet gate.
  for (const [jobName, job] of Object.entries(jobs)) {
    const mayInherit = fileName === "release.yml" && jobName === "live-wallet";
    expect(
      job.secrets === undefined || (mayInherit && job.secrets === "inherit"),
      `${relativePath}: ${jobName} must not pass secrets to a called workflow (only release.yml's live-wallet job may, with "secrets: inherit")`,
    );
  }
  if (fileName === liveWalletWorkflow) {
    checkLiveWalletWorkflow(relativePath, workflow);
  } else {
    for (const forbidden of liveCodeText) {
      expect(
        !text.includes(forbidden),
        `${relativePath}: forbidden workflow text ${forbidden} (only ${liveWalletWorkflow} may hold a wallet or swap code)`,
      );
    }
  }
  if (fileName === requireGreenWorkflow) {
    checkRequireGreenWorkflow(relativePath, workflow);
  }
  if (fileName === gemPublishWorkflow) {
    checkGemPublishWorkflow(relativePath, withoutGreenJob(relativePath, workflow));
  } else {
    expect(
      !text.includes(gemPushText),
      `${relativePath}: forbidden workflow text ${gemPushText} (only ${gemPublishWorkflow} publishes gems)`,
    );
  }
  if (fileName === composerPublishWorkflow) {
    checkComposerPublishWorkflow(relativePath, withoutGreenJob(relativePath, workflow));
  } else {
    expect(
      !text.includes(composerPushText),
      `${relativePath}: forbidden workflow text ${composerPushText} (only ${composerPublishWorkflow} pushes the Composer splits)`,
    );
  }
  if (fileName === wordpressPublishWorkflow) {
    checkWordpressPublishWorkflow(relativePath, workflow);
  } else {
    expect(
      !text.includes(wordpressPushText),
      `${relativePath}: forbidden workflow text ${wordpressPushText} (only ${wordpressPublishWorkflow} commits to WordPress.org)`,
    );
  }
  if (fileName === npmPublishWorkflow) {
    checkNpmPublishWorkflow(relativePath, workflow);
  } else {
    expect(
      !text.includes(npmPushText),
      `${relativePath}: forbidden workflow text ${npmPushText} (only ${npmPublishWorkflow} publishes to npm)`,
    );
  }
  if (fileName === pypiPublishWorkflow) {
    checkPypiPublishWorkflow(relativePath, withoutGreenJob(relativePath, workflow));
  } else {
    for (const pushText of pypiPushTexts) {
      expect(
        !text.includes(pushText),
        `${relativePath}: forbidden workflow text ${pushText} (only ${pypiPublishWorkflow} publishes to PyPI)`,
      );
    }
  }

  if (fileName === nugetPublishWorkflow) {
    checkNugetPublishWorkflow(relativePath, withoutGreenJob(relativePath, workflow), text);
  } else {
    expect(
      !text.includes(nugetPushText),
      `${relativePath}: forbidden workflow text ${nugetPushText} (only ${nugetPublishWorkflow} publishes to nuget.org)`,
    );
  }

  checkActionPins(relativePath, workflow, text);
  checkGatedCheckouts(relativePath, workflow);
  checkContainerLanes(relativePath, workflow);
  checkNodeSetup(relativePath, workflow);
}

checkLocalActions();

const ciWorkflow = readWorkflow(`${workflowDirectory}/ci.yml`).workflow;
// The gate ci.yml runs must exist, and must still contain the checker that
// validates ci.yml itself — otherwise this file stops running on push.
const rootScripts = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).scripts ?? {};
expect(
  typeof rootScripts["test:ci:core"] === "string" &&
    rootScripts["test:ci:core"].includes("npm run check:workflows"),
  "package.json: test:ci:core must exist and include npm run check:workflows",
);
expect(
  ciWorkflow.on?.pull_request !== undefined,
  `${workflowDirectory}/ci.yml: missing pull_request trigger`,
);
expect(ciWorkflow.on?.push !== undefined, `${workflowDirectory}/ci.yml: missing push trigger`);
// The push trigger must watch the repository's actual default branch — a
// trigger on a nonexistent branch means push CI silently never runs.
expect(
  Array.isArray(ciWorkflow.on?.push?.branches) && ciWorkflow.on.push.branches.includes("master"),
  `${workflowDirectory}/ci.yml: push trigger must include the default branch (master)`,
);

for (const scheduled of ["conformance.yml", "demos.yml", "provider-registry.yml", "security.yml"]) {
  const workflow = readWorkflow(`${workflowDirectory}/${scheduled}`).workflow;
  expect(
    workflow.on?.schedule !== undefined,
    `${workflowDirectory}/${scheduled}: missing scheduled slow-lane trigger`,
  );
}

const releaseWorkflow = readWorkflow(`${workflowDirectory}/release.yml`).workflow;
expect(
  releaseWorkflow.on?.push?.tags !== undefined,
  `${workflowDirectory}/release.yml: missing tag pre-release trigger`,
);

if (findings.length > 0) {
  console.error("Workflow validation failed:");
  for (const finding of findings) console.error(`- ${finding}`);
  process.exit(1);
}

console.log(`Workflow validation passed for ${Object.keys(requiredWorkflows).length} workflow(s).`);

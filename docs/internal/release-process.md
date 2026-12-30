# Release Process

These packages make up the general release. They all share one version number:

- OpenReceive `0.6.21`
- `openreceive`
- `@openreceive/core`
- `@openreceive/node`
- `@openreceive/http`
- `@openreceive/express`
- `@openreceive/fastify`
- `@openreceive/hono`
- `@openreceive/next`
- `@openreceive/nuxt`
- `@openreceive/medusa`
- `@openreceive/vendure`
- `@openreceive/browser`
- `@openreceive/provider-data`
- `@openreceive/elements`
- `@openreceive/react`
- `@openreceive/vue`
- `@openreceive/svelte`
- `@openreceive/angular`
- RubyGems: `openreceive`, `openreceive-server`, `openreceive-rails`
- PyPI: `openreceive` (`packages/python/openreceive`). Its `_version.py` holds
  the PEP 440 form of the workspace version, so `0.5.0-alpha.1` becomes `0.5.0a1`.
- Packagist: `openreceive/openreceive` (`packages/php/openreceive`) and
  `openreceive/laravel` (`packages/php/laravel`). The engine's version lives in
  `src/Version.php`, not in `composer.json`, because Packagist reads versions
  from tags. The Laravel package pins the engine with `~X.Y.Z`. Each package is
  published through its own read-only split repository.

Public package manifests are public while testkit stays private. The public
packages are:

- the unscoped `openreceive` CLI package, a bin that forwards to `@openreceive/node`
- the Node service package
- the shipped HTTP route handler, `@openreceive/http`
- its framework adapters: `@openreceive/express`, `@openreceive/fastify`,
  `@openreceive/hono` and `@openreceive/next`, and the Nuxt module `@openreceive/nuxt`
- the Medusa plugin and payment provider, `@openreceive/medusa`
- the Vendure plugin and payment method handler, `@openreceive/vendure`
- core contracts and helpers, browser checkout helpers, provider-data assets,
  elements, and the frontend adapters

The root workspace and `@openreceive/testkit` stay private.

The BTCPay Server plugin is released separately. A general release does not
change its source version, does not submit Plugin Builder builds, and does not
publish the plugin. A bump to the plugin's source version is not a request to
publish it. Submit or publish a BTCPay build only when the maintainer explicitly
asks for a BTCPay release.

Seven destinations, and who publishes to each:

| Registry | Who publishes | Credential |
| --- | --- | --- |
| npm (18 packages) | GitHub Actions, `.github/workflows/publish-npm.yml`, through `tools/release/npm-release.mjs publish` | none stored: OIDC Trusted Publishing, approved per run in the `npm` environment |
| RubyGems (3 gems) | GitHub Actions, `.github/workflows/publish-gems.yml` | none stored: OIDC Trusted Publishing, approved per run in the `rubygems` environment |
| PyPI (1 distribution) | GitHub Actions, `.github/workflows/publish-pypi.yml` | none stored: OIDC Trusted Publishing, approved per run in the `pypi` environment |
| NuGet (2 packages: `OpenReceive`, `OpenReceive.AspNetCore`) | GitHub Actions, `.github/workflows/publish-nuget.yml` | none stored: OIDC Trusted Publishing through `NuGet/login`, approved per run in the `nuget` environment |
| Packagist (5 packages) | GitHub Actions, `.github/workflows/publish-composer.yml`. It pushes the split repositories that Packagist watches. | separate write-enabled deploy keys: `COMPOSER_OPENRECEIVE_SSH_KEY` for `OpenReceive/openreceive-php`, `COMPOSER_LARAVEL_SSH_KEY` for `OpenReceive/openreceive-laravel`, `COMPOSER_SYMFONY_SSH_KEY` for `OpenReceive/openreceive-symfony`, `COMPOSER_SYLIUS_SSH_KEY` for `OpenReceive/openreceive-sylius`, `COMPOSER_SHOPWARE_SSH_KEY` for `OpenReceive/openreceive-shopware`, all in the protected `packagist` environment |
| Packagist (2 Magento packages) | the maintainer's machine, `npm run release:magento:publish`. It commits the release's two Magento ZIPs to `OpenReceive/openreceive-magento2-engine` and `OpenReceive/openreceive-magento2` and tags them. | the same SSH access that pushes `master` (the host of this checkout's `origin`) |
| Go (1 module) | the maintainer's machine, `npm run release:go:publish`. It puts the tag `packages/go/v<x.y.z>` on the release commit; Go reads the module from this repository. | the same SSH access that pushes `master`, and the `gh` login to see `CI` and `Release Dry Run` pass |
| GitHub release | the maintainer's machine, `gh release create` | `gh` login for the OpenReceive account (`GH_CONFIG_DIR` from `.env.release`) |
| Odoo Apps store (1 module) | the maintainer's machine, `npm run release:odoo-apps:publish`. It pushes the branches of `OpenReceive/odoo` that the store scans. | the same SSH access that pushes `master` (the host of this checkout's `origin`) |

## One-time setup

Each release path needs accounts and environments set up once. Check the
registry and GitHub settings before the first release. Workflow files cannot
create accounts or enforce environment reviewer settings.

- `.env.release` sits at the repo root and is gitignored. It exports the npm
  userconfig, the `gh` config directory and `GH_REPO` for the OpenReceive
  identity. It also exports a push-scoped `GEM_HOST_API_KEY`, which only the
  manual gem fallback uses. Source it first in every release shell.
- On npmjs.com, each of the 18 public packages has one trusted publisher:
  GitHub Actions, repository `OpenReceive/openreceive`, workflow
  `publish-npm.yml`, environment `npm`. `npm trust` refuses granular tokens
  that bypass 2FA, so log in with the account itself, in an interactive
  terminal: npm prints the 2FA link only there, and masks it in captured
  output. The login is a short session, not a stored token:

  ```sh
  NPM_CONFIG_USERCONFIG=~/.npmrc-openreceive npx -y npm@11 login --auth-type=web
  ```

  Then set all 18 from the same terminal (npm 11.10 or later). The first one
  asks for 2FA in the browser; tick "skip 2FA for the next 5 minutes" there and
  the rest go through:

  ```sh
  export NPM_CONFIG_USERCONFIG=~/.npmrc-openreceive
  for p in $(node --input-type=module -e "import { OPENRECEIVE_PUBLIC_PACKAGE_NAMES as n } from './tools/package/public-packages.mjs'; console.log(n.join(' '))"); do
    npx -y npm@11 trust github "$p" --repo OpenReceive/openreceive --file publish-npm.yml --env npm --allow-publish -y
    sleep 2
  done
  ```

  `npm trust list <package>` shows an entry. On GitHub, the `npm` environment
  is set up like `rubygems`: a required reviewer, no administrator bypass, and
  `v*` tags only. Every `repository.url` names `OpenReceive/openreceive` in that
  exact case, because npm checks it against the provenance the workflow signs.
  A new public package must exist on npm before it can have a trusted
  publisher, so its first version goes up by hand, from the release commit,
  before the tag's `Publish npm` run is approved: `npm pack -w <package>`,
  then `npm publish <tarball> --access public` and the `npm trust` line above
  for that package, in an interactive terminal. The run then skips the version
  npm already holds and publishes the rest (0.6.1, `@openreceive/nuxt`).
- On rubygems.org, each of the three gems has one entry under "Trusted
  publishers" with these values:
  - repository owner `OpenReceive` (case-sensitive)
  - repository `openreceive`
  - workflow filename `publish-gems.yml`
  - environment `rubygems`

  RubyGems checks these values against the claims in the OIDC token. They must
  name the real repository, not a fork.
- On GitHub, the `rubygems` environment has a required reviewer. It does not
  let administrators bypass the review, and it admits only `v*` tags. That
  required approval gates publication after the tag is pushed. Any edit to `publish-gems.yml` changes that trust boundary.
- Every gemspec sets `rubygems_mfa_required`. The RubyGems account keeps MFA at
  "UI and API". A trusted-publisher key satisfies both, so CI needs no change
  there.
- On pypi.org, the `openreceive` project has one "Trusted publisher": owner
  `OpenReceive`, repository `openreceive`, workflow `publish-pypi.yml`,
  environment `pypi`. On GitHub, the `pypi` environment is set up like
  `rubygems`: a required reviewer, no administrator bypass, and `v*` tags only.
  Before the first upload exists, create the entry on PyPI as a "pending
  publisher" with the same four values. The first approved run claims the name.
- On nuget.org, the account `OpenReceive` (signed in with the Microsoft
  account info@openreceive.org) has one trusted publishing policy: repository
  owner `OpenReceive`, repository `openreceive`, workflow file
  `publish-nuget.yml`, environment `nuget`. The `nuget` environment on GitHub
  is set up like `pypi`. Until that policy exists, reject the Publish NuGet
  run at its approval prompt: no other track depends on it.
- WordPress.org hosts the plugin (slug `openreceive`) in Subversion at
  `https://plugins.svn.wordpress.org/openreceive` and has no upload API. The
  SVN username is the WordPress.org username `openreceive` (case-sensitive).
  The SVN password is separate from the account password; set it under
  [Account & Security](https://profiles.wordpress.org/me/profile/edit/group/3/?screen=svn-password).
  On GitHub, the `wordpress-org` environment is set up like `rubygems`: a
  required reviewer, no administrator bypass, and `v*` tags only. It stores
  that password as `WPORG_SVN_PASSWORD`.
- The Odoo Apps store (apps.odoo.com) scans a public Git repository, one
  branch per Odoo series, for module folders at the top of the branch. It
  charges nothing for a free module and does not review it. Set it up once:
  1. Create the empty public repository `OpenReceive/odoo`. Nobody commits
     to it by hand; each release pushes it.
  2. After a release, run `npm run release:odoo-apps:publish` (step 9). The
     first run creates the branches `19.0` and `20.0`.
  3. Signed in to apps.odoo.com with the maintainer's Odoo account, register
     both branches at https://apps.odoo.com/apps/upload:
     `ssh://git@github.com/OpenReceive/odoo#19.0` and
     `ssh://git@github.com/OpenReceive/odoo#20.0`.

  The store reads the listing from the module: the manifest, `icon.png`, the
  cover image in the manifest's `images`, and
  `static/description/index.html`. That page may link only to the module's
  own files, YouTube, Teams, `mailto:` and `skype:`, and may run no
  JavaScript; `tests/odoo-apps.test.mjs` checks it. A manifest error
  unpublishes every module in the repository. When Odoo ships a new series
  and the `odoo-module` CI lane tests it, add it to `ODOO_SERIES` in
  `tools/release/odoo-apps.mjs`, and register its branch after the next
  release.
- Packagist has no upload API and cannot read a monorepo. So each Composer
  package lives in its own read-only split repository:
  `OpenReceive/openreceive-php` for `openreceive/openreceive`,
  `OpenReceive/openreceive-laravel` for `openreceive/laravel`,
  `OpenReceive/openreceive-symfony` for `openreceive/symfony-bundle`,
  `OpenReceive/openreceive-sylius` for `openreceive/sylius-plugin` and
  `OpenReceive/openreceive-shopware` for `openreceive/shopware-plugin`. The
  Sylius and Shopware splits also carry the standalone checkout's script and
  stylesheet, which the workflow builds. The two Magento packages are build
  outputs, not directories: `npm run release:magento:publish` commits the
  release's ZIPs to `OpenReceive/openreceive-magento2-engine` and
  `OpenReceive/openreceive-magento2` (step 9). Each is
  registered on packagist.org with the Packagist GitHub App (or its webhook),
  so pushed tags become versions. To set this up:
  1. Create a [Packagist account](https://packagist.org/register/) and the
     empty public repositories.
  2. Protect the `packagist` GitHub environment before adding credentials: a
     required reviewer, no administrator bypass, and `v*` tags only.
  3. Generate **a different** ed25519 key pair per repository, without passphrases, so
     publishing can run unattended.
  4. Add each public key as a deploy key with **Allow write access** on its
     split repository.
  5. In that environment, store the engine private key as
     `COMPOSER_OPENRECEIVE_SSH_KEY`, the Laravel private key as
     `COMPOSER_LARAVEL_SSH_KEY`, the Symfony private key as
     `COMPOSER_SYMFONY_SSH_KEY`, the Sylius private key as
     `COMPOSER_SYLIUS_SSH_KEY` and the Shopware private key as
     `COMPOSER_SHOPWARE_SSH_KEY`. [GitHub deploy keys cannot
     be reused across repositories](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys).

  The workflow picks each key through a separate SSH alias and pins GitHub's
  public host key. It removes the temporary key files when the publish step
  exits. Nobody commits to a split repository by hand. Every release
  force-pushes `main` from a fresh `git subtree split`. Version tags are
  immutable.

  For the first publication:
  1. Commit the workflow changes and prepare a new release tag.
  2. Cancel that tag's automatic **Publish Composer** run. Otherwise the
     concurrency gate queues your manual run behind it.
  3. Dispatch the workflow manually at the same tag with **bootstrap** checked,
     and approve the protected environment. Bootstrap pushes **both**
     repositories and tags with `--skip-packagist`, because neither package is
     registered yet.
  4. [Submit both populated repositories to Packagist](https://packagist.org/packages/submit)
     and enable automatic updates.
  5. Dispatch the same tag again with **bootstrap unchecked** and approve it.
     This run verifies that Packagist discovers the release.

  Later tag-triggered releases always poll Packagist. A successful bootstrap
  only confirms the split pushes. It does not confirm a public Packagist
  release.

## Cutting a release

Run from the repo root on a clean, current `master`.

1. Load the identity and prove it:

   ```sh
   set -a; . ./.env.release; set +a
   npm whoami            # openreceive
   gh auth status        # OpenReceive
   git config user.email # info@openreceive.org
   ```

2. Preview, then prepare the version bump:

   ```sh
   npm run release:plan -- --version <x.y.z>
   npm run release:prepare -- --version <x.y.z> --dry-run
   npm run release:prepare -- --version <x.y.z>
   ```

   `release:prepare` rewrites all of these in lockstep:
   - every workspace `package.json` version and internal `@openreceive/*` pin
   - the Ruby gem `VERSION` constants
   - the Python `_version.py` (PEP 440)
   - the PHP `OpenReceive\Version::VERSION`
   - the `<Version>` of the two NuGet packages' csproj files
     (`packages/dotnet/OpenReceive` and `packages/dotnet/OpenReceive.AspNetCore`);
     the BTCPay Server plugin keeps its own version
   - the nopCommerce plugin's `plugin.json` Version and csproj `<Version>`
   - the Shopware plugin's composer.json `version` and `Runtime::VERSION`, and
     the Magento module's `Runtime::VERSION`
   - the Laravel, Symfony, Sylius and Shopware packages' `~X.Y.Z` constraints
     on the engine (and Sylius's on the Symfony bundle)
   - the root, per-gem and `packages/js/vendure` changelog headings (`## <x.y.z> - Unreleased`)
   - the path-gem `Gemfile.lock` of the Rails example
   - the WordPress plugin version, Composer constraint/lock and pinned quickstart ZIP URL
   - the version references in this document
   - the package lock

   Nothing else is hand-edited for a bump.

3. Regenerate the version-stamped docs. `release:prepare` does not do this.
   If you skip it, `check:docs` fails on each stale file:

   ```sh
   npm run build:docs
   ```

4. Write the release notes under `## <x.y.z> - Unreleased` in `CHANGELOG.md`,
   in each gem's `CHANGELOG.md` and in `packages/js/vendure/CHANGELOG.md`
   (Vendure entries only; Vendure's plugin directory shows that file). Prepare
   inserts the empty sections. Prepare does not touch the Shopware plugin's
   `packages/php/shopware/CHANGELOG.md` and `CHANGELOG_de-DE.md`: add a
   `# <x.y.z>` entry to each by hand (the Shopware Store shows them, and the
   ZIP build refuses without them). If one of them already had a bare
   `## Unreleased` section, merge it into the versioned heading. Keep the heading text exact: `release:stamp` and
   `check:release` both match it literally. Then run:

   ```sh
   npm run check:release
   ```

5. The full gate must pass on the exact release commit, as shown below. Run
   focused checks while you prepare changes. Then commit and run the full gate
   once. If a fix changes the commit, run the gate again on the corrected commit
   before tagging. A red gate stops publication.

6. Run the live wallet gate, then date the headings and commit. Run the full
   gate on that exact commit. Then create the new tag and push:

   ```sh
   npm run test:live:gate                       # needs NWC_URI, LSC_URI_PRIMARY and Docker; about 10 minutes
   npm run release:stamp -- --version <x.y.z>   # must report 5 changelogs
   git add -A && git commit -m "release: v<x.y.z>"
   npm run test:ci
   git diff --exit-code && test -z "$(git status --porcelain)"
   git tag -a v<x.y.z> -m "OpenReceive v<x.y.z>"
   git push origin master && git push origin v<x.y.z>
   ```

   `test:live:gate` first asks the wallet in `NWC_URI` (the environment or the
   root `.env`) who it is (`npm run test:live:identity`): it must be a Rizful
   wallet on mainnet, and its code receive-only. The testkit wallet answers on
   Rizful's relay as well, so a relay address does not show which wallet a run
   used. The gate then runs every engine's live smoke against that wallet
   (Node, Ruby, Python, PHP, .NET and Go), each making an invoice and looking for
   it through the production reconcile path. It then has every
   engine ask the swap provider in `LSC_URI_PRIMARY` (and `LSC_URI_BACKUP`)
   for its coin list and one price (`tools/live-nwc-test/swap-service.*`):
   two read-only calls, never an order. Those steps may run a second time
   after a failure, because they change nothing; a wallet step never does. On
   its first run this check found that FixedFloat's own host answered the PHP
   and .NET clients with 403, because they sent no `Accept` header and the
   test swap provider had never asked for one. Then the gate sets up a
   brand-new WordPress shop from this checkout's plugin ZIP and saves the same
   code the way a merchant does (`tools/live-nwc-test/wordpress-fresh-site.sh`).
   It then sets up a second new shop against the strict test wallet
   (`tools/live-nwc-test/wordpress-strict-wallet.sh`, also `npm run
   test:live:wordpress:strict`): the testkit wallet service built from
   `packages/dotnet`, which refuses a request a real wallet may let through.
   All six engines' smokes run against a strict wallet of their own as well
   (`npm run test:live:engines:strict`, under a minute, no code needed): the
   0.6.10 PHP client fails there in nine seconds, and 0.6.7 passes.
   Rizful has accepted the `"params":[]` of 0.6.8 through 0.6.10 since
   2026-12-16, so the shop on the real wallet no longer fails on that defect;
   the shop on the strict wallet does, at the save, after 8 seconds. That step
   needs no wallet code. Each step has to print its proof line, the one it
   prints only after the wallet answered; a step that exits 0 without it
   fails the gate.
   Nothing in it may skip. It records the version and a hash of `packages/` in
   `.release/live-gate.json`, and `release:stamp` refuses to date a release
   without a record for this version and this source. Every other suite runs
   against a test wallet and a test swap provider written in this repository;
   this is the one run against services that were not. 0.6.8 through 0.6.10 shipped a PHP client
   that no Rizful wallet accepted, because the live smoke was optional and was
   not run. If the wallet or its relay is down, wait; stamping without the
   gate takes `--skip-live-gate "<the reason>"`, and the release notes then say
   so.

   The push starts seven workflows: `CI` on master, and `Release Dry Run`,
   `Publish npm`, `Publish Gems`, `Publish PyPI`, `Publish Composer` and
   `Publish NuGet` on the tag. If the tag does not match `package.json`, `Release Dry Run` fails first.

   `Release Dry Run` includes the **Live Wallet Gate**
   (`.github/workflows/live-wallet.yml`): `npm run test:live:gate` again, on a
   GitHub runner, with the wallet and swap codes held in the `live-wallet`
   environment. That environment admits `v*` tags and `master` only and has
   no reviewer, so the job starts with the tag and a pull request can never
   read the codes. `release.yml` calls the gate with `secrets: inherit`: a
   called workflow reads its environment's secrets only when the caller passes
   them, and reads empty strings, with no error from GitHub, when it does not
   (the gate then fails at its first step with "NWC_URI is not set").
   `npm run check:workflows` requires the line there and refuses it anywhere
   else. The codes are the test wallet's receive-only code and the
   test swap account's; rotate them there with `gh secret set <NAME> --env
   live-wallet`. It makes about seven small invoices that are never paid, which
   is why it runs once per tag and not per push. To run it by hand: Actions,
   Live Wallet Gate, Run workflow, on `master`.

   No publishing workflow publishes from a commit on which `CI` or
   `Release Dry Run` is red. `Publish Gems`, `Publish PyPI`,
   `Publish Composer` and `Publish NuGet` each start with a `green` job
   (`.github/workflows/require-green.yml`) that waits for both, up to an
   hour, and fails if either failed; the environment's approval is asked for
   only after it passes. `Publish npm` makes the same check as a step, after
   its approval. If `green` fails, fix the cause, and re-run the failed jobs
   of that publishing run once `CI` and `Release Dry Run` pass on the tag's
   commit.

   Inspect all five protected publishing runs immediately. Submit their normal
   environment approvals only when publication is authorized and GitHub reports
   `current_user_can_approve: true` for the authenticated release identity.
   Otherwise give the maintainer the run URLs and request an authorized review;
   continue independent artifact preparation while waiting. Never remove reviewer
   protection or use an administrator bypass to make a release proceed.

   ```sh
   gh run list --repo OpenReceive/openreceive --branch v<x.y.z> --json workflowName,status,url
   ```

   **Always hand the maintainer all five approval links.** This has been
   missed before. An agent cutting the release lists the labelled URLs
   (npm / `npm`, Gems / `rubygems`, PyPI / `pypi`, Composer / `packagist`,
   NuGet / `nuget`) in the final
   message of the turn that pushed the tag. A line between tool calls does not
   count. It repeats them at the end of every later release message until each
   run is approved, and names any stale run from an older tag that must not be
   approved. `AGENTS.md` carries the same rule.

7. Approve the gem publish through the protected `rubygems` environment.
   Check `GET /repos/OpenReceive/openreceive/actions/runs/<id>/pending_deployments`.
   An authorized release reviewer may use GitHub's normal deployment-review API
   (`POST` to that endpoint with `environment_ids`, `state: approved`, and a
   release-specific comment), or use the browser steps below. Verify the run's
   commit is the release commit before approving. If the current identity cannot
   approve, hand the run URL to a required reviewer. The gems and the GitHub
   release assets wait for that approval.

   ```sh
   gh run list --workflow publish-gems.yml -L 1 --json url,status --jq '.[0] | "\(.status) \(.url)"'
   ```

   The URL looks like `https://github.com/OpenReceive/openreceive/actions/runs/<id>`.
   It shows "waiting" until approved. On that page, click "Review deployments",
   tick `rubygems`, then click "Approve and deploy". The job then:
   - builds the three gems in a `ruby:3.4` container
   - exchanges its OIDC token for a 15-minute push-only key
   - pushes `openreceive`, `openreceive-server` and `openreceive-rails`, in
     that order. The order matters because sibling gems are exact-pinned.

   If a push stops partway, a re-run skips whatever already landed.

   ```sh
   gh run watch   # or: gh run list --workflow publish-gems.yml -L 1
   ```

7b. Approve the PyPI publish the same way. `Publish PyPI` waits at the `pypi`
   environment. On its run page, click "Review deployments", tick `pypi`, then
   click "Approve and deploy". The job runs
   `node tools/release/pypi-release.mjs build`. That is the same `uv build`,
   wheel-contents check and `twine check` as `npm run release:pypi:build` runs
   locally. The job then runs `uv publish --trusted-publishing always`. If an
   upload stops partway, a re-run skips the file PyPI already holds
   (`--check-url`). Verify with `pip index versions openreceive` or
   https://pypi.org/project/openreceive/. If the workflow cannot run, the
   manual fallback is `UV_PUBLISH_TOKEN=<api token> npm run
   release:pypi:publish`. It needs a clean tree and runs `test:python` first.

7c. Approve the Composer publish the same way. `Publish Composer` waits at the
   `packagist` environment. On its run page, click "Review deployments", tick
   `packagist`, then click "Approve and deploy". The job runs
   `node tools/release/composer-release.mjs build`, which does the same work as
   `npm run release:composer:build` locally:
   - one `git subtree split` per package
   - the Laravel `composer.json` fix-up that strips the monorepo's path
     repository
   - the root-`composer.json` and `Version.php` checks

   The job then force-pushes each split to its repository's `main`, pushes the
   commit as tag `v<x.y.z>`, and polls packagist.org until both packages list
   the version. Verify with `composer show -a openreceive/openreceive` or
   https://packagist.org/packages/openreceive/openreceive. If the workflow
   cannot run, the manual fallback is `npm run release:composer:publish`. Run
   it from a machine that can push to the split repositories through its
   `composer-openreceive` / `composer-laravel` git remotes (or `--remote-<pkg>`
   URLs). It needs a clean tree and waits for Packagist the same way.

7d. Approve the NuGet publish the same way. `Publish NuGet` waits at the
   `nuget` environment. On its run page, click "Review deployments", tick
   `nuget`, then click "Approve and deploy". The job checks that the tag
   matches both csproj versions, packs `OpenReceive` and
   `OpenReceive.AspNetCore`, exchanges its OIDC token for a short-lived
   nuget.org key and pushes both packages. Verify on
   https://www.nuget.org/packages/OpenReceive (indexing can take a few
   minutes).

8. Approve the npm publish the same way. `Publish npm` waits at the `npm`
   environment. Approve it once `CI` and `Release Dry Run` are green on the
   release commit; the job checks that itself too, waiting up to an hour while
   either still runs and refusing to publish if either failed. It then installs
   npm 11 and runs `node tools/release/npm-release.mjs publish --skip-tests`
   (dist-tag `latest`, or `next` for a prerelease). npm takes the upload on the
   job's OIDC identity, with no stored token, and records a provenance
   statement for every version. Verify with `npm view @openreceive/core
   version` from outside the workspace.

   If the workflow cannot run, the manual fallback publishes from the
   maintainer's machine, logged in with `npm login --auth-type=web` as above
   (npm asks for 2FA on publish). No stored token: npm revokes granular tokens
   that bypass 2FA in January 2027. Rehearse first:

   ```sh
   npm run release:publish -- --tag latest --dry-run
   npm run release:publish -- --tag latest
   ```

   If both workflows are green on the exact commit and the worktree is clean,
   the script does not re-run `npm run test:ci`. Together the two workflows run
   every step of it. Otherwise, or without `gh`, the script runs the suite
   locally. `--skip-tests` skips it unconditionally. The script builds exact
   tarballs under `.release/npm/<version>/tarballs`, skips versions already on
   npm, and publishes only the public package family. Pass `--otp <code>` only
   on a machine whose npm account still has a TOTP authenticator.

   The GitHub release (step 9) carries the bytes npm serves: fetch them with
   `npm pack <package>@<x.y.z> --pack-destination .release/npm/<x.y.z>/tarballs`
   for each public package. Right after a publish the registry's cache can
   answer "no such version" for a few minutes; retry.

9. Assemble **all platforms**, even when the motivating fix was WordPress or
   one SDK. The general family releases in lockstep. Fetch published gems and
   Python distributions so GitHub carries the registry bytes, build the matching
   WordPress ZIP, and retain npm/standalone/docs artifacts from this commit:

   ```sh
   mkdir -p .release/gems/<x.y.z>/published
   (cd .release/gems/<x.y.z>/published &&
     for g in openreceive openreceive-server openreceive-rails; do gem fetch "$g" -v <gem-version>; done)
   mkdir -p .release/pypi/<x.y.z>
   uvx --from pip pip download --no-deps --only-binary=:all: --dest .release/pypi/<x.y.z> openreceive==<pep440-version>
   uvx --from pip pip download --no-deps --no-binary=:all: --dest .release/pypi/<x.y.z> openreceive==<pep440-version>
   composer install --working-dir=packages/php/wordpress
   npm run release:wordpress:build
   composer install --working-dir=packages/php/paymenter
   npm run release:paymenter:build
   composer install --working-dir=packages/php/fossbilling
   npm run release:fossbilling:build
   composer install --working-dir=packages/php/prestashop
   npm run release:prestashop:build
   composer install --working-dir=packages/php/thirtybees
   npm run release:thirtybees:build
   composer install --working-dir=packages/php/litecart
   npm run release:litecart:build
   composer install --working-dir=packages/php/hikashop
   npm run release:hikashop:build
   composer install --working-dir=packages/php/grav
   npm run release:grav:build
   npm run release:odoo:build
   composer install --working-dir=packages/php/magento
   npm run release:magento:build
   npm run release:shopware:build
   npm run release:nopcommerce:build
   npm run build:docs
   npm run release:artifacts -- check
   npm run release:artifacts -- draft /path/to/release-notes.md
   npm run release:artifacts -- github
   ```

   The artifact tool derives filenames from the public npm and gem lists and
   registry version conversions. It refuses to create the draft when any of the
   41 required assets is missing: 18 npm tarballs, 3 gems, Python wheel and sdist,
   standalone checkout, WordPress ZIP, Paymenter ZIP, the two FOSSBilling ZIPs
   (the whole extension, and the module alone that FOSSBilling's extension
   directory installs), PrestaShop ZIP, thirty bees ZIP, LiteCart ZIP, HikaShop package ZIP (a Joomla
   package), Grav plugin ZIP, Odoo module ZIP, the two Magento ZIPs (module and prefixed
   engine), the Shopware plugin ZIP, the two nopCommerce plugin ZIPs (5.00, and
   `openreceive-nopcommerce-4.90-<x.y.z>.zip` for 4.90, plus
   `openreceive-nopcommerce-marketplace-<x.y.z>.zip` holding both behind an
   `uploadedItems.json`, the one package the nopCommerce marketplace takes; each a single
   `Payments.OpenReceive/` folder for **Configuration → Local plugins → Upload
   plugin or theme**, built in the .NET SDK container, so Docker is needed),
   and docs bundle. It never substitutes an older WordPress, Paymenter,
   FOSSBilling, PrestaShop, thirty bees, LiteCart, HikaShop, Grav, Odoo, Magento, Shopware or nopCommerce
   ZIP. The
   HikaShop package goes to the GitHub release only: listing it in the Joomla
   Extensions Directory is the maintainer's, from their own JED account. The source-tag build is the documented fallback for
   historical releases with a missing ZIP. WordPress builds require PHP GMP,
   sodium, Composer and WP-CLI, in addition to the completed standalone build.

   Review the draft and publish only after its asset check passes:

   ```sh
   gh release edit v<x.y.z> --repo OpenReceive/openreceive --draft=false
   npm run release:artifacts -- github
   ```

   Publishing the release starts **Publish WordPress.org**
   (`publish-wordpress.yml`). It waits for approval in the `wordpress-org`
   environment, like the three tag workflows, so give the maintainer its run
   URL (see the WordPress.org Track). Once approved, it commits the release's
   WordPress ZIP to the plugin directory and waits until wordpress.org lists
   the version.

   Then update the Odoo Apps store. It downloads the Odoo ZIP from the
   published release, so run it once the release is public:

   ```sh
   npm run release:odoo-apps:publish
   ```

   It pushes branches `19.0` and `20.0` of `OpenReceive/odoo`, each holding
   the release's module with its version under that series (`19.0.<x.y.z>`).
   The store rescans registered branches by itself. The tool refuses a
   prerelease, which does not go to the store.

   Then publish the two Magento packages to Packagist, also from the
   published release's ZIPs:

   ```sh
   npm run release:magento:publish
   ```

   It commits the engine ZIP to `OpenReceive/openreceive-magento2-engine` and
   the module ZIP to `OpenReceive/openreceive-magento2`, tags each
   `v<x.y.z>` (dropping the `version` field the Marketplace needs, because
   Packagist versions from tags), and waits until packagist.org lists each.
   A tag that already exists is left alone. The same two ZIPs are what the
   maintainer uploads to Adobe Commerce Marketplace, and the Shopware ZIP is
   what goes to the Shopware Store.

   Then release the Go module, from the same commit:

   ```sh
   npm run release:go:publish
   ```

   See [The Go module](#the-go-module).

   Registry indexes can lag; retry missing downloads rather than substituting
   a different version or a locally rebuilt registry artifact.

10. Verify every platform outside the workspace, including every Composer split:

    ```sh
    cd "$(mktemp -d)"
    npm view @openreceive/core version
    gem list -r -e openreceive -e openreceive-server -e openreceive-rails
    pip index versions openreceive
    composer show -a openreceive/openreceive
    composer show -a openreceive/laravel
    composer show -a openreceive/symfony-bundle
    composer show -a openreceive/sylius-plugin
    composer show -a openreceive/shopware-plugin
    composer show -a openreceive/magento2-module
    composer show -a openreceive/magento2-engine
    curl -s 'https://proxy.golang.org/github.com/!open!receive/openreceive/packages/go/@latest' | jq -r .Version
    gh release view v<x.y.z> --repo OpenReceive/openreceive
    curl -s 'https://api.wordpress.org/plugins/info/1.2/?action=plugin_information&request%5Bslug%5D=openreceive' | jq -r .version
    git ls-remote --heads https://github.com/OpenReceive/odoo
    ```

    Run `npm run release:artifacts -- github` from the release checkout. Download
    the exact WordPress ZIP from the release and smoke-test install, configure,
    doctor and checkout in the disposable Docker shop. Registry version presence
    alone does not prove the WordPress artifact was attached.

11. Redeploy openreceive.org with this release's docs bundle. Apply the imported
    `site_redirects[]` requirements, including the 301 from
    `/integrations/wordpress` to `/integrations/woocommerce`, and verify them
    against `docs/internal/site-build.md`. In the site repo,
    run `bin/rails docs:sync`, then the JS build, then deploy. Until then the
    public site serves the previous release's guides and footer version.

## RubyGems Track

The gems release in lockstep with the npm workspace version. `release:prepare`
bumps their `VERSION` constants and changelog headings. `npm run
check:release` fails on any drift. Sibling gem dependencies are exact-pinned
through the shared `VERSION` constant, so gemspecs need no manual edits.

- `npm run release:gem:plan` is read-only and reports version drift.
- `npm run release:gem:build` builds the three `.gem` artifacts locally under
  `.release/gems/<version>`. CI also builds them with
  `./tools/ci/ruby-gem-build.sh` on every push and PR.

RubyGems rewrites prerelease versions. A workspace version of `0.2.0-alpha.0`
becomes `0.2.0.pre.alpha.0`, both in the artifact filename and in what
rubygems.org reports. So the artifact directory is named for the workspace
version, while the files inside carry the RubyGems form. `gem install` needs
`--pre` to select a prerelease.

If `publish-gems.yml` cannot run, the manual fallback is
`tools/release/push-gems.sh --otp <code>`. It:
- sources `.env.release` and proves the API key answers
- builds any missing artifact before asking for a code
- pushes the local build, with one fresh TOTP code per gem
- confirms by checksum that each gem landed

It is safe to re-run after a half-finished push.

Publish the npm packages and the gems from the same prepared commit, so both
registries carry identical versions.

## PyPI Track

`npm run release:pypi:plan` is read-only. It reports drift between
`_version.py` and the workspace version. Versions use PEP 440: a prerelease
`0.5.0-alpha.1` is `0.5.0a1` on PyPI, in the wheel filename and in `pip install
openreceive==0.5.0a1`. The script refuses unknown prerelease labels rather than
guessing.

`npm run release:pypi:build` builds the sdist and wheel under
`.release/pypi/<version>` with `uv build`. It then:
- asserts with `unzip -l` that the wheel carries the CLI, the FastAPI binding,
  the Django migrations and the standalone checkout build. Hatchling needs an
  explicit include for package data, and a broken include ships silently.
- runs `twine check --strict`

CI runs the same script inside `publish-pypi.yml`, so the uploaded files are
the ones the build check saw. The wheel is pure Python. `coincurve` and
`cryptography` bring their own binary wheels.

## Composer Track

The two Composer packages release in lockstep with the npm workspace version.
`release:prepare` writes `OpenReceive\Version::VERSION`
(`packages/php/openreceive/src/Version.php`) and the Laravel adapter's
`"openreceive/openreceive": "~X.Y.Z"` constraint. `npm run check:release`
fails on any drift. Neither `composer.json` has a `version` field, because
Packagist takes versions from tags on the split repositories.

`npm run release:composer:plan` is read-only. It reports versions, constraints,
whether each package directory is committed (a split needs history), and where
each split would be pushed.

`npm run release:composer:build` uses `git subtree split` to create one branch
per package, `release/composer/<pkg>/<version>`, with metadata under
`.release/composer/<version>/`. The Laravel branch gets one extra commit. That
commit strips the monorepo's `path` repository and pins the engine to `~X.Y.Z`,
so nothing Packagist sees points into this checkout. The fix-up commit uses a
fixed release identity and the split commit's timestamp. Rebuilding the same
release therefore reproduces the same commit and immutable tag.

`--snapshot` builds the same tree from the working tree. Use it for a dry run
before the packages are committed. Both `build` and `publish` assert that the
split root has `composer.json` for the right package, with no `path` repository
and no `version` field.

Neither Composer package contains the checkout UI (D2 in the frameworks plan).
Plain-PHP hosts unpack `dist/standalone-checkout-<x.y.z>.tar.gz` from the
GitHub release. Laravel hosts install `@openreceive/elements` from npm.

## WordPress.org Track

The directory listing at https://wordpress.org/plugins/openreceive/ is built
from Subversion. `trunk/` holds the current release, `tags/<x.y.z>/` each
release, and `assets/` the directory page's banners, icons and screenshot.
wordpress.org serves the tag that trunk's `readme.txt` names as its Stable tag,
which `release:prepare` stamps, and offers it to every site that has the
plugin installed as an update. The readme is also the directory page, so edit
`packages/php/wordpress/readme.txt` for page text and
`packages/php/wordpress/wordpress-org/` for its images.

`publish-wordpress.yml` downloads the ZIP attached to the published GitHub
release, the exact file step 10 smoke-tests, and runs
`node tools/release/wordpress-plugin.mjs publish`. The publisher:

- checks that the ZIP holds only `openreceive/` and that the plugin's Version
  equals its Stable tag
- refuses prereleases and any version older than trunk
- mirrors the ZIP into `trunk/` and the images into `assets/`, deleting files
  the release dropped, and commits them
- then creates `tags/<x.y.z>/` as a copy of trunk on the server, which sends
  no files
- treats an existing tag as already published, so a re-run is a no-op, and a
  re-run whose trunk commit landed only adds the tag
- waits up to an hour for each write, and after a failed write asks the server
  whether it landed: the first publication, about 4,000 files sent in one
  commit, outlasted Subversion's default ten-minute wait and still landed
- polls the wordpress.org plugin API until it lists the version

`--dry-run` prepares the same commit and prints its size, without committing
or needing the password.

Get the run URL for the maintainer right after publishing the release:

```sh
gh run list --repo OpenReceive/openreceive --workflow publish-wordpress.yml --limit 1 --json status,headBranch,url
```

To re-run a release by hand, dispatch the workflow at its tag:
`gh workflow run publish-wordpress.yml --ref v<x.y.z> -f tag=v<x.y.z>`.
A tag created before the workflow existed cannot run it. Dispatch such a
release from `master` while the `wordpress-org` environment briefly admits
`master`, then remove that branch rule.

Fallback when the workflow cannot run: on a machine with Subversion, download
the release ZIP, export `WPORG_SVN_USERNAME=openreceive` and
`WPORG_SVN_PASSWORD`, and run
`npm run release:wordpress:publish -- --zip dist/openreceive-wordpress-<x.y.z>.zip`.

## Platform coverage and release scope

| Platform | General release deliverable | Verification |
| --- | --- | --- |
| npm (all public JS packages) | Registry versions and exact tarballs | Package smoke, npm publish verification |
| Ruby (core, server, Rails) | RubyGems versions and exact gems | Ruby tests and gem checksums |
| Python (FastAPI, Django) | PyPI wheel and sdist | Python tests, wheel contents, Twine |
| PHP and Laravel | Composer split tags indexed by Packagist | PHP tests and both package versions |
| Go | The tag `packages/go/v<x.y.z>`, listed on pkg.go.dev ([The Go module](#the-go-module)) | Go tests on four databases, an application built outside the repository before and after the tag |
| WordPress/WooCommerce | WordPress.org plugin directory and the matching ZIP on GitHub | Docker integration, browser checkout, plugin audit, plugin API version |
| Standalone checkout | Versioned tar.gz on GitHub | Standalone parity and artifact smoke |
| Docs and skills | Docs bundle, GitHub skill source, ecosystem bundles | Generated-doc checks and packaged skill checks |
| BTCPay Server | Independent plugin version and release | Compatibility tests; publish only on explicit BTCPay release request |

Documentation-only changes can be pushed without publishing packages. Changes
to shipped code, packaged skills or assets require the next package release for
registry/archive users to receive them. Before release, review shared engine and
checkout changes against every adapter above. A general release updates the
whole versioned family, including the WordPress.org listing once its
publication run is approved. It does not authorize a BTCPay Plugin Builder
submission. The private website deployment remains a
separate step and stays outside this public repository.

## The Go module

Go has no registry to upload to. A version is a tag of this repository, and a
module in a subfolder carries the folder in its tag: `packages/go/v<x.y.z>`, on
the commit of `v<x.y.z>`. [pkg.go.dev](https://pkg.go.dev/github.com/OpenReceive/openreceive/packages/go)
lists it by itself.

| Command | What it does |
| --- | --- |
| `npm run release:go:plan` | Read-only: the tag it would make, and whether the general release and the Go tag exist. |
| `npm run release:go:rehearse` | Builds and runs a program on the module in an empty project, in Docker, from the pushed commit `HEAD` or the one you name. It makes no tag and tells Go's public proxy nothing. |
| `npm run release:go:publish` | Makes and pushes the tag, waits for the module proxy, builds the same program on the released version, and looks for the page on pkg.go.dev. |

`publish` refuses when `v<x.y.z>` is not on GitHub, when `CI` or `Release Dry Run`
has not passed on that commit, when the tagged tree has no module, no license or
a `replace` directive, and when the Go tag is already on another commit. It can
run again at any time: a tag that is there is only checked.

- **A version is final.** The module proxy keeps what it read, so never move or
  delete a Go tag. A bad version is retracted: add a `retract` line to
  `packages/go/go.mod` and release the next patch.
- **The version is the general release's.** The module has no version constant,
  so `release:prepare` and `release:stamp` have nothing to rewrite. A fix for Go
  alone is a patch release of the whole family. Below `v2.0.0` the import path
  does not change.
- **The tag starts no workflow.** The publishing workflows listen for `v*`, which
  matches no tag with a slash in it. `tests/go-module-release.test.mjs` keeps it so.
- **The nested modules are never tagged.** `packages/go/integration` and
  `packages/go/examples` have a `go.mod` of their own, so the released module
  does not contain them.
- **The first release is after 0.6.17**, whose commit has no Go module. Sync the
  site only after it: contract v14 adds the Go page ([site build](site-build.md)).

## Release checklist

The release owner checks, before tagging:

- `npm run test:ci` is green on the release commit.
- Changelog updated.
- `npm run release:artifacts -- check` passes before creating the GitHub draft;
  `npm run release:artifacts -- github` passes before and after publication.
- WordPress ZIP matches the release version and passes Docker integration, browser tests and plugin audit.
- After the GitHub release is published and Publish WordPress.org is approved,
  the wordpress.org plugin API lists the release version.
- After the GitHub release is published, `npm run release:odoo-apps:publish`
  pushed both Odoo Apps branches, and `npm run release:magento:publish` pushed
  both Magento splits and packagist.org lists them.
- After the GitHub release is published, `npm run release:go:publish` ended with
  the pkg.go.dev address.
- Agent skills describe the current public API. A release that changes the
  public API updates `skills/*/SKILL.md` in the same change. Run
  `npm run generate:skills` so `.agents/skills/` and the four ecosystem bundles
  (`@openreceive/node`, the core gem, Python, and PHP) match. Verify their
  project install commands; `npm run check:docs` enforces mirror and reference-link
  consistency, not the prose.
- Public package manifests are public while testkit stays private.
- Package versions match the intended tag.
- Ruby gem versions match the workspace version and `npm run release:gem:build` passes.
- The Python `_version.py` matches the workspace version (PEP 440) and `npm run release:pypi:build` passes.
- JSON schemas and test vectors pass.
- OpenAPI and AsyncAPI validation passes through `npm run validate`.
- Secret scan passes.
- Workflow safety validation passes through `npm run check:workflows`.
- Package artifact dry run passes through `npm run build:packages`.
- Local package artifact smoke passes.
- Demo build passes.
- The live wallet gate passes through `npm run test:live:gate`, and `release:stamp` found its record.

## Faster local verification

Every release tag also runs **BTCPay Upstream Compatibility**, in parallel with
release readiness. It finds the newest stable upstream release and runs two
tests on the matching Docker image:
- a build against that upstream source
- the binary we built against our pinned source

A weekly run catches upstream changes between our releases. This check needs no
manual pull or submodule update. Run it locally with
`npm run test:btcpay:latest`. See the
[.NET testing guide](../../packages/dotnet/README.md#automatic-upstream-compatibility-checks).
When the npm publisher runs local tests instead of relying on green CI for the
release commit, it runs this check after `test:ci`. Ordinary development runs of
`test:ci` keep their pinned, reproducible BTCPay test dependency.

Package builds, packing, npm availability checks and publishing run up to four
jobs at once. Set `OPENRECEIVE_PACKAGE_JOBS=1` to run them one at a time, or try
`8` on a larger machine. Build and publish jobs wait for their workspace
dependencies. After a failure, no new jobs start, and the runner waits for jobs
already running to finish. Packaging builds each package once and disables the
second build that `prepack` would normally trigger. Running `npm pack` directly
still runs the package's normal build hook.

On a clean checkout, package smoke and the npm release commands share tarballs
in `.release/package-artifacts/`. A tarball is reused only when all of these
match: the Git commit, the Node and npm versions, the platform, the package
versions, and the SHA-256 checksums. Dirty trees always build fresh. The
publisher runs the import smoke against the exact archives before uploading,
even when it reuses a dry run's artifacts. Delete that cache to force a fresh
build. This reuse is local only. Separate GitHub runners build their own
artifacts. Before release verification, install dependencies from the lockfile
with `npm ci`. Do not edit source while release commands are running.

Composer publishing reuses the split commits from the preceding build. It first
verifies the source commit, the complete package tree and the Composer
metadata. PyPI and the standalone checkout use `npm run build:standalone`,
which builds only elements and its workspace dependencies. The release dry run
no longer builds every package before package smoke builds them again.

`npm run test:ci` keeps every check. It first runs the core gate and the shared
package build. Then it runs six lanes concurrently: Ruby, Python, PHP, .NET, Go,
and the ordered artifact/demo lane. By default at most four lanes run at once.
Each lane prints its duration and a separate log path. Any failure fails the
gate. Set `OPENRECEIVE_CI_JOBS=1` for a serial run, or `6` to run all six lanes
together. The .NET lane uses the CPU and memory budget Docker assigns.

On a Mac with 16 CPU cores and 64 GB of RAM, start by setting Docker Desktop's
**Settings → Resources → Advanced** to **16 CPUs and 16 GB memory**.
Apply any resource change before running tests, because restarting Docker
interrupts containers. Package builds run on the host and use
`OPENRECEIVE_PACKAGE_JOBS`. Docker's allocation controls the container
workloads.

Some steps must not overlap:
- Do not run package smoke during package builds. Both rewrite `dist/`.
- Python's package hook needs the finished standalone build.
- The standalone parity check runs after Python refreshes its vendored copy.
- The artifact lane runs demo builds, bundle scans and docs generation in order.

JavaScript test files already run concurrently through Node's test runner, and
CI already splits language engines into separate jobs. To publish faster, reuse
the successful CI and Release Dry Run results on the exact release commit, as
the publisher already does. Do not weaken or skip release coverage.

## GitHub Workflows

- `.github/workflows/ci.yml` runs the full local gate on every push and PR.
- `.github/workflows/conformance.yml` runs contract, generated-model, JS, and
  internal testkit checks.
- `.github/workflows/demos.yml` validates and builds the Buy a Button example
  artifacts. It does not inject receive-only NWC codes.
- `.github/workflows/provider-registry.yml` validates canonical provider data.
- `.github/workflows/security.yml` runs secret and client-bundle boundary
  checks.
- `.github/workflows/release.yml` is a release dry run on every `v*` tag.
  Together with `ci.yml` it covers every `test:ci` step. `release:publish`
  relies on that to skip the local suite.
- `.github/workflows/publish-npm.yml` publishes the 18 npm packages on a `v*`
  tag through npm Trusted Publishing, once `CI` and `Release Dry Run` passed on
  the same commit. The `npm` environment's required approval gates it. It is
  the only workflow allowed to run `npm-release.mjs publish`.
- `.github/workflows/require-green.yml` is the first job of the gems, PyPI,
  Composer and NuGet publishing workflows: it passes only when `CI` and
  `Release Dry Run` passed on the same commit. It holds no environment and no
  secret.
- `.github/workflows/publish-gems.yml` publishes the gems on a `v*` tag through
  RubyGems Trusted Publishing. The `rubygems` environment's required approval
  gates it. It is the only workflow allowed to run `gem push`.
- `.github/workflows/publish-composer.yml` pushes the two Composer splits and
  their `v*` tag to the read-only split repositories that Packagist watches.
  The `packagist` environment's required approval gates it. It is the only
  workflow allowed to run `composer-release.mjs publish`.
- `.github/workflows/publish-pypi.yml` publishes the Python distribution on a
  `v*` tag through PyPI Trusted Publishing (`uv publish --trusted-publishing
  always`). The `pypi` environment's required approval gates it. It is the
  only workflow allowed to run `uv publish`.
- `.github/workflows/publish-nuget.yml` packs and pushes the two .NET packages
  on a `v*` tag through NuGet Trusted Publishing (`NuGet/login` mints a
  short-lived key). The `nuget` environment's required approval gates it. It
  is the only workflow allowed to run `dotnet nuget push`.
- `.github/workflows/publish-wordpress.yml` commits the published release's
  WordPress ZIP to the WordPress.org plugin directory over Subversion. It
  starts when a GitHub release is published, and the `wordpress-org`
  environment's required approval gates it. It is the only workflow allowed to
  run `wordpress-plugin.mjs publish`.

`npm run check:workflows` requires:
- read-only workflow permissions
- the expected commands
- SHA-pinned actions
- concurrency groups
- `gem push` only in the gem publish workflow (jobs in the `rubygems`
  environment), and `uv publish` only in the PyPI publish workflow (jobs in the
  `pypi` environment). Each of those jobs has exactly `contents: read` +
  `id-token: write`.
- `composer-release.mjs publish` only in the Composer publish workflow and
  `wordpress-plugin.mjs publish` only in the WordPress.org publish workflow,
  each in its gated environment with exactly `contents: read`.

## Tagging

Tag the prepared release commit once, as `v0.6.21`. We do not use per-package
tags while the general package family releases in lockstep with the workspace
version. Add per-package tags only if versions ever diverge, and only after the
contract is stable enough that they will not confuse SDK consumers.

## Notes

Release notes should name which examples were rebuilt and which package
versions they run. They also say that the live wallet gate passed, or why it
was skipped.

Do not publish npm tarballs from automation. npm publishing stays on the
maintainer's machine. RubyGems, PyPI and Composer publishing use their
protected workflows.
Do not expand new SDKs, framework adapters, React default UI, provider-data
variants, or generated models unless the shared contract and conformance gate
cover the behavior they expose.

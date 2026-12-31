# Building openreceive.org From This Repo

This page is for whoever maintains the openreceive.org site repository. The
site and the library ship separately. The only link between them is this file
and the machine-readable [`docs/site-contract.json`](../site-contract.json) it
describes. Read the contract. This page explains why each part of it exists.

## Why there is a contract at all

The agent directions in [`docs/agents/`](../agents/) cover Express, Fastify,
Next.js, Rails, FastAPI, Django, plain PHP, Laravel, BTCPay Server, and WordPress
with WooCommerce. They are the payloads behind the site's
**Copy agent directions** button. People paste them into Cursor, Claude or
Codex. From then on, the URLs inside them are in use in other people's editors,
and we cannot recall them. A link the site stops serving fails badly. A coding
agent cannot tell a 404 from a blocked network, so its next move is to invent
the API it could not read.

So the URLs the directions name are a published interface, not a
documentation nicety. They are generated from `docs/manifest.json`. On this
side, `npm run check:docs` enforces them in CI: it fails if a direction links to
anything the contract does not publish.

That interface is the **raw markdown**, not the rendered page. openreceive.org
renders guides in the browser. So `curl https://openreceive.org/guides/storage`
returns an application shell: a few KB of `<head>` and an empty
`<div id="root">`, with none of the guide in it. The directions have one
reader, a coding agent. To that reader, the shell looks exactly like a blocked
network. That is the failure the contract exists to prevent, only now it
arrives with a 200. So every entry the site renders from a source here carries
a `markdown_path` as well as a `path`, and the directions link the
`markdown_path`.

## `contract_version`

The contract is at **v14**. A site that reads it should refuse to publish a
version it does not understand, rather than publish part of it. A half-honoured
contract is how a payload ends up linking a page nobody serves.

- **v1**: `publish[]`, `site_owned[]`, `never_publish[]`.
- **v2**: adds `markdown_path` to every `publish[]` entry rendered from a
  source here. This is a version bump rather than an additive field because the
  directions generated with it link `markdown_path`. A site that ignores the
  field serves 404s for the entire reading list.
- **v3**: adds `agent_discovery` (below) and the `/agents` page in
  `publish[]`. It retires the `/agents.md → /llms.txt` redirect, because
  `/agents.md` is now the markdown twin of the `/agents` page. The version
  bumps for the same reason as v2. The agent skills and directions generated
  with the contract link `/llms.txt`, `/openapi.yaml`, and `/agents.md`. A site
  that ignored the section would 404 links already in use in other people's
  editors.
- **v4**: adds the `/btcpay` page (`kind: plugin-readme`) and `assets[]`. The
  BTCPay Server home on the site is the plugin's own README, rendered from
  `packages/dotnet/BTCPayServer.Plugins.OpenReceive/README.md`. It has a twin
  at `/btcpay.md`, like a guide. So the page a merchant reads and the README
  the plugin ships are the same bytes. Its screenshots are listed in `assets[]`
  and served verbatim under `/assets/`. The version bumps because a site that
  ignored `assets[]` would render the home page with every image broken.
- **v5**: adds `frameworks[]`. Each row describes one framework landing page
  (`/integrations/<id>`: `express`, `fastify`, `nextjs`, `rails`,
  `btcpay-server`). A row carries everything the page renders:
  - the heading
  - the quickstart page and title
  - the copy-button payload path
  - the install line
  - the version floor
  - the finished-example URL
  - the demo port
  - a `video` slot
  - `shared_checkout_demo`

  This repo generates and gates the table. Every quickstart must be a public
  doc, and every agent stack a payload. Every example must be a directory.
  Every video must be null, an absolute URL, or an `assets[]` entry. So if a
  demo or guide goes missing, this repo's build fails, not the site's. v5 also
  adds two payloads (`/agent-directions/fastify.md`,
  `/agent-directions/next.md`) and their guides. The version bumps because the
  landing template reads the table instead of a hand-kept list. A site on v4
  has no framework pages. A site that half-read v5 could render a page for a
  framework whose payload it does not serve.
- **v6**: `frameworks[]` gains rows outside the Node and Ruby ecosystems: the
  `php` family (`laravel`, `php`) and the `python` family (`django`,
  `fastapi`). It adds the `/agent-directions/{laravel,php,django,fastapi}.md`
  payloads and their quickstarts. The row shape is unchanged, but the `family`
  value is new vocabulary the landing template must render:
  - the install snippet is a `composer require …` or
    `pip install "openreceive[…]"` line instead of `npm install`
  - `adapter_package` names a Composer package or a PyPI extra
  - `requires` states a PHP or Python floor

  A site on v5 would render those rows with an npm install line that installs
  nothing, so the version moves. WordPress + WooCommerce also uses the `php`
  family, with a plugin-upload instruction instead of a Composer command.
  Render `install` verbatim. Never infer an installer from `family` or
  `adapter_package`. The WordPress plugin overview is `/wordpress` (raw twin
  `/wordpress.md`), with its screenshot in `assets[]`. These WordPress rows use
  the existing v6 shape, so they are not a new contract version.
- **v7**: each `/agent-directions/<stack>.md` becomes a **cover** (kind
  `agent-directions-cover`, about 300 bytes), and the full directions move to
  `/agent-directions/<stack>/full.md` (kind `agent-directions-payload`, named
  by the cover's `full_path` and by each framework row's new
  `agent_full_path`). The cover holds a title with the release, the full
  file's size, one `curl -fsSL` line to `full_path`, and one sentence saying
  to do that first. The reason is the bare-link prompt ("Follow these
  directions: https://openreceive.org/agent-directions/woocommerce.md"). A
  web-fetch tool such as Claude Code's returns another model's rewrite of the
  page, not the page. A rewrite of the 18 KB file dropped Step 0, and even a
  download block at its top. A rewrite of a page with one instruction keeps
  it. The pasted URL is unchanged, so links already in prompts, videos and
  editors keep working. The copy button now copies `agent_full_path`, so a
  paste is still complete without a network. The version bumps because a site
  on v6 would serve no `full.md`, which turns every cover's one instruction
  into a 404, and its copy button would copy the cover.

- **v8**: adds the platform pages and Tested badges. `platforms[]` has one row
  per place people build or host an app: Vercel, v0, and planned rows for
  Replit, Lovable and Supabase. `platforms_index` names the `/platforms` page
  and the guide that explains the badges. Every `frameworks[]` row gains
  `tested`. The guide at `/guides/v0` moved to `/guides/vercel`, with two
  `site_redirects[]` entries. The layout is in [Platforms](#platforms-contract-v8)
  below. The version bumps because published guides now link `/platforms`, so
  a site on v7 would serve 404s for those links.
- **v9**: every `frameworks[]` row gains `type` and `capabilities`, and five
  recipe rows join the table: `sveltekit`, `nuxt`, `astro`, `react-router` and
  `tanstack-start`. A recipe row has no agent directions and no example app,
  so its `agent_stack`, `agent_payload_path`, `agent_full_path`,
  `example_path` and `example_url` are null, and its `quickstart_path` is the
  recipe. The Lovable platform row now runs on `tanstack-start`. The layout is
  in [Integration types](#integration-types-contract-v9) below. The version
  bumps because a site on v8 would draw a copy button and an example link
  from those nulls.
- **v10**: a recipe row may carry agent directions. The five recipe rows get
  an `agent_stack` (their own id) and with it an `agent_payload_path` and an
  `agent_full_path`, and `publish[]` gains their covers and full payloads,
  which inline the recipe as the quickstart. Their `example_path` stays null.
  A recipe row gains `tested` once its trials pass. The version bumps because
  a site on v9 hides the copy button on every recipe row, so it would publish
  the payloads with no way to copy them.
- **v11**: `via-btcpay` rows: Odoo and Magento, stores that reach OpenReceive
  through BTCPay Server. Their guide is the merchant's setup, their copy
  button gives the BTCPay directions, and they have no example app and no
  shared checkout demo, so `example_path` and `example_url` are null and
  `shared_checkout_demo` is false. Their `tested` comes from a BTCPay-route
  run (`npm run trial:btcpay-route`), not an agent trial: it carries
  `via: "btcpay-route"`, the `store` and `btcpay` versions it ran, and the
  BTCPay plugin's version as `release`. Label it "Tested via BTCPay · <date> ·
  plugin <release>". The version bumps because a site on v10 requires an
  example on every row that is not a recipe.
- **v12**: platform variants. A platforms[] row may carry `variant_of` (the
  id of another row), `variant_key` and `variant_label`. Vercel with no
  framework (`vercel-functions`) is a variant of `vercel`: one platform
  built two ways, shown as one card with a chooser on its page. See
  [Variants](#variants-contract-v12). The version bumps because a site on
  v11 draws every row as its own card: two Vercel cards with one logo.
- **v13**: `frameworks[]` gains the `dotnet` family (C# and .NET), first for
  the `nopcommerce` row: a plugin ZIP per nopCommerce line, uploaded in the
  nopCommerce admin. Group `dotnet` rows under "C# & .NET". The row shape is
  unchanged, and its `install` is an admin upload instruction, not a package
  command: render `install` verbatim, as for every family. The version bumps
  because the `family` value is new vocabulary: a site on v12 has no group to
  put the row in.
- **v14**: `frameworks[]` gains the `go` family, with one row, `go`. Group it
  under "Go". Its `install` is a `go get` line, and its `adapter_package` is a
  module path that contains slashes: do not build a registry link from it, and
  link `https://pkg.go.dev/<adapter_package>` if the page links one. The row
  shape is unchanged. The version bumps for the same reason as v13. **Do not
  sync the site with this contract before the module's first tag**
  ([release process](release-process.md#the-go-module)): until then the
  install line gives an untagged commit of `master`.

`release_version` changes with every library release and says nothing about the
shape of this file. `contract_version` changes only when the site has to do
something new.

## On every OpenReceive release

1. Select the docs revision for the release. Normally this is the release tag.
   A later docs-only commit may document the same `release_version`. When you
   apply a docs correction, select that explicit commit and record it next to
   the library version. Never move a public release tag to update the site.
2. Read [`docs/site-contract.json`](../site-contract.json). It is committed, so
   you do not need to build anything to read it. Running
   `npm ci && npm run build:docs` also produces
   `dist/openreceive-docs-<release_version>.tar.gz`, a complete import bundle.
   It contains the contract, `public-search-index.json`, `bundle.json`, and
   every public source under `sources/<source>`. That includes markdown, the
   OpenAPI file, screenshots and video. See the bundle layout below. The old
   `dist/docs/manifest.json` and `search-index.json` include contributor
   documents and are local tooling inputs. Do not serve them or use them for
   public search.
3. Publish every entry in `publish[]`: render `source` (a markdown path in this
   repo) at `path`. `release_version` tells you which library release the set
   belongs to.
4. Serve every `markdown_path` as **raw markdown**: the `source` file's bytes,
   `text/markdown; charset=utf-8`, no chrome. This is required. The directions
   link it, so a site that publishes only `path` ships a reading list that
   resolves to blank pages.
5. Serve every `agent-directions-payload` entry (`/agent-directions/<stack>/full.md`)
   and every `agent-directions-cover` entry (`/agent-directions/<stack>.md`)
   as **raw markdown**: the source's exact bytes, `text/markdown`, no chrome.
   The copy button copies the payload. Never copy a cover, and never add
   anything to one: every extra line competes with its curl line when a
   fetch tool rewrites it.
6. Serve every `agent_discovery.artifacts[]` entry **verbatim**: the named
   `source` file's exact bytes at `path`, with the given `content_type`. Do not
   render it or add chrome. Today there are two:
   - `/llms.txt`, generated here from the manifest. Do not write your own.
   - `/openapi.yaml`, the normative `spec/openapi/openreceive-http.v1.yaml`,
     copied so the two can never drift. Never regenerate or reformat it.
7. Honour `agent_discovery.head_links` on rendered pages. Every page carries
   `<link rel="describedby" href="/llms.txt">`. Every `publish[]` entry with a
   `markdown_path` links it as
   `<link rel="alternate" type="text/markdown" href="…">`. This is the llms.txt
   v2 discovery convention, so a browsing agent finds the markdown without
   guessing.
8. Serve every `assets[]` entry **verbatim**: the named `source` file's bytes
   at `path` with the given `content_type`. The `publish[]` entry that embeds
   an asset (`referenced_by`) refers to it relative to its own source file. For
   example, the plugin README uses
   `../../../docs/assets/btcpayserver/5-click-OR-icon.webp`. So the renderer
   resolves each `<img src>` against the source path and maps anything under
   `docs/assets/` to `/assets/<rest>`. Do this in the page and in the markdown
   twin alike. The generator refuses any image outside `docs/assets/`, so that
   rule covers every case. A README that a registry publishes links by full
   URL, so it names the same file as
   `https://raw.githubusercontent.com/OpenReceive/openreceive/master/docs/assets/<rest>`:
   map that to `/assets/<rest>` too. The WordPress README does this.
9. Publish nothing in `never_publish[]`. Those are contributor docs: release
   keys, unreleased internals, forbidden-change lists.
10. Render one landing page per `frameworks[]` row at `/integrations/<id>`:
    - the hero from `heading`
    - the copy button on `agent_full_path`. Where the page shows a link or a
      prompt for the user to give an agent ("Follow these directions: …"),
      use `agent_payload_path`, the cover
    - the guide link on `quickstart_path`
    - the install line and `requires`
    - the example link on `example_url`

    Hide the video slot while `video` is null. Play an absolute URL, or serve an
    `/assets/` path from `assets[]`. When `shared_checkout_demo` is false (BTCPay
    or WordPress), show the video and screenshots, when available, instead of
    the shared checkout panel. A null video stays hidden. WordPress uses the
    `/wordpress` overview and screenshot. BTCPay uses `/btcpay` and its video.
    Keep every framework row, including FastAPI, Django, PHP, Laravel and
    WooCommerce. Do not maintain a smaller site-side list. Since v9, show each
    row's `type` and `capabilities`, and draw recipe rows without an example
    link, as [Integration types](#integration-types-contract-v9) describes.
    Since v10, a recipe row with an `agent_full_path` has a copy button.
11. Import every `site_redirects[]` entry into the Rails routing layer. A direct
    request to `from` must return its `status` and a `Location` resolving to `to`,
    before any SPA fallback. Follow the target and require a successful page.
    See the WordPress alias requirement below.
12. Render the platform pages from `platforms[]` and `platforms_index`
    (contract v8), as [Platforms](#platforms-contract-v8) describes. Show the
    Tested badge on every framework card and framework page whose `tested` is
    not null.
13. Confirm every path in `site_owned[]` still resolves. Most of them are yours.
    The agent-discovery trio (`/llms.txt`, `/openapi.yaml`, `/agents`) is listed
    there as must-exist, but it comes from this repo as described above.

## Site redirects and the WordPress integration alias

Website requirements start in this OpenReceive repository. Update the contract
and docs here, regenerate the import bundle, then have the openreceive.org Rails
app read that revision through its existing `bin/rails docs:sync` workflow.
The site applies the imported requirements, verifies them, builds and deploys.
Do not maintain a second redirect list or edit copied agent directions there.
Private Rails implementation and deployment configuration stay in the site repo.

`site_redirects[]` uses the existing contract v6 field. Each row has `from`, `to`,
`status` and `must_exist`. The WordPress alias is required:

```json
{
  "from": "/integrations/wordpress",
  "to": "/integrations/woocommerce",
  "status": 301,
  "must_exist": true
}
```

The target renders the existing `frameworks[]` row with `id: "woocommerce"`
and its `/agent-directions/woocommerce/full.md` copy payload. WordPress is an alias,
so it adds no second framework row, quickstart, or agent payload. The `/wordpress`
plugin overview and `/wordpress.md` raw README retain their existing routes.

The Rails sync must consume this row and enforce it in its publication checks.
If its importer does not yet apply `site_redirects[]`, implement that support in
the site as part of consuming this revision; do not silently discard the row.
Check an unauthenticated GET and HEAD of `/integrations/wordpress` for a 301,
verify the Location points to `/integrations/woocommerce`, and require that page
and its copy payload to succeed. A client-side navigation redirect or an HTML
shell with status 200 does not satisfy the contract. The generator rejects
redirects that shadow pages, duplicate paths, or target an undeclared page.

## Import bundle and publication checks

Build from a clean checkout of the selected docs revision:

```sh
npm ci
npm run build:docs
npm run check:docs
```

The archive is an **import input**. It is not a static website to extract over
the web root. Its layout is:

```text
bundle.json                  # bundle_version 1, release, revision, dirty flag, SHA-256 inventory
site-contract.json           # the v6 routes and publishing obligations
public-search-index.json     # public pages, including agents and plugin overviews
sources/docs/...             # exact public guide/payload/discovery/media bytes
sources/packages/...         # the published plugin READMEs
sources/spec/openapi/...     # exact normative OpenAPI bytes
```

Every contract `source` resolves to `sources/<source>`. `bundle.json.files[]`
records each file's relative `path`, byte count and SHA-256. Before importing:
- verify those entries
- require the expected `release_version`
- record `source_revision`

Release builds from Git must have `source_dirty: false`. An exported source tree
has null Git provenance. Use it only when you verify its revision separately.
Do not mix indexes, contract files or images from different bundles.

In the private site repository, point `bin/rails docs:sync` at this selected
checkout, or teach its importer the bundle layout. Then build the site's JS and
deploy through that repository's normal process. The importer interface and
hosting configuration belong to the private site. This repository specifies
the importer's inputs and obligations. It does not prescribe undocumented
command flags.

Before making the new site version live, check the staged site against the
contract:

- Every rendered `publish[].path` and every `markdown_path` returns successfully.
  Raw markdown has `text/markdown`, with no application shell and no login
  redirect.
- Every copy-button payload matches its bundled source byte for byte and fits
  its recorded `bytes`. Copy buttons exist on every matching quickstart and
  `/integrations/<id>` page.
- `curl -fsSL` of every cover returns its bundled source byte for byte (no
  redirect to a page, no application shell), and `curl -fsSL` of its
  `full_path` returns the payload.
- Discovery artifacts and media match their source bytes and `content_type`.
  Each rendered page has the specified discovery and markdown alternate links.
- Public search includes every page in `public-search-index.json` and no
  contributor documents. Keep `path` and `markdown_path` as the index gives them.
- Framework pages use every `frameworks[]` row, with the supplied install text,
  requirements, example link and payload. Null videos render no empty player.
- Intra-doc links and plugin images resolve after source-path rewriting.
  `site_owned[]` paths remain available. Every `site_redirects[]` entry returns
  its exact HTTP status and target; following it reaches the declared page.
- The site footer/docs version matches `release_version`.
- Before presenting an install flow as available, the package versions and
  downloadable artifacts it needs exist: npm, RubyGems, PyPI, Packagist, the
  standalone checkout tarball, and a built WordPress zip when that install path
  is offered. A Composer bootstrap alone does not mean Packagist has discovered
  the release. The WordPress.org install line is right once the wordpress.org
  plugin API lists the release version; until then the release ZIP is the
  install path.

## The routes

| Kind | Path | Notes |
| --- | --- | --- |
| `guide` | `/guides/<slug>` | Every public doc. `/guides` itself is the index (`docs/guides/README.md`). |
| `api-docs` | `/api_docs` | Alias of `/guides/api-reference`. Kept because the directions and the site have always linked it. |
| `agent-directions` | `/guides/agent-directions-<stack>` for every payload stack | The payload as a normal page, for people reading it. |
| `agent-directions-cover` | `/agent-directions/<stack>.md` for every payload stack | The URL people paste. About 300 bytes of `text/markdown` whose one instruction is to `curl` the `full_path` (contract v7). |
| `agent-directions-payload` | `/agent-directions/<stack>/full.md` for every payload stack | The full directions as `text/markdown`: the bytes the copy button copies and the cover's curl fetches. |
| permanent redirect | `/integrations/wordpress` | `site_redirects[]`: HTTP 301 to `/integrations/woocommerce`, applied before the SPA fallback. |
| framework page | `/integrations/<id>` | `frameworks[]` (contract v5; `php` and `python` families since v6; `type`, `capabilities` and recipe rows since v9; the `dotnet` family since v13; the `go` family since v14). Not a `publish[]` entry, because the page is the site's own template rendered from the row. The row names which `publish[]` pages it links. |
| platforms index | `/platforms` | `platforms_index` and `platforms[]` (contract v8). The site's own template: every row, grouped by `kind`. Not a `publish[]` entry. |
| platform page | `/platforms/<id>` | One page per `platforms[]` row whose `path` is not null: a header rendered from the row, then the guide at `guide_source`, rendered. Its twin `/platforms/<id>.md` serves the guide's raw markdown. |
| `agents-page` | `/agents` | The entry point for coding agents (`docs/site/agents.md`): skills, install commands, which artifact answers which question. Rendered and twinned like a guide. Worth a link in the docs navigation. |
| `plugin-readme` | `/wordpress`, `/btcpay` | Render the plugin README and its markdown twin. WordPress has a screenshot and no video. BTCPay carries a `video` field: play `video.path` inline at the top of the page, with `video.poster` as its poster (both are `assets[]` entries), in place of the README's GitHub-only attachment URL. `/btcpay` is the BTCPay Server home: the plugin README (`packages/dotnet/BTCPayServer.Plugins.OpenReceive/README.md`) rendered and twinned like a guide, with its screenshots from `assets[]`. Link it from the site navigation as the BTCPay entry point. The guides (`/guides/quickstart-btcpay`, `/guides/btcpay-reference`, and the swap guides) are the full documentation behind it. |
| `asset` | `/assets/<path>` | `assets[]`: the verbatim bytes of a file under `docs/assets/` that a `publish[]` entry embeds or links. These are the README's screenshots, its demo video (`video/mp4`) and the poster frame that links to it. Rewrite the link the same way as an image `src`. |
| `llms-index` | `/llms.txt` | `agent_discovery.artifacts[]`: the verbatim bytes of `docs/site/llms.txt`. |
| `openapi` | `/openapi.yaml` | `agent_discovery.artifacts[]`: the verbatim bytes of the normative OpenAPI file. |

Every rendered `publish[]` page also carries a `markdown_path`; framework
landing pages and redirects do not. Payloads and discovery files are already
raw artifacts. The `markdown_path` is always the `path` with
`.md` appended:

| `path` | `markdown_path` |
| --- | --- |
| `/guides/storage` | `/guides/storage.md` |
| `/guides` | `/guides.md` |
| `/api_docs` | `/api_docs.md` |

Serve the `source` file at `markdown_path` as `text/markdown; charset=utf-8`,
unrendered. Link rewriting (below) is fine and expected there. It is the same
document, in a form a program can read. Two rules make it worth having: it
never returns HTML, and it never 404s while `path` works.

**The renderer must rewrite intra-guide links.** Guides link to each other by
filename, such as `[Payment storage](storage.md)` or
`[errors](api-reference.md#errors)`, because people also read them in the
repository. On the page, map `<slug>.md[#anchor]` to `/guides/<slug>[#anchor]`.
In the markdown twin, map it to `/guides/<slug>.md[#anchor]` instead. A reader
that followed one link will want to follow the next, and it still has no
browser.

Resolve links by `source` path, not only by filename. A recipe under
`docs/recipes/` and a plugin README under `packages/` have different bases.
Look up the resolved repo path in `publish[]` and `assets[]`, and keep anchors.
Some existing repository files have no public site route: examples, package
source, or contributor material. Link those to GitHub at the selected docs
revision. Never invent a `/guides/` route for them, and never publish
`never_publish[]` content. Use the same rules for ordinary links and images.
Leave external URLs as they are.

The agent payloads need none of this. Every link in them is already absolute
and already points at a `.md`, which is the point of them.

## Integration types (contract v9)

A visitor should know from the card what they are getting: a package we
publish and test, a guide over another package, or a page of code to copy.
Every `frameworks[]` row says which in `type`:

| `type` | Meaning | Rows today |
| --- | --- | --- |
| `package` | An OpenReceive adapter for this framework, installed from its registry | `express`, `fastify`, `nextjs`, `rails`, `django`, `fastapi`, `laravel`, `php` |
| `plugin` | A store plugin, installed from the store's plugin directory | `woocommerce`, `btcpay-server`, `paymenter`, `fossbilling`, `prestashop`, `thirtybees`, `litecart`, `hikashop`, `grav`, `odoo`, `medusa` |
| `guide` | A quickstart and agent directions over another row's package, with an example app and agent trials | `nestjs` (on `@openreceive/express`), `flask` (on the `openreceive` engine) |
| `recipe` | A recipe page of code to copy, with no example app. Since v10, agent directions that inline the recipe, and agent trials | `sveltekit`, `nuxt`, `astro`, `react-router`, `tanstack-start` |
| `via-btcpay` | A store that takes payments through BTCPay Server and its plugin, tested end to end by `npm run trial:btcpay-route` (v11) | `magento` |

Show the type on every framework card and at the top of every framework
page, in words a merchant reads: "Package", "Plugin", "Guide", "Recipe" and
"Via BTCPay Server". Never show a recipe or a guide as a package. The Tested
badge stays separate: it comes only from `tested`, which a recipe row has
only once its agent trials pass (v10).

### The capability record

`capabilities` holds five plain sentences for a "How it runs" list on the
framework page, the same kind of list as a platform page's:

| Field | Label | Meaning |
| --- | --- | --- |
| `runtime` | Tested on | What CI and the agent trials run it on. For a recipe, what the recipe's own check ran on. |
| `databases` | Databases | The databases CI and the trials run it with |
| `secrets` | Secrets | Where the wallet code and the optional swap code live |
| `refunds` | Refunds | What a refund can and cannot do. The wallet code is receive-only, so no row refunds a settled Lightning payment. |
| `mobile` | Mobile apps | What a mobile app may assume. No row has an app SDK. |

`requires` is still the version floor. `runtime` is what was run, so the two
can differ: Laravel's floor is 11, and it is tested on 12 and 13.

### Recipe rows

A recipe row's `quickstart_path` is its recipe (`/guides/<id>-recipe`), so:

- the page's guide buttons read "Read the recipe", not "Full quickstart"
- since v10, the copy button and the agent-directions caption appear when
  `agent_full_path` is set, as on any other row. When it is null, offer the
  recipe instead.
- there is no example link, because `example_url` is null
- there are no quoted snippets. The setup section is the install line and a
  pointer to the recipe, which holds the route, the database and the page.
- the shared checkout demo still applies: a recipe renders the same checkout.

Logos for the new rows are the site's own, like every framework logo. Until
one exists, draw the card without it.

## Platforms (contract v8)

A framework is the code an app is written in, and decides which OpenReceive
package to install. A platform is where the app is built or hosted. A platform
has no package and no agent directions of its own. It runs on a framework and
adds where the secrets live, which database URL to use, a starter, and, for an
AI builder, the prompt to paste into its chat. The site shows platforms as
their own section, next to the frameworks, never inside the framework grid.

### The data

Each `platforms[]` row carries:

| Field | Meaning |
| --- | --- |
| `id`, `label` | The URL slug and the display name ("Vercel", "v0") |
| `kind` | `ai-builder`, `host`, `database` or `store`. Group by it. |
| `summary` | One factual sentence. Use it, or write better marketing copy on the site. |
| `status` | `tested`, `guide` or `planned` (below) |
| `path`, `markdown_path` | `/platforms/<id>` and its twin. `null` while planned. |
| `framework`, `framework_path` | The `frameworks[]` row it runs on, and that page. Null when no framework page exists yet. |
| `database`, `secrets`, `settlement` | Plain facts for a small "How it runs" list on the page |
| `guide_path`, `guide_source` | The full guide. The platform page renders `guide_source` below its header. |
| `prompt` | Text for a Copy prompt button, or null. Copy it verbatim. |
| `starter` | `{ label, url, source_url }` or null. `url` is a one-click deploy link. |
| `variant_of`, `variant_key`, `variant_label` | Contract v12. A variant names its parent row in `variant_of`. Every row in a group (the parent and its variants) carries a `variant_key`, a URL slug such as `functions`, and a `variant_label` for the chooser. Null on rows with no variants. See [Variants](#variants-contract-v12). |
| `tested` | `{ date, release, agents? }` of the latest passing agent trials, or null. `agents` lists the coding agents and models that ran them, as `agent/model` (`cursor/grok-4.7-medium-fast`, `codex/default`) |

Logos are the site's own, like the framework logos. This repo sends facts, not
artwork or marketing copy.

### Status and the badge

- **`tested`**: show a badge such as "Tested live · Oct 7, 2026 · 0.4.19",
  built from `tested.date` and `tested.release`. Link it to
  `platforms_index.method_guide_path`, the "How we test platforms" guide.
- **`guide`**: documented, not yet tested end to end. Show no badge, or a
  neutral "Guide" label.
- **`planned`**: no page and no link. List it as "Coming next" on the index if
  you want to show momentum. Never show a planned row as available.

Never show Tested without a `tested` value. The badge is a claim that a real
deploy passed. Framework rows use the same `tested` field, and the badge
belongs on the framework cards and pages too.

### The home page

Add a Platforms section next to the framework section, in the same style:

- label: PLATFORMS
- headline: "Where are you building?"
- subline: "Start from a template, or paste one prompt. Every platform marked
  Tested has a real deploy behind it."
- one card per row whose `path` is not null and whose `variant_of` is null:
  logo, `label`, `summary`, "Runs on" plus the framework label, the badge, and up to three actions:
  - Get started, linking `path`
  - the starter's `label`, linking `starter.url`, when `starter` is set
  - Copy prompt, copying `prompt`, when `prompt` is set
- a "See all platforms" link to `/platforms`

While only a few platforms have pages, put this section below the frameworks.
Once AI builders such as v0, Replit and Lovable are live, move it above them:
many people who use those tools do not know their framework.

### `/platforms`

The index works as a marketing page and as proof:

- headline: "Tested on the platforms you build with"
- one paragraph explaining the method, linking `method_guide_path`. An AI
  coding agent starts from a plain app on the platform and follows the
  published directions. The result is deployed to the real platform, and the
  live site must issue a real Lightning invoice and refuse a stranger.
- every row whose `variant_of` is null, grouped by `kind` (AI app builders,
  Hosting, Databases, Stores), as cards with the badge. Planned rows appear as "Coming next" without a link.
- a short pointer to the framework section for people who write their own code

### `/platforms/<id>`

- a header from the row: logo, `label`, `summary`, the badge, the starter
  button and the Copy prompt button
- a "How it runs" list: "Runs on" (`framework`, linking `framework_path`),
  `database`, `secrets`, `settlement`
- below it, the guide at `guide_source`, rendered like any guide, with the same
  link rewriting
- the prompt holds one line per paragraph, so the copied text pastes into a
  builder's chat without line breaks mid-sentence. Wherever the site shows it
  (the guide's ```` ```text ```` block between the `platform-prompt` markers,
  or a preview beside Copy prompt), wrap long lines on screen
  (`white-space: pre-wrap`) and copy the text unchanged
- the twin `/platforms/<id>.md` serves the raw guide markdown

### Variants (contract v12)

Some platforms are built more than one way: an app on Vercel is Next.js, or
static pages with functions and no framework. Each way has its own guide,
prompt, starter and trials, so each is its own row, and the rows form a group:
the parent (`vercel`) and each row whose `variant_of` names it
(`vercel-functions`).

- **One card.** The home page and `/platforms` draw the parent only. Its
  `summary` covers every way in.
- **A chooser on the page.** `/platforms/<id>` for any row in the group shows,
  above the starter and Copy prompt buttons, one question: "How is your app
  built?", with one choice per row, labelled `variant_label`, parent first,
  then the variants in the contract's order. The chosen row's logo, summary,
  badge, buttons, "How it runs" list and guide fill the page.
- **A link to a choice.** `/platforms/<parent>?kind=<variant_key>` opens the
  page with that row chosen, for a link someone sends: `?kind=functions` on
  `/platforms/vercel` is the no-framework way. Choosing in the chooser puts
  the same URL in the address bar, so the address is always shareable. The
  parent's own key needs no parameter; an unknown key falls back to the
  parent. The short link keeps the query: `/vercel?kind=functions`.
- **Every row keeps its page.** `/platforms/<variant id>` still answers, with
  that row chosen, and its twin `/platforms/<variant id>.md` serves its guide.
  Links already sent keep working.

Two rows can share one guide. `vercel` and `v0` do: the Vercel page leads with
the deploy button, and the v0 page leads with Copy prompt.

## The copy button

- Copy the payload **verbatim and whole**. No site chrome, no truncation, no
  "read more". The payload is built to be complete on its own. It inlines the
  stack's quickstart in full, so an agent can finish the integration even with
  no network, a blocked github.com, or no fetch tool at all.
- `tools/docs/generate-agent-directions.mjs` limits the payload in this repo
  to 52 KB (~13k tokens, about 1,000 lines). The limit exists because an agent
  has to absorb the payload in one prompt alongside the user's own code.
  `bytes` in the contract is what the button will copy. If a payload ever
  exceeds the budget, CI here fails before it reaches you.
- Put the button on the matching quickstart page and on the framework landing
  page (`frameworks[].agent_full_path`). Label what it is: directions for a
  coding agent, including the quickstart itself. The cover at
  `agent_payload_path` is for links, never for the button.

## `/llms.txt`, and the recommended `/llms-full.txt`

`/llms.txt` is no longer yours to generate. Since contract v3 it is an
`agent_discovery` artifact: serve the committed `docs/site/llms.txt` byte for
byte. This repo generates it from the manifest
(`tools/docs/generate-llms-txt.mjs`). It links every guide's markdown twin and
is stamped with the release version. A site-side copy could only drift from
the docs set it indexes.

`/llms-full.txt` is still recommended, and the site generates it. It is the
`publish[]` guide sources joined into one file, for agents that want the whole
corpus in one fetch. It does not replace the copy button. The payload is the
subset that fits in one prompt, with Step 0 in front of it.

## What breaks integrations

Renaming or dropping any of these breaks a payload that someone has already
pasted:

- a `/guides/<slug>` path in `publish[]`
- a `frameworks[].id`. The quickstart pages and the homepage grid link the
  site's `/integrations/<id>` URL.
- **any `markdown_path`**. This is where the directions actually send an agent.
  So it is the path most likely to go quietly missing, and its absence is the
  hardest to notice from a browser.
- the `/api_docs` alias
- an `/agent-directions/<stack>.md` cover or its `/agent-directions/<stack>/full.md`.
  The covers are in prompts and videos; the full files are what each cover's
  curl line fetches.
- the `/btcpay` page and its `/btcpay.md` twin, and any `/assets/` path the
  README embeds. People also read the README on GitHub, so the site is not its
  only reader. But BTCPay's plugin directory links the page as the plugin's
  documentation.
- any path in `site_owned[]`. Today those are `/contact`,
  `/get_a_nwc_code_to_receive_payments`, `/set_up_swap_provider`, `/guides`,
  `/`, `/privacy`, and the agent-discovery trio `/llms.txt`, `/openapi.yaml`,
  `/agents`. `/privacy` holds the terms and privacy policy for the price
  mirror (`/api/v3/simple/price`); the WordPress.org plugin readme links it,
  and the plugin directory requires that link for every external service.
  The shipped agent skills link all three of the trio. Skills travel inside
  published npm packages and gems, so they cannot be recalled at all.

If one has to change, change it here first. Add the slug to the manifest, run
`npm run build:docs`, and let the directions regenerate against the new name.
The generators are:
- `tools/docs/generate-agent-directions.mjs`: payloads, budget, link check
- `tools/docs/generate-site-contract.mjs`: the contract
- `tools/docs/build-index.mjs`: manifest coverage and search index

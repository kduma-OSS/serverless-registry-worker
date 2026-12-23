# Deploying Serverless Registry

This guide takes you from nothing to a working registry on your own Cloudflare account, and
then covers updates, the limits of the free plan, backups and troubleshooting. The
[specification](spec.md) ("Deployment, configuration and updates") describes the design behind
it; the [HTTP API contract](api.md) has the exact behaviour of every endpoint.

- [1. Before you start](#1-before-you-start)
- [2. Deploy the Worker](#2-deploy-the-worker)
- [3. What gets provisioned](#3-what-gets-provisioned)
- [4. Settings](#4-settings)
- [5. Custom domain](#5-custom-domain)
- [6. First run](#6-first-run)
- [7. Updating](#7-updating)
- [8. Cloudflare free plan limits](#8-cloudflare-free-plan-limits)
- [9. Backups](#9-backups)
- [10. Troubleshooting](#10-troubleshooting)

## 1. Before you start

You need:

- A **Cloudflare account**. The free plan is enough for a small team (see
  [section 8](#8-cloudflare-free-plan-limits)). R2 has to be enabled once in the dashboard
  (**R2 Object Storage** → **Overview**); Cloudflare may ask for a payment method even for the
  free tier.
- A **GitHub account** for the repository the registry is deployed from, and for publishing
  with GitHub Actions.
- Optionally, a **domain whose DNS is on Cloudflare**, e.g. `packages.example.com`. Without
  one the registry runs at `https://serverless-registry.<your-subdomain>.workers.dev`.
- The [`sreg` CLI](https://github.com/kduma-OSS/serverless-registry-cli#install) on your
  machine, or the [publish action](https://github.com/kduma-OSS/serverless-registry-action)
  in your pipelines, to publish packages.

Nothing installation-specific is ever committed to the repository: account IDs, bucket
credentials, the domain and every secret live in the Cloudflare dashboard. That is what keeps
updates conflict-free ([section 7](#7-updating)).

## 2. Deploy the Worker

The same repository supports three ways to deploy. Pick one.

| Path                                                        | For whom                        | Deploys on                       |
| ----------------------------------------------------------- | ------------------------------- | -------------------------------- |
| [Deploy to Cloudflare button](#deploy-to-cloudflare-button) | most installations              | every push to your `main`        |
| [Fork + GitHub Actions](#fork-and-github-actions)           | those who prefer GitHub Actions | every push to your fork's `main` |
| [Local `npm run deploy`](#local-deploy)                     | developers and one-off installs | every time you run it            |

### Deploy to Cloudflare button

1. Open
   <https://deploy.workers.cloudflare.com/?url=https://github.com/kduma-OSS/serverless-registry-worker>
   (the button at the top of the [README](../README.md) links there) and sign in to
   Cloudflare.
2. Connect your GitHub account and choose a name for the repository Cloudflare creates for
   you. It is a copy of this repository in your account, not a fork.
3. Review the resources Cloudflare is about to create from `wrangler.jsonc`: the Worker
   `serverless-registry`, a KV namespace for the `AUTH` binding and the R2 bucket
   `serverless-registry`. **Keep the suggested names.** If you rename the bucket, the
   `R2_BUCKET_NAME` variable must be changed to the same name ([section 4](#4-settings)), and
   every renamed resource makes later updates harder.
4. The setup page also asks for the five installation settings listed in
   [`.dev.vars.example`](../.dev.vars.example) (`PUBLIC_URL`, `S3_ENDPOINT`,
   `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `SESSION_SECRET`) and stores them as secrets.
   [Section 4](#4-settings) explains each one; whatever you do not have yet (the R2 API token
   needs the bucket to exist), enter as a placeholder and replace it there after the deploy.
5. Leave the build settings at their defaults (`npx wrangler deploy`) and click **Create and
   deploy**.

<!-- screenshot: the Deploy to Cloudflare page with the repository name, the KV namespace and the R2 bucket -->

Cloudflare builds and deploys the Worker with Workers Builds and redeploys it on every push to
the `main` branch of the new repository. The registry is not usable yet: continue with
[section 4](#4-settings).

### Fork and GitHub Actions

The repository contains `.github/workflows/deploy.yml`, which runs `npx wrangler deploy` on
every push to `main` and on demand. In the upstream repository it skips itself because the
secrets below are not set.

1. **Fork** the repository on GitHub.
2. **Create a Cloudflare API token**: **My Profile** → **API Tokens** → **Create Token** →
   template **Edit Cloudflare Workers**. Limit it to your account (and, if you use a custom
   domain, to its zone). Make sure it includes **Workers KV Storage: Edit** and **Workers R2
   Storage: Edit**: the first deploy creates the KV namespace and the bucket.
3. **Find your account ID**: the **Account ID** shown on the account home page or on
   **Workers & Pages** → **Overview**.
4. In the fork, open **Settings** → **Secrets and variables** → **Actions** and add two
   repository secrets: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
5. Open the **Actions** tab. GitHub disables workflows in new forks; enable them, then run
   **Deploy** with **Run workflow**.

<!-- screenshot: the fork's Actions secrets with CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID -->

From now on, every push to the fork's `main` (including "Sync fork") deploys.

### Local deploy

With Node.js 22:

```sh
git clone https://github.com/kduma-OSS/serverless-registry-worker.git
cd serverless-registry-worker
npm ci
npx wrangler login
npm run deploy
```

`wrangler login` opens a browser to authorise Wrangler for your account. To update, check out
a newer release tag and run `npm ci` and `npm run deploy` again.

For local development, copy [`.dev.vars.example`](../.dev.vars.example) to `.dev.vars` (it is
ignored by git), fill in the values and run `npm run dev`. `.dev.vars` is read only by
`wrangler dev`; it is never deployed.

## 3. What gets provisioned

Everything comes from [`wrangler.jsonc`](../wrangler.jsonc). Its bindings carry no IDs:
Wrangler creates the resources on the first deploy and finds them by name afterwards.

| What                            | Name                                          | Used for                                                                                                                                                                                            |
| ------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker                          | `serverless-registry`                         | the registry: native protocols, `/api/v1`, the home page and the panel                                                                                                                              |
| KV namespace, binding `AUTH`    | created by Wrangler                           | credentials, the `gh-repo:` index, the package groups (`pkg-groups`), the public grants (`public-access`, `public-repositories`), `schema_version` and short-lived caches                           |
| R2 bucket, binding `R2_BUCKET`  | `serverless-registry`                         | package files, version manifests, generated indexes, staging of uploads; for the OCI module also the image blobs and one state document per repository                                              |
| Static assets, binding `ASSETS` | `./public`                                    | the panel's stylesheet, script and icon                                                                                                                                                             |
| Cron trigger                    | `0 * * * *`                                   | hourly cleanup: uploads that were never committed (after 24 hours) and expired secrets; for the OCI module also garbage collection of image blobs and, when enabled, retention of untagged versions |
| `keep_vars: true`, no `vars`    | see [section 4](#where-settings-live)         | deploys keep the variables set in the dashboard; the defaults live in code                                                                                                                          |
| Observability                   | enabled                                       | Workers Logs in the dashboard                                                                                                                                                                       |
| `workers.dev` route             | `serverless-registry.<subdomain>.workers.dev` | the address until you add a custom domain                                                                                                                                                           |

What is **not** provisioned, because it is specific to your installation, are the settings in
the next section.

## 4. Settings

### Where settings live

Every setting lives in the dashboard (**Workers & Pages** → `serverless-registry` →
**Settings** → **Variables and Secrets** → **Add**) or comes from `npx wrangler secret put
<NAME>`, never from a file of the repository. Five of them are needed:

| Name                   | Required           | Value                                                                           |
| ---------------------- | ------------------ | ------------------------------------------------------------------------------- |
| `PUBLIC_URL`           | yes                | the registry's address without a trailing slash, `https://packages.example.com` |
| `S3_ENDPOINT`          | yes                | `https://<account-id>.r2.cloudflarestorage.com`                                 |
| `S3_ACCESS_KEY_ID`     | yes                | access key ID of the R2 API token (below)                                       |
| `S3_SECRET_ACCESS_KEY` | yes                | secret access key of the R2 API token                                           |
| `SESSION_SECRET`       | yes, for the panel | a long random string (below)                                                    |

Add `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` and `SESSION_SECRET` with the type _Secret_.
`PUBLIC_URL` and `S3_ENDPOINT` are not confidential and may be plain _Text_ variables, so you
can read them back in the dashboard; secrets work too. The Worker reads both kinds the same
way, and both survive deploys (Workers Builds, the GitHub workflow or `npm run deploy`):
`wrangler.jsonc` sets `keep_vars: true` and has no `vars` of its own, so a deploy neither
deletes the variables set in the dashboard nor resets them.

<!-- screenshot: Settings → Variables and Secrets with the five settings added -->

With Wrangler, run each command and paste the value when asked (add `--name
serverless-registry` when you are not inside a checkout of the repository); this stores all
five as secrets:

```sh
npx wrangler secret put PUBLIC_URL
npx wrangler secret put S3_ENDPOINT
npx wrangler secret put S3_ACCESS_KEY_ID
npx wrangler secret put S3_SECRET_ACCESS_KEY
npx wrangler secret put SESSION_SECRET
```

If you use Workers Builds, do not put these under the build settings: build variables are
visible only to the build, not to the running Worker.

### R2 API token (`S3_*`)

Archives never pass through the Worker. It signs short-lived S3 URLs with which the CLI
uploads and package managers download straight from R2, and it needs an R2 API token for that.
Scope the token to the registry's bucket only:

1. **R2 Object Storage** → **Overview** → **Manage API tokens** → **Create API token** (an
   account token, so that it does not depend on your user).
2. **Permissions**: **Object Read & Write**.
3. **Specify bucket(s)**: **Apply to specific buckets only** → `serverless-registry`.
4. **TTL**: forever (or a date, if you want to rotate it; set a reminder).
5. **Create**. Copy the **Access Key ID** into `S3_ACCESS_KEY_ID`, the **Secret Access Key**
   into `S3_SECRET_ACCESS_KEY` and the S3 endpoint
   (`https://<account-id>.r2.cloudflarestorage.com`, without the bucket name) into
   `S3_ENDPOINT`. The secret access key is shown only once.

<!-- screenshot: creating the R2 API token with Object Read & Write on the serverless-registry bucket -->

A bucket created in a jurisdiction (for example the EU) has its own endpoint,
`https://<account-id>.eu.r2.cloudflarestorage.com`; use the endpoint shown on the bucket's
**Settings** page.

### `SESSION_SECRET`

`SESSION_SECRET` signs the panel's session cookies (HMAC-SHA256). Generate at least 48 random
bytes:

```sh
openssl rand -base64 48
# or
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64'))"
```

Changing it signs everyone out of the panel and ends every login token (`st`, see
[Logins for people](#logins-for-people)); it also makes the one-time codes of existing `login`
secrets unusable, so those secrets have to be replaced. Static API tokens are not affected.
Without it, the panel login and browser login answer `500` naming the setting, while static
tokens keep working.

### `PUBLIC_URL`

`PUBLIC_URL` is the address clients use: it appears in indexes, download links and the
configuration snippets of the panel, and it is the audience every GitHub Actions OIDC token
must carry. Set it to the custom domain ([section 5](#5-custom-domain)) or to the
`workers.dev` address, with `https://` and without a trailing slash. Without it the Worker
falls back to the address of each request, but `gh` (OIDC) tokens are always rejected.

### Optional variables

These have defaults in the Worker's code that apply while the variable is not set. To change
one, add it in the dashboard as a plain _Text_ variable (**Settings** → **Variables and
Secrets**); to go back to the default, delete it. The panel's **Settings** page lists every
setting as _Set_, _Missing_ or _Default_ (never the value of a secret), shows these variables
as set in the dashboard and, for one that is not set, the default the Worker uses, marked
"(default)".

| Variable                         | Default                                        | Effect                                                                                                                                                                                                                                                 |
| -------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `R2_BUCKET_NAME`                 | `serverless-registry`                          | bucket name in presigned URLs; must equal `bucket_name` of the `R2_BUCKET` binding                                                                                                                                                                     |
| `ECOSYSTEMS`                     | `composer,npm,cargo,generic,nuget,swift,maven` | enabled ecosystems; a disabled one answers `404` everywhere and disappears from listings and the panel (`oci`: see [Docker and OCI images](#docker-and-oci-images))                                                                                    |
| `MAX_UPLOAD_BYTES`               | `536870912` (512 MiB)                          | largest accepted file of a version                                                                                                                                                                                                                     |
| `APPEND_WINDOW_HOURS`            | `24`                                           | how long after publishing files may still be appended to a generic version                                                                                                                                                                             |
| `OCI_UNTAGGED_RETENTION_DAYS`    | unset (off)                                    | when set to a whole number of days from 1 to 36500 (anything else means off), the hourly cron deletes untagged OCI versions of that age or older (see [Docker and OCI images](#docker-and-oci-images)); named versions are never removed automatically |
| `TOKEN_PREFIX`                   | empty                                          | a fixed prefix such as `srg_` in front of every issued token, so leaked tokens can be found with grep; existing tokens keep working                                                                                                                    |
| `LOGIN_TOKEN_EXTENDED_TTL_HOURS` | `24`                                           | how long a pull token lasts when it is approved with "extended validity" (1 to 720); otherwise a pull token lasts one hour                                                                                                                             |
| `MAX_PUBLISH_SCOPES`             | `20`                                           | most package versions one publish login token can approve (1 to 100); the approval link carries them too, so it is also capped at 8000 characters                                                                                                      |
| `CHECK_UPDATES`                  | `true`                                         | the Settings page compares the running version with the latest release on GitHub (once a day)                                                                                                                                                          |
| `SHOW_VERSION`                   | `true`                                         | `false` hides the version in the page footer from visitors who are not signed in (see below)                                                                                                                                                           |

A value set in the dashboard stays in place across deploys and updates. Do not add a `vars`
block to `wrangler.jsonc` for this: Wrangler re-applies every value in `vars` on each deploy,
which would overwrite the dashboard and make updates conflict with your copy of the file.

`SHOW_VERSION=false` is cosmetic. The login, first-run, error and public repository pages then
name no version in their footer, but signed-in users still see it, and `GET /api/v1/version`
answers it without a credential because `sreg` needs it. To keep the registry itself away from
strangers, put it behind an access layer such as Cloudflare Access.

## 5. Custom domain

Add the domain in the dashboard, not through `routes` in `wrangler.jsonc`:

1. **Workers & Pages** → `serverless-registry` → **Settings** → **Domains & Routes** →
   **Add** → **Custom domain**.
2. Enter the host name, e.g. `packages.example.com`. Its zone must be on Cloudflare;
   Cloudflare creates the DNS record and the certificate.
3. Set `PUBLIC_URL` to `https://packages.example.com` ([section 4](#public_url)).

<!-- screenshot: Settings → Domains & Routes → Add custom domain -->

The `workers.dev` address keeps working, but links the Worker generates use `PUBLIC_URL`, and
OIDC tokens must be requested for `PUBLIC_URL`. Publish and install through one address.

If you pinned your domains in `wrangler.jsonc` with the [Configure bindings](#configure-bindings)
workflow, add further domains through that workflow as well.

## 6. First run

### Create the admin

Open `PUBLIC_URL` in a browser. The first page checks the settings of section 4 and lists the
missing ones with how to add them; while `SESSION_SECRET` is missing it shows only that list
(with a button that generates a value in the browser), because nobody could sign in. While the
registry has no credential at all, the page then offers to create the first **admin**: enter a
project name (e.g. `admin`), optionally choose a password (at least 12 characters, typed
twice; otherwise the Worker generates one) and tick **Require a one-time code** to protect the
login with an authenticator app. The Worker shows the password **once**, with a QR code (and a
link and a key) for the authenticator when you asked for the code. Store the password in a
password manager. The form never appears again, and there is no password reset: consider
creating a second `admin` credential for a colleague or for a safe, because when every admin
login is lost the only way back is editing KV by hand.

<!-- screenshot: the first-run form and the password shown once with its QR code -->

Sign in with the project name as the login and the password (and the code from your
authenticator when asked: it comes as a second step after the password). The login page
offers **Token** as the other tab, for a `key` secret. An admin can also have a generated
`key` token for the API: add it on the credential's **Secrets** tab. The admin's header links
three pages: **Packages**, **Credentials** and **Settings**.
Check that **Settings** shows your `PUBLIC_URL` and the expected ecosystems.

### Credentials in short

Every credential is a project name with one or more roles, a list of grants for each role
and one or more secrets:

- `read` – installs packages; its `key` token is meant to be committed into the consumer's
  repository (`auth.json`, `.npmrc`, …).
- `publish` – publishes versions with `sreg`, usually from GitHub Actions; a token that only
  publishes never reads.
- both – the same project installs and publishes, with separate grants for each role. Every
  secret then has a **scope** (`read`, `publish` or both) that you choose when you add it, so
  the `key` you commit into a repository can stay `read`-only while the release workflow's
  `gh` secret is `publish`-only. Adding a role later never widens the secrets the credential
  already has.
- `admin` – the panel and the administrative API; no grants of its own. It signs in to the
  panel with a login (and a one-time code) and can have a `key` token for the API. It may be
  combined with `read` and `publish` in one credential, so an administrator can also install or
  publish with grants: each secret then has a **scope**, and a secret scoped to `admin` is the
  only one that administers. Adding `read` or `publish` to an existing admin (Grants tab,
  **Roles**) leaves its current secrets `admin`-only.

A grant is an ecosystem, a package name or `vendor/*` pattern and a version expression
(`*` for all, see [Version rules in grants](#version-rules-in-grants)). `read` grants are
transitive by default: they also open the versions of this registry's packages that the granted
versions depend on. The token format is `<project>:<secret>`; it works as Bearer, Basic and raw
`Authorization` header.

### Version rules in grants

The version part of a grant is written the same way in every ecosystem, so a rule can be
copied from a Composer grant to an npm or Maven one and keep its meaning. A release means a
stable version; prereleases (`1.2.0-beta.1`) are included only when the rule says so.

| Write                   | To let the consumer install                                                 |
| ----------------------- | --------------------------------------------------------------------------- |
| `*`                     | every version, prereleases included                                         |
| `1.*`                   | the stable releases of the 1.x line                                         |
| `1.2.*`                 | the stable releases of 1.2.x only (patch updates)                           |
| `>=1.2.0 <2.0.0`        | stable releases from 1.2.0 up to, not including, 2.0.0                      |
| `=1.2.3`                | exactly version 1.2.3                                                       |
| `1.2.* @pre`            | 1.2.x with its prereleases (`1.2.0-alpha.1`, `1.2.4-rc.1`)                  |
| `>=1.2.0 <2.0.0 @pre`   | the interval with the prereleases of the versions inside it                 |
| `1.2.0-*`               | every prerelease of 1.2.0, not 1.2.0 itself; add `\|\| =1.2.0` for that too |
| `2.0.0-rc.*`            | the release candidates of 2.0.0 (`2.0.0-rc.1`, `2.0.0-rc.2`)                |
| `>=2.0.0-rc.2 <3.0.0`   | from the second release candidate of 2.0.0 on, up to 3.0.0                  |
| `1.* \|\| 2.0.0-beta.*` | stable 1.x, and the beta channel of 2.0.0 for testing                       |
| `1.2.* \|\| 1.5.* @pre` | two separate lines; only the second includes prereleases                    |

A bare `1.2` or `1.2.3`, `x` wildcards, `^`, `~`, commas and `[1.0,2.0)` are not accepted: the
panel and the API reject them and say which part is wrong and how to write it. Write the
operator next to the version (`>=1.2.0`), and separate alternatives with `||`. Deleting a whole
package needs a `delete` grant that is exactly `*`. The panel has a collapsible cheat sheet under every
grants editor (the table above, examples of the text form and a note on the default of
`transitive`) and describes each stored grant in a sentence per clause; the exact rules and the small
differences between ecosystems (Maven `2.3.1` and `2.3.1.Final`, Composer `rc2` and `rc.2`,
NuGet's fourth version part) are in the [API contract](api.md#51-grants). In the text form,
a grant is one line, `eco:package:versions`, for example
`npm:@acme/sdk:1.* || 2.0.0-beta.*:false` (the last `:false` turns `transitive` off),
`composer:acme/sdk:1.2.* || 1.5.* @pre`, `maven:com.acme:sdk:>=2.0.0-rc.2 <3.0.0`,
`nuget:Acme.SDK:1.2.0-* || =1.2.0` and `cargo:acme-core:1.*:false:dependency`.

For Maven, enter `*` in both **Package** and **Versions** to grant all packages and versions
(`maven:*:*` in text). To limit this to one group, use `com.acme:*` as the package. To grant
only its subgroups, including nested ones, use `com.acme.*:*`. In text, always include the
version for that pattern, for example `maven:com.acme.*:*:1.*` for stable 1.x releases.

For OCI, the package is the repository name. `acme/*` covers the repositories directly below
`acme/` (`acme/api`, not `acme/team/api`); `acme/**` covers every repository below `acme/` at
any depth (`oci:acme/**:1.*` in text). The version rules apply to version names that look like
versions (`1.4.2`, `v1.4.2`, `1.4.2-rc.1`); any other name (`2026-12-20`, `main-abc123`) is
covered only by `*` or by an exact rule such as `=main-abc123`. Tags are not granted
separately: a tag can be pulled when the version it points at is granted.

### A publish credential for GitHub Actions (OIDC, no secret)

1. **Credentials** → **New credential**: project `ci-acme-sdk`, kind `publish`, grant
   `composer` / `acme/sdk` / `*`. Leave the first secret on **None** (the default); you add
   the OIDC secret next, and no token is created that you would have to expire.
2. On the **Secrets** tab, **Add a secret** → **GitHub Actions**:
   - **Repository**: `acme/sdk`. **Look up** fills in the repository and owner IDs for a
     public repository; for a private one, enter them by hand (they protect against a
     deleted repository's name being taken again).
   - **Ref**: `refs/tags/v*`, and/or **Workflow**: `.github/workflows/release.yml`, so that
     only the release workflow can publish, not every pull request.
3. In the package's repository, publish on tags with the
   [publish action](https://github.com/kduma-OSS/serverless-registry-action):

   ```yaml
   on:
     push:
       tags: ["v*"]

   jobs:
     publish:
       runs-on: ubuntu-latest
       permissions:
         contents: read
         id-token: write
       steps:
         - uses: actions/checkout@v4
         - uses: kduma-OSS/serverless-registry-action/publish@v1
           with:
             ecosystem: composer
             registry: https://packages.example.com
   ```

   `registry` must be exactly `PUBLIC_URL`. Without a `token` input the action uses the job's
   OIDC token and the registry finds the project from the repository; when one repository
   has several matching credentials with the `publish` role, name it with `oidc-project`.

<!-- screenshot: adding a gh secret with the repository, its IDs, the ref and the workflow -->

### A publish credential with a key

Outside GitHub Actions, or if you prefer a stored secret: create the `publish` credential as
above, copy the token shown once into a repository secret (e.g. `REGISTRY_PUBLISH_TOKEN`) and
pass it as `token: ${{ secrets.REGISTRY_PUBLISH_TOKEN }}` to the action, or as
`REGISTRY_TOKEN` to `sreg`.

### One credential for installing and publishing

A project that both installs from and publishes to the registry can use one credential:
**New credential** → kind **read + publish**, read grants (what it installs) and publish
grants (what it releases), and the scope of the first token. For example, `acme-sdk` with
read `composer` / `acme/*` / `*`, publish `composer` / `acme/acme-sdk` / `*` and a first
`key` scoped to `read` for the consumers' `auth.json`. Then add a **GitHub Actions** secret
scoped to `publish` for the release workflow. To turn an existing credential into this, open
its **Grants** tab, tick the other role under **Roles**, add its grants and add a secret
scoped to the new role: the secrets it already has keep only the roles they had. To change what an existing secret may do, use **Edit** in its row on the **Secrets** tab and pick
`read`, `publish` or `read + publish`; a key or a login keeps its value and id, and a GitHub
Actions secret is replaced by a changed copy.

### Read credentials for consumers

Create one `read` credential per consuming project (`shop-frontend`, grant `composer` /
`acme/*` / `*`), copy its token and give it to that project. Logging in to the panel with it
shows the packages it may install and ready-to-paste client configuration for each ecosystem.
For the consumer's own CI, add a `gh` secret for its repository and use
`sreg auth <eco> --oidc` there instead of committing anything (see the CLI's
[README](https://github.com/kduma-OSS/serverless-registry-cli#commands)).

<!-- screenshot: the consumer view with packages and configuration snippets -->

### Cooldowns

Clients that hold back versions published less than some time ago (npm `min-release-age`,
pnpm `minimumReleaseAge`, Composer `policy.cooldown`, Cargo `min-publish-age`, Renovate,
Dependabot) read the publication time from the registry. The registry reports it in every
ecosystem's native field, as the time the version was committed here, which a publisher cannot
choose (the table is under [Publishing](spec.md#publishing) in the specification). Maven has no
such field.

- **Composer 2.11**: the cooldown works with this registry. To let your own packages through,
  list them under `ignore` in the cooldown configuration, e.g.
  `"ignore": { "acme/*": "Our own packages" }`; `--no-cooldown` skips it for one run. See
  [Composer's documentation](https://getcomposer.org/doc/06-config.md#cooldown).
- **Cargo**: index lines carry `pubtime`, so `registries.<name>.min-publish-age` applies to
  this registry where your Cargo version supports it.

An installation updated from an older release gets the fields through data migration 6: it
queues every Composer and cargo package for the hourly repair, which rebuilds at most 50
packages a run, so a large registry is up to date within some hours. Run **Reindex** on a
package to update it sooner. Without `PUBLIC_URL` the migration queues nothing, and each
package gains the fields on its next publish, yank or reindex. Until then a Composer client
with the cooldown enabled fails on the packages not yet rebuilt.

### Public packages

The registry is private until you open something. To let anyone install selected packages
without a token (an open-source library, a public SDK, an installer feed), open **Public** in
the panel header, then the **Default** registry, and add a grant per package, as for a
credential (`npm` / `@acme/sdk` / `*`).
Anonymous clients then use the `/public` entry point of each protocol, for example
`https://packages.example.com/public/composer` or
`sparse+https://packages.example.com/public/cargo/index/`; the package pages show the exact configuration to everyone. Your existing URLs and tokens do
not change.

- A public grant does not open the package's dependencies (its `transitive` box is off). If a
  public package depends on other packages of this registry, the **Dependencies** section of
  the page lists them with **Add to public**; until they are public too, anonymous installs of
  that package fail. For each dependency that is not public yet, **Add to public** shows the
  constraints the packages declare (in the ecosystem's own syntax, for example `^1.1`), the
  grant each one translates to in the shared syntax (or why it cannot: "it is not a version
  requirement the grant syntax can express"; such a constraint is not proposed), and the
  missing versions each proposal covers. Each proposal has a checkbox, ticked when it covers
  a missing version; one already granted is marked "already granted". A warning lists the
  versions that stay unavailable even with every proposal, and updates as you tick boxes.
  **Add selected** adds the ticked grants in one write with `transitive` off and the
  **dependency** flag on. The Worker works the proposals out again when you submit, and
  refuses (`400`, nothing written) a selection that is empty or contains an expression that is
  no longer a current proposal ("reload the page and select again"); an empty selection never
  becomes `*`. While the R2 bucket check fails the dependencies cannot be read and there is
  nothing to add. Tick `transitive` on a grant only if you are sure everything the package
  depends on may be public.
- A consumer who installs both private and public packages keeps using its token on the
  private URLs: switch on **Include public packages** for its credential (on by default for
  credentials created in the panel, off for those created through the API) and the public
  packages appear there too.
- Removing a grant closes the package within about a minute (two for packages opened through
  `transitive`), plus the time KV takes to propagate (about a minute); download links already
  handed out stay valid for up to 15 minutes.
- To turn the default registry off, use **Remove all grants** on the **Danger zone** tab of its
  page; every `/public/…` path then answers `404`.

Anonymous traffic counts against the same daily request limit as everything else (section 8).
Before you announce public packages, add a rate limiting rule in the Cloudflare dashboard of
your zone (**Security** → **WAF** → **Rate limiting rules**), for example: when the URI path
starts with `/public/`, at most 300 requests per 10 seconds per IP, then block for 10 seconds.
Adjust the numbers to your traffic; a single `composer install` or `cargo build` can make
dozens of requests in a few seconds. Your plan may allow only one rate limiting rule; if it
already protects `/authorize/` (see Logins for people), either combine both paths in one rule
(`starts_with(http.request.uri.path, "/public/") or starts_with(http.request.uri.path, "/authorize/")`,
with a limit loose enough for installs) or keep the stricter `/authorize/` rule and rely on the
daily limit for `/public/`. Rules of the zone do not apply to the `workers.dev` address: once
the custom domain works, disable the `workers.dev` route (**Settings** → **Domains & Routes**)
so that `/public/` cannot be reached around the rule.

### Public registries on other domains

To serve public packages on a domain of their own, for example `public.example.com`, or one
per project, open **Public** in the panel and create one with **New public registry**: an id,
a name and its hosts. It serves its own grants only, never those of the default registry.
Then, for each host, add it as a custom domain of the Worker (**Workers & Pages** → your
Worker → **Settings** → **Domains & Routes** → **Add** → **Custom domain**); Cloudflare
creates the DNS record and the certificate. When your `wrangler.jsonc` lists custom domains in
`routes` (set by [Configure bindings](#configure-bindings)), add the host with that workflow
instead (`domains_mode` `add`), or the next deploy clashes with it. On the registry's page,
add its grants as for the default registry (dependencies stay closed unless `transitive` is
ticked) and copy its entry points from the **Entry points** tab.

On such a host everything is public and nothing else exists: the protocols at its root
(`https://public.example.com/composer`, `sparse+https://public.example.com/cargo/index/`, …),
a page that lists its packages, and their package pages with configuration for that host.
There is no sign-in, no panel and no API, and a token sent to it is ignored.

- Add the custom domain after creating the repository: a host the Worker does not know yet is
  served as the registry itself (with its sign-in page), and the list is cached for up to a
  minute per isolate. When you delete a repository, remove its custom domains too.
- A rate limiting rule belongs to a zone: a host in another zone than the registry needs a rule
  of its own, like the one for `/public/` (above).
- Keep `PUBLIC_URL` set. Without it the Worker looks every host up, so an admin could make one
  of the registry's own domains a repository's and lose the panel there.

### Logins for people

A `read` or `publish` credential can also hold a **login** secret: a password and, optionally,
a one-time code for an authenticator app. Add it on the credential's **Secrets** tab (type
_Login_); the password and the code's key are shown once. People then use the CLI instead of
copying tokens around:

- `sreg login` prints `export REGISTRY_TOKEN=…` for a short-lived pull token (`eval "$(sreg
login)"`); with `--publish composer:acme/sdk@1.4.0` (repeatable) it issues a publish token
  for exactly those versions.
- `sreg auth <eco> --login` writes a pull token into the package manager's credentials file,
  `sreg <eco> publish --login` publishes one version, `sreg generic get --login` downloads
  one file.
- `sreg yank <eco> <name> <version> --login`, `sreg unyank <eco> <name> <version> --login` and `sreg delete <eco> <name> <version|--all>
--login` ask an `admin` credential with a login secret to approve one yank, unyank or delete in the
  browser (a delete is shown with a warning) and use the resulting 15-minute token for that
  operation only. In GitHub Actions `--oidc` works for an `admin` credential with a matching
  `gh` entry.

Each opens the registry's `/authorize/…` page in the browser. Signed in already, you only
approve; a publish is approved only when the credential's grants allow every listed package
version, and with a one-time code it needs one entered in the last 15 minutes. Pull tokens
last one hour (or `LOGIN_TOKEN_EXTENDED_TTL_HOURS` hours if you tick "extended validity"),
publish tokens 15 minutes. Expiring the login secret ends its tokens and browser sessions.

The Worker does not limit attempts. Add a rate limiting rule in the Cloudflare dashboard
(**Security** → **WAF** → **Rate limiting rules**) for the path starting with `/authorize/`,
for example 10 requests per minute per IP address.

### Publish the first version

Install `sreg` ([install instructions](https://github.com/kduma-OSS/serverless-registry-cli#install))
and publish from a tagged checkout:

```sh
export REGISTRY_URL=https://packages.example.com
export REGISTRY_TOKEN='ci-acme-sdk:…'
git tag v1.0.0
sreg composer publish --dry-run   # the registry checks everything, nothing is uploaded
sreg composer publish
```

The version appears on the admin's **Packages** page and, for credentials whose grants cover
it, in the consumer view.

### Docker and OCI images

> **Status: complete and verified end to end, off by default.** The module has to be enabled with
> `ECOSYSTEMS` (below). Publishing needs `sreg` 0.7.0 or later, the first release with the
> `sreg oci` commands. It was verified with the real clients against a deployment on R2, on a paid
> Workers plan (see "Measurements" below). The design is in the [specification](spec.md)
> ("OCI module"), the protocol in the [API contract](api.md#14-oci-registry-v2).

The OCI module turns the registry into a private registry for container images, Helm charts
stored as OCI artifacts and other OCI artifacts, with their signatures, SBOMs and
attestations. Images are **published with `sreg oci publish`** and **pulled with the usual
clients** (docker, containerd and Kubernetes, podman, Helm, ORAS, cosign) from
`packages.example.com/<repository>`. There is no `docker push`.

> **Tested only on a paid Workers plan.** The OCI module was **not tested on Workers Free**.
> The free plan allows 10 ms of CPU and 50 subrequests per request; a publish `init` with 128
> files was measured at 41 ms of CPU, and `commit` needs one R2 request per file. So expect it not
> to work there. Use Workers Paid for an
> installation that enables `oci` ([section 8](#8-cloudflare-free-plan-limits)).

**Enabling it.** Ecosystems are enabled with the `ECOSYSTEMS` variable
([Optional variables](#optional-variables)), and `oci` is not in its default: set it to
`composer,npm,cargo,generic,nuget,swift,maven,oci`, or to the ecosystems you use and `oci`.
While `oci` is disabled, `/v2/` answers `404` and nothing in the panel mentions images. OCI clients talk to the root of the host (`/v2/`), so
the registry must be reachable under a host name of its own, the custom domain or the
`workers.dev` address, not under a path prefix.

**Versions and tags.** A published version is immutable, like everywhere in the registry:
`acme/api:1.4.2` always names the same image. On top of the versions:

- automatic tags `1`, `1.4` and `latest` (and `v1`, `v1.4` for `v`-prefixed versions) always
  point at the highest stable version, **among the versions the credential may read**; when
  there is none, the tag does not exist. A credential granted only `1.*` therefore gets the
  newest 1.x as `latest`;
- manual tags (`stable`, `prod`) are moved with `sreg oci publish --tag`, `sreg oci tag` and
  `sreg oci untag`, by a credential whose `publish` grants cover both the old and the new
  target;
- to roll back, yank the bad version: tags skip it, and deployments pinned to its digest keep
  working.

**Credentials.** A consumer needs a `read` credential with an `oci` grant, for example `oci` /
`acme/**` / `*` (every repository below `acme/`), a publisher a `publish` credential with a
grant for what it releases ([Version rules in grants](#version-rules-in-grants)). The token is
`<project>:<secret>`: OCI clients take the project as the user name and the secret as the
password.

**Publish** from a pipeline, for example an image built by Docker Buildx into an OCI layout:

```sh
export REGISTRY_URL=https://packages.example.com
export REGISTRY_TOKEN='ci-acme-api:…'
docker buildx build --output type=oci,dest=image.tar .
sreg oci publish image.tar acme/api:1.4.2
```

`sreg` uploads only the layers the repository does not have yet within what the credential may
publish, and never recompresses anything, so the digests of the build are the digests in the
registry. It also publishes from another registry (`--from-registry`, with the image's
signatures and attestations) and Helm charts (`--chart`). An archive written by a classic
`docker save` (uncompressed layers) is refused with a hint.

**Large images.** One layer is one file and one upload, so a single layer can be at most
`MAX_UPLOAD_BYTES` (512 MiB by default); a larger one is refused with `413` before anything is
uploaded. Images with big layers (CUDA, machine-learning models, Windows) need the variable
raised, for example `MAX_UPLOAD_BYTES` = `4294967296` (4 GiB). The upper end is R2's limit for a
single `PUT`, 4.995 GiB (5,363,466,240 bytes): the Worker does not split a file into parts, and R2
refuses the upload of a larger one whatever the variable says. Split such a layer in the build.
The size of the whole image is not limited, only the number of its blobs (below). The variable
applies to every ecosystem.

There is time for the upload: its URLs work for 12 hours after the publish has started, and it
has to be committed within 23 hours. A login token (`--login`) lasts only 15 minutes, though, and
the commit at the end needs a valid one: from a slow connection, publish with a token of a
credential.

**Pull.** Pass the secret on standard input, not on the command line:

```sh
# docker
printf '%s' "$REGISTRY_SECRET" | docker login packages.example.com --username shop-frontend --password-stdin
docker pull packages.example.com/acme/api:1.4.2

# podman
printf '%s' "$REGISTRY_SECRET" | podman login packages.example.com --username shop-frontend --password-stdin
podman pull packages.example.com/acme/api:1.4.2

# Helm (charts stored as OCI artifacts)
printf '%s' "$REGISTRY_SECRET" | helm registry login packages.example.com --username shop-frontend --password-stdin
helm pull oci://packages.example.com/acme/charts/api --version 1.4.2

# ORAS
printf '%s' "$REGISTRY_SECRET" | oras login packages.example.com --username shop-frontend --password-stdin
oras pull packages.example.com/acme/tool:1.0.0
oras discover packages.example.com/acme/api:1.4.2

# cosign (uses the credentials stored by docker login)
cosign verify --key cosign.pub packages.example.com/acme/api:1.4.2
```

Kubernetes pulls with an `imagePullSecret`:

```sh
kubectl create secret docker-registry registry-pull \
  --docker-server=packages.example.com \
  --docker-username=shop-frontend \
  --docker-password="$REGISTRY_SECRET"
```

```yaml
spec:
  imagePullSecrets:
    - name: registry-pull
  containers:
    - name: api
      image: packages.example.com/acme/api:1.4.2
```

`shop-frontend` is the project of the `read` credential and `REGISTRY_SECRET` the part of its
token after the `:`. The panel shows the same snippets with the host and repository filled
in. The registry answers a missing credential with a Basic challenge only; it does not
implement the Docker token service.

**Public images.** The `/public/…` entry point cannot serve OCI clients, because they always
request `/v2/` at the root of a host. To let anyone pull selected images without a login,
create a [public registry on a domain of its own](#public-registries-on-other-domains) and add
`oci` grants to it: `docker pull public.example.com/acme/api:1.4.2` then works anonymously.

**Throughput.** Every commit and every tag change of a repository writes one small state
document, and R2 accepts about one write per second to the same object. A repository therefore
takes **about one commit, tag change, yank or delete per second**; `sreg` waits and retries on
its own.
Different repositories do not affect each other. A pipeline that publishes many images of one
repository at once (a matrix of variants) is slowed down, not broken: eight parallel publishes to
one repository took 5.6 s, none of them was answered `429`. One publish may hold at
most 512 blobs and 64 manifests; an image with 512 took 69.8 s.

**Deleting a signed image** takes several of these writes: one deletes the version, its tags and
its manifest, and more remove its signatures, SBOMs and other referrers, which go with the last
version that contains what they refer to. The request starts with that and the hourly cron
finishes what is left. Until then the referrers can no longer be pulled, but may still be
listed in the panel. Referrers of an image that another version contains, too, are kept.

**Storage and cleanup.** The layers of a repository are shared by its versions and are never
shared across repositories. Deleting a version does not delete its layers at once: the hourly
cron collects the objects that no version references any more, not earlier than 24 hours after
their upload, and it also collects what interrupted or abandoned uploads and commits left behind.
An upload has to be committed within 23 hours. Deleting a whole repository takes effect at once;
its objects are removed by the request and, when there are many, by the following cron runs, and
until then nothing can be published under the name (`429`). Each run works within a budget, so a
large cleanup is spread over several hours; nothing is forgotten in between. An admin can scan
one repository completely with `sreg oci gc` (`--dry-run` to see what it would do), which is
`POST /api/v1/packages/oci/<name>/gc`; it is needed only after a version with a damaged manifest
was deleted, or after a repository was recovered ([Backups](#9-backups)).

**What to expect of a large repository** (measured with the Worker on local storage, with up to
10,000 versions in one repository):

- The cron spends at most 300 R2 operations an hour on garbage collection. To decide on the blobs of
  a deleted version it reads every manifest of the repository, so in a large one they stay for many
  hourly runs: 34 with 10,000 versions. `sreg oci gc` does the same at once.
- Retention prunes about 59 versions an hour in total.
- The panel's page of a repository and `GET /api/v1/packages` are not divided into pages. With 10,000
  versions the page has 9.1 MB and the listing 4.4 MB. Prefer several repositories, or prune, before
  one grows that large.

Two structured warnings in the Worker's log (`npx wrangler tail`, or Workers Logs) name a
repository that needs attention; the panel does not show them:

- `repository_collection_stopped`: a manifest of the version in `version` cannot be read, so
  nothing in this repository is collected. Restore the manifest from a backup or delete the version;
- `repository_candidates_over_limit`: more than 10,000 objects wait for collection. This settles by
  itself unless collection has stopped.

**Measurements.** One repository on R2 with many small versions, published one after the other on a
paid Workers plan; medians in milliseconds, as the client saw them:

| Versions | `init`           | uploads          | `commit`         | `tags/list`      | by version       | by `latest`      | by digest        | blob `HEAD`      | `/api/v1/packages` | one package      | state document |
| -------- | ---------------- | ---------------- | ---------------- | ---------------- | ---------------- | ---------------- | ---------------- | ---------------- | ------------------ | ---------------- | -------------- |
| 1        | 867              | 261              | 1691             | 76               | 184              | 192              | 177              | 117              | 136                | 69               | –              |
| 100      | 347              | 217              | 1422             | 73               | 198              | 168              | 161              | 109              | 145                | 73               | 25.7 KB        |
| 500      | 357              | 221              | 1439             | 103              | 197              | 179              | 176              | 113              | 174                | 77               | –              |
| 1,000    | 356              | 222              | 1471             | 73               | 182              | 175              | 181              | 129              | 194                | 94               | 257 KB         |
| 10,000   | _to be measured_ | _to be measured_ | _to be measured_ | _to be measured_ | _to be measured_ | _to be measured_ | _to be measured_ | _to be measured_ | _to be measured_   | _to be measured_ | 2.58 MB        |

The table was measured without a single `429`. The sizes of the state document, which every request
to the repository reads, were measured on local storage and are the same on R2; with 5,000 versions
it has 1.29 MB. The row for 10,000 versions is still being measured.

These clients passed the [end-to-end checks](../test/e2e/oci/README.md) on R2, from macOS: docker
29.8 (containerd image store), skopeo, crane, oras, helm, cosign (legacy signatures, OCI 1.1 and
bundles) and Kubernetes (kind 0.33) with an `imagePullSecret`. On local storage only: podman 6.2 and
Docker 25 with both of its image stores.

**Retention of untagged versions.** Publishing only a manual tag (`sreg oci publish image.tar
acme/api:edge`) creates a version without a name, and when the tag moves on, the old one stays
behind untagged. Such versions are kept until somebody removes them:

- by hand: `sreg oci prune` (`--dry-run` first) deletes the untagged versions of a repository
  that are at least as old as the period and have no manual tag. The age counts from the moment
  the last manual tag left the version, or from its publication when it never had one. It is
  `POST /api/v1/packages/oci/<name>/prune` and needs an `admin` credential or a `delete` grant
  for all versions (`*`) of the repository. A request deletes at most 20 versions, one state write
  each, and the client repeats it until nothing is left;
- automatically: set `OCI_UNTAGGED_RETENTION_DAYS` to a whole number of days (for example `30`)
  and the hourly cron does the same for every repository, within a budget, so the first cleanup
  of a large registry takes several hours. The variable is unset by default, which turns
  automatic retention off; it does not run while `oci` is disabled.

Signatures, SBOMs and other referrers are never pruned themselves: they stay as long as an image
they belong to and go with the last one. **An untagged version that is used only by its digest is
pruned, too**: give it a version name or a manual tag to keep it.

Named versions (`1.4.2`, `main-abc123`) are never removed automatically.

**Backups.** The image content lives outside the `pkg/` prefixes: see
[Backups](#9-backups) before you rely on an existing backup job.

## 7. Updating

Releases are tagged `vX.Y.Z` (semantic versioning). Prereleases (`vX.Y.Z-beta.N`) are marked
as such on GitHub, are meant for testing and are not reported by the update check. Read
[`CHANGELOG.md`](../CHANGELOG.md) before updating:

- Entries marked **Breaking** need something from you, e.g. a new required secret.
- Entries marked **Requires migration** change the data schema. You do not run anything: on
  the first request after the deploy, the Worker compares `schema_version` in KV with the
  version it expects and runs the missing migrations in order (they are idempotent). Most are
  small, and while they run the Worker answers `503 migration_in_progress`. The data schema
  of 0.6.0 (version 5) has no migration step and writes only `schema_version`: see
  [Upgrading to 0.6.0](#upgrading-to-060). If a release changes an index format, it says so
  and asks for a reindex of the packages, which rebuilds them from the manifests.
- Take a backup of KV before an update that requires a migration ([Backups](#9-backups)).

Check the `R2_BUCKET` binding after every deploy (**Settings** → **Bindings**), especially
when your repository has its own `wrangler.jsonc`: the Worker refuses to use a bucket that is
not the one it used before ([troubleshooting](#503-bucket_mismatch-or-a-red-the-r2-bucket-is-not-the-one-this-registry-used-before-banner)),
but it cannot know which bucket you meant.

The **Settings** page shows the running version and data schema version and, unless
`CHECK_UPDATES` is set to `false`, whether a newer release exists.

The easiest way on the GitHub paths is the [Update from upstream
workflow](#updating-with-a-workflow): one click in your repository's **Actions** tab. How to
update by hand depends on the path you deployed with. You never edit files, and the settings
in the dashboard survive the deploy, so there is nothing to conflict:

- **Fork + GitHub Actions**: on GitHub, open your fork → **Sync fork** → **Update branch**. The
  push to `main` deploys. To follow releases rather than `main`, merge a release tag instead:

  ```sh
  git remote add upstream https://github.com/kduma-OSS/serverless-registry-worker.git
  git fetch upstream --tags
  git merge v0.2.0
  git push origin main
  ```

- **Deploy to Cloudflare button**: your repository is a copy, not a fork, so GitHub offers no
  "Sync fork". Merge a release tag as above; Workers Builds deploys the push. If Git refuses
  because the histories are unrelated (the copy may start from a fresh commit), merge the
  first time with `git merge --allow-unrelated-histories -X theirs v0.2.0`.
- **Local**: `git fetch --tags`, `git checkout v0.2.0`, `npm ci`, `npm run deploy`.

`sreg` and the Worker are released independently; see the [README](../README.md#compatibility)
for how their versions are kept compatible.

To roll back, use **Workers & Pages** → `serverless-registry` → **Deployments** (or
`npx wrangler rollback`), but only to a version that expects the same `schema_version`: a
migration is not undone by rolling back the code. To go back across a migration, restore the
KV data from before it as well (for 0.6.0, see below).

### Upgrading to 0.6.0

Release 0.6.0 writes the `versions` of grants in one syntax for all ecosystems (see
[Version rules in grants](#version-rules-in-grants)), moves the management of credentials and
public access to `/api/v2` and moves the data schema to version 5, which needs **no conversion run**: the Worker converts
stored grants when it reads them. Plan the upgrade rather than just merging it:

1. **Back up first.** Export the `cred:` keys, `public-access`, `public-repositories` and
   `schema_version` ([Backups](#9-backups)). This backup is also your only way back.
2. **Deploy 0.6.0.** The first request writes one KV key, `schema_version` = 5: data versions 4
   and 5 have no migration step and nothing else is written. Grants stored by 0.5.0 are
   translated to the new syntax every time they are read, for credentials, the default public
   registry and the public repositories alike. The
   translation never widens access: a converted grant allows only versions the old one allowed.
   That covers the `versions` of the grants; transitive access follows the dependency
   constraints in the manifests, evaluated with the current native semantics, which differ from
   0.5.0 only for prerelease numbers above 2^53 - 1 (NuGet compares them exactly, so a
   dependency range can reach a different version set; in Composer such a label no longer
   parses and reaches nothing). To keep the old set exactly, set `transitive: false` on the
   affected grants and also grant the dependency versions that should remain accessible;
   either step alone is not enough.
   A grant it cannot convert safely is read as inactive and reported in `migrationIssues` for
   you to decide on (see below); a narrowed one stays active and is reported too. A record is
   stored in the new format (`"grantSyntax": 2`) the next time it is written (an edit in the
   panel or through the API, a secret change, a one-time-code step recorded by a sign-in, the
   hourly cleanup of expired secrets); until then it stays byte-identical to what 0.5 wrote.
   Nothing is rewritten in the background on purpose: KV has no transactions or
   compare-and-swap, so a background rewrite could put a stale copy over newer data (for
   example restore a grant an admin had revoked in the meantime). The upgrade therefore costs
   one KV write (`schema_version`, plus the short-lived migration lock) and no list calls, and
   causes no `503 migration_in_progress` window. (An
   installation upgraded from before 0.5.0 still runs migrations 1 to 3 first, with the `503`
   described under [Troubleshooting](#troubleshooting).)
3. **Do not run 0.5 and 0.6 side by side.** A record written by 0.6 cannot be read by 0.5, and
   a write by a 0.5 Worker (a second deployment, a preview, a stale route) could store an
   old-syntax grant over a newer one. KV has no transactions, so there is a small window you
   can only avoid by upgrading everything at once.
4. **Update `sreg` clients that manage grants.** Credential and public-access operations are
   only on `/api/v2` now; the same paths on `/api/v1` answer `410 gone` and name the
   replacement. This is an exception to the usual one-minor-release rule for the old API
   version ([API contract](api.md#11-base-url-and-versioning)). Installing, publishing,
   `whoami` and the secrets endpoints are unchanged, and an older `sreg` keeps working for
   them.

**Rolling back to 0.5.** Records written by 0.6 (credentials created or edited since the
upgrade, public settings changed since) are in a format 0.5 cannot read, so rolling the code
back is not enough. Records nobody wrote since the upgrade are unchanged and need nothing.
Restore the backup of the `cred:` keys, `public-access`, `public-repositories` and
`schema_version` that you took before the upgrade, **delete every `cred:` key that is not in
the backup** (a credential created after the upgrade is in the 0.6 format, and 0.5 would read
its shared-syntax `versions` as native syntax), delete `migrate:lock` if it exists, then deploy
0.5. Changes made to credentials after the upgrade are lost. If `gh` secrets were added,
removed or changed after the upgrade, the `gh-repo:` index (it is not in the backup) no
longer matches the restored records: after deploying 0.5, delete `schema_version` so that 0.5
rebuilds it. That runs migrations 1 to 4 again, including the rebuild of every dependency
graph from R2 (migration 3, see "Migration 3 on a large registry" in Troubleshooting). A
running Worker does not notice a changed `schema_version`, so follow the restore procedure in
[Backups](#9-backups) (deploy again afterwards and verify). If you restore 0.5 records into a
0.6 registry later, that is safe and needs no migration: a record without the new format
marker is translated every time it is read, never with the new syntax read as old.

**After the upgrade: review inactive and narrowed grants.** Grants that were converted to
something narrower stay active; grants that could not be converted are inactive and open
nothing. Both are listed for you:

- In the panel, open each credential's **Grants** tab and the **Public** pages. A grant that
  was narrowed carries a "narrowed by migration" badge with the reason and the original rule;
  read it and press **Mark as reviewed**, or edit the grant. Under **Inactive grants (need
  attention)** (per role, or per registry) each rule that could not be converted shows the
  original rule and the reason; type new versions in **Replace with** and press **Replace** (required, never
  read as `*` when blank): one write adds the original grant (ecosystem, package,
  `transitive`, `dependency`) with those versions and drops the entry; or **Remove** to drop
  it. Removing a role from a credential clears its grants and drops its entries. These buttons
  reload the page, so save your other edits in the grants form first. A "needs attention"
  indicator marks the credentials list and overview, the registries list and each registry
  heading until nothing is left to review.
- Through the API, `GET /api/v2/credentials` (and `public-access`, `public-repositories`)
  returns `migrationIssues`; send the corrected grant and the issue id in
  `resolveMigrationIssues` to fix one ([API contract](api.md#54-migration-issues)).
- Typical narrowed cases: NuGet and Maven intervals no longer include prereleases inside the
  range (add `@pre` or a prerelease rule if consumers need them); typical inactive cases:
  `!=` constraints, and constraints that never parsed in 0.5 and so never granted anything.
  Until you replace it, an inactive grant gives nobody access: a consumer that relied on such
  a rule gets `404` or `403`.

### Updating with a workflow

`.github/workflows/update.yml` (**Update from upstream**) brings the code of this project
(`kduma-OSS/serverless-registry-worker`) into your repository and pushes it to your default
branch, which deploys it. It works for a fork and for the copy the Deploy to Cloudflare button
makes, and it skips itself in the upstream repository.

1. In your repository open **Actions** → **Update from upstream** → **Run workflow**.
2. Choose what to update to and run it:

   | Input     | Meaning                                                                                                                                                   |
   | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `channel` | `stable`: the newest release. `prerelease`: the newest release of any kind, betas included. `custom`: the tag below. `develop`: upstream's `main` branch. |
   | `tag`     | Only for `custom`: a release tag such as `v0.2.0` (the `v` is optional).                                                                                  |
   | `dry_run` | Show what would change in the run's summary; nothing is committed or pushed.                                                                              |

<!-- screenshot: the Update from upstream workflow's Run workflow form -->

What it does, in this order, and stops at the first failure without pushing anything:

- **Chooses the release** from upstream's tags and refuses one whose version is **older than
  the one in your repository** (`package.json`); the same version is fine. To go back, use the
  rollback of [the Cloudflare dashboard](#7-updating), not this workflow.
- **Merges it** into the default branch. A copy without a shared history (the button's) takes
  upstream's files. A conflict in `wrangler.jsonc` is settled for you; a conflict in any other
  file (you changed it yourself) aborts the update and lists the files: merge by hand as
  described above.
- **Keeps your bindings.** When `wrangler.jsonc` conflicts (or has no shared history), the
  workflow takes upstream's file with its comments and lays what your file configured over it:
  your bindings (matched by their `binding` name, so `bucket_name` of `R2_BUCKET` and the `id`
  of `AUTH` stay yours and a binding upstream adds is added), `name`, `routes`, `account_id`,
  `vars` and any key upstream does not know. Always taken from upstream: `main`,
  `compatibility_date`, `compatibility_flags`, `assets`, `triggers`, `observability`,
  `keep_vars` and `$schema`.
- **Checks the result**: `npm ci`, the type check and `wrangler deploy --dry-run` (the
  configuration parses and the bindings resolve; nothing is deployed).
- **Pushes** to the default branch. Workers Builds deploys from the push; with the GitHub
  Actions deploy path the workflow starts **Deploy** itself, because a push made with
  `GITHUB_TOKEN` does not start other workflows.

Set up once:

- **Workflow permissions.** In your repository **Settings** → **Actions** → **General** →
  **Workflow permissions** choose **Read and write permissions**. A protected default branch
  must let the workflow push (or use `UPDATE_TOKEN` below).
- **Files of `.github/workflows` (optional `UPDATE_TOKEN`).** GitHub does not let `GITHUB_TOKEN`
  change workflow files, so without a token the workflow **leaves your copies of
  `.github/workflows/` as they are**, says so in a warning and in the summary, and updates
  everything else. To update them too, create a fine-grained personal access token for your
  repository with **Contents: Read and write** and **Workflows: Read and write** and save it as
  the repository secret `UPDATE_TOKEN`. The first time, a repository from before this workflow
  has to get the workflow files by one manual update as described above.
- After every deploy, check the `R2_BUCKET` binding (**Settings** → **Bindings**); see
  [troubleshooting](#503-bucket_mismatch-or-a-red-the-r2-bucket-is-not-the-one-this-registry-used-before-banner).

The **Settings** page of the panel mentions this workflow whenever a newer release exists.
Try `dry_run` first if you changed files other than `wrangler.jsonc`.

### Configure bindings

`.github/workflows/configure.yml` (**Configure bindings**) writes the bindings of your
installation into `wrangler.jsonc`, commits the change to the default branch and starts the
deploy. Pinning them in your repository means the **Update from upstream** workflow keeps
them, and a deploy never binds the Worker to another bucket. Run it from **Actions** →
**Configure bindings** → **Run workflow**; a setting left empty stays as it is.

| Input             | Written to `wrangler.jsonc`                                                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `worker_name`     | `name`                                                                                                                                                                   |
| `r2_bucket`       | `bucket_name` of the `R2_BUCKET` binding (3 to 63 characters: lowercase letters, digits, hyphens)                                                                        |
| `r2_jurisdiction` | `jurisdiction` of the `R2_BUCKET` binding: `eu` or `fedramp` for a bucket created in one, `none` for the default one, `unchanged` (the default) leaves the file as it is |
| `kv_namespace_id` | `id` of the `AUTH` binding (32 hexadecimal characters); empty lets Wrangler find or create it by name                                                                    |
| `domains`         | `routes`: your custom domains as Workers custom domains, comma- or space-separated, e.g. `packages.example.com, repo.example.org` (no path)                              |
| `domains_mode`    | `add` (the default) adds them to the domains already in `routes`, `replace` writes exactly this list, `remove` takes them out                                            |
| `dry_run`         | Show the change in the summary; nothing is committed or pushed                                                                                                           |

**Once `routes` is in `wrangler.jsonc`, add every custom domain through this workflow.** A
deploy then manages the Worker's custom domains from that list, so a domain added only in the
dashboard – for example the host of a [public registry](#public-registries-on-other-domains) –
clashes with the next deploy. Run the workflow with the new host in `domains` (`domains_mode`
`add` keeps the others); `remove` takes one out.

**A bucket created in a jurisdiction (for example the EU) needs `jurisdiction` in the binding.**
Without it a deploy binds the Worker to a bucket of the same name in the default jurisdiction,
which is another, empty bucket: the Worker then refuses to use it (`503 bucket_mismatch`) and
the packages seem gone. If the Cloudflare dashboard shows your binding with a jurisdiction
(**Settings** → **Bindings**, or the configuration view, where it appears under `unsafe`), run
this workflow with the same `r2_bucket` and `r2_jurisdiction`; the **Update from upstream**
workflow keeps it from then on. The S3 endpoint must be the jurisdiction's too
(`https://<account-id>.eu.r2.cloudflarestorage.com`, see [Settings](#r2-api-token-s3_)).

It touches only these bindings. The variables and secrets of the Worker stay in the
dashboard: when you change the bucket here, `R2_BUCKET_NAME` there must be the same name.

### Releasing (maintainers)

Releases of this repository are cut from `main` with the manual **Bump and release** workflow
(`.github/workflows/bump-and-release.yml`): **Actions** → **Bump and release** → **Run
workflow**, or `gh workflow run bump-and-release.yml -f bump=prerelease`. Started from any
other branch it fails straight away, so releases stay linear; runs are serialised by the
`release` concurrency group. Do not tag by hand: a release tag must match the version in
`package.json`.

`bump` says how the version changes; the current version is read from `package.json`.
`version` is used with `bump: custom` only.

| `bump`                             | Result                                                                                                                                                                               | Examples                                                                                           |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `prerelease` (default)             | The next prerelease. A prerelease increments its last number; a stable version starts a `-beta.1` of the next patch (like `npm version prerelease --preid beta`, counting from `1`). | `1.2.0-beta.3` → `1.2.0-beta.4`, `1.2.0-rc.1` → `1.2.0-rc.2`, `1.2.0` → `1.2.1-beta.1`             |
| `prepatch`, `preminor`, `premajor` | The first prerelease (`-beta.1`) of the next patch, minor or major version.                                                                                                          | `1.2.0` → `1.2.1-beta.1`, `1.3.0-beta.1`, `2.0.0-beta.1`                                           |
| `patch`, `minor`, `major`          | Like `npm version`: the next patch, minor or major version; from a prerelease of that version, its stable base.                                                                      | `1.2.3` → `1.2.4`; `1.2.0-beta.3` → `1.2.0` (`patch`, `minor`); `2.0.0-beta.1` → `2.0.0` (`major`) |
| `release`                          | Drops the prerelease suffix; an error for a stable version.                                                                                                                          | `1.2.0-beta.3` → `1.2.0`                                                                           |
| `none`                             | Releases the current version as it is; an error when its tag exists.                                                                                                                 | `0.1.0` → `0.1.0`                                                                                  |
| `custom`                           | The `version` input: strict semver without a leading `v` or build metadata, greater than the current version.                                                                        | `1.2.0` → `1.3.0-rc.1`                                                                             |

A computed version must not have a tag yet. The run then:

1. Checks out `main` with its full history and tags and computes the version with
   `scripts/bump-version.mjs`.
2. Sets it in `package.json`, `package-lock.json` (the root package, as
   `npm version --no-git-tag-version` would) and `VERSION` in `src/version.ts`.
   `MIN_CLIENT_VERSION` is not touched; raise it in a normal commit (see the
   [README](../README.md#compatibility)).
3. Rolls `CHANGELOG.md`: the `[Unreleased]` entries move under `## [<version>] - <today>`
   (UTC), an empty `[Unreleased]` stays above, and the compare links at the bottom are
   updated. When the version already has a section (written ahead, as for `0.1.0`), the
   entries are merged into its `### Added`/`### Changed`/… groups and its date is set to
   today. An empty `[Unreleased]` without a section for the version is an error (nothing to
   release), except with `bump: none`.
4. Runs `npm ci`, `npm run check`, `npm run lint`, `npm test` and the script's own tests.
5. Commits `chore(release): v<version>` as `github-actions[bot]`, creates the annotated tag
   `v<version>` with the changelog section as its message, and pushes both to `main`.
6. Creates the GitHub Release `v<version>` with the changelog section as its notes, marked
   as a prerelease when the version has a suffix (`-beta.1`), and writes a summary with the
   version, the tag and a link to the release.

The panel's update check reads `releases/latest` from the GitHub API, which ignores
prereleases and drafts: installations are told about stable releases only, and a `-beta`
release never shows up as an available update.

The workflow declares `contents: write` itself, so **Settings → Actions → General → Workflow
permissions** can stay at the default, and no pull request is opened. It pushes the release
commit and the tag straight to `main`, so branch protection or rulesets on `main` must let that
push through. `GITHUB_TOKEN` cannot be put on a ruleset's bypass list, so a ruleset that
requires status checks (for example `Changelog entry`, which only exists on pull requests)
rejects it with `GH013: Required status check … is expected`. For that case the workflow pushes
as a GitHub App when the repository has these (as variables or secrets):

- `SERVERLESS_REGISTRY_RELEASE_APP_ID` – the App ID,
- `SERVERLESS_REGISTRY_RELEASE_APP_PRIVATE_KEY` – the App's private key (PEM; a secret).

The App needs the **Contents: Read and write** permission, must be installed on the
repository, and must be on the ruleset's **Bypass list** (Add bypass → Apps). Without the two
values the workflow uses `GITHUB_TOKEN`, which is enough when `main` has no such rule. Pushes
made as the App start the other workflows (a CI run on the release commit; the deploy workflow
skips itself without its Cloudflare secrets); the run still checks everything itself before
pushing.

`scripts/bump-version.mjs` needs only Node.js and works locally too:

```sh
node scripts/bump-version.mjs prerelease          # prints the next version
node scripts/bump-version.mjs custom 0.2.0-rc.1   # with bump custom
node scripts/bump-version.mjs patch --dry-run     # also prints every change it would make
node scripts/bump-version.mjs patch --apply       # rewrites the version files and CHANGELOG.md
node scripts/bump-version.mjs --current           # the current version
```

`--notes-file <path>` writes the release notes (the version's changelog section) and
`--date YYYY-MM-DD` overrides today's date. Its tests run with
`node --test 'scripts/*.test.mjs'`.

## 8. Cloudflare free plan limits

The registry is designed to run on the free plan for a small team. These are the limits that
matter (as of this release; check Cloudflare's current pricing pages):

| Resource              | Free plan                                            | What uses it                                                                                            |
| --------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| **Worker requests**   | **100,000 a day**                                    | every request that reaches the Worker (below); this is the limit you reach first                        |
| KV reads              | 100,000 a day                                        | credential lookups, mostly absorbed by a 60-second cache in each Worker isolate                         |
| KV writes and deletes | 1,000 a day each                                     | credential changes in the panel, the hourly cleanup and migrations (below)                              |
| KV list operations    | 1,000 a day                                          | listing credentials (panel, API, last-admin checks, hourly cleanup, migrations), the first-run check    |
| R2                    | 10 GB, 1 million writes and 10 million reads a month | uploads, downloads and index rebuilds; egress is free                                                   |
| CPU time              | 10 ms per request                                    | signature checks and index building; ample for metadata requests, not for publishing OCI images (below) |

**What counts against the 100,000 requests a day.** Every metadata request of a package
manager (Composer's `packages.json` and one `p2` file per package, npm's packument per package,
one cargo index file per crate, the NuGet, Swift, Maven and generic feeds, and for an OCI
image pull the tag list or manifest requests plus one request per manifest and per layer), every download
(the Worker answers with a redirect to R2, so each download is one Worker request plus one R2
read), every `/api/v1` call (a publish is two: `init` and `commit`) and every panel page or
form. Not counted: the transfers to and from R2 themselves, the panel's static files, and
requests answered from a client's own cache. A `composer install` of 20 private packages with
an empty cache is about 40 requests, so the daily limit is roughly 2,500 such installs.

Practical advice:

- **Cache package manager downloads in CI** (`actions/cache` or the setup actions' `cache:`
  option). A warm cache skips the download redirects, which are about half of the requests.
- **Enable only the ecosystems you use** (`ECOSYSTEMS`) – it does not save requests, but keeps
  the panel short and closes endpoints nobody needs.
- **Watch the usage** in **Workers & Pages** → **Overview** (requests) and **Storage &
  Databases** → **KV** (operations). When the daily request limit is used up, Cloudflare
  answers further requests with an error page until the counter resets at 00:00 UTC; installs
  and publishes fail in that time.
- **Public packages** (section 6) are served to anyone, so their installs count here too, and
  you do not control how often they happen. Protect `/public/*` with a rate-limiting rule and
  consider Workers Paid if they are popular.
- KV writes come only from credential and public grant changes, the hourly cleanup of
  expired secrets and data migrations (the upgrade to 0.6.0 writes only `schema_version`, see
  [Upgrading to 0.6.0](#upgrading-to-060)). The update check and the 60-second cache of the transitive dependencies of
  `read` credentials use the Cache API, and the dependency graph behind that cache is stored in
  R2, so installing and publishing write nothing to KV.

**When to move to Workers Paid.** A larger team, CI that installs many times an hour, or a
registry that serves public pipelines should switch the account to **Workers Paid** ($5 a
month: 10 million requests and 10 million KV reads a month included, 1 million KV writes, 30
seconds of CPU per request). Nothing in the registry changes; it is a billing setting of the
account (the **Workers plans** page of the dashboard). Paid is also the answer if commits of very large
files with extra digests (Maven's SHA-1 and MD5) fail with a CPU-time error on the free plan.

**The OCI module is the exception.** It was tested only on a paid Workers plan and **not on
Workers Free**. The free plan allows 10 ms of CPU and 50 subrequests per request; a publish `init`
with 128 files was measured at 41 ms of CPU, and `commit` needs one R2 request per file. Expect the
OCI module not to work on Workers Free;
plan for Workers Paid if you enable `oci` (see
[Docker and OCI images](#docker-and-oci-images)). The other ecosystems are not affected.

**D1.** The registry does not use D1. Moving credentials from KV to D1 (whose free plan allows
5 million row reads and 100,000 row writes a day) has been considered and is not planned; it
would only become worthwhile if the registry needed queries such as search or reports.

## 9. Backups

**R2 is the source of truth.** Each version is a `manifest.json` and its files under
`<eco>/pkg/<name>/<version>/`. Everything else in the bucket is derived from the manifests:
the indexes under `<eco>/index/`, `_meta/packages.json` and the dependency graphs
`_meta/deps/<eco>.json`. The repair markers under `_meta/repair/` and `_meta/repair-cursor.json`
are transient (the hourly cleanup consumes them) and need no backup. **The manifests are the only
durable data contract** – future releases may change index formats, but they will always read
the manifests.

**The OCI module stores durable data outside `pkg/`.** An OCI version under `oci/pkg/` is only
its manifest (`oci/pkg/<repository>/<version>/<id>.json`); the image content is shared by the versions of a repository and lives
elsewhere:

| Prefix       | Contents                                                                                                     | Back up                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| `oci/pkg/`   | the version manifests                                                                                        | yes                                                          |
| `oci/blobs/` | every image manifest, config and layer, one object per upload                                                | **yes – a `pkg`-only backup loses every image**              |
| `oci/state/` | one state document per repository: which versions exist, yanks, manual tags and the garbage-collection lists | **yes – it cannot be rebuilt completely from the manifests** |
| `oci/index/` | the index of each repository                                                                                 | no, rebuilt by **Reindex**                                   |
| `oci/gc/`    | progress of a running garbage collection                                                                     | **no – never restore it**                                    |

> **Warning: a repository without its state document is unavailable.** When `oci/state/` is not
> restored, every pull and publish of the repository answers `503` (`repository_unavailable`)
> until an admin runs **Reindex** for it. The reindex rebuilds the document from the manifests,
> but a part of it is lost for good:
>
> - all **manual tags** (`stable`, `prod`, …) are gone and have to be set again;
> - all **yanks** are gone: a version that was withdrawn is offered again, and `latest`, `1` and
>   `1.4` may point at it. Yank it again before you let consumers back in;
> - a publish that was interrupted may appear as a version, and a version whose delete was
>   interrupted may come back.
>
> Versions whose manifest or layers are missing from the backup are reported (`damaged`) and
> left out.

- **Back up the bucket**, at least the `*/pkg/` prefixes and, with the OCI module, `oci/blobs/`
  and `oci/state/`, with any S3 tool and a read-only R2
  API token for the bucket, e.g. with [rclone](https://rclone.org/s3/#cloudflare-r2):

  ```sh
  rclone sync r2:serverless-registry ./registry-backup --exclude "_staging/**" --exclude "oci/gc/**"
  ```

  Deleting a version or a package in the panel is permanent; R2 keeps no previous versions.

- **Back up the credentials** if recreating them would be painful. KV holds only hashes of
  secrets, so a backup cannot leak tokens, but restoring it saves redistributing new tokens.
  The `cred:<project>` keys are enough for the credentials; add `public-access` and
  `public-repositories` (the public grants) and `schema_version`, and do so before every
  update that requires a migration, because the backup is how you go back:

  ```sh
  # the namespace ID is shown in Storage & Databases → KV
  npx wrangler kv key list --namespace-id <id> --remote --prefix cred: > cred-keys.json
  npx wrangler kv key get --namespace-id <id> --remote cred:shop-frontend > cred-shop-frontend.json
  npx wrangler kv key get --namespace-id <id> --remote public-access > public-access.json
  npx wrangler kv key get --namespace-id <id> --remote public-repositories > public-repositories.json
  npx wrangler kv key get --namespace-id <id> --remote schema_version > schema_version.txt
  ```

  After restoring `cred:` keys into a namespace, delete the `cred:` keys that are not in the
  backup and the key `migrate:lock`. Records from 0.5.0 are safe to restore into a 0.6
  registry with no migration at all: a record without the grant syntax marker is translated
  every time it is read, never widening access, and is stored in the new format by its next
  write. The `gh-repo:` index is not in the backup and restoring keys with wrangler does not
  update it, so a restored `gh` secret whose repository has no index entry cannot sign in
  with `_:gh.<jwt>`. If `gh` secrets were added, removed or changed since the backup, or you
  restored into another or an empty namespace, delete `schema_version`: all migrations run
  again, including migration 2 (rebuilds the `gh-repo:` index) and migration 3 (rebuilds every
  dependency graph from R2, see "Migration 3 on a large registry" in Troubleshooting).

  **A running Worker does not re-read `schema_version`.** An isolate remembers that it has
  migrated and never looks at the key again, so lowering or deleting it takes effect only in
  new isolates. Restore in this order: stop or pause traffic if you can, restore the keys,
  change `schema_version`, then deploy the Worker again (any new deployment starts new
  isolates, for example `npx wrangler deploy` or re-running the deploy workflow). Then verify:

  - `schema_version` in KV is back at the Worker's schema version
    (`npx wrangler kv key get --namespace-id <id> --remote schema_version`);
  - `GET /api/v1/version` shows the same `schemaVersion`;
  - if the `gh-repo:` index was rebuilt, sign in with a `gh` token (`_:gh.<jwt>`) once.

  To go back to a 0.5 Worker, restore the keys you exported before upgrading
  ([Upgrading to 0.6.0](#upgrading-to-060)).

- **Restore** by copying the `<eco>/pkg/` prefixes back into the bucket and running
  **Reindex** for each package (the Packages page, or
  `POST /api/v1/packages/<eco>/<name>/reindex` with an admin token for every package listed by
  `GET /api/v1/packages`). Reindex rebuilds the package's indexes from its manifests; a
  missing `_meta/packages.json` is rebuilt by the migrations as above.

- **Restore OCI repositories** by copying `oci/pkg/`, `oci/blobs/` and `oci/state/` back
  together, then running **Reindex** for each repository. Rules:
  - **Copy the state documents with the rest, and from the same backup.** A state document that
    is newer than the manifests and blobs names versions that are not there; one that is older
    does not know the versions published since. In the second case, and only then, you can delete
    `oci/state/<repository>.json` before the reindex to recover all versions, at the price
    described in the warning above. While you copy, publish and delete nothing. When the backup is
    made while images are published, copy `oci/state/` first: a version published
    during the backup is then only unknown to it, not incomplete. (A version deleted during the
    backup has to be deleted again after the restore.)
  - **Do not restore `oci/gc/`**, and when you restore into a bucket that was in use, delete what is
    there before you copy `oci/state/`. A scan that is stored there can describe the versions as they
    were after the backup, and collection could delete what the restored versions need. The reindex
    discards such a scan, so one that was restored by mistake is harmless once the reindex has run,
    but not before: the hourly cron or a delete may collect in between. Run the reindex right after
    the copy, and do not copy while the cron is running (it starts on the hour).
  - **Keep the objects byte-identical and under the same keys.** A version manifest records
    the exact object of every blob (`oci/blobs/<repository>/sha256/<hex>/<upload id>`), and
    clients verify every blob against its digest. Do not let the tool recompress, transform
    or rename anything.
  - **Stored checksums may be lost; that is handled.** R2 keeps the SHA-256 of an object that
    was uploaded through the registry, and the registry relies on it. Many S3 tools restore an
    object without that checksum. Pulls work all the same, but the registry does not reuse such
    an object for a new version: the first publish that contains the layer uploads it again, with
    a checksum, and later ones reuse that copy. Nothing has to be done by hand, but the first
    publish of every image after the restore uploads all of its layers, and until the versions
    from before the restore are deleted those layers are stored twice.
  - **Damaged bytes are not noticed.** The registry checks only the size of a restored blob. One with
    wrong bytes is never reused for a new version, but it is served, and clients refuse it by its
    digest – also for a new version that has a good copy of the same layer. Restore the right bytes,
    or delete every version from before the restore that contains the layer.
  - **Run the reindex also when the index was restored, too.** The hourly cron finds repositories with
    garbage, or with an unfinished delete, by a metadata flag on the state document. A tool that
    restores only the bytes loses it, and the reindex sets it again. (For a repository whose delete
    was unfinished the reindex answers `429`; the cron then completes the delete.) What the state
    document does not know, such as the blobs of uploads that were never committed, only
    `sreg oci gc` finds; run it for each repository a day or more after the last publish in the
    backup if you want that space back.

  With [retention](#docker-and-oci-images) enabled, check the manual tags before the cron runs: a
  recovered repository (one whose state document was rebuilt by the reindex) has lost them, so
  images that only a tag kept are untagged now. Their age counts from the recovery, so you have
  the whole period to set the tags again; if that is too short, unset
  `OCI_UNTAGGED_RETENTION_DAYS` until it is done. `sreg oci prune` with a shorter period, such as
  `--older-than-days 0`, takes them earlier.

  After the restore, pull one image by tag and one by digest, and publish a rebuilt image. Only
  its changed layers should be uploaded, or, when the checksums were lost, all of them the first
  time and only the changed ones after that.

### Backfill Composer archive checksums

New Composer publications include SHA-1 in `dist.shasum`, calculated from the uploaded ZIP
in addition to the mandatory SHA-256. After deploying this feature, enrich existing versions
from the Worker checkout with Node.js 22 or newer:

```sh
export REGISTRY_URL=https://packages.example.com
# Set REGISTRY_TOKEN to an admin token through your usual secret environment mechanism.
node scripts/backfill-composer-shasum.mjs
# Optionally limit the operation to one package:
node scripts/backfill-composer-shasum.mjs --package acme/sdk
```

The tool processes versions sequentially, including yanked versions. The Worker streams each
archive once to compute missing digests and verify the size and SHA-256 before changing its
manifest. It preserves archive bytes and publication metadata. A mismatch or missing artifact
is reported as an error; investigate the stored object and restore the original archive from
backup rather than accepting a different checksum.

Check the final updated/skipped/error counts. The tool continues after individual failures
and exits nonzero if any operation failed. Rerun it to resume: completed versions are skipped,
and every visited package is reindexed even when no sums remain missing. This also repairs
an interrupted run that wrote manifests but had not rebuilt their indexes. Ordinary reindex
never reads archives or computes missing digests. No cron or blocking migration is installed.

Uploads initialized before deployment retain their old digest declarations. Repeat the tool
after those publication jobs have completed, or their staging data has been removed by cleanup
(uncommitted uploads older than 24 hours). Upload URLs expire after 10 minutes, but already
uploaded staging objects can still be committed later; URL expiry alone does not close that
window. A rerun includes any versions committed by an older publication flow.

Existing consumer `composer.lock` files do not gain `shasum` automatically. Consumers must
refresh dependency metadata and commit the updated lock file to enable checksum verification
for previously locked packages. SHA-1 is for Composer compatibility; SHA-256 remains the
registry's upload integrity check.

### NuGet archive checksums

New NuGet publications compute SHA-512 in addition to mandatory SHA-256. The native endpoint
`GET /nuget/flat/<id>/<ver>/<id>.<ver>.nupkg.sha512` serves the archive digest as Base64 under
the same read grants as the package, including yanked versions. Existing versions return
`404` until enriched and reindexed. With an admin credential, call
`POST /api/v1/packages/nuget/<id>/<version>/backfill-digests` for each existing version, then
`POST /api/v1/packages/nuget/<id>/reindex` for each package. Backfill verifies stored size and
SHA-256 first; rerunning is safe. Include yanked versions and repeat after uploads initialized
before deployment have finished, as described for Composer above.

The checksum endpoint does not by itself make `dotnet restore` verify server-provided hashes.
For repeatable restores in PackageReference projects, enable `RestorePackagesWithLockFile`,
commit `packages.lock.json`, and use `dotnet restore --locked-mode` in CI. NuGet compares its
content hashes with the lock file; for signed packages these may differ from the full archive
hash exposed by the endpoint. Existing author signatures survive unchanged archive uploads;
verification follows the client's platform and `nuget.config` trust policy. The Worker does
not add repository signatures.

## 10. Troubleshooting

Start with the Worker's logs: **Workers & Pages** → `serverless-registry` → **Logs**, or
`npx wrangler tail` while you reproduce the problem. Messages never contain secrets.

### Gradle reports a missing artifact that downloads with GET

Gradle may check a cached POM or archive with `HEAD` before reusing it. Before rolling out
a Worker update, check an existing public artifact on a test installation backed by R2.
Set `URL` to the registry URL of the artifact, without any credentials or signed query.
The following commands print only the final status, redirect count and downloaded size.

```sh
curl -qfsIL -o /dev/null -w 'HEAD %{http_code} redirects=%{num_redirects} bytes=%{size_download}\n' "$URL"
curl -qfsL -o /dev/null -w 'GET %{http_code} redirects=%{num_redirects} bytes=%{size_download}\n' "$URL"
```

Both methods should follow one redirect to `200`, with zero bytes downloaded for `HEAD`.
A Maven checksum or `maven-metadata.xml` should answer directly. A first-hop `404` on
`HEAD` alone suggests outdated routing. A `403` from R2 after the redirect can indicate a
method mismatch in the signature. Always start each request at the registry and keep the
method across the redirect. Do not log `Location` or forward credentials to R2.

Repeat dependency resolution with an empty Gradle cache, then with the same artifacts cached
from another repository. Use `--refresh-dependencies` to recheck previously cached misses.

### `500` "Presigning is not configured: set … in the Worker settings."

Publishing (`init`) and every download need `S3_ENDPOINT`, `S3_ACCESS_KEY_ID` and
`S3_SECRET_ACCESS_KEY`; the message names the ones that are missing, or says that
`S3_ENDPOINT` is not an `http(s)` URL. Add them in **Settings** → **Variables and Secrets**
([section 4](#4-settings)), not among the build variables of Workers Builds, which the running
Worker does not see.

If the settings are present but the upload to R2 fails (`403` with `SignatureDoesNotMatch` or
`AccessDenied` from R2), check that the token has **Object Read & Write** on this bucket, that
`S3_ENDPOINT` is the account's endpoint (or the jurisdiction's) without the bucket name, and
that `R2_BUCKET_NAME` equals the bucket's real name.

### `503 bucket_mismatch`, or a red "The R2 bucket is not the one this registry used before" banner

The Worker is bound to an R2 bucket that is not the one its data lives in, usually because a
deploy repointed or recreated the `R2_BUCKET` binding (a different `bucket_name` in your
`wrangler.jsonc`, a bucket renamed in the dashboard). The Worker remembers an installation id
in KV and in the bucket (`_meta/installation.json`); when they differ it refuses to read or
write packages (so nothing is published into the new bucket and nothing looks deleted), runs
no migration and skips the hourly cleanup. The panel, credentials and logins keep working.

1. Check **Workers & Pages** → `serverless-registry` → **Settings** → **Bindings**: the
   `R2_BUCKET` binding must point at the bucket that holds your packages, and `bucket_name`
   in your `wrangler.jsonc` and `R2_BUCKET_NAME` must be that bucket's name. A bucket created
   in a jurisdiction (EU, FedRAMP) also needs its `jurisdiction` in `wrangler.jsonc`: without
   it the deploy binds the bucket of that name in the default jurisdiction, which is another
   one. The [Configure bindings](#configure-bindings) workflow sets both.
2. Fix the binding and deploy again: the next request notices, no confirmation is needed.
3. Only when the bucket really is the new one (you moved the data on purpose, or you restored
   a backup into a new bucket), sign in as an admin and press **Use this bucket** in the
   banner (or `POST /api/v1/bucket/accept`, see docs/api.md 6.23). That makes it the
   installation's own and builds `_meta/packages.json` if it is missing; after a restore run
   a reindex as described in [Backups](#9-backups).

An installation from before this check adopts the bucket it is bound to at its first request
after the update, so update while the binding is right.

### `500` "Sessions are not configured"

The panel login needs `SESSION_SECRET`. API tokens and package managers work without it.

### `401 unauthorized`

`401` means the credential could not be verified. A valid credential that lacks the right
role or grant gets `403` instead, and a `read` credential asking for a package it has no grant
for gets `404`, so that it cannot learn which packages exist.

| Symptom                                                             | Likely cause                                                                                                                                                        | Fix                                                                                                                      |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| every request with the token fails                                  | token mistyped or truncated (no `:`), unknown project, secret expired or removed                                                                                    | check the token against the panel (Credentials → Secrets); issue a new `key`                                             |
| a token stops working at a known date                               | the secret had an `expires` date; the hourly cleanup removed it                                                                                                     | add a new secret before expiring the old one                                                                             |
| `gh` (OIDC) tokens always fail, `key` tokens work                   | `PUBLIC_URL` is not set, or differs from the `registry` URL the CLI requested the token for (the token's audience)                                                  | set `PUBLIC_URL`; use exactly the same URL (scheme, host, no trailing slash) in `REGISTRY_URL` / the action's `registry` |
| `gh` tokens fail for one repository                                 | the `gh` entry does not match the job: repository, its IDs (recreated or transferred repository), `ref` (branch vs. `refs/tags/v*`), `workflow` path, `environment` | compare the entry with the job; the workflow path is the file, e.g. `.github/workflows/release.yml`                      |
| "more than one project matches this token"                          | the `_` login found several credentials with the needed role and a matching `gh` entry whose scope covers it                                                        | name the project: `oidc-project` in the action, `--oidc-project` / `--project` in `sreg`                                 |
| `_:gh.…` fails although an `admin` credential trusts the repository | `_` resolves only credentials with the `read` or `publish` role and an entry scoped to it                                                                           | use a `publish` or `read` credential for CI                                                                              |
| Basic authentication fails with a pasted token                      | the Basic login differs from the project in the pasted token                                                                                                        | use the project as login, or put the whole token in the password and the project in the login                            |
| a token with a `source.` prefix (`okta.project:…`)                  | external credential providers are not implemented yet                                                                                                               | use a credential stored in the registry                                                                                  |
| a change to a credential seems to be ignored                        | credentials are cached for up to 60 seconds per Worker isolate, and KV takes up to a minute to propagate                                                            | wait a minute                                                                                                            |

### `426 client_too_old` (exit code `3`)

The Worker requires a newer `sreg` than the one that sent the request; the message names the
minimum version. Update `sreg`, or the action (`@v1` picks up each new stable `sreg` release
through a release of the action; a pinned `sreg-version` or full release tag must be raised).
`sreg version --registry <url>` shows the registry's version and the minimum client version
it accepts.

With the OCI module there is a second case: the OCI commands and endpoints need the first
`sreg` release with OCI support, and an older `sreg` gets `426` on them even though it is
above the general minimum (the message names the release that is needed). For such a client
the registry also leaves `oci` packages and grants out of `whoami` and the package list, so
that it keeps working for the other ecosystems.

### The update check shows nothing or fails

Unless `CHECK_UPDATES` is set to `false`, the Settings page asks `https://api.github.com` for
the latest release at most once a day and caches a failure for an hour. It first reads the
redirect of `https://github.com/<owner>/<repo>/releases/latest`, which has no API rate limit,
and only then falls back to the API. The Worker needs outbound access to `github.com` and
`api.github.com` for this, and `api.github.com` for the **Look up** button for repository
IDs. GitHub limits anonymous API calls per IP address, and Workers share their outbound
addresses, so the API alone can fail; the reason of each failed attempt is logged
(`npx wrangler tail`) and the check is retried after the hour. To see the full error without
logs, click **Check now** on the Settings page: it ignores the cache, asks GitHub right away
and lists the error of each attempt. Set
`CHECK_UPDATES=false` to turn the check off. GitHub Actions OIDC verification separately fetches GitHub's signing keys from
`token.actions.githubusercontent.com`.

### Other errors

- `413 payload_too_large` when publishing: a file is larger than `MAX_UPLOAD_BYTES`.
- `docker push` (or `helm push`) fails with `405` and `UNSUPPORTED`: the registry accepts
  images only through `sreg oci publish` (see [Docker and OCI images](#docker-and-oci-images)).
  What Docker prints depends on its image store: the classic one shows the registry's message
  ("This registry does not accept pushes; publish with `sreg oci publish`."), the containerd one
  only `unexpected status from POST request to …/blobs/uploads/: 405 Method Not Allowed`.
- `docker login` or `docker pull` asks for credentials again and again: the login is the
  project name and the password is the part of the token after the `:`; the credential needs
  the `read` role and an `oci` grant for the repository. A repository or tag outside the
  grants answers `404`, like one that does not exist.
- `latest` (or `1`, `1.4`) points at a different image for two consumers: automatic tags are
  computed among the versions each credential may read. This is intended; pull by version or
  by digest when everybody must get the same image.
- `429 rate_limited` or `409 upload_stale` when publishing OCI images: a repository takes
  about one commit or tag change per second, and a commit can lose a race with garbage
  collection. `sreg` retries both on its own; spread parallel jobs that publish to the same
  repository if it happens often.
- `503 repository_unavailable`: the state document of an OCI repository is missing, usually after
  a restore without `oci/state/`. Restore it, or run **Reindex** and read the warning in
  [Backups](#9-backups).
- `409 version_exists`: versions are immutable. Publish a new version, or pass
  `--skip-existing` (the action's default) to make re-runs succeed.
- `500` "Data migration failed; try again later.": a migration threw (usually a temporary KV
  error, for example the free-plan KV write quota is used up, which makes every write fail
  until 00:00 UTC). The routes that are served during a migration (see above) still answer;
  everything else answers this `500`, not `503`, until a later request succeeds. Each request
  retries the migration. Check the logs if it
  persists.
- `503 migration_in_progress` (with `Retry-After: 5`): a data migration has not finished or
  another isolate holds the migration lock. The upgrade to 0.6.0 needs no conversion run,
  so this happens only while migrations 1 to 3 run on an installation upgraded from before
  0.5.0 (they rebuild the package list, the `gh-repo:` index and the dependency graphs), and
  for a moment when two isolates start together. It ends on its own (while the free-plan KV
  write quota is used up, the answer is the `500` above). A release with data migration 6 (see
  [Cooldowns](#cooldowns)) also answers it while it queues the Composer and cargo packages. Only
  `GET /api/v1/version`, `POST /logout`, the bucket repair, the sign-in and the bucket banner
  pages (both only while there is a bucket problem) and static files are answered meanwhile. While the R2 bucket has a problem (`bucket_mismatch`) no migration runs at all, and
  the routes that use the bucket answer `bucket_mismatch` first: confirm or fix the bucket,
  then the migration starts. If it never ends, check the logs for the `500` above.
- `410 gone` from `/api/v1/credentials`, `/api/v1/public-access` or
  `/api/v1/public-repositories`: use the `/api/v2` path in `details.replacement`; an older
  `sreg` or script that managed credentials through `/api/v1` needs updating.
- `400 invalid_request` with "Grant `versions` is invalid": a grant still uses a native syntax
  (`^1.2`, `[1.0,2.0)`, `1.2`) or another invalid expression; see
  [Version rules in grants](#version-rules-in-grants).

**Migration 3 on a large registry.** Migration 3 builds the dependency graphs
`_meta/deps/<eco>.json` by reading every version manifest in the bucket within the single
request that runs the migrations. A Worker request may make only a limited number of calls to
R2, so on a registry with more than roughly a thousand versions the migration can fail with
the `500` above on every attempt. Run the upgrade while the bucket holds fewer manifests – for
example deploy it before importing a large backup, or temporarily move the `<eco>/pkg/`
prefixes of rarely used ecosystems aside, let one request migrate, move them back and run
**Reindex** for their packages – or open a support issue in the Worker's repository.

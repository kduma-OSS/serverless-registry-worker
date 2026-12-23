# HTTP API contract (`/api/v1` and `/api/v2`)

This document is the contract between the Worker and the `sreg` CLI (and the admin panel). It
is the source of truth for the `/api/v1` and `/api/v2` surface: a client can be implemented from this
document alone. The native read protocols (`/composer`, `/npm`, `/cargo`) and the panel's
`/login` and `/logout` are described in [spec.md](spec.md) and are out of scope here. The
generic feed (`/generic/…`, section 8), the NuGet feed (`/nuget/…`, section 9), the Swift
registry (`/swift/…`, section 10), the Maven repository (`/maven/…`, section 11) and the OCI
registry (`/v2/…`, section 14) are not part of `/api/v1`, but the CLI and the package manager
clients depend on their exact shape, so they are specified here. Section 12 records details of
the npm and cargo read protocols that the spec leaves open, and section 13 the anonymous public
entry point `/public/…` of every read protocol. The OCI parts (6.31 to 6.34, section 14 and the
`oci` rules of 6.4 and 6.5) apply only where `oci` is enabled; see the note at the top of
section 14.

Changes to this document must be backwards compatible (new optional request fields, new
response fields, new endpoints, new error codes) or must introduce `/api/v2`. When a new path
version is introduced, the previous one stays available for at least one minor release of the
Worker, with one documented exception: the credential and public-access operations that moved
to `/api/v2` in Worker 0.6.0 answer `410 gone` on `/api/v1` immediately (1.1).

## 1. Conventions

### 1.1 Base URL and versioning

- Base URL: `<PUBLIC_URL>/api/v1` and, since Worker 0.6.0, `<PUBLIC_URL>/api/v2`, e.g.
  `https://packages.example.com/api/v1`. `PUBLIC_URL` has no trailing slash. All paths below
  are relative to the host (they include `/api/v1` or `/api/v2`).
- The API version is part of the path. There is no version negotiation through media types.
  Both prefixes share one router: authentication, panel cookies and `X-Requested-With`,
  operations tokens, body parsing, the client version check (section 3) and the error format
  (section 4) are the same.
- **What is in `/api/v2`.** Worker 0.6.0 moved the operations that manage grants, because
  their shape changed with the shared grant syntax (5.1): `GET` and `POST /api/v2/credentials`,
  `GET`, `PATCH` and `DELETE /api/v2/credentials/<project>` (6.12 to 6.16), `GET`, `PUT` and
  `DELETE /api/v2/public-access` (6.24, 6.25, 6.25.1; its `PATCH`, 6.25.2, never existed in `/api/v1`) and `GET` and `POST
/api/v2/public-repositories`, `GET`, `PATCH` and `DELETE /api/v2/public-repositories/<id>`
  (6.26 to 6.30). They keep the request and response shapes of 0.5.0 and add `migrationIssues`
  (5.4). Everything else stays in `/api/v1`: the secrets of a credential
  (`/api/v1/credentials/<project>/secrets…`, 6.17, 6.18, 6.22), `whoami`, `version`, login
  sessions, `github/repository`, `bucket`, `publish` and `packages`.
- **Exception to the one-minor-release rule.** The moved operations do not stay available on
  `/api/v1`: since 0.6.0 the same methods and paths under `/api/v1` keep their routes and
  authentication (`401` and `403` as before) but answer `410 gone`, because answering them
  would return or accept grants in two syntaxes. The body of such a request is never read, so a
  malformed or oversized body still gives `410`, not `400` or `413` (1.4). The error carries
  the replacement:

  ```json
  {
    "error": "gone",
    "message": "`GET /api/v1/credentials/shop-frontend` moved to `/api/v2/credentials/shop-frontend` in Worker 0.6.0.",
    "details": { "replacement": "/api/v2/credentials/shop-frontend" }
  }
  ```

  `replacement` is the concrete path with the project or id filled in (the query string is not
  carried over). A client finds out whether a Worker has `/api/v2` from `apiVersions` in
  `GET /api/v1/version` (6.2); an older Worker answers `404 not_found` to a `/api/v2` path.

### 1.2 Encoding

- Every request body and every response body is JSON encoded as UTF-8. There are no
  successful responses without a body (the API never answers `204`).
- Requests that carry a body must send `Content-Type: application/json`. A body with any other
  content type, a body that is not valid JSON, or a JSON value that is not an object is
  rejected with `400 invalid_request`. Requests without a body (all `GET`, and `POST`/`DELETE`
  endpoints whose body is optional) may omit the header and the body entirely; an empty body
  is equivalent to `{}`.
- Request bodies are limited to 4 MiB; larger bodies are rejected with
  `413 payload_too_large`. An upload (`init`) declares a limited number of files (the
  table in 6.4). More than the limit of `oci` are rejected with `400 invalid_request`; for the
  other ecosystems clients must keep to 64, which the Worker does not check yet.
- Every response carries `Content-Type: application/json; charset=utf-8` and
  `Cache-Control: no-store`.
- Unknown fields in request bodies are ignored by the Worker, unless an endpoint says
  otherwise. Clients must ignore unknown fields in response bodies and unknown response
  headers.
- Field names are `camelCase`, except where a field mirrors an ecosystem-native format (the
  `manifest` object, cargo index fields, HTTP header names in `headers`).
- Timestamps are RFC 3339 strings in UTC with a `Z` suffix and second precision, e.g.
  `2026-10-28T10:12:00Z`. Where a request accepts a timestamp, a date-only value
  `YYYY-MM-DD` is also accepted and means `00:00:00Z` of that day. Responses always use the
  full form.
- `sha256` values are 64 lower-case hexadecimal characters.
- Sizes are integers in bytes.
- Lists are not paginated in `v1`. The maintenance operations of an `oci` repository (`reindex`,
  `gc` and `prune`: 6.11, 6.33, 6.34) are not lists, but they work in steps and are continued
  with a `cursor`.
- There are no CORS headers; the panel is served from the same origin.

### 1.3 Path parameters

| Parameter       | Format                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<eco>`         | `composer`, `npm`, `cargo`, `generic`, `nuget`, `swift`, `maven` or `oci`, and only when it is enabled in `ECOSYSTEMS` (1.5). Any other value answers `404 not_found`.                                                                                                                                                                                                                                                                  |
| `<name>`        | Package name, percent-encoded as one path segment: `/` must be sent as `%2F`, `@` may be sent literally or as `%40`. Examples: `acme%2Fsdk` (composer), `%40acme%2Fsdk` (npm), `acme-core` (cargo), `acme%2Fplugin-foo` (generic), `Acme.Sdk` (nuget; matched case-insensitively), `acme.Networking` (swift; matched case-insensitively), `com.acme:sdk` (maven), `acme%2Fteam%2Fapi` (oci; every `/` of the repository name as `%2F`). |
| `<version>`     | Exact version string as published, percent-encoded (versions never contain `/`); for nuget it is normalised first (5.2).                                                                                                                                                                                                                                                                                                                |
| `<tag>`         | A manual tag of an `oci` repository (6.31), percent-encoded; tags never contain `/`.                                                                                                                                                                                                                                                                                                                                                    |
| `<project>`     | A local project slug, `[a-z0-9][a-z0-9-]{1,62}`. A value containing `.` (a provider-backed project) answers `400 invalid_request`.                                                                                                                                                                                                                                                                                                      |
| `<hash-prefix>` | 8 to 12 lower-case hexadecimal characters identifying an auth entry (see 6.1).                                                                                                                                                                                                                                                                                                                                                          |

The Worker matches paths on the raw (still percent-encoded) path and decodes each segment
separately, so `%2F` inside `<name>` never splits the segment.

R2 keys encode `/` in a name as `__`, so a name taken from a path can reach the stored manifests
of another package (an alias: the generic `acme__x` reaches those of `acme/x`). The endpoints
that read or change a package check that the stored manifest names the requested package (in its
stored form, and the version) and answer `404 not_found` for an alias, before they change
anything.

Two valid npm names can share their keys: `@a__b/c` and `@a/b__c` both encode to `@a__b__c`.
`publish/init` (6.4) and `publish/commit` (6.5) refuse a name whose keys already hold the other
package's manifests. Data stored before this check, or by first publishes of both names at the
same time, can hold both: a rebuild, a package delete (6.10) and the package list use only the
package's own manifests, the index files they share are written by the package rebuilt last, and
the packument and version document are served only for the package they name (`404` otherwise).

### 1.4 Evaluation order

The Worker processes an `/api/v1` or `/api/v2` request in this order and answers with the
first failure:

0. Bucket check, only for `/api/v1/packages…`, `/api/v1/publish/…` and the native protocols
   (no other `/api/v1` path and no `/api/v2` path) → `503 bucket_mismatch` (6.23). It comes
   before the migration gate: while the bucket has a problem no migration runs, so these routes
   answer `bucket_mismatch`, never `migration_in_progress`.
1. Migration gate: while a data migration has not finished, every request except the ones
   listed in section 4 → `503 migration_in_progress`.
2. Version check (`X-Client-Version`, section 3) → `400 invalid_request` or
   `426 client_too_old`. The additional check for the OCI-specific endpoints (section 3) is
   made here too, before authentication.
3. Routing → `404 not_found` for an unknown path or an unsupported method on a known path.
4. Body parsing and size → `400 invalid_request`, `413 payload_too_large`. The retired
   `/api/v1` routes of 1.1 skip this step: their body is never read.
5. Authentication → `401 unauthorized`, `503 provider_unavailable`.
6. Role check → `403 forbidden`.
7. Field validation → `400 invalid_request`, `413 payload_too_large`.
8. Grant check and endpoint logic → `400 upload_incomplete`, `403 forbidden`, `404 not_found`,
   `409 …`. A retired `/api/v1` route answers `410 gone` here, after the role check.

On a retired route a malformed or oversized body therefore gives `410`, not `400` or `413`.
On `/api/v2` the body is parsed before authentication, as on every other route.

### 1.5 Installation variables

These Worker variables (see the spec, "Deployment, configuration and updates") change what
the contract allows:

| Variable                      | Default                                        | Effect                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_URL`                  | the request's origin                           | base of every URL in responses (`url` fields, `aud` of `gh` tokens)                                                                                                                                                                                                                                                                                       |
| `ECOSYSTEMS`                  | `composer,npm,cargo,generic,nuget,swift,maven` | enabled ecosystems (`oci` joins the default when the module is released, section 14); a disabled one is treated as unknown: `<eco>` paths answer `404 not_found`, `eco` in `init` is `400 invalid_request`, listings omit it and every path of its read protocol (e.g. `/generic/…`, `/nuget/…`, `/swift/…`, `/maven/…`, `/v2/…`) answers `404 not_found` |
| `MAX_UPLOAD_BYTES`            | `536870912` (512 MiB)                          | largest `size` of each file in `init`                                                                                                                                                                                                                                                                                                                     |
| `APPEND_WINDOW_HOURS`         | `24`                                           | how long after `published` files may still be appended to a version (6.4.1)                                                                                                                                                                                                                                                                               |
| `MAX_PUBLISH_SCOPES`          | `20`                                           | most `scopes` a publish login (2.6, 6.20) can name; 1 to 100, anything else means the default                                                                                                                                                                                                                                                             |
| `OCI_UNTAGGED_RETENTION_DAYS` | unset (off)                                    | a whole number from 1 to 36500, anything else means off; when set, the hourly cron prunes untagged `oci` versions at least this many days old, and it is the default `olderThanDays` of `prune` (6.34)                                                                                                                                                    |
| `TOKEN_PREFIX`                | empty                                          | optional token prefix (2.1)                                                                                                                                                                                                                                                                                                                               |
| `SESSION_SECRET`              | none (a secret)                                | HMAC key of the panel session cookie (2.3); while it is unset, a panel login answers `500 internal_error` naming the setting; rotating it invalidates every session                                                                                                                                                                                       |

## 2. Authentication

### 2.1 Token format

```text
[<TOKEN_PREFIX>][<source>.]<project>:[<type>.]<secret>
```

- `source` (optional): an identifier of an external credential provider configured in
  `AUTH_PROVIDERS`. Absent means the credential is stored in the Worker's KV. In `v1` only KV
  credentials are implemented; a token naming a source answers `401 unauthorized` until
  providers are implemented. When they are, an unreachable provider answers
  `503 provider_unavailable` for tokens of that source.
- `project`: slug `[a-z0-9][a-z0-9-]{1,62}`, or the reserved login `_` (2.5).
- `type` (optional): `key` (default; never written out), `gh` (a GitHub Actions OIDC JWT) or
  `st` (a signed login token, 2.6).
- `secret`: for `key`, 32 base62 characters generated by the Worker (a `key` is never a
  password; an `admin` password stored as a `key` by an older Worker still verifies, see 6.17);
  for `gh`, the whole JWT (it contains
  dots, which is fine: the secret is everything after `<type>.`); for `st`,
  `<base64url payload>.<base64url signature>`.

Parsing:

1. If `TOKEN_PREFIX` is a non-empty string and the token starts with it, strip it.
2. Split at the **first** `:` into login and password. No `:` → `401`.
3. Login: one `.`-separated segment → `project`; two segments → `source.project`; anything
   else → `401`. The login `_` (it fails the slug pattern, so it can never name a project) is
   allowed only alone and only with type `gh`; anything else with `_` → `401`.
4. Password: when it contains a `.` and the part before the first `.` is a known secret type
   (`key`, `gh` or `st`), that part is the type and the rest is the secret; otherwise the type is
   `key` and the whole password is the secret. So a legacy admin password with dots works as
   `admin:my.pass.word`, and `admin:key.my.pass.word` is the same token. (This refines the
   spec's "with a dot, the first segment is the type": an unknown first segment is no longer
   `401` but part of a `key` secret, which then simply fails verification unless it is a
   password.) A `gh` secret must be a compact JWT; a `st` secret must be two base64url
   segments, the second 43 characters long (the login `_` never takes `st`); a `key` secret
   must be non-empty and at most 512 characters.

`TOKEN_PREFIX` (a Worker variable, empty by default) is a fixed string such as `srg_` that the
Worker puts in front of every token it issues, so leaked tokens can be found with grep. When
it is set, tokens are accepted both with and without the prefix, so enabling it does not
invalidate existing tokens. The prefix must contain a character that cannot occur in a source
or project slug (the recommended form ends with `_`).

Examples:

```text
shop-frontend:k7Qx2mN9pLw4vR8sT1bYc3dF6hJ0aZ5e     project shop-frontend, type key
ci-acme-sdk:gh.eyJhbGciOi….eyJpc3Mi….SflKxw…       project ci-acme-sdk, type gh
shop-frontend:st.eyJwcm9qZWN0Ij….Qm9o2dGhpcyBp…    project shop-frontend, type st (2.6)
_:gh.eyJhbGciOi….eyJpc3Mi….SflKxw…                 project resolved from the JWT (2.5)
srg_shop-frontend:k7Qx2mN9pLw4vR8sT1bYc3dF6hJ0aZ5e with TOKEN_PREFIX = "srg_"
```

### 2.2 Accepted `Authorization` forms

| Form           | Header                                         | Normalisation                                                                                                                       |
| -------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Bearer         | `Authorization: Bearer <token>`                | the value after `Bearer ` is the token                                                                                              |
| Basic (token)  | `Authorization: Basic base64(<token>)`         | the decoded string is the token (Basic login = token login, Basic password = token password)                                        |
| Basic (pasted) | `Authorization: Basic base64(<login>:<token>)` | the decoded password contains `:`, so the password is the full token; the Basic login must equal the token's login, otherwise `401` |
| Raw            | `Authorization: <token>`                       | the whole header value is the token                                                                                                 |

The scheme names `Bearer` and `Basic` are case-insensitive. The CLI always uses the Bearer
form. A `gh` token is verified against GitHub's JWKS, with `aud` equal to `PUBLIC_URL`; the
CLI requests the OIDC token with exactly that audience. Its signature is verified on every
request: the Worker caches GitHub's JWKS (in the Cache API, for 24 hours, refetched early when
a token names an unknown key), never the outcome of a verification. Credential records are
cached by each Worker isolate for up to 60 seconds, so a change made elsewhere (a revoked
secret, new grants) takes effect within about a minute, like KV propagation.

### 2.3 Panel sessions

After a successful login (with any form of 2.2, including `_:gh.<jwt>`, which resolves with
the `read` role) the panel sets the cookie `sreg_session` (`HttpOnly; Secure; SameSite=Lax;
Path=/`, 12 hours). The session is not stored on the server: the cookie value is
`<payload>.<signature>`, where the payload is the base64url JSON `{ "project", "exp" }` and the
signature its base64url HMAC-SHA256 under a key derived from the Worker secret
`SESSION_SECRET` and the payload type. The payload also carries `"typ": "sess"`, which the
Worker checks, so a cookie never verifies as a login token (2.6) or the other way round. A
session started with a `login` secret (2.6) additionally carries `"entry"` (the entry's `id`)
and, when that entry has a one-time code, `"totp_at"` (when a code was last verified); it ends
with that entry. The panel signs in with the login and password of a `login` secret (the
default on the login page; any credential, an admin too; a `login` limited to `publish` does
not open the panel of a credential that can also read) in two steps when the entry
has a one-time code: the password, then the code (2.6). A token can still be pasted instead
(`Token` on the login page). Cookies without `"typ"` (written by Worker versions before login secrets)
are not accepted, so deploying this version signs every panel user out once. The Worker
verifies the signature (in constant time) and `exp` on every request, and the credential must
still exist and have an active auth entry. Logging out clears the cookie; a copied cookie
stays valid until `exp`, and changing `SESSION_SECRET` ends every session. Without
`SESSION_SECRET` the panel login answers `500` naming the missing setting, while
`Authorization` tokens keep working.

The panel calls the same endpoints authenticated by its session cookie instead of an
`Authorization` header. When both are present, `Authorization` wins. A cookie-authenticated
`POST`, `PUT`, `PATCH` or `DELETE` must carry a non-empty `X-Requested-With` header, otherwise it is
rejected with `403 forbidden` (CSRF protection). Requests authenticated with `Authorization`
do not need that header. The CLI never uses cookies.

### 2.4 Credential roles

A credential has one or more roles: any non-empty combination of `read`, `publish`, `yank`,
`delete` and `admin`. `read`, `publish`, `yank` and `delete` each have their own list of grants;
`admin` has none of its own. Every secret (an auth entry) has a `scope`, the roles it may use,
a non-empty subset of the credential's roles. A request uses the roles of the credential
within the scope of the secret that authenticated it:

| Role      | May call                                                                                                                                                                                                                   |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read`    | `whoami`, package listing and generic feed (filtered by its `read` grants)                                                                                                                                                 |
| `publish` | `whoami`, `publish/init`, `publish/commit` (within its `publish` grants); for `oci` also the tag endpoints (6.31, 6.32)                                                                                                    |
| `yank`    | `whoami`, package listing (filtered by its `yank` grants), `yank` and `unyank` of the versions its `yank` grants cover                                                                                                     |
| `delete`  | `whoami`, package listing (filtered by its `delete` grants), `delete` of the versions its `delete` grants cover; a whole package only with a grant for all versions (`versions: *`); `prune` of an `oci` repository (6.34) |
| `admin`   | `whoami`, package listing and generic feed (unfiltered), package administration (yank, unyank and delete anywhere, reindex, and for `oci` `gc` and `prune`), credentials                                                   |

`yank` and `delete` let an account clean up packages without being an administrator: they
reach none of the credential, reindex or bucket routes, cannot install or publish, and their
package listing never has `dependencies`. An `admin` may yank, unyank and delete anywhere, whatever the
grants say. A `yank`/`delete` secret is a `key`, a `gh` entry (for a job that yanks, see 2.5) or a
`login` (2.6). A `login` that has a `yank` or `delete` role in its scope signs in to the panel: a
session started with it carries those roles (never `publish`), so the panel's "Yank" (or "Unyank") and
"Delete" buttons, which call this API, work within the grants. Without `read` the panel shows
only the packages the grants cover, their versions with those buttons and "Delete package"
(with a grant for all versions), and no version pages, downloads, configuration or `/admin/*`.

A login token approved for a yank, unyank or delete (2.6) carries the `admin` role when the
approving login holds `admin`; otherwise it carries the `yank` role (for a yank or an unyank) or
the `delete` role (for a delete). It holds only the operations it names: it may call `whoami`
and those yank, unyank and delete routes and nothing else (the table above does not apply to
it).

Any role may hold `key` and `gh` entries; a `publish` credential usually has `gh` entries and
may also have `key` entries (for publishing from outside GitHub Actions). Any credential may also
hold `login` entries for people (2.6). A credential that holds `admin` together with `read` or
`publish` is one identity whose secrets are told apart by their `scope`: a `key` scoped to
`read` reads with the `read` grants and cannot call the administrative API, while a `login`
scoped to `admin` signs in to the panel. A secret never gains a role: adding
a role to a credential leaves its existing secrets with the roles they had, so a `key`
committed to a consumer's repository cannot start publishing. When a credential holds both
roles, a new secret must say which it may use (`scope`, 6.17); a `login` is limited the same
way, and a login token carries only the role it was approved for (2.6). A cookie session (2.3)
never carries `publish`.

A `read` credential with `include_public: true` (6.13, 6.15) reads with its own `read` grants
plus the public grants (6.24) and those of every public repository (6.26), as stored: on the native read protocols (sections 8–12 and 14) and in
the package listings (6.6, 6.7). It applies only when the authenticating secret's scope includes
`read`; it changes nothing for `admin` (which sees everything), for the listings of `yank` and
`delete` and for login tokens limited to `scopes` or `ops`. `whoami` reports the flag (6.3);
it and the credentials API show only the credential's own grants. Without the `read` role the
flag has no effect and is always `false`. Requests under
`/public/…` (section 13) are never authenticated.

Credential records are cached in the Worker isolate for 60 seconds. A deleted credential, an
expired or removed secret and changed grants can therefore keep working for up to 60 seconds
on a warm isolate, in addition to KV propagation (up to about 60 seconds).

`GET /api/v1/version` requires no credential. A missing, malformed, unknown, expired or
otherwise invalid credential answers `401 unauthorized` with
`WWW-Authenticate: Bearer realm="serverless-registry"` (the OCI registry under `/v2/` is the exception: its challenge is Basic only, 14.1). A valid credential or secret without the role the endpoint needs,
or without a grant for the requested package and version, answers `403 forbidden`.

### 2.5 `gh` entries and the `_` login

A `gh` auth entry matches the claims of a GitHub Actions OIDC JWT. The kernel always checks
`iss` (`https://token.actions.githubusercontent.com`), `aud` (= `PUBLIC_URL`), `exp` and `nbf`
itself; an entry then matches when every field it sets matches (an absent or `null` optional
field means "any"):

| Field                 | Claim                 | Match                                                                                                                        |
| --------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `repository`          | `repository`          | required; `owner/repo` (equal, case-insensitively) or `owner/*` (any repository of that owner)                               |
| `repository_id`       | `repository_id`       | equal (a string of digits)                                                                                                   |
| `repository_owner_id` | `repository_owner_id` | equal (a string of digits)                                                                                                   |
| `ref`                 | `ref`                 | glob over the full ref, `*` matches any characters (including `/`): `refs/heads/main`, `refs/tags/v*`                        |
| `workflow`            | `workflow_ref`        | equal to the claim after stripping the leading `owner/repo/` and the trailing `@<ref>`, e.g. `.github/workflows/release.yml` |
| `environment`         | `environment`         | equal                                                                                                                        |
| `expires`             | –                     | the entry is active while `expires` is `null` or in the future                                                               |

Pinning on first use: every `gh` entry also has `pin_on_first_use` (boolean, stored
explicitly, default `true`). When a token matches an entry with `pin_on_first_use: true` that
has no `repository_id` (only for an exact `owner/repo` entry) or no `repository_owner_id`
(any entry), the Worker writes the token's `repository_id` and `repository_owner_id` claims
into the entry before answering, and from then on they must match like any other set field.
So an entry created by name stops matching a repository (or owner) that is deleted and
re-created under the same name. An `owner/*` entry pins only the owner id. Ids that are
already set are never changed, an entry with `pin_on_first_use: false` is never changed, and
a token without the id claims pins nothing. The write updates the stored credential like an
admin edit; concurrent first requests write the same values.

With `<project>:gh.<jwt>` the credential `<project>` must have a matching active `gh` entry.
With the reserved login, `_:gh.<jwt>`, the Worker resolves the project from the JWT:

1. Verify the JWT as above (failure → `401 unauthorized`).
2. Read the `repository` claim and look up the KV keys `gh-repo:<owner/repo>` and
   `gh-repo:<owner>/*`, both lower-cased (GitHub names are case-insensitive). Each value is a
   JSON array of project names; the union is the list of candidates.
3. Load every candidate's record and keep the ones with a matching active `gh` entry.
4. Keep only the credentials that hold the role the request needs, through a matching entry
   whose `scope` includes it: `publish` for `/api/v1/publish/*` and the `oci` tag endpoints (6.31, 6.32), `admin` for the routes that
   need the `admin` role alone (reindex of packages, credentials and their secrets, the GitHub
   repository lookup, bucket accept and the public grants), `admin` or `yank` for a yank or an unyank, and
   `admin` or `delete`
   for a delete (the credential's `yank` / `delete` grants are then checked as for a key),
   `read` for every other
   authenticated route (including `whoami`, the package listing, the generic and NuGet feeds
   and a panel login). So `sreg yank --oidc`, `sreg unyank --oidc` and `sreg delete --oidc` need no `--project`
   when exactly one credential with the `admin` (or `yank` / `delete`) role has a matching `gh`
   entry; `<project>:gh.<jwt>` works for an `admin`-, `yank`- or `delete`-scoped `gh` entry on
   the same routes.
5. Exactly one left → that is the identity. None → `401 unauthorized`. More than one →
   `401 unauthorized` with the message
   "more than one project matches this token; use <project>:gh.<jwt>".

The resolved name is what `whoami` returns as `project` and what manifests record as
`publishedBy`; `_` never appears there. A panel login with `_` resolves the same way, with
the `read` role. Only KV credentials take part (a provider source cannot be combined with `_`).

The `gh-repo:<owner/repo>` index (and `gh-repo:<owner>/*` for owner globs) is maintained by
every credential write in the API and the panel (create, replace grants, add or expire a
secret, delete) and is rebuilt by data migration 2.

### 2.6 `login` entries and browser login

A `login` auth entry is a password and, optionally, a time-based one-time code (TOTP, RFC 6238:
HMAC-SHA1, 30-second steps, 6 digits, one step of drift either way). It is never sent as a
token. A person uses it to sign in to the panel (any credential, an `admin` too) and
to approve one operation in a browser, and the client then receives a short-lived **login
token** (`type` `st`, 2.1) for the credential the entry belongs to. The token carries one
role and the grants of that role: a pull login issues a `read` token and a publish login a
`publish` token, and the credential must hold that role with the `login`'s `scope` including it
(a credential with both roles can issue both kinds; a `login` scoped to `read` only issues pull
tokens). A yank, unyank or delete login issues a token limited to the operations it names: an `admin`
token (a credential with the `admin` role and a `login` whose scope includes `admin`) or, for
a credential without `admin`, a `yank` / `delete` token (the credential holds that role, the
`login`'s scope includes it, and its grants of that role cover **every** operation, 5.1). A
`login` whose scope has no `read` or `publish` (an `admin`, `yank` or `delete` login) approves
yank, unyank and delete logins; it never issues a pull, a publish or a general administration token
(the approval page of those does not accept it). A `yank` or `delete` only `login` signs in
to the panel (2.4).

The flow (the CLI does it for `sreg login`, `sreg auth <ecosystem> --login`, `sreg generic get
--login`, `sreg <ecosystem> publish --login`, `sreg yank --login`, `sreg unyank --login`, `sreg delete --login` and `sreg login --unyank`):

1. The client calls `POST /api/v1/auth/sessions` (6.20) with what it needs: a pull, a
   publish of named package versions, or a yank, unyank or delete of named versions or packages. It receives a signed session id, the page to open and a
   poll token. **Nothing is stored**, so anonymous callers cannot use up KV writes.
2. The person opens `<PUBLIC_URL>/authorize/<session>`. The page shows the request. Without a
   login session the person signs in in up to two steps. **Step 1** is the project name and the
   password. A wrong project and a wrong password give the same answer. When the password is
   right and the entry has no one-time code, the browser gets its session. When it has one,
   the Worker sets the short-lived cookie `sreg_pending` and the page asks for the code
   (**step 2**); the password is not carried over. The cookie is a signed value
   (`typ` `pending`, so it is neither a session nor a token) holding `{ project, entry, ctx,
exp }`, valid 5 minutes, `HttpOnly; Secure; SameSite=Lax`, limited to the path of the step
   (`/authorize/` here, `/login` for the panel) and tied to this login request (`ctx` is its
   nonce, `panel` for the panel login); nothing reads it but the code step, and it opens no
   page and no API. A right code starts the session (with `totp_at`) and clears the cookie; a
   wrong code keeps the cookie, so the person can try again within the 5 minutes. A
   one-time code is accepted once (`last_step` is stored with the entry). The panel login
   (`POST /login`, then `GET`/`POST /login/code`) works the same way.
3. With a login session the page asks only for approval. A **publish** is shown with every
   package version and is approved only when the credential has the `publish` role (within the
   login's scope) and its `publish` grants allow **each** of them (5.1); otherwise the page lists the versions that are not
   allowed and offers no approval. The same checks run again on the approval request. When
   the entry has a one-time code, a publish also needs one verified within the last 15
   minutes in this browser session; if not, the page asks for a new one first. A **pull** has
   a checkbox "extended validity". A **yank**, **unyank** or **delete** is shown with every package
   version (a delete may be a whole package, shown as such, with a warning that deleting
   cannot be undone) and is approved only when the credential has the `admin` role (within the
   login's scope), or the `yank` (for a yank or an unyank) / `delete` (for a delete) role and grants of that
   role that cover **each** version (a whole package needs a grant with `versions: *`);
   otherwise the page offers no approval. The same checks run again on the approval request.
   It needs the same fresh one-time code as a publish. The sign-in on this page accepts a login
   with only `admin`, `yank` or `delete` for a yank, unyank or delete, and not for a pull or a publish.
4. On approval the Worker issues the token and stores it at `login-session:<nonce>` for the
   rest of the session's life (at most 10 minutes). The client polls `POST
/api/v1/auth/sessions/poll` (6.21) until it receives the token, which is then deleted.

A pull token lasts 1 hour, or `LOGIN_TOKEN_EXTENDED_TTL_HOURS` (default 24) when extended
validity was ticked; a publish token and an admin token (yank, unyank, delete) last 15 minutes. A publish token carries `scopes`, the
approved `{ eco, package, version }` list (at most `MAX_PUBLISH_SCOPES`, default 20): `publish/init` and `publish/commit`
answer `403 forbidden` for anything else, and `whoami` (6.3) returns the scopes. For `oci` the
same scopes authorise the manual tags of a publish and the tag endpoints (6.31, 6.32): a tag
that already points at a version needs that version in the scopes as well as the new target,
so the CLI asks for the approval of both.

An admin token carries `ops`, the approved operations, `{ "op": "yank" | "unyank" | "delete", "eco",
"package", "version"? }` (at most `MAX_PUBLISH_SCOPES`); `version` is absent for the deletion
of a whole package. It carries the `admin` role when the approving login holds it, otherwise
the `yank` and/or `delete` role its operations need (`yank` for an unyank), and may call only:
`POST /api/v1/packages/<eco>/<name>/<version>/yank` for a version in a `yank` operation,
`POST /api/v1/packages/<eco>/<name>/<version>/unyank` for a version in an `unyank` operation,
`DELETE /api/v1/packages/<eco>/<name>/<version>` for a version in a `delete` operation,
`DELETE /api/v1/packages/<eco>/<name>` for a `delete` operation without `version`, and `GET
/api/v1/whoami`. Names and versions are compared in their stored form (1.3). An operation
that was not approved is `403 forbidden` ("This login token was not approved for this
operation."), every other route is `403 forbidden` ("This login token may not perform this
operation."): the package listing, `reindex`, credentials, secrets, the GitHub lookup, bucket
accept, the public grants and publishing, and so are the native protocol routes and the panel
login. A delete of
a whole package does not approve deleting one of its versions, nor the other way round. A yank does not approve an unyank, and an unyank does not approve a yank.
A login token with the `yank` or `delete` role is checked on every request against the
credential's current grants of that role (an unyank against the `yank` grants), like a key; an operation they no longer cover is
`403 forbidden` (for example "This credential's yank grants do not cover this version."), so
narrowing the grants after an approval takes effect within the cache time of 2.4. A token
carrying `admin` needs no grants.

The token is `<project>:st.<payload>.<signature>`; the payload is base64url JSON
`{ "typ": "st", "project", "entry", "exp", "scopes"?, "ops"? }` and the signature its HMAC-SHA256 under
a key derived from `SESSION_SECRET` and `"st"`. Nothing is stored per token. On every request
the Worker verifies the signature, `typ`, `exp` and `project`, that the credential holds the
token's role (`read` for a pull token, `publish` when `scopes` are present, and `admin` or the
`yank` and/or `delete` role its operations need when `ops` are present; a token never has both),
and that the `login` entry named by
`entry` still exists and is active and its scope includes the role: expiring or removing the entry, deleting the credential or
changing `SESSION_SECRET` ends every token it issued (within the cache time of 2.4).

The one-time code's shared secret has to be recoverable, so it is stored AES-GCM encrypted
under a key derived from `SESSION_SECRET`; changing `SESSION_SECRET` makes such an entry
unusable and it has to be replaced. Passwords are stored as `pbkdf2-sha256$<iterations>$<salt
base64>$<hash base64>` with a random 16-byte salt and 10 000 PBKDF2-SHA256 iterations, which
costs about 5 ms of CPU per verification in the Workers runtime and so stays within the free
plan's 10 ms per request; verification uses the iteration count stored with each hash.

There is no rate limiting in `v1`: the only protection against guessing a password or code is
the cost of PBKDF2 and the one-time code itself. Operators should add a rate limiting rule for
`/authorize/*` at the edge (see the deployment guide).

## 3. Client version negotiation

- The CLI sends `X-Client-Version: <semver>` (its own version, e.g. `0.3.1`) on every
  request. Browsers and other clients may omit it; then no check is made.
- Every `/api/v1` and `/api/v2` response, including errors and `404`s, carries
  `X-Min-Client-Version: <semver>`, the oldest CLI version this Worker supports.
- If `X-Client-Version` is present and lower than the minimum (semver precedence, so
  `0.2.0-beta.1` < `0.2.0`), the Worker answers `426 Upgrade Required` with error
  `client_too_old`, before authentication. The check is the same on `/api/v2`. A value that is not a valid semver version answers
  `400 invalid_request`.
- `GET /api/v1/version` is exempt from the check so that old clients can always discover the
  requirement.
- **A rule per ecosystem for `oci`.** Clients released before the first `sreg` with OCI support
  read `eco` as a closed list and fail on a value they do not know. The Worker therefore does
  not raise `X-Min-Client-Version` for the OCI module (that would also lock those clients out
  of installations that have `oci` disabled). Instead, when `X-Client-Version` is present and
  lower than that first OCI-capable release:
  - every list-shaped response leaves out its `oci` entries: the grants in `whoami` (6.3:
    `grants` and every list of `access`), the packages of `GET /api/v1/packages` (6.6), and
    the grants and migration issues of the credential and public-access views of `/api/v2`
    (6.12 to 6.16, 6.24 to 6.30);
  - the OCI-specific endpoints answer `426 client_too_old`, with a message that names the
    release that is needed: `publish/init` with `eco: "oci"` and the `commit` of such an
    upload, every path under `/api/v1/packages/oci/` (6.7 to 6.11, 6.31 to 6.34).
  - a write that replaces a list from which entries were left out answers
    `426 client_too_old` as well, and changes nothing: an update of a credential or of the
    public-access rules (`/api/v2`, 6.12 to 6.16, 6.24 to 6.30) whose stored grants include an
    `oci` grant, and the removal of all public grants (6.25.1). Such a client never saw those grants, so writing its list back would delete
    them silently. A credential or a public repository can be deleted by its name. Credentials and rules without `oci` grants are written as before.

  `X-Min-Client-Version` and `minClientVersion` (6.2) keep reporting the general minimum. A
  request without `X-Client-Version` (a browser, the panel, a script) is never filtered. The
  read protocol under `/v2/` (section 14) is used by OCI clients, not by `sreg`, and is not
  subject to this rule.

- The CLI should also compare its own version with `X-Min-Client-Version` on successful
  responses and may warn when it is close to the minimum. On `426` it prints a message with a
  link to the latest release and exits with code `3`.

## 4. Errors

Every non-2xx response has this body:

```json
{ "error": "<snake_case_code>", "message": "<human-readable text>" }
```

`error` is stable and meant for programs; `message` is for humans and may change. Messages
never contain secrets (tokens, hashes, presigned URLs). Clients must treat an unknown `error`
value according to its HTTP status. A few codes add fields after these two. `ambiguous` (8.7)
and `bucket_mismatch` (`reason`) keep them flat, next to `error` and `message`, as in 0.5.0.
`gone` and `invalid_request` for an invalid grant nest theirs under one `details` object
(1.1, and below). Clients ignore fields they do not know.

| Code                     | Status | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------ | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_request`        | 400    | Malformed JSON, missing or invalid field, malformed header, grant `versions` that cannot be parsed (5.1.4), and similar.                                                                                                                                                                                                                                                                                                                                  |
| `upload_incomplete`      | 400    | On `commit`: at least one declared file is missing from staging, or for `oci` from the repository (its `PUT` never completed).                                                                                                                                                                                                                                                                                                                            |
| `unauthorized`           | 401    | No credential, or the credential could not be verified (unknown project, wrong secret, expired, bad JWT).                                                                                                                                                                                                                                                                                                                                                 |
| `forbidden`              | 403    | Valid credential, but without the role, no matching grant, missing `X-Requested-With`, or a protected operation.                                                                                                                                                                                                                                                                                                                                          |
| `not_found`              | 404    | Unknown path or method, unknown or disabled ecosystem, unknown package, version, file, credential, auth entry or `uploadId`.                                                                                                                                                                                                                                                                                                                              |
| `tag_conflict`           | 409    | `oci`: a manual tag cannot be assigned, because its name is the name of a version of the repository or `digest` is not the root digest of the target version (6.31); or a version cannot be published, because its name is a manual tag of the repository (6.4, 6.5).                                                                                                                                                                                     |
| `upload_stale`           | 409    | `oci`, on `commit`: an object the upload references was removed, or marked for removal, by garbage collection, `init` was more than 23 hours ago, or the repository was deleted or recovered since. Nothing is published; retryable: start again from `init` (6.5, 7.3).                                                                                                                                                                                  |
| `referrer_limit`         | 409    | `oci`: the subject of the referrer being published already has the maximum number of referrers (16); the message names the limit (6.4, 6.5).                                                                                                                                                                                                                                                                                                              |
| `version_exists`         | 409    | The version is already published (on `init` without `append`, and on `commit`).                                                                                                                                                                                                                                                                                                                                                                           |
| `version_closed`         | 409    | `append` to a version whose append window (`APPEND_WINDOW_HOURS`) has passed, or that is yanked.                                                                                                                                                                                                                                                                                                                                                          |
| `file_exists`            | 409    | `append` with a file name that already exists in the version.                                                                                                                                                                                                                                                                                                                                                                                             |
| `upload_mismatch`        | 409    | On `commit`: the size or SHA-256 of a staged file differs from the `init` declaration.                                                                                                                                                                                                                                                                                                                                                                    |
| `artifact_mismatch`      | 409    | On digest backfill: the stored artifact differs from its declared size or SHA-256.                                                                                                                                                                                                                                                                                                                                                                        |
| `version_changed`        | 409    | The publication or file declaration changed while backfill was computing digests; retry.                                                                                                                                                                                                                                                                                                                                                                  |
| `credential_exists`      | 409    | `POST /api/v2/credentials` for a project that already exists.                                                                                                                                                                                                                                                                                                                                                                                             |
| `ambiguous`              | 409    | Generic label-selected download (8.7): more than one file matches; the body also lists `version` and the candidate `files`.                                                                                                                                                                                                                                                                                                                               |
| `gone`                   | 410    | The operation moved to `/api/v2` (1.1). `details.replacement` is the path to use; the message names the moved operation (the default is "This operation has moved to a newer API version."). Not related to yanked Swift releases (10).                                                                                                                                                                                                                   |
| `payload_too_large`      | 413    | Request body over 4 MiB, or the `size` of a file in `init` above `MAX_UPLOAD_BYTES`.                                                                                                                                                                                                                                                                                                                                                                      |
| `client_too_old`         | 426    | `X-Client-Version` is lower than `X-Min-Client-Version`, or lower than the first release with OCI support on an OCI-specific endpoint (section 3).                                                                                                                                                                                                                                                                                                        |
| `rate_limited`           | 429    | Emitted only for `oci`: the state document of the repository is being written too often (R2 accepts about one write per second to a key), on `commit` (6.5) and on every other change of a repository (6.8 to 6.10, 6.31 to 6.33); or the repository is being deleted, which blocks `init` and every change until its objects are removed (6.10). Not emitted elsewhere in `v1`. Wait for `Retry-After` seconds (default 10) and repeat the same request. |
| `internal_error`         | 500    | Unexpected failure in the Worker.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `provider_unavailable`   | 503    | The external credential provider of the token's source did not answer. Never falls back to no auth.                                                                                                                                                                                                                                                                                                                                                       |
| `repository_unavailable` | 503    | `oci`: the repository has version manifests but its state document is missing, for example after a restore from an incomplete backup. Nothing of it is served or changed until an administrator runs `reindex` (6.11).                                                                                                                                                                                                                                    |
| `bucket_mismatch`        | 503    | The R2 bucket is not the one this installation used before (6.23). The body also has `reason`: `empty` or `other`.                                                                                                                                                                                                                                                                                                                                        |
| `migration_in_progress`  | 503    | A data migration is running or another isolate holds the migration lock (since 0.6.0 only migrations 1 to 3 of an installation from before 0.5.0, and migration 6, take time). Has `Retry-After: 5`; retry later. Default message: "The registry is migrating its data; try again in a moment."                                                                                                                                                           |

To avoid leaking the existence of packages, a `read` credential asking for a package it has
no grant for receives `404 not_found`, not `403`.

**Invalid grants.** A grant in a credential or public-access request whose `versions` is not
valid rejects the whole request with `400 invalid_request`. The message names the grant and
the clause (5.1.4) and the body adds the fields of the failure:

```json
{
  "error": "invalid_request",
  "message": "`read` grant 2 (`npm:@acme/sdk`): Grant `versions` is invalid: clause 1 `^1.2`: native `^`/`~` ranges are not supported. Example: `>=1.2.0 <2.0.0`.",
  "details": {
    "role": "read",
    "grant": 2,
    "clause": 1,
    "reason": "native `^`/`~` ranges are not supported",
    "example": ">=1.2.0 <2.0.0"
  }
}
```

`role` is the role of the list the grant is in (for public access and public repositories it
is `read`), and `grant` is the 1-based position in that list. `clause` and `example` are
`null` when they do not apply, for instance for an expression that is too long. The message
always starts with the role in backticks, `` `read` grant 2 (`npm:@acme/sdk`): ``; the one
exception is the flat `grants` list of an admin credential (6.13, 6.15), which has no role: the
message then starts with ``Grant 2 (`npm:@acme/sdk`): `` and `details` has no `role`.

**Migration gate.** While the data migrations of an upgrade are not finished, or another isolate
holds the migration lock (deployment guide, "Updating"; the upgrade to 0.6.0 needs no conversion
run, see 5.4), the Worker answers every request with
`503 migration_in_progress` and the header `Retry-After: 5`, the native protocols and the panel
included (a non-JSON client gets the status); API responses also carry `X-Min-Client-Version`.
`/api/v2` and the retired `/api/v1` paths are not exempt. The exempt requests are exactly:

- `GET /api/v1/version` (the API has no `HEAD` routes, so a `HEAD` there is the usual
  `404 not_found`);
- `POST /api/v1/bucket/accept` (6.23) and `POST /admin/bucket/accept`, the panel's equivalent;
- `POST /logout`;
- `POST /login`, `GET` and `POST /login/code` (the one-time-code step of sign-in), only while
  a bucket problem exists (no migration runs then; otherwise a sign-in could change
  credentials while the registry is half-migrated);
- `GET /` and `GET /admin/packages`, only while a bucket problem exists (they show the bucket
  banner);
- `GET` and `HEAD` of a single-segment static file (`/app.css`, `/favicon.svg`, …), also on a
  public repository's host.

While the bucket has a problem no migration runs, and the routes that use the bucket answer
`bucket_mismatch` first (1.4). The condition is temporary: retry. A migration that really
fails (for example the KV write quota is used up) is `500 internal_error` ("Data migration
failed; try again later.") for every request that is not exempt, not this code; the exempt
requests are still served, and a later request retries the migration.

## 5. Common types

Written as TypeScript for precision; `?` marks an optional field, `| null` a field that is
always present but may be `null`.

```ts
type Eco = "composer" | "npm" | "cargo" | "generic" | "nuget" | "swift" | "maven" | "oci";
type Kind = "read" | "publish" | "yank" | "delete" | "admin"; // a role of a credential
type Role = "read" | "publish" | "yank" | "delete"; // the roles that carry grants

interface Grant {
  eco: Eco;
  package: string; // exact name or a pattern with a trailing "*" (see 5.1; oci also "acme/**")
  versions: string; // version expression in the shared grant syntax (5.1.1), "*" = all
  transitive?: boolean; // default true; only meaningful in "read" grants (see 5.3)
  dependency?: boolean; // default false, stored only when true; "read" and public grants (see 5.1)
}

interface KeyAuthEntry {
  id: string; // 12 lower-case hex chars: the prefix of the secret's SHA-256
  type: "key";
  scope: Kind[]; // the roles this secret may use, within the credential's roles
  created: string; // RFC 3339
  expires: string | null; // RFC 3339; null = never
  description: string | null; // a note, at most 200 characters; editable (6.22)
}

interface GhAuthEntry {
  id: string; // 12 lower-case hex chars, opaque and stable
  type: "gh";
  scope: Kind[]; // the roles this secret may use, within the credential's roles
  repository: string; // "owner/repo" or "owner/*" (2.5)
  repository_id: string | null; // digits; null = any
  repository_owner_id: string | null; // digits; null = any
  ref: string | null; // glob over the full ref, e.g. "refs/tags/v*"; null = any ref
  workflow: string | null; // workflow file path, e.g. ".github/workflows/release.yml"; null = any
  environment: string | null; // GitHub Actions environment; null = any
  pin_on_first_use: boolean; // fill in missing ids from the first matching token (2.5)
  created: string;
  expires: string | null;
  description: string | null; // a note, at most 200 characters; editable (6.22)
}

interface LoginAuthEntry {
  id: string; // 12 lower-case hex chars, opaque and stable (6.1)
  type: "login";
  totp: boolean; // whether a one-time code is required besides the password
  created: string;
  expires: string | null;
  description: string | null; // a note, at most 200 characters; editable (6.22)
}

type AuthEntry = KeyAuthEntry | GhAuthEntry | LoginAuthEntry;

interface Credential {
  project: string; // local slug
  roles: Kind[]; // a non-empty subset of ["read", "publish", "yank", "delete", "admin"]
  auth: AuthEntry[]; // includes expired entries until the hourly cron removes them
  read_grants: Grant[]; // [] without the "read" role
  publish_grants: Grant[]; // [] without the "publish" role
  yank_grants: Grant[]; // [] without the "yank" role
  delete_grants: Grant[]; // [] without the "delete" role
  include_public: boolean; // read with the public grants too (2.4); false without the "read" role
  group_display: GroupDisplay; // the package groups its list in the panel shows; default "full", "off" without the "read" role
  migrationIssues: MigrationIssue[]; // /api/v2 views only; always present, [] when there is none (5.4)
  /** Deprecated, kept for clients written before roles: "admin" when the credential holds it, else "read", "publish", "yank" or "delete" (in that order). */
  kind: Kind;
  /** Deprecated: the grants of `kind` ([] for "admin"). */
  grants: Grant[];
}

type GrantRole = "read" | "publish" | "yank" | "delete";

interface MigrationIssue {
  id: string; // stable within its credential or public container, e.g. "read-3"; treat as opaque (5.4)
  role: GrantRole; // the role list the grant was in; "read" for the public grants
  status: "narrowed" | "unsupported";
  original: Grant; // the 0.5.0 grant exactly as stored (native `versions`)
  result: Grant | null; // the active grant that replaced it ("narrowed"); null = inactive ("unsupported")
  reason: string; // English, why the grant was narrowed or could not be converted
}

interface PackageFile {
  name: string; // unique within the version
  size: number;
  sha256: string;
  digests?: Record<string, string>; // extra digests computed at commit or admin backfill (6.5, 6.11.1), hex
  role?: string; // per ecosystem (6.4), e.g. "archive", "symbols", "manifest", "pom", "config", "layer"; absent for generic
  labels?: Record<string, string>; // generic: always present ({} when none); absent elsewhere
}

interface PackageVersion {
  version: string;
  published: string; // RFC 3339, the first publish of the version (appends do not change it)
  yanked: boolean;
  files: PackageFile[]; // in upload order; appended files come last. oci: in a list only the root manifest (6.6)
  oci?: OciVersion; // oci only, always present there (6.6)
}

interface OciVersion {
  digest: string; // root digest, "sha256:<hex>"
  mediaType: string; // media type of the root manifest
  kind: "image" | "untagged" | "referrer"; // spec, "OCI module"
  tags: string[]; // the automatic and manual tags that resolve to this version for the caller, sorted
}

// Stored at <eco>/pkg/<name>/<version>/manifest.json (oci: <version>/<generation>.json, with the
// object of every file; spec, "OCI module"); no endpoint returns it as a whole.
interface Manifest {
  eco: Eco;
  name: string; // decoded, e.g. "@acme/sdk"; nuget and swift: lower case (the casing as published is kept too)
  version: string; // nuget: normalised (5.2)
  files: PackageFile[]; // non-empty, unique names
  published: string; // RFC 3339
  publishedBy: string; // [<source>.]<project> of the credential that published it
  yanked: boolean;
  native: Record<string, unknown>; // the init `manifest` as normalised by the adapter (generic: `meta`)
}

interface Package {
  eco: Eco;
  name: string; // decoded, e.g. "@acme/sdk"
  versions: PackageVersion[]; // sorted by version precedence, highest first
  dependencies?: PackageDependency[]; // kind "read" only, see 6.6
}

interface PackageDependency {
  name: string; // a package this grant opens transitively (5.3)
  constraints: string[]; // the declared constraints that lead to it, distinct, as written (maven: see 5.3)
  versions: string[]; // the concrete versions opened, highest first
}

interface PublicAccess {
  grants: Grant[]; // the public grants (6.24); [] = public access is off
  dependencies: PublicDependency[]; // what the public versions depend on (6.24)
  migrationIssues: MigrationIssue[]; // /api/v2 only (5.4)
  group_display: GroupDisplay; // the package groups the default public registry shows; default "off"
}

// How much of the panel's package groups a list of packages shows (spec, "Package groups"):
// none, the whole tree, or the tree without the levels that say nothing.
type GroupDisplay = "off" | "full" | "simplified";

interface PublicDependency {
  eco: Eco;
  name: string; // stored name (nuget, swift: lower case) of a package a public version depends on, directly or not
  constraints: string[]; // the declared constraints that lead to it, distinct, as written: native syntax (maven: see 5.3)
  versions: string[]; // the versions those constraints admit, highest first; never empty
  missing: string[]; // the subset anonymous clients cannot reach yet, highest first; [] = all public
  requiredBy: string[]; // the public packages whose public versions lead to it, directly or not, sorted
}
```

The stored KV record (see spec) keeps the full secret hash in `hash`; the API never returns
it and exposes `id` instead. An auth entry is active when `expires` is `null` or in the
future.

The version manifest is the durable data contract (see spec); package listings (6.6–6.8) and
the generic feed (section 8) are derived from it. Clients must treat an absent `labels` like
`{}`.

### 5.1 Grants

- `eco`: one of the eight ecosystems. A grant may name an ecosystem that is disabled in
  `ECOSYSTEMS`; it takes effect once the ecosystem is enabled.
- `package`: an exact package name, or a pattern whose only `*` is its last character
  (`acme/*`, `@acme/*`, `acme-*`), without whitespace and at most 214 characters. `*` matches
  any sequence of characters that does not contain `/`. The pattern `*` alone matches every
  package of the ecosystem. For npm, composer, nuget and swift, package names and patterns are
  compared case-insensitively.
- Maven coordinates are case-sensitive. `com.acme:*` covers every artifact in exactly
  `com.acme`. Maven also accepts one two-wildcard pattern, `<groupId>.*:*`, with a literal
  group ID (6.4). It covers all artifacts in descendant groups at any depth. For example,
  `com.acme.*:*` matches `com.acme.tools:sdk` and `com.acme.tools.dev:lib` but excludes
  `com.acme:sdk` and `com.acmex.tools:sdk`. The same length and whitespace limits apply.
- OCI repository names have any number of `/`-separated segments. Because `*` never matches a
  `/`, `acme/*` covers `acme/api` but not `acme/team/api`. OCI also accepts one further
  pattern, `<prefix>/**`, with a literal prefix of one or more name segments: it covers every
  repository below the prefix at any depth. `acme/**` matches `acme/api` and `acme/team/api`
  but excludes a repository named `acme` and `acmex/api`. `**` is valid only as the whole last
  segment and only for `oci`. The same length and whitespace limits apply.
- `versions`: a version expression in the **shared grant syntax** (5.1.1), identical in all
  eight ecosystems: `*` for every version, or one or more clauses separated by `||`, for
  example `1.*`, `1.2.* || 1.5.* @pre`, `>=2.0.0-rc.2 <3.0.0` or `=1.2.3`. The Worker parses it
  with the version rules of the grant's ecosystem (5.2), stores its canonical text and returns it as
  stored. An empty or missing `versions` in a request means `*`. An expression that is not
  valid is `400 invalid_request` that names the clause, the reason and an example (5.1.4). The
  native syntaxes of the ecosystems (`^`, `~`, commas, `[1.0,2.0)`, bare versions) are not
  grant syntax since Worker 0.6.0; grants written in 0.5.0 are converted when they are read
  (spec, "Grant versions"; the outcome is reported as migration issues, 5.4).
- `transitive` (optional boolean, default `true`, but `false` in the public grants, 6.24): for
  `read`, the grant also opens the package's dependencies in this registry (5.3). It is
  accepted on input for every role,
  ignored for `publish`, `yank` and `delete` (those always need an explicit grant) and
  meaningless for `admin`, which has no grants. The Worker stores it explicitly (`true` when it was absent)
  and always returns it, in the credentials API as well as in `whoami`.
- `dependency` (optional boolean, default `false`; returned only when `true`): for `read` and
  the public grants (6.24), the package is granted as a dependency of other packages. The grant
  opens exactly what it says, like any other; only the listings change: a package that only
  dependency grants cover carries `dependency: true` in the package listings (6.6, 6.7), the
  panel's lists leave it out, and it appears in the `dependencies` of the packages
  whose visible versions depend on it. "Add to public" (6.24) adds dependency grants.
- A credential without a grant for an ecosystem has no access to it. For `read` a grant means
  "may install", for `publish` "may publish", for `yank` "may yank" and for `delete` "may
  delete" the versions it covers (`versions`, as for the other roles). Deleting a whole package
  (6.10) needs a `delete` grant for the package whose `versions` is exactly `*`, because a
  narrower expression would not cover versions published later, and a union of intervals never
  stands in for `*`; an `admin` needs no grant.
- Grants are the only place of the shared syntax. The **dependency constraints** that
  manifests declare (the transitive closure of 5.3, the constraints listed by "Add to public",
  6.24) and the `version=` selector of the generic feed (8.1) keep the native syntax of their
  ecosystem and are evaluated by the adapter (`satisfies`), not by the grant matcher.

#### 5.1.1 Version expressions

An expression is `*` or a list of clauses joined by `||`. A grant matches a version when any
clause matches it; clauses never influence each other (each has its own prerelease policy).

| Clause                       | Example                                  | Matches                                                                                       |
| ---------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------- |
| everything                   | `*`                                      | every version, prereleases included; only valid as the whole expression                       |
| exact version                | `=1.2.3`, `=1.2.3-beta.1`                | exactly that version, as the registry stores it (5.1.5)                                       |
| major line                   | `1.*`                                    | stable releases of `1.x`: `>=1.0.0 <2.0.0`                                                    |
| minor line                   | `1.2.*`                                  | stable releases of `1.2.x`: `>=1.2.0 <1.3.0`                                                  |
| lower or upper bound         | `>=1.2.0`, `>1.2.0`, `<2.0.0`, `<=2.0.0` | stable releases above, or below, the bound                                                    |
| interval                     | `>=1.2.0 <2.0.0`, `>1.0.0 <=2.0.0`       | stable releases inside the interval                                                           |
| line with prereleases        | `1.2.* @pre`, `1.* @pre`                 | the line, plus the prereleases whose target version (5.1.2) lies in it                        |
| interval with prereleases    | `>=1.2.0 <2.0.0 @pre`                    | the interval, plus the prereleases whose target version lies in it                            |
| all prereleases of a release | `1.2.0-*`                                | every prerelease leading to `1.2.0`; not `1.2.0` itself                                       |
| one prerelease channel       | `1.2.0-beta.*`, `2.0.0-rc.*`             | prereleases of that release on that channel with at least one further identifier (`beta.1`)   |
| prerelease bound             | `>=2.0.0-rc.2 <2.0.0`                    | full versions in the interval, prereleases of the bound's release included (5.1.2); no stable |
| prerelease bound, inclusive  | `>=2.0.0-rc.2 <=2.0.0`                   | as above, and `2.0.0` itself                                                                  |
| alternatives                 | `1.2.* \|\| 1.5.*`                       | either line                                                                                   |
| mixed                        | `1.* \|\| 2.* @pre`                      | stable `1.x`, and all of `2.x` with its prereleases                                           |
| mixed                        | `1.* \|\| 2.0.0-beta.*`                  | stable `1.x`, and the beta channel of `2.0.0`                                                 |

Lexical rules:

- `||` separates clauses; whitespace around it is optional, a single `|` is invalid. Each
  clause is trimmed and must not be empty. The canonical text uses `||`.
- Tokens inside a clause are separated by blanks (spaces, tabs, CR, LF); the same blanks are trimmed around a clause. A comparison operator (`>=`, `>`,
  `<=`, `<`) is written directly against its version: `>=1.2.0`, not `>= 1.2.0`.
- An interval has one or two comparators: at most one lower bound (`>=`, `>`) and one upper
  bound (`<=`, `<`), in either order; the canonical text puts the lower bound first. The
  bounds must not contradict each other: a lower bound above the upper one is invalid, and
  equal bounds are valid only when both are inclusive.
- `@pre` is a separate token at the end of its clause, at most once, and only after a major or
  minor line (`1.*`, `1.2.*`) or after an interval whose bounds are both stable.
- A wildcard is `N.*` or `N.M.*` with decimal numbers without leading zeros (`1.*`, `0.2.*`).
  The bounds it stands for are always written with three parts (`1.0.0`, `2.0.0`, `1.2.0`,
  `1.3.0`) and must be valid versions of the ecosystem. `x` is not a wildcard.
- Every version in `=V` and in a comparator must be valid in the grant's ecosystem (5.2) and
  contain no `*`.
- A prerelease pattern is `R-*` or `R-C.*`: `R` is the release (`N(.N)*`, which must be a valid
  stable version of the ecosystem: three parts for composer, npm, cargo, generic, swift and
  oci, one to four for nuget, any number for maven) and `C` a channel name (`[A-Za-z][0-9A-Za-z-]*`)
  that is a prerelease channel of the ecosystem (5.1.5).
- An expression is at most 1024 characters and 64 clauses, as written and also once written
  canonically (the canonical text is what is stored, and `||` is written with spaces around it).
  A single invalid clause makes the whole expression invalid.
- Everything not listed here is invalid, in particular a bare version (`1.2`, `1.2.3`), the
  `x` aliases, `^`, `~`, `~>`, `!=`, `==`, `<>`, commas, parentheses and brackets, `&&`,
  `@stable`, `@only-pre` and every other `@word`.

Grammar:

```ebnf
expression        = "*" | clause, { "||", clause } ;
clause            = exact
                  | prereleasePattern
                  | wildcard, [ "@pre" ]
                  | stableInterval, [ "@pre" ]
                  | prereleaseInterval ;
exact             = "=", version ;
wildcard          = number, ".*" | number, ".", number, ".*" ;
prereleasePattern = release, "-*" | release, "-", channel, ".*" ;
interval          = lower, [ upper ] | upper, [ lower ] ;
lower             = ( ">=" | ">" ), version ;
upper             = ( "<=" | "<" ), version ;
```

`stableInterval` is an interval whose bounds are all stable versions; `prereleaseInterval` has
at least one prerelease bound. Comparators in an interval are separated by spaces (logical
AND), clauses by `||` (logical OR).

**Canonical text.** The Worker stores and returns `versions` in canonical form: `*` stays `*`;
clauses keep their order and are joined with `||`; an exact version is `=` plus the version
exactly as written (nothing is normalised); wildcards stay in their short form (`1.*`,
`1.2.*`), followed by ` @pre` when set; intervals are written lower bound first with single
spaces; prerelease patterns are kept as written. Formatting is idempotent, so a canonical
expression sent back is stored unchanged.

**Wildcards are shorthand for intervals**:

| Wildcard                 | Same as                        |
| ------------------------ | ------------------------------ |
| `1.*`                    | `>=1.0.0 <2.0.0`               |
| `1.2.*`                  | `>=1.2.0 <1.3.0`               |
| `0.*`                    | `>=0.0.0 <1.0.0`               |
| `0.2.*`                  | `>=0.2.0 <0.3.0`               |
| `1.* @pre`, `1.2.* @pre` | the same intervals with `@pre` |

#### 5.1.2 Prerelease rules

Whether a version is a prerelease, which release it is a prerelease **of** (its _target_
version: `1.2.0` for `1.2.0-beta.1`) and which identifiers it carries are decided by the
ecosystem (5.1.5).

- **Stable by default.** A wildcard, an interval with stable bounds and a bound alone match
  stable versions only. `*` matches everything, and `=V` matches exactly `V`, prerelease or not.
- **`@pre` works by target version.** `>=1.2.0 <2.0.0 @pre` also matches a prerelease whose
  target lies in the interval, so `1.2.0-alpha.1` and `1.5.0-beta.2` match and `2.0.0-rc.1`
  (target `2.0.0`) does not. `@pre` applies to its own clause only.
- **`R-*` and `R-C.*`** match prereleases of the release `R` (and, with a channel, whose first
  identifier is the channel and which have at least one more identifier). They never match the
  stable `R`; add `=R` (`1.2.0-* || =1.2.0`) when the release itself should be included. A
  channel is compared as an identifier, not as a text prefix: `1.2.0-beta.*` does not match
  `1.2.0-betamax.1` or the bare `1.2.0-beta` (grant `=1.2.0-beta` for that).
- **A prerelease bound compares full versions.** In `>=2.0.0-rc.2 <3.0.0` a version matches
  when it lies between the bounds in the ecosystem's ordering and, for a prerelease, its
  target is the release of one of the clause's prerelease bounds (`2.0.0`). `2.1.0-beta.1`
  does not match: the bound names `2.0.0` only. A prerelease bound is a condition of ordering;
  for just the RC channel use `2.0.0-rc.*`.
- **`@pre` and a prerelease bound do not combine** in one clause, and `@pre` does not follow an
  exact version or a prerelease pattern.
- **A prerelease bound needs a recognisable target.** A bound that is a prerelease but whose
  target the ecosystem cannot determine (some Maven qualifiers, 5.1.5) is rejected.
- **Unknown target.** A prerelease whose target cannot be determined matches only `*` and exact
  clauses, in every ecosystem.
- **Versions the ecosystem does not accept.** `*` matches every version text, as in Worker
  0.5.0, including one that the ecosystem's version rules (5.2) refuse today (a version stored
  by an older release, say). Every other clause matches only valid versions of the ecosystem.

#### 5.1.3 Examples

`>=1.2.0 <2.0.0 @pre`:

| Version         | Target  | Matches |
| --------------- | ------- | :-----: |
| `1.1.9`         | `1.1.9` |   no    |
| `1.2.0-alpha.1` | `1.2.0` |   yes   |
| `1.2.0`         | `1.2.0` |   yes   |
| `1.5.0-beta.2`  | `1.5.0` |   yes   |
| `1.9.9`         | `1.9.9` |   yes   |
| `2.0.0-rc.1`    | `2.0.0` |   no    |
| `2.0.0`         | `2.0.0` |   no    |

Prerelease patterns (semver ecosystems):

| Version           | `1.2.0-*` | `1.2.0-beta.*` | `1.2.0-rc.*` |
| ----------------- | :-------: | :------------: | :----------: |
| `1.2.0-alpha.1`   |    yes    |       no       |      no      |
| `1.2.0-beta`      |    yes    |       no       |      no      |
| `1.2.0-beta.1`    |    yes    |      yes       |      no      |
| `1.2.0-beta.2.1`  |    yes    |      yes       |      no      |
| `1.2.0-betamax.1` |    yes    |       no       |      no      |
| `1.2.0-rc`        |    yes    |       no       |      no      |
| `1.2.0-rc.1`      |    yes    |       no       |     yes      |
| `1.2.0`           |    no     |       no       |      no      |
| `1.2.1-beta.1`    |    no     |       no       |      no      |

A prerelease bound, `>=2.0.0-rc.2 <3.0.0`:

| Version         | Matches |
| --------------- | :-----: |
| `2.0.0-alpha.1` |   no    |
| `2.0.0-beta.5`  |   no    |
| `2.0.0-rc.1`    |   no    |
| `2.0.0-rc.2`    |   yes   |
| `2.0.0-rc.3`    |   yes   |
| `2.0.0`         |   yes   |
| `2.1.0-beta.1`  |   no    |
| `2.1.0`         |   yes   |
| `2.9.9`         |   yes   |
| `3.0.0-rc.1`    |   no    |
| `3.0.0`         |   no    |

More prerelease bounds:

| Expression                   | Matches                                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `>=2.0.0-beta.3 <2.0.0-rc.1` | the betas of `2.0.0` from `beta.3` up to, not including, `rc.1`; nothing stable                                     |
| `>=2.0.0-rc.2 <2.0.0`        | the prereleases of `2.0.0` from `rc.2` on, up to the release, which is excluded                                     |
| `>=2.0.0-rc.2 <=2.0.0`       | the same, and `2.0.0`                                                                                               |
| `>=2.0.0-beta.1 <3.0.0-rc.1` | stable `2.0.0` to `2.x.y`; the prereleases of `2.0.0` from `beta.1` and of `3.0.0` below `rc.1`; not `2.5.0-beta.1` |

Alternatives, `1.2.* || 1.5.* @pre || 2.0.0-rc.* || =3.0.0-beta.2`:

| Version         | Matches |
| --------------- | :-----: |
| `1.2.5`         |   yes   |
| `1.2.6-beta.1`  |   no    |
| `1.3.0`         |   no    |
| `1.5.0-alpha.1` |   yes   |
| `1.5.8`         |   yes   |
| `1.6.0-beta.1`  |   no    |
| `2.0.0-beta.1`  |   no    |
| `2.0.0-rc.1`    |   yes   |
| `2.0.0-rc.2`    |   yes   |
| `2.0.0`         |   no    |
| `3.0.0-beta.1`  |   no    |
| `3.0.0-beta.2`  |   yes   |

#### 5.1.4 Invalid expressions

An invalid clause makes the whole expression invalid. The request is rejected with
`400 invalid_request` (and, in a list of grants, the whole list is rejected, 6.13). The
message has the form

```text
Grant `versions` is invalid: clause <n> `<clause text>`: <reason>. Example: `<example>`.
```

(`<n>` is the 1-based clause number; the clause and example parts are left out when they do
not apply, for instance for an expression that is too long.) In a credential or public-access
request the message is prefixed with the role and the grant, for example
`` `read` grant 2 (`npm:@acme/sdk`): Grant `versions` is invalid: clause 1 `^1.2`: … ``, and
the error body carries `details` (`role`, `grant`, `clause`, `reason`, `example`; section 4).

| Input                                              | Reason                                                                 | Example                            |
| -------------------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------- |
| `1.2`                                              | a partial version needs `.*` or an operator                            | `1.2.*`                            |
| `1.2.3`                                            | an exact version needs `=`                                             | `=1.2.3`                           |
| `1.x`, `1.2.x`, `x`                                | `x` is not a wildcard; use `*`                                         | `1.*`, `1.2.*`, `*`                |
| `1.2.3.*`                                          | wildcards cover a major or a minor line only                           | `1.2.*`                            |
| `^1.2`, `~1.2`, `~>1.2`                            | native `^`/`~` ranges are not supported                                | `>=1.2.0 <2.0.0`, `>=1.2.0 <1.3.0` |
| `>=1.0.0, <2.0.0`                                  | separate comparators with a space, not a comma                         | `>=1.0.0 <2.0.0`                   |
| `[1.0,2.0)`                                        | native interval notation is not supported                              | `>=1.0 <2.0`                       |
| `>=2.0.0 <1.0.0`                                   | the lower bound is above the upper bound                               | `>=1.0.0 <2.0.0`                   |
| `>=1.0.0 >=2.0.0`                                  | more than one lower bound                                              | `>=1.0.0 <2.0.0`                   |
| `<1 <2`                                            | more than one upper bound                                              | `>=1.0.0 <2.0.0`                   |
| `1.2.* \|\|`                                       | empty clause                                                           | `1.2.* \|\| 1.5.*`                 |
| `* \|\| 1.2.*`                                     | `*` must stand alone                                                   | `*`                                |
| `=1.2.0 @pre`                                      | `@pre` cannot follow an exact version                                  | `=1.2.0`                           |
| `1.2.* @pre @pre`                                  | `@pre` given twice                                                     | `1.2.* @pre`                       |
| `1.2.0-beta*`                                      | a channel wildcard needs a dot before `*`                              | `1.2.0-beta.*`                     |
| `1.2.*-beta.*`                                     | wildcards cannot be combined                                           | `1.2.0-beta.*`                     |
| `1.2.0-* @pre`                                     | `@pre` cannot follow a prerelease pattern                              | `1.2.0-*`                          |
| `>=1.2.0-beta.1 <2.0.0 @pre`                       | `@pre` cannot be combined with a prerelease bound                      | `>=1.2.0-beta.1 <2.0.0`            |
| `>= 1.2.0`                                         | write the operator next to the version                                 | `>=1.2.0`                          |
| `@pre`, `@pre 1.2.*`                               | `@pre` must follow a wildcard or a range                               | `1.2.* @pre`                       |
| `@stable`, `@foo`                                  | unknown modifier `@stable`                                             | `1.2.* @pre`                       |
| `!=1.0.0`, `==1.0.0`, `<>1.0.0`                    | unsupported operator                                                   | `=1.0.0`                           |
| `1 \| 2`                                           | use `\|\|` between alternatives                                        | `1.* \|\| 2.*`                     |
| a version that is not valid in the ecosystem       | `<version>` is not a valid `<eco>` version                             | an example for the ecosystem       |
| a prerelease bound without a recognisable target   | the prerelease `<version>` has no recognizable target version          | `=<version>`                       |
| a channel that is not one of the ecosystem         | `<channel>` is not a prerelease channel of `<eco>`                     | an example for the ecosystem       |
| more than 1024 characters or 64 clauses            | expression too long, or too many clauses                               | none                               |
| more than 1024 characters once written canonically | the expression is longer than 1024 characters once written canonically | `1.2.* \|\| 1.5.*`                 |

The reasons are meant for people and may be reworded; the clause number and the `details`
fields are stable.

#### 5.1.5 Ecosystem differences

The syntax is the same everywhere; what differs is how an ecosystem names versions. `=V` is
**stored identity**: it matches the version exactly as the registry stores it, so two
spellings the ecosystem treats as one version match only when the registry itself normalises
them (NuGet). Intervals, wildcards and prerelease bounds compare by the ecosystem's own
ordering.

| Ecosystem                          | Prerelease and target                                                                                                        | Exact `=V`                                                   | Notes                                                                                                                              |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `npm`, `cargo`, `generic`, `swift` | semver: the target is `MAJOR.MINOR.PATCH`; identifiers are the prerelease identifiers as written                             | the string as written                                        | channels are case-sensitive: `1.2.0-Beta.*` does not match `1.2.0-beta.1`                                                          |
| `composer`                         | `alpha`, `beta` or `rc` with an optional number; `beta1` and `beta.1` are the same channel and number                        | the string as written: `1.0.0-rc2` and `1.0.0-rc.2` differ   | labels are lower-case only: `=1.0.0-RC1` and the channel `RC` are invalid; `1.2.0-beta.*` matches `beta1` and `beta.1`, not `beta` |
| `nuget`                            | the target is the normalised numeric part (one to four parts); identifiers are lower-cased                                   | normalised (5.2): `=1.2.3` and `=1.2.3.0` are the same       | `1.2.3.4-beta.1` has target `1.2.3.4`: `1.2.3-*` does not match it, `1.2.3.4-*` does; `1.2.0-Beta.*` matches `1.2.0-beta.1`        |
| `oci`                              | semver-like names only (below): the target is `MAJOR.MINOR.PATCH`; identifiers are the `.`-separated parts of the `-` suffix | the name as written: `=1.4.2` does not match `v1.4.2`        | a name that is not semver-like has no order and no target: it matches only `*` and `=V`                                            |
| `maven`                            | recognised forms only (below); the channel `cr` counts as `rc`, `a`, `b`, `m` as `alpha`, `beta`, `milestone`                | the string as written: `=2.3.1` does not match `2.3.1.Final` | ordering is Maven's `ComparableVersion` without a textual tie-break                                                                |

Cases worth knowing:

- **NuGet.** `=1.2.3` matches the stored `1.2.3` (which is also what a published `1.2.3.0`
  becomes) but not `1.2.3.4`. A prerelease pattern may name a release of one to four parts. A
  wildcard bound must be a valid NuGet version (`2147483647.*` is invalid).
- **Maven equal versions.** Maven compares `2.3.1`, `2.3.1.0` and `2.3.1.Final` as equal, so
  `>=2.3.1` matches both `2.3.1` and `2.3.1.Final`, `>2.3.1` matches neither and `=2.3.1`
  matches only the stored string `2.3.1`. `1.2.*` matches `1.2`, `1.2.Final` and `1.2-SP1`.
- **Maven prereleases.** A Maven version is a prerelease with a known target when it has the
  form `<release>[.-]<qualifier>[[.-]<number>]` with the qualifier `alpha`, `beta`,
  `milestone`, `rc` or `cr` in any case, or `a`, `b`, `m` directly followed by digits (or by
  `-` and digits). So `2.0.0-rc.*` matches `2.0.0-RC1`, `2.0.0-CR2` and `2.0-rc-3`, and
  `1.0-beta.*` matches `1.0-beta-2`. Qualifiers that Maven orders after the release (`SP1`,
  `jre`, `Final`) do not make a prerelease. A version that carries a prerelease qualifier in
  any other shape (`1.0-SP1-beta`, a version with `+`) has no recognisable target: it matches
  only `*` and exact clauses, never `@pre`, a prerelease pattern or a prerelease bound, and a
  prerelease bound of that shape is rejected. `-SNAPSHOT` versions cannot be published.
- **Maven `rc.2` against `rc1`.** Maven's ordering treats a qualifier with a separate number
  (`2.0.0-rc.2`) and a qualifier with the number attached (`2.0.0-rc2`, `2.0.0-rc-2`) as
  different forms, and orders the first below the second. A bound is compared as Maven orders
  it, so write a bound in the spelling your versions use (`>=2.0.0-rc2 <3.0.0`), or select a
  channel with `2.0.0-rc.*`, which matches every spelling.
- **Composer.** `1.0.0-rc2` and `1.0.0-rc.2` are two different stored versions that compare as
  equal; `=1.0.0-rc2` matches only the first. Use `1.0.0-rc.*` for both, or the interval
  `>=1.0.0-rc.2 <=1.0.0-rc.2`.
- **Swift and generic** use the semver rules of npm.
- **OCI.** A version is a name in tag syntax (5.2). The semver-like names,
  `v?MAJOR.MINOR.PATCH(-pre)?(_build)?`, are ordered by semver precedence and every clause
  applies to them. Wildcards, intervals and prerelease clauses compare by that precedence
  alone, which ignores the `v` prefix and the `_build` part: `1.*` matches `1.4.2`, `v1.4.2`
  and `1.4.2_20261220`. A `-` suffix makes a prerelease, also when it names a variant:
  `1.4.2-alpine` is a prerelease of `1.4.2`, so `1.*` does not match it, `1.* @pre` and
  `1.4.2-*` do, and `1.4.2-rc.*` matches `1.4.2-rc.1`. `=V` is the stored name. Every other
  name (`2026-12-20`, `main-abc123`, the internal `untagged-sha256-…` names) matches only `*`
  and `=V`; it is valid in `=V` and invalid as a bound (`>=main` is rejected). Grants are over
  versions: a tag (14.2) is covered when the version it resolves to is.

#### 5.1.6 Shorthand

Use `eco:package[:versions[:transitive]][:dependency]`. The first `:` separates the ecosystem
from the package. The next separates the package from the optional versions (default `*`).
For Maven, keep the `:` inside `group:artifact`, including `group:*`. A standalone `*` or
a prefix ending in `*` can also be the entire Maven package pattern.

Always include the version field for `group.*:*` in text. This keeps the two spellings
distinct even when the grant has flags.

| Text                     | Package        | Versions |
| ------------------------ | -------------- | -------- |
| `maven:*:*`              | `*`            | `*`      |
| `maven:com.acme:*:*`     | `com.acme:*`   | `*`      |
| `maven:com.acme.*:*`     | `com.acme.*`   | `*`      |
| `maven:com.acme.*:*:*`   | `com.acme.*:*` | `*`      |
| `maven:com.acme.*:*:1.*` | `com.acme.*:*` | `1.*`    |

A rest ending with `:dependency` is a dependency grant (that suffix is removed first). When the
rest then ends with `:true` or `:false`, that suffix is `transitive`, otherwise `transitive`
defaults to `true`. Version expressions contain spaces, `||` and `*` but never `:`, so they
survive the split. Examples:

```text
composer:acme/*:*
npm:@acme/sdk:1.* || 2.0.0-beta.*:false
composer:acme/sdk:1.2.* || 1.5.* @pre
maven:com.acme:sdk:>=2.0.0-rc.2 <3.0.0
nuget:Acme.SDK:1.2.0-* || =1.2.0
cargo:acme-core:1.*:false:dependency
oci:acme/**:1.* || =main
```

### 5.2 Versions

The version format is validated by the ecosystem's adapter (`validateVersion`), not by the
kernel:

- **composer, npm, cargo, generic, swift**: semver 2.0.0 versions `MAJOR.MINOR.PATCH[-PRERELEASE]`
  without a leading `v` and without build metadata (`+…` is rejected because Composer cannot
  represent it and cargo ignores it for identity). For composer the prerelease, when present,
  must be `alpha`, `beta` or `rc`, optionally followed by a number with or without a dot
  (`1.0.0-beta.1`, `1.0.0-rc2`), because Composer does not understand other labels.
- **nuget**: NuGet versions: 1 to 4 numeric parts, optionally followed by a SemVer 2.0.0
  prerelease (`1.2.3-alpha.1`). Build metadata (`+…`) is accepted, ignored and stripped. The
  CLI sends the version as written; the Worker normalises it and stores and serves only the
  NuGet normalised form: lower case, leading zeros removed from the numeric parts, at least
  three parts (`1.2` → `1.2.0`) and a fourth part of `0` removed (`1.2.3.0` → `1.2.3`). For
  example `01.2.3.0-Beta+abc` becomes `1.2.3-beta`. Package ids are case-insensitive: they are
  lower-cased in R2 keys and in feed paths, but served with the original casing from the
  manifest.
- **swift**: semver as above. Package identities `scope.name` are case-insensitive: stored as
  given, lower-cased in R2 keys.
- **maven**: any `[A-Za-z0-9._+-]{1,128}` that does not end in `-SNAPSHOT` (snapshots are
  mutable and not supported), ordered by Maven's `ComparableVersion` rules. A version is a
  prerelease when it carries a qualifier that `ComparableVersion` orders before the release
  (`alpha`/`a`, `beta`/`b`, `milestone`/`m`, `rc`/`cr`). Coordinates are case-sensitive and R2
  keys use `<groupId>:<artifactId>` verbatim.
- **oci**: a name in OCI tag syntax, `[A-Za-z0-9_][A-Za-z0-9._-]{0,127}`, that is not reserved
  (6.4). Names of the form `v?MAJOR.MINOR.PATCH(-pre)?(_build)?` are semver-like and ordered:
  by semver precedence, then a name without a `_build` part below one with it (build parts in
  byte order), then the `v`-prefixed name below the unprefixed one. `_build` stands for the
  semver `+build`, which a tag cannot contain. A semver-like name with a `-` suffix is a
  prerelease. Every other name is opaque: valid, immutable, unordered. Repository names are
  lower case and R2 keys encode each `/` as `__`.

Versions are compared as exact strings for immutability (for nuget, the normalised strings, so
`1.2` and `1.2.0` are the same version).

### 5.3 Transitive access

A `read` grant with `transitive: true` also allows the versions of other packages that its
packages depend on, as long as they are in this registry:

- The Worker computes the closure from the dependency **constraints** declared in the
  manifests (`native`): starting from the versions covered by the credential's transitive
  grants, it takes their dependencies on packages of the same ecosystem that exist in this
  registry, allows the versions that satisfy the constraint (evaluated by that ecosystem's
  adapter), and repeats for those versions until nothing new is added. Example: A `1.x`
  declaring `"B": "^1.1"` opens B 1.1.0 and 1.4.0 but not B 2.0.0; once A 1.5.0 declares
  `"B": "^2.0"`, B 2.x is opened too.
- Yanked versions take part like any other version, so lockfiles that pin a yanked version
  and its dependencies keep working (6.8).
- Optional, dev and peer dependencies count like normal ones, except where the table below
  says otherwise. A constraint the adapter cannot
  evaluate (for example an npm `file:`, `git+…` or `workspace:` specifier, or an alias) opens
  nothing. Generic packages and OCI repositories have no dependencies.
- The dependencies come from the adapter's `dependencies(m: Manifest)`, which returns
  `{ name, constraint }` pairs:

  | Eco        | Dependencies taken from the manifest                                                                                                                                                                                                          |
  | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `composer` | `require` and `require-dev` entries whose key looks like `vendor/package`; `php`, `ext-*`, `lib-*` and `composer-plugin-api` are excluded                                                                                                     |
  | `npm`      | `dependencies`, `devDependencies`, `peerDependencies` and `optionalDependencies`                                                                                                                                                              |
  | `cargo`    | `deps[]` entries whose `registry` is `null` (this registry); the name is `package ?? name`, the constraint is `req`                                                                                                                           |
  | `nuget`    | every `dependencyGroups[].dependencies[]` entry, with its `range` (ids compared case-insensitively)                                                                                                                                           |
  | `swift`    | `dumpPackage.dependencies` entries of kind `registry` (identity `scope.name`); a `range` requirement becomes `>=<lowerBound> <<upperBound>`, an `exact` one the exact version; `sourceControl` and `fileSystem` dependencies do not take part |
  | `maven`    | `dependencies` with `scope` `compile` or `runtime`, `optional: false` and a `version`; the name is `groupId:artifactId`; a range is used as written, a plain version `v` is exact and becomes the range `[v]` (also in listings, 6.6)         |
  | `generic`  | none                                                                                                                                                                                                                                          |
  | `oci`      | none; `transitive` has no effect on an `oci` grant                                                                                                                                                                                            |

- The constraints are in the **native syntax** of the ecosystem (`^1.1`, `~> 1.1`, `[1.0,2.0)`
  and so on), as the manifests declare them. They are never grant expressions (5.1), and the
  same holds for the constraints that the public-access analysis lists (6.24).
- Transitive access is not a grant on the dependency: it does not widen the explicit grants,
  and a consumer that wants the dependency directly, with its own wider constraint, needs an
  explicit grant. Publishing always requires an explicit `publish` grant.
- The native read protocols (composer, npm, cargo, NuGet, Swift, Maven) serve transitively allowed versions
  exactly like explicitly granted ones. The `/api/v1` package listings show them separately
  (6.6).
- The closure is derived from the dependency graph `_meta/deps/<eco>.json` in R2,
  `{ "<package>": { "<version>": { "<dependency>": "<constraint>" } } }`, which `commit`,
  yank, delete and `reindex` update together with the index. Every stored version is in the
  graph, yanked ones unmarked. When a version declares the same dependency more than once with
  different constraints (npm `dependencies` and `devDependencies`, NuGet target frameworks,
  cargo targets), the value is an array of the distinct constraints in declaration order,
  `{ "<dependency>": ["<constraint>", "<constraint>"] }`, and a version satisfying any of them
  is allowed. It is computed from the effective `read` grants (with `include_public`, the
  public grants too, 2.4; for the anonymous identity of section 13, the public grants alone)
  and cached per credential, and once for the anonymous identity (under a key outside the
  project namespace, so no credential can share it), in the
  Cache API for 60 seconds, with no invalidation and nothing stored in KV. The cache key is
  `https://cache.internal/closure/v<schema>/<eco>/<project>/<hash>`, where `<hash>` is the first
  32 hex characters of the SHA-256 of the canonical JSON of the transitive `read` grants of that
  ecosystem the closure is computed from (the `package` and `versions` of each, sorted, without
  repeats): a changed grant starts a new entry and never reads another grant's closure, while new
  publications, yanks and deletions take up to 60 seconds to show in transitive access.

### 5.4 Migration issues

Grants stored by Worker 0.5.0 use each ecosystem's native version syntax. The Worker converts
them to the shared syntax (5.1.1) **when it reads them** (spec, "Grant versions"); no migration
rewrites the records, and a record is stored in the new format by its next write. The
conversion never widens access: every version a converted grant allows was allowed before,
including versions published later. The guarantee covers the `versions` of stored grants. Transitive
access (5.3) follows the dependency constraints in the manifests, evaluated with the native
semantics of the current version, which differ from 0.5.0 only for prerelease numbers above
2^53 - 1: NuGet compares them exactly (0.5.0 rounded them), so a dependency range can reach a
different set of versions, more or fewer; in Composer such a label no longer parses, so the
constraint reaches nothing. To keep the old set exactly, disable transitive access on the
affected grants (`transitive: false`) and explicitly grant the dependency versions that should
remain accessible; either step alone is not enough. A conversion has one of three outcomes:

- **equivalent**: the new grant allows exactly what the old one did. Nothing is recorded.
- **narrowed**: the new grant is **active** but allows less than the old one (for example a
  NuGet interval no longer admits prereleases inside it). The grant is replaced and a
  `MigrationIssue` with `status: "narrowed"` records the `original` grant, the active `result`
  and the `reason`.
- **unsupported**: the old rule has no safe equivalent (for example `!=`, a constraint that
  did not parse in 0.5.0 and matched nothing, a NuGet bound with a numeric prerelease
  identifier above 2^53 - 1, which 0.5.0 compared inexactly, or a Composer prerelease label
  followed by a number above 2^53 - 1, which 0.5.0 compared as text; the last two apply to
  stored 0.5.0 grants only, not to the "Add to public" proposals built from manifest
  constraints). The grant is **inactive**: it is in no grant list,
  so it takes no part in authorisation, listings, de-duplication, transitive access or
  `whoami`, and only a `MigrationIssue` with `status: "unsupported"` (`result: null`) remains,
  so an administrator sees it and decides.

`migrationIssues` is returned by every `/api/v2` view of a credential, of the public access
and of a public repository, always present and `[]` when there is nothing to review. Grant
lists in those views hold the active grants only. An issue's `id` is stable within its
container (`<role>-<index>`, the zero-based index of the grant in the stored 0.5.0 list of that
role, for example `read-3` for the fourth `read` grant; the public grants use the role `read`);
treat it as opaque. `migrationIssues` is
not part of `whoami` or of any `/api/v1` response. The issues are computed on every read, so
a record that nobody has written since the upgrade shows the same issues as one that has; a
write stores them with the record until an administrator resolves them.

Administrators resolve issues through the write operations of `/api/v2` (6.13, 6.15, 6.25,
6.27, 6.29), with the field `resolveMigrationIssues`: an array of issue ids to drop.

- **Acknowledge a narrowed grant**: send its id; the active grant stays as it is.
- **Fix an inactive grant**: send the corrected grant in the role's list together with the
  issue id, in one request (the grant becomes active and the issue disappears in one write).
  Sending only the id discards the inactive rule.
- Ids that do not exist are ignored; a value that is not an array of strings is
  `400 invalid_request` ("`resolveMigrationIssues` must be an array of strings"), also where
  there are no issues to resolve (`POST` of a credential, a new public repository).
- A write that does not mention an issue keeps it, whatever else it changes. A `narrowed` issue
  whose `result` grant is not in its role's active list after the write is dropped
  automatically (the administrator changed or removed that grant); an `unsupported` issue
  is dropped only by `resolveMigrationIssues`. Grants are compared by ecosystem, package
  (case-folded per ecosystem), canonical `versions` text, `transitive` and `dependency`. The
  canonical text is compared literally, so grants that mean the same but are written
  differently are different: for NuGet `>=1.0.0 <2.0.0` and `>=1.0 <2.0` are two grants, and
  an issue whose `result` is the first is dropped when the list holds only the second. This
  applies only to the roles the credential holds after the write. A write that removes a role
  (`PATCH` of the credential's `roles`, including one that makes the credential admin-only)
  clears that role's grants (6.15), and all its migration issues, `narrowed` and
  `unsupported`, are dropped with them. Adding the role back starts from an empty list and no
  issues. A view never lists an issue for a role the credential does not hold: a 0.5.0 record
  that still has a list for such a role (inactive, it grants nothing) is read without
  translating it, so it yields no issues.
- A grant list with an invalid grant is rejected as a whole (section 4); nothing is
  stored, and issues are unchanged.

The public endpoints (6.25, 6.27, 6.29) accept an echoed `migrationIssues` field and ignore it, so
a `GET` response can be sent back after editing its grants, like `dependencies`.

## 6. Endpoints

| Method | Path                                                       | Role                              | Section |
| ------ | ---------------------------------------------------------- | --------------------------------- | ------- |
| GET    | `/api/v1/version`                                          | none                              | 6.2     |
| GET    | `/api/v1/whoami`                                           | any                               | 6.3     |
| POST   | `/api/v1/publish/init`                                     | `publish`                         | 6.4     |
| POST   | `/api/v1/publish/commit`                                   | `publish`                         | 6.5     |
| GET    | `/api/v1/packages`                                         | `read`, `yank`, `delete`, `admin` | 6.6     |
| GET    | `/api/v1/packages/<eco>/<name>`                            | `read`, `yank`, `delete`, `admin` | 6.7     |
| POST   | `/api/v1/packages/<eco>/<name>/<version>/yank`             | `yank`, `admin`                   | 6.8     |
| POST   | `/api/v1/packages/<eco>/<name>/<version>/unyank`           | `yank`, `admin`                   | 6.8.1   |
| DELETE | `/api/v1/packages/<eco>/<name>/<version>`                  | `delete`, `admin`                 | 6.9     |
| DELETE | `/api/v1/packages/<eco>/<name>`                            | `delete`, `admin`                 | 6.10    |
| POST   | `/api/v1/packages/<eco>/<name>/reindex`                    | `admin`                           | 6.11    |
| POST   | `/api/v1/packages/<eco>/<name>/<version>/backfill-digests` | `admin`                           | 6.11.1  |
| GET    | `/api/v2/credentials`                                      | `admin`                           | 6.12    |
| POST   | `/api/v2/credentials`                                      | `admin`                           | 6.13    |
| GET    | `/api/v2/credentials/<project>`                            | `admin`                           | 6.14    |
| PATCH  | `/api/v2/credentials/<project>`                            | `admin`                           | 6.15    |
| DELETE | `/api/v2/credentials/<project>`                            | `admin`                           | 6.16    |
| POST   | `/api/v1/auth/sessions`                                    | none                              | 6.20    |
| POST   | `/api/v1/auth/sessions/poll`                               | none                              | 6.21    |
| POST   | `/api/v1/credentials/<project>/secrets`                    | `admin`                           | 6.17    |
| PATCH  | `/api/v1/credentials/<project>/secrets/<hash-prefix>`      | `admin`                           | 6.22    |
| DELETE | `/api/v1/credentials/<project>/secrets/<hash-prefix>`      | `admin`                           | 6.18    |
| GET    | `/api/v1/github/repository?name=<owner/repo>`              | `admin`                           | 6.19    |
| POST   | `/api/v1/bucket/accept`                                    | `admin`                           | 6.23    |
| GET    | `/api/v2/public-access`                                    | `admin`                           | 6.24    |
| PUT    | `/api/v2/public-access`                                    | `admin`                           | 6.25    |
| DELETE | `/api/v2/public-access`                                    | `admin`                           | 6.25.1  |
| PATCH  | `/api/v2/public-access`                                    | `admin`                           | 6.25.2  |
| GET    | `/api/v2/public-repositories`                              | `admin`                           | 6.26    |
| POST   | `/api/v2/public-repositories`                              | `admin`                           | 6.27    |
| GET    | `/api/v2/public-repositories/<id>`                         | `admin`                           | 6.28    |
| PATCH  | `/api/v2/public-repositories/<id>`                         | `admin`                           | 6.29    |
| DELETE | `/api/v2/public-repositories/<id>`                         | `admin`                           | 6.30    |
| PUT    | `/api/v1/packages/oci/<name>/tags/<tag>`                   | `publish`                         | 6.31    |
| DELETE | `/api/v1/packages/oci/<name>/tags/<tag>`                   | `publish`                         | 6.32    |
| POST   | `/api/v1/packages/oci/<name>/gc`                           | `admin`                           | 6.33    |
| POST   | `/api/v1/packages/oci/<name>/prune`                        | `delete`, `admin`                 | 6.34    |

Rows 6.12 to 6.16 and 6.24 to 6.30 are `/api/v2` paths: the same method and path under
`/api/v1` answers `410 gone` (1.1), except the `PATCH` of 6.25.2, which is new in `/api/v2`
(`404`). Every other row is `/api/v1`. Rows 6.31 to 6.34 exist only for the `oci` ecosystem,
which has to be enabled (section 14).

### 6.1 Auth entry identifiers

Each auth entry has an `id`: for `key` entries, the first 12 hex characters of the SHA-256 of
the secret (the same digest the record stores); for `gh` and `login` entries, an opaque
12-character hex value that stays stable for the entry's lifetime. `<hash-prefix>` in a path is that `id` or
any prefix of it of at least 8 characters. It must match exactly one entry of the credential:
no match → `404 not_found`, more than one → `400 invalid_request`.

### 6.2 `GET /api/v1/version`

No authentication, no version check, and it answers during a data migration too (4). A client
that gets `404` from a `/api/v2` path reads `apiVersions` to tell a Worker older than 0.6.0
(the field is absent or has no `v2`) from a missing credential or package.

Response `200`:

```json
{
  "version": "0.6.0",
  "minClientVersion": "0.1.0",
  "schemaVersion": 6,
  "apiVersions": ["v1", "v2"]
}
```

| Field              | Type     | Description                                                                              |
| ------------------ | -------- | ---------------------------------------------------------------------------------------- |
| `version`          | string   | semver of the running Worker                                                             |
| `minClientVersion` | string   | oldest supported CLI version (same as `X-Min-Client-Version`)                            |
| `schemaVersion`    | integer  | data schema version the running Worker uses (`schema_version` in KV after migration)     |
| `apiVersions`      | string[] | the API versions this Worker serves: `["v1", "v2"]` since 0.6.0; absent on older Workers |

### 6.3 `GET /api/v1/whoami`

Any role. Response `200`:

```json
{
  "project": "shop-frontend",
  "kind": "read",
  "grants": [{ "eco": "npm", "package": "@acme/sdk", "versions": "2.*", "transitive": true }],
  "roles": ["read"],
  "access": {
    "read": [{ "eco": "npm", "package": "@acme/sdk", "versions": "2.*", "transitive": true }]
  },
  "include_public": false
}
```

`roles` are the roles this token may use: the credential's roles within the scope of the secret
that authenticated the request. `access` has one list of grants per such role (`read`,
`publish`, `yank`, `delete`); it has no key for a role the token may not use, and is `{}` for a
token that has only `admin`. `include_public` is `true` when the token reads with the public
grants too (2.4): the credential has the flag and the token may use `read`; `access.read` still
lists only the credential's own grants. `kind` and `grants` are the legacy view: `admin` and `[]` when the
token may administer, otherwise `read` and its grants when it may read, otherwise `publish`,
`yank` or `delete` (in that order) and its grants.

A publish login token (2.6) adds `"scopes": [{ "eco", "package", "version" }]`, the only
versions it may publish. A yank, unyank or delete login token adds `"ops": [{ "op", "eco", "package",
"version"? }]`, the only operations it may perform. Its roles depend on the credential's login
scope. When the scope includes `admin` (an admin approval), `roles` is `["admin"]`, `access` is
`{}`, the legacy `kind` is `admin` and `grants` is `[]`. Otherwise (a yank or delete role
approval) `roles` holds the role its operations need (`["yank"]` for yank and unyank,
`["delete"]` for delete), `kind` is that role, `grants` are the credential's current grants for
it, and `access` has that one key, e.g. `{ "yank": [ … ] }`. A client tells the two apart by
`roles` (or `kind`): `admin` against `yank` / `delete`.

`project` is `[<source>.]<project>` (e.g. `okta.shop-frontend` for a provider-backed
credential); for an `_:gh.<jwt>` token it is the resolved project name, never `_` (2.5). Grants are returned as stored, in the shared syntax (5.1.1), with `transitive`; they are `[]` for `admin`. Only **active** grants are listed: an inactive grant left by the translation of 0.5.0 grants (5.4) takes no part in any access decision and is not shown here, and `whoami` has no `migrationIssues`. For a client older than the first release with OCI support, `oci` grants are left out of `grants` and `access`, and `oci` entries out of `scopes` and `ops` (section 3).

### 6.4 `POST /api/v1/publish/init`

Role `publish`. Validates the declaration, checks the grant and immutability (or the append
rules, 6.4.1), stores the declaration in staging and returns one presigned upload URL per file.

Request:

| Field      | Type     | Required | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------- | -------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eco`      | string   | yes      | `composer`, `npm`, `cargo`, `generic`, `nuget`, `swift`, `maven` or `oci`; must be enabled in `ECOSYSTEMS`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `name`     | string   | yes      | package name: composer `vendor/package` (lower case), npm `@scope/name` (scoped names only), cargo crate name (`^[a-z][a-z0-9_-]{0,63}$`), generic `[a-z0-9][a-z0-9._-]*` with an optional single group segment (`acme/plugin-foo`) and without `__` anywhere (R2 keys encode `/` as `__`, so `acme__x` would collide with `acme/x`), nuget the package id as in the `.nuspec` (`[A-Za-z0-9_.-]{1,100}`), swift `<scope>.<name>` (`scope` `[a-zA-Z0-9-]{1,39}`, `name` `[a-zA-Z0-9_-]{1,100}`), maven `<groupId>:<artifactId>` (`groupId` dot-separated segments of `[A-Za-z0-9_-]`, `artifactId` `[A-Za-z0-9_.-]+`), oci the repository name (below) |
| `version`  | string   | yes      | version, see 5.2                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `files`    | object[] | yes      | the files of this upload, see below; at least 1 and at most the limit of the ecosystem (below), names unique                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `manifest` | object   | yes      | ecosystem-native metadata, or the free-form `meta` for generic; see below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `tag`      | string   | no       | npm only: dist-tag to point at this version. Default `latest`; for a prerelease version without `tag` the default is `next`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `append`   | boolean  | no       | default `false`; `true` adds files to an existing version, generic only (6.4.1)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

`tag` must match `^[a-z][a-z0-9._-]{0,63}$` and must not itself be a valid semver range (for
example `v1` or `x`); sending it for any ecosystem other than npm is `400 invalid_request`
(the manual tags of an `oci` publish travel in `manifest.tags`, below).

Limits of one upload. The request body is at most 4 MiB for every ecosystem (1.2):

| Ecosystem                                                        | Files in `files` | Further limits                                                                                                 |
| ---------------------------------------------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------- |
| `composer`, `npm`, `cargo`, `generic`, `nuget`, `swift`, `maven` | 1 to 64          | the rules per ecosystem below                                                                                  |
| `oci`                                                            | 1 to 512         | at most 64 entries in `manifest.manifests`; `sha256` digests only; a graph of at most two levels (rules below) |

More files or manifests than the limit of `oci` is `400 invalid_request`, and the message names
the limit; the limit of the other ecosystems binds clients, but the Worker does not check it yet. `size` is limited per file by `MAX_UPLOAD_BYTES` in every ecosystem.

Each entry of `files`:

| Field     | Type    | Required | Description                                                                                                                                                                                                                                                      |
| --------- | ------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`    | string  | yes      | file name, `[A-Za-z0-9._+-]{1,255}`, unique within the request (compared byte for byte); `.`, `..`, `manifest.json`, `meta.json` and names starting with `_` are reserved and rejected; swift manifest variants may also contain `@` (`Package@swift-5.9.swift`) |
| `size`    | integer | yes      | size in bytes, `1 ≤ size ≤ MAX_UPLOAD_BYTES` (default 536870912) for each file individually; above → `413 payload_too_large`. There is no limit on the total of all files.                                                                                       |
| `sha256`  | string  | yes      | SHA-256 of the file, 64 lower-case hex characters                                                                                                                                                                                                                |
| `role`    | string  | no       | the file's role, see below; ignored for generic                                                                                                                                                                                                                  |
| `labels`  | object  | no       | generic only, see below; ignored for the other ecosystems                                                                                                                                                                                                        |
| `digests` | –       | –        | not sent: extra digests are computed by the Worker (6.5); the field is ignored                                                                                                                                                                                   |

Rules per ecosystem:

- **composer, npm, cargo**: exactly one file with `role: "archive"`; a single file without
  `role` is treated (and stored) as `archive`. The archive's name ends in `.zip` (composer)
  or `.tgz` (npm); for cargo it is exactly `<name>-<version>.crate`. No other roles are defined, so a second file, or a file
  with another role, is `400 invalid_request`. `labels` is ignored and not stored.
- **nuget**: exactly one file with `role: "archive"`, a `.nupkg` named
  `<id>.<version>.nupkg` in lower case, and optionally one file with `role: "symbols"`, a
  `.snupkg` with the same base name. `<version>` in the file name may be the version as sent
  or its normalised form. A single file without `role` is treated as `archive`; any other file
  is `400 invalid_request`. `labels` is ignored and not stored.
- **swift**: exactly one file with `role: "archive"`, the source archive produced by
  `swift package archive-source`, named `<name>-<version>.zip`; one file with
  `role: "manifest"` named `Package.swift`; and any number of further `manifest` files named
  `Package@swift-<X[.Y[.Z]]>.swift`. Any other file is `400 invalid_request`. `labels` is
  ignored and not stored.
- **maven**: files named `<artifactId>-<version>[-<classifier>].<ext>`. The Worker derives
  each file's role from its name (a `role` sent by the client must agree, otherwise
  `400 invalid_request`): `pom` for `<artifactId>-<version>.pom` (required, exactly one);
  `archive` for the main artifact without a classifier whose extension follows the POM's
  `<packaging>` (`jar`, `aar`, `war`, …; optional, absent for `pom` packaging such as BOMs);
  `sources` for `-sources.jar`; `javadoc` for `-javadoc.jar`; `module` for `.module` (Gradle
  Module Metadata); `extra` for anything else (e.g. other classifiers or `.asc` signatures).
  Names ending in `.md5`, `.sha1`, `.sha256` or `.sha512` are rejected, because the Worker
  serves those checksums itself (11.4). The maven adapter declares
  `digests: ["sha1", "md5", "sha512"]` (6.5). `labels` is ignored and not stored.
- **generic**: any number of files; `role` is ignored and not stored. `labels` is an optional
  object mapping strings to strings: at most 32 entries, keys `[a-z0-9][a-z0-9._-]{0,63}`,
  values strings of at most 256 characters; anything else is `400 invalid_request`. Labels are
  stored as sent (`{}` when absent) and are not interpreted, only filtered on (8.1).
- **oci**: the files are **all blobs of the image graph**: the root manifest, the platform
  manifests of an index, every config and every layer. Each file is named `sha256-<hex>`,
  where `<hex>` is its own `sha256`, and has the `role` `manifest`, `config` or `layer`
  (required; a role that disagrees with the graph is `400 invalid_request`). `labels` is
  ignored and not stored. The Worker verifies the digest of every manifest body sent in
  `manifest.manifests` and walks the graph itself:
  - only `sha256` digests are accepted;
  - the graph has at most two levels: the root is an image (or artifact) manifest, or an index
    whose entries are such manifests; an index inside an index is refused;
  - every declared file must be reachable from the root, and every descriptor of the graph
    (configs, layers, the manifests of an index) must be declared in `files` with the same
    size and digest; a descriptor that occurs more than once is counted once;
  - an index may name one manifest for several platforms, but not twice for the same platform
    (two entries without a `platform` count as the same);
  - every `mediaType` and `artifactType` follows the grammar of RFC 6838, 4.2 (`type/subtype`
    without parameters, at most 127 characters each); an empty `artifactType` counts as none;
  - `architecture`, `os`, `os.version` and `variant` of a `platform` are at most 255 characters
    each, and `os.features` and `features` at most 64 strings of that length; other fields of it
    are not kept in the metadata;
  - the `annotations` of one manifest or descriptor are at most 256 KiB, and the metadata the
    Worker keeps of a version (the annotations, types and platforms of its manifests, with an
    entry's annotations merged over those of its manifest) at most 1 MiB, both as JSON in UTF-8;
  - the `subject` of a manifest is not a declared file;
  - every file with the role `manifest` has exactly one entry in `manifest.manifests`, and
    the reverse.

  A violation is `400 invalid_request`, and the message names the rule or the limit.

`name` and `version` for **oci**:

- `name` is the repository name: one or more `/`-separated segments, each
  `[a-z0-9]+((\.|_|-+)[a-z0-9]+)*` (the name grammar of the OCI distribution specification,
  lower case), at most 214 characters in total and without `__` anywhere (R2 keys encode `/`
  as `__`).
- `version` is the immutable version name (5.2). These names are refused with
  `400 invalid_request`: the names of the automatic tags (`latest`, `N`, `N.M`, `vN`, `vN.M`;
  14.2), and the internal names (`untagged-sha256-…`, `sha256-<hex>`, `sha256-<hex>.sig`,
  `.att`, `.sbom`) unless they are used as follows. A publish without a version name of its
  own (one that sets only manual tags, or a referrer with a `subject`) sends
  `untagged-sha256-<hex of the root digest>`. A legacy cosign artifact (spec, "OCI module")
  is sent under its cosign name, `sha256-<hex of the subject digest>.sig`, `.att` or `.sbom`; a
  `subject` in its root manifest must be the same digest, and its files must not include that
  digest as a manifest. A root manifest with a `subject` under any other version name is
  `400 invalid_request`. Only the root counts: a `subject` in a platform manifest of an index
  changes nothing.
  The Worker derives the kind of the version (`image`, `untagged`, `referrer`) and stores it
  in the manifest. A version name that is a manual tag of the repository is
  `409 tag_conflict`.
- A referrer (a root manifest with a `subject`, or a legacy cosign artifact) is authorised
  through the owners of its subject, the versions of the repository that contain the subject
  digest: at least one owner must be covered by the credential's `publish` grants and, for a
  login token, by its `scopes`; otherwise, and when the subject has no owner at all,
  `403 forbidden`. A credential that may publish no version of the repository at all gets that
  answer before the repository is looked at. The referrer's own version name needs no grant and no scope: the approval for
  an image covers its referrers. When an owner is a referrer itself, its own owners count. A
  subject with 16 referrers already (both kinds together) is `409 referrer_limit`. A referrer
  cannot have manual tags: `manifest.tags` that is not empty is `400 invalid_request`.

`manifest` per ecosystem:

- **composer**: the complete `composer.json` of the version as a JSON object. `name` is
  required and must equal `name`. If it contains `version`, that must equal `version`. The
  Worker adds `version`, `version_normalized`, `time`, `published-time` and `dist` itself when
  building the index (12); a `time` or `published-time` in the manifest is ignored.
- **npm**: the `package.json` found inside the tarball (`package/package.json`), as a JSON
  object. `name` and `version` must equal the request's `name` and `version`. The Worker adds
  `_id` and `dist` (`tarball` pointing to the Worker, see 12.1, and `integrity` as
  `sha256-<base64>` of the verified digest) itself; fields starting with `_` are dropped.
- **cargo**: one cargo sparse-index line without the fields the Worker computes (`cksum`,
  `yanked`, `v`), produced by the CLI from `cargo metadata`:

  ```json
  {
    "name": "acme-core",
    "vers": "1.4.2",
    "deps": [
      {
        "name": "serde",
        "req": "^1.0",
        "features": ["derive"],
        "optional": false,
        "default_features": true,
        "target": null,
        "kind": "normal",
        "registry": "https://github.com/rust-lang/crates.io-index",
        "package": null
      }
    ],
    "features": { "default": ["std"], "std": [] },
    "features2": { "json": ["dep:serde_json"] },
    "links": null,
    "rust_version": "1.75"
  }
  ```

  - `name`, `vers`: required, equal to the request's `name` and `version`.
  - `deps`: required array in the index shape: `name` is the name used in code (the rename
    when the dependency is renamed) and `package` is the real crate name when renamed,
    otherwise `null`; `req` is the requirement as written; `kind` is `normal`, `dev` or
    `build`; `target` is the `cfg(…)` or triple string or `null`; `registry` is the index URL
    of the dependency's registry, or `null` when it comes from this registry. Dependencies
    from crates.io use `https://github.com/rust-lang/crates.io-index`.
  - `features`: required object; `features2` optional object holding the features that use the
    `dep:` or `pkg?/feature` syntax, split exactly like `cargo publish` does. The Worker
    always serves index lines with `v: 2` (12.2).
  - `links`, `rust_version`: optional, string or `null`.
  - `cksum` is the `sha256` of the archive file.

- **generic**: the version's `meta`: any JSON object, possibly empty (`{}`), at most 64 KiB
  (65536 bytes) in its compact JSON serialisation as UTF-8; larger is `400 invalid_request`.
  The registry does not interpret it; it stores it unchanged and returns it as `meta` in the
  generic feed (section 8).
- **nuget**: the package metadata, parsed by the CLI from the `.nuspec` inside the `.nupkg`:

  ```json
  {
    "id": "Acme.Sdk",
    "version": "1.2.0",
    "nuspec": "<?xml version=\"1.0\" encoding=\"utf-8\"?><package …>…</package>",
    "description": "Acme SDK for .NET",
    "authors": "Acme",
    "projectUrl": "https://github.com/acme/sdk-dotnet",
    "licenseExpression": "MIT",
    "tags": ["acme", "sdk"],
    "dependencyGroups": [
      {
        "targetFramework": "net8.0",
        "dependencies": [{ "id": "Newtonsoft.Json", "range": "[13.0.1, )" }]
      },
      { "targetFramework": null, "dependencies": [] }
    ]
  }
  ```

  - `id`, `version`: required, equal to the request's `name` and `version` (as sent).
  - `nuspec`: required, the complete `.nuspec` XML as a string. The Worker serves it verbatim
    (9.5).
  - `dependencyGroups`: required array; `targetFramework` is the target framework moniker or
    `null` for a group without one; `dependencies[].id` is a package id and `range` the NuGet
    version range as written in the `.nuspec`.
  - `description`, `authors`, `projectUrl`, `licenseExpression`: optional strings; `tags`:
    optional array of strings.
  - The Worker builds the registration and search responses (9.6, 9.7) from these fields.

- **swift**:

  ```json
  {
    "toolsVersion": "5.9",
    "repositoryURL": "https://github.com/acme/networking",
    "readmeURL": "https://github.com/acme/networking/blob/main/README.md",
    "dumpPackage": { "name": "Networking", "dependencies": [], "…": "…" }
  }
  ```

  - `toolsVersion`: required, the tools version of `Package.swift`.
  - `repositoryURL`, `readmeURL`: optional strings; `repositoryURL` is what
    `GET /swift/identifiers` matches (10.6).
  - `dumpPackage`: required object, the JSON printed by `swift package dump-package`; its
    `dependencies` feed transitive grants (5.3).

- **maven**:

  ```json
  {
    "groupId": "com.acme",
    "artifactId": "sdk",
    "version": "1.4.0",
    "packaging": "jar",
    "pom": "<?xml version=\"1.0\"?><project …>…</project>",
    "dependencies": [
      {
        "groupId": "com.squareup.okhttp3",
        "artifactId": "okhttp",
        "version": "4.12.0",
        "scope": "compile",
        "optional": false
      }
    ]
  }
  ```

  - `groupId`, `artifactId`, `version`: required, equal to the request's `name` and
    `version`.
  - `packaging`: required, the POM's `<packaging>` (`jar` when the POM has none).
  - `pom`: required, the effective POM as an XML string (no `<parent>`, no unresolved
    `${…}` properties).
  - `dependencies`: required array; `scope` is `compile`, `runtime`, `provided`, `test` or
    `import`; `optional` is a boolean; `version` is a version or a range as written, or
    `null` (or absent) when the POM leaves it to an imported BOM; such a dependency takes no
    part in transitive access (5.3).

- **oci**:

  ```json
  {
    "root": "sha256:05b3abf2579a5eb66403cd78be557fd860633a1fe2103c7642030defe32c657f",
    "manifests": [
      {
        "digest": "sha256:05b3abf2579a5eb66403cd78be557fd860633a1fe2103c7642030defe32c657f",
        "mediaType": "application/vnd.oci.image.manifest.v1+json",
        "body": "eyJzY2hlbWFWZXJzaW9uIjoyLCJtZWRpYVR5cGUiOiJhcHBsaWNhdGlvbi92bmQub2NpLmltYWdlLm1hbmlmZXN0LnYxK2pzb24iLCAi4oCmIjogIuKApiJ9"
      }
    ],
    "tags": ["stable"]
  }
  ```

  - `root`: required, the digest of the root manifest (`sha256:<64 lower-case hex>`); it must
    be one of `manifests`.
  - `manifests`: required, 1 to 64 entries, one for every manifest of the graph (the root and,
    for an index, each of its platform manifests). `digest` is the manifest's digest,
    `mediaType` its media type, and `body` the base64 (standard alphabet, padded) of its
    **exact bytes**. The Worker checks that the SHA-256 of the decoded bytes equals `digest`
    and stores and serves exactly these bytes: nothing is re-serialised. The same manifest is
    also declared in `files` and uploaded like every other blob.
  - `tags`: optional array of manual tags (14.2) to point at this version when it is
    committed, each valid as in 6.31. Every tag needs the `publish` grant (and login-token
    scope) for the version it points at now, if any, as well as for the new version; a tag
    whose name is a version of the repository is `409 tag_conflict`.

Example request (npm):

```json
{
  "eco": "npm",
  "name": "@acme/sdk",
  "version": "2.3.1",
  "files": [
    {
      "name": "sdk-2.3.1.tgz",
      "size": 48213,
      "sha256": "9f2c4e0a1b3d5f7092a4c6e8b0d2f4a6c8e0b2d4f6a8c0e2b4d6f8a0c2e4b6d8",
      "role": "archive"
    }
  ],
  "manifest": { "name": "@acme/sdk", "version": "2.3.1", "main": "dist/index.js" },
  "tag": "latest"
}
```

Example request (generic, one job of a CI matrix):

```json
{
  "eco": "generic",
  "name": "acme/plugin-foo",
  "version": "1.4.0",
  "files": [
    {
      "name": "plugin_foo-x86_64-pc-windows-msvc.dll",
      "size": 1048576,
      "sha256": "2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae",
      "labels": { "platform": "x86_64-pc-windows-msvc", "kind": "library" }
    }
  ],
  "manifest": { "minAppVersion": "3.2" },
  "append": true
}
```

Example request (oci, a single-platform image whose layer the repository already has):

```json
{
  "eco": "oci",
  "name": "acme/api",
  "version": "1.4.2",
  "files": [
    {
      "name": "sha256-05b3abf2579a5eb66403cd78be557fd860633a1fe2103c7642030defe32c657f",
      "size": 1024,
      "sha256": "05b3abf2579a5eb66403cd78be557fd860633a1fe2103c7642030defe32c657f",
      "role": "manifest"
    },
    {
      "name": "sha256-b79606fb3afea5bd1609ed40b622142f1c98125abcfe89a76a661b0e8e343910",
      "size": 2311,
      "sha256": "b79606fb3afea5bd1609ed40b622142f1c98125abcfe89a76a661b0e8e343910",
      "role": "config"
    },
    {
      "name": "sha256-dac1d7cfa95021764849fd102524e141488c5e3a90f861dbb5a12d9ac8584f85",
      "size": 29124811,
      "sha256": "dac1d7cfa95021764849fd102524e141488c5e3a90f861dbb5a12d9ac8584f85",
      "role": "layer"
    }
  ],
  "manifest": {
    "root": "sha256:05b3abf2579a5eb66403cd78be557fd860633a1fe2103c7642030defe32c657f",
    "manifests": [
      {
        "digest": "sha256:05b3abf2579a5eb66403cd78be557fd860633a1fe2103c7642030defe32c657f",
        "mediaType": "application/vnd.oci.image.manifest.v1+json",
        "body": "eyJzY2hlbWFWZXJzaW9uIjoyLCAi4oCmIjogIuKApiJ9"
      }
    ]
  }
}
```

Response `200`:

```json
{
  "uploadId": "01JBX9T6Q4ZK3M8N2P5R7S9V0W",
  "expires": "2026-10-28T10:22:00Z",
  "uploads": [
    {
      "name": "sdk-2.3.1.tgz",
      "putUrl": "https://<account>.r2.cloudflarestorage.com/<bucket>/_staging/01JBX9T6Q4ZK3M8N2P5R7S9V0W/sdk-2.3.1.tgz?X-Amz-Algorithm=AWS4-HMAC-SHA256&…",
      "headers": {
        "content-length": "48213",
        "x-amz-checksum-sha256": "nyxOChs9X3CSpMbosNL0psjgstT2qMDitNb4oMLkttg="
      }
    }
  ]
}
```

| Field      | Type     | Description                                                                                                                    |
| ---------- | -------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `uploadId` | string   | opaque identifier, `[A-Za-z0-9_-]{16,64}`; pass it to `commit`                                                                 |
| `expires`  | string   | when every `putUrl` of this upload stops working: 10 minutes after `init`, for `oci` 12 hours                                  |
| `uploads`  | object[] | one entry per file of the request, in the same order (for `oci`: per file that is not in `present`)                            |
| `present`  | string[] | `oci` only, always present there: the names of the declared files that need no upload (below); absent for the other ecosystems |

Each entry of `uploads`:

| Field     | Type   | Description                                                                                  |
| --------- | ------ | -------------------------------------------------------------------------------------------- |
| `name`    | string | the file name from the request                                                               |
| `putUrl`  | string | presigned SigV4 `PUT` URL on the R2 S3 endpoint; the host is not the Worker's host           |
| `headers` | object | exactly `content-length` (decimal string) and `x-amz-checksum-sha256` (base64 of the digest) |

Every file is uploaded with `PUT <putUrl>` of its entry, with the file bytes as the body and
exactly the headers from its `headers` (plus `Host`). The CLI must send a fixed-length body (no
chunked transfer encoding), must not add `x-amz-*` or `Content-Type` headers, and must not
modify `putUrl`. The signature covers both headers, so R2 rejects any other content. R2 answers
`200` on success. The files may be uploaded in any order, also in parallel.

For **oci** the response to the example above is:

```json
{
  "uploadId": "01JBX9T6Q4ZK3M8N2P5R7S9V0W",
  "expires": "2026-10-28T22:12:00Z",
  "present": ["sha256-dac1d7cfa95021764849fd102524e141488c5e3a90f861dbb5a12d9ac8584f85"],
  "uploads": [
    {
      "name": "sha256-05b3abf2579a5eb66403cd78be557fd860633a1fe2103c7642030defe32c657f",
      "putUrl": "https://<account>.r2.cloudflarestorage.com/<bucket>/oci/blobs/acme__api/sha256/05b3abf2579a5eb66403cd78be557fd860633a1fe2103c7642030defe32c657f/01JBX9T6Q4ZK3M8N2P5R7S9V0W?X-Amz-Algorithm=AWS4-HMAC-SHA256&…",
      "headers": { "content-length": "1024", "x-amz-checksum-sha256": "…" }
    },
    {
      "name": "sha256-b79606fb3afea5bd1609ed40b622142f1c98125abcfe89a76a661b0e8e343910",
      "putUrl": "https://<account>.r2.cloudflarestorage.com/<bucket>/oci/blobs/acme__api/sha256/b79606fb3afea5bd1609ed40b622142f1c98125abcfe89a76a661b0e8e343910/01JBX9T6Q4ZK3M8N2P5R7S9V0W?X-Amz-Algorithm=AWS4-HMAC-SHA256&…",
      "headers": { "content-length": "2311", "x-amz-checksum-sha256": "…" }
    }
  ]
}
```

- `present` lists the files the caller does not upload: blobs that a version **inside the
  caller's `publish` scope** (its `publish` grants and, for a login token, its `scopes`)
  already references. A blob the repository holds only in versions outside that scope is not
  `present`: the caller uploads it, and the upload is its proof of holding the content.
  Neither is a blob whose object is damaged or has no SHA-256 stored in R2 (after a restore that
  dropped the checksums): uploaded once more it has one.
- `uploads` lists every other file. Each `putUrl` points at an object key of this upload alone
  (`oci/blobs/<repo>/sha256/<hex>/<uploadId>`), not at staging: R2 stores and enforces the
  SHA-256 of the presigned `PUT`, so the object is final once uploaded and `commit` copies
  nothing. Every declared file is in exactly one of the two lists; the client must treat a
  file that is in neither as an error.
- `present` is advisory until `commit`: a blob can stop being available in between, and
  `commit` then answers `409 upload_stale` (6.5).

Errors: `400 invalid_request` (validation, name or version mismatch with `manifest`, `append`
for an ecosystem other than generic; a name whose storage keys already hold another package's
manifests, 1.3, without naming the other package), `403 forbidden` (no `publish` grant covering
the name and version), `409 version_exists`, `409 version_closed`, `409 file_exists`,
`413 payload_too_large`. For `oci` also `409 tag_conflict`, `409 referrer_limit`,
`426 client_too_old` (section 3), `429 rate_limited` (the repository is being deleted, or its
state document is written too often) and `503 repository_unavailable`.

A pending `init` reserves neither the version nor the file names: two uploads of the same
version may coexist, and `commit` checks the rules again (6.5). Uncommitted uploads are deleted
by the hourly cron after 24 hours. For `oci` a `PUT` has to start within 12 hours of `init` (one
that has started may finish later) and the upload has to be committed within 23 hours; until then
neither the cron nor garbage collection touches it. The first
`init` of an `oci` repository creates its state document. `--dry-run` stops after this call.

#### 6.4.1 Appending files to an existing version

A CI matrix that builds one file per job publishes them as one version by sending
`append: true` from every job:

- Only generic supports it. `append: true` for any other ecosystem is `400 invalid_request`,
  whether or not the version exists. `append: false` (or no `append`) is accepted everywhere.
- On a version that does not exist, `append: true` behaves exactly like a normal publish.
- On an existing version it is allowed when `published` is less than `APPEND_WINDOW_HOURS`
  (default 24) hours ago and the version is not yanked, otherwise `409 version_closed`; and
  when every file name is new in the version, otherwise `409 file_exists`.
- The grant check is the same as for a new version. `manifest` is validated but ignored: the
  version keeps the `meta` of its first publish. `published` and `publishedBy` do not change.
- Without `append`, an existing version is `409 version_exists`, as for every ecosystem.

A file, once committed, is immutable; appending only adds entries to the version's `files`.

### 6.5 `POST /api/v1/publish/commit`

Role `publish`, and the credential must be the one that called `init`.

Request:

```json
{ "uploadId": "01JBX9T6Q4ZK3M8N2P5R7S9V0W" }
```

The Worker runs `head()` on every staged file and compares it with the declaration, checks
immutability again (for an upload with `append: true`, the rules of 6.4.1), writes the version
manifest (an append adds its entries to `files` with a conditional write, retried on conflict),
copies the files to their final keys, deleting each staged file once copied (computing the
adapter's extra digests on the way, see below), records its result as pending, writes the
computed digests into the manifest, rebuilds the package index (and npm dist-tags) and records
the result as settled. When the copy fails, the commit deletes its manifest again (an append
removes its file entries again) and rebuilds the package, because other requests may have
indexed the provisional manifest in the meantime.

Extra digests: an adapter may declare a static list of algorithms (`digests`, any of `sha1`,
`md5`, `sha512`) for ecosystems whose clients verify more than SHA-256. `init` records the
list in the staging declaration, and `commit` computes those digests while streaming each
staged object to its final key (a `DigestStream`) and stores them as `files[].digests`
(lower-case hex) in the manifest. Listings (6.6–6.8) and the generic feed return `digests`
when present; `reindex` (6.11) never recomputes them. `sha256` stays mandatory and separate:
it is declared by the client, enforced by the presigned `PUT` and checked at `commit`. The Composer adapter declares `sha1`; NuGet declares `sha512`; the Maven adapter declares `sha1`, `md5` and
`sha512` (see 6.4). Administrators may also enrich existing manifests through
`backfill-digests` (6.11.1), without changing the artifact bytes.

The rules are checked against the state at commit time. Without `append`, the first commit of
a version wins and later ones get `409 version_exists`. With `append`, a commit that finds the
version already published (for example by a parallel job of the same CI matrix) is applied as
an append when 6.4.1 allows it, and fails with `409 version_closed` or `409 file_exists`
otherwise.

Response `201`:

```json
{
  "eco": "npm",
  "name": "@acme/sdk",
  "version": "2.3.1",
  "url": "https://packages.example.com/npm/@acme/sdk/-/sdk-2.3.1.tgz",
  "files": [
    {
      "name": "sdk-2.3.1.tgz",
      "url": "https://packages.example.com/npm/@acme/sdk/-/sdk-2.3.1.tgz"
    }
  ]
}
```

For generic:

```json
{
  "eco": "generic",
  "name": "acme/plugin-foo",
  "version": "1.4.0",
  "url": "https://packages.example.com/generic/acme%2Fplugin-foo/1.4.0",
  "files": [
    {
      "name": "plugin_foo-x86_64-pc-windows-msvc.dll",
      "url": "https://packages.example.com/generic/acme%2Fplugin-foo/1.4.0/plugin_foo-x86_64-pc-windows-msvc.dll"
    }
  ]
}
```

`name` is the stored name (lower case for nuget and swift; the URLs keep the casing as
published) and `version` the stored version (normalised for nuget). `url` is the archive's download URL in
the ecosystem's native protocol, or the version's URL in the generic feed:

| Eco        | `url`                                                                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `composer` | `<PUBLIC_URL>/composer/dist/<vendor>/<package>/<version>.zip`                                                                  |
| `npm`      | `<PUBLIC_URL>/npm/<name>/-/<unscoped>-<version>.tgz`, whatever the uploaded file was called (12.1)                             |
| `cargo`    | `<PUBLIC_URL>/cargo/dl/<crate>/<version>`                                                                                      |
| `generic`  | `<PUBLIC_URL>/generic/<name>/<version>`                                                                                        |
| `nuget`    | `<PUBLIC_URL>/nuget/flat/<id>/<version>/<id>.<version>.nupkg` (lower case)                                                     |
| `swift`    | `<PUBLIC_URL>/swift/<scope>/<name>/<version>.zip`                                                                              |
| `maven`    | `<PUBLIC_URL>/maven/<group/as/path>/<artifactId>/<version>/<file>` of the `archive`, or of the `.pom` when there is no archive |
| `oci`      | `<PUBLIC_URL>/v2/<name>/manifests/sha256:<hex>`, the root manifest by digest (`<name>` with literal `/`)                       |

`files` lists the files added by this upload (for an append, only the appended ones; the status
is `201` either way), each with its download URL. For generic that is
`<PUBLIC_URL>/generic/<name>/<version>/<file>`; generic names are encoded as described in 8.1.
For composer, npm, cargo, nuget, swift and maven the archive's entry has the same `url` as the
response; the nuget `symbols` file has no download endpoint and its `url` is `null`; a swift
`manifest` file's `url` is `<PUBLIC_URL>/swift/<scope>/<name>/<version>/Package.swift`, with
`?swift-version=<X>` for a variant; every maven file has its own path (11.3).

Errors:

- `400 upload_incomplete`: at least one staged file is missing (its `PUT` never completed).
  Nothing is published and the upload stays as it was: the client may finish the missing
  `PUT`s while the URLs are valid and commit again, or start again from `init`.
- `400 invalid_request`: the name's storage keys now hold another package's manifests (an upload
  without `append`, 1.3; nothing is published), or a repeated `commit` that has to finish its
  rebuild (below) while the ecosystem is not enabled (the result stays unsettled).
- `403 forbidden`: the credential's `publish` grants or the login token's scopes (2.6) do not cover
  the package and version, also on a repeated `commit` that has to finish its rebuild.
- `404 not_found`: `uploadId` unknown, expired (cleaned up) or created by another credential.
- `409 upload_mismatch`: the size or SHA-256 of a staged file differs from the declaration.
  Nothing is published; start again from `init`.
- `409 version_exists`: the version was published after this `init` (upload without `append`).
- `409 version_closed`, `409 file_exists`: an append upload whose rules (6.4.1) no longer hold.

Commit is idempotent: after a successful commit the Worker keeps a small record of the result
under the upload's staging prefix until the cron removes it (24 hours), and a repeated `commit`
with the same `uploadId` returns the same `201` body. A client that lost the response to
`commit` can therefore simply retry it. The record is written as pending once the files are
promoted, together with the digests computed on the way, before the digests are written into the
manifest and the index is rebuilt; a failure to write it does not stop the commit. When writing
the digests into the manifest fails, the commit tries to leave a repair marker (the hourly
cleanup then indexes the version, without the digests) and answers the error; when the rebuild
fails (`500 internal_error`), the result stays pending. When the first write of the record
failed, the commit tries once more to record its result before it answers (an error or `201`);
only when that fails as well does a repeat answer `409 version_exists` (`409 file_exists` or
`version_closed` for an append) although the version is stored, and `backfill-digests` (6.11.1)
adds the digests. A repeated `commit` with the same `uploadId` otherwise fills the stored digests
into the manifest (only into files whose bytes, by SHA-256, are the ones the digests were
computed from, and only where the manifest lacks them: digests the manifest already has win, so a
version deleted and republished meanwhile keeps its own), finishes the rebuild and returns the
`201` body instead of `409 version_exists`. A version deleted between the copy and the digest
write is settled as deleted, and the commit answers `201`. A repeated `commit` that has to finish
runs the same checks as a first commit (role, grants, scopes, and `400 invalid_request` while the
ecosystem is not enabled), and its result stays unsettled until the rebuild succeeds; a repeat of
a settled commit checks nothing. A failure of the final write that marks the result settled, on
a first commit or a repeat, does not fail the commit: it answers `201`, and a stored pending
result stays pending, so a repeat finishes (again) and returns the same body. The hourly cleanup
repairs the index in any case (docs/spec.md, Concurrency).

**Commit of an `oci` upload.** The files are not staged and not copied; the commit is ordered
against garbage collection through the state document of the repository (spec, "OCI module"):

1. The Worker reads the state document and picks the object of every file: an existing object
   for a file that was `present` (still referenced by a version inside the caller's `publish`
   scope and not marked for removal), or the caller's own upload, checked with `head()` (size
   and SHA-256; an object for which R2 has no stored SHA-256 is hashed by the Worker, but only
   when there is no other for the file). It
   checks immutability, the tags, the owners of a referrer's subject and the referrer limit
   again.
2. It writes the version manifest and its index entries under keys of this commit attempt.
   Neither is served yet.
3. It writes the state document conditionally, with the version and the manual tags of this
   publish. This one write publishes: from then on the version, its tags and its blobs are
   served. On a conflict it reads the state again, repeats the checks, and looks again at every
   referenced object if garbage collection has removed any since; when one is gone or marked for
   removal it withdraws what step 2 wrote and answers `409 upload_stale`.
4. It brings `_meta/packages.json` up to date. A failure there does not fail the commit; the
   hourly cron repairs it.

The `201` body has the shape above. `url` is the manifest URL by root digest (table below);
`files` lists every file of the version, also those that were `present`, each with its URL
under `/v2/`: `…/manifests/sha256:<hex>` for a `manifest` file and `…/blobs/sha256:<hex>` for a
`config` or `layer` file. Additional errors:

- `409 upload_stale`: retryable. An object the commit references was removed or marked for
  removal by garbage collection in the meantime, the `init` was more than 23 hours ago (the cron
  recovers an upload after 24), or the repository was deleted (6.10) or recovered (6.11) after
  the `init`, even if it was created again since. Nothing is published; start again from `init`,
  which reports the current `present` list.
- `429 rate_limited`: the state document of the repository is being written too often, or the
  repository is being deleted. Nothing is lost: wait for `Retry-After` and repeat the same
  `commit`.
- `503 repository_unavailable`: the state document is missing (section 4).
- `409 tag_conflict`, `409 referrer_limit`, `403 forbidden` (the tags or the owners of the
  subject are no longer within the `publish` grants or scopes): the rules of 6.4, checked
  again at commit time.

The upload of a large image can outlast the token that `init` was called with (a publish login
token lives 15 minutes, 2.6, a GitHub Actions token less). `commit` accepts any valid token of the
same project that covers the version, so the client gets a new one and commits the same
`uploadId`.

A repeated `commit` with the same `uploadId` returns the same `201` body, as for every
ecosystem. A commit that stopped before step 3 can
be repeated; otherwise the hourly cron removes what it left, and never finishes it.

### 6.6 `GET /api/v1/packages`

Role `read`, `yank`, `delete` or `admin`. Lists packages with their versions. A `yank` or `delete`
credential sees the versions its own grants cover (never `dependencies`, and its `read` grants do
not count); it needs this to find what to yank, unyank or delete. For `read`, the top-level entries
are the packages of the credential's explicit grants with the versions those grants cover;
packages with no such version are omitted. Packages reachable only transitively (5.3) are not
top-level entries: instead every `read` entry carries `dependencies`, the packages and
concrete versions that its grant opens transitively, direct and indirect, flattened per source
package and sorted by name (`[]` when the grant has `transitive: false` or opens nothing). A
package that is also granted explicitly still appears in another entry's `dependencies` when
that entry opens it. With `include_public` (2.4) the public grants count as explicit grants of the
credential, so public packages are top-level entries and a public grant with
`transitive: true` carries `dependencies`. A package that only dependency grants (5.1) cover is
still a top-level entry, with `"dependency": true`, and every `read` entry's `dependencies` also
lists the packages its visible versions depend on, directly or not, in the versions the
credential's dependency grants open. For `admin`, everything is listed and there is no
`dependencies` field.
Yanked versions are included and marked. Ecosystems disabled in `ECOSYSTEMS` are omitted, and
so are `oci` packages for a client older than the first release with OCI support (section 3).

Every version of an `oci` package also carries `oci` (`OciVersion`, section 5): the root
`digest` and `mediaType`, the `kind` (untagged versions and referrers are listed like any other
version) and `tags`, the automatic and manual tags that resolve to this version **for the
caller**, by the rules of 14.2. Automatic tags are computed from the caller's `read` grants
alone (`admin`: from all versions), so `tags` is `[]` for a caller that has only `yank` or
`delete`. Versions of an `oci` package are sorted with the semver-like names first, highest
first (5.2), followed by the other names in byte order. `files` of an `oci` version has only its
root manifest, because the list of a repository is served from its state document alone; the
yank and unyank responses (6.8) carry all files, and the version page of the panel shows them.
`oci` entries never have
`dependencies` entries of their own (`[]` for `read`).

Response `200`:

```json
{
  "packages": [
    {
      "eco": "composer",
      "name": "acme/sdk",
      "versions": [
        {
          "version": "1.2.0",
          "published": "2026-10-28T10:12:00Z",
          "yanked": false,
          "files": [
            { "name": "sdk-1.2.0.zip", "size": 183204, "sha256": "3b1f…", "role": "archive" }
          ]
        }
      ]
    },
    {
      "eco": "generic",
      "name": "acme/plugin-foo",
      "versions": [
        {
          "version": "1.4.0",
          "published": "2026-10-28T11:02:00Z",
          "yanked": false,
          "files": [
            {
              "name": "plugin_foo-x86_64-pc-windows-msvc.dll",
              "size": 1048576,
              "sha256": "2c26…",
              "labels": { "platform": "x86_64-pc-windows-msvc", "kind": "library" }
            }
          ]
        }
      ]
    }
  ]
}
```

Packages are sorted by `eco` and then `name` (byte order); versions by precedence, highest
first. The example above is an `admin` response; a `read` entry looks like this:

```json
{
  "eco": "npm",
  "name": "@acme/sdk",
  "versions": [
    {
      "version": "2.3.1",
      "published": "2026-10-28T10:12:00Z",
      "yanked": false,
      "files": [{ "name": "sdk-2.3.1.tgz", "size": 48213, "sha256": "9f2c…", "role": "archive" }]
    }
  ],
  "dependencies": [
    { "name": "@acme/http", "constraints": ["^1.1"], "versions": ["1.4.0", "1.1.0"] },
    { "name": "@acme/log", "constraints": ["~0.3.0", "^0.3.2"], "versions": ["0.3.5", "0.3.2"] }
  ]
}
```

For nuget and swift, `name` is the name with the casing of the manifest of the highest version
the caller may see (the order of the list follows the lower-case name). `dependencies[].name`
is the stored (lower-case) name.

### 6.7 `GET /api/v1/packages/<eco>/<name>`

Role `read`, `yank`, `delete` or `admin`. Response `200`: one `Package` object (same filtering and
`dependencies` as 6.6, for `oci` also `files` with the root manifest only), e.g.
`GET /api/v1/packages/npm/%40acme%2Fsdk`:

```json
{
  "eco": "npm",
  "name": "@acme/sdk",
  "versions": [
    {
      "version": "2.3.1",
      "published": "2026-10-28T10:12:00Z",
      "yanked": false,
      "files": [{ "name": "sdk-2.3.1.tgz", "size": 48213, "sha256": "9f2c…", "role": "archive" }]
    }
  ]
}
```

Errors: `404 not_found` when the package does not exist or, for `read`, when no version of it
is covered by an explicit grant (a package reachable only transitively is listed under the
`dependencies` of its source package instead), and for a name that is an alias of another
package (1.3).

### 6.8 `POST /api/v1/packages/<eco>/<name>/<version>/yank`

Role `yank` (within its `yank` grants, 5.1) or `admin`. No body. A `yank` credential outside its
grants gets `403 forbidden`. Marks the version as yanked: it disappears from the composer and npm
indexes, is listed with `yanked: true` in the cargo index, is left out of the generic feed
unless `?include=yanked` (section 8) and gets `listed: false` in the NuGet registration while
the flat container keeps it (section 9). For swift it carries a `problem` in the release list
and its metadata answers `410` (section 10); for maven it disappears from
`maven-metadata.xml` (section 11). Its files stay downloadable, so consumers' lockfiles keep
working. An npm dist-tag pointing at it moves to the highest remaining stable version.
Yanking an already yanked version succeeds. A yanked generic version is closed for appending. For oci the version disappears from `tags/list`, no automatic or manual tag resolves to it and a pull by its name answers `404`, while a pull by digest keeps working (section 14); a manual tag pointing at it keeps its assignment. `unyank` (6.8.1) reverses it.

Response `200`: the `PackageVersion` plus `eco` and `name`:

```json
{
  "eco": "npm",
  "name": "@acme/sdk",
  "version": "2.3.1",
  "published": "2026-10-28T10:12:00Z",
  "yanked": true,
  "files": [{ "name": "sdk-2.3.1.tgz", "size": 48213, "sha256": "9f2c…", "role": "archive" }]
}
```

Errors: `404 not_found` (package or version, also an alias of another package, 1.3).

### 6.8.1 `POST /api/v1/packages/<eco>/<name>/<version>/unyank`

Role `yank` (within its `yank` grants, 5.1) or `admin`. No body. A `yank` credential outside its
grants gets `403 forbidden`. Clears the yanked flag of a version set by 6.8 (the reverse of
yank): the version is offered again in every index exactly as before the yank. The composer and
npm indexes list it again, the cargo index has `yanked: false`, the generic feed lists it without
`?include=yanked` (section 8), its NuGet registration has `listed: true` (section 9), swift drops
the `problem` and its metadata answers again (section 10), and maven lists it in
`maven-metadata.xml` (section 11), and an oci version is listed and resolved by tags again,
including a manual tag whose assignment still exists (section 14). An npm dist-tag that the version asked for when it was
published points at it again if it is the highest version asking for that tag, since dist-tags
are derived from the manifests. A generic version accepts appended files again only while its
append window (`APPEND_WINDOW_HOURS`, counted from publication) is still open.

Unyanking a version that is not yanked succeeds and changes nothing.

Response `200`: the `PackageVersion` plus `eco` and `name`, as for 6.8:

```json
{
  "eco": "npm",
  "name": "@acme/sdk",
  "version": "2.3.1",
  "published": "2026-10-28T10:12:00Z",
  "yanked": false,
  "files": [{ "name": "sdk-2.3.1.tgz", "size": 48213, "sha256": "9f2c…", "role": "archive" }]
}
```

Errors: `404 not_found` (package or version, also an alias of another package, 1.3) and `403 forbidden`.

### 6.9 `DELETE /api/v1/packages/<eco>/<name>/<version>`

Role `delete` (within its `delete` grants, 5.1) or `admin`; `403 forbidden` outside the grants.
No body. Deletes the manifest and all files of the version and rebuilds the
index; consumers' lockfiles that point at it stop working, and the version can be published
again. Dist-tags move as for yank.

For `oci` the blobs are shared, so a delete removes the version and not the blobs. One
conditional write of the state document deletes the version with the manual tags that point at
it and records its blobs as garbage-collection candidates; its manifest and index entries are
then removed. Unless referrers are affected (below) the request runs no collection: the hourly
cron (or 6.33) deletes the blobs that no
other version references, not earlier than 24 hours after their upload. A version whose manifest
is missing or damaged can be deleted too; only 6.33 then finds its blobs. A referrer is removed
with the version only when the version was the last owner of its subject. When it
may have been, the request runs collection with a small budget; what that does not finish the hourly
cron does. A referrer without an owner cannot be read from the delete on, but 6.6 lists it until
it is removed. Additional errors of `oci`: `429 rate_limited`, `503 repository_unavailable`.

Response `200`:

```json
{ "eco": "npm", "name": "@acme/sdk", "version": "2.3.1", "deleted": true }
```

Errors: `404 not_found` (also an alias of another package, 1.3). After a `500` the version may
already be deleted, so repeating the request answers `404`; the hourly cleanup completes the
rebuild of the index. The delete's own repair marker is removed on a best-effort basis: the
request answers `200` once the objects are deleted and the rebuild settled, and the hourly
cleanup settles and removes a leftover marker.

### 6.10 `DELETE /api/v1/packages/<eco>/<name>`

Role `delete` (with a `delete` grant for the package that covers all versions, `versions: *`,
5.1) or `admin`; `403 forbidden` otherwise. No body. Deletes every version, the package's
indexes and its entry in `_meta/packages.json`. When another package's manifests share the
storage keys (1.3), only this package's versions are deleted and the shared index files go to
another package under the keys. Confirmation (typing the name) is the client's responsibility.
For `oci` the Worker first checks the manifests of the versions: it reads up to 300 completely
and looks whether the others exist (one that is missing, or cannot be read and validated, stops
the delete with `500 internal_error`, and nothing is removed: delete that version
first, 6.9), then marks the state document as being deleted. From that write on nothing of the
repository is served and `init` and every change answer `429 rate_limited`. Then the index, the
blobs and the manifests are removed, and last the state document is reset to an empty one; it is
never removed, and uploads begun before cannot be committed any more (`409 upload_stale`). The
request answers `200` once the mark is set: what it cannot remove within its budget the hourly
cron removes, and repeating the request continues the work, too. A repository whose state
document is missing is `503 repository_unavailable`.

Response `200`:

```json
{ "eco": "composer", "name": "acme/sdk", "deletedVersions": ["1.2.0", "1.1.0"] }
```

Errors: `404 not_found` when the package has neither manifests of its own (manifests of another
package under the same keys do not count, 1.3) nor an entry in `_meta/packages.json`. After a
`500` the versions may already be deleted; the hourly cleanup completes the rebuild of the
index, and a leftover repair marker of a finished delete is settled and removed by it too.

### 6.11 `POST /api/v1/packages/<eco>/<name>/reindex`

Role `admin`. No body. Rebuilds the package's index files from the listing of its manifests.
It does not touch the manifests themselves (for example, it never recomputes `digests`).

Response `200`:

```json
{ "eco": "composer", "name": "acme/sdk", "manifests": 2 }
```

`manifests` is the number of version manifests the index was built from. Errors:
`404 not_found` when the package has no manifests or they belong to another package (1.3).

For `oci`, the publish and the delete of a version write and remove its index entries
themselves, and `reindex` writes the entries of all live versions again from their manifests. It
only adds; entries that belong to no version are found by 6.33. The versions, yanks and manual tags in the state document are not changed; its garbage
collection bookkeeping is renewed, so that collection starts afresh after a restore from a
backup. The entries of referrers (14.7) are included. The
optional body `{ "cursor": "<opaque>" }` continues a reindex, which works in steps:

```json
{ "eco": "oci", "name": "acme/api", "manifests": 40, "damaged": [], "cursor": "…" }
```

- `cursor` is a string while more steps remain and `null` when the reindex is complete. Clients
  repeat the call with the returned cursor until it is `null`.
- `manifests` counts the manifests read so far.
- `damaged` lists the versions this step could not index, because their manifest is missing or
  damaged. They can only be deleted (6.9).

**Recovery.** When the state document is missing but version manifests exist
(`503 repository_unavailable` everywhere else), `reindex` rebuilds it: of every version it adopts
the newest manifest whose blobs are all there, and after the last step the repository is
available again. **All yanks and manual tags are lost**, and a publish or delete that had been
interrupted may turn out as completed or undone. The responses have two more fields,
`"recovered": true` and a `message` that says so, and `damaged` lists the versions that could not
be adopted. Nothing is deleted; 6.33 finds what was not adopted.
For 6.34 and retention the age of every version counts from the recovery, which leaves time to
set the tags again.

Additional errors of `oci`: `400 invalid_request` (a `cursor` that is malformed or cannot be
continued any more: start again without one), `429 rate_limited`.

### 6.11.1 `POST /api/v1/packages/<eco>/<name>/<version>/backfill-digests`

Role `admin`. No body. Reads each file missing an adapter-declared digest from R2 and
computes the missing digests while streaming. It verifies the stored size and SHA-256
against the manifest before persisting any change. Existing digests, publication metadata,
yank state and archive bytes are preserved. An adapter without extra digests is a no-op; for `oci`
the endpoint only checks that the version exists and answers `"updated": false`.

Response `200`:

```json
{ "eco": "composer", "name": "acme/sdk", "version": "1.0.0", "updated": true }
```

`updated` is false if there were no missing digests (including a concurrent backfill that
finished first). The manifest is updated conditionally, preserving a concurrent yank; a deleted
manifest is never recreated, and a changed publication or file declaration aborts the operation.
No partial digests are persisted if any file fails verification. Errors: `404 not_found` for an
unknown version, a missing artifact or an alias of another package (1.3),
`409 artifact_mismatch` for a size or SHA-256 mismatch, and `409 version_changed` for a changed
declaration.

This endpoint does not rebuild indexes. After processing a package, call `reindex` (6.11),
even when every version already has its digests, to recover from an interrupted earlier run.
Composer metadata emits the archive's `files[].digests.sha1` as `dist.shasum` (40 lower-case
hex characters), retaining SHA-256 in `dist.reference`. Older manifests omit `shasum` until
backfilled. Client-supplied sums are ignored. No CLI upgrade or schema migration is required.

### 6.12 `GET /api/v2/credentials`

Role `admin`. Lists credentials stored in KV (provider-backed projects are not listed),
sorted by `project`.

Sections 6.12 to 6.16 are served under `/api/v2`. The same methods and paths under `/api/v1`
answer `410 gone` with `details.replacement` (1.1), after the version check, routing and the usual
`401` and `403` checks; their body is never read.
The shapes are those of 0.5.0 with these differences: `versions` of every grant is in the
shared syntax (5.1), every `Credential` carries `migrationIssues` (5.4, always present,
possibly `[]`; its grant lists hold active grants only), and writes accept
`resolveMigrationIssues`. The secrets of a credential (6.17, 6.18, 6.22) stay under `/api/v1`
and leave its grants and `migrationIssues` as they are.

Response `200`:

```json
{
  "credentials": [
    {
      "project": "shop-frontend",
      "roles": ["read"],
      "kind": "read",
      "auth": [
        {
          "id": "3f9a1c0b7d2e",
          "type": "key",
          "scope": ["read"],
          "created": "2026-10-28T09:00:00Z",
          "expires": null
        },
        {
          "id": "a41d07e9c2b5",
          "type": "key",
          "scope": ["read"],
          "created": "2026-06-01T08:30:00Z",
          "expires": "2026-11-11T00:00:00Z"
        },
        {
          "id": "c08e5b1f9a27",
          "type": "gh",
          "scope": ["read"],
          "repository": "acme/shop-frontend",
          "repository_id": "123456789",
          "repository_owner_id": null,
          "ref": "refs/heads/main",
          "workflow": null,
          "environment": null,
          "pin_on_first_use": true,
          "created": "2026-10-28T09:05:00Z",
          "expires": null
        }
      ],
      "grants": [
        { "eco": "composer", "package": "acme/*", "versions": "*", "transitive": true },
        { "eco": "npm", "package": "@acme/sdk", "versions": "2.*", "transitive": false },
        { "eco": "nuget", "package": "Acme.Core", "versions": ">=1.4 <2.0", "transitive": true }
      ],
      "read_grants": [
        { "eco": "composer", "package": "acme/*", "versions": "*", "transitive": true },
        { "eco": "npm", "package": "@acme/sdk", "versions": "2.*", "transitive": false },
        { "eco": "nuget", "package": "Acme.Core", "versions": ">=1.4 <2.0", "transitive": true }
      ],
      "publish_grants": [],
      "yank_grants": [],
      "delete_grants": [],
      "migrationIssues": [
        {
          "id": "read-2",
          "role": "read",
          "status": "narrowed",
          "original": {
            "eco": "nuget",
            "package": "Acme.Core",
            "versions": "[1.4,2.0)",
            "transitive": true
          },
          "result": {
            "eco": "nuget",
            "package": "Acme.Core",
            "versions": ">=1.4 <2.0",
            "transitive": true
          },
          "reason": "prereleases inside the range are no longer included"
        }
      ]
    }
  ]
}
```

`kind` and `grants` are the legacy view (2.4, section 5): `roles`, `read_grants`,
`publish_grants`, `yank_grants`, `delete_grants` and each entry's `scope` are authoritative.
The example credential was converted from 0.5.0: its NuGet grant was `[1.4,2.0)` and is
now active as `>=1.4 <2.0` with a `narrowed` issue (an inactive grant would appear
only in `migrationIssues`, with `result: null`).

### 6.13 `POST /api/v2/credentials`

Role `admin`. Creates a credential and, by default, its first `key` secret.

Request:

| Field                    | Type     | Required | Description                                                                                                                                                                                                                                       |
| ------------------------ | -------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `project`                | string   | yes      | slug `[a-z0-9][a-z0-9-]{1,62}`                                                                                                                                                                                                                    |
| `roles`                  | string[] | yes\*    | a non-empty list of `read`, `publish`, `yank`, `delete` and `admin`                                                                                                                                                                               |
| `kind`                   | string   | yes\*    | legacy form of `roles` with one role: `read`, `publish`, `yank`, `delete` or `admin`; not together with `roles`                                                                                                                                   |
| `read_grants`            | Grant[]  | no       | default `[]`; must be empty or absent without the `read` role                                                                                                                                                                                     |
| `yank_grants`            | Grant[]  | no       | default `[]`; must be empty or absent without the `yank` role                                                                                                                                                                                     |
| `delete_grants`          | Grant[]  | no       | default `[]`; must be empty or absent without the `delete` role                                                                                                                                                                                   |
| `publish_grants`         | Grant[]  | no       | default `[]`; must be empty or absent without the `publish` role                                                                                                                                                                                  |
| `include_public`         | boolean  | no       | default `false`; read with the public grants too (2.4); must be `false` or absent without the `read` role                                                                                                                                         |
| `group_display`          | string   | no       | default `full`; how much of the package groups the credential's list in the panel shows: `off`, `full` or `simplified`; must be `off` or absent without the `read` role                                                                           |
| `resolveMigrationIssues` | string[] | no       | issue ids to drop (5.4); a new credential has none, so valid ids are ignored, but the type is checked: anything but an array of strings is `400` "`resolveMigrationIssues` must be an array of strings"                                           |
| `grants`                 | Grant[]  | no       | legacy form: the grants of a credential with one role; `400` for two roles, and not together with any of the `<role>_grants`; empty or absent for `admin`                                                                                         |
| `secret`                 | object   | no       | the first auth entry, same shape as the body of 6.17 (`scope` required with several roles); default `{ "type": "key" }`; `null` creates the credential **without** a secret (not for a credential that holds `admin`, which needs one to sign in) |

\* One of `roles` and `kind`.

Example:

```json
{
  "project": "acme-sdk",
  "roles": ["read", "publish"],
  "read_grants": [{ "eco": "composer", "package": "acme/*", "versions": "*" }],
  "publish_grants": [{ "eco": "composer", "package": "acme/acme-sdk", "versions": "*" }],
  "secret": { "type": "key", "scope": ["read"] }
}
```

Every grant's `versions` is validated in the shared syntax (5.1) for the grant's ecosystem
(a disabled ecosystem included) and stored in canonical form; an empty or missing `versions`
means `*`. One invalid grant rejects the whole request with `400 invalid_request` (section 4).

A credential with both roles needs a `scope` in `secret` (the default `{ "type": "key" }` is
`400 invalid_request`), so that no token gets write permission by omission. The legacy
request `{ "project": "shop-frontend", "kind": "read", "grants": [...] }` keeps working.

Response `201`:

```json
{
  "credential": {
    "project": "shop-frontend",
    "roles": ["read"],
    "kind": "read",
    "auth": [
      {
        "id": "3f9a1c0b7d2e",
        "type": "key",
        "scope": ["read"],
        "created": "2026-10-28T09:00:00Z",
        "expires": null
      }
    ],
    "grants": [{ "eco": "composer", "package": "acme/*", "versions": "*", "transitive": true }],
    "read_grants": [
      { "eco": "composer", "package": "acme/*", "versions": "*", "transitive": true }
    ],
    "publish_grants": [],
    "yank_grants": [],
    "delete_grants": [],
    "include_public": false,
    "group_display": "full",
    "migrationIssues": []
  },
  "token": "shop-frontend:k7Qx2mN9pLw4vR8sT1bYc3dF6hJ0aZ5e"
}
```

`token` (including `TOKEN_PREFIX` when set) is present only when the first secret is of type
`key`, and is never returned again; for a `login` first secret the response has `login` instead (6.17); with `"secret": null` it has neither. Errors: `400 invalid_request`,
`409 credential_exists`.

### 6.14 `GET /api/v2/credentials/<project>`

Role `admin`. Response `200`: one `Credential`, with `migrationIssues`. Errors: `404 not_found`.

### 6.15 `PATCH /api/v2/credentials/<project>`

Role `admin`. Replaces the grants of the roles named and/or changes the roles, and resolves
migration issues.

Request (at least one of the fields):

```json
{
  "read_grants": [{ "eco": "npm", "package": "@acme/*", "versions": "*" }],
  "include_public": true,
  "group_display": "simplified",
  "roles": ["read", "publish"],
  "publish_grants": [{ "eco": "npm", "package": "@acme/sdk", "versions": "*" }],
  "resolveMigrationIssues": ["read-2"]
}
```

`read_grants`, `publish_grants`, `yank_grants` and `delete_grants` each replace that role's whole list (`[]` removes all
access); a list for a role the credential does not hold (after `roles` is applied) must be
empty. `include_public` turns reading with the public grants on or off (2.4); `true` needs the
`read` role (after `roles` is applied), and removing `read` sets it to `false`. `group_display`
(`off`, `full` or `simplified`) sets how much of the package groups the credential's list in the
panel shows; anything but `off` needs the `read` role, and removing `read` forgets it, so the
role comes back with `full`. The legacy
`grants` replaces the list of a credential with one role, and is
`400 invalid_request` for two roles or together with any of the `<role>_grants`.
`roles` may add or remove any role, `admin` included, so an `admin` credential can be given
`read` or `publish` and a `read` credential can become an administrator; the last credential
that holds `admin` cannot lose it (`403 forbidden`). A removed role loses its grants. Existing
secrets keep exactly the roles they had (adding a role never widens them, an `admin`'s login
stays `admin`-only until its scope is edited); removing a role is `400 invalid_request` while
an active secret would be left with no role, so expire that secret first (6.18). Any other known field
(`project`, `kind`, `auth`) is `400 invalid_request`: identity cannot change, secrets are
managed with 6.17 and 6.18. Non-empty grants on a credential whose only role is `admin`, and
a list for a role the credential does not hold, are `400 invalid_request`.

Grants are validated like those of 6.13, and one invalid grant rejects the whole request;
`versions` is stored in canonical form. `resolveMigrationIssues` is an array of issue ids to
drop (5.4): it acknowledges a `narrowed` grant, discards an `unsupported` one, or, together
with a corrected grant in the role's list, replaces an inactive grant in one write. Unknown ids
are ignored, but the field must be an array of strings (`400` otherwise, even when no issue
exists). Issues the request does not mention stay, and a `narrowed` issue whose `result`
grant is no longer in its role's active list after the request is dropped automatically (5.4:
how grants are compared). For a role the request
removes, the grants are cleared and all its issues, `narrowed` and `unsupported`, are dropped with
them; the issues of the roles the credential keeps follow the rules above. A request that only has `resolveMigrationIssues` is valid.

Response `200`: the updated `Credential`. Errors: `400 invalid_request`, `404 not_found`.

### 6.16 `DELETE /api/v2/credentials/<project>`

Role `admin`. No body. Deletes the credential; its tokens stop working (KV propagation and the
in-isolate credential cache can each take up to about 60 seconds, 2.4).

Response `200`:

```json
{ "project": "shop-frontend", "deleted": true }
```

Errors: `404 not_found`; `403 forbidden` when it is the last `admin` credential (deleting it
would lock everyone out of the panel).

### 6.17 `POST /api/v1/credentials/<project>/secrets`

Role `admin`. Adds an auth entry.

Request:

| Field                 | Type           | Required           | Description                                                                                                                                            |
| --------------------- | -------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `type`                | string         | yes                | `key`, `gh` or `login`                                                                                                                                 |
| `scope`               | string[]       | several roles: yes | the roles the secret may use: a non-empty list of the credential's roles (`admin` too, when it holds it); with one role the default is that role       |
| `password`            | string         | no (`login` only)  | the password; generated (24 base62 characters) when absent. A `key` never takes one: `400 invalid_request`                                             |
| `description`         | string \| null | no                 | a note, at most 200 characters, no control characters; trimmed, blank or `null` = none; editable later (6.22)                                          |
| `replaces`            | string         | no (`gh` only)     | the `id` (or a prefix, 6.1) of a `gh` secret to replace: it expires now in the same write and an identical active entry is not a duplicate (see below) |
| `totp`                | boolean        | no (`login` only)  | default `false`: also require a one-time code; the shared secret is generated and returned once                                                        |
| `expires`             | string \| null | no                 | RFC 3339 or `YYYY-MM-DD`; default `null` (never)                                                                                                       |
| `repository`          | string         | `gh`: yes          | `owner/repo` or `owner/*` (2.5)                                                                                                                        |
| `repository_id`       | string \| null | no (`gh` only)     | digits only; `null` = any                                                                                                                              |
| `repository_owner_id` | string \| null | no (`gh` only)     | digits only; `null` = any                                                                                                                              |
| `ref`                 | string \| null | no (`gh` only)     | glob over the full ref, e.g. `refs/heads/main` or `refs/tags/v*`; `null` = any                                                                         |
| `workflow`            | string \| null | no (`gh` only)     | workflow file path, e.g. `.github/workflows/release.yml`, matched against the `workflow_ref` claim (2.5); `null` = any                                 |
| `environment`         | string \| null | no (`gh` only)     | GitHub Actions environment name; `null` = any                                                                                                          |
| `pin_on_first_use`    | boolean        | no (`gh` only)     | default `true`: the first matching token fills in a missing `repository_id` / `repository_owner_id` (2.5)                                              |

Passwords: only a `login` entry has one, on any kind of credential (one scoped to `admin` or
`read` signs in to the panel with it): 12 to 128 characters of any script, printable, without `:` and without
whitespace. A `password` on a `key` or `gh` entry, or a password outside these rules, is
`400 invalid_request`. Passwords are stored as `pbkdf2-sha256$<iterations>$<salt
base64>$<hash base64>` (2.6); the `id` of a `login` entry is opaque and stable, and a password
is never returned except once, in `login`. Generated `key` secrets are stored as
`sha256:<hex>`. **Older Workers** let an `admin` credential store a chosen password as a
`key`; such entries still verify (as a token, and with the login and password of the panel
when the credential has no `login` entry) but cannot be created any more.

Any of the `gh` fields (`pin_on_first_use` included) on a `key` entry is
`400 invalid_request`, as is a `gh` entry identical (all six claim fields and the scope equal) to
an existing active one; the same claims may appear twice with different scopes. A missing
`scope` on a credential with several roles, an empty or repeated one, and a role the credential
does not hold are `400 invalid_request`. A secret with `admin` in its scope administers the
registry, so clients should confirm it. **Editing a `gh`
entry** is adding a changed copy with `replaces`: the response is the new entry as usual, the
replaced one gets `expires` = now (an earlier expiry is kept, an entry is never extended), both
in one write, and the duplicate check ignores the replaced entry, so even an unchanged copy is
accepted; the copy takes its own `scope`. `replaces` that does not name exactly one existing
`gh` entry is `404 not_found` / `400 invalid_request` (6.1), and it is refused on any other
type. For secrets whose scope includes `publish`, set at least `ref` (e.g. `refs/tags/v*`) or
`workflow`, so that only the release workflow can publish. The `repository_id` of a public
repository can be looked up with 6.19.

Response `201` for `key`:

```json
{
  "secret": {
    "id": "7c21de4490ab",
    "type": "key",
    "scope": ["read"],
    "created": "2026-10-28T09:10:00Z",
    "expires": null
  },
  "token": "shop-frontend:Q2w9Er7Ty5Ui3Op1As8Df6Gh4Jk2Lz0X"
}
```

For `gh` the response has `secret` only, echoing every field (`null` when not set):

```json
{
  "secret": {
    "id": "c08e5b1f9a27",
    "type": "gh",
    "scope": ["publish"],
    "repository": "acme/sdk",
    "repository_id": "123456789",
    "repository_owner_id": null,
    "ref": "refs/tags/v*",
    "workflow": ".github/workflows/release.yml",
    "environment": null,
    "pin_on_first_use": true,
    "created": "2026-10-28T09:05:00Z",
    "expires": null
  }
}
```

For `login` the response has `secret` (`type` `login`, `totp`, `created`, `expires`; never the
password) and, shown once and never returned again, `login`:

```json
{
  "secret": {
    "id": "5d3b8e21c7f0",
    "type": "login",
    "totp": true,
    "created": "2026-10-28T09:10:00Z",
    "expires": null
  },
  "login": {
    "password": "Hq3vN8xZk1Lp6RtY0wUe5mCa",
    "totp": {
      "secret": "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
      "otpauth_uri": "otpauth://totp/registry.example.com:shop-frontend?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=registry.example.com&algorithm=SHA1&digits=6&period=30"
    }
  }
}
```

`login.totp` is absent without `totp`. 6.13 accepts the same `secret` and returns `login`
instead of `token`. `description` is returned in every view of a secret (`null` when none). The CI job builds its token as `<project>:gh.<jwt>` or `_:gh.<jwt>` (2.5). Errors:
`400 invalid_request`, `404 not_found`.

To rotate a secret, a client (the panel) calls this endpoint and then 6.18 with an `expires`
in the future for every previously active `key` entry.

### 6.18 `DELETE /api/v1/credentials/<project>/secrets/<hash-prefix>`

Role `admin`. Expires an auth entry (it is not removed immediately; the hourly cron removes
entries whose `expires` has passed).

Optional request body:

```json
{ "expires": "2026-11-11T00:00:00Z" }
```

Default `expires` is now; a value in the past is treated as now. Response `200`:

```json
{
  "secret": {
    "id": "a41d07e9c2b5",
    "type": "key",
    "created": "2026-06-01T08:30:00Z",
    "expires": "2026-11-11T00:00:00Z"
  }
}
```

Errors: `400 invalid_request` (ambiguous prefix), `404 not_found`.

### 6.20 `POST /api/v1/auth/sessions`

No credential. Starts a browser login (2.6). Request, a pull:

```json
{ "purpose": "pull", "eco": "npm" }
```

`eco` is optional and only labels the page (`generic` hides the extended-validity choice). A
publish names every version to approve:

```json
{
  "purpose": "publish",
  "scopes": [{ "eco": "composer", "package": "acme/sdk", "version": "1.4.0" }]
}
```

A yank, unyank or delete names what to approve the same way, with the purpose in `purpose`:

```json
{
  "purpose": "yank",
  "scopes": [{ "eco": "npm", "package": "@acme/sdk", "version": "2.3.1" }]
}
```

Every scope of a `yank` or `unyank` needs a `version`. A scope of a `delete` may leave
`version` out (or send `null`) to mean the whole package with every version; a version and the
whole package of the same package may both be listed. `eco` is not allowed for them. The
session is approved by a credential with the `admin` role or the role the operation needs
(`yank` for a yank or an unyank, `delete` for a delete), within its grants (2.6). The poll
(6.21) then returns a token that lasts 15 minutes, with `"kind": "admin"` when the approving
login holds `admin`, otherwise `"kind": "yank"` for a yank or an unyank and `"kind": "delete"`
for a delete.

`scopes` has 1 to `MAX_PUBLISH_SCOPES` entries (default 20, at most 100), and the resulting `url`
may be at most 8000 characters (the signed session, scopes included, is in it); `eco` must be enabled, `version` valid for it, and `package` and
`version` are returned in their stored form (NuGet and Swift names lower-cased, NuGet versions
normalised); duplicates are dropped. Response `201`:

```json
{
  "session": "<signed session id>",
  "url": "https://registry.example.com/authorize/<signed session id>",
  "poll_token": "<43 base64url characters>",
  "interval": 2,
  "expires_at": "2026-10-28T09:10:00.000Z"
}
```

Nothing is stored. The session lives 10 minutes. Errors: `400 invalid_request`,
`500 internal_error` (no `SESSION_SECRET`).

### 6.21 `POST /api/v1/auth/sessions/poll`

No credential. Request `{ "session": "...", "poll_token": "..." }`; the poll token must be the
one returned with the session (`401 unauthorized` otherwise). Responses:

- `202` `{ "status": "pending" }`: not decided yet (poll again after `interval` seconds). It is
  also what a client sees if it polls again after it received the token.
- `200` once approved, and only once:

  ```json
  {
    "status": "approved",
    "token": "shop-frontend:st.<payload>.<signature>",
    "expires_at": "2026-10-28T10:00:00.000Z",
    "project": "shop-frontend",
    "kind": "read"
  }
  ```

  `kind` is `read` for a pull and `publish` for a publish. For a yank, unyank or delete it is
  `admin` when the approving login holds `admin`, otherwise `yank` (a yank or an unyank) or
  `delete` (a delete).
  `token` includes `TOKEN_PREFIX` when it is set.

- `403 forbidden`: the person refused. `404 not_found`: the session has expired.

### 6.22 `PATCH /api/v1/credentials/<project>/secrets/<hash-prefix>`

Role `admin`. Sets or clears the description of one auth entry and/or replaces its `scope`, and
changes nothing else (`expires` and the `id` do not change):

```json
{ "description": "Jane's laptop", "scope": ["read", "publish"] }
```

At least one of the two is required. `description` is a string (trimmed, at most 200
characters, no control characters) or `null`; blank or `null` clears it. `scope` is a
non-empty list of unique roles within the credential's roles (6.17): it replaces the whole
list and takes effect on the next request with that secret, and for a panel session started with
a `login` it takes effect at once. It is `400 invalid_request` for an empty or unknown list or
a role the credential does not hold, and for a `gh` entry whose claims and new scope are
identical to another active `gh` entry. Giving a secret the `publish` or `admin` role lets
whoever holds it publish or administer, so clients should confirm it. Any other field is `400 invalid_request`. Response `200`:
`{ "secret": <AuthEntry> }`. Errors: `400 invalid_request`, `404 not_found`.

### 6.19 `GET /api/v1/github/repository?name=<owner/repo>`

Role `admin`. Looks up a GitHub repository so that the panel can fill in `repository_id` and
`repository_owner_id` of a `gh` entry without contacting GitHub from the browser (the panel's
Content Security Policy only allows its own origin). The Worker calls
`https://api.github.com/repos/<owner>/<repo>` without credentials, so only public repositories
are found.

Response `200`:

```json
{ "fullName": "acme/sdk", "id": "123456789", "ownerId": "98765" }
```

`fullName` has GitHub's casing; `id` and `ownerId` are strings of digits. Errors:
`400 invalid_request` (missing `name` or not `owner/repo`), `404 not_found` (the repository is
private or does not exist), `503 provider_unavailable` (any other failure of the GitHub API, e.g. a rate limit or an outage).

### 6.23 `POST /api/v1/bucket/accept`

Role `admin`. Confirms the R2 bucket the Worker is bound to as the installation's own.

The installation has an id, kept in KV (`installation_id`) and in the bucket
(`_meta/installation.json`). A new installation gets one on its first request; an installation
from before ids adopts the bucket it finds, unless KV says it was set up before
(`schema_version`) while the bucket never was. When KV and the bucket disagree, which happens
when a deploy repoints the `R2_BUCKET` binding at another or a new bucket, every request to
the native protocols and to `/api/v1/packages…` and `/api/v1/publish/…` answers
`503 bucket_mismatch`, no migration runs and the hourly cleanup is skipped, so nothing is
written to the wrong bucket. The panel, the credential endpoints and the login endpoints keep
working; the panel shows a banner with a button that makes the same call. The repair is also
exempt from the migration gate (4), so an administrator can fix the bucket while a data
migration is pending; the migration then continues.

```json
{ "error": "bucket_mismatch", "message": "The R2 bucket is not the one …", "reason": "empty" }
```

`reason` is `empty` (the bucket carries no id of this installation, or was never set up) or
`other` (it carries another installation's id). The usual fix is to point the binding back at
the right bucket. This endpoint is for the other case, a bucket that really is the new one: it
stores a new id in the bucket and in KV and, when the bucket has no `_meta/packages.json`,
builds it from the manifests (an empty bucket gets an empty list). It sends no body and
answers `200 { "accepted": true }`. Errors: `401 unauthorized`, `403 forbidden`.

### 6.24 `GET /api/v2/public-access`

Role `admin`. Sections 6.24 to 6.30 are served under `/api/v2`; the same methods and paths
under `/api/v1` answer `410 gone` with `details.replacement` (1.1), after the version check,
routing and the usual `401` and `403` checks; their body is never read. Their shapes are those of 0.5.0 with `versions` in the shared syntax (5.1) and
`migrationIssues` (5.4) in every view.

Response `200`: a `PublicAccess` object (5), the public grants and what the public
versions depend on:

```json
{
  "grants": [{ "eco": "npm", "package": "@acme/sdk", "versions": "*", "transitive": false }],
  "dependencies": [
    {
      "eco": "npm",
      "name": "@acme/http",
      "constraints": ["^1.1"],
      "versions": ["1.4.0", "1.1.0"],
      "missing": ["1.4.0", "1.1.0"]
    }
  ],
  "migrationIssues": [],
  "group_display": "off"
}
```

`group_display` is how much of the package groups the public package list and the public pages
of this host show to anyone. It is presentation only: no protocol and no other response knows
about the groups.

`constraints` are the dependency constraints of the manifests, in the native syntax of their
ecosystem (5.3), not grant expressions. The panel's "Add to public" turns them into proposed
grants in the shared syntax (spec, "Public access").

The public grants open packages to anyone under `/public/…` (section 13), and to the `read`
credentials with `include_public` (2.4). An empty list means public access is off: every
`/public/…` path answers `404`. `dependencies` names packages as the dependency graph stores them (lower case for nuget and
swift, like `dependencies` in 6.6) and is computed like the closure of 5.3 from the
versions the public grants cover explicitly, whatever their `transitive` says: every package of
the registry those versions depend on, directly or indirectly, with the constraints that lead to
it and the versions they admit, sorted by `eco` and `name`. A package whose constraints admit no
stored version is left out, and so are disabled ecosystems. `missing` lists the versions that
anonymous clients cannot reach (not covered by a public grant nor by the closure of a public
grant with `transitive: true`); an anonymous install of a public package may fail when its
resolver picks a version in `missing`. While the bucket check fails (6.23), `dependencies` is
`[]`. The response of a `PUT` (6.25) reflects the new grants at once, while a `GET` reads KV and
may show an older list for as long as KV takes to propagate a write made elsewhere (about 60
seconds); anonymous requests and `include_public` credentials see a change up to 60 seconds on a warm isolate plus KV propagation (about 60 seconds). A changed grant opens or closes the versions it reaches through `transitive: true` at the same moment (the closure cache key follows the grants, 5.3); only new publications reach them up to 60 seconds later.

### 6.25 `PUT /api/v2/public-access`

Role `admin`. Replaces the public grants.

```json
{
  "grants": [{ "eco": "npm", "package": "@acme/sdk", "versions": "2.*" }],
  "resolveMigrationIssues": ["read-0"]
}
```

`grants` (required) is validated like credential grants (5.1), except that `transitive`
defaults to `false`; the Worker stores it explicitly. One invalid grant rejects the whole
request (section 4; the `role` of the error is `read`). `dependencies` and `migrationIssues`
are accepted and ignored, so a `GET` response can be sent back after editing its grants;
`group_display` (optional) is `off`, `full` or `simplified` (anything else is `400`), and is kept
as it is when absent;
`resolveMigrationIssues` drops issues by id (5.4), and a `narrowed` issue whose `result` grant
is not in `grants` after the write is dropped automatically; the type of
`resolveMigrationIssues` is always checked (anything but an array of strings is `400`,
"`resolveMigrationIssues` must be an array of strings"), also when there are no issues; any
other field is `400 invalid_request`. The whole list is replaced: of two concurrent writes, the last one wins.
It works while the bucket check fails, so an admin can always turn public access off; when the
dependency graphs cannot be read after the write, the response has `dependencies: []` rather than
an error.
Response `200`: the new `PublicAccess` (6.24). Errors: `400 invalid_request`.

### 6.25.1 `DELETE /api/v2/public-access`

Role `admin`. No body. Removes every public grant (`group_display` stays), which turns the default public registry off:
every `/public/…` path of this host answers `404`. The public repositories (6.26) are not
affected. It is idempotent: when the default registry is off already it answers the same.
Response `200`: the resulting `PublicAccess` (`grants: []`, `dependencies: []`, and
`migrationIssues`: the `narrowed` issues drop with their grants, the `unsupported` ones stay,
5.4). Errors: `426 client_too_old`, and nothing is removed, for a client that was not shown all of
the grants (section 3).

### 6.25.2 `PATCH /api/v2/public-access`

Role `admin`. Sets how much of the package groups the default public registry shows, without
touching its grants: `{ "group_display": "off" | "full" | "simplified" }`. The field is required
and any other is `400 invalid_request`. It works while the bucket check fails. Response `200`: the
resulting `PublicAccess` (6.24). Errors: `400 invalid_request`.

### 6.26 `GET /api/v2/public-repositories`

Role `admin`. The public repositories on domains of their own (13.3), sorted by `id`:

```json
{
  "repositories": [
    {
      "id": "acme-sdk",
      "name": "Acme SDK",
      "hosts": ["sdk.example.com"],
      "grants": [{ "eco": "npm", "package": "@acme/sdk", "versions": "*", "transitive": false }],
      "group_display": "off",
      "migrationIssues": []
    }
  ]
}
```

```ts
interface PublicRepository {
  id: string; // slug [a-z0-9][a-z0-9-]{1,62}
  name: string; // 1 to 60 characters; default the id
  hosts: string[]; // 1 to 10 lower-case host names (a port only for local development)
  grants: Grant[]; // like the public grants (6.25): `transitive` defaults to false
  group_display: GroupDisplay; // the package groups its pages show (6.24); default "off"
  migrationIssues: MigrationIssue[]; // of this repository (5.4); the role is "read"
}
```

### 6.27 `POST /api/v2/public-repositories`

Role `admin`. Creates a public repository: `id` and `hosts` are required, `name`, `grants`
and `group_display` optional (default the id, `[]` and `off`; the grants are validated as in 6.25, an invalid one rejects
the request); `dependencies` and `migrationIssues` are accepted and ignored, and so are the
ids in `resolveMigrationIssues` (a new repository has no issues), but its type is checked:
anything but an array of strings is `400`. A host is a bare
host name with an optional port, stored the way it appears in request URLs: trimmed, lower
case, an international name in punycode, without a trailing dot and without the default port
(`:443`); a scheme, path or credentials is `400`. It must not be the host of `PUBLIC_URL` (or of
the request, without it) nor a host of another repository. An installation has at most 50 repositories. Response `201`:
`{ "repository": PublicRepository, "dependencies": PublicDependency[] }` (the dependencies
as in 6.24, for the repository's grants). Errors: `400 invalid_request` (also for an `id` that
exists).

### 6.28 `GET /api/v2/public-repositories/<id>`

Role `admin`. Response `200`: `{ "repository", "dependencies" }` as in 6.27. Errors:
`404 not_found`.

### 6.29 `PATCH /api/v2/public-repositories/<id>`

Role `admin`. Replaces the fields given of `name`, `hosts`, `grants` and `group_display` (validated as in
6.27, an invalid grant rejects the whole request); `id` cannot change, `dependencies` and an
echoed `migrationIssues` are ignored, `resolveMigrationIssues` drops issues of this repository
by id (5.4; a `narrowed` issue whose `result` grant is not in the repository's `grants` after the
write is dropped automatically; the field must be an array of strings), any other field is `400 invalid_request`. Response `200` as in 6.28. Errors: `400 invalid_request`,
`404 not_found`.

### 6.30 `DELETE /api/v2/public-repositories/<id>`

Role `admin`. Deletes the repository; its hosts stop serving packages within the latency of
6.24. Response `200`: `{ "id": "<id>", "deleted": true }`. Errors: `404 not_found`.

### 6.31 `PUT /api/v1/packages/oci/<name>/tags/<tag>`

`oci` only. Role `publish`. Points the
manual tag `<tag>` at a version of the repository; an existing assignment moves.

Request:

```json
{
  "version": "1.4.2",
  "digest": "sha256:05b3abf2579a5eb66403cd78be557fd860633a1fe2103c7642030defe32c657f"
}
```

| Field     | Type   | Required | Description                                                                                        |
| --------- | ------ | -------- | -------------------------------------------------------------------------------------------------- |
| `version` | string | yes      | the version the tag points at from now on                                                          |
| `digest`  | string | yes      | the root digest of that version, `sha256:<hex>`; the tag is set only when it equals the stored one |

`digest` is required so that a tag is only ever pointed at the image the caller has in hand:
`sreg oci publish` that finds the version already published (`409 version_exists`) retags it
only when the stored root digest equals the local one.

- **Tag names.** `<tag>` is in OCI tag syntax (`[A-Za-z0-9_][A-Za-z0-9._-]{0,127}`) and must
  not be reserved: a semver-like name, the name of an automatic tag (`latest`, `N`, `N.M`,
  `vN`, `vN.M`) and the internal names (`untagged-sha256-…`, `sha256-<hex>` with or without
  `.sig`, `.att`, `.sbom`) are `400 invalid_request`. A name that is a version of the
  repository is `409 tag_conflict`. A referrer cannot be the target (`400 invalid_request`).
- **Authorisation.** The credential's `publish` grants must cover the new target (checked before
  the repository is looked at, so `403` does not tell whether it or the version exists) and, when
  the tag exists, the version it points at now; a publish login token (2.6) must have both in its
  `scopes` (`sreg --login` asks the approval for both). Otherwise `403 forbidden`; the message does
  not name the version the tag points at.
- The assignment is stored in the state document of the repository with a conditional write,
  so concurrent changes of one tag give one result.

Response `200`:

```json
{
  "eco": "oci",
  "name": "acme/api",
  "tag": "stable",
  "version": "1.4.2",
  "digest": "sha256:05b3abf2579a5eb66403cd78be557fd860633a1fe2103c7642030defe32c657f"
}
```

Errors: `400 invalid_request` (a reserved or malformed tag, a malformed `digest`, a `version` that
is a referrer),
`403 forbidden`, `404 not_found` (the repository or the version does not exist),
`409 tag_conflict` (the name is a version of the repository, or `digest` is not the root digest
of `version`), `426 client_too_old` (section 3), `429 rate_limited` (wait for `Retry-After` and
repeat), `503 repository_unavailable`. A yanked version can be the target; the tag then answers
`404` until the version is unyanked.

### 6.32 `DELETE /api/v1/packages/oci/<name>/tags/<tag>`

`oci` only. Role `publish`, with a `publish` grant (and login-token scope) for the version the
tag points at. No body. Removes the assignment for good: the tag does not fall back to a
version it pointed at earlier.

A credential whose `publish` grants (or a login token whose `scopes`) cover no version of the
repository at all gets `403 forbidden` whatever the state of the repository is. For any other one,
a tag that points at a version it may not publish is answered exactly like a tag that does not
exist, with `404 not_found`.

Response `200`:

```json
{ "eco": "oci", "name": "acme/api", "tag": "stable", "deleted": true }
```

Errors: `403 forbidden` (above), `404 not_found` (the repository does not exist, or it has no
such tag that the credential may remove; an automatic tag cannot be removed and is `404` here),
`426 client_too_old`, `429 rate_limited`, `503 repository_unavailable`.

### 6.33 `POST /api/v1/packages/oci/<name>/gc`

`oci` only. Role `admin`. The full garbage-collection scan of one repository. It finds what the
state document has no record of, for example after the delete of a version whose manifest was
damaged, or after a recovery (6.11). It reads the manifest of every version, lists the stored
manifests, blobs and index entries, and records the manifests that are not live and the blobs
that no index entry of a live version names as candidates. Then it runs collection (spec, "OCI
module"), which decides from the manifests: candidates that no version references and that are
past their grace period (24 hours after upload) are marked and deleted. The scan stops with
`500 internal_error`, without marking anything, when the manifest of a version cannot be read and
validated.

An incomplete index makes the scan record too much, which collection corrects, but the numbers
of a dry run are then too high: run `reindex` (6.11) first. The blobs of uploads that have not
been committed yet are recorded, too; their commit takes them off the list. The state document
holds at most 10,000 candidates; a further run finds the rest.

Request (the body is optional):

| Field    | Type    | Required | Description                                                                   |
| -------- | ------- | -------- | ----------------------------------------------------------------------------- |
| `dryRun` | boolean | no       | default `false`; `true` reports what a run would do and changes nothing       |
| `cursor` | string  | no       | continue the scan where the previous response stopped (opaque, from `cursor`) |

Response `200`:

```json
{
  "eco": "oci",
  "name": "acme/api",
  "dryRun": false,
  "scanned": 1000,
  "candidates": 3,
  "deleted": 1,
  "cursor": "…"
}
```

`scanned` is the number of manifests, blobs and index entries this step looked at, `candidates`
the unreferenced objects it recorded and that were not recorded before (with `dryRun`: would
record), and `deleted` the objects it deleted, index entries without a manifest included (with
`dryRun`: those a run would delete now). Objects that are already marked for deletion count in the
last step, also when an earlier delete has removed them. One thing a dry run cannot tell: referrers
that are waiting for the decision whether they still have an owner, after an interrupted delete or
a recovery, are not in its numbers. `cursor` is a string while the scan is not finished and `null`
when it is;
clients repeat the call with it, and with the same `dryRun`, until it is `null`. Errors:
`400 invalid_request` (`dryRun` or `cursor` malformed), `404 not_found`, `426 client_too_old`,
`429 rate_limited`, `500 internal_error` (above), `503 repository_unavailable`.

### 6.34 `POST /api/v1/packages/oci/<name>/prune`

`oci` only. Role `delete`, with a `delete` grant for all versions of the repository
(`versions: *`: the names of untagged versions are opaque, 5.1.5), or `admin`; `403 forbidden`
otherwise, and for every login token that is limited to operations (2.6): none of them stands
for a prune. Deletes, as 6.9 does, the versions of the repository that are of kind `untagged`,
that no manual tag points at and that are at least `olderThanDays` days old. The age counts from
the later of the publication and the moment the last manual tag left the version (moved by 6.5
or 6.31, removed by 6.32); after the recovery of a lost state document (6.11) it counts from
that recovery for every version, since it is not known which had a tag. Named
versions are never pruned. Neither are referrers: they go with the last owner of their subject,
as in 6.9, so the signatures and SBOMs of every version that stays are kept. A version that gets
a manual tag while the request runs is kept.

Request (the body is optional):

| Field           | Type    | Required | Description                                                                                                                                                 |
| --------------- | ------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `olderThanDays` | integer | no       | the retention period in days, at least 0; `0` takes every age; default `OCI_UNTAGGED_RETENTION_DAYS` (1.5), and `400 invalid_request` when neither is given |
| `dryRun`        | boolean | no       | default `false`; `true` reports the versions that would be deleted and deletes nothing                                                                      |
| `cursor`        | string  | no       | continue where the previous response stopped (opaque, from `cursor`)                                                                                        |

Response `200`:

```json
{
  "eco": "oci",
  "name": "acme/api",
  "dryRun": true,
  "olderThanDays": 30,
  "deletedVersions": [
    "untagged-sha256-b79606fb3afea5bd1609ed40b622142f1c98125abcfe89a76a661b0e8e343910"
  ],
  "cursor": null
}
```

`deletedVersions` lists the versions this step deleted (with `dryRun`: would delete) by name,
without the referrers that go with them. It can be empty although there are more. A step deletes
at most 20 versions, each with a write of the state document, or names at most 1000 with
`dryRun`. `cursor` works as in 6.33: repeat the call with it, and with the same other fields,
until it is `null`. An error after the first delete of a step ends the step with a `200`; if it
lasts, the next step reports it.

When the state document holds 10,000 candidates for garbage collection (6.33), a prune first lets
collection catch up; if that is not possible yet, because the objects are within their grace
period, it answers `429 rate_limited`. Errors: `400 invalid_request` (a field is malformed, or
there is no period), `403 forbidden`, `404 not_found`, `426 client_too_old`, `429 rate_limited`
(above, or the repository is being deleted or changed too often), `500 internal_error` (there are
too many candidates, and a manifest that cannot be read stops collection, 6.33),
`503 repository_unavailable`.

With `OCI_UNTAGGED_RETENTION_DAYS` set, the hourly cron prunes every repository the same way,
within a budget, while `oci` is enabled.

## 7. Client behaviour

### 7.1 Configuration

The CLI reads the base URL from `--registry` or `REGISTRY_URL` and the token from `--token`
or `REGISTRY_TOKEN`. With `--oidc`, it requests a GitHub Actions OIDC token with audience
`PUBLIC_URL` and builds `<project>:gh.<jwt>` when a project is given, or `_:gh.<jwt>` when it
is not, letting the Worker resolve the project from the `repository` claim (2.5). `sreg auth`
takes the project as `--project <p>` (see the spec); the publish commands take it as
`--oidc-project <p>`, because `sreg nuget publish` already uses `--project` for the `.csproj`,
and the same name is used on every publish command for consistency. It sends `Authorization: Bearer <token>`,
`X-Client-Version` and `Accept: application/json` on every API request, and
`Authorization: Bearer <token>` on every request to the Worker's generic feed.

### 7.2 Publish commands and packaging

`sreg` never calls the native tools' `publish`; it runs their packing commands, reads the
result and uploads it itself. Flags that `sreg` sets are reserved; everything after `--` is
passed verbatim to the packing tool (`sreg cargo publish --version 1.2.0 -- --features ssl --locked`).

| Command                                                                                                                                        | Packing command                                                                                                       | Flags set by `sreg`                                                                 | Passed after `--` (examples)                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------- |
| `sreg composer publish [--version <v> \| --tag-prefix <p>] [--path <dir>]`                                                                     | `git archive --format=zip HEAD:<path>` (fallback: a zip of the directory without `vendor/`, `.git/`)                  | –                                                                                   | –                                               |
| `sreg npm publish [--version <v> \| --tag-prefix <p>] [--tag <t>] [--workspace <w>] [-- …]`                                                    | `npm pack`                                                                                                            | `--json`, `--pack-destination <tmp>`, `-w <pkg>` from `--workspace`                 | `--ignore-scripts`                              |
| `sreg cargo publish [--version <v> \| --tag-prefix <p>] [--package <crate>] [-- …]`                                                            | `cargo package`                                                                                                       | `--no-verify`, `--allow-dirty`, `-p <crate>` from `--package`, `--target-dir <tmp>` | `--features`, `--locked`, `--manifest-path`     |
| `sreg nuget publish [--version <v> \| --tag-prefix <p>] [--project <csproj>] [--no-symbols] [-- …]`                                            | `dotnet pack <project>`                                                                                               | `-o <tmp>`, `-p:PackageVersion=<v>` from `--version`                                | `-c Release`, `--no-build`, `--include-symbols` |
| `sreg swift publish [--version <v> \| --tag-prefix <p>] [--path <dir>]`                                                                        | `swift package archive-source -o <tmp>` and `swift package dump-package`                                              | `-o <tmp>`                                                                          | –                                               |
| `sreg maven publish [--version <v> \| --tag-prefix <p>] --from-dir <dir> [--coords <group:artifact>]`                                          | none – the artifacts come from a local file repository                                                                | –                                                                                   | –                                               |
| `sreg generic publish <name> <version> <file>... [--label k=v]... [--meta k=v]... \| --spec files.json [--no-append]`                          | none – the files are ready                                                                                            | –                                                                                   | –                                               |
| `sreg oci publish (<layout> \| --from-registry <ref> \| --chart <tgz\|dir>) <repo>[:<tag>] [--version <v>] [--tag <t>]... [--image <ref>] […]` | none – an OCI layout (directory or tar), an image in another registry (`--from-registry`) or a Helm chart (`--chart`) | –                                                                                   | –                                               |

What each command sends to `init` (6.4):

- composer, npm, cargo: one file with `role: "archive"` and the ecosystem-native `manifest`.
  With `--version`, npm first runs `npm pkg set version=<v>` (with `-w` for a workspace) and
  cargo rewrites `package.version` in the crate's `Cargo.toml`, so that the version inside the
  archive matches the registry; the CLI prints that the file was modified.
- nuget: unpacks the `.nupkg` (a zip), reads the `.nuspec` into `manifest` and sends the
  `.nupkg` as `archive`, plus the `.snupkg` as `symbols` when `dotnet pack` produced one,
  unless `--no-symbols` is given.
- swift: runs `swift package archive-source -o <tmp>` and `swift package dump-package`, and
  sends the source archive as `archive` and `Package.swift` plus every `Package@swift-*.swift`
  as `manifest` files; `manifest` carries the tools version, the dump and, when known, the
  repository and README URLs.
- maven: reads a local file repository produced by
  `mvn deploy -DaltDeploymentRepository=local::file:./out` or by a Gradle `publish` to a
  `file://` URL. It parses the `.pom` for the coordinates, `<packaging>` and
  `<dependencies>`; the POM must be the effective POM, so a POM with `<parent>` or unresolved
  `${…}` properties is refused with a hint to generate the effective POM. It sends every file
  of the version directory except checksum files and `maven-metadata*.xml`.
- generic: the given files with their `labels` and the `meta` as `manifest`. It sends
  `append: true` by default, so that every job of a CI matrix can add its files to the same
  version (6.4.1); `--no-append` sends `append: false` to require a fresh version.
- oci: every blob of the image graph as a file named `sha256-<hex>` with its role, and
  `manifest` with the root digest, the exact bytes of every manifest and the manual tags
  (6.4). The bytes are never recompressed or re-serialised, so the digests of the source are
  the digests in the registry. The source is an OCI layout directory or tar (`--image <ref>`
  picks one image when it holds several), another registry (`--from-registry`, which also
  brings the image's referrers and its legacy cosign tags, each as a publish of its own) or a
  Helm chart (`--chart`). A classic-store `docker save` archive (uncompressed layers) is
  refused with a hint. A bare `<repo>:<tag>` is read as follows: a semver-like tag is the
  version; the name of an automatic tag (`latest`, `1`, `1.4`) is refused with a hint to pass
  `--version`; any other name is a manual tag on an untagged version. `--tag <t>` (repeatable)
  sets manual tags. `sreg oci tag` and `sreg oci untag` call 6.31 and 6.32, `sreg oci prune`
  6.34 and `sreg oci gc` 6.33, the last two with `--dry-run`. The other flags are
  `--platform <os/arch[/variant]>` (one platform of the source), `--from-username <u>`,
  `--from-password-stdin` and `--from-plain-http` (access to the source registry),
  `--no-referrers`, `--replace-signatures` (deletes a legacy cosign artifact that differs, 6.9,
  before it publishes the new one) and `--parallel <n>`.

Monorepos – every publish command points at one package within the repository and works from
any working directory:

- composer: `--path packages/foo` → `git archive HEAD:packages/foo`; the subdirectory becomes
  the root of the archive, `export-ignore` in `.gitattributes` is honoured in subdirectories
  too, and `composer.json` is read from that path.
- npm: `--workspace <name|path>` → `npm pack -w <…>`.
- cargo: `--package <crate>` → `cargo package -p <crate>`. With `version.workspace = true` in
  the crate, `--version` is refused; the version must be set in the workspace.
- nuget: `--project <path to .csproj>`; a `.sln` is refused because it produces several
  packages.
- swift: `--path <dir>`, the package directory.
- maven: `--from-dir <dir>` points at the local file repository; `--coords <group:artifact>`
  picks one artifact when it contains several, and `--version` (or the tag) selects the
  version directory. `sreg maven publish` never edits `pom.xml`.
- Version: `--version <v>`, or a git tag on `HEAD`. With `--tag-prefix <p>` (e.g. `foo/v`,
  `foo-v`) the CLI takes the tag on `HEAD` with that prefix; without `--tag-prefix` and
  `--version` it accepts only a `v<semver>` tag and refuses when `HEAD` has more than one.
- One call publishes one package in one version; several packages are several calls (a loop
  or a matrix).

Common flags of every publish command:

- `--dry-run`: stop after `init` (7.3).
- `--skip-existing`: treat `409 version_exists` and `409 file_exists` from `init` or `commit`
  as success: exit code `0` and a message instead of an error; with `--json` the output is
  `{ "skipped": true, "eco": "…", "name": "…", "version": "…" }`. This makes re-running a
  workflow idempotent. For `oci` the object also has `localDigest`, the root digest of the local
  image, and, when the token may see the published version, `storedDigest`, that of the published
  one, and `digestMismatch`, whether the two differ; a difference is warned about as well.
- `--oidc` and `--oidc-project <p>` (7.1), `--json`.

### 7.3 Publishing sequence

Every publish follows these steps:

1. Compute `size` and `sha256` of every file and build `manifest`.
2. `POST /api/v1/publish/init`. Stop here with `--dry-run`.
3. For every entry in `uploads`, `PUT <putUrl>` with exactly its `headers`:
   - up to 3 attempts per file in total, waiting 1 s and then 2 s (exponential backoff, ±20%
     jitter) between attempts;
   - retry on network errors, timeouts and `5xx` from R2;
   - if `expires` has passed (or is less than 30 seconds away) before an attempt, or R2
     answers `403` because the request expired, call `init` again with the same declaration
     and upload all files again with the new `uploadId` and `uploads` (files uploaded under the
     previous `uploadId` are not reused); `init` is called at most twice per publish;
   - any other `4xx` from R2 (e.g. a checksum mismatch because the file changed) is fatal.
4. `POST /api/v1/publish/commit`. On a network error or `5xx`, retry the commit (it is
   idempotent) with the same backoff. On `409 upload_mismatch` or `400 upload_incomplete`,
   start again from `init` once.
5. Print the result (`--json` prints the `201` body).

`sreg oci publish` follows the same steps with these differences:

- In step 3 it uploads only the entries of `uploads`; the files in `present` are not uploaded.
  The URLs are valid for 12 hours (6.4), so an image need not be uploaded within minutes.
  The `PUT`s run in parallel, with a bounded number at a time. Blobs of a tar source are
  extracted to a working directory first.
- An image can take longer than a token lives. When the registry answers `401` to a token that it
  has accepted before in this publish, `sreg` gets a new one – with `--oidc` another JWT, with
  `--login` another approval – and repeats the request. The upload is not started again: it
  commits the same `uploadId` (6.5). A static token is not renewed.
- On `429 rate_limited` from `commit` it waits for `Retry-After` (with backoff on repeated
  answers) and repeats the same `commit`.
- On `409 upload_stale` from `commit` it backs off and starts again from `init`; the files it
  already uploaded under the previous `uploadId` are not reused. This is not counted against
  the two `init` calls of step 3.
- On `409 version_exists` with manual tags requested, it sets each tag with 6.31, sending the
  root digest of the local image; a `409 tag_conflict` there (the stored image differs) is an
  error.

### 7.4 Downloading generic files

`sreg generic get <name> [<version>|<range>|latest] [--label k=v]... [--sole] [--out <dir>] [--prerelease]`:

Without a token (no `--token`, no non-empty `REGISTRY_TOKEN`, no `--oidc` and no `--login`), the
CLI reads the public feed instead: every path below starts with `/public/generic/` rather than
`/generic/` (section 13), no `Authorization` header is sent, the CLI says so on stderr ("no
token: reading the public feed"), and a `404` means the package or version is not public (or
does not exist). Before this, a missing token was an error; a job whose token secret is empty
now reads the public feed and fails with the `404` of a private package instead.

1. `GET /generic/<name>/<version>` for an exact version, or `GET /generic/<name>/latest` (the
   default, with `?channel=prerelease` for `--prerelease`), with one `?label=k:v` per
   `--label` (8.4, 8.5). Any other second argument is a version constraint in npm syntax
   (`^1.2`, `~1.4`, `>=1 <2`): it is sent as `GET /generic/<name>/latest?version=<range>`, so
   the highest version satisfying it is downloaded. With `--json`, print this response and
   stop.
2. With `--sole`, exactly one file must remain after the label filter: none, or several, is
   an error that lists the candidates and downloads nothing (the same check that 8.7 makes on
   the server with `409 ambiguous`).
3. For every entry in `files`, `GET` its `url` with the `Authorization` header and without
   following redirects automatically. The answer is `302`; follow it manually with a `GET` of
   the `Location` URL that carries **no** `Authorization` header (and no other credential): the
   presigned URL authorises itself, the token must not reach the storage host, and R2 rejects
   a request that combines both. If the presigned `GET` answers `403` because it expired,
   request the `302` endpoint again (once per file).
4. Verify the size and SHA-256 of every downloaded file against the feed entry; on a mismatch,
   delete the file and fail.
5. Write the files into `--out` (default: the current directory) under their `name` and print
   the paths.

### 7.5 Other retries

`GET` requests, including the generic feed, may be retried on network errors, `5xx` and `429`
(honouring `Retry-After`). The tag endpoints (6.31, 6.32) are idempotent and are retried on
`429` the same way. Clients do not retry non-idempotent admin calls
(`POST /api/v1/credentials`, `POST …/secrets`) automatically.

### 7.6 Exit codes

| Code | When                                                                                                                                                                                           |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | success, or an already published version with `--skip-existing`                                                                                                                                |
| 1    | any error not listed below                                                                                                                                                                     |
| 2    | already published, without `--skip-existing`: `409 version_exists` or `409 file_exists` from `init` or `commit` (the pipeline can treat it as a no-op; a re-run matrix job gets `file_exists`) |
| 3    | `426 client_too_old` (the CLI prints the minimum version and a link to the release)                                                                                                            |

## HEAD on native read protocols

Every native `GET` endpoint in sections 8–14 and the Composer protocol in [spec.md](spec.md)
also accepts `HEAD`. The same rule applies to a public repository's own hosts and the panel
download route `/packages/<eco>/<name>/<version>/files/<file>`. This does not add `HEAD`
to `/api/v1`, `/api/v2` or `POST /swift/login`.

- The Worker applies the same authentication, grants, version selection and filtering as
  `GET`. It returns the same status and applicable headers without a body, including on
  errors, authentication challenges and conditional `304` responses. Native responses keep
  `Cache-Control: private, no-store`.
- Where a `GET` below redirects to R2, a `HEAD` also answers `302`. The URL is signed for
  `HEAD` for 15 minutes. Follow it with `HEAD` without forwarding registry credentials.
  R2 returns the object's metadata, including its size, without transferring its contents.
  A URL signed for one method cannot be reused for the other. To download after a successful
  probe, send a fresh `GET` to the registry. The one exception is an OCI blob (14.5): its
  `HEAD` is answered by the Worker itself with `200`, without a redirect.
- Generated indexes, listings, XML and checksums stay on the Worker. Any `Content-Length`
  on a successful `HEAD` describes the corresponding `GET` representation. The length may
  be omitted for dynamically generated responses.

## 8. Generic feed (`/generic/…`)

The read protocol of the generic ecosystem: a JSON feed for HTTP clients such as auto-updaters,
and the protocol `sreg generic get` uses. It is not part of `/api/v1`: sections 1.2, 1.4 and 3
do not apply. It exists only while `generic` is enabled in `ECOSYSTEMS`; otherwise every
`/generic/…` path answers `404 not_found`.

### 8.1 Conventions

- **Authentication**: any form of 2.2. A token with the `read` role sees only the versions covered by its
  `read` `generic` grants, `admin` sees everything, a token without `read` (`publish` only) gets `403 forbidden`. A
  missing or invalid credential gets `401 unauthorized` with
  `WWW-Authenticate: Bearer realm="serverless-registry"`. A `read` credential without a grant
  for the package gets `404 not_found`, as in section 4. The public packages are served without
  a credential under `/public/generic/` (section 13).
- **Methods**: `GET` and `HEAD`. Other methods answer `404 not_found`. `/generic` is the same as
  `/generic/`.
- **Endpoints**:

  | Path                                          | Answer                                                     | Section |
  | --------------------------------------------- | ---------------------------------------------------------- | ------- |
  | `/generic/`                                   | the packages the credential can see                        | 8.2     |
  | `/generic/<name>[?version=<range>]`           | every version (or those satisfying the range) and `latest` | 8.3     |
  | `/generic/<name>/latest[?version=<range>]`    | the highest qualifying version                             | 8.4     |
  | `/generic/<name>/<version>`                   | one version                                                | 8.5     |
  | `/generic/<name>/<version>/<file>`            | `302` to the file                                          | 8.6     |
  | `/generic/<name>/<version>/-/download?label=` | `302` to the one file of the version the labels select     | 8.7     |
  | `/generic/<name>/latest/-/download?label=`    | `302` to the one file the labels select in the 8.4 version | 8.7     |

- **Paths**: `<name>` is one path segment; the `/` of a grouped name is sent as `%2F`
  (`acme%2Fplugin-foo`), and the Worker matches on the raw path as in 1.3. A literal `/` would
  be ambiguous (`/generic/acme/latest`). `<version>` is the exact version, `<file>` the exact
  file name, both percent-encoded. The `-/download` suffix of 8.7 cannot collide with a file
  named `-`: its path has one segment more than 8.6.
- **Responses**: JSON in UTF-8 (`Content-Type: application/json; charset=utf-8`), and
  `Cache-Control: private, no-store` on every response, like every native protocol. Errors use
  the body of section 4 (`invalid_request`, `unauthorized`, `forbidden`, `not_found`,
  `ambiguous` (8.7 only), `internal_error`, `provider_unavailable`).
- **ETag**: every `200` JSON response carries a strong `ETag`: a quoted prefix of the hex
  SHA-256 of the body (clients treat it as opaque). A request whose `If-None-Match` contains
  that value (or `*`) gets `304 Not Modified` with the `ETag` and no body. The body depends on
  the credential, so the `ETag` does too. `no-store` keeps shared caches out; an application
  that keeps its own copy of a response revalidates it with `If-None-Match`.
- **URLs**: every `url` field is the URL of the `302` endpoint of 8.6
  (`<PUBLIC_URL>/generic/<name>/<version>/<file>`), never a presigned URL, so a stored response
  stays valid.
- **Query parameters**:
  - `label=<key>:<value>`, repeatable: split at the first `:`; the key must match the label
    key format of 6.4, otherwise `400 invalid_request`. A file matches when it has every
    requested label with exactly the requested value. Labels filter only the files: a version
    without a matching file is still listed, with an empty `files` array.
  - `include=yanked`: also return yanked versions (8.3, 8.5, and 8.7 with an explicit
    version).
  - `channel=prerelease` (8.4 and `latest` in 8.7 only): also consider prerelease versions.
  - `version=<range>` (8.3, 8.4 and `latest` in 8.7): a version constraint in npm
    (node-semver) syntax, e.g. `^1.2`, `~1.4.0`, `>=1.2 <2`, `1.x || >=3`, sent
    percent-encoded. This is the generic feed's own selector: it is not the grant syntax
    (5.1), which a `version=` value must not use, and it has not changed. Only versions
    satisfying it qualify. A prerelease satisfies it only when
    a comparator of the range names the same `major.minor.patch` with a prerelease
    (`>=2.0.0-beta.0` admits `2.0.0-beta.1`, `^2` does not), the node-semver rule. With `channel=prerelease`, a prerelease also qualifies when its release version satisfies the range (`^2` admits
    `2.0.0-beta.1` because `2.0.0` satisfies it, `^1` does not). A range that does not parse,
    an empty value or the parameter given twice is `400 invalid_request`. Elsewhere it is
    validated the same way but has no effect.
  - Any other value of `include` or `channel` is `400 invalid_request`; unknown parameters
    are ignored.
- **Versions** are compared by semver precedence. `latest` is the highest non-yanked stable
  version covered by the credential's grants, computed on the fly from the manifests, or
  `null` when there is none.
- A file entry is `{ name, size, sha256, digests?, labels, url }`; `digests` only when the
  version has them (6.5); `labels` is always present (`{}` when
  the file has none).

### 8.2 `GET /generic/`

Packages the credential can see (at least one version covered by its grants, yanked
included), sorted by name:

```json
{
  "packages": [
    { "name": "acme/plugin-foo", "latest": "1.4.0" },
    { "name": "acme/plugin-bar", "latest": null }
  ]
}
```

### 8.3 `GET /generic/<name>`

All versions of a package covered by the grants, highest first (clients must not rely on the
order of object keys); yanked versions only with `?include=yanked`. `?label=` filters the files
of every version. `latest` is not affected by `?label=` or `?include=`.

With `?version=<range>`, `versions` holds only the versions satisfying the range (a
prerelease only when the range pins it; `channel` has no effect here), and `latest` is the
highest non-yanked one of them, which is what 8.4 answers for the same range without
`channel`, or `null` when there is none. A range that matches nothing answers `200` with an
empty `versions` object.

```json
{
  "name": "acme/plugin-foo",
  "latest": "1.4.0",
  "versions": {
    "1.4.0": {
      "published": "2026-10-28T11:02:00Z",
      "yanked": false,
      "meta": { "minAppVersion": "3.2" },
      "files": [
        {
          "name": "plugin_foo-x86_64-pc-windows-msvc.dll",
          "size": 1048576,
          "sha256": "2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae",
          "labels": { "platform": "x86_64-pc-windows-msvc", "kind": "library" },
          "url": "https://packages.example.com/generic/acme%2Fplugin-foo/1.4.0/plugin_foo-x86_64-pc-windows-msvc.dll"
        }
      ]
    }
  }
}
```

Errors: `404 not_found` when the package does not exist or no version of it is covered by
the grants.

### 8.4 `GET /generic/<name>/latest`

The highest non-yanked stable version covered by the grants; with `?channel=prerelease`,
prerelease versions are considered too. With `?version=<range>`, the highest non-yanked
version covered by the grants that satisfies the range, prereleases as described in 8.1
(`latest?version=%5E1` is the newest `1.x`). `?label=` filters its files as above but does not
take part in choosing the version: a version without a matching file is answered with an
empty `files` array. Response `200` in the single-version shape:

```json
{
  "name": "acme/plugin-foo",
  "version": "1.4.0",
  "published": "2026-10-28T11:02:00Z",
  "yanked": false,
  "meta": { "minAppVersion": "3.2" },
  "files": [
    {
      "name": "plugin_foo-x86_64-pc-windows-msvc.dll",
      "size": 1048576,
      "sha256": "2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae",
      "labels": { "platform": "x86_64-pc-windows-msvc", "kind": "library" },
      "url": "https://packages.example.com/generic/acme%2Fplugin-foo/1.4.0/plugin_foo-x86_64-pc-windows-msvc.dll"
    }
  ]
}
```

Errors: `400 invalid_request` for an invalid `version` range; `404 not_found` when no version
qualifies.

### 8.5 `GET /generic/<name>/<version>`

One version in the shape of 8.4; `?label=` filters its files. Errors: `404 not_found` when the
version does not exist, is not covered by the grants, or is yanked and `?include=yanked` is
not given.

### 8.6 `GET /generic/<name>/<version>/<file>`

`302 Found` with `Location` set to a presigned `GET` URL of the file, valid for 15 minutes, and
no body. Files of yanked versions stay downloadable. Errors: `404 not_found` when the version
is not covered by the grants or the file does not exist. Clients follow the redirect without
the `Authorization` header (7.4).

### 8.7 `GET /generic/<name>/<version|latest>/-/download`

Downloads the one file that the labels select, for clients that know the platform they need
but not the file name, in a single request:

```
GET /generic/acme%2Fplugin-foo/latest/-/download?version=%5E1&label=platform:x86_64-unknown-linux-gnu
```

1. The version: the exact `<version>` (yanked only with `?include=yanked`, like 8.5), or for
   `latest` the version 8.4 answers for the same `?version=` and `?channel=` (never a yanked
   one). The grants are checked for the resolved version as for any download.
2. The files of that version that carry every `?label=` (`label` is repeatable; without it,
   every file of the version is a candidate).
3. Exactly one file: `302 Found` with `Location` set to a presigned `GET` URL of it, valid for
   15 minutes, as in 8.6, plus `X-Resolved-Version: <version>` and
   `X-Resolved-File: <file name>`, so that the client learns what it got (e.g. to verify it
   against the feed or to name the downloaded file).

Errors: `400 invalid_request` for an invalid `label` or `version`; `404 not_found` when the
version does not exist, is not covered by the grants, is yanked (without `?include=yanked`
for an explicit version), no version qualifies for `latest`, or no file carries the labels;
`409 ambiguous` when more than one file does, with the resolved version and the names of the
candidates, sorted, so that the client can add a label:

```json
{
  "error": "ambiguous",
  "message": "3 files of acme/plugin-foo 1.4.0 match; add labels to select one.",
  "version": "1.4.0",
  "files": [
    "plugin_foo-aarch64-apple-darwin.dylib",
    "plugin_foo-x86_64-pc-windows-msvc.dll",
    "plugin_foo-x86_64-unknown-linux-gnu.so"
  ]
}
```

## 9. NuGet feed (`/nuget/…`)

The NuGet V3 protocol, as used by `dotnet` and NuGet clients. It is not part of `/api/v1`:
sections 1.2, 1.4 and 3 do not apply. It exists only while `nuget` is enabled in `ECOSYSTEMS`;
otherwise every `/nuget/…` path answers `404 not_found`.

### 9.1 Conventions

- **Authentication**: any form of 2.2. NuGet clients send Basic credentials from
  `packageSourceCredentials` in `nuget.config` (user name = the token's login, password = the
  token's password); Bearer works too. A token with the `read` role sees only the versions allowed by its
  `read` `nuget` grants, including transitive access (5.3), `admin` sees everything, a token without `read` gets `403 forbidden`. A missing
  or invalid credential gets `401 unauthorized` with both
  `WWW-Authenticate: Basic realm="serverless-registry"` and
  `WWW-Authenticate: Bearer realm="serverless-registry"`, so that `dotnet` prompts for
  credentials. A `read` credential without a grant for the package gets `404 not_found`.
- **Methods**: `GET` and `HEAD`. Other methods answer `404 not_found`.
- **Paths**: `<id>` and `<ver>` are lower case, with `<ver>` in the normalised form (5.2); the
  Worker matches `<id>` case-insensitively and normalises `<ver>` before matching.
- **Responses**: JSON in UTF-8, except the `.nuspec` (XML), `.nupkg.sha512` (plain text) and the `302` redirect;
  `Cache-Control: private, no-store` on every response. Error bodies follow section 4.
- **Yank**: a yanked version has `listed: false` in the registration and is left out of
  search, but the flat container still lists it and serves its `.nupkg`, `.nupkg.sha512` and `.nuspec`.
- All URLs below are absolute and start with `PUBLIC_URL`.

### 9.2 `GET /nuget/index.json`

The service index:

```json
{
  "version": "3.0.0",
  "resources": [
    {
      "@id": "https://packages.example.com/nuget/flat/",
      "@type": "PackageBaseAddress/3.0.0"
    },
    {
      "@id": "https://packages.example.com/nuget/registration/",
      "@type": "RegistrationsBaseUrl/3.6.0"
    },
    {
      "@id": "https://packages.example.com/nuget/search",
      "@type": "SearchQueryService/3.5.0"
    }
  ]
}
```

### 9.3 `GET /nuget/flat/<id>/index.json`

The versions of the package covered by the grants, yanked ones included, lower case and
normalised, in ascending order:

```json
{ "versions": ["1.0.0", "1.2.0-beta.1", "1.2.0"] }
```

Errors: `404 not_found` when the package does not exist or no version is covered.

### 9.4 `GET /nuget/flat/<id>/<ver>/<id>.<ver>.nupkg`

`302 Found` to a presigned `GET` URL of the `.nupkg`, valid for 15 minutes. .NET drops the
`Authorization` header when it follows a redirect to another host, so the redirect to R2 works.
Errors: `404 not_found`.

### 9.4.1 `GET /nuget/flat/<id>/<ver>/<id>.<ver>.nupkg.sha512`

`200 OK`, `Content-Type: text/plain; charset=utf-8`: the SHA-512 of the exact uploaded
`.nupkg` bytes, encoded as Base64 (not hex), without a trailing newline. Authentication,
version normalization, read grants (including transitive access), and yank behavior are the
same as for the archive. `Cache-Control: private, no-store` applies to errors too.

The NuGet adapter declares `digests: ["sha512"]`; commit computes and stores the hex digest
in `files[].digests.sha512`. The flat index derives a per-version digest map from manifests,
but the version-list response remains `{ "versions": [...] }` without that map.
Errors: `404 not_found` for an unknown or inaccessible version, or a missing digest (including
legacy indexes). Reindex alone does not compute missing digests: use admin `backfill-digests`
(6.11.1), then reindex the package (6.11). No hashing takes place on download requests.

This endpoint exposes an archive checksum for consumers that request it. It does not make
standard `dotnet restore` compare downloads against a server-provided checksum. NuGet's
`packages.lock.json` content hash and signed-package verification are separate client-side
mechanisms. In particular, a signed package's lock-file content hash may differ from the
SHA-512 of its complete archive. Neither `packageHash` catalog metadata nor a catalog service
is added by this endpoint.

### 9.5 `GET /nuget/flat/<id>/<ver>/<id>.nuspec`

The stored `nuspec` string of the version, verbatim, with
`Content-Type: application/xml; charset=utf-8`. Errors: `404 not_found`.

### 9.6 `GET /nuget/registration/<id>/index.json`

The registration index with one page, inlined, holding every version covered by the grants
(yanked ones with `listed: false`) in ascending order. No separate page or leaf documents are
served, so their `@id` values are the URL of this document with a fragment.

```json
{
  "count": 1,
  "items": [
    {
      "@id": "https://packages.example.com/nuget/registration/acme.sdk/index.json#page/1.2.0/1.2.0",
      "count": 1,
      "lower": "1.2.0",
      "upper": "1.2.0",
      "items": [
        {
          "@id": "https://packages.example.com/nuget/registration/acme.sdk/index.json#1.2.0",
          "packageContent": "https://packages.example.com/nuget/flat/acme.sdk/1.2.0/acme.sdk.1.2.0.nupkg",
          "catalogEntry": {
            "@id": "https://packages.example.com/nuget/registration/acme.sdk/index.json#1.2.0",
            "id": "Acme.Sdk",
            "version": "1.2.0",
            "listed": true,
            "published": "2026-10-28T10:12:00Z",
            "packageContent": "https://packages.example.com/nuget/flat/acme.sdk/1.2.0/acme.sdk.1.2.0.nupkg",
            "dependencyGroups": [
              {
                "targetFramework": "net8.0",
                "dependencies": [{ "id": "Newtonsoft.Json", "range": "[13.0.1, )" }]
              }
            ],
            "description": "Acme SDK for .NET",
            "authors": "Acme",
            "tags": ["acme", "sdk"]
          }
        }
      ]
    }
  ]
}
```

`catalogEntry` carries `id` (original casing), `version`, `listed` (not yanked), `published`,
`packageContent`, `dependencyGroups`, and `description`, `authors` and `tags` when the manifest
has them. `published` is the version's publication time (RFC 3339 in UTC, `Z`); a yanked
version keeps it (with `listed: false`) instead of nuget.org's `1900-01-01` marker. A
dependency group whose `targetFramework` is `null` is served without `targetFramework`. Errors:
`404 not_found`.

### 9.7 `GET /nuget/search?q=&skip=&take=&prerelease=`

A simple search over the packages in `_meta/packages.json`, filtered by the grants (it is what
`dotnet package search` uses).

| Parameter    | Default | Meaning                                                              |
| ------------ | ------- | -------------------------------------------------------------------- |
| `q`          | empty   | case-insensitive substring of the package id; empty matches every id |
| `skip`       | `0`     | number of results to skip                                            |
| `take`       | `20`    | number of results to return                                          |
| `prerelease` | `false` | `true` also considers prerelease versions                            |

A non-numeric `skip` or `take`, or a `prerelease` other than `true` or `false`, is
`400 invalid_request`; unknown parameters (such as `semVerLevel`) are ignored. Only listed (not
yanked) versions are considered, and packages without such a version are left out. Results are
sorted by id; `totalHits` counts all matches before `skip` and `take`.

```json
{
  "totalHits": 1,
  "data": [
    {
      "id": "Acme.Sdk",
      "version": "1.2.0",
      "description": "Acme SDK for .NET",
      "authors": "Acme",
      "tags": ["acme", "sdk"],
      "registration": "https://packages.example.com/nuget/registration/acme.sdk/index.json",
      "totalDownloads": 0,
      "versions": [
        {
          "version": "1.2.0",
          "downloads": 0,
          "@id": "https://packages.example.com/nuget/registration/acme.sdk/index.json#1.2.0"
        }
      ]
    }
  ]
}
```

`version` is the highest considered version; `versions` lists every considered version.
Download counts are not tracked and are always `0`.

## 10. Swift registry (`/swift/…`)

The Swift Package Registry protocol (SE-0292), as used by SwiftPM. The registry URL that
clients configure is `<PUBLIC_URL>/swift`. It is not part of `/api/v1`: sections 1.2, 1.4 and
3 do not apply. It exists only while `swift` is enabled in `ECOSYSTEMS`; otherwise every
`/swift/…` path answers `404 not_found`.

### 10.1 Conventions

- **Authentication**: any form of 2.2; SwiftPM sends Basic (from
  `swift package-registry login --username/--password`, the keychain or `.netrc`) or Bearer
  (`--token`). A token with the `read` role sees the versions allowed by its `read` `swift` grants, including
  transitive access (5.3); `admin` sees everything; a token without `read` gets `403`. A missing
  or invalid credential gets `401` with both `WWW-Authenticate: Basic realm="serverless-registry"`
  and `WWW-Authenticate: Bearer realm="serverless-registry"`. A `read` credential without
  access to the package gets `404`.
- **Content negotiation**: every response carries `Content-Version: 1`. The Worker accepts
  `Accept: application/vnd.swift.registry.v1+json` (and `…v1+zip`, `…v1+swift` for archives and
  manifests); a missing `Accept`, or a generic one such as `application/json`, is tolerated.
  An `Accept` naming another API version (e.g. `application/vnd.swift.registry.v2+json`)
  answers `415 Unsupported Media Type`.
- **Errors** are problem details (`Content-Type: application/problem+json`):
  `{ "status": 404, "title": "Not Found", "detail": "…" }`.
- **Paths**: `<scope>` and `<name>` are matched case-insensitively; responses use the casing
  stored with the package. `Cache-Control: private, no-store` on every response.
- **Yank**: a yanked release carries `problem` in the release list (10.2), its metadata answers
  `410` (10.3), and its archive and manifests stay downloadable for `Package.resolved`.

### 10.2 `GET /swift/<scope>/<name>`

The releases covered by the grants:

```json
{
  "releases": {
    "1.2.0": { "url": "https://packages.example.com/swift/acme/Networking/1.2.0" },
    "1.1.0": {
      "url": "https://packages.example.com/swift/acme/Networking/1.1.0",
      "problem": { "status": 410, "title": "Gone", "detail": "this release was yanked" }
    }
  }
}
```

Errors: `404` when the package does not exist or no release is visible.

### 10.3 `GET /swift/<scope>/<name>/<version>`

Release metadata:

```json
{
  "id": "acme.Networking",
  "version": "1.2.0",
  "resources": [
    {
      "name": "source-archive",
      "type": "application/zip",
      "checksum": "a2ac54cf25fbc1ad0028f03f0aa4b96833b83bb05a14e510892bb27dea4dc812"
    }
  ],
  "metadata": {
    "repositoryURLs": ["https://github.com/acme/networking"],
    "readmeURL": "https://github.com/acme/networking/blob/main/README.md"
  },
  "publishedAt": "2026-10-28T10:12:00Z"
}
```

`checksum` is the hex SHA-256 of the archive. `publishedAt` is the version's publication time
(`published`, RFC 3339 in UTC, `Z`). `metadata.repositoryURLs` and
`metadata.readmeURL` are present only when the manifest had `repositoryURL` / `readmeURL`.
`Link` headers point at neighbouring releases among the visible, non-yanked ones:
`rel="latest-version"` (the highest), `rel="successor-version"` (the next higher) and
`rel="predecessor-version"` (the next lower), each omitted when there is none. A yanked release
answers `410` with a problem body. Errors: `404`.

### 10.4 `GET /swift/<scope>/<name>/<version>/Package.swift[?swift-version=X]`

The content of a `manifest` file, verbatim, as `Content-Type: text/x-swift`. Without
`swift-version` it is `Package.swift`. With `swift-version=X` it is `Package@swift-X.swift`
when it exists, otherwise the variant with the highest version not above `X` (SwiftPM's own
selection rule), otherwise `Package.swift`. Every response lists the other variants as
`Link: <…/Package.swift?swift-version=5.9>; rel="alternate"; filename="Package@swift-5.9.swift"; swift-tools-version="5.9"`.
The Worker serves the manifest directly so the client sees the alternate links on the final
response. `HEAD` checks the selected object with R2's metadata operation and returns the same
`Content-Type`, `Content-Version`, `Link` (when present), `ETag` and `Last-Modified` as `GET`.
Errors: `404`.

### 10.5 `GET /swift/<scope>/<name>/<version>.zip`

`302 Found` to a presigned `GET` URL of the source archive, valid for 15 minutes, with
`Digest: sha-256=<base64 of the SHA-256>`. Yanked releases stay downloadable. SwiftPM does not
forward `Authorization` to the storage host. Errors: `404`.

### 10.6 `GET /swift/identifiers?url=<repo-url>`

Maps a repository URL to package identities:

```json
{ "identifiers": ["acme.Networking"] }
```

The URL is compared case-insensitively with the `repositoryURL` of every visible package's
manifests, with or without a trailing `.git`. Errors: `400` without `url`, `404` when no
visible package matches.

### 10.7 `POST /swift/login`

`swift package-registry login` checks the credentials with this request. It answers `200` with
an empty body for any valid credential, and `401` otherwise.

## 11. Maven repository (`/maven/…`)

The Maven 2 repository layout, as used by Maven and Gradle (Android included). Clients
configure `<PUBLIC_URL>/maven` as the repository URL. It is not part of `/api/v1`: sections
1.2, 1.4 and 3 do not apply. It exists only while `maven` is enabled in `ECOSYSTEMS`;
otherwise every `/maven/…` path answers `404 not_found`.

### 11.1 Conventions

- **Authentication**: any form of 2.2; Maven sends Basic from `settings.xml`
  (`<server><username>`/`<password>`), Gradle Basic from `credentials { username; password }`
  or Bearer through `HttpHeaderCredentials`. A token with the `read` role sees the versions allowed by its
  `read` `maven` grants, including transitive access (5.3); `admin` sees everything; a token
  without `read` gets `403`. A missing or invalid credential gets `401` with both
  `WWW-Authenticate: Basic realm="serverless-registry"` and
  `WWW-Authenticate: Bearer realm="serverless-registry"`, so that Maven sends its credentials.
  A `read` credential without access to the package gets `404`.
- **Paths**: `<group/as/path>` is the `groupId` with `.` replaced by `/`. The Worker parses a
  path from its end: the last segment is the file name; `maven-metadata.xml` (and its
  checksums) directly under `<group/as/path>/<artifactId>/` is the package metadata; otherwise
  the segment before the file is the version and the one before it the `artifactId`.
  Version-level `maven-metadata.xml` files (used only for snapshots) answer `404`.
- **Responses**: `Cache-Control: private, no-store` on every response; error bodies follow
  section 4.
- **Yank**: a yanked version disappears from `maven-metadata.xml`; its files stay
  downloadable under their full paths, which Maven and Gradle lockfiles use.

### 11.2 `GET /maven/<group/as/path>/<artifactId>/maven-metadata.xml`

Generated from the manifests of the visible, non-yanked versions, as
`Content-Type: application/xml`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<metadata>
  <groupId>com.acme</groupId>
  <artifactId>sdk</artifactId>
  <versioning>
    <latest>1.5.0-rc1</latest>
    <release>1.4.0</release>
    <versions>
      <version>1.3.0</version>
      <version>1.4.0</version>
      <version>1.5.0-rc1</version>
    </versions>
    <lastUpdated>20261028101200</lastUpdated>
  </versioning>
</metadata>
```

`<versions>` is in ascending `ComparableVersion` order; `<latest>` is the highest version,
`<release>` the highest non-prerelease version (5.2), omitted when there is none;
`<lastUpdated>` is the newest `published` of the listed versions as `yyyyMMddHHmmss` in UTC;
the Maven layout has no per-version publication time.
`maven-metadata.xml.sha1`, `.md5`, `.sha256` and `.sha512` are computed from the generated XML
(which depends on the credential) and returned as lower-case hex in `text/plain`. Errors:
`404` when no version is visible.

### 11.3 `GET /maven/<group/as/path>/<artifactId>/<version>/<file>`

`302 Found` to a presigned `GET` URL of the file, valid for 15 minutes. Maven and Gradle do not
forward `Authorization` to the storage host. Errors: `404` when the version is not visible or
the file does not exist.

### 11.4 `GET …/<version>/<file>.sha1|.md5|.sha256|.sha512`

The digest of a version file as lower-case hex in `text/plain`: `.sha256` from the file's
`sha256`, the others from its `digests` (6.5). Errors: `404` when the file or that digest does
not exist.

## 12. npm and cargo read protocols

These details of the native npm and cargo protocols are implemented as described here; the
spec describes the endpoints in general terms.

Packages with no visible version: for a `read` credential, the npm packument and the composer
`p2/<vendor>/<package>.json` answer `404` when the package name is outside the credential's
grants and transitive closure (5.3). When the name is granted but no version of it is visible
(for example all of them are yanked or outside the granted range), they answer `200` with an
empty document: a packument whose `versions`, `dist-tags` and `time` are empty, and for
composer `{ "packages": { "<name>": [] }, "minified": "composer/2.0" }`. The cargo index
answers `404` in both cases, and the single-version endpoint `/npm/<name>/<version>` answers
`404` whenever the version is not visible.

Composer p2 entries (`GET /composer/p2/<vendor>/<package>.json`, before minification): the
version's `composer.json` without `version`, `version_normalized`, `time`, `published-time`,
`dist` and `source`, plus `name`, `version`, `version_normalized`, `time`, `published-time` and
`dist` computed by the registry. `time` and `published-time` are both the version's
`published` in PHP's `DATE_RFC3339` form, `2026-10-28T10:12:00+00:00`; Composer's cooldown
reads `published-time`. They are omitted only when the stored `published` is not a valid
timestamp, which never happens for data written by the Worker.

### 12.1 npm (`/npm/…`)

- **Packument** (`GET /npm/<@scope/name>`, also with `%2f`): exactly the keys `_id`, `name`,
  `dist-tags`, `versions` and `time`. `versions` is in ascending version order; each entry is
  the version's `package.json` without keys starting with `_`, plus `name`, `version`, `_id`
  (`<name>@<version>`) and `dist: { tarball, integrity }` with `integrity` =
  `sha256-<base64>`. `time` has `created`, `modified` and one entry per version. Yanked
  versions are absent from `versions`, `time` and `dist-tags`.
- **Tarball URL**: always `<PUBLIC_URL>/npm/<@scope/name>/-/<unscoped>-<version>.tgz`, whatever
  the uploaded file was called. The route also accepts the `npm pack` form
  `<scope>-<unscoped>-<version>.tgz`; both answer `302` to a presigned `GET`.
- **Dist-tags** are not stored; they are derived from the manifests on every request (the tag
  each version was published with, 6.4):
  - every tag points at the highest visible version published with it;
  - when no visible version asked for `latest`, `latest` falls back to the highest stable
    version, and `next` likewise to the highest prerelease;
  - other tags disappear when all their versions are hidden (yanked, deleted or not granted);
  - an explicit `latest` on a lower or prerelease version is kept.
- **Single version** (`GET /npm/<name>/<version-or-dist-tag>`): the version entry as in the
  packument; `404` when the version (or the version the tag points at) is not visible.
- **`GET /npm/-/ping`** answers `{}` and **`GET /npm/-/whoami`** answers
  `{ "username": "<project>" }`, for any credential role (`publish` included).

### 12.2 cargo (`/cargo/…`)

- **Crate names** are lower case, `^[a-z][a-z0-9_-]{0,63}$`; the `.crate` file of a version is
  named `<name>-<version>.crate` (6.4).
- **`GET /cargo/index/config.json`** requires a credential, like the rest of the registry.
- **Index files**: one JSON line per version, in ascending version order, yanked versions
  included (`"yanked": true`). The keys of a line, in this order: `name`, `vers`, `deps`,
  `cksum`, `features`, `features2` (when present), `yanked`, `links` (when present),
  `rust_version` (when present), `pubtime` (when present), `v` (always `2`). `pubtime` is the
  version's `published` as `yyyy-mm-ddThh:mm:ssZ`, the only form cargo parses, also on yanked
  lines; it is omitted only when the stored `published` is not a valid timestamp.
- **`GET /cargo/api/v1/crates/<name>`**:
  `{ "crate": { "name", "max_version", "versions": [ { "num", "yanked" } ] } }`, versions
  highest first.

## 13. Public access (`/public/…`)

The anonymous entry point of the read protocols. It exists only while public access is on (at
least one public grant, 6.24): otherwise every `/public/…` path answers `404 not_found`.

### 13.1 Conventions

- **Paths**: `/public/<eco><rest>` is the request `/<eco><rest>` of sections 8–12 and the spec (for OCI see the last item),
  for every enabled ecosystem, with the same methods (including `HEAD` on every `GET` route),
  query parameters, responses and `ETag`/`If-None-Match` handling
  (the `ETag` values differ from the private route's, because the URLs in the body do), made by an anonymous identity whose `read` grants are the public grants (6.24); transitive
  access (5.3) follows only the public grants with `transitive: true`. A disabled ecosystem,
  an unknown one, `/public` and `/public/` answer `404 not_found`. The bucket check of the
  native routes applies first (`503 bucket_mismatch`, 6.23), even while public access is off.
- **No authentication**: the Worker does not read `Authorization` (nor the panel cookie) under
  `/public`; a valid, invalid or revoked token is all the same. Clients such as Composer and
  SwiftPM send a host's credentials to every path of the host, so this keeps an anonymous
  install working for a user who also has a token.
- **No challenges**: an answer that would be `401` or `403` on the private route is
  `404 not_found` instead, in the ecosystem's error format (section 4, or problem details for
  Swift), without `WWW-Authenticate`. A package or version that is not public answers exactly
  like one that does not exist.
- **URLs**: every URL in a response that points at the registry is under
  `<PUBLIC_URL>/public` instead of `<PUBLIC_URL>`, whatever origin the stored index was built
  with: the `url` fields of the generic feed, the npm `dist.tarball`, the Composer `dist.url`
  and `metadata-url`, the cargo `dl` and `api`, the NuGet service index resources, registration
  `@id`s and `packageContent`, the search results' `@id` and `registration`, and the Swift
  release `url`s and `Link` headers. Download redirects use URLs signed for the
  requested method (`GET` or `HEAD`), as on the private routes.
- **Responses**: `Cache-Control: private, no-store` like every native response.
- **Listings and selectors** only ever see the public packages, and name only packages with at
  least one public version (a public `acme/*` with `1.*` does not name a package that has only
  2.x): the Composer `available-packages`, NuGet search, Swift `identifiers` and the generic list; the generic
  `?include=yanked`, `?version=`, `latest` and `/-/download` behave as in section 8. Errors that
  are not about credentials keep their status (a Swift `415`, a generic `409 ambiguous`).
- **OCI** has no entry point under `/public` that a client can use: docker, containerd and the
  other OCI clients address a registry by its host and always request `/v2/…` at the root of
  that host, so `/public/v2` cannot serve them. Anonymous pulls of public images are served at
  `/v2/` of a public repository's own host (13.3).

### 13.2 Per protocol

| Protocol | Client configuration (no credentials)                                                                                    | Differences from the private route                                                                                                        |
| -------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| composer | `repositories: [{ "type": "composer", "url": "<PUBLIC_URL>/public/composer", "canonical": true }]`                       | `metadata-url` is `/public/composer/p2/%package%.json`; `available-packages` lists the public packages                                    |
| npm      | `@<scope>:registry=<PUBLIC_URL>/public/npm/` in `.npmrc`, no `_authToken`                                                | `GET /public/npm/-/whoami` answers `404`; `GET /public/npm/-/ping` answers `{}`                                                           |
| cargo    | `[registries.<name>] index = "sparse+<PUBLIC_URL>/public/cargo/index/"`, no token                                        | `config.json` is `{ "dl": "<PUBLIC_URL>/public/cargo/dl/{crate}/{version}", "api": "<PUBLIC_URL>/public/cargo", "auth-required": false }` |
| NuGet    | `nuget.config` with the source `<PUBLIC_URL>/public/nuget/index.json` and a `packageSourceMapping`, no credentials       | resources, registrations and search results point under `/public/nuget/`                                                                  |
| Swift    | `swift package-registry set <PUBLIC_URL>/public/swift --scope <scope>`, no login                                         | release URLs and `Link` headers point under `/public/swift/`; `POST /public/swift/login` answers `200`                                    |
| Maven    | a repository with the URL `<PUBLIC_URL>/public/maven` and no `<server>` credentials                                      | none (`maven-metadata.xml` carries no URLs)                                                                                               |
| generic  | any HTTP client without `Authorization`; `sreg generic get` without a token (7.4)                                        | file `url`s point under `/public/generic/`                                                                                                |
| OCI      | none under `/public`; on a public repository's host (13.3): `docker pull <host>/<name>:<version>` without `docker login` | `/v2/` answers `200 {}` without a credential and nothing answers `401`                                                                    |

### 13.3 Public repositories on their own hosts

A request whose host is one of a public repository's (6.26) is served as that repository's,
whatever its path:

- `/<eco><rest>` and `/public/<eco><rest>` (for every ecosystem but `oci`) are the request `/<eco><rest>` of sections 8–12 made
  by the repository's anonymous identity, whose `read` grants are its grants, with every rule
  of 13.1 and 13.2, except that the URLs in responses are on the repository's host,
  `https://<host>/<eco>…` (and cargo's `dl` and `api` there). Clients configure, for example,
  `https://<host>/composer`, `sparse+https://<host>/cargo/index/` or `https://<host>/maven`; the
  form with `/public` works too.
- `/v2/…` is the OCI registry of section 14 made by the same anonymous identity: OCI clients
  name only the host (`docker pull <host>/acme/api:1.4.2`). `/v2/` answers `200 {}` without a
  credential, and every answer that would be `401` or `403` is `404` in the OCI error format,
  without a challenge. Automatic tags are computed among the public versions. Unlike the other
  protocols it has no form with `/public`: `/public/v2/…` is `404` on every host.
- `/api/v1/…` answers `404 not_found` (also while the bucket check fails); the panel's sign-in
  and administration do not exist there.
- When the list of repositories cannot be read, a request whose host is not `PUBLIC_URL`'s
  answers `503 provider_unavailable` rather than being served as the registry's.
- `/` and `/packages/<eco>/<name>[/<version>[/files/<file>]]` are the repository's landing page
  and the pages of its packages, for anyone.

A repository without grants answers `404` on every protocol path. Its pages show client
configuration for the root of its host. Like every page of the panel they carry
`<meta name="robots" content="noindex, nofollow">`, and `robots.txt` stays `Disallow: /`. `include_public` (2.4) adds
the grants of every repository to a credential's own.

A consumer that needs private and public packages uses its credential on the private routes,
with `include_public` (2.4), rather than mixing both entry points: npm and SwiftPM map a scope
to one registry, and cargo treats two index URLs as two registries, so the same crate reached
through both would be two different packages.

## 14. OCI registry (`/v2/…`)

> **Status: complete and verified end to end, opt-in.** The Worker implements the publish (6.4, 6.5), the
> read protocol of this section, manual tags (6.31, 6.32), yank, unyank, the delete of versions and
> packages, `reindex` (6.11), `gc` (6.33), `prune` (6.34) with `OCI_UNTAGGED_RETENTION_DAYS`,
> referrers with the artifacts of older cosign versions (6.4, 14.7) and the rules for old clients
> (section 3). `oci` is not in the default of `ECOSYSTEMS` and has to be enabled there. Publishing
> needs `sreg` 0.7.0, the first release with the `sreg oci` commands. It was verified end to
> end with the real clients on real R2, on a paid Workers plan; it was not tested on Workers Free.

The read part of the OCI Distribution API, as used by docker, containerd (Kubernetes), podman,
Helm, ORAS and cosign, for Docker and OCI images, Helm OCI charts, other OCI artifacts and
their referrers. Clients address the registry by its host: `docker pull <host>/<name>:<tag>`.
It is not part of `/api/v1`: sections 1.2, 1.4 and 3 do not apply. It exists only while `oci`
is enabled in `ECOSYSTEMS`; otherwise every `/v2/…` path answers `404 not_found`. The model
behind it (versions, tags, shared blobs, referrers) is in the spec, "OCI module".

### 14.1 Conventions

- **Authentication**: any form of 2.2; OCI clients send Basic with the credentials stored by
  `docker login` (user name = the token's login, password = the token's password). A token
  with the `read` role sees the versions allowed by its `read` `oci` grants (there is no
  transitive access, 5.3); `admin` sees everything; a token without `read` gets `403`
  (`DENIED`), except on `/v2/` itself (14.3). A missing or invalid credential gets `401` with
  **only** `WWW-Authenticate: Basic realm="serverless-registry"`. Unlike the other protocols
  the Worker never adds a `Bearer` challenge here: OCI clients read a `Bearer` challenge as
  the Docker token flow and expect its realm to be the URL of a token service, and a `Bearer`
  challenge with any other realm breaks docker, containerd, podman and oras. The Docker token
  flow is not implemented.
- **Methods**: `GET` and `HEAD`. `POST`, `PUT`, `PATCH` and `DELETE` on any `/v2/` path answer
  `405` with the error `UNSUPPORTED` (14.9): there is no `docker push`.
- **Paths**: `<name>` is the repository name with literal `/` between its segments (it is not
  percent-encoded here, unlike in `/api/v1`, 1.3). A name has no fixed number of segments, so
  the Worker matches a path from its end: the last segment is the reference or digest, the one
  before it is `manifests`, `blobs` or `referrers` (or the path ends in `/tags/list`), and
  everything between `/v2/` and that is the name. `<digest>` is `sha256:<64 lower-case hex>`.
- **Access** is decided by one function for version names, tags, digests, platform manifests
  and blobs: a manifest or blob is readable when at least one version the credential may read
  contains it (for a referrer: when the credential may read at least one owner of its subject,
  14.7). A credential without access gets the same `404` as for something that does not exist.
- **Responses**: `Cache-Control: private, no-store` on every response. Manifests are served as
  stored, byte for byte, whatever the request's `Accept` header says; the Worker converts
  nothing. JSON documents the Worker generates (`/v2/`, `tags/list`, `_catalog`, referrers,
  errors) are UTF-8.
- **Errors** use the OCI error body, `Content-Type: application/json`:

  ```json
  { "errors": [{ "code": "MANIFEST_UNKNOWN", "message": "manifest unknown" }] }
  ```

  | Code                        | Status | When                                                                                                 |
  | --------------------------- | ------ | ---------------------------------------------------------------------------------------------------- |
  | `UNAUTHORIZED`              | 401    | no credential, or it could not be verified                                                           |
  | `DENIED`                    | 403    | a valid credential without the `read` role, or a login token limited to yank, unyank or delete       |
  | `NAME_UNKNOWN`              | 404    | `tags/list` of a repository that does not exist or that the credential may not read                  |
  | `MANIFEST_UNKNOWN`          | 404    | a manifest route: unknown repository, version, tag or digest, a yanked version by name, or no access |
  | `BLOB_UNKNOWN`              | 404    | a blob route: unknown repository or digest, or no access                                             |
  | `UNSUPPORTED`               | 405    | a write method (14.9)                                                                                |
  | `PAGINATION_NUMBER_INVALID` | 400    | `n` is not a valid page size (14.6, 14.8)                                                            |
  | `TOOMANYREQUESTS`           | 429    | the request has to be repeated later                                                                 |
  | `UNAVAILABLE`               | 503    | the registry, or this repository (`repository_unavailable`, section 4), is not available             |
  | `UNKNOWN`                   | other  | any other failure                                                                                    |

  The `404` codes follow the route, not the reason, so a credential cannot learn whether a
  repository, version or blob exists. `message` is for humans and never contains secrets. The
  gates that come before every native protocol (`503 bucket_mismatch`,
  `503 migration_in_progress`, section 4) keep their status.

- **Yank**: a yanked version is left out of `tags/list`, is skipped by automatic tags, makes
  the manual tags that point at it unavailable and answers `404` by name; its manifests and
  blobs stay readable **by digest**.

### 14.2 Versions and tags

A reference in `/v2/<name>/manifests/<reference>` is a version name, a tag or a digest. One
resolver serves this section, the package listings (6.6, 6.7) and the panel.

- **Version**: the immutable name it was published under (5.2).
- **Automatic tags** are computed on every request and are not stored:

  | Tag          | Resolves to                                           |
  | ------------ | ----------------------------------------------------- |
  | `N`, `N.M`   | the highest stable unprefixed version of that line    |
  | `vN`, `vN.M` | the same over the `v`-prefixed versions               |
  | `latest`     | the highest stable semver-like version of either form |

  The order is the version order of 5.2, not the order of publication. Prereleases (including
  variant names such as `1.4.2-alpine`), yanked versions, untagged versions and referrers
  never qualify. The tag is computed **among the versions the credential may read** (its
  `read` grants; `admin`: all versions), so the same tag can name different images for
  different credentials. When no version qualifies the tag does not exist (`404`); there is no
  fallback to another version.

- **Manual tags** are every other name, set with 6.4 (`manifest.tags`) and 6.31 and removed
  with 6.32. A manual tag is resolved first and filtered afterwards: when the credential may
  not read its target, or the target is yanked, the tag answers `404`. It is back when the
  target is unyanked and the assignment still exists; deleting the target removes the
  assignment.
- A version and a manual tag never share a name, and neither can take the name of an automatic
  tag, so a reference is never ambiguous.

### 14.3 `GET /v2/`

`200` with the body `{}` for any valid credential, whatever its role, except a login token that
is limited to yank, unyank or delete (`403`, `DENIED`); `401` (`UNAUTHORIZED`, with the Basic
challenge) otherwise. `docker login` and the other clients use it to check
credentials.

### 14.4 `GET /v2/<name>/manifests/<reference>`

The manifest that `<reference>` (a version, a tag or a digest, 14.2) names, inline: the stored
bytes with

- `Content-Type`: the media type the manifest was published with (for example
  `application/vnd.oci.image.manifest.v1+json`, `application/vnd.oci.image.index.v1+json`,
  `application/vnd.docker.distribution.manifest.v2+json`,
  `application/vnd.docker.distribution.manifest.list.v2+json`), exactly;
- `Content-Length`: the size of the bytes;
- `Docker-Content-Digest`: `sha256:<hex>` of the bytes.

A version or tag resolves to the root manifest of the version. A digest names any manifest of
the repository: a root manifest, a platform manifest of an index, or a referrer. A referrer has no
other reference, except a legacy cosign artifact, which its cosign name finds, too (14.7). `HEAD` answers
the same status and headers without a body. Errors: `404` (`MANIFEST_UNKNOWN`).

### 14.5 `GET /v2/<name>/blobs/<digest>`

- `GET`: `302 Found` with `Location` set to a presigned `GET` URL of the object, valid for 15
  minutes, and no body. The presigned URL authorises itself; the registry credentials are not sent to
  the storage host.
- `HEAD`: answered by the Worker itself, without a redirect: `200` with `Content-Length` (the
  size of the blob) and `Docker-Content-Digest`, and no body.

Errors: `404` (`BLOB_UNKNOWN`).

### 14.6 `GET /v2/<name>/tags/list`

The names the credential can pull by: the versions it may read (not yanked, not untagged, not
referrers), the automatic tags that resolve for it and the manual tags whose target it may
read, in byte order:

```json
{ "name": "acme/api", "tags": ["1", "1.4", "1.4.2", "1.4.2-alpine", "latest", "stable"] }
```

Pagination follows the OCI distribution specification: `?n=<integer>` limits the number of
entries, `?last=<tag>` starts after that entry, and when more entries follow, the response
carries `Link: </v2/<name>/tags/list?n=<n>&last=<last entry>>; rel="next"`. Without `n` the
whole list is returned. Errors: `404` (`NAME_UNKNOWN`) when the repository does not exist or
the credential may read none of its versions.

### 14.7 `GET /v2/<name>/referrers/<digest>`

The referrers of the manifest `<digest>` (signatures, SBOMs, attestations): always `200` with
an OCI image index, `Content-Type: application/vnd.oci.image.index.v1+json`, also when the
digest is unknown or has no referrer the credential may read (`"manifests": []`):

```json
{
  "schemaVersion": 2,
  "mediaType": "application/vnd.oci.image.index.v1+json",
  "manifests": [
    {
      "mediaType": "application/vnd.oci.image.manifest.v1+json",
      "digest": "sha256:b79606fb3afea5bd1609ed40b622142f1c98125abcfe89a76a661b0e8e343910",
      "size": 1175,
      "artifactType": "application/vnd.dev.cosign.artifact.sig.v1+json",
      "annotations": { "org.opencontainers.image.created": "2026-12-20T10:12:00Z" }
    }
  ]
}
```

- Each descriptor carries `mediaType`, `digest`, `size`, `artifactType` (of the referrer's
  manifest, falling back to its `config.mediaType`) and `annotations` (of the referrer's
  manifest; absent when it has none).
- `?artifactType=<type>` keeps only the descriptors with that `artifactType`; the response
  then carries the header `OCI-Filters-Applied: artifactType`.
- **Access.** The owners of a subject are the versions of the repository that contain the
  digest, as their root or as a platform manifest. A referrer is listed (and its manifest and
  blobs are readable) when the credential may read at least one owner; a grant for the
  referrer's own version name does not count. It is hidden while all owners that the credential
  may read are yanked, or while it is yanked itself: it is then not listed here and `404` by its
  cosign name, but still readable by digest (14.1).
- A platform manifest with a `subject` inside an index (an attestation of Buildx) is a part of its
  image and not listed.
- The oldest referrer comes first. An artifact that is stored twice, under a cosign name and as a
  referrer with a `subject`, is listed once. The list is not paginated.
- Legacy cosign artifacts (stored under `sha256-<hex>.sig`, `.att`, `.sbom`, 6.4) are
  referrers of the digest their name encodes: they are listed here and also resolve by their
  cosign name through 14.4, with the same access rule. They are not in `tags/list`.
- At most 16 referrers exist per subject (6.4).

### 14.8 `GET /v2/_catalog`

The repositories the credential may list, that is those with at least one version it may read
(`admin`: all), in byte order:

```json
{ "repositories": ["acme/api", "acme/team/worker"] }
```

`n`, `last` and the `Link` header work as in 14.6.

### 14.9 Write methods

`POST`, `PUT`, `PATCH` and `DELETE` on any path under `/v2/` answer `405 Method Not Allowed`
with

```json
{
  "errors": [
    {
      "code": "UNSUPPORTED",
      "message": "This registry does not accept pushes; publish with `sreg oci publish`."
    }
  ]
}
```

so `docker push` and `helm push` fail at their first write request with the reason. Images are
published with `sreg oci publish` (6.4, 7.2).

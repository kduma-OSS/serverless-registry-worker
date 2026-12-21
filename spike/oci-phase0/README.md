# OCI phase 0 spike: operator instructions

Throw-away code for phase 0 of the OCI plan ("Phase 0 experiments"). It deploys a small
read-only OCI registry Worker (`sreg-oci-spike`) on a **test** Cloudflare account with a real
R2 bucket, fills it with test images, and runs real clients and R2 experiments against it.
Nothing here is merged or released; the result files are what phase 1 needs.

Read this first:

- The Worker gets a **public `workers.dev` URL**. The only protection of the registry and of
  the admin API (`/x/*`, which can read, write and delete everything in the bucket) is one
  HTTP Basic password. Use a long random password (step 4 generates one), use a test account,
  and tear everything down when you are done (last section).
- The R2 API token is limited to this one bucket. Still treat it as a secret; it is only ever
  typed into `wrangler secret put`.
- Cost: a few hundred MB in R2 for a short time and a few thousand R2 operations and Worker
  requests. This is expected to stay inside the free allowances, but check the plan of the
  account you use. `r2-checks.mjs --big` uploads and copies 200 MiB objects (deleted again at
  the end of the run).
- The "Workers Free" questions of the plan (CPU limits, subrequest limits) only get a real
  answer when the account is on the **Workers Free** plan. Note the plan next to the results.

All commands are run from the repository root, on macOS (they also work on Linux).

## 1. Prerequisites

```sh
node --version          # 22 or newer
npm install             # once, for wrangler
npx wrangler login
```

Start Docker (OrbStack or Docker Desktop). Optional clients; every missing one is reported as
`SKIPPED (not installed)`:

```sh
brew install podman skopeo crane oras helm cosign kind
podman machine init && podman machine start    # only if you want the podman checks
```

## 2. Create the bucket

```sh
npx wrangler r2 bucket create sreg-oci-spike
```

The name must stay `sreg-oci-spike`: `wrangler.jsonc` binds it and presigned URLs address it.

## 3. Create an R2 API token

In the Cloudflare dashboard: **R2 Object Storage → Manage API tokens** (on the R2 overview
page, under "Account details") **→ Create API token**:

- Permissions: **Object Read & Write**
- Specify bucket: **Apply to specific buckets only → `sreg-oci-spike`**
- TTL: a few days

The confirmation page shows, once: the **Access Key ID**, the **Secret Access Key**, and the
S3 endpoint `https://<account-id>.r2.cloudflarestorage.com`. The account id is also printed by
`npx wrangler whoami`. The endpoint is used **without** the bucket name.

## 4. Write `.env` and set the secrets

`spike/oci-phase0/.env` is gitignored and read by all scripts.

```sh
( umask 077; cat > spike/oci-phase0/.env <<EOF
SPIKE_URL=https://sreg-oci-spike.CHANGE-ME.workers.dev
SPIKE_USER=spike
SPIKE_PASSWORD=$(openssl rand -hex 24)
EOF
)
```

Set the five secrets **before** the first deploy, so the Worker never runs without a password
(wrangler asks whether to create the Worker `sreg-oci-spike`; answer yes):

```sh
set -a; . spike/oci-phase0/.env; set +a
printf '%s' "$SPIKE_USER"     | npx wrangler secret put SPIKE_USER     -c spike/oci-phase0/wrangler.jsonc
printf '%s' "$SPIKE_PASSWORD" | npx wrangler secret put SPIKE_PASSWORD -c spike/oci-phase0/wrangler.jsonc
npx wrangler secret put S3_ENDPOINT          -c spike/oci-phase0/wrangler.jsonc   # https://<account-id>.r2.cloudflarestorage.com
npx wrangler secret put S3_ACCESS_KEY_ID     -c spike/oci-phase0/wrangler.jsonc
npx wrangler secret put S3_SECRET_ACCESS_KEY -c spike/oci-phase0/wrangler.jsonc
```

## 5. Deploy

```sh
npx wrangler deploy -c spike/oci-phase0/wrangler.jsonc
```

The output ends with the URL (`https://sreg-oci-spike.<subdomain>.workers.dev`). Put it into
`SPIKE_URL` in `spike/oci-phase0/.env`, then check:

```sh
set -a; . spike/oci-phase0/.env; set +a
curl -i "$SPIKE_URL/v2/"                                    # 401, WWW-Authenticate: Basic realm="sreg-oci-spike"
curl -s -o /dev/null -w '%{http_code}\n' -u "$SPIKE_USER:$SPIKE_PASSWORD" "$SPIKE_URL/v2/"   # 200
```

## 6. Watch the requests (second terminal)

Every `/v2/*` request is logged with method, path, status, user agent, `hasAuthorization`,
`range` and `accept`. Keep this open while the clients run and save it next to the results:

```sh
npx wrangler tail -c spike/oci-phase0/wrangler.jsonc --format json | tee spike/oci-phase0/results/tail.jsonl
```

(`mkdir -p spike/oci-phase0/results` first if the directory does not exist yet. The log
contains no credentials, only whether an `Authorization` header was present.)

## 7. Build the fixtures and seed the registry

```sh
spike/oci-phase0/scripts/make-fixtures.sh
```

This writes OCI image layouts to `spike/oci-phase0/fixtures/` (gitignored):

| Fixture  | Content                                                                                                                                                                                          | Needs                                       |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| `single` | one `linux/amd64` image, plain image manifest                                                                                                                                                    | Docker Buildx                               |
| `multi`  | `linux/amd64` + `linux/arm64` with the default Buildx provenance attestations                                                                                                                    | Docker Buildx                               |
| `big`    | one image with a 64 MiB random layer (`FIXTURE_BIG_MB`, `0` skips it)                                                                                                                            | Docker Buildx                               |
| `signed` | the single image signed with cosign (legacy `sha256-<hex>.sig` tag and, if the cosign version can, an OCI 1.1 referrer) plus an artifact attached with `oras attach`; also `fixtures/cosign.pub` | `oras`, `cosign`                            |
| `chart`  | a tiny Helm chart `hello` 0.1.0                                                                                                                                                                  | `helm` and one of `oras`, `skopeo`, `crane` |

`signed` and `chart` go through a temporary `registry:2` container on `localhost:5055`
(`FIXTURE_REGISTRY_PORT`), which is removed again. The images are based on `busybox:stable`
(`FIXTURE_BASE`), so the build pulls from Docker Hub once. The script prints the seed commands
for what it built:

```sh
node spike/oci-phase0/scripts/seed.mjs spike/oci-phase0/fixtures/single spike/single --tag latest
node spike/oci-phase0/scripts/seed.mjs spike/oci-phase0/fixtures/multi  spike/multi  --tag latest
node spike/oci-phase0/scripts/seed.mjs spike/oci-phase0/fixtures/big    spike/big    --tag latest
node spike/oci-phase0/scripts/seed.mjs spike/oci-phase0/fixtures/signed spike/signed --tag latest
node spike/oci-phase0/scripts/seed.mjs spike/oci-phase0/fixtures/chart  spike/charts/hello --tag 0.1.0
```

`seed.mjs <layout-dir> <repo>` walks the graph from the selected entry of `index.json`
(index → manifests → config and layers), also takes every manifest of the layout whose
`subject` points into that graph (OCI 1.1 referrers) and every cosign legacy tag
(`sha256-<hex>.sig|.att|.sbom`) of a seeded manifest, uploads layers and configs through
presigned `PUT` URLs, and writes manifests, tags and referrer descriptors. Running it again
skips what is already there. Options: `--tag T`, `--tag T=REF`, `--all`, `--no-referrers`,
`--dry-run` (see `--help`).

To seed a **real image** (recommended for the limits question, e.g. a large multi-arch image
of your own), export it to a layout first and seed it under any repository name:

```sh
skopeo copy --all docker://docker.io/library/nginx:latest oci:/tmp/nginx:latest
node spike/oci-phase0/scripts/seed.mjs /tmp/nginx spike/nginx --tag latest
```

### Producing a signed image by hand

`make-fixtures.sh` does this for you; the steps, should a cosign version need other flags:

```sh
docker run -d --name reg -p 127.0.0.1:5055:5000 registry:2
oras copy --from-oci-layout spike/oci-phase0/fixtures/single:latest --to-plain-http localhost:5055/signed:latest
DIGEST=$(oras resolve --plain-http localhost:5055/signed:latest)
(cd spike/oci-phase0/fixtures && COSIGN_PASSWORD="" cosign generate-key-pair)
COSIGN_PASSWORD="" cosign sign --yes --key spike/oci-phase0/fixtures/cosign.key --tlog-upload=false localhost:5055/signed@$DIGEST
oras copy -r --from-plain-http localhost:5055/signed:latest --to-oci-layout spike/oci-phase0/fixtures/signed:latest
TAG="sha256-${DIGEST#sha256:}.sig"     # the legacy signature tag has no subject, copy it explicitly
oras copy --from-plain-http localhost:5055/signed:$TAG --to-oci-layout spike/oci-phase0/fixtures/signed:$TAG
docker rm -f reg
```

## 8. R2 checks and Worker experiments

```sh
node spike/oci-phase0/scripts/r2-checks.mjs            # objects of 1 and 50 MiB
node spike/oci-phase0/scripts/r2-checks.mjs --big      # also 200 MiB
```

Options: `--sizes 1,50,200`, `--only <check,...>`, `--skip-checks`, `--skip-experiments`,
`--experiments conditional,rate`, `--experiment-params '{"settle-cost":{"sizes":[50,200,1000]},"rate":{"k":50,"p":8}}'`, `--keep`.
An experiment that works in pages (`commit-gc` replays its schedules on R2 a page at a time)
is called again until it reports no next page; every page is stored.

Verdicts: `PASS` (expectation met), `DIFFERENT` (expectation not met: a **finding**, read
it), `INFO` (recorded, no expectation), `ERROR` (the script could not run the check). The exit
code is non-zero only for `ERROR` or when the deployment cannot be reached.

## 9. Client matrix

```sh
spike/oci-phase0/scripts/clients.sh
```

The registry host for the clients is the host name of `SPIKE_URL`. The script logs each
client in, runs it, logs docker out again, and keeps all other credentials in a temporary
directory that is removed at the end. A failing client is a recorded result, not an error.

**Docker has two image stores and both must be tested.** The script prints which one is
active and how to switch. Run it once per store:

```sh
spike/oci-phase0/scripts/clients.sh --only docker --label docker-classic
# switch the image store (Docker Desktop: Settings → General → "Use containerd for pulling and
# storing images"; OrbStack: Settings → Docker → engine config
# {"features": {"containerd-snapshotter": true}}), restart Docker, then:
spike/oci-phase0/scripts/clients.sh --only docker --label docker-containerd
```

`--label NAME` writes `results/clients-NAME.{txt,json}` instead of `results/clients.*`;
`--only curl,docker,podman,skopeo,crane,oras,helm,cosign,nerdctl,ctr` selects tools.

### Manual steps

**containerd through kind** (the script cannot judge a cluster):

```sh
set -a; . spike/oci-phase0/.env; set +a; HOST=${SPIKE_URL#https://}
kind create cluster --name sreg-oci-spike
kubectl create secret docker-registry sreg-spike --docker-server="$HOST" \
  --docker-username="$SPIKE_USER" --docker-password="$SPIKE_PASSWORD"
PULL='{"spec":{"imagePullSecrets":[{"name":"sreg-spike"}]}}'
kubectl run spike-single --image="$HOST/spike/single:latest" --overrides="$PULL"
kubectl run spike-multi  --image="$HOST/spike/multi:latest"  --overrides="$PULL"
kubectl run spike-nosecret --image="$HOST/spike/single:latest"     # must end in ImagePullBackOff
kubectl get pods -w                                                # first two: Running
kubectl describe pod spike-single | tail -n 15 > spike/oci-phase0/results/kind-single.txt
kubectl describe pod spike-multi  | tail -n 15 > spike/oci-phase0/results/kind-multi.txt
kubectl describe pod spike-nosecret | tail -n 15 > spike/oci-phase0/results/kind-nosecret.txt
kind delete cluster --name sreg-oci-spike
```

**Interrupted pull and resume.** `clients.sh` covers the protocol side with curl
(`blob-range-resume`: half of a layer with `Range`, the rest with `curl -C -`, digest
compared) and makes a best-effort attempt with docker (`pull-interrupted`, then
`pull-after-interrupt`). Whether a real client resumes is only visible in `wrangler tail`: a
resumed download shows a `/v2/.../blobs/...` request with a non-empty `range`. To try by hand
with the `big` fixture: start `docker pull <host>/spike/big:latest`, cut the network (Wi-Fi
off) for ten seconds while the layer downloads, turn it on again, and note whether the pull
continues, restarts or fails, and what `range` values the tail shows. Repeat with
`podman pull` and `skopeo copy`.

## 10. Variants

`--var` on the command line overrides `vars` of `wrangler.jsonc` for that deployment only.
Run the clients with a label for each variant, and deploy the default again afterwards.

```sh
# Does a second (Bearer) challenge break clients? The plan says Basic only.
npx wrangler deploy -c spike/oci-phase0/wrangler.jsonc --var CHALLENGE_MODE:basic+bearer
spike/oci-phase0/scripts/clients.sh --label challenge-basic+bearer
npx wrangler deploy -c spike/oci-phase0/wrangler.jsonc --var CHALLENGE_MODE:bearer+basic
spike/oci-phase0/scripts/clients.sh --label challenge-bearer+basic

# HEAD on a blob answered with a 302 to a HEAD-presigned URL instead of a direct 200.
npx wrangler deploy -c spike/oci-phase0/wrangler.jsonc --var BLOB_HEAD_MODE:redirect
spike/oci-phase0/scripts/clients.sh --label blob-head-redirect

# Back to the default.
npx wrangler deploy -c spike/oci-phase0/wrangler.jsonc
```

In the variants the curl checks `challenge-without-credentials` and `blob-head` report `FAIL`
by design (they assert the default behaviour); what matters there is whether the real clients
still pass.

## Bulk publish (hundreds of files)

The plan allows one publish (`init`, then `commit`, each **one** Worker invocation) to carry up
to 512 files and 64 manifests in a request of at most 4 MiB. `POST /x/bulk-init` (validates the
graph, presigns every upload) and `POST /x/bulk-commit` (heads every file through the binding,
checks size and stored SHA-256, writes every manifest and the tag) measure that with generated
multi-platform images that real clients can pull. Deploy the current code first:

```sh
npx wrangler deploy -c spike/oci-phase0/wrangler.jsonc
bash spike/oci-phase0/scripts/bulk.sh
```

`bulk.sh` runs four images (tag `1.0.0`), then the clients that are installed, and ends with a
table of the four runs:

| Run     | Repository        | Files | Manifests | Question                                       |
| ------- | ----------------- | ----- | --------- | ---------------------------------------------- |
| `2x63`  | `spike/bulk-128`  | 128   | 3         | baseline                                       |
| `8x63`  | `spike/bulk-512`  | 512   | 9         | the proposed file limit                        |
| `63x7`  | `spike/bulk-m64`  | 504   | 64        | the proposed manifest limit                    |
| `16x63` | `spike/bulk-1024` | 1024  | 17        | twice the limit: does it stop, and where? (\*) |

(\*) Run with `--expect-fail`: a failure is the recorded observation, not an error.

`PxL` is P platforms with L layers each (P × (L + 1) files, P + 1 manifests). Docker and
containerd refuse images of more than about 127 layers, hence 63. Options: `--skip-matrix`
(clients only), `--skip-clients`, `BULK_TAIL=0` (no `wrangler tail`), and everything after `--`
goes to `bulk.mjs`. One run by hand:

```sh
node spike/oci-phase0/scripts/bulk.mjs --platforms 8 --layers 63 --repo spike/bulk-512 --tag 1.0.0
```

Each run first deletes `blobs/<repo>/` and the tag (`--no-clean` keeps them), so it always
measures a full publish.

How to read `results/bulk-PxL.json`:

| Field                | Meaning                                                                                                                                                                                                                             |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `image`              | Files, manifests, `requestBytes` (the JSON body of `init` and `commit`, manifests as base64) next to `requestLimitBytes` (4 MiB).                                                                                                   |
| `init`               | HTTP status, `clientMs` (wall clock of the one request), `responseBytes`, and the Worker's `counts` and `timing` (`verifyMs`, `walkMs`, `presignMs`).                                                                               |
| `commitBeforeUpload` | The negative check: a commit before any upload must answer `ok: false` with every file `missing` and write no manifest (`asExpected`).                                                                                              |
| `upload`             | Total time and failures of the presigned `PUT`s (straight to R2).                                                                                                                                                                   |
| `commit`             | HTTP status, `clientMs`, `counts` (`heads`, `manifestPuts`, `tagPuts`, `r2Operations`: the R2 calls of the one invocation), `timing`. On a failure: `error`, `stage` (`head`, `put`, `tag`) and `completedHeads`: where R2 stopped. |
| `verify`             | The tag manifest through `/v2/` (digest equals the root), `HEAD` of every blob (`ok200`), and one blob fetched through the `302` without `Authorization`.                                                                           |
| `result`             | `ok`, `init-failed`, `commit-failed`, `upload-failed`, `verify-failed`.                                                                                                                                                             |

The Worker's `timing` values are approximate (`Date.now()` only advances across I/O in
Workers; see `note` in the file). The real cost is `cpuTime`/`wallTime` of the invocation:
`bulk.sh` records `wrangler tail` into `results/bulk-tail.jsonl` and prints those numbers
(`results/bulk-tail-summary.txt`; by hand:
`node spike/oci-phase0/scripts/bulk.mjs --summarize-tail spike/oci-phase0/results/bulk-tail.jsonl`).
An invocation with an `outcome` other than `ok` (`exceededCpu`, …) is listed too. Stop the tail
of section 6 first if the account limits concurrent tails.

`results/bulk-clients.txt` has one `PASS`/`FAIL`/`SKIP` line with the duration per client check:
`skopeo copy --all` of `spike/bulk-512` and `spike/bulk-m64` (and the number of blobs that
arrived), `crane manifest` / `crane pull`, `oras manifest fetch`, and `docker pull` /
`podman pull` of `spike/bulk-512` (63 layers expected, image removed again).

Teardown: nothing extra; the repositories `spike/bulk-*` live under `blobs/` and `tags/` and go
away with the bucket (section 12).

## 11. What the results answer

Everything is under `spike/oci-phase0/results/` (gitignored). The files contain raw status
codes, headers and bodies; presigned query strings, the password and `Authorization` values
are removed.

### `r2-checks.json`

| Check                                                     | Question of the plan                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `put-correct-stores-sha256`                               | **The key question.** Does R2 store the SHA-256 of a presigned `PUT` so that `head()` returns it? If not, the Worker must hash at commit (plan, "Publishing", SHA-256).                                                                                                                                           |
| `put-wrong-bytes-same-size`                               | Are wrong bytes of the same size rejected? (acceptance: "SHA-256 of uploads is verified on real R2")                                                                                                                                                                                                              |
| `put-without-checksum-header`, `put-wrong-content-length` | Can an uploader escape the verification by dropping the checksum header or changing the length? Both are signed, so both must be refused.                                                                                                                                                                         |
| `reput-same-bytes`, `overwrite-different-sha`             | Is a key write-once? Expected: no, a second URL replaces the object. This is the reason for "unique object per upload" in the storage design.                                                                                                                                                                     |
| `concurrent-put-same-key`                                 | What do simultaneous writes of one key answer (200, 429)? Input for the one-write-per-second assumption.                                                                                                                                                                                                          |
| `binding-put-without-sha256`                              | What does `head()` report when no checksum was stored?                                                                                                                                                                                                                                                            |
| `restore-without-checksum-<N>MiB`                         | "Also after a restore": a copy through the binding without checksum has none stored; `data.hashWorkerMs` is the cost of the fallback (the Worker hashing the object) for 1 / 50 / 200 MiB, or the size at which it fails. `copyWithChecksumStored` says whether a restore tool that passes the checksum keeps it. |
| `get-plain`, `get-range`, `get-multi-range`               | `Range`/resume on the presigned GET (`206`, `Content-Range`, `Accept-Ranges`).                                                                                                                                                                                                                                    |
| `get-with-authorization-header`                           | What happens to a client that keeps `Authorization` on the `302`: does R2 reject signature plus header?                                                                                                                                                                                                           |
| `head-on-get-presigned-url`                               | Why blob `HEAD` is answered directly by the Worker: a GET-presigned URL does not accept `HEAD`.                                                                                                                                                                                                                   |
| `get-after-expiry`                                        | Not run (out of scope); listed so the gap is visible.                                                                                                                                                                                                                                                             |

### `experiments.json`

| Experiment       | Question of the plan                                                                                                                                             |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `conditional`    | Conditional-write semantics of the binding: exactly one of N parallel `onlyIf` writes wins; what a lost condition returns.                                       |
| `rate`           | The one-write-per-second limit on the state document under repeated and concurrent updates; sustainable commits per second per repository.                       |
| `commit-gc`      | Acceptance: "Concurrent commit and GC cannot lose a layer, for every forced interleaving, including a GC that resumes arbitrarily late."                         |
| `two-publishers` | Acceptance: "A publisher cannot reference a blob outside its scope without uploading it itself, also when another publisher uploads the same blob concurrently." |
| `presign-cpu`    | Workers Free: CPU of presigning the upload URLs of one `init`.                                                                                                   |
| `settle-cost`    | Workers Free: R2 operations and time of settle as versions per repository grow; input for the repository ceiling.                                                |

### `seed-<repo>.json`

`graph` holds the numbers for the graph limits ("Real multi-arch images fit the declared
limits"): manifests, indexes, blobs, files, depth, manifest bytes, and `manifestBytesBase64`
(what the manifests weigh inside an `init` request, to compare with the 4 MiB cap). Seed real
images to get real numbers. `discovered` lists the referrers and cosign legacy tags found
("import of legacy cosign signatures and of OCI 1.1 referrers").

### `clients[-label].txt` / `.json` and `tail.jsonl`

| Checks                                                                              | Question of the plan                                                             |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `login`, `login-wrong-password` per tool; curl `challenge-without-credentials`      | Basic-only challenge and logins. Compare with the `challenge-*` variant runs.    |
| `pull-single-by-tag`, `pull-single-by-digest`, `pull-multi-*`, `copy-*`             | End-to-end pulls: docker (both image stores), podman, skopeo, crane, ORAS.       |
| curl `blob-get-follow`, `blob-get-follow-keep-auth`; `hasAuthorization` in the tail | `Authorization` dropped on the `302`, and what happens when it is not.           |
| curl `blob-range-resume`; docker `pull-interrupted`; `range` in the tail            | `Range`/resume (`206`).                                                          |
| curl `manifest-head-by-tag`, `blob-head`; `blob-head-redirect` variant              | HEAD on manifests and blobs.                                                     |
| curl `manifest-accept-*`; `accept` in the tail                                      | Different `Accept` headers and media types; manifests are served as stored.      |
| `push-refused` per tool, curl `push-refused-405`                                    | Clean failure of `docker push` (the recorded output is the message a user sees). |
| docker `imagetools-inspect`, `imagetools-provenance`; `pull-multi-*`                | An image with default Docker Buildx attestations.                                |
| oras `discover-referrers`, `copy-with-referrers`; curl `referrers-*`                | OCI 1.1 referrers.                                                               |
| cosign `tree`, `verify-legacy-tag`, `verify-oci-1-1-referrers`                      | cosign, legacy and OCI 1.1.                                                      |
| helm `show-chart`, `pull`                                                           | Helm.                                                                            |
| `results/kind-*.txt` (manual)                                                       | containerd/kind with an `imagePullSecret`.                                       |

`PASS` for a check with `expect: fail` means the tool failed as it should.

## 12. Teardown

Do all of it; the URL is public.

```sh
# 1. Empty the bucket through the Worker (per top-level prefix).
node --input-type=module -e '
  import { api } from "./spike/oci-phase0/scripts/lib.mjs";
  for (const prefix of ["blobs/", "tags/", "referrers/", "x/"]) console.log(prefix, await api("/x/delete", { prefix }));
'
# 2. Delete the Worker (and with it its secrets), then the bucket.
npx wrangler delete -c spike/oci-phase0/wrangler.jsonc
npx wrangler r2 bucket delete sreg-oci-spike
```

If the bucket is reported as not empty, run step 1 again before deleting the Worker (a large
prefix may need several calls), or empty it in the dashboard.

3. Revoke the R2 API token: dashboard → **R2 Object Storage → Manage API tokens** → the
   token → **Revoke** (or Delete).
4. Local cleanup. **Keep `spike/oci-phase0/results/`**: copy it somewhere outside the
   repository first; it is the outcome of phase 0.

```sh
set -a; . spike/oci-phase0/.env; set +a
docker logout "${SPIKE_URL#https://}"
spike/oci-phase0/scripts/make-fixtures.sh --clean      # fixtures, the buildx builder, the local registry
rm -f spike/oci-phase0/.env
```

# End-to-end checks of the OCI module

`run.sh` publishes images with `sreg` to a **real test deployment**, pulls them with the real
clients and checks the protocol, grants, tags, deletes and concurrency. It is not part of
`npm test`. It works with bash 3.2 (macOS) and on Linux.

Everything it creates in the registry is named `e2e-<timestamp>/…` (repositories) or
`e2e-<timestamp>-…` (credentials) and is removed at the end, also after Ctrl-C, so the deployment
may hold other data. Objects of deleted repositories that a request could not remove go with the
hourly cron. On this machine the images it pulled as tools stay (`registry:2`, BuildKit, the base
image, the kind node).

## Before you start

- A deployment of this branch with `oci` in `ECOSYSTEMS`, under a host name of its own.
- An admin: a project with a password but without a one-time code, or the token of an `admin`
  credential.
- A checkout of `serverless-registry-cli` with the `sreg oci` commands. The registry accepts OCI
  calls only from `sreg` 0.7.0 on, so the harness builds a **copy** of it (in `.cache/`) with the
  version set to 0.7.0. The checkout is never changed.
- Required: `bash`, `curl`, `tar`, `awk`, `node` 22, `cargo`.
- For the complete run: Docker with Buildx, and
  `brew install podman skopeo crane oras helm cosign kind kubectl`. The checks of a missing tool
  are skipped, and the output says so. Without Docker the images are generated (they can be
  pulled, not run) and `crane` serves as the source of copies.

## Running it

```sh
cd test/e2e/oci
cp .env.example .env    # then fill it in; it is gitignored
./run.sh --plan         # what it would do; contacts nothing
./run.sh
```

`.env` has `KEY=value` lines; the environment wins over it.

| Variable                                           | Default          |                                                                          |
| -------------------------------------------------- | ---------------- | ------------------------------------------------------------------------ |
| `E2E_URL`                                          |                  | base URL, `https://<host>` (`http` only on localhost)                    |
| `E2E_ADMIN_PROJECT`, `E2E_ADMIN_PASSWORD`          |                  | the login of an admin; the run makes a temporary admin credential        |
| `E2E_ADMIN_TOKEN`                                  |                  | instead: `<project>:<secret>`                                            |
| `E2E_SREG_SRC`                                     |                  | the checkout of `serverless-registry-cli`                                |
| `E2E_FIRST_RUN`                                    | `0`              | `1`: create that admin when the registry has no credential yet; it stays |
| `E2E_ONLY`, `E2E_SKIP`                             |                  | sections, by number or name: `2,pull` (also `--only`, `--skip`)          |
| `E2E_KEEP`                                         | `0`              | `1`: remove nothing from the registry                                    |
| `E2E_KIND`                                         | `0`              | `1`: pull in a temporary kind cluster                                    |
| `E2E_SCALE`                                        | `0`              | versions to publish into one repository, for example `1000`              |
| `E2E_BIG_MB`                                       | `64`             | size of the large layer                                                  |
| `E2E_PARALLEL`                                     | `8`              | parallel publishes and tag moves                                         |
| `E2E_TIMEOUT`                                      | `300`            | seconds for one check (builds and long uploads have more)                |
| `E2E_REGISTRY_PORT`                                | `5055`           | port of the temporary local registry                                     |
| `E2E_BASE_IMAGE`                                   | `busybox:stable` | base of the built images                                                 |
| `E2E_SREG_VERSION`                                 | `0.7.0`          | version the test build of `sreg` reports                                 |
| `E2E_LAB_PORT`                                     | `8790`           | port of the registry of `--lab`                                          |
| `E2E_TAIL_WORKER`                                  |                  | name of the Worker: follow `wrangler tail` during the concurrency checks |
| `E2E_S3_ENDPOINT`, `E2E_S3_BUCKET`                 |                  | S3 API of the bucket of the deployment, for the restore section          |
| `E2E_S3_ACCESS_KEY_ID`, `E2E_S3_SECRET_ACCESS_KEY` |                  | its key: an R2 API token with Object Read & Write for that bucket        |

Sections: `1 setup`, `2 publish`, `3 pull`, `4 protocol`, `5 grants`, `6 lifecycle`,
`7 concurrency`, `8 scale`, `9 restore`, `10 teardown`. Setup and teardown always run, and each section
publishes what it needs, so any of them can run alone.

```sh
E2E_KIND=1 ./run.sh --only pull          # the clients, with kind
E2E_SCALE=1000 ./run.sh --only scale     # commits take at least a second each
./run.sh --cleanup e2e-20260101120000    # what an E2E_KEEP=1 or a killed run left behind
```

The docker checks use the image store that is active (the output names it). Switch between the
containerd and the classic store in the settings of Docker and run `--only pull` once for each.

## The restore section

With the four `E2E_S3_…` variables the harness plays an accident and a restore **in the bucket of
the deployment**: it copies `oci/pkg/`, `oci/blobs/` and `oci/state/` of a repository to the
temporary directory, deletes them and the index through the S3 API, puts them back with plain
`PUT`s that carry no checksum, and runs a reindex. It also restores a blob with wrong bytes, deletes
only a state document, and leaves the scan of an older garbage collection behind.

It touches only the three repositories it creates for this (`e2e-<timestamp>/restore`,
`…/restore-bad`, `…/restore-state`): `helper.mjs` builds every key from the name of one of them,
refuses any other, and deletes nothing that is not in the backup. When a check breaks off, the
teardown restores the repository first, so that it can be deleted. Only a run that is killed
(`SIGKILL`) between the delete and the restore can leave objects behind that no reindex finds.

## Without a deployment

```sh
E2E_SREG_SRC=/path/to/serverless-registry-cli ./run.sh --lab
```

`--lab` starts the Worker of this checkout with `wrangler dev` on `http://localhost:8790`
(`E2E_LAB_PORT`), with empty storage in a temporary directory, runs the same checks against it and
stops it. It needs `npm install` in the repository and ignores the deployment and admin in `.env`.
It is good for trying a change or the harness itself, but **not a substitute for a real
deployment**: `lab/worker.ts` answers presigned URLs and the S3 calls of the restore section from
the local bucket and verifies no signature, nothing limits writes (so no `429` and no R2 error 10058),
KV is consistent at once, there is no TLS, storage shares the host of the registry, and kind cannot
reach it.

## What has been verified

On a real deployment (R2, paid Workers plan), run from macOS with Docker 29.8 (containerd image
store) and kind 0.33: 90 checks passed, none failed, 6 were skipped (podman, `wrangler tail`, scale),
and the concurrency section with `E2E_TAIL_WORKER` and the scale section with 1,000 versions passed
in runs of their own. The measurements are in `docs/deployment.md`, "Docker and OCI images". Only
in the lab so far: podman 6.2, Docker 25 with the classic and the containerd image store, and the
restore section. Never tested: Workers Free.

## Results

One line per check: `PASS`, `FAIL` or `SKIP`, with its time. `results/<run>.json` has the same
with the reason, notes and output of each failure, and `results/<run>/` the output of every check;
the table of the scale section is in `results/<run>/scale.json` as well. Tokens, passwords and the
query strings of presigned URLs are removed from all of it, but host and repository names are not.

A failed check is a finding, not an error: the exit code is `0`. It is `2` when the harness could
not do its work (configuration, sign-in, the build of `sreg`, an unfinished `--cleanup`) and `130`
after an interrupt.

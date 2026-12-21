#!/usr/bin/env bash
# Local smoke test of the spike Worker: starts `wrangler dev` (Miniflare R2, throw-away state,
# dummy S3 credentials) and exercises /v2/ and /x/ with curl. Prints PASS/FAIL per check.
# Presigned URLs are produced but cannot be fetched locally; scripts/r2-checks.mjs covers them.
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
# A free port unless PORT is given: another process on a fixed port would answer the checks.
PORT="${PORT:-$(node -e 'const s = require("node:net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });')}"
BASE="http://127.0.0.1:$PORT"
AUTH="spike:local-password"
TMP="$(mktemp -d)"
PID=""
PASSED=0
FAILED=0

cat > "$TMP/env" <<VARS
S3_ENDPOINT=https://dummy-account.r2.cloudflarestorage.com
S3_ACCESS_KEY_ID=dummy-access-key
S3_SECRET_ACCESS_KEY=dummy-secret-key
SPIKE_USER=spike
SPIKE_PASSWORD=local-password
VARS

stop() {
  if [ -n "$PID" ]; then
    # wrangler runs workerd as a child: stop the whole process group, then wait for the port.
    kill -- "-$PID" 2>/dev/null
    for _ in $(seq 1 40); do
      curl -s -o /dev/null "$BASE/" || break
      sleep 0.25
    done
    PID=""
  fi
}
trap 'stop; rm -rf "$TMP"' EXIT

# start [extra wrangler args]: runs the Worker and waits until it answers.
start() {
  if curl -s -o /dev/null "$BASE/"; then echo "port $PORT is already in use"; exit 1; fi
  (cd "$ROOT" && exec setsid npx wrangler dev -c spike/oci-phase0/wrangler.jsonc --ip 127.0.0.1 \
    --port "$PORT" --inspector-port 0 --env-file "$TMP/env" --persist-to "$TMP/state" \
    --show-interactive-dev-session=false "$@") > "$TMP/wrangler.log" 2>&1 &
  PID=$!
  for _ in $(seq 1 120); do
    if curl -s -o /dev/null "$BASE/"; then return 0; fi
    if ! kill -0 "$PID" 2>/dev/null; then break; fi
    sleep 0.5
  done
  PID=""
  echo "wrangler dev did not start:"; cat "$TMP/wrangler.log"; exit 1
}

pass() { PASSED=$((PASSED + 1)); echo "PASS  $1"; }
fail() { FAILED=$((FAILED + 1)); echo "FAIL  $1"; [ $# -gt 1 ] && echo "      $2"; return 0; }
# check <name> <actual> <expected>
check() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1" "expected [$3], got [$2]"; fi; }
# contains <name> <haystack> <needle>
contains() { case "$2" in *"$3"*) pass "$1" ;; *) fail "$1" "[$3] not in [$2]" ;; esac; }

status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
# header <name> <curl args>: value of one response header (all occurrences, comma-joined).
header() {
  local name="$1"; shift
  curl -s -D - -o /dev/null "$@" | tr -d '\r' \
    | awk -v n="$name" 'BEGIN{IGNORECASE=1} tolower($0) ~ "^" tolower(n) ":" { sub(/^[^:]*: */, ""); printf "%s%s", sep, $0; sep=", " }'
}
x() { curl -s -u "$AUTH" -X POST -H 'Content-Type: application/json' --data "$2" "$BASE/x/$1"; }
# field <json> <js expression over d>
field() { node -e 'const d = JSON.parse(process.argv[1]); console.log(eval(process.argv[2]));' "$1" "$2" 2>/dev/null; }
sha() { printf '%s' "$1" | sha256sum | cut -d' ' -f1; }
json_string() { node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' "$1"; }

start

echo "== authentication"
check "401 without credentials" "$(status "$BASE/v2/")" 401
check "401 challenge header" "$(header WWW-Authenticate "$BASE/v2/")" 'Basic realm="sreg-oci-spike"'
check "401 body" "$(curl -s "$BASE/v2/")" '{"errors":[{"code":"UNAUTHORIZED","message":"authentication required"}]}'
check "401 with a wrong password" "$(status -u spike:wrong "$BASE/v2/")" 401
check "401 on /x/ without credentials" "$(status -X POST "$BASE/x/list")" 401
check "GET /v2/ is 200" "$(status -u "$AUTH" "$BASE/v2/")" 200
check "GET /v2/ body" "$(curl -s -u "$AUTH" "$BASE/v2/")" '{}'
check "Cache-Control" "$(header Cache-Control -u "$AUTH" "$BASE/v2/")" 'private, no-store'
check "Cache-Control on 401" "$(header Cache-Control "$BASE/v2/")" 'private, no-store'

echo "== seed through /x/put"
REPO="team/manifests/app"   # a repository whose name contains a protocol keyword
MT="application/vnd.oci.image.manifest.v1+json"
MANIFEST='{"schemaVersion":2,"mediaType":"application/vnd.oci.image.manifest.v1+json","config":{"mediaType":"application/vnd.oci.image.config.v1+json","digest":"sha256:0000000000000000000000000000000000000000000000000000000000000000","size":2},"layers":[]}'
MHEX="$(sha "$MANIFEST")"
BLOB="hello blob"
BHEX="$(sha "$BLOB")"
PUT="$(x put "{\"key\":\"blobs/$REPO/sha256/$MHEX\",\"text\":$(json_string "$MANIFEST"),\"contentType\":\"$MT\",\"sha256\":\"$MHEX\"}")"
contains "/x/put returns an etag" "$PUT" '"etag"'
x put "{\"key\":\"blobs/$REPO/sha256/$BHEX\",\"base64\":\"$(printf '%s' "$BLOB" | base64)\"}" > /dev/null
for tag in v1 v2 v3 latest; do
  x put "{\"key\":\"tags/$REPO/$tag\",\"text\":$(json_string "{\"digest\":\"sha256:$MHEX\",\"mediaType\":\"$MT\"}")}" > /dev/null
done
check "/x/put rejects a wrong sha256" "$(status -u "$AUTH" -X POST --data "{\"key\":\"x/bad\",\"text\":\"abc\",\"sha256\":\"$MHEX\"}" "$BASE/x/put")" 500

echo "== manifests"
for ref in v1 "sha256:$MHEX"; do
  check "GET manifest by $ref: status" "$(status -u "$AUTH" "$BASE/v2/$REPO/manifests/$ref")" 200
  check "GET manifest by $ref: bytes" "$(curl -s -u "$AUTH" "$BASE/v2/$REPO/manifests/$ref" | sha256sum | cut -d' ' -f1)" "$MHEX"
  check "GET manifest by $ref: Content-Type" "$(header Content-Type -u "$AUTH" "$BASE/v2/$REPO/manifests/$ref")" "$MT"
  check "GET manifest by $ref: digest header" "$(header Docker-Content-Digest -u "$AUTH" "$BASE/v2/$REPO/manifests/$ref")" "sha256:$MHEX"
  check "HEAD manifest by $ref: status" "$(status -u "$AUTH" -I "$BASE/v2/$REPO/manifests/$ref")" 200
  check "HEAD manifest by $ref: Content-Length" "$(header Content-Length -u "$AUTH" -I "$BASE/v2/$REPO/manifests/$ref")" "${#MANIFEST}"
  check "HEAD manifest by $ref: Content-Type" "$(header Content-Type -u "$AUTH" -I "$BASE/v2/$REPO/manifests/$ref")" "$MT"
  check "HEAD manifest by $ref: digest header" "$(header Docker-Content-Digest -u "$AUTH" -I "$BASE/v2/$REPO/manifests/$ref")" "sha256:$MHEX"
done
check "GET manifest: Content-Length" "$(header Content-Length -u "$AUTH" "$BASE/v2/$REPO/manifests/v1")" "${#MANIFEST}"
check "unknown tag is 404" "$(status -u "$AUTH" "$BASE/v2/$REPO/manifests/nope")" 404
contains "unknown tag is MANIFEST_UNKNOWN" "$(curl -s -u "$AUTH" "$BASE/v2/$REPO/manifests/nope")" '"code":"MANIFEST_UNKNOWN"'
check "the prefix repository team has no such manifest" "$(status -u "$AUTH" "$BASE/v2/team/manifests/v1")" 404

echo "== blobs"
check "HEAD blob: status" "$(status -u "$AUTH" -I "$BASE/v2/$REPO/blobs/sha256:$BHEX")" 200
check "HEAD blob: Content-Length" "$(header Content-Length -u "$AUTH" -I "$BASE/v2/$REPO/blobs/sha256:$BHEX")" "${#BLOB}"
check "HEAD blob: digest header" "$(header Docker-Content-Digest -u "$AUTH" -I "$BASE/v2/$REPO/blobs/sha256:$BHEX")" "sha256:$BHEX"
check "HEAD blob: Content-Type" "$(header Content-Type -u "$AUTH" -I "$BASE/v2/$REPO/blobs/sha256:$BHEX")" "application/octet-stream"
check "GET blob: 302" "$(status -u "$AUTH" "$BASE/v2/$REPO/blobs/sha256:$BHEX")" 302
LOCATION="$(header Location -u "$AUTH" "$BASE/v2/$REPO/blobs/sha256:$BHEX")"
contains "GET blob: Location is a presigned URL of the object" "$LOCATION" "/sreg-oci-spike/blobs/$REPO/sha256/$BHEX?"
contains "GET blob: Location is signed for 15 minutes" "$LOCATION" "X-Amz-Expires=900"
check "GET blob: digest header" "$(header Docker-Content-Digest -u "$AUTH" "$BASE/v2/$REPO/blobs/sha256:$BHEX")" "sha256:$BHEX"
check "unknown blob is 404" "$(status -u "$AUTH" "$BASE/v2/$REPO/blobs/sha256:$(sha missing)")" 404
contains "unknown blob is BLOB_UNKNOWN" "$(curl -s -u "$AUTH" "$BASE/v2/$REPO/blobs/sha256:$(sha missing)")" '"code":"BLOB_UNKNOWN"'

echo "== tags/list"
check "tags/list" "$(curl -s -u "$AUTH" "$BASE/v2/$REPO/tags/list")" "{\"name\":\"$REPO\",\"tags\":[\"latest\",\"v1\",\"v2\",\"v3\"]}"
check "tags/list?n=2" "$(curl -s -u "$AUTH" "$BASE/v2/$REPO/tags/list?n=2")" "{\"name\":\"$REPO\",\"tags\":[\"latest\",\"v1\"]}"
check "tags/list?n=2 Link" "$(header Link -u "$AUTH" "$BASE/v2/$REPO/tags/list?n=2")" "</v2/$REPO/tags/list?n=2&last=v1>; rel=\"next\""
check "tags/list?n=2&last=v1" "$(curl -s -u "$AUTH" "$BASE/v2/$REPO/tags/list?n=2&last=v1")" "{\"name\":\"$REPO\",\"tags\":[\"v2\",\"v3\"]}"
check "last page has no Link" "$(header Link -u "$AUTH" "$BASE/v2/$REPO/tags/list?n=2&last=v1")" ""
check "tags of the prefix repository team/manifests are separate" "$(curl -s -u "$AUTH" "$BASE/v2/team/manifests/tags/list")" '{"name":"team/manifests","tags":[]}'

echo "== referrers"
REF="$BASE/v2/$REPO/referrers/sha256:$MHEX"
contains "referrers: empty index" "$(curl -s -u "$AUTH" "$REF")" '"manifests":[]'
check "referrers: Content-Type" "$(header Content-Type -u "$AUTH" "$REF")" "application/vnd.oci.image.index.v1+json"
R1="{\"mediaType\":\"$MT\",\"digest\":\"sha256:$(sha one)\",\"size\":10,\"artifactType\":\"application/vnd.example.sbom\"}"
R2="{\"mediaType\":\"$MT\",\"digest\":\"sha256:$(sha two)\",\"size\":11,\"artifactType\":\"application/vnd.example.signature\"}"
x put "{\"key\":\"referrers/$REPO/$MHEX/$(sha one)\",\"text\":$(json_string "$R1")}" > /dev/null
x put "{\"key\":\"referrers/$REPO/$MHEX/$(sha two)\",\"text\":$(json_string "$R2")}" > /dev/null
check "referrers: two descriptors" "$(field "$(curl -s -u "$AUTH" "$REF")" 'd.manifests.length + " " + d.schemaVersion + " " + d.mediaType')" "2 2 application/vnd.oci.image.index.v1+json"
FILTERED="$(curl -s -u "$AUTH" "$REF?artifactType=application/vnd.example.sbom")"
check "referrers: artifactType filter" "$(field "$FILTERED" 'd.manifests.map((m) => m.artifactType).join()')" "application/vnd.example.sbom"
check "referrers: OCI-Filters-Applied" "$(header OCI-Filters-Applied -u "$AUTH" "$REF?artifactType=application/vnd.example.sbom")" "artifactType"

echo "== read-only"
for method in POST PUT PATCH DELETE; do
  check "$method is 405" "$(status -u "$AUTH" -X "$method" "$BASE/v2/$REPO/blobs/uploads/")" 405
done
check "405 body" "$(curl -s -u "$AUTH" -X POST "$BASE/v2/$REPO/blobs/uploads/")" '{"errors":[{"code":"UNSUPPORTED","message":"this registry is read-only; publish with sreg"}]}'

echo "== /x/ admin API"
HEAD_JSON="$(x head "{\"key\":\"blobs/$REPO/sha256/$MHEX\"}")"
check "/x/head: stored sha256" "$(field "$HEAD_JSON" 'd.exists + " " + d.size + " " + d.checksums.sha256')" "true ${#MANIFEST} $MHEX"
check "/x/head: content type" "$(field "$HEAD_JSON" 'd.httpMetadata.contentType')" "$MT"
check "/x/head: no sha256 unless given" "$(field "$(x head "{\"key\":\"blobs/$REPO/sha256/$BHEX\"}")" 'String(d.checksums.sha256) + " " + (d.checksums.md5 ? "md5" : "")')" "undefined md5"
check "/x/head: missing object" "$(x head '{"key":"nope"}')" '{"exists":false}'
check "/x/hash" "$(field "$(x hash "{\"key\":\"blobs/$REPO/sha256/$BHEX\"}")" 'd.sha256 + " " + d.size')" "$BHEX ${#BLOB}"
check "/x/copy without checksum" "$(field "$(x copy "{\"from\":\"blobs/$REPO/sha256/$MHEX\",\"to\":\"x/copy/plain\",\"withChecksum\":false}")" 'd.size')" "${#MANIFEST}"
check "/x/copy without checksum stores none" "$(field "$(x head '{"key":"x/copy/plain"}')" 'String(d.checksums.sha256)')" "undefined"
x copy "{\"from\":\"blobs/$REPO/sha256/$BHEX\",\"to\":\"x/copy/sum\",\"withChecksum\":true}" > /dev/null
check "/x/copy with checksum stores it" "$(field "$(x head '{"key":"x/copy/sum"}')" 'd.checksums.sha256')" "$BHEX"
check "/x/list" "$(field "$(x list '{"prefix":"x/copy/"}')" 'd.keys.map((k) => k.key).join() + " " + d.truncated')" "x/copy/plain,x/copy/sum false"
check "/x/list limit" "$(field "$(x list '{"prefix":"x/copy/","limit":1}')" 'd.keys.length + " " + d.truncated')" "1 true"
check "/x/delete by prefix" "$(x delete '{"prefix":"x/copy/"}')" '{"deleted":2}'
check "/x/delete by keys" "$(x delete '{"keys":["x/none"]}')" '{"deleted":1}'
PRESIGN="$(x presign-put "{\"key\":\"x/up/1\",\"size\":10,\"sha256\":\"$BHEX\"}")"
check "/x/presign-put" "$(field "$PRESIGN" 'new URL(d.url).pathname + " " + d.headers["content-length"] + " " + (d.headers["x-amz-checksum-sha256"].length > 0) + " " + !isNaN(Date.parse(d.expires))')" "/sreg-oci-spike/x/up/1 10 true true"
check "/x/presign-read" "$(field "$(x presign-read '{"key":"x/up/1","method":"HEAD"}')" 'new URL(d.url).searchParams.has("X-Amz-Signature")')" "true"
check "/x/ unknown endpoint is 404" "$(status -u "$AUTH" -X POST "$BASE/x/nope")" 404
check "/x/ GET is 405" "$(status -u "$AUTH" "$BASE/x/list")" 405

echo "== experiments"
experiment() { # <name> <params> <expected ok>
  local out; out="$(x "experiments/$1" "$2")"
  printf '%s\n' "$out" > "$TMP/$1.json"
  check "experiment $1: ok=$3" "$(field "$out" 'd.name + " " + d.ok')" "$1 $3"
  echo "      $(field "$out" 'd.summary')"
}
experiment conditional '{}' true
experiment rate '{}' true
experiment two-publishers '{}' true
experiment presign-cpu '{}' true
experiment settle-cost '{}' true
# Every schedule is replayed on the (local) R2 binding: no subrequest limit in Miniflare.
# `ok` is deliberately not asserted: it reports whether the plan's protocol held, which is the
# finding of the experiment, not a property of the harness.
CG="$(x experiments/commit-gc '{"limit":100000}')"
printf '%s\n' "$CG" > "$TMP/commit-gc.json"
check "experiment commit-gc: ran" "$(field "$CG" 'd.name + " " + typeof d.ok')" "commit-gc boolean"
echo "      ok=$(field "$CG" 'd.ok'): $(field "$CG" 'd.summary')"
check "commit-gc: negative controls caught" "$(field "$CG" 'd.details.negativeControl.caught')" "true"
check "commit-gc: all plan schedules replayed on R2" "$(field "$CG" 'd.details.r2.replayed === d.details.r2.total && d.details.r2.next === null')" "true"
check "commit-gc: R2 agrees with the model" "$(field "$CG" 'd.details.r2.mismatches.length')" "0"
check "commit-gc: violations reproduce on R2" "$(field "$CG" 'd.details.r2.witnesses.every((w) => w.reproducedOnR2)')" "true"
check "commit-gc: plan+reverify has no violation" "$(field "$CG" 'd.details.variants["plan+reverify"].violations')" "0"
field "$CG" 'Object.entries({ ...d.details.variants, ...d.details.negativeControl.variants }).map(([n, v]) => "      " + n + ": " + v.schedules + " schedules, " + v.violations + " violations, " + v.gcResumedDeleteAfterCommitFinished + " with GC resuming its delete after the commit finished").join("\n")'
check "experiments clean up" "$(field "$(x list '{"prefix":"x/"}')" 'd.keys.length')" "0"
check "unknown experiment is 404" "$(status -u "$AUTH" -X POST "$BASE/x/experiments/nope")" 404
if [ -n "${KEEP_REPORTS:-}" ]; then mkdir -p "$KEEP_REPORTS" && cp "$TMP"/*.json "$KEEP_REPORTS"/; fi

echo "== CHALLENGE_MODE and BLOB_HEAD_MODE"
stop
start --var CHALLENGE_MODE:bearer+basic --var BLOB_HEAD_MODE:redirect
check "bearer+basic: both challenges, in order" "$(header WWW-Authenticate "$BASE/v2/")" 'Bearer realm="serverless-registry", Basic realm="sreg-oci-spike"'
check "redirect mode: HEAD blob is 302" "$(status -u "$AUTH" -I "$BASE/v2/$REPO/blobs/sha256:$BHEX")" 302
contains "redirect mode: Location is presigned" "$(header Location -u "$AUTH" -I "$BASE/v2/$REPO/blobs/sha256:$BHEX")" "X-Amz-Signature="
stop
start --var CHALLENGE_MODE:basic+bearer
check "basic+bearer: both challenges, in order" "$(header WWW-Authenticate "$BASE/v2/")" 'Basic realm="sreg-oci-spike", Bearer realm="serverless-registry"'
stop

echo
echo "$PASSED passed, $FAILED failed"
[ "$FAILED" -eq 0 ]

#!/usr/bin/env bash
# Client matrix of the OCI phase 0 spike: runs every OCI client found on PATH against the
# deployed spike registry and records what happened.
#
#   scripts/clients.sh [--label NAME] [--only tool[,tool...]] [--timeout SECONDS]
#
# Results: results/clients[-NAME].txt (readable) and results/clients[-NAME].json (raw).
# A client that fails is a recorded finding; the exit code is non-zero only when the harness
# itself cannot run (no configuration, registry unreachable, credentials refused).
#
# Works with bash 3.2 and BSD tools (macOS) as well as Linux. Needs curl and node.
# shellcheck disable=SC2329  # the check functions are invoked indirectly, through run()
set -u
# Nothing here reads the terminal; passwords reach the tools through files.
exec < /dev/null

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SPIKE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

LABEL=""
ONLY=""
TIMEOUT=600
while [ $# -gt 0 ]; do
  case "$1" in
    --label) LABEL="${2:-}"; shift 2 ;;
    --only) ONLY="${2:-}"; shift 2 ;;
    --timeout) TIMEOUT="${2:-600}"; shift 2 ;;
    -h|--help) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "harness error: unknown option $1" >&2; exit 2 ;;
  esac
done

# --- configuration: environment first, then spike/oci-phase0/.env -------------------------
if [ -f "$SPIKE_DIR/.env" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|\#*) continue ;; esac
    line="${line#export }"
    key="${line%%=*}"
    value="${line#*=}"
    case "$key" in SPIKE_URL|SPIKE_USER|SPIKE_PASSWORD) ;; *) continue ;; esac
    case "$value" in
      \"*\") value="${value#\"}"; value="${value%\"}" ;;
      \'*\') value="${value#\'}"; value="${value%\'}" ;;
    esac
    eval "current=\${$key-}"
    if [ -z "$current" ]; then eval "$key=\$value"; fi
  done < "$SPIKE_DIR/.env"
fi
: "${SPIKE_URL:=}" "${SPIKE_USER:=}" "${SPIKE_PASSWORD:=}"
if [ -z "$SPIKE_URL" ] || [ -z "$SPIKE_USER" ] || [ -z "$SPIKE_PASSWORD" ]; then
  echo "harness error: set SPIKE_URL, SPIKE_USER and SPIKE_PASSWORD (environment or $SPIKE_DIR/.env)" >&2
  exit 2
fi
SPIKE_URL="${SPIKE_URL%/}"
SCHEME="${SPIKE_URL%%://*}"
HOST="${SPIKE_URL#*://}"
HOST="${HOST%%/*}"

# What seed.mjs is expected to have put there (see the README); override through the environment.
SINGLE_REPO="${SPIKE_SINGLE_REPO:-spike/single}"; SINGLE_TAG="${SPIKE_SINGLE_TAG:-latest}"
MULTI_REPO="${SPIKE_MULTI_REPO:-spike/multi}";    MULTI_TAG="${SPIKE_MULTI_TAG:-latest}"
BIG_REPO="${SPIKE_BIG_REPO:-spike/big}";          BIG_TAG="${SPIKE_BIG_TAG:-latest}"
SIGNED_REPO="${SPIKE_SIGNED_REPO:-spike/signed}"; SIGNED_TAG="${SPIKE_SIGNED_TAG:-latest}"
CHART_REPO="${SPIKE_CHART_REPO:-spike/charts/hello}"; CHART_VERSION="${SPIKE_CHART_VERSION:-0.1.0}"
PUSH_REPO="${SPIKE_PUSH_REPO:-spike/push-test}"
COSIGN_PUB="${SPIKE_COSIGN_PUB:-$SPIKE_DIR/fixtures/cosign.pub}"
INTERRUPT_AFTER="${SPIKE_INTERRUPT_AFTER:-3}"
RESULTS_DIR="${SPIKE_RESULTS_DIR:-$SPIKE_DIR/results}"

for needed in curl node; do
  if ! command -v "$needed" >/dev/null 2>&1; then
    echo "harness error: $needed is required" >&2
    exit 2
  fi
done

WORK="$(mktemp -d "${TMPDIR:-/tmp}/sreg-oci-clients.XXXXXX")"
chmod 700 "$WORK"
mkdir -p "$WORK/out" "$RESULTS_DIR"
SUFFIX=""
[ -n "$LABEL" ] && SUFFIX="-$LABEL"
TXT="$RESULTS_DIR/clients$SUFFIX.txt"
JSON="$RESULTS_DIR/clients$SUFFIX.json"
RECORDS="$WORK/records.tsv"
: > "$RECORDS"
: > "$TXT"
STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
DOCKER_LOGGED_IN=0
DOCKER_STORE=""
N=0
RUN_STDIN=""

cleanup() {
  if [ "$DOCKER_LOGGED_IN" = 1 ]; then docker logout "$HOST" >/dev/null 2>&1; fi
  rm -rf "$WORK"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# curl reads the credentials from a config file, so they never show up in a process list.
CURLRC="$WORK/curlrc"
(
  umask 077
  esc_user="$(printf '%s' "$SPIKE_USER" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
  esc_pass="$(printf '%s' "$SPIKE_PASSWORD" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
  printf 'user = "%s:%s"\n' "$esc_user" "$esc_pass" > "$CURLRC"
)
curl_auth() { curl -sS -K "$CURLRC" "$@"; }

say() { printf '%s\n' "$*" | tee -a "$TXT"; }

# Removes the password, Basic/Bearer credentials and presigned query strings from tool output.
scrub() {
  SCRUB_PW="$SPIKE_PASSWORD" awk '
    BEGIN { p = ENVIRON["SCRUB_PW"] }
    {
      line = $0
      if (length(p) >= 4) {
        out = ""
        while ((i = index(line, p)) > 0) { out = out substr(line, 1, i - 1) "<redacted>"; line = substr(line, i + length(p)) }
        line = out line
      }
      gsub(/\?[^ \t"<>\\]*[Xx]-[Aa]mz-[^ \t"<>\\]*/, "?<redacted>", line)
      gsub(/(Basic|Bearer) [A-Za-z0-9+\/=._-][A-Za-z0-9+\/=._-][A-Za-z0-9+\/=._-][A-Za-z0-9+\/=._-][A-Za-z0-9+\/=._-][A-Za-z0-9+\/=._-][A-Za-z0-9+\/=._-][A-Za-z0-9+\/=._-]+/, "Basic <redacted>", line)
      print line
    }' "$1"
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

want() {
  [ -z "$ONLY" ] && return 0
  case ",$ONLY," in *",$1,"*) return 0 ;; esac
  return 1
}

record() { # tool check result rc expect command [output-file]
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" "$5" "$6" "${7:-}" >> "$RECORDS"
  if [ -n "$4" ]; then say "$(printf '%-8s %-18s %-30s rc=%-3s $ %s' "$3" "$1" "$2" "$4" "$6")"
  else say "$(printf '%-8s %-18s %-30s %s' "$3" "$1" "$2" "$6")"; fi
}

skip() { record "$1" "$2" SKIPPED "" "" "SKIPPED ($3)"; }

run_with_timeout() { # out-file command...
  local out="$1"; shift
  if [ -n "$RUN_STDIN" ]; then
    ( umask 077; printf '%s' "$RUN_STDIN" > "$WORK/stdin" )
    "$@" > "$out" 2>&1 < "$WORK/stdin" &
  else
    "$@" > "$out" 2>&1 < /dev/null &
  fi
  local pid=$!
  ( sleep "$TIMEOUT"; kill "$pid" 2>/dev/null ) > /dev/null 2>&1 &
  local watchdog=$!
  wait "$pid"
  local rc=$?
  pkill -P "$watchdog" > /dev/null 2>&1
  kill "$watchdog" > /dev/null 2>&1
  wait "$watchdog" 2>/dev/null
  rm -f "$WORK/stdin"
  return $rc
}

# run TOOL CHECK EXPECT DISPLAY -- command...
#   EXPECT: ok (must exit 0), fail (must exit non-zero), info (recorded, no expectation)
#   DISPLAY: the command line as written to the reports; never contains a secret.
run() {
  local tool="$1" check="$2" expect="$3" display="$4"
  shift 5
  N=$((N + 1))
  local raw="$WORK/out/$N.raw" clean="$WORK/out/$N.txt" rc result
  run_with_timeout "$raw" "$@"
  rc=$?
  RUN_STDIN=""
  scrub "$raw" > "$clean"
  rm -f "$raw"
  case "$expect" in
    ok) if [ "$rc" = 0 ]; then result=PASS; else result=FAIL; fi ;;
    fail) if [ "$rc" != 0 ]; then result=PASS; else result=FAIL; fi ;;
    *) result=INFO ;;
  esac
  if [ "$rc" = 143 ] && [ "$expect" != info ]; then result=TIMEOUT; fi
  record "$tool" "$check" "$result" "$rc" "$expect" "$display" "$clean"
  if [ "$result" != PASS ] || [ "$expect" = fail ]; then
    tail -n 8 "$clean" | cut -c 1-300 | sed 's/^/         | /' | tee -a "$TXT"
  fi
  return 0
}

ACCEPT='Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json'

# Prints the digest of <repo>:<ref> when it is seeded, nothing otherwise.
seeded_digest() {
  curl_auth -I -H "$ACCEPT" "$SPIKE_URL/v2/$1/manifests/$2" 2>/dev/null | tr -d '\r' |
    awk 'NR == 1 && $2 != 200 { exit } tolower($1) == "docker-content-digest:" { print $2 }'
}

# --- preflight -----------------------------------------------------------------------------
code="$(curl_auth -o /dev/null -w '%{http_code}' --max-time 30 "$SPIKE_URL/v2/" 2>/dev/null)"
if [ "$code" != 200 ]; then
  echo "harness error: GET $SPIKE_URL/v2/ answered ${code:-nothing}; check SPIKE_URL, SPIKE_USER, SPIKE_PASSWORD" >&2
  exit 2
fi

SINGLE_DIGEST="$(seeded_digest "$SINGLE_REPO" "$SINGLE_TAG")"
MULTI_DIGEST="$(seeded_digest "$MULTI_REPO" "$MULTI_TAG")"
BIG_DIGEST="$(seeded_digest "$BIG_REPO" "$BIG_TAG")"
SIGNED_DIGEST="$(seeded_digest "$SIGNED_REPO" "$SIGNED_TAG")"
CHART_DIGEST="$(seeded_digest "$CHART_REPO" "$CHART_VERSION")"

SINGLE="$HOST/$SINGLE_REPO:$SINGLE_TAG"
MULTI="$HOST/$MULTI_REPO:$MULTI_TAG"
BIG="$HOST/$BIG_REPO:$BIG_TAG"
SIGNED="$HOST/$SIGNED_REPO:$SIGNED_TAG"
PUSH="$HOST/$PUSH_REPO:latest"

say "OCI phase 0 client matrix, $STARTED"
say "registry: $HOST   label: ${LABEL:-(none)}"
say "seeded:   single=${SINGLE_DIGEST:-MISSING}"
say "          multi=${MULTI_DIGEST:-MISSING}"
say "          big=${BIG_DIGEST:-missing (optional)}"
say "          signed=${SIGNED_DIGEST:-missing (optional)}"
say "          chart=${CHART_DIGEST:-missing (optional)}"
say ""
if [ -z "$SINGLE_DIGEST" ] || [ -z "$MULTI_DIGEST" ]; then
  say "note: seed $SINGLE_REPO:$SINGLE_TAG and $MULTI_REPO:$MULTI_TAG first (README step 7); checks that need them are SKIPPED"
fi
# SPIKE_FORCE_CLIENTS=1 lifts this (only useful to test the harness itself with stub tools).
if [ "$SCHEME" != https ] && [ "${SPIKE_FORCE_CLIENTS:-}" != 1 ]; then
  say "note: SPIKE_URL is not https, so only the curl checks run (registry clients need TLS)"
  ONLY="curl"
fi

# ============================ curl: protocol baseline =======================================
# Every function prints what it saw and returns 0 when the expectation held.
status_of() { awk 'NR == 1 { print $2 }' "$1"; }

c_challenge() {
  curl -sS -D "$WORK/h1" -o "$WORK/b1" "$SPIKE_URL/v2/" || return 1
  tr -d '\r' < "$WORK/h1"; cat "$WORK/b1"; echo
  [ "$(status_of "$WORK/h1")" = 401 ] || return 1
  # Exactly one challenge and it is Basic, unless CHALLENGE_MODE says otherwise.
  [ "$(tr -d '\r' < "$WORK/h1" | grep -ci '^www-authenticate:')" = 1 ] || return 1
  tr -d '\r' < "$WORK/h1" | grep -qi '^www-authenticate: Basic realm='
}
c_wrong_password() {
  local s
  s="$(curl -sS -o /dev/null -w '%{http_code}' -u "$SPIKE_USER:wrong-password-$$" "$SPIKE_URL/v2/")"
  echo "status $s"
  [ "$s" = 401 ]
}
c_manifest() { # repo ref expected-digest method
  if [ "$4" = HEAD ]; then
    curl_auth -I -D "$WORK/h2" -o /dev/null -H "$ACCEPT" "$SPIKE_URL/v2/$1/manifests/$2" || return 1
  else
    curl_auth -D "$WORK/h2" -o "$WORK/b2" -H "$ACCEPT" "$SPIKE_URL/v2/$1/manifests/$2" || return 1
  fi
  tr -d '\r' < "$WORK/h2"
  [ "$(status_of "$WORK/h2")" = 200 ] || return 1
  tr -d '\r' < "$WORK/h2" | grep -qi "^docker-content-digest: $3" || return 1
  tr -d '\r' < "$WORK/h2" | grep -qi '^content-length: [0-9]' || return 1
  tr -d '\r' < "$WORK/h2" | grep -qi '^content-type: application/vnd\.' || return 1
  if [ "$4" = GET ]; then
    local actual
    actual="sha256:$(sha256_of "$WORK/b2")"
    echo "body digest $actual"
    [ "$actual" = "$3" ] || return 1
  fi
}
c_manifest_accept() { # repo ref accept
  curl_auth -D "$WORK/h3" -o /dev/null -H "Accept: $3" "$SPIKE_URL/v2/$1/manifests/$2" || return 1
  echo "sent Accept: $3"
  tr -d '\r' < "$WORK/h3" | grep -i '^HTTP/\|^content-type:'
}
c_blob_head() { # repo digest size
  curl_auth -I -D "$WORK/h4" -o /dev/null "$SPIKE_URL/v2/$1/blobs/$2" || return 1
  tr -d '\r' < "$WORK/h4" | sed 's/?.*/?<redacted>/'
  [ "$(status_of "$WORK/h4")" = 200 ] || return 1
  tr -d '\r' < "$WORK/h4" | grep -qi "^content-length: $3\$" || return 1
  tr -d '\r' < "$WORK/h4" | grep -qi "^docker-content-digest: $2"
}
c_blob_redirect() { # repo digest
  curl_auth -D "$WORK/h5" -o /dev/null "$SPIKE_URL/v2/$1/blobs/$2" || return 1
  tr -d '\r' < "$WORK/h5" | sed 's/?.*/?<redacted>/'
  [ "$(status_of "$WORK/h5")" = 302 ] || return 1
  tr -d '\r' < "$WORK/h5" | grep -qi '^location: https\{0,1\}://' || return 1
  tr -d '\r' < "$WORK/h5" | grep -qi '^cache-control: .*no-store'
}
c_blob_get() { # repo digest [extra curl option]
  # -L without --location-trusted: curl drops the credentials on the redirect to another host.
  rm -f "$WORK/blob"
  # shellcheck disable=SC2086  # $3 is an optional single curl option
  curl_auth -L ${3:-} -o "$WORK/blob" -w 'final status %{http_code}, %{size_download} bytes, %{num_redirects} redirect(s)\n' "$SPIKE_URL/v2/$1/blobs/$2" || return 1
  local actual
  actual="sha256:$(sha256_of "$WORK/blob")"
  echo "body digest $actual"
  [ "$actual" = "$2" ]
}
c_blob_resume() { # repo digest size
  local half=$(( $3 / 2 ))
  [ "$half" -gt 0 ] || { echo "blob too small to split"; return 1; }
  rm -f "$WORK/part"
  curl_auth -L -r "0-$((half - 1))" -o "$WORK/part" -w 'first half: status %{http_code}, %{size_download} bytes\n' "$SPIKE_URL/v2/$1/blobs/$2" || return 1
  [ "$(wc -c < "$WORK/part" | tr -d ' ')" = "$half" ] || { echo "the range request did not return $half bytes"; return 1; }
  curl_auth -L -C - -o "$WORK/part" -w 'resume: status %{http_code}, %{size_download} bytes\n' "$SPIKE_URL/v2/$1/blobs/$2" || return 1
  local actual
  actual="sha256:$(sha256_of "$WORK/part")"
  echo "digest after resume $actual (blob of $3 bytes)"
  [ "$actual" = "$2" ]
}
c_push_refused() { # repo
  curl_auth -D "$WORK/h6" -o "$WORK/b6" -X POST "$SPIKE_URL/v2/$1/blobs/uploads/" || return 1
  tr -d '\r' < "$WORK/h6"; cat "$WORK/b6"; echo
  [ "$(status_of "$WORK/h6")" = 405 ] || return 1
  grep -q UNSUPPORTED "$WORK/b6"
}
c_get_json() { # path
  curl_auth -D "$WORK/h7" -o "$WORK/b7" "$SPIKE_URL$1" || return 1
  tr -d '\r' < "$WORK/h7" | grep -i '^HTTP/\|^content-type:\|^link:\|^oci-filters-applied:'
  cut -c 1-1500 "$WORK/b7"; echo
  [ "$(status_of "$WORK/h7")" = 200 ]
}

# Sets LAYER_DIGEST / LAYER_SIZE to the largest layer of <repo>@<digest> (first platform of an index).
largest_layer() {
  LAYER_DIGEST=""; LAYER_SIZE=""
  local ref="$2" answer kind hops=0
  while [ "$hops" -lt 3 ]; do
    hops=$((hops + 1))
    curl_auth -H "$ACCEPT" -o "$WORK/manifest.json" "$SPIKE_URL/v2/$1/manifests/$ref" 2>/dev/null || return 1
    answer="$(node "$SCRIPT_DIR/clients-helper.mjs" largest-layer "$WORK/manifest.json" 2>/dev/null)" || return 1
    kind="${answer%% *}"
    if [ "$kind" = child ]; then ref="${answer#child }"; continue; fi
    answer="${answer#layer }"
    LAYER_DIGEST="${answer%% *}"; LAYER_SIZE="${answer##* }"
    return 0
  done
  return 1
}

if want curl; then
  run curl version info "curl --version" -- curl --version
  run curl challenge-without-credentials ok "curl -i $SPIKE_URL/v2/  (expects 401 with a single Basic challenge)" -- c_challenge
  run curl wrong-password-401 ok "curl -u $SPIKE_USER:<wrong> $SPIKE_URL/v2/" -- c_wrong_password
  if [ -n "$SINGLE_DIGEST" ]; then
    run curl manifest-head-by-tag ok "curl -I /v2/$SINGLE_REPO/manifests/$SINGLE_TAG" -- c_manifest "$SINGLE_REPO" "$SINGLE_TAG" "$SINGLE_DIGEST" HEAD
    run curl manifest-get-by-tag ok "curl /v2/$SINGLE_REPO/manifests/$SINGLE_TAG" -- c_manifest "$SINGLE_REPO" "$SINGLE_TAG" "$SINGLE_DIGEST" GET
    run curl manifest-get-by-digest ok "curl /v2/$SINGLE_REPO/manifests/$SINGLE_DIGEST" -- c_manifest "$SINGLE_REPO" "$SINGLE_DIGEST" "$SINGLE_DIGEST" GET
    run curl manifest-accept-docker-v2-only info "curl -H 'Accept: application/vnd.docker.distribution.manifest.v2+json' /v2/$SINGLE_REPO/manifests/$SINGLE_TAG" -- c_manifest_accept "$SINGLE_REPO" "$SINGLE_TAG" "application/vnd.docker.distribution.manifest.v2+json"
    run curl manifest-accept-none info "curl -H 'Accept: */*' /v2/$SINGLE_REPO/manifests/$SINGLE_TAG" -- c_manifest_accept "$SINGLE_REPO" "$SINGLE_TAG" "*/*"
    run curl tags-list ok "curl /v2/$SINGLE_REPO/tags/list" -- c_get_json "/v2/$SINGLE_REPO/tags/list"
    run curl tags-list-paged info "curl '/v2/$SINGLE_REPO/tags/list?n=1'" -- c_get_json "/v2/$SINGLE_REPO/tags/list?n=1"
    run curl referrers-empty ok "curl /v2/$SINGLE_REPO/referrers/$SINGLE_DIGEST" -- c_get_json "/v2/$SINGLE_REPO/referrers/$SINGLE_DIGEST"
    run curl push-refused-405 ok "curl -X POST /v2/$SINGLE_REPO/blobs/uploads/" -- c_push_refused "$SINGLE_REPO"
    if largest_layer "$SINGLE_REPO" "$SINGLE_DIGEST"; then
      run curl blob-head ok "curl -I /v2/$SINGLE_REPO/blobs/$LAYER_DIGEST  (expects a direct 200; 302 with BLOB_HEAD_MODE=redirect)" -- c_blob_head "$SINGLE_REPO" "$LAYER_DIGEST" "$LAYER_SIZE"
      run curl blob-get-302 ok "curl -i /v2/$SINGLE_REPO/blobs/$LAYER_DIGEST" -- c_blob_redirect "$SINGLE_REPO" "$LAYER_DIGEST"
      run curl blob-get-follow ok "curl -L /v2/$SINGLE_REPO/blobs/$LAYER_DIGEST  (Authorization dropped on the redirect)" -- c_blob_get "$SINGLE_REPO" "$LAYER_DIGEST"
      run curl blob-get-follow-keep-auth info "curl -L --location-trusted /v2/$SINGLE_REPO/blobs/$LAYER_DIGEST  (Authorization kept on the redirect)" -- c_blob_get "$SINGLE_REPO" "$LAYER_DIGEST" --location-trusted
    else
      skip curl blob-checks "no layer found in $SINGLE_REPO"
    fi
  else
    skip curl manifest-and-blob-checks "not seeded: $SINGLE_REPO:$SINGLE_TAG"
  fi
  if [ -n "$MULTI_DIGEST" ]; then
    run curl manifest-get-index ok "curl /v2/$MULTI_REPO/manifests/$MULTI_TAG" -- c_manifest "$MULTI_REPO" "$MULTI_TAG" "$MULTI_DIGEST" GET
  fi
  if [ -n "$SIGNED_DIGEST" ]; then
    run curl referrers-of-signed ok "curl /v2/$SIGNED_REPO/referrers/$SIGNED_DIGEST" -- c_get_json "/v2/$SIGNED_REPO/referrers/$SIGNED_DIGEST"
    run curl referrers-filtered info "curl '/v2/$SIGNED_REPO/referrers/$SIGNED_DIGEST?artifactType=application/vnd.example.sbom+json'" -- c_get_json "/v2/$SIGNED_REPO/referrers/$SIGNED_DIGEST?artifactType=application/vnd.example.sbom%2Bjson"
  fi
  # Resume: first half with Range, the rest with `curl -C -`, then compare the digest.
  RESUME_REPO="$SINGLE_REPO"; RESUME_DIGEST="$SINGLE_DIGEST"
  if [ -n "$BIG_DIGEST" ]; then RESUME_REPO="$BIG_REPO"; RESUME_DIGEST="$BIG_DIGEST"; fi
  if [ -n "$RESUME_DIGEST" ] && largest_layer "$RESUME_REPO" "$RESUME_DIGEST"; then
    run curl blob-range-resume ok "curl -L -r 0-<half> ...; curl -L -C - /v2/$RESUME_REPO/blobs/$LAYER_DIGEST" -- c_blob_resume "$RESUME_REPO" "$LAYER_DIGEST" "$LAYER_SIZE"
  else
    skip curl blob-range-resume "nothing seeded"
  fi
  say ""
fi

# ============================ helpers for the registry clients ==============================
have() { # tool binary
  if command -v "$2" >/dev/null 2>&1; then return 0; fi
  skip "$1" all "not installed"
  return 1
}
WRONG_PASSWORD="wrong-password-$$"

# A Docker-style config file with the credentials, for tools that only read DOCKER_CONFIG.
write_docker_config() { # dir
  mkdir -p "$1"
  (
    umask 077
    auth="$(printf '%s:%s' "$SPIKE_USER" "$SPIKE_PASSWORD" | base64 | tr -d '\n')"
    printf '{"auths":{"%s":{"auth":"%s"}}}\n' "$HOST" "$auth" > "$1/config.json"
  )
}

# ============================ docker =========================================================
docker_interrupted_pull() { # ref seconds
  docker image rm -f "$1" >/dev/null 2>&1
  docker pull "$1" &
  local pid=$!
  sleep "$2"
  if kill -INT "$pid" 2>/dev/null; then echo "--- sent SIGINT after $2 s"; else echo "--- the pull had already finished after $2 s"; fi
  wait "$pid"
  echo "--- exit code of the interrupted pull: $?"
}

if want docker && have docker docker; then
  if ! docker info >/dev/null 2>&1; then
    skip docker all "docker daemon not reachable; start Docker Desktop or OrbStack"
  else
    if docker info --format '{{json .DriverStatus}}' 2>/dev/null | grep -q 'io.containerd.snapshotter'; then
      DOCKER_STORE="containerd"
    else
      DOCKER_STORE="classic"
    fi
    D="docker[$DOCKER_STORE]"
    say "docker image store: $DOCKER_STORE (storage driver $(docker info --format '{{.Driver}}' 2>/dev/null | head -n 1 | tr -cd 'A-Za-z0-9._-'))"
    say "  Run this script once per image store. To switch:"
    say "    Docker Desktop: Settings > General > 'Use containerd for pulling and storing images', Apply & restart"
    say "    OrbStack / Linux: set {\"features\": {\"containerd-snapshotter\": true}} (or false) in the engine config"
    say "      (OrbStack: Settings > Docker, or ~/.orbstack/config/docker.json, then 'orb restart docker';"
    say "       Linux: /etc/docker/daemon.json, then 'sudo systemctl restart docker')"
    say "  then: scripts/clients.sh --only docker --label docker-<store>"
    run "$D" version info "docker version" -- docker version
    RUN_STDIN="$WRONG_PASSWORD"
    run "$D" login-wrong-password fail "docker login $HOST -u $SPIKE_USER --password-stdin  (wrong password)" -- docker login "$HOST" -u "$SPIKE_USER" --password-stdin
    RUN_STDIN="$SPIKE_PASSWORD"
    DOCKER_LOGGED_IN=1
    run "$D" login ok "docker login $HOST -u $SPIKE_USER --password-stdin" -- docker login "$HOST" -u "$SPIKE_USER" --password-stdin
    if [ -n "$SINGLE_DIGEST" ]; then
      docker image rm -f "$SINGLE" "$HOST/$SINGLE_REPO@$SINGLE_DIGEST" >/dev/null 2>&1
      run "$D" pull-single-by-tag ok "docker pull $SINGLE" -- docker pull "$SINGLE"
      docker image rm -f "$SINGLE" >/dev/null 2>&1
      run "$D" pull-single-by-digest ok "docker pull $HOST/$SINGLE_REPO@$SINGLE_DIGEST" -- docker pull "$HOST/$SINGLE_REPO@$SINGLE_DIGEST"
      run "$D" manifest-inspect info "docker manifest inspect $SINGLE" -- docker manifest inspect "$SINGLE"
      # A push must fail cleanly: the registry is read-only.
      docker pull "$SINGLE" >/dev/null 2>&1
      docker tag "$SINGLE" "$PUSH" >/dev/null 2>&1
      run "$D" push-refused fail "docker push $PUSH" -- docker push "$PUSH"
      docker image rm -f "$PUSH" "$SINGLE" "$HOST/$SINGLE_REPO@$SINGLE_DIGEST" >/dev/null 2>&1
    else
      skip "$D" pull-single "not seeded"
    fi
    if [ -n "$MULTI_DIGEST" ]; then
      docker image rm -f "$MULTI" >/dev/null 2>&1
      run "$D" pull-multi-native ok "docker pull $MULTI" -- docker pull "$MULTI"
      for platform in linux/amd64 linux/arm64; do
        docker image rm -f "$MULTI" >/dev/null 2>&1
        run "$D" "pull-multi-${platform#linux/}" ok "docker pull --platform $platform $MULTI" -- docker pull --platform "$platform" "$MULTI"
      done
      docker image rm -f "$MULTI" >/dev/null 2>&1
      if docker buildx version >/dev/null 2>&1; then
        run "$D" imagetools-inspect ok "docker buildx imagetools inspect $MULTI" -- docker buildx imagetools inspect "$MULTI"
        run "$D" imagetools-provenance info "docker buildx imagetools inspect $MULTI --format '{{json .Provenance}}'" -- docker buildx imagetools inspect "$MULTI" --format '{{json .Provenance}}'
      else
        skip "$D" imagetools-inspect "docker buildx not installed"
      fi
    else
      skip "$D" pull-multi "not seeded"
    fi
    if [ -n "$BIG_DIGEST" ]; then
      run "$D" pull-interrupted info "docker pull $BIG  (SIGINT after $INTERRUPT_AFTER s)" -- docker_interrupted_pull "$BIG" "$INTERRUPT_AFTER"
      run "$D" pull-after-interrupt ok "docker pull $BIG  (again; watch 'wrangler tail' for a Range header)" -- docker pull "$BIG"
      docker image rm -f "$BIG" >/dev/null 2>&1
    else
      skip "$D" pull-interrupted "not seeded: $BIG_REPO:$BIG_TAG"
    fi
    docker logout "$HOST" >/dev/null 2>&1
    DOCKER_LOGGED_IN=0
  fi
  say ""
fi

# ============================ podman =========================================================
if want podman && have podman podman; then
  if ! podman info >/dev/null 2>&1; then
    skip podman all "podman is not usable; on macOS run 'podman machine init' and 'podman machine start'"
  else
    PA="$WORK/podman-auth.json"
    run podman version info "podman version" -- podman version
    RUN_STDIN="$WRONG_PASSWORD"
    run podman login-wrong-password fail "podman login $HOST -u $SPIKE_USER --password-stdin  (wrong password)" -- podman login --authfile "$PA" "$HOST" -u "$SPIKE_USER" --password-stdin
    RUN_STDIN="$SPIKE_PASSWORD"
    run podman login ok "podman login $HOST -u $SPIKE_USER --password-stdin" -- podman login --authfile "$PA" "$HOST" -u "$SPIKE_USER" --password-stdin
    if [ -n "$SINGLE_DIGEST" ]; then
      podman rmi -f "$SINGLE" >/dev/null 2>&1
      run podman pull-single-by-tag ok "podman pull $SINGLE" -- podman pull --authfile "$PA" "$SINGLE"
      run podman pull-single-by-digest ok "podman pull $HOST/$SINGLE_REPO@$SINGLE_DIGEST" -- podman pull --authfile "$PA" "$HOST/$SINGLE_REPO@$SINGLE_DIGEST"
      podman tag "$SINGLE" "$PUSH" >/dev/null 2>&1
      run podman push-refused fail "podman push $PUSH" -- podman push --authfile "$PA" "$PUSH"
      podman rmi -f "$PUSH" "$SINGLE" "$HOST/$SINGLE_REPO@$SINGLE_DIGEST" >/dev/null 2>&1
    else
      skip podman pull-single "not seeded"
    fi
    if [ -n "$MULTI_DIGEST" ]; then
      run podman pull-multi ok "podman pull $MULTI" -- podman pull --authfile "$PA" "$MULTI"
      podman rmi -f "$MULTI" >/dev/null 2>&1
    else
      skip podman pull-multi "not seeded"
    fi
  fi
  say ""
fi

# ============================ skopeo =========================================================
if want skopeo && have skopeo skopeo; then
  SA="$WORK/skopeo-auth.json"
  run skopeo version info "skopeo --version" -- skopeo --version
  RUN_STDIN="$WRONG_PASSWORD"
  run skopeo login-wrong-password fail "skopeo login $HOST -u $SPIKE_USER --password-stdin  (wrong password)" -- skopeo login --authfile "$SA" "$HOST" -u "$SPIKE_USER" --password-stdin
  RUN_STDIN="$SPIKE_PASSWORD"
  run skopeo login ok "skopeo login $HOST -u $SPIKE_USER --password-stdin" -- skopeo login --authfile "$SA" "$HOST" -u "$SPIKE_USER" --password-stdin
  if [ -n "$SINGLE_DIGEST" ]; then
    run skopeo inspect ok "skopeo inspect docker://$SINGLE" -- skopeo inspect --authfile "$SA" --override-os linux "docker://$SINGLE"
    run skopeo inspect-raw ok "skopeo inspect --raw docker://$SINGLE" -- skopeo inspect --authfile "$SA" --raw "docker://$SINGLE"
    run skopeo list-tags ok "skopeo list-tags docker://$HOST/$SINGLE_REPO" -- skopeo list-tags --authfile "$SA" "docker://$HOST/$SINGLE_REPO"
    run skopeo copy-single-by-digest ok "skopeo copy docker://$HOST/$SINGLE_REPO@$SINGLE_DIGEST oci:<tmp>" -- skopeo copy --src-authfile "$SA" --override-os linux "docker://$HOST/$SINGLE_REPO@$SINGLE_DIGEST" "oci:$WORK/skopeo-single:latest"
    run skopeo push-refused fail "skopeo copy oci:<tmp> docker://$PUSH" -- skopeo copy --dest-authfile "$SA" "oci:$WORK/skopeo-single:latest" "docker://$PUSH"
  else
    skip skopeo single-image-checks "not seeded"
  fi
  if [ -n "$MULTI_DIGEST" ]; then
    run skopeo inspect-raw-index ok "skopeo inspect --raw docker://$MULTI" -- skopeo inspect --authfile "$SA" --raw "docker://$MULTI"
    run skopeo copy-multi-all ok "skopeo copy --all docker://$MULTI oci:<tmp>" -- skopeo copy --all --src-authfile "$SA" "docker://$MULTI" "oci:$WORK/skopeo-multi:latest"
  else
    skip skopeo multi-image-checks "not seeded"
  fi
  say ""
fi

# ============================ crane ==========================================================
if want crane && have crane crane; then
  CD="$WORK/crane"
  mkdir -p "$CD"
  run crane version info "crane version" -- crane version
  # `crane auth login` only writes the config file, so the wrong password shows on first use.
  RUN_STDIN="$WRONG_PASSWORD"
  run crane auth-login-wrong-password info "crane auth login $HOST -u $SPIKE_USER --password-stdin  (wrong password; only writes the config)" -- env DOCKER_CONFIG="$CD" crane auth login "$HOST" -u "$SPIKE_USER" --password-stdin
  run crane ls-wrong-password fail "crane ls $HOST/$SINGLE_REPO  (wrong password)" -- env DOCKER_CONFIG="$CD" crane ls "$HOST/$SINGLE_REPO"
  RUN_STDIN="$SPIKE_PASSWORD"
  run crane auth-login ok "crane auth login $HOST -u $SPIKE_USER --password-stdin" -- env DOCKER_CONFIG="$CD" crane auth login "$HOST" -u "$SPIKE_USER" --password-stdin
  if [ -n "$SINGLE_DIGEST" ]; then
    run crane ls ok "crane ls $HOST/$SINGLE_REPO" -- env DOCKER_CONFIG="$CD" crane ls "$HOST/$SINGLE_REPO"
    run crane manifest ok "crane manifest $SINGLE" -- env DOCKER_CONFIG="$CD" crane manifest "$SINGLE"
    run crane digest ok "crane digest $SINGLE" -- env DOCKER_CONFIG="$CD" crane digest "$SINGLE"
    run crane pull-single ok "crane pull $SINGLE <tmp>.tar" -- env DOCKER_CONFIG="$CD" crane pull --platform linux/amd64 "$SINGLE" "$WORK/crane-single.tar"
    run crane push-refused fail "crane copy $SINGLE $PUSH" -- env DOCKER_CONFIG="$CD" crane copy "$SINGLE" "$PUSH"
  else
    skip crane single-image-checks "not seeded"
  fi
  if [ -n "$MULTI_DIGEST" ]; then
    run crane manifest-index ok "crane manifest $MULTI" -- env DOCKER_CONFIG="$CD" crane manifest "$MULTI"
    run crane pull-multi-oci ok "crane pull --format oci $MULTI <tmp>" -- env DOCKER_CONFIG="$CD" crane pull --format oci "$MULTI" "$WORK/crane-multi"
  else
    skip crane multi-image-checks "not seeded"
  fi
  say ""
fi

# ============================ oras ===========================================================
oras_push() { # config ref
  cd "$WORK" || return 1
  echo "phase 0 push test" > push-test.txt
  oras push --registry-config "$1" "$2" push-test.txt:text/plain
}

if want oras && have oras oras; then
  OC="$WORK/oras-auth.json"
  run oras version info "oras version" -- oras version
  RUN_STDIN="$WRONG_PASSWORD"
  run oras login-wrong-password fail "oras login $HOST -u $SPIKE_USER --password-stdin  (wrong password)" -- oras login --registry-config "$OC" "$HOST" -u "$SPIKE_USER" --password-stdin
  RUN_STDIN="$SPIKE_PASSWORD"
  run oras login ok "oras login $HOST -u $SPIKE_USER --password-stdin" -- oras login --registry-config "$OC" "$HOST" -u "$SPIKE_USER" --password-stdin
  if [ -n "$SINGLE_DIGEST" ]; then
    run oras repo-tags ok "oras repo tags $HOST/$SINGLE_REPO" -- oras repo tags --registry-config "$OC" "$HOST/$SINGLE_REPO"
    run oras manifest-fetch ok "oras manifest fetch $SINGLE" -- oras manifest fetch --registry-config "$OC" "$SINGLE"
    run oras discover-none ok "oras discover $SINGLE  (no referrers expected)" -- oras discover --registry-config "$OC" "$SINGLE"
    run oras copy-to-layout ok "oras copy $SINGLE --to-oci-layout <tmp>" -- oras copy --from-registry-config "$OC" "$SINGLE" --to-oci-layout "$WORK/oras-single:latest"
    if largest_layer "$SINGLE_REPO" "$SINGLE_DIGEST"; then
      run oras blob-fetch ok "oras blob fetch $HOST/$SINGLE_REPO@$LAYER_DIGEST" -- oras blob fetch --registry-config "$OC" --output "$WORK/oras-blob" "$HOST/$SINGLE_REPO@$LAYER_DIGEST"
    fi
  else
    skip oras single-image-checks "not seeded"
  fi
  if [ -n "$MULTI_DIGEST" ]; then
    run oras copy-multi-to-layout ok "oras copy $MULTI --to-oci-layout <tmp>" -- oras copy --from-registry-config "$OC" "$MULTI" --to-oci-layout "$WORK/oras-multi:latest"
  fi
  if [ -n "$SIGNED_DIGEST" ]; then
    run oras discover-referrers ok "oras discover $SIGNED" -- oras discover --registry-config "$OC" "$SIGNED"
    run oras copy-with-referrers ok "oras copy -r $SIGNED --to-oci-layout <tmp>" -- oras copy -r --from-registry-config "$OC" "$SIGNED" --to-oci-layout "$WORK/oras-signed:latest"
  else
    skip oras discover-referrers "not seeded: $SIGNED_REPO:$SIGNED_TAG"
  fi
  run oras push-refused fail "oras push $PUSH push-test.txt" -- oras_push "$OC" "$PUSH"
  say ""
fi

# ============================ helm ===========================================================
if want helm && have helm helm; then
  HC="$WORK/helm-registry.json"
  run helm version info "helm version" -- helm version
  RUN_STDIN="$WRONG_PASSWORD"
  run helm login-wrong-password fail "helm registry login $HOST -u $SPIKE_USER --password-stdin  (wrong password)" -- helm registry login --registry-config "$HC" "$HOST" -u "$SPIKE_USER" --password-stdin
  RUN_STDIN="$SPIKE_PASSWORD"
  run helm login ok "helm registry login $HOST -u $SPIKE_USER --password-stdin" -- helm registry login --registry-config "$HC" "$HOST" -u "$SPIKE_USER" --password-stdin
  if [ -n "$CHART_DIGEST" ]; then
    mkdir -p "$WORK/helm"
    run helm show-chart ok "helm show chart oci://$HOST/$CHART_REPO --version $CHART_VERSION" -- helm show chart --registry-config "$HC" "oci://$HOST/$CHART_REPO" --version "$CHART_VERSION"
    run helm pull ok "helm pull oci://$HOST/$CHART_REPO --version $CHART_VERSION" -- helm pull --registry-config "$HC" "oci://$HOST/$CHART_REPO" --version "$CHART_VERSION" -d "$WORK/helm"
    CHART_FILE="$(find "$WORK/helm" -name '*.tgz' 2>/dev/null | head -n 1)"
    if [ -n "$CHART_FILE" ]; then
      run helm push-refused fail "helm push <chart>.tgz oci://$HOST/$PUSH_REPO" -- helm push --registry-config "$HC" "$CHART_FILE" "oci://$HOST/$PUSH_REPO"
    fi
  else
    skip helm pull "not seeded: $CHART_REPO:$CHART_VERSION"
  fi
  say ""
fi

# ============================ cosign =========================================================
if want cosign && have cosign cosign; then
  KD="$WORK/cosign"
  write_docker_config "$KD"
  run cosign version info "cosign version" -- cosign version
  if [ -n "$SIGNED_DIGEST" ]; then
    run cosign tree ok "cosign tree $SIGNED" -- env DOCKER_CONFIG="$KD" cosign tree "$SIGNED"
    if [ -f "$COSIGN_PUB" ]; then
      run cosign verify-legacy-tag ok "cosign verify --key cosign.pub --insecure-ignore-tlog=true $SIGNED" -- env DOCKER_CONFIG="$KD" cosign verify --key "$COSIGN_PUB" --insecure-ignore-tlog=true "$SIGNED"
      run cosign verify-oci-1-1-referrers info "COSIGN_EXPERIMENTAL=1 cosign verify --experimental-oci11 --key cosign.pub --insecure-ignore-tlog=true $SIGNED" -- env DOCKER_CONFIG="$KD" COSIGN_EXPERIMENTAL=1 cosign verify --experimental-oci11 --key "$COSIGN_PUB" --insecure-ignore-tlog=true "$SIGNED"
    else
      skip cosign verify "no public key at $COSIGN_PUB"
    fi
    run cosign download-signature info "cosign download signature $SIGNED" -- env DOCKER_CONFIG="$KD" cosign download signature "$SIGNED"
  else
    skip cosign verify "not seeded: $SIGNED_REPO:$SIGNED_TAG"
  fi
  say ""
fi

# ============================ containerd clients (usually Linux only) ========================
if want nerdctl; then
  if command -v nerdctl >/dev/null 2>&1 && nerdctl info >/dev/null 2>&1; then
    ND="$WORK/nerdctl"
    mkdir -p "$ND"
    RUN_STDIN="$WRONG_PASSWORD"
    run nerdctl login-wrong-password fail "nerdctl login $HOST -u $SPIKE_USER --password-stdin  (wrong password)" -- env DOCKER_CONFIG="$ND" nerdctl login "$HOST" -u "$SPIKE_USER" --password-stdin
    RUN_STDIN="$SPIKE_PASSWORD"
    run nerdctl login ok "nerdctl login $HOST -u $SPIKE_USER --password-stdin" -- env DOCKER_CONFIG="$ND" nerdctl login "$HOST" -u "$SPIKE_USER" --password-stdin
    if [ -n "$SINGLE_DIGEST" ]; then
      run nerdctl pull-single ok "nerdctl pull $SINGLE" -- env DOCKER_CONFIG="$ND" nerdctl pull "$SINGLE"
    fi
    if [ -n "$MULTI_DIGEST" ]; then
      run nerdctl pull-multi ok "nerdctl pull $MULTI" -- env DOCKER_CONFIG="$ND" nerdctl pull "$MULTI"
    fi
  else
    skip nerdctl all "not installed or no containerd reachable"
  fi
fi
if want ctr; then
  if command -v ctr >/dev/null 2>&1 && ctr version >/dev/null 2>&1; then
    # ctr takes the credentials on its command line only; other local users can see them in
    # the process list while the pull runs. The reports get the redacted form.
    if [ -n "$SINGLE_DIGEST" ]; then
      run ctr pull-single ok "ctr -n sreg-oci-spike images pull --user $SPIKE_USER:<redacted> $SINGLE" -- ctr -n sreg-oci-spike images pull --user "$SPIKE_USER:$SPIKE_PASSWORD" "$SINGLE"
    fi
    if [ -n "$MULTI_DIGEST" ]; then
      run ctr pull-multi-all-platforms ok "ctr -n sreg-oci-spike images pull --all-platforms --user $SPIKE_USER:<redacted> $MULTI" -- ctr -n sreg-oci-spike images pull --all-platforms --user "$SPIKE_USER:$SPIKE_PASSWORD" "$MULTI"
    fi
  else
    skip ctr all "not installed or containerd not reachable (see the kind section of the README)"
  fi
fi

# ============================ report =========================================================
cat > "$WORK/meta.json" <<META
{
  "startedAt": "$STARTED",
  "registry": "$HOST",
  "label": "$LABEL",
  "dockerImageStore": "$DOCKER_STORE",
  "os": "$(uname -sr)",
  "seeded": {
    "single": "$SINGLE_DIGEST",
    "multi": "$MULTI_DIGEST",
    "big": "$BIG_DIGEST",
    "signed": "$SIGNED_DIGEST",
    "chart": "$CHART_DIGEST"
  }
}
META
if ! node "$SCRIPT_DIR/clients-helper.mjs" report "$RECORDS" "$JSON" "$WORK/meta.json"; then
  echo "harness error: could not write $JSON" >&2
  exit 2
fi
say ""
say "totals: $(awk -F '\t' '{ n[$3]++ } END { printf "%d PASS, %d FAIL, %d INFO, %d SKIPPED, %d TIMEOUT", n["PASS"], n["FAIL"], n["INFO"], n["SKIPPED"], n["TIMEOUT"] }' "$RECORDS")"
say "manual steps that this script cannot do are in the README (kind/containerd, interrupted pulls)."
echo "results: $TXT"
echo "         $JSON"
exit 0

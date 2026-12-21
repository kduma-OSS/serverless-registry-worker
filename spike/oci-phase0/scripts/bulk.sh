#!/usr/bin/env bash
# Bulk publish measurement of the OCI phase 0 spike: publishes four generated images through
# /x/bulk-init and /x/bulk-commit (scripts/bulk.mjs), then pulls them with the real clients found
# on PATH.
#
#   scripts/bulk.sh [--skip-matrix] [--skip-clients] [--timeout SECONDS] [-- bulk.mjs options]
#
#   2x63   -> spike/bulk-128    128 files,  3 manifests
#   8x63   -> spike/bulk-512    512 files,  9 manifests   (the proposed file limit)
#   63x7   -> spike/bulk-m64    504 files, 64 manifests   (the proposed manifest limit)
#   16x63  -> spike/bulk-1024  1024 files, 17 manifests   (expected to fail somewhere; recorded)
#
# Results: results/bulk-PxL.json per run, results/bulk-clients.txt, results/bulk-tail.jsonl
# (`wrangler tail` during the runs, for cpuTime/wallTime; BULK_TAIL=0 disables it).
# A failing run or client is a recorded finding; the exit code is non-zero only when the harness
# itself cannot run (no configuration, registry unreachable, credentials refused).
#
# Works with bash 3.2 and BSD tools (macOS) as well as Linux. Needs curl and node.
# shellcheck disable=SC2329  # the check functions are invoked indirectly, through run()
set -u
# Nothing here reads the terminal; passwords reach the tools through files.
exec < /dev/null

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SPIKE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ROOT_DIR="$(cd "$SPIKE_DIR/../.." && pwd)"

MATRIX=1
CLIENTS=1
TIMEOUT=900
EXTRA_ARGS=""
while [ $# -gt 0 ]; do
  case "$1" in
    --skip-matrix) MATRIX=0; shift ;;
    --skip-clients) CLIENTS=0; shift ;;
    --timeout) TIMEOUT="${2:-900}"; shift 2 ;;
    --) shift; EXTRA_ARGS="$*"; break ;;
    -h|--help) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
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
RESULTS_DIR="${SPIKE_RESULTS_DIR:-$SPIKE_DIR/results}"
# bulk.mjs reads the same three variables (and the same .env) itself.
export SPIKE_URL SPIKE_USER SPIKE_PASSWORD
export SPIKE_RESULTS_DIR="$RESULTS_DIR"

for needed in curl node; do
  if ! command -v "$needed" >/dev/null 2>&1; then
    echo "harness error: $needed is required" >&2
    exit 2
  fi
done

TAG="1.0.0"
# shape:repo, in the order they run.
RUNS="2x63:spike/bulk-128 8x63:spike/bulk-512 63x7:spike/bulk-m64 16x63:spike/bulk-1024"
EXPECT_FAIL_SHAPE="16x63"
REPO_512="spike/bulk-512"; BLOBS_512=521   # 512 files + 8 image manifests + 1 index
REPO_M64="spike/bulk-m64"; BLOBS_M64=568   # 504 files + 63 image manifests + 1 index
LAYERS_512=63

WORK="$(mktemp -d "${TMPDIR:-/tmp}/sreg-oci-bulk.XXXXXX")"
chmod 700 "$WORK"
mkdir -p "$WORK/out" "$RESULTS_DIR"
TXT="$RESULTS_DIR/bulk-clients.txt"
TAIL_FILE="$RESULTS_DIR/bulk-tail.jsonl"
DOCKER_LOGGED_IN=0
TAIL_PID=""
N=0
RUN_STDIN=""
HARNESS_FAILED=0

# Stops a process and its descendants (npx starts wrangler as a child, wrangler another node).
kill_tree() {
  local child
  for child in $(pgrep -P "$1" 2>/dev/null); do kill_tree "$child"; done
  kill "$1" 2>/dev/null
}

stop_tail() {
  if [ -n "$TAIL_PID" ]; then
    kill_tree "$TAIL_PID"
    wait "$TAIL_PID" 2>/dev/null
    TAIL_PID=""
  fi
}

cleanup() {
  stop_tail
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

# --- preflight -----------------------------------------------------------------------------
code="$(curl_auth -o /dev/null -w '%{http_code}' --max-time 30 "$SPIKE_URL/v2/" 2>/dev/null)"
if [ "$code" != 200 ]; then
  echo "harness error: GET $SPIKE_URL/v2/ answered ${code:-nothing}; check SPIKE_URL, SPIKE_USER, SPIKE_PASSWORD" >&2
  exit 2
fi

# ============================ the matrix =====================================================
if [ "$MATRIX" = 1 ]; then
  # Best effort: cpuTime and wallTime of the invocations are only visible in `wrangler tail`.
  if [ "${BULK_TAIL:-1}" != 0 ] && [ "$SCHEME" = https ]; then
    : > "$TAIL_FILE"
    ( cd "$ROOT_DIR" && exec npx wrangler tail -c spike/oci-phase0/wrangler.jsonc --format json ) \
      > "$TAIL_FILE" 2> "$WORK/tail.err" &
    TAIL_PID=$!
    sleep 8
    if kill -0 "$TAIL_PID" 2>/dev/null; then
      echo "wrangler tail is running -> $TAIL_FILE"
    else
      echo "note: wrangler tail did not start (no cpuTime/wallTime for this run):"
      scrub "$WORK/tail.err" | tail -n 3 | cut -c 1-300 | sed 's/^/  | /'
      wait "$TAIL_PID" 2>/dev/null
      TAIL_PID=""
    fi
  else
    echo "note: wrangler tail not started (BULK_TAIL=0 or SPIKE_URL is not https)"
  fi

  for run in $RUNS; do
    shape="${run%%:*}"
    repo="${run#*:}"
    expect=""
    [ "$shape" = "$EXPECT_FAIL_SHAPE" ] && expect="--expect-fail"
    echo ""
    echo "=== $shape -> $repo:$TAG ${expect:+(failure expected and recorded)}"
    rm -f "$RESULTS_DIR/bulk-$shape.json"
    # shellcheck disable=SC2086  # $expect and $EXTRA_ARGS are optional word lists
    node "$SCRIPT_DIR/bulk.mjs" --platforms "${shape%%x*}" --layers "${shape#*x}" \
      --repo "$repo" --tag "$TAG" $expect $EXTRA_ARGS
    rc=$?
    if [ "$rc" = 2 ]; then
      HARNESS_FAILED=1
      echo "harness error in run $shape (see above)"
    elif [ "$rc" != 0 ]; then
      echo "run $shape FAILED (recorded in $RESULTS_DIR/bulk-$shape.json)"
    fi
  done

  if [ -n "$TAIL_PID" ]; then
    sleep 5   # let the last events arrive
    stop_tail
    echo ""
    echo "=== cpuTime / wallTime from wrangler tail"
    node "$SCRIPT_DIR/bulk.mjs" --summarize-tail "$TAIL_FILE" | tee "$RESULTS_DIR/bulk-tail-summary.txt"
  fi
fi

# ============================ real clients ===================================================
say() { printf '%s\n' "$*" | tee -a "$TXT"; }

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

# run TOOL CHECK DISPLAY -- command...   (DISPLAY never contains a secret)
run() {
  local tool="$1" check="$2" display="$3"
  shift 4
  N=$((N + 1))
  local raw="$WORK/out/$N.raw" clean="$WORK/out/$N.txt" rc result started seconds
  started="$(date +%s)"
  run_with_timeout "$raw" "$@"
  rc=$?
  RUN_STDIN=""
  seconds=$(( $(date +%s) - started ))
  scrub "$raw" > "$clean"
  rm -f "$raw"
  if [ "$rc" = 0 ]; then result=PASS; elif [ "$rc" = 143 ]; then result=TIMEOUT; else result=FAIL; fi
  say "$(printf '%-8s %-8s %-26s %4ss  rc=%-3s $ %s' "$result" "$tool" "$check" "$seconds" "$rc" "$display")"
  if [ "$result" != PASS ]; then
    tail -n 8 "$clean" | cut -c 1-300 | sed 's/^/         | /' | tee -a "$TXT"
  else
    grep '^--- ' "$clean" | cut -c 1-300 | sed 's/^/         | /' | tee -a "$TXT"
  fi
  return 0
}

skip() { say "$(printf '%-8s %-8s %-26s %s' SKIP "$1" "$2" "($3)")"; }

have() { # tool
  if command -v "$1" >/dev/null 2>&1; then return 0; fi
  skip "$1" all "not installed"
  return 1
}

ACCEPT='Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json'

# Prints the digest of <repo>:<ref> when it is published, nothing otherwise.
published_digest() {
  curl_auth -I -H "$ACCEPT" "$SPIKE_URL/v2/$1/manifests/$2" 2>/dev/null | tr -d '\r' |
    awk 'NR == 1 && $2 != 200 { exit } tolower($1) == "docker-content-digest:" { print $2 }'
}

# A Docker-style config file with the credentials, for tools that read one.
write_docker_config() { # dir
  mkdir -p "$1"
  (
    umask 077
    auth="$(printf '%s:%s' "$SPIKE_USER" "$SPIKE_PASSWORD" | base64 | tr -d '\n')"
    printf '{"auths":{"%s":{"auth":"%s"}}}\n' "$HOST" "$auth" > "$1/config.json"
  )
}

count_blobs() { # layout-dir expected
  local n
  n="$(find "$1/blobs/sha256" -type f 2>/dev/null | wc -l | tr -d ' ')"
  echo "--- blobs in the layout: $n (expected $2)"
  [ "$n" = "$2" ]
}
k_copy_all() { # authfile ref layout-dir expected-blobs
  skopeo copy --all --src-authfile "$1" "docker://$2" "oci:$3:$TAG" || return 1
  count_blobs "$3" "$4"
}
c_manifest() { # config-dir ref expected-digest
  DOCKER_CONFIG="$1" crane manifest "$2" > "$WORK/crane-manifest.json" || return 1
  local actual
  actual="sha256:$(node -e 'const fs = require("node:fs"); console.log(require("node:crypto").createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));' "$WORK/crane-manifest.json")"
  echo "--- manifest digest $actual"
  [ "$actual" = "$3" ]
}
c_pull_oci() { # config-dir ref layout-dir expected-blobs
  DOCKER_CONFIG="$1" crane pull --format oci "$2" "$3" || return 1
  count_blobs "$3" "$4"
}
o_manifest() { # registry-config ref expected-digest
  oras manifest fetch --registry-config "$1" --descriptor "$2" > "$WORK/oras-descriptor.json" || return 1
  cat "$WORK/oras-descriptor.json"; echo
  grep -q "\"$3\"" "$WORK/oras-descriptor.json"
}
layer_count() { # tool ref expected
  local n
  n="$("$1" image inspect --format '{{len .RootFS.Layers}}' "$2" 2>&1)"
  echo "--- layers in the pulled image: $n (expected $3)"
  [ "$n" = "$3" ]
}

if [ "$CLIENTS" = 1 ]; then
  : > "$TXT"
  DIGEST_512="$(published_digest "$REPO_512" "$TAG")"
  DIGEST_M64="$(published_digest "$REPO_M64" "$TAG")"
  REF_512="$HOST/$REPO_512:$TAG"
  REF_M64="$HOST/$REPO_M64:$TAG"
  echo ""
  say "bulk publish client checks, $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  say "registry: $HOST"
  say "published: $REPO_512:$TAG=${DIGEST_512:-MISSING}"
  say "           $REPO_M64:$TAG=${DIGEST_M64:-MISSING}"
  say ""
  if [ "$SCHEME" != https ]; then
    say "note: SPIKE_URL is not https, so no registry client runs (they need TLS)"
  else
    DC="$WORK/docker-config"
    write_docker_config "$DC"

    if have skopeo; then
      if [ -n "$DIGEST_512" ]; then
        run skopeo copy-all-512 "skopeo copy --all docker://$REF_512 oci:<tmp>  (then $BLOBS_512 blobs)" -- k_copy_all "$DC/config.json" "$REF_512" "$WORK/skopeo-512" "$BLOBS_512"
      else skip skopeo copy-all-512 "not published: $REPO_512:$TAG"; fi
      if [ -n "$DIGEST_M64" ]; then
        run skopeo copy-all-m64 "skopeo copy --all docker://$REF_M64 oci:<tmp>  (then $BLOBS_M64 blobs)" -- k_copy_all "$DC/config.json" "$REF_M64" "$WORK/skopeo-m64" "$BLOBS_M64"
      else skip skopeo copy-all-m64 "not published: $REPO_M64:$TAG"; fi
      rm -rf "$WORK/skopeo-512" "$WORK/skopeo-m64"
    fi

    if have crane; then
      if [ -n "$DIGEST_512" ]; then
        run crane manifest-512 "crane manifest $REF_512" -- c_manifest "$DC" "$REF_512" "$DIGEST_512"
        run crane pull-512-amd64 "crane pull --platform linux/amd64 $REF_512 <tmp>.tar" -- env DOCKER_CONFIG="$DC" crane pull --platform linux/amd64 "$REF_512" "$WORK/crane-512.tar"
      else skip crane bulk-512 "not published: $REPO_512:$TAG"; fi
      if [ -n "$DIGEST_M64" ]; then
        run crane manifest-m64 "crane manifest $REF_M64" -- c_manifest "$DC" "$REF_M64" "$DIGEST_M64"
        run crane pull-m64-oci "crane pull --format oci $REF_M64 <tmp>  (then $BLOBS_M64 blobs)" -- c_pull_oci "$DC" "$REF_M64" "$WORK/crane-m64" "$BLOBS_M64"
      else skip crane bulk-m64 "not published: $REPO_M64:$TAG"; fi
      rm -rf "$WORK/crane-512.tar" "$WORK/crane-m64"
    fi

    if have oras; then
      if [ -n "$DIGEST_512" ]; then
        run oras manifest-fetch-512 "oras manifest fetch --descriptor $REF_512" -- o_manifest "$DC/config.json" "$REF_512" "$DIGEST_512"
      else skip oras manifest-fetch-512 "not published: $REPO_512:$TAG"; fi
    fi

    if have docker; then
      if ! docker info >/dev/null 2>&1; then
        skip docker all "docker daemon not reachable; start Docker Desktop or OrbStack"
      elif [ -z "$DIGEST_512" ]; then
        skip docker pull-512 "not published: $REPO_512:$TAG"
      else
        if docker info --format '{{json .DriverStatus}}' 2>/dev/null | grep -q 'io.containerd.snapshotter'; then
          say "docker image store: containerd"
        else
          say "docker image store: classic"
        fi
        RUN_STDIN="$SPIKE_PASSWORD"
        DOCKER_LOGGED_IN=1
        run docker login "docker login $HOST -u $SPIKE_USER --password-stdin" -- docker login "$HOST" -u "$SPIKE_USER" --password-stdin
        docker image rm -f "$REF_512" >/dev/null 2>&1
        run docker pull-512 "docker pull $REF_512" -- docker pull "$REF_512"
        run docker layers-512 "docker image inspect $REF_512  ($LAYERS_512 layers)" -- layer_count docker "$REF_512" "$LAYERS_512"
        run docker rmi-512 "docker rmi $REF_512" -- docker rmi "$REF_512"
        docker logout "$HOST" >/dev/null 2>&1
        DOCKER_LOGGED_IN=0
      fi
    fi

    if have podman; then
      if ! podman info >/dev/null 2>&1; then
        skip podman all "podman is not usable; on macOS run 'podman machine init' and 'podman machine start'"
      elif [ -z "$DIGEST_512" ]; then
        skip podman pull-512 "not published: $REPO_512:$TAG"
      else
        podman rmi -f "$REF_512" >/dev/null 2>&1
        run podman pull-512 "podman pull $REF_512" -- podman pull --authfile "$DC/config.json" "$REF_512"
        run podman layers-512 "podman image inspect $REF_512  ($LAYERS_512 layers)" -- layer_count podman "$REF_512" "$LAYERS_512"
        run podman rmi-512 "podman rmi $REF_512" -- podman rmi "$REF_512"
      fi
    fi
  fi
  say ""
  say "client totals: $(awk '$1 == "PASS" || $1 == "FAIL" || $1 == "SKIP" || $1 == "TIMEOUT" { n[$1]++ } END { printf "%d PASS, %d FAIL, %d SKIP, %d TIMEOUT", n["PASS"], n["FAIL"], n["SKIP"], n["TIMEOUT"] }' "$TXT")"
  echo "client results: $TXT"
fi

# ============================ summary ========================================================
echo ""
echo "=== bulk publish runs ($RESULTS_DIR/bulk-PxL.json)"
set --
for run in $RUNS; do set -- "$@" "$RESULTS_DIR/bulk-${run%%:*}.json"; done
node "$SCRIPT_DIR/bulk.mjs" --table "$@" | tee "$RESULTS_DIR/bulk-summary.txt"
[ "$HARNESS_FAILED" = 0 ] || exit 2
exit 0

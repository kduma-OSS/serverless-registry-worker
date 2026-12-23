# Core of the harness: configuration, checks, credentials, HTTP. Sourced by run.sh.
#
# A check is a function that runs in a subshell of its own process group, with a timeout and its
# output captured. It ends with `fail`, `skip` or by returning; a non-zero return is a failure,
# too. Because of the subshell a check cannot set variables for others: it uses `put` and `val`.
# shellcheck shell=bash

# --- configuration ------------------------------------------------------------------------------

KEYS="E2E_URL E2E_ADMIN_PROJECT E2E_ADMIN_PASSWORD E2E_ADMIN_TOKEN E2E_SREG_SRC E2E_SREG_VERSION
E2E_FIRST_RUN E2E_ONLY E2E_SKIP E2E_KEEP E2E_KIND E2E_SCALE E2E_BIG_MB E2E_PARALLEL E2E_TIMEOUT
E2E_REGISTRY_PORT E2E_BASE_IMAGE E2E_TAIL_WORKER E2E_LAB_PORT
E2E_S3_ENDPOINT E2E_S3_BUCKET E2E_S3_ACCESS_KEY_ID E2E_S3_SECRET_ACCESS_KEY"

harness_error() { printf 'harness error: %s\n' "$*" >&2; exit 2; }

# Reads KEY=value lines; the file is never executed and the environment wins.
load_env() {
  local line key value
  [ -f "$1" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in ''|\#*) continue ;; esac
    line="${line#export }"
    key="${line%%=*}"
    value="${line#*=}"
    case " $(printf '%s' "$KEYS" | tr '\n' ' ') " in *" $key "*) ;; *) continue ;; esac
    case "$value" in
      \"*\") value="${value#\"}"; value="${value%\"}" ;;
      \'*\') value="${value#\'}"; value="${value%\'}" ;;
    esac
    [ -n "${!key:-}" ] || printf -v "$key" '%s' "$value"
  done < "$1"
}

set_defaults() {
  : "${E2E_URL:=}" "${E2E_ADMIN_PROJECT:=}" "${E2E_ADMIN_PASSWORD:=}" "${E2E_ADMIN_TOKEN:=}"
  : "${E2E_SREG_SRC:=}" "${E2E_SREG_VERSION:=0.7.0}" "${E2E_ONLY:=}" "${E2E_SKIP:=}"
  : "${E2E_FIRST_RUN:=0}" "${E2E_KEEP:=0}" "${E2E_KIND:=0}" "${E2E_SCALE:=0}" "${E2E_BIG_MB:=64}"
  : "${E2E_PARALLEL:=8}" "${E2E_TIMEOUT:=300}" "${E2E_REGISTRY_PORT:=5055}"
  : "${E2E_BASE_IMAGE:=busybox:stable}" "${E2E_TAIL_WORKER:=}" "${E2E_LAB_PORT:=8790}"
  : "${E2E_S3_ENDPOINT:=}" "${E2E_S3_BUCKET:=}" "${E2E_S3_ACCESS_KEY_ID:=}" "${E2E_S3_SECRET_ACCESS_KEY:=}"
  # Tools started from here have no business with these.
  export -n E2E_ADMIN_PASSWORD E2E_ADMIN_TOKEN E2E_S3_ACCESS_KEY_ID E2E_S3_SECRET_ACCESS_KEY
}

check_number() { case "$2" in ''|*[!0-9]*) harness_error "$1 must be a number" ;; esac; }

check_filters() {
  local item
  for item in $(printf '%s,%s' "$E2E_ONLY" "$E2E_SKIP" | tr ',' ' '); do
    case "$item" in
      [1-9]|10|setup|publish|pull|protocol|grants|lifecycle|concurrency|scale|restore|teardown) ;;
      *) harness_error "unknown section: $item" ;;
    esac
  done
  check_number E2E_SCALE "$E2E_SCALE"
}

check_config() {
  local tool
  check_number E2E_BIG_MB "$E2E_BIG_MB"
  check_number E2E_PARALLEL "$E2E_PARALLEL"
  check_number E2E_TIMEOUT "$E2E_TIMEOUT"
  check_number E2E_REGISTRY_PORT "$E2E_REGISTRY_PORT"
  for tool in curl node tar awk; do
    command -v "$tool" >/dev/null 2>&1 || harness_error "$tool is required"
  done
  node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' ||
    harness_error "node 22 or newer is required"
  [ -n "$E2E_URL" ] || harness_error "set E2E_URL (environment or $HERE/.env)"
  E2E_URL="${E2E_URL%/}"
  HOST="${E2E_URL#*://}"
  case "$HOST" in */*|*@*|*\?*|'') harness_error "E2E_URL must be https://<host>, without a path or credentials" ;; esac
  case "$E2E_URL" in
    https://*) PLAIN_HTTP="" ;;
    http://localhost|http://localhost:*|http://127.0.0.1:*) PLAIN_HTTP=1 ;;
    *) harness_error "E2E_URL must use https (http only on localhost)" ;;
  esac
  if [ -z "$E2E_ADMIN_TOKEN" ] && { [ -z "$E2E_ADMIN_PROJECT" ] || [ -z "$E2E_ADMIN_PASSWORD" ]; }; then
    harness_error "set E2E_ADMIN_TOKEN, or E2E_ADMIN_PROJECT and E2E_ADMIN_PASSWORD"
  fi
  check_s3
  if [ -z "$CLEANUP" ]; then
    [ -f "$E2E_SREG_SRC/crates/cli/Cargo.toml" ] ||
      harness_error "E2E_SREG_SRC is not a checkout of serverless-registry-cli"
    command -v cargo >/dev/null 2>&1 || harness_error "cargo is required to build sreg"
  fi
}

# The S3 access to the bucket: all of it or none.
check_s3() {
  case "$E2E_S3_ENDPOINT$E2E_S3_BUCKET$E2E_S3_ACCESS_KEY_ID$E2E_S3_SECRET_ACCESS_KEY" in '') return 0 ;; esac
  if [ -z "$E2E_S3_ENDPOINT" ] || [ -z "$E2E_S3_BUCKET" ] || [ -z "$E2E_S3_ACCESS_KEY_ID" ] || [ -z "$E2E_S3_SECRET_ACCESS_KEY" ]; then
    harness_error "set all of E2E_S3_ENDPOINT, E2E_S3_BUCKET, E2E_S3_ACCESS_KEY_ID and E2E_S3_SECRET_ACCESS_KEY, or none"
  fi
  E2E_S3_ENDPOINT="${E2E_S3_ENDPOINT%/}"
  [ "$LAB" = 1 ] && return 0
  case "$E2E_S3_ENDPOINT" in https://*) ;; *) harness_error "E2E_S3_ENDPOINT must use https" ;; esac
  case "${E2E_S3_ENDPOINT#https://}" in
    */*|*@*|*\?*|'') harness_error "E2E_S3_ENDPOINT must be https://<host>, without the bucket" ;;
  esac
}

# --- a run ----------------------------------------------------------------------------------------

h() { node "$HELPER" "$@"; }

start_run() {
  RUN_ID="e2e-$(date -u +%Y%m%d%H%M%S)"
  P="$RUN_ID"
  umask 077
  WORK="$(mktemp -d "${TMPDIR:-/tmp}/sreg-e2e.XXXXXX")" || harness_error "no temporary directory"
  mkdir -p "$WORK/state" "$WORK/cred" "$WORK/ck" "$WORK/empty" "$WORK/fix" "$WORK/docker"
  CK="$WORK/ck"
  RESULTS="$HERE/results"
  LOGS="$RESULTS/$RUN_ID"
  mkdir -p "$LOGS"
  RECORDS="$WORK/records.tsv"
  : > "$RECORDS"
  : > "$WORK/secrets"
  STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  CHECK_PID=""
  CLEANED=0
  WATCHDOG=""
  SECTION=setup
  [ -z "$E2E_ADMIN_TOKEN" ] || secret "$E2E_ADMIN_TOKEN"
  [ -z "$E2E_ADMIN_PASSWORD" ] || secret "$E2E_ADMIN_PASSWORD"
  if [ -n "$E2E_S3_BUCKET" ]; then
    secret "$E2E_S3_ACCESS_KEY_ID"
    secret "$E2E_S3_SECRET_ACCESS_KEY"
    printf '%s\n' "$E2E_S3_ENDPOINT" "$E2E_S3_BUCKET" "$E2E_S3_ACCESS_KEY_ID" "$E2E_S3_SECRET_ACCESS_KEY" > "$WORK/cred/s3"
  fi
  # The CLI finds its daemon through a context in ~/.docker, which an own DOCKER_CONFIG hides.
  DOCKER_ENDPOINT="${DOCKER_HOST:-}"
  if [ -z "$DOCKER_ENDPOINT" ] && command -v docker >/dev/null 2>&1; then
    DOCKER_ENDPOINT="$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null)"
  fi
  trap on_exit EXIT
  trap 'echo; echo "interrupted; cleaning up"; exit 130' INT TERM HUP
  say "run $RUN_ID against $HOST"
}

on_exit() {
  local rc=$?
  [ "$CLEANED" = 1 ] && return
  CLEANED=1
  # Not ignored ('' would be inherited by every tool), only without an effect here.
  trap : INT TERM HUP
  if [ -n "$WATCHDOG" ]; then
    kill -KILL -- "-$WATCHDOG" 2>/dev/null
    wait "$WATCHDOG" 2>/dev/null
  fi
  [ -z "$CHECK_PID" ] || kill -TERM -- "-$CHECK_PID" 2>/dev/null
  section 10 teardown "Teardown" section_teardown
  lab_stop
  write_report
  if [ -n "$CLEANUP" ]; then
    if grep -q "$(printf '\tFAIL\t')" "$RECORDS"; then rc=2; fi
  elif [ "$rc" = 0 ]; then print_summary; fi
  rm -rf "$WORK"
  exit "$rc"
}

# The report is written again after the teardown, which adds its own results.
finish_run() { put finished 1; }

write_report() {
  h meta "$WORK/meta.json" "runId=$P" "startedAt=$STARTED" "registry=$HOST" "os=$(uname -srm)" \
    "worker=$(val worker)" "sreg=$(val sreg.version)" "sregRevision=$(val sreg.revision)" \
    "dockerImageStore=$(val docker.store)" "complete=$(val finished || echo 0)" \
    "only=$E2E_ONLY" "skip=$E2E_SKIP" &&
    h report "$RECORDS" "$WORK/meta.json" "$LOGS" "$RESULTS/$RUN_ID.json" ||
    echo "harness error: could not write $RESULTS/$RUN_ID.json" >&2
}

print_summary() {
  echo
  if grep -q "$(printf '\tFAIL\t')" "$RECORDS"; then
    echo "findings:"
    awk -F '\t' '$3 == "FAIL" { printf "  %-6s %s (%s)\n", $2, $5, $6 }' "$RECORDS"
  fi
  awk -F '\t' '{ n[$3]++ } END { printf "%d passed, %d failed, %d skipped\n", n["PASS"], n["FAIL"], n["SKIP"] }' "$RECORDS"
  echo "report: $RESULTS/$RUN_ID.json"
  echo "output: $LOGS/"
}

say() { printf '%s\n' "$*"; }

wants() { # number name
  case "$2" in setup|teardown) return 0 ;; esac
  if [ -n "$E2E_ONLY" ]; then
    case ",$E2E_ONLY," in *",$1,"*|*",$2,"*) ;; *) return 1 ;; esac
  fi
  case ",$E2E_SKIP," in *",$1,"*|*",$2,"*) return 1 ;; esac
  return 0
}

section() { # number name title function
  if ! wants "$1" "$2"; then
    say ""
    say "== $1. $3: left out by the section filter"
    return 0
  fi
  SECTION="$2"
  say ""
  say "== $1. $3 ($2)"
  "$4"
}

run_sections() {
  section 2 publish "Publish" section_publish
  section 3 pull "Pull with real clients" section_pull
  section 4 protocol "Protocol checks" section_protocol
  section 5 grants "Grants and tags" section_grants
  section 6 lifecycle "Lifecycle" section_lifecycle
  section 7 concurrency "Concurrency" section_concurrency
  section 8 scale "Scale" section_scale
  section 9 restore "Backup and restore" section_restore
}

# --- state, shared by the checks ---------------------------------------------------------------------

put() { printf '%s' "$2" > "$WORK/state/$1"; }
val() { [ -f "$WORK/state/$1" ] && cat "$WORK/state/$1"; }
has() { [ -s "$WORK/state/$1" ]; }

# --- checks ---------------------------------------------------------------------------------------------

note() { printf 'NOTE: %s\n' "$*"; }
fail() { printf 'failed: %s\n' "$*"; exit 1; }
skip() { printf 'skipped: %s\n' "$*"; exit 77; }

# Why something a check needs is not there; prints nothing when it is. A need is a tool, or
# +key for the state another check leaves behind.
need_problem() {
  case "$1" in
    -) ;;
    +*) has "${1#+}" || echo "needs an earlier step that did not run or succeed (${1#+})" ;;
    s3) [ -f "$WORK/cred/s3" ] || echo "set E2E_S3_ENDPOINT, E2E_S3_BUCKET, E2E_S3_ACCESS_KEY_ID and E2E_S3_SECRET_ACCESS_KEY to run it" ;;
    kind)
      if [ "$E2E_KIND" != 1 ]; then echo "set E2E_KIND=1 to run it"
      elif [ -n "$PLAIN_HTTP" ]; then echo "a cluster cannot reach a registry on localhost"
      else
        command -v kind >/dev/null 2>&1 || echo "kind is not installed"
        command -v kubectl >/dev/null 2>&1 || echo "kubectl is not installed"
      fi ;;
    docker)
      if ! command -v docker >/dev/null 2>&1; then echo "docker is not installed"
      elif ! docker info >/dev/null 2>&1; then echo "the docker daemon is not reachable"; fi ;;
    buildx) docker buildx version >/dev/null 2>&1 || echo "docker buildx is not installed" ;;
    podman)
      if ! command -v podman >/dev/null 2>&1; then echo "podman is not installed"
      elif ! podman info >/dev/null 2>&1; then echo "podman does not run (macOS: podman machine start)"; fi ;;
    *) command -v "$1" >/dev/null 2>&1 || echo "$1 is not installed" ;;
  esac
}

record() { # result ms title reason log
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$SECTION" "$CHECK" "$1" "$2" "$3" "$4" "$5" >> "$RECORDS"
}

seconds() { awk -v ms="$1" 'BEGIN { printf "%.1fs", ms / 1000 }'; }

# check ID NEEDS TITLE FUNCTION [ARGUMENT...]   (NEEDS: comma-separated, - for none)
# CHECK_TIMEOUT overrides the time limit for one check.
check() {
  local id="$1" needs="$2" title="$3" need problem raw log pid rc start ms reason limit
  shift 3
  if [ "$PLAN" = 1 ]; then
    needs="$(printf '%s' "$needs" | tr ',' '\n' | grep -v '^[-+]' | tr '\n' ' ')"
    printf '  %-5s %s%s\n' "$id" "$title" "${needs:+  [${needs% }]}"
    return 0
  fi
  CHECK="$id"
  for need in $(printf '%s' "$needs" | tr ',' ' '); do
    problem="$(need_problem "$need" | head -n 1)"
    if [ -n "$problem" ]; then
      record SKIP "" "$title" "$problem" ""
      printf 'SKIP  %-5s %8s  %s: %s\n' "$id" "" "$title" "$problem"
      return 0
    fi
  done
  limit="${CHECK_TIMEOUT:-$E2E_TIMEOUT}"
  raw="$WORK/raw"
  log="$SECTION-$id.log"
  rm -rf "$CK" "$WORK/timeout"
  mkdir -p "$CK"
  start="$(h now)"
  # With job control on, each job gets a process group, so that a timeout reaches every child.
  set -m
  ( set +m; "$@" ) > "$raw" 2>&1 &
  pid=$!
  CHECK_PID="$pid"
  ( set +m; sleep "$limit"; : > "$WORK/timeout"; kill -TERM -- "-$pid"; sleep 5; kill -KILL -- "-$pid" ) >/dev/null 2>&1 &
  WATCHDOG=$!
  set +m
  wait "$pid" 2>/dev/null
  rc=$?
  CHECK_PID=""
  kill -KILL -- "-$WATCHDOG" 2>/dev/null
  wait "$WATCHDOG" 2>/dev/null
  WATCHDOG=""
  ms=$(( $(h now) - start ))
  scrub < "$raw" > "$LOGS/$log"
  rm -f "$raw"
  reason=""
  if [ -f "$WORK/timeout" ]; then
    rc=1
    reason="timed out after $limit s"
    printf 'failed: %s\n' "$reason" >> "$LOGS/$log"
  fi
  case "$rc" in
    0) record PASS "$ms" "$title" "" "$log"
       printf 'PASS  %-5s %8s  %s\n' "$id" "$(seconds "$ms")" "$title" ;;
    77) reason="$(sed -n 's/^skipped: //p' "$LOGS/$log" | tail -n 1 | tr '\t' ' ')"
       record SKIP "$ms" "$title" "$reason" "$log"
       printf 'SKIP  %-5s %8s  %s: %s\n' "$id" "$(seconds "$ms")" "$title" "$reason" ;;
    *) [ -n "$reason" ] || reason="$(sed -n 's/^failed: //p' "$LOGS/$log" | tail -n 1 | tr '\t' ' ')"
       [ -n "$reason" ] || reason="exit code $rc"
       record FAIL "$ms" "$title" "$reason" "$log"
       printf 'FAIL  %-5s %8s  %s\n' "$id" "$(seconds "$ms")" "$title"
       tail -n 12 "$LOGS/$log" | cut -c 1-300 | sed 's/^/      | /' ;;
  esac
  if [ "$rc" = 0 ]; then sed -n 's/^NOTE: /      /p' "$LOGS/$log" | cut -c 1-300; fi
  [ "$rc" = 0 ]
}

# Checks that a command ends with an exit code (`!0`: any but 0), and logs it with its output.
expect_rc() { # code command...
  local want="$1" rc
  shift
  printf '$ %s\n' "$*"
  "$@"
  rc=$?
  case "$want" in
    '!0') [ "$rc" != 0 ] || fail "exit code 0, although it had to fail: $*" ;;
    *) [ "$rc" = "$want" ] || fail "exit code $rc instead of $want: $*" ;;
  esac
}
ok() { expect_rc 0 "$@"; }

same() { # what actual expected
  printf '%s: %s\n' "$1" "$2"
  [ "$2" = "$3" ] || fail "$1 is '$2', not '$3'"
}

# --- secrets -----------------------------------------------------------------------------------------------

secret() { printf '%s\n' "$1" >> "$WORK/secrets"; }

# Removes known secrets, credentials in headers and presigned query strings from tool output.
scrub() {
  LC_ALL=C awk -v file="$WORK/secrets" '
    BEGIN { while ((getline s < file) > 0) if (length(s) >= 6) known[++n] = s }
    {
      line = $0
      gsub(/\r/, "", line)
      for (k = 1; k <= n; k++) {
        out = ""
        while ((i = index(line, known[k])) > 0) {
          out = out substr(line, 1, i - 1) "<redacted>"
          line = substr(line, i + length(known[k]))
        }
        line = out line
      }
      gsub(/\?[^ \t"<>\\]*[Xx]-[Aa]mz-[^ \t"<>\\]*/, "?<redacted>", line)
      gsub(/([Bb]asic|[Bb]earer) [A-Za-z0-9+\/=:._-][A-Za-z0-9+\/=:._-][A-Za-z0-9+\/=:._-][A-Za-z0-9+\/=:._-][A-Za-z0-9+\/=:._-][A-Za-z0-9+\/=:._-][A-Za-z0-9+\/=:._-][A-Za-z0-9+\/=:._-]+/, "<redacted>", line)
      gsub(/sreg_session=[A-Za-z0-9._-]+/, "sreg_session=<redacted>", line)
      print line
    }'
}

# --- credentials ----------------------------------------------------------------------------------------------

# Stores a token under a role: for sreg and the helper (.token), the clients (.user, .secret) and
# curl (.curlrc, which keeps it out of the process list).
store_token() { # role token
  local basic
  printf '%s' "$2" > "$WORK/cred/$1.token"
  printf '%s' "${2%%:*}" > "$WORK/cred/$1.user"
  printf '%s' "${2#*:}" > "$WORK/cred/$1.secret"
  printf 'user = "%s"\n' "$(printf '%s' "$2" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')" > "$WORK/cred/$1.curlrc"
  basic="$(printf '%s' "$2" | base64 | tr -d '\n')"
  secret "$2"
  secret "${2#*:}"
  secret "$basic"
}
token_file() { printf '%s' "$WORK/cred/$1.token"; }

# A Docker-style config with the login of a role. An entry in the file also keeps `docker login`
# from choosing the credential helper of the system (the macOS keychain).
docker_config() { # role directory
  mkdir -p "$2"
  printf '{"auths":{"%s":{"auth":"%s"}}}\n' "$HOST" "$(base64 < "$WORK/cred/$1.token" | tr -d '\n')" > "$2/config.json"
}

# --- HTTP -------------------------------------------------------------------------------------------------------

# http ROLE METHOD PATH-OR-URL [CURL OPTION...]: sets STATUS; $CK/h has the headers, $CK/b the
# body. ROLE - sends no credentials.
http() {
  local role="$1" method="$2" url="$3"
  shift 3
  case "$url" in /*) url="$E2E_URL$url" ;; esac
  : > "$CK/b"
  if [ "$method" = HEAD ]; then set -- -I "$@"; else set -- -X "$method" "$@"; fi
  if [ "$role" != - ]; then set -- -K "$WORK/cred/$role.curlrc" "$@"; fi
  STATUS="$(curl -sS --globoff --connect-timeout 20 --max-time 280 -D "$CK/h" -o "$CK/b" -w '%{http_code}' "$@" "$url")" ||
    { printf '> %s %s\n' "$method" "$url"; fail "curl could not finish $method $url"; }
  tr -d '\r' < "$CK/h" > "$CK/h2" && mv "$CK/h2" "$CK/h"
  printf '> %s %s (%s): %s\n' "$method" "$url" "$role" "$STATUS"
}
api() { # role method path [json]
  if [ -n "${4:-}" ]; then
    printf '%s' "$4" > "$CK/request"
    http "$1" "$2" "$3" -H 'Content-Type: application/json' --data-binary "@$CK/request"
  else
    http "$1" "$2" "$3"
  fi
}
# Repeats a change while the registry answers 429 (about one write per second to a repository).
api_patient() {
  local i=0 wait
  while :; do
    api "$@"
    [ "$STATUS" = 429 ] && [ "$i" -lt 40 ] || return 0
    i=$((i + 1))
    wait="$(header retry-after)"
    case "$wait" in ''|*[!0-9]*) wait=2 ;; esac
    sleep "$wait"
  done
}
header() { awk -v name="$1" 'BEGIN { name = tolower(name) ":" } tolower($1) == name { sub(/^[^:]*:[ \t]*/, ""); value = $0 } END { print value }' "$CK/h"; }
status() { # expected
  [ "$STATUS" = "$1" ] && return 0
  sed 's/?.*/?<redacted>/' "$CK/h"
  head -c 1500 "$CK/b"
  echo
  fail "status $STATUS instead of $1"
}
json() { h get "$CK/b" "$1"; }
encode() { printf '%s' "$1" | sed 's#/#%2F#g'; }
package() { printf '/api/v1/packages/oci/%s' "$(encode "$1")"; }

# All steps of a reindex; the last answer stays in $CK/b. Fails with the STATUS of a step.
reindex() { # repo
  local cursor="" steps=0
  while :; do
    steps=$((steps + 1))
    [ "$steps" -lt 100 ] || fail "the reindex does not end"
    api_patient admin POST "$(package "$1")/reindex" "${cursor:+{\"cursor\":\"$cursor\"\}}"
    [ "$STATUS" = 200 ] || return 1
    same damaged "$(json damaged.#)" 0
    cursor="$(json cursor)" || return 0
  done
}

ACCEPT='Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json'

# resolves ROLE REPO REF DIGEST: the reference serves that manifest; `missing` instead of a digest:
# it answers 404 MANIFEST_UNKNOWN.
resolves() {
  http "$1" GET "/v2/$2/manifests/$3" -H "$ACCEPT"
  if [ "$4" = missing ]; then
    status 404
    grep -q MANIFEST_UNKNOWN "$CK/b" || fail "the 404 for $3 has no MANIFEST_UNKNOWN"
  else
    status 200
    same "$2:$3" "$(header docker-content-digest)" "$4"
  fi
}
blob_status() { # role repo digest status
  http "$1" HEAD "/v2/$2/blobs/$3"
  status "$4"
}
pulls() { # role repo ref digest: a complete pull, every blob verified
  h pull --url "$E2E_URL" --token-file "$(token_file "$1")" --repo "$2" --ref "$3" --expect "$4" ||
    fail "$2:$3 cannot be pulled completely"
}

# --- sreg ----------------------------------------------------------------------------------------------------------

SREG="$HERE/.cache/target/release/sreg"
sreg() { # role argument...
  local role="$1"
  shift
  REGISTRY_URL="$E2E_URL" REGISTRY_TOKEN="$(cat "$WORK/cred/$role.token")" SREG_NO_BROWSER=1 \
    DOCKER_CONFIG="$WORK/empty" "$SREG" "$@"
}
# Publishes a layout of the harness and stores the digest under KEY.
publish() { # role key layout target [option...]
  local role="$1" key="$2" layout="$3" target="$4"
  shift 4
  ok sreg "$role" oci publish "$layout" "$target" "$@"
  [ "$key" = - ] || put "$key" "$(h layout digest "$layout")"
}
synthetic() { # layout-name helper-option...
  local name="$1"
  shift
  rm -rf "$WORK/fix/$name"
  h image --out "$WORK/fix/$name" "$@" >/dev/null || fail "could not generate the image $name"
}

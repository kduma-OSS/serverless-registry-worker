# 7. Concurrency against real R2, which takes about one write per second to an object.
# shellcheck shell=bash disable=SC2329,SC2034

section_concurrency() {
  check 7.01 npx,node "Follow the Worker's log (E2E_TAIL_WORKER)" conc_tail
  CHECK_TIMEOUT=900
  check 7.02 - "$E2E_PARALLEL parallel publishes into one repository all succeed" conc_publish
  check 7.03 +conc.1 "Parallel moves of one tag end in one consistent result" conc_tags
  check 7.04 +conc.1 "Publishes while gc runs stay complete" conc_gc
  CHECK_TIMEOUT=""
  check 7.05 +tail.pid "R2 errors in the Worker's log" conc_errors
}

# Needs a wrangler that is signed in to the account of the deployment.
conc_tail() {
  [ -n "$E2E_TAIL_WORKER" ] || skip "set E2E_TAIL_WORKER to the name of the Worker to record what R2 answers"
  case "$E2E_TAIL_WORKER" in *[!A-Za-z0-9_-]*) fail "E2E_TAIL_WORKER is not the name of a Worker" ;; esac
  ( cd "$HERE/../../.." && exec npx --no-install wrangler tail "$E2E_TAIL_WORKER" --format json ) > "$WORK/tail.json" 2> "$WORK/tail.err" &
  put tail.pid "$!"
  sleep 15
  if ! kill -0 "$(val tail.pid)" 2>/dev/null; then
    rm -f "$WORK/state/tail.pid"
    tail -n 5 "$WORK/tail.err"
    fail "wrangler tail does not run"
  fi
}

conc_publish() {
  local i pids="" pid failed=0 start
  i=1
  while [ "$i" -le "$E2E_PARALLEL" ]; do
    synthetic "conc-$i" --layer conc/one --layer conc/two --layer "conc/$i" --layer-bytes 32768
    i=$((i + 1))
  done
  start="$(h now)"
  i=1
  while [ "$i" -le "$E2E_PARALLEL" ]; do
    sreg publisher -v oci publish "$WORK/fix/conc-$i" "$P/conc:1.0.$i" > "$CK/publish-$i" 2>&1 &
    pids="$pids $!"
    i=$((i + 1))
  done
  i=1
  for pid in $pids; do
    wait "$pid" || { failed=$((failed + 1)); echo "--- 1.0.$i:"; cat "$CK/publish-$i"; }
    i=$((i + 1))
  done
  note "$E2E_PARALLEL publishes in $(seconds $(( $(h now) - start ))); $(cat "$CK"/publish-* | grep -c 'retrying registry request') request(s) repeated, $(cat "$CK"/publish-* | grep -c '^Starting again') publish(es) started again"
  grep -h 'retrying registry request' "$CK"/publish-* | sed 's/.*retrying/retrying/' | sort | uniq -c | head -n 20
  [ "$failed" = 0 ] || fail "$failed of $E2E_PARALLEL publishes failed"
  i=1
  while [ "$i" -le "$E2E_PARALLEL" ]; do
    pulls reader "$P/conc" "1.0.$i" "$(h layout digest "$WORK/fix/conc-$i")"
    put "conc.$i" "$(h layout digest "$WORK/fix/conc-$i")"
    i=$((i + 1))
  done
  resolves reader "$P/conc" latest "$(val "conc.$E2E_PARALLEL")"
}

move_tags() { # rounds version...
  local rounds="$1" version
  shift
  for version in "$@"; do
    set -- "$@" --target "1.0.$version=$(val "conc.$version")"
    shift
  done
  h move-tags --url "$E2E_URL" --token-file "$(token_file publisher)" --repo "$P/conc" --tag race \
    --rounds "$rounds" "$@" > "$CK/out" || return 1
  sed 's/^/NOTE: /' "$CK/out"
}

conc_tags() {
  [ "$E2E_PARALLEL" -ge 2 ] || skip "E2E_PARALLEL is below 2"
  echo "two at a time"
  move_tags 5 1 2 || fail "two parallel moves have no consistent result"
  # More than the registry can write: some answers may be 429, none anything else.
  local all="" i=1
  while [ "$i" -le "$E2E_PARALLEL" ]; do all="$all $i"; i=$((i + 1)); done
  echo "$E2E_PARALLEL at a time"
  # shellcheck disable=SC2086  # a list of numbers
  move_tags 3 $all || fail "$E2E_PARALLEL parallel moves have no consistent result"
}

conc_gc() {
  local i pid runs=0
  ( while [ ! -f "$CK/stop" ]; do sreg admin oci gc "$P/conc" --json > "$CK/gc" 2>&1 || { cp "$CK/gc" "$CK/gc-failed"; exit 1; }; echo run >> "$CK/runs"; done ) &
  pid=$!
  i=1
  while [ "$i" -le 5 ]; do
    # Each shares two layers with the versions gc is looking at.
    synthetic "race-$i" --layer conc/one --layer conc/two --layer "race/$i" --layer-bytes 32768
    sreg publisher oci publish "$WORK/fix/race-$i" "$P/conc:1.1.$i" || { : > "$CK/stop"; fail "publish 1.1.$i failed"; }
    i=$((i + 1))
  done
  : > "$CK/stop"
  if ! wait "$pid"; then cat "$CK/gc-failed"; fail "gc failed"; fi
  runs="$(wc -l < "$CK/runs" | tr -d ' ')"
  note "5 publishes during $runs run(s) of gc"
  i=1
  while [ "$i" -le 5 ]; do
    pulls reader "$P/conc" "1.1.$i" "$(h layout digest "$WORK/fix/race-$i")"
    i=$((i + 1))
  done
  pulls reader "$P/conc" 1.0.1 "$(val conc.1)"
}

conc_errors() {
  sleep 10
  kill -TERM "$(val tail.pid)" 2>/dev/null
  rm -f "$WORK/state/tail.pid"
  note "$(grep -c '"eventTimestamp"' "$WORK/tail.json") request(s) in the log"
  h r2-errors "$WORK/tail.json" > "$CK/errors"
  if [ -s "$CK/errors" ]; then sed 's/^/NOTE: /' "$CK/errors"
  else note "no R2 error code in it (the Worker repeats a refused write without logging it)"; fi
}

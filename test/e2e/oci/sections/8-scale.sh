# 8. Scale: many tiny versions in one repository, through the API. Off by default.
# shellcheck shell=bash disable=SC2329,SC2034

section_scale() {
  # Commits take at least a second each.
  CHECK_TIMEOUT=$((E2E_SCALE * 6 + 600))
  check 8.01 - "Publish and read with E2E_SCALE versions in one repository" scale_run
  CHECK_TIMEOUT=""
}

scale_run() {
  local rc=0
  [ "$E2E_SCALE" -gt 0 ] || skip "set E2E_SCALE=1000 (up to 10000) to run it"
  h scale --url "$E2E_URL" --token-file "$(token_file publisher)" --repo "$P/scale" --count "$E2E_SCALE" \
    --out "$LOGS/scale.json" > "$CK/table" || rc=1
  sed 's/^/NOTE: /' "$CK/table"
  [ "$rc" = 0 ] || fail "the run stopped before $E2E_SCALE versions; the table has what was measured"
}

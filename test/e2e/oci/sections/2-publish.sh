# 2. Publish with sreg.
# shellcheck shell=bash disable=SC2329,SC2034

section_publish() {
  check 2.01 +fix.single "Publish app:1.0.0 --tag stable with the narrow grant" publish_single
  check 2.02 +pub.single "--dry-run publishes nothing" publish_dry_run
  check 2.03 +pub.single "Another image as an existing version exits with 2" publish_again
  check 2.04 +pub.single "The same version again: 2; with --skip-existing: 0; with --tag: the tag is set" publish_same
  check 2.05 +pub.single "A rebuilt image uploads only its changed blobs" publish_rebuilt
  check 2.06 +fix.multi "Publish a multi-platform image as multi:1.2.3" publish_multi
  check 2.07 +fix.single "edge:edge is a manual tag on an untagged version" publish_edge
  check 2.08 +fix.single "Automatic tag names are refused" publish_reserved
  check 2.09 +fix.single "A publish outside the grant is refused" publish_forbidden
  check 2.10 - "A layer of an image outside the publisher's scope has to be uploaded" publish_scope
  CHECK_TIMEOUT=1800
  check 2.11 +fix.big "Publish the large layer" publish_big
  check 2.12 +fix.bulk "Publish an image of 512 files" publish_bulk
  CHECK_TIMEOUT=""
  check 2.13 +fix.bulk "An image of 513 files is refused" publish_over
  check 2.14 +local.sbom "Copy an image and its SBOM with --from-registry" publish_copy sbom sbom
  check 2.15 +local.legacy "Copy an image with a legacy cosign signature (.sig)" publish_copy legacy legacy
  check 2.16 +local.oci11 "Copy an image with an OCI 1.1 cosign signature" publish_copy oci11 oci11
  check 2.17 +local.bundle "Copy an image with a cosign signature bundle" publish_copy bundle bundle
  check 2.18 +fix.chart "Publish a Helm chart with --chart" publish_chart
}

publish_single() {
  publish narrow pub.single "$WORK/fix/single" "$P/app:1.0.0" --tag stable
  resolves reader "$P/app" 1.0.0 "$(val pub.single)"
  resolves reader "$P/app" stable "$(val pub.single)"
}

publish_dry_run() {
  sreg narrow oci publish "$WORK/fix/rebuilt" "$P/app:1.0.9" --dry-run --json > "$CK/b" || fail "the dry run failed"
  same dryRun "$(json dryRun)" true
  resolves reader "$P/app" 1.0.9 missing
}

publish_again() {
  expect_rc 2 sreg narrow oci publish "$WORK/fix/rebuilt" "$P/app:1.0.0"
  resolves reader "$P/app" 1.0.0 "$(val pub.single)"
}

publish_same() {
  expect_rc 2 sreg narrow oci publish "$WORK/fix/single" "$P/app:1.0.0"
  ok sreg narrow oci publish "$WORK/fix/single" "$P/app:1.0.0" --skip-existing
  ok sreg narrow oci publish "$WORK/fix/single" "$P/app:1.0.0" --tag again
  resolves reader "$P/app" again "$(val pub.single)"
  # With a token that may read, sreg says that the published image is another one.
  sreg publisher oci publish "$WORK/fix/rebuilt" "$P/app:1.0.0" --skip-existing --json > "$CK/b" || fail "--skip-existing failed"
  same digestMismatch "$(json digestMismatch)" true
}

publish_rebuilt() {
  local shared
  h layout common "$WORK/fix/rebuilt" "$WORK/fix/single" | sort > "$CK/shared"
  shared="$(wc -l < "$CK/shared" | tr -d ' ')"
  [ "$shared" -gt 0 ] || fail "the fixtures share nothing"
  sreg narrow oci publish "$WORK/fix/rebuilt" "$P/app:1.1.0" --dry-run --json > "$CK/b" || fail "the dry run failed"
  json present | sed 's/^sha256-/sha256:/' | sort > "$CK/present"
  diff "$CK/shared" "$CK/present" || fail "present is not the $shared blob(s) both images have"
  publish narrow pub.rebuilt "$WORK/fix/rebuilt" "$P/app:1.1.0" 2>&1 | tee "$CK/log"
  has pub.rebuilt || fail "the publish failed"
  grep -q "the registry already has $shared\." "$CK/log" || fail "the publish uploaded a shared blob"
  note "$shared of $(h layout files "$WORK/fix/rebuilt") files were already there"
  pulls reader "$P/app" 1.1.0 "$(val pub.rebuilt)"
}

publish_multi() {
  publish publisher pub.multi "$WORK/fix/multi" "$P/multi:1.2.3"
  pulls reader "$P/multi" 1.2.3 "$(val pub.multi)"
}

publish_edge() {
  sreg publisher oci publish "$WORK/fix/single" "$P/edge:edge" --json > "$CK/b" || fail "the publish failed"
  same version "$(json version)" "untagged-sha256-$(val fix.single | cut -c 8-)"
  resolves reader "$P/edge" edge "$(val fix.single)"
  http reader GET "/v2/$P/edge/tags/list"
  status 200
  same tags "$(json tags | tr '\n' ' ')" "edge "
}

publish_reserved() {
  expect_rc 1 sreg publisher oci publish "$WORK/fix/single" "$P/reserved:latest"
  expect_rc 1 sreg publisher oci publish "$WORK/fix/single" "$P/reserved:1"
  expect_rc 1 sreg publisher oci publish "$WORK/fix/single" "$P/reserved:1.0.0" --tag 1.2
  resolves reader "$P/reserved" 1.0.0 missing
}

publish_forbidden() {
  expect_rc 1 sreg narrow oci publish "$WORK/fix/single" "$P/app:2.0.0"
  expect_rc 1 sreg narrow oci publish "$WORK/fix/single" "$P/other:1.0.0"
  resolves reader "$P/app" 2.0.0 missing
  resolves reader "$P/other" 1.0.0 missing
}

publish_scope() {
  local layer
  # 2.5.0 is outside 1.*; the image for 1.9.0 has one layer in common with it.
  synthetic foreign --layer "$P/foreign" --layer "$P/foreign-only"
  synthetic own --layer "$P/foreign" --layer "$P/own-only"
  publish publisher - "$WORK/fix/foreign" "$P/app:2.5.0"
  layer="$(h layout common "$WORK/fix/own" "$WORK/fix/foreign" | tr ':' '-')"
  same "shared blobs" "$(printf '%s\n' "$layer" | wc -l | tr -d ' ')" 1
  sreg publisher oci publish "$WORK/fix/own" "$P/app:1.9.0" --dry-run --json > "$CK/b" || fail "the dry run failed"
  json present | grep -qx "$layer" || fail "a publisher of every version is not told that the layer is there"
  sreg narrow oci publish "$WORK/fix/own" "$P/app:1.9.0" --dry-run --json > "$CK/b" || fail "the dry run failed"
  if json present | grep -qx "$layer"; then fail "the narrow publisher learns of a layer it cannot see"; fi
  publish narrow pub.own "$WORK/fix/own" "$P/app:1.9.0"
  pulls reader "$P/app" 1.9.0 "$(val pub.own)"
}

publish_big() {
  local start ms
  start="$(h now)"
  publish publisher pub.big "$WORK/fix/big" "$P/big:1.0.0"
  ms=$(( $(h now) - start ))
  note "$(val big.bytes) bytes in $(seconds "$ms"), $(awk -v b="$(val big.bytes)" -v ms="$ms" 'BEGIN { printf "%.1f", b / 1048576 / (ms / 1000) }') MiB/s"
  resolves reader "$P/big" 1.0.0 "$(val pub.big)"
}

publish_bulk() {
  local start
  start="$(h now)"
  ok sreg publisher oci publish "$WORK/fix/bulk" "$P/bulk:1.0.0-dry" --dry-run --json > /dev/null
  note "init alone (dry run): $(seconds $(( $(h now) - start )))"
  start="$(h now)"
  publish publisher pub.bulk "$WORK/fix/bulk" "$P/bulk:1.0.0"
  note "512 files published in $(seconds $(( $(h now) - start )))"
  pulls reader "$P/bulk" 1.0.0 "$(val pub.bulk)"
}

publish_over() {
  expect_rc 1 sreg publisher oci publish "$WORK/fix/bulk-over" "$P/bulk:1.0.1" 2>&1 | tee "$CK/log"
  if grep -q '^failed: ' "$CK/log"; then exit 1; fi
  grep -q 512 "$CK/log" || fail "the message does not name the limit"
}

publish_copy() { # local-repository key
  sreg publisher oci publish --from-registry "$(val registry)/$1:1.0.0" "$P/signed/$1:1.0.0" --json > "$CK/b" ||
    { cat "$CK/b"; fail "the copy failed"; }
  cat "$CK/b"
  [ "$(json referrers.#)" -ge 1 ] || fail "nothing attached to the image was copied"
  same "status of the artifact" "$(json referrers.0.status)" published
  put "pub.$2" "$(json referrers.0.digest)"
  resolves reader "$P/signed/$1" 1.0.0 "$(val fix.single)"
  http reader GET "/v2/$P/signed/$1/referrers/$(val fix.single)"
  status 200
  json manifests | grep -q "$(val "pub.$2")" || fail "the Referrers API does not list $(val "pub.$2")"
  pulls reader "$P/signed/$1" "$(val "pub.$2")" "$(val "pub.$2")"
}

publish_chart() {
  sreg publisher oci publish --chart "$(val fix.chart)" "$P/charts" --json > "$CK/b" || fail "the publish failed"
  same name "$(json name)" "$P/charts/e2e-hello"
  same version "$(json version)" 0.1.0
  http reader HEAD "/v2/$P/charts/e2e-hello/manifests/0.1.0" -H "$ACCEPT"
  status 200
  put pub.chart "$(header docker-content-digest)"
}

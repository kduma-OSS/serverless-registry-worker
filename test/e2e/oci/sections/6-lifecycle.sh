# 6. Delete, garbage collection, prune, reindex and old clients. The images are generated, with
# artifacts attached that look like an SBOM (OCI 1.1) and a legacy cosign signature.
# shellcheck shell=bash disable=SC2329,SC2034

section_lifecycle() {
  check 6.01 - "Deleting a version leaves one that shares its layers complete" life_delete
  check 6.02 - "Deleting an image removes what is attached to it" life_signed
  check 6.03 - "An artifact of a manifest in two versions survives deleting one of them" life_shared
  check 6.04 +life.kept "sreg oci gc --dry-run, then gc; everything still pulls" life_gc
  check 6.05 - "sreg oci prune removes old untagged images only, dry run first" life_prune
  check 6.06 +life.kept "reindex changes neither the pulls nor the Referrers API" life_reindex
  check 6.07 +life.kept "sreg 0.6.1 does not see oci; its oci calls answer 426" life_old_client
  check 6.08 - "Deleting a whole repository; the name can be used again" life_repository
}

referrers() { # repo digest count
  http reader GET "/v2/$1/referrers/$2"
  status 200
  same content-type "$(header content-type)" application/vnd.oci.image.index.v1+json
  same "referrers of $2" "$(json manifests.#)" "$3"
}
publish_with_artifacts() { # layout target attached: the image is the entry named "image"
  sreg publisher oci publish "$1" "$2" --image image --json > "$CK/b" || fail "the publish of $2 failed"
  same "attached artifacts" "$(json referrers.# || echo 0)" "$3"
}

life_delete() {
  synthetic life-a --layer life/one --layer life/two --layer life/a
  synthetic life-b --layer life/one --layer life/two --layer life/b
  publish publisher life.a "$WORK/fix/life-a" "$P/life:1.0.0" --tag moved
  publish publisher life.b "$WORK/fix/life-b" "$P/life:1.1.0"
  ok sreg deleter delete oci "$P/life" 1.0.0 --yes
  resolves reader "$P/life" 1.0.0 missing
  resolves reader "$P/life" "$(val life.a)" missing
  resolves reader "$P/life" moved missing
  pulls reader "$P/life" 1.1.0 "$(val life.b)"
}

life_signed() {
  local digest attached
  synthetic life-signed --layer life/signed --seed "$P/signed" --sbom --signature
  digest="$(h layout digest "$WORK/fix/life-signed")"
  publish_with_artifacts "$WORK/fix/life-signed" "$P/life-signed:1.0.0" 2
  referrers "$P/life-signed" "$digest" 2
  json manifests.0.digest > "$CK/attached"
  json manifests.1.digest >> "$CK/attached"
  resolves reader "$P/life-signed" "$(printf '%s' "$digest" | tr ':' '-').sig" "$(h get "$WORK/fix/life-signed/index.json" manifests.2.digest)"
  while IFS= read -r attached; do pulls reader "$P/life-signed" "$attached" "$attached"; done < "$CK/attached"
  ok sreg deleter delete oci "$P/life-signed" 1.0.0 --yes
  referrers "$P/life-signed" "$digest" 0
  while IFS= read -r attached; do resolves reader "$P/life-signed" "$attached" missing; done < "$CK/attached"
  resolves reader "$P/life-signed" "$(printf '%s' "$digest" | tr ':' '-').sig" missing
}

life_shared() {
  local child
  # The same platform manifest, in an index and alone; the SBOM belongs to it.
  synthetic life-index --layer life/shared --platforms 2
  synthetic life-child --layer life/shared --platforms 2 --child-only --sbom --seed "$P/shared"
  child="$(h layout digest "$WORK/fix/life-child")"
  publish publisher life.index "$WORK/fix/life-index" "$P/life-shared:1.0.0"
  publish_with_artifacts "$WORK/fix/life-child" "$P/life-shared:1.1.0" 1
  referrers "$P/life-shared" "$child" 1
  ok sreg deleter delete oci "$P/life-shared" 1.1.0 --yes
  referrers "$P/life-shared" "$child" 1
  pulls reader "$P/life-shared" "$(json manifests.0.digest)" "$(json manifests.0.digest)"
  pulls reader "$P/life-shared" 1.0.0 "$(val life.index)"
  put life.child "$child"
  put life.kept 1
}

life_gc() {
  local repo
  for repo in life life-shared; do
    sreg admin oci gc "$P/$repo" --dry-run --json > "$CK/b" || fail "the dry run failed"
    note "$repo, dry run: $(json scanned) scanned, $(json candidates) candidate(s), $(json deleted) to delete"
    sreg admin oci gc "$P/$repo" --json > "$CK/b" || fail "gc failed"
    # Nothing is collected in the first 24 hours after its upload.
    note "$repo: $(json scanned) scanned, $(json candidates) candidate(s), $(json deleted) deleted"
  done
  expect_rc 1 sreg deleter oci gc "$P/life"
  pulls reader "$P/life" 1.1.0 "$(val life.b)"
  pulls reader "$P/life-shared" 1.0.0 "$(val life.index)"
  referrers "$P/life-shared" "$(val life.child)" 1
}

life_prune() {
  local repo="$P/life-prune" old new
  synthetic prune-old --layer life/prune-old --seed "$P/old" --signature
  synthetic prune-new --layer life/prune-new --seed "$P/new" --signature
  synthetic prune-named --layer life/prune-named
  old="$(h layout digest "$WORK/fix/prune-old")"
  new="$(h layout digest "$WORK/fix/prune-new")"
  publish_with_artifacts "$WORK/fix/prune-old" "$repo:edge" 1
  publish_with_artifacts "$WORK/fix/prune-new" "$repo:edge" 1
  publish publisher life.named "$WORK/fix/prune-named" "$repo:1.0.0"
  sreg deleter oci prune "$repo" --older-than-days 0 --dry-run --json > "$CK/b" || fail "the dry run failed"
  same "to prune" "$(json deletedVersions)" "untagged-sha256-${old#sha256:}"
  resolves reader "$repo" "$old" "$old"
  sreg deleter oci prune "$repo" --older-than-days 0 --json > "$CK/b" || fail "prune failed"
  same pruned "$(json deletedVersions)" "untagged-sha256-${old#sha256:}"
  resolves reader "$repo" "$old" missing
  referrers "$repo" "$old" 0
  pulls reader "$repo" edge "$new"
  referrers "$repo" "$new" 1
  pulls reader "$repo" 1.0.0 "$(val life.named)"
}

life_reindex() {
  local repo="$P/life-shared" cursor="" steps=0
  referrers "$repo" "$(val life.child)" 1
  cp "$CK/b" "$CK/before"
  while :; do
    steps=$((steps + 1))
    [ "$steps" -lt 100 ] || fail "the reindex does not end"
    api_patient admin POST "$(package "$repo")/reindex" "${cursor:+{\"cursor\":\"$cursor\"\}}"
    status 200
    same damaged "$(json damaged.#)" 0
    cursor="$(json cursor)" || break
  done
  referrers "$repo" "$(val life.child)" 1
  cmp "$CK/b" "$CK/before" || fail "the Referrers API answers something else"
  pulls reader "$repo" 1.0.0 "$(val life.index)"
}

life_old_client() {
  local old='X-Client-Version: 0.6.1'
  http reader GET /api/v1/whoami -H "$old"
  status 200
  same "grants shown to 0.6.1" "$(json grants.#)" 0
  http reader GET /api/v1/packages -H "$old"
  status 200
  same "packages shown to 0.6.1" "$(json packages.#)" 0
  http reader GET "$(package "$P/life")" -H "$old"
  status 426
  same error "$(json error)" client_too_old
  http publisher POST /api/v1/publish/init -H "$old" -H 'Content-Type: application/json' \
    --data "{\"eco\":\"oci\",\"name\":\"$P/life\",\"version\":\"9.0.0\",\"files\":[],\"manifest\":{}}"
  status 426
  # Without the header nothing is left out.
  http reader GET /api/v1/whoami
  same "grants shown without a version" "$(json grants.#)" 1
  http reader GET /api/v1/packages
  [ "$(json packages.#)" -ge 1 ] || fail "the packages are left out without the header, too"
}

life_repository() {
  local repo="$P/life-again" i=0
  synthetic again --layer life/again
  publish publisher life.again "$WORK/fix/again" "$repo:1.0.0"
  ok sreg deleter delete oci "$repo" --all --yes
  resolves reader "$repo" 1.0.0 missing
  # The name is blocked (429) until the objects are gone; few of them go with the request.
  while ! sreg publisher oci publish "$WORK/fix/again" "$repo:1.0.0"; do
    i=$((i + 1))
    [ "$i" -lt 5 ] || fail "the name cannot be used again"
    sleep 5
  done
  pulls reader "$repo" 1.0.0 "$(val life.again)"
}

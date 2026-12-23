# 5. Grants, automatic and manual tags, yank.
# shellcheck shell=bash disable=SC2329,SC2034

section_grants() {
  check 5.01 - "Publish 1.1.0 to 1.10.0 and a prerelease" grants_seed
  check 5.02 +tags.v1100 "latest, 1 and 1.2 are the highest stable versions" grants_automatic
  check 5.03 +tags.v1100 "After 2.0.0 the limited reader keeps its own latest" grants_latest
  check 5.04 +tags.v200 "The limited reader gets 404 for 2.0.0 by version, tag, digest and blob" grants_hidden
  check 5.05 +tags.v1100 "Without a grant nothing is visible" grants_nothing
  check 5.06 +tags.v1100 "sreg oci tag sets and moves a tag" grants_tag
  check 5.07 +tags.v1100 "sreg oci untag removes it for good" grants_untag
  check 5.08 +tags.v1100 "A tag and a version cannot share a name" grants_conflict
  check 5.09 +tags.v1100 "Reserved tag names and foreign digests are refused" grants_refused
  check 5.10 +tags.v200 "Yank hides a version by name and tag, not by digest" grants_yank
  check 5.11 +tags.yanked "Unyank restores the version and its tags" grants_unyank
}

TAGS() { printf '%s/tags' "$P"; }

grants_version() { # version key
  synthetic "tags-$1" --layer tags/base --layer "tags/$1"
  publish publisher "$2" "$WORK/fix/tags-$1" "$(TAGS):$1"
}

grants_seed() {
  grants_version 1.10.0 tags.new
  grants_version 1.2.0 tags.v120
  grants_version 1.2.3 tags.v123
  grants_version 1.1.0 tags.v110
  grants_version 1.11.0-rc.1 tags.rc
  put tags.v1100 "$(val tags.new)"
}

grants_automatic() {
  local tag
  for tag in latest 1 1.10; do resolves reader "$(TAGS)" "$tag" "$(val tags.v1100)"; done
  resolves reader "$(TAGS)" 1.2 "$(val tags.v123)"
  resolves reader "$(TAGS)" 1.11 missing
  resolves reader "$(TAGS)" 2 missing
  resolves reader "$(TAGS)" 1.11.0-rc.1 "$(val tags.rc)"
}

grants_latest() {
  grants_version 2.0.0 tags.two
  resolves reader "$(TAGS)" latest "$(val tags.two)"
  resolves reader "$(TAGS)" 2 "$(val tags.two)"
  resolves limited "$(TAGS)" latest "$(val tags.v1100)"
  resolves limited "$(TAGS)" 1 "$(val tags.v1100)"
  http limited GET "/v2/$(TAGS)/tags/list"
  same "tags of the limited reader" "$(json tags | tr '\n' ' ')" "1 1.1 1.1.0 1.10 1.10.0 1.2 1.2.0 1.2.3 latest "
  put tags.v200 "$(val tags.two)"
}

grants_hidden() {
  local layer
  resolves limited "$(TAGS)" 2.0.0 missing
  resolves limited "$(TAGS)" 2 missing
  resolves limited "$(TAGS)" "$(val tags.v200)" missing
  resolves limited "$(TAGS)" 1.11.0-rc.1 missing
  # The layer only 2.0.0 has; the one it shares with 1.x stays readable.
  h layout common "$WORK/fix/tags-2.0.0" "$WORK/fix/tags-1.1.0" > "$CK/shared"
  same "shared blobs" "$(wc -l < "$CK/shared" | tr -d ' ')" 1
  blob_status limited "$(TAGS)" "$(cat "$CK/shared")" 200
  for layer in $(cd "$WORK/fix/tags-2.0.0/blobs/sha256" && ls); do
    [ "sha256:$layer" != "$(cat "$CK/shared")" ] || continue
    blob_status limited "$(TAGS)" "sha256:$layer" 404
  done
}

grants_nothing() {
  http nogrant GET /v2/_catalog
  status 200
  same repositories "$(json repositories.#)" 0
  http nogrant GET "/v2/$(TAGS)/tags/list"
  status 404
  resolves nogrant "$(TAGS)" latest missing
  resolves nogrant "$(TAGS)" "$(val tags.v1100)" missing
  api nogrant GET "$(package "$(TAGS)")"
  status 404
  # A credential that only publishes cannot read either, and is told so.
  http narrow GET "/v2/$P/app/tags/list"
  status 403
  same code "$(json errors.0.code)" DENIED
}

grants_tag() {
  ok sreg publisher oci tag "$(TAGS)" prod 1.2.0
  resolves reader "$(TAGS)" prod "$(val tags.v120)"
  ok sreg publisher oci tag "$(TAGS)" prod 1.2.3
  resolves reader "$(TAGS)" prod "$(val tags.v123)"
  api reader GET "$(package "$(TAGS)")"
  same "versions tagged prod" "$(json versions | grep -c '"prod"')" 1
}

grants_untag() {
  ok sreg publisher oci tag "$(TAGS)" gone 1.2.0
  ok sreg publisher oci tag "$(TAGS)" gone 1.2.3
  ok sreg publisher oci untag "$(TAGS)" gone
  # It does not fall back to the version it was at before.
  resolves reader "$(TAGS)" gone missing
  grants_version 1.2.4 -
  resolves reader "$(TAGS)" gone missing
  expect_rc 1 sreg publisher oci untag "$(TAGS)" gone
}

put_tag() { # role tag version digest
  api_patient "$1" PUT "$(package "$(TAGS)")/tags/$2" "{\"version\":\"$3\",\"digest\":\"$4\"}"
}

grants_conflict() {
  synthetic tags-named --layer tags/named
  ok sreg publisher oci publish "$WORK/fix/tags-named" "$(TAGS)" --version "main-abc123"
  put_tag publisher main-abc123 1.2.0 "$(val tags.v120)"
  status 409
  same error "$(json error)" tag_conflict
  ok sreg publisher oci tag "$(TAGS)" nightly 1.2.0
  expect_rc '!0' sreg publisher oci publish "$WORK/fix/tags-named" "$(TAGS)" --version nightly
  resolves reader "$(TAGS)" nightly "$(val tags.v120)"
}

grants_refused() {
  local tag
  for tag in latest 1 v1.2 3.0.0; do
    put_tag publisher "$tag" 1.2.0 "$(val tags.v120)"
    status 400
  done
  put_tag publisher other 1.2.0 "$(val tags.v123)"
  status 409
  same error "$(json error)" tag_conflict
  # The narrow publisher has no grant for this repository.
  put_tag narrow other 1.2.0 "$(val tags.v120)"
  status 403
}

grants_yank() {
  local digest
  digest="$(val tags.v200)"
  ok sreg publisher oci tag "$(TAGS)" live 2.0.0
  ok sreg deleter yank oci "$(TAGS)" 2.0.0
  put tags.yanked 1
  resolves reader "$(TAGS)" 2.0.0 missing
  resolves reader "$(TAGS)" 2 missing
  resolves reader "$(TAGS)" live missing
  resolves reader "$(TAGS)" latest "$(val tags.v1100)"
  http reader GET "/v2/$(TAGS)/tags/list"
  if json tags | grep -qxE '2\.0\.0|live|2'; then fail "tags/list still has the yanked version"; fi
  pulls reader "$(TAGS)" "$digest" "$digest"
}

grants_unyank() {
  local tag
  ok sreg deleter unyank oci "$(TAGS)" 2.0.0
  for tag in 2.0.0 2 live latest; do resolves reader "$(TAGS)" "$tag" "$(val tags.v200)"; done
}

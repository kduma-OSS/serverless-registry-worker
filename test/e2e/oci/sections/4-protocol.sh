# 4. The protocol under /v2/, with curl.
# shellcheck shell=bash disable=SC2329,SC2034,SC2086

section_protocol() {
  check 4.01 - "Publish the images of this section" protocol_seed
  check 4.02 +proto.a "Every 401 has one challenge, and it is Basic" protocol_challenge
  check 4.03 +proto.a "Manifests: GET and HEAD, by tag and by digest" protocol_manifests
  check 4.04 +proto.a "Blobs: HEAD 200, GET 302, storage serves without Authorization" protocol_blob
  check 4.05 +proto.a "Blobs: Range on the storage URL answers 206" protocol_range
  check 4.06 +proto.a "tags/list: pages with Link" protocol_tags
  check 4.07 +proto.a "_catalog: pages, and only what the credential may read" protocol_catalog
  check 4.08 +proto.a "Write methods answer 405 UNSUPPORTED" protocol_writes
  check 4.09 +proto.a "Unknown names answer 404 with their code; a bad n answers 400" protocol_errors
  check 4.10 docker,+proto.a "docker push fails with the reason" protocol_docker_push
  check 4.11 crane,+proto.a "crane push fails and nothing is stored" protocol_crane_push
}

protocol_seed() {
  synthetic proto-a --layer proto/base --layer proto/a --layer-bytes 65536
  synthetic proto-b --layer proto/base --layer proto/b --layer-bytes 65536
  publish publisher proto.a "$WORK/fix/proto-a" "$P/proto:1.0.0" --tag alpha --tag beta
  publish publisher proto.b "$WORK/fix/proto-b" "$P/proto:1.1.0"
  publish publisher - "$WORK/fix/proto-a" "$P/proto-two:1.0.0"
}

# Also called for every answer under /v2/ that the section looks at.
no_store() { same cache-control "$(header cache-control)" "private, no-store"; }

challenge() { # method path [curl option...]
  local method="$1" path="$2"
  shift 2
  http - "$method" "$path" "$@"
  status 401
  same "challenges" "$(grep -ci '^www-authenticate:' "$CK/h")" 1
  case "$(header www-authenticate)" in Basic\ realm=*) ;; *) fail "the challenge is '$(header www-authenticate)'" ;; esac
  if grep -i '^www-authenticate:' "$CK/h" | grep -qi bearer; then fail "the challenge offers Bearer"; fi
  no_store
}

protocol_challenge() {
  local digest path
  digest="$(val proto.a)"
  for path in /v2/ "/v2/$P/proto/manifests/1.0.0" "/v2/$P/proto/manifests/$digest" "/v2/$P/proto/blobs/$digest" \
    "/v2/$P/proto/tags/list" "/v2/$P/proto/referrers/$digest" /v2/_catalog; do
    challenge GET "$path"
  done
  challenge HEAD "/v2/$P/proto/manifests/1.0.0"
  # A wrong password, and a project that does not exist.
  challenge GET /v2/ -u "$P-reader:wrong-password"
  challenge GET /v2/ -u "$P-nobody:wrong-password"
}

protocol_manifests() {
  local ref method digest size
  digest="$(val proto.a)"
  size="$(wc -c < "$WORK/fix/proto-a/blobs/sha256/${digest#sha256:}" | tr -d ' ')"
  for ref in 1.0.0 alpha "$digest"; do
    for method in GET HEAD; do
      http reader "$method" "/v2/$P/proto/manifests/$ref" -H "$ACCEPT"
      status 200
      same docker-content-digest "$(header docker-content-digest)" "$digest"
      same content-type "$(header content-type)" application/vnd.oci.image.manifest.v1+json
      # An edge may leave the length out of a compressed or chunked answer; clients cope.
      [ -z "$(header content-length)" ] || same content-length "$(header content-length)" "$size"
      no_store
      [ "$method" = HEAD ] || same "digest of the body" "$(h hash "$CK/b")" "$digest"
    done
  done
  # Whatever Accept says, the stored bytes are served.
  http reader GET "/v2/$P/proto/manifests/1.0.0" -H 'Accept: application/vnd.docker.distribution.manifest.v2+json'
  status 200
  same content-type "$(header content-type)" application/vnd.oci.image.manifest.v1+json
}

# Sets LAYER, SIZE and LOCATION (never printed) of the largest layer of the image.
redirect() {
  LAYER="$(h layout largest-layer "$WORK/fix/proto-a")"
  SIZE="${LAYER#* }"
  LAYER="${LAYER% *}"
  http reader GET "/v2/$P/proto/blobs/$LAYER"
  status 302
  no_store
  LOCATION="$(header location)"
  case "$LOCATION" in https://*|http://localhost*|http://127.0.0.1*) ;; *) fail "the Location is not a storage URL" ;; esac
}

protocol_blob() {
  redirect
  same "size of the body" "$(wc -c < "$CK/b" | tr -d ' ')" 0
  http - GET "$LOCATION"
  status 200
  same "digest of the blob" "$(h hash "$CK/b")" "$LAYER"
  http reader HEAD "/v2/$P/proto/blobs/$LAYER"
  status 200
  same content-length "$(header content-length)" "$SIZE"
  same docker-content-digest "$(header docker-content-digest)" "$LAYER"
  no_store
}

protocol_range() {
  redirect
  http - GET "$LOCATION" -H 'Range: bytes=100-1123'
  status 206
  dd if="$WORK/fix/proto-a/blobs/sha256/${LAYER#sha256:}" of="$CK/part" bs=1 skip=100 count=1024 2>/dev/null
  cmp "$CK/b" "$CK/part" || fail "the range has other bytes"
  same content-range "$(header content-range)" "bytes 100-1123/$SIZE"
}

# Follows Link from a path and collects the items under KEY in $CK/all.
pages() { # path key page-size
  local path="$1" n=0
  : > "$CK/all"
  while [ -n "$path" ]; do
    n=$((n + 1))
    [ "$n" -lt 500 ] || fail "the pages do not end"
    http reader GET "$path"
    status 200
    no_store
    [ "$(json "$2.#")" -le "$3" ] || fail "a page has more than $3 entries"
    json "$2" >> "$CK/all"
    path="$(header link | sed -n 's/^<\([^>]*\)>; *rel="next"$/\1/p')"
    case "$path" in "$E2E_URL"/*) path="${path#"$E2E_URL"}" ;; esac
  done
  PAGES="$n"
}

protocol_tags() {
  local expected="1 1.0 1.0.0 1.1 1.1.0 alpha beta latest "
  http reader GET "/v2/$P/proto/tags/list"
  status 200
  same name "$(json name)" "$P/proto"
  same tags "$(json tags | tr '\n' ' ')" "$expected"
  pages "/v2/$P/proto/tags/list?n=3" tags 3
  same "tags of all pages" "$(tr '\n' ' ' < "$CK/all")" "$expected"
  same pages "$PAGES" 3
  http reader GET "/v2/$P/proto/tags/list?last=1.1.0"
  same "tags after 1.1.0" "$(json tags | tr '\n' ' ')" "alpha beta latest "
}

protocol_catalog() {
  pages "/v2/_catalog?n=2" repositories 2
  if grep -v "^$P/" "$CK/all"; then fail "the reader sees repositories of others"; fi
  grep -qx "$P/proto" "$CK/all" || fail "$P/proto is missing"
  grep -qx "$P/proto-two" "$CK/all" || fail "$P/proto-two is missing"
  http nogrant GET /v2/_catalog
  status 200
  same "repositories without a grant" "$(json repositories.#)" 0
}

protocol_writes() {
  local call method path
  for call in "POST blobs/uploads/" "PUT manifests/9.9.9" "PATCH blobs/uploads/x" "DELETE manifests/1.0.0"; do
    method="${call%% *}"
    path="/v2/$P/proto/${call#* }"
    # Not even an admin can write here.
    for role in reader admin; do
      http "$role" "$method" "$path"
      status 405
      same code "$(json errors.0.code)" UNSUPPORTED
      no_store
    done
  done
  resolves reader "$P/proto" 1.0.0 "$(val proto.a)"
}

protocol_errors() {
  local zero="sha256:0000000000000000000000000000000000000000000000000000000000000000"
  resolves reader "$P/proto" nothing missing
  resolves reader "$P/nothing" 1.0.0 missing
  http reader GET "/v2/$P/proto/blobs/$zero"
  status 404
  same code "$(json errors.0.code)" BLOB_UNKNOWN
  http reader GET "/v2/$P/nothing/tags/list"
  status 404
  same code "$(json errors.0.code)" NAME_UNKNOWN
  http reader GET "/v2/$P/proto/referrers/$zero"
  status 200
  same "referrers of nothing" "$(json manifests.#)" 0
  http reader GET "/v2/$P/proto/tags/list?n=x"
  status 400
  same code "$(json errors.0.code)" PAGINATION_NUMBER_INVALID
}

protocol_docker_push() {
  local ref="$HOST/$P/proto:9.9.9"
  docker_config publisher "$CK/docker"
  printf 'FROM scratch\nLABEL e2e=%s\n' "$P" > "$CK/Dockerfile"
  put docker.used 1
  DOCKER_HOST="$DOCKER_ENDPOINT" ok docker build -q -t "$ref" -f "$CK/Dockerfile" "$CK/docker"
  DOCKER_HOST="$DOCKER_ENDPOINT" docker --config "$CK/docker" push "$ref" > "$CK/log" 2>&1 && fail "docker push succeeded"
  cat "$CK/log"
  resolves reader "$P/proto" 9.9.9 missing
  grep -qiE 'does not accept pushes|unsupported|405' "$CK/log" || fail "the message does not say why"
}

protocol_crane_push() {
  docker_config publisher "$CK/crane"
  DOCKER_CONFIG="$CK/crane" crane push "$WORK/fix/proto-a" "$HOST/$P/proto:9.9.9" > "$CK/log" 2>&1 && fail "crane push succeeded"
  cat "$CK/log"
  resolves reader "$P/proto" 9.9.9 missing
}

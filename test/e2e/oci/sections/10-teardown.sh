# 10. Teardown: everything the run created, here and in the registry. Also runs after an interrupt.
# shellcheck shell=bash disable=SC2329,SC2034

section_teardown() {
  check 10.01 - "Remove containers, images, logins and processes from this machine" teardown_local
  if [ "$PLAN" = 1 ] || has created || [ -n "$CLEANUP" ]; then
    if [ "$PLAN" != 1 ] && [ "$E2E_KEEP" = 1 ]; then
      say "E2E_KEEP=1: the repositories $P/... and the credentials $P-... stay; remove them with"
      say "  $HERE/run.sh --cleanup $P"
      return 0
    fi
    CHECK_TIMEOUT=3600
    check 10.02 - "Delete the repositories of the run" teardown_repositories
    check 10.03 - "Delete the credentials of the run" teardown_credentials
    CHECK_TIMEOUT=""
  fi
}

teardown_local() {
  local image
  export DOCKER_HOST="$DOCKER_ENDPOINT"
  [ -n "$DOCKER_HOST" ] || unset DOCKER_HOST
  if has registry.container; then docker rm -f "$(val registry.container)"; fi
  if has registry.pid; then kill "$(val registry.pid)"; fi
  if has tail.pid; then kill -TERM "$(val tail.pid)"; fi
  if has kind.cluster; then
    KUBECONFIG="$WORK/kubeconfig" kind delete cluster --name "$(val kind.cluster)"
  fi
  if has docker.used; then
    docker --config "$WORK/docker" logout "$HOST"
    for image in $(docker image ls --format '{{.Repository}}:{{.Tag}}' | grep "^$HOST/$P/"); do
      docker image rm -f "$image"
    done
    for image in $(docker image ls --digests --format '{{.Repository}}@{{.Digest}}' | grep "^$HOST/$P/"); do
      docker image rm -f "$image"
    done
  fi
  if has podman.used; then
    podman logout --authfile "$WORK/podman.json" "$HOST"
    for image in $(podman image ls --format '{{.Repository}}@{{.Digest}}' | grep "^$HOST/$P/"); do
      podman image rm -f "$image"
    done
  fi
  if has builder.created; then docker buildx rm "$BUILDER"; fi
  return 0
}

# A check of the restore section that broke off leaves a repository without its state document or
# without anything; the registry lists and deletes it only after a reindex.
teardown_restore() {
  local name
  for name in $RESTORE_REPOS; do
    if has "restore.lost.$name"; then s3 restore "$name"; elif [ -z "$CLEANUP" ]; then continue; fi
    ( reindex "$P/$name" ) || echo "$P/$name was not reindexed"
  done
}

teardown_repositories() {
  local repo left
  [ -f "$WORK/cred/admin.curlrc" ] || fail "there is no admin access; run.sh --cleanup $P tries again"
  teardown_restore
  api admin GET /api/v1/packages
  status 200
  h oci-packages "$CK/b" "$P" > "$CK/repos" || fail "the packages cannot be listed"
  left=0
  while IFS= read -r repo; do
    api_patient admin DELETE "$(package "$repo")"
    case "$STATUS" in 200|404) ;; *) left=$((left + 1)); head -c 500 "$CK/b"; echo ;; esac
  done < "$CK/repos"
  [ "$left" = 0 ] || fail "$left repositories were not deleted; run.sh --cleanup $P tries again"
  note "deleted $(wc -l < "$CK/repos" | tr -d ' ') repositories; the hourly cron removes what is left of their objects"
}

teardown_credentials() {
  local own project
  [ -f "$WORK/cred/admin.curlrc" ] || fail "there is no admin access; run.sh --cleanup $P tries again"
  own="$(cat "$WORK/cred/admin.user")"
  api admin GET /api/v2/credentials
  status 200
  h credentials "$CK/b" "$P" > "$CK/credentials" || fail "the credentials cannot be listed"
  while IFS= read -r project; do
    case "$own" in *"$project") continue ;; esac
    api admin DELETE "/api/v2/credentials/$project"
    [ "$STATUS" = 404 ] || status 200
  done < "$CK/credentials"
  # Its own admin comes last, with the session that created it.
  [ -f "$WORK/cred/session.curlrc" ] || return 0
  while IFS= read -r project; do
    case "$own" in *"$project") api session DELETE "/api/v2/credentials/$project"; status 200 ;; esac
  done < "$CK/credentials"
  note "deleted $(wc -l < "$CK/credentials" | tr -d ' ') credentials"
}

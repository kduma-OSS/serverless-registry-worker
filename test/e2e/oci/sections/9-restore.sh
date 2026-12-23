# 9. Backup, loss and restore of the durable objects, straight in the bucket through its S3 API.
# Every check has a repository of its own, and the helper refuses any key outside of it.
# shellcheck shell=bash disable=SC2329,SC2034

# The repositories below $P/; the helper and the teardown know them, too.
RESTORE_REPOS="restore restore-bad restore-state"

section_restore() {
  check 9.01 s3 "The S3 credentials reach the bucket of the registry" restore_fixture
  check 9.02 s3,+restore.ready "Everything of a repository lost and restored without checksums" restore_full
  check 9.03 s3,+restore.done "After that restore shared layers are uploaded once more, then reused" restore_rebuilt
  check 9.04 s3 "A blob restored with other bytes is not reused" restore_corrupt
  check 9.05 s3 "A lost state document: 503 until reindex; yanks and manual tags are gone" restore_state
  check 9.06 s3,+state.recovered "A collection scan from before the loss is ignored" restore_scan
}

s3() { # action name [option...]
  local action="$1" name="$2"
  shift 2
  h s3 "$action" --config "$WORK/cred/s3" --repo "$P/$name" --dir "$WORK/backup/$name" "$@"
}
# Deletes what is backed up. Until restore_objects has put it back the teardown has to.
lose() { # wipe|drop-state name
  s3 backup "$2" || fail "$2 cannot be backed up"
  put "restore.lost.$2" 1
  s3 "$1" "$2" || fail "$2 cannot be deleted from the bucket"
}
restore_objects() { # name [option...]
  s3 restore "$@" || fail "$1 cannot be restored"
  put "restore.lost.$1" ""
}
# What clients and the panel see of a repository besides the images.
snapshot() { # repo digest file
  http reader GET "/v2/$1/tags/list"
  status 200
  { cat "$CK/b"; echo; } > "$3"
  http reader GET "/v2/$1/referrers/$2"
  status 200
  { cat "$CK/b"; echo; } >> "$3"
  http admin GET "$(package "$1")"
  status 200
  { cat "$CK/b"; echo; } >> "$3"
}
present() { # layout target: the files that a publish would not upload
  sreg publisher oci publish "$1" "$2" --dry-run --json > "$CK/b" || fail "the dry run failed"
  json present > "$CK/present" || : > "$CK/present"
  wc -l < "$CK/present" | tr -d ' '
}

restore_fixture() {
  local repo="$P/restore"
  synthetic restore-a --layer restore/one --layer restore/two --layer restore/a --platforms 2 --sbom --signature --seed "$P/restore"
  synthetic restore-b --layer restore/one --layer restore/two --layer restore/b --platforms 2
  synthetic restore-yanked --layer restore/one --layer restore/yanked --platforms 2
  put restore.a "$(h layout digest "$WORK/fix/restore-a")"
  publish_with_artifacts "$WORK/fix/restore-a" "$repo:1.0.0" 2
  publish publisher restore.b "$WORK/fix/restore-b" "$repo:1.1.0" --tag kept
  publish publisher restore.yanked "$WORK/fix/restore-yanked" "$repo:0.9.0"
  ok sreg deleter yank oci "$repo" 0.9.0
  s3 count restore > "$CK/count" || fail "the bucket cannot be read with these credentials"
  cat "$CK/count"
  grep -qx 'state 1' "$CK/count" || fail "the repository is not in this bucket; are E2E_S3_ENDPOINT and E2E_S3_BUCKET those of the deployment?"
  # Three images and two artifacts.
  grep -qx 'pkg 5' "$CK/count" || fail "the bucket does not have the 5 manifests"
  put restore.ready 1
}

restore_full() {
  local repo="$P/restore" stored
  snapshot "$repo" "$(val restore.a)" "$CK/before"
  note "blobs with a stored SHA-256 before: $(s3 checksums restore)"
  lose wipe restore
  http reader GET "/v2/$repo/manifests/1.1.0" -H "$ACCEPT"
  status 404
  http reader GET "/v2/$repo/manifests/$(val restore.b)" -H "$ACCEPT"
  status 404
  restore_objects restore
  stored="$(s3 checksums restore)" || fail "the blobs cannot be read"
  note "blobs with a stored SHA-256 after the restore: $stored"
  put restore.checksums "${stored%% *}"
  reindex "$repo" || status 200
  if json recovered; then fail "the reindex rebuilt the state document, although it was restored"; fi
  pulls reader "$repo" 1.0.0 "$(val restore.a)"
  pulls reader "$repo" 1.1.0 "$(val restore.b)"
  pulls reader "$repo" kept "$(val restore.b)"
  pulls reader "$repo" latest "$(val restore.b)"
  pulls reader "$repo" "$(val restore.yanked)" "$(val restore.yanked)"
  resolves reader "$repo" 0.9.0 missing
  http reader GET "/v2/$repo/referrers/$(val restore.a)"
  status 200
  json manifests.0.digest > "$CK/attached"
  json manifests.1.digest >> "$CK/attached"
  while IFS= read -r stored; do pulls reader "$repo" "$stored" "$stored"; done < "$CK/attached"
  snapshot "$repo" "$(val restore.a)" "$CK/after"
  diff "$CK/before" "$CK/after" || fail "tags, referrers or versions are not as before"
  put restore.done 1
}

restore_rebuilt() {
  local repo="$P/restore" shared count
  synthetic restore-c --layer restore/one --layer restore/two --layer restore/c --platforms 2
  synthetic restore-d --layer restore/one --layer restore/two --layer restore/d --platforms 2
  shared="$(h layout common "$WORK/fix/restore-c" "$WORK/fix/restore-b" | wc -l | tr -d ' ')"
  [ "$shared" -gt 0 ] || fail "the images share nothing"
  count="$(present "$WORK/fix/restore-c" "$repo:1.2.0")" || fail "$count"
  if [ "$(val restore.checksums)" = 0 ]; then
    same "restored layers reported present" "$count" 0
  else
    note "the bucket reports checksums for restored objects; present: $count of $shared"
  fi
  publish publisher restore.c "$WORK/fix/restore-c" "$repo:1.2.0"
  pulls reader "$repo" 1.2.0 "$(val restore.c)"
  shared="$(h layout common "$WORK/fix/restore-d" "$WORK/fix/restore-c" | wc -l | tr -d ' ')"
  count="$(present "$WORK/fix/restore-d" "$repo:1.3.0")" || fail "$count"
  same "layers present for the second rebuild" "$count" "$shared"
  publish publisher restore.d "$WORK/fix/restore-d" "$repo:1.3.0"
  pulls reader "$repo" 1.3.0 "$(val restore.d)"
  pulls reader "$repo" 1.1.0 "$(val restore.b)"
}

restore_corrupt() {
  local repo="$P/restore-bad" layer
  synthetic bad-a --layer restore/bad --layer restore/bad-a --layer-bytes 5000
  synthetic bad-b --layer restore/bad --layer restore/bad-b --layer-bytes 5000
  layer="$(h layout common "$WORK/fix/bad-a" "$WORK/fix/bad-b")"
  publish publisher bad.a "$WORK/fix/bad-a" "$repo:1.0.0"
  lose wipe restore-bad
  restore_objects restore-bad --corrupt "${layer#sha256:}"
  reindex "$repo" || status 200
  # The sizes are right, and the Worker does not read blobs: only a client can notice.
  blob_status reader "$repo" "$layer" 200
  if h pull --url "$E2E_URL" --token-file "$(token_file reader)" --repo "$repo" --ref 1.0.0 > "$CK/pull" 2>&1; then
    fail "a pull with the corrupted blob passed the digest check"
  fi
  cat "$CK/pull"
  grep -q "$layer: storage answered 200" "$CK/pull" || fail "the pull failed for another reason"
  note "a pull gets the wrong bytes with status 200; the client has to refuse them by the digest"
  present "$WORK/fix/bad-b" "$repo:1.1.0" > "$CK/count" || { cat "$CK/count"; fail "the dry run failed"; }
  if grep -qx "$(printf '%s' "$layer" | tr ':' '-')" "$CK/present"; then
    fail "the corrupted blob is reported present"
  fi
  publish publisher bad.b "$WORK/fix/bad-b" "$repo:1.1.0"
  if h pull --url "$E2E_URL" --token-file "$(token_file reader)" --repo "$repo" --ref 1.1.0; then
    note "the new version pulls while the old one still has the corrupted blob"
  else
    note "until the version with the corrupted blob is deleted, the registry may serve its copy for the new version, too"
  fi
  ok sreg deleter delete oci "$repo" 1.0.0 --yes
  pulls reader "$repo" 1.1.0 "$(val bad.b)"
}

restore_state() {
  local repo="$P/restore-state"
  synthetic state-a --layer restore/state --layer restore/state-a --sbom --signature --seed "$P/state"
  synthetic state-b --layer restore/state --layer restore/state-b
  put state.a "$(h layout digest "$WORK/fix/state-a")"
  publish_with_artifacts "$WORK/fix/state-a" "$repo:1.0.0" 2
  publish publisher state.b "$WORK/fix/state-b" "$repo:1.1.0" --tag kept
  ok sreg deleter yank oci "$repo" 1.0.0
  resolves reader "$repo" 1.0.0 missing
  resolves reader "$repo" kept "$(val state.b)"
  lose drop-state restore-state
  http reader GET "/v2/$repo/manifests/1.1.0" -H "$ACCEPT"
  status 503
  http reader GET "/v2/$repo/tags/list"
  status 503
  blob_status reader "$repo" "$(val state.b)" 503
  http admin GET "$(package "$repo")"
  status 503
  same error "$(json error)" repository_unavailable
  sreg publisher oci publish "$WORK/fix/state-b" "$repo:1.2.0" > "$CK/log" 2>&1 && fail "a publish succeeded"
  cat "$CK/log"
  grep -q reindex "$CK/log" || fail "sreg does not say that a reindex is needed"
  reindex "$repo" || status 200
  same recovered "$(json recovered)" true
  json message || fail "the answer has no warning"
  grep -qi 'yank' "$CK/b" || fail "the warning does not name the yanks"
  note "warning: $(json message)"
  # The document is there again, so the backup must not be put over it.
  put restore.lost.restore-state ""
  put state.recovered 1
  pulls reader "$repo" 1.1.0 "$(val state.b)"
  pulls reader "$repo" 1.0.0 "$(val state.a)"
  resolves reader "$repo" kept missing
  referrers "$repo" "$(val state.a)" 2
  http reader GET "/v2/$repo/tags/list"
  status 200
  same names "$(json tags | tr '\n' ' ')" "1 1.0 1.0.0 1.1 1.1.0 latest "
}

# The recovery has nominated every referrer for collection, and those have no grace period: were
# this scan believed, the artifacts would be deleted at once.
restore_scan() {
  local repo="$P/restore-state"
  s3 stale-scan restore-state || fail "the scan cannot be stored"
  ok sreg admin oci gc "$repo"
  s3 count restore-state | sed -n 's/^gc /scan objects left: /p'
  referrers "$repo" "$(val state.a)" 2
  pulls reader "$repo" 1.0.0 "$(val state.a)"
  pulls reader "$repo" 1.1.0 "$(val state.b)"
  s3 drop-scan restore-state || fail "the scan cannot be deleted"
}

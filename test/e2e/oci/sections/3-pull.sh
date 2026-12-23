# 3. Pull with real clients. Each has the reader's login in a configuration of its own.
# shellcheck shell=bash disable=SC2329,SC2034,SC2086  # ${PLAIN_HTTP:+--flag} is one optional word

section_pull() {
  check 3.00 +fix.single "Publish what the publish section did not" pull_seed

  check 3.10 docker "docker: login; a wrong password is refused" docker_login
  check 3.11 docker,+docker.used,+pub.single "docker: pull by tag and by digest" docker_pull
  check 3.12 docker,+docker.used,+pub.multi "docker: pull a multi-platform image" docker_multi
  check 3.13 docker,+docker.used,+runnable,+pub.single "docker: run the pulled image" docker_run

  check 3.20 podman "podman: login; a wrong password is refused" podman_login
  check 3.21 podman,+podman.used,+pub.single "podman: pull by tag and by digest" podman_pull

  check 3.30 skopeo "skopeo: login; a wrong password is refused" skopeo_login
  check 3.31 skopeo,+skopeo.used,+pub.single "skopeo: inspect" skopeo_inspect
  check 3.32 skopeo,+skopeo.used,+pub.multi "skopeo: copy --all keeps every digest" skopeo_copy

  check 3.40 crane,+pub.multi "crane: digest, ls and a complete pull of the index" crane_pull
  check 3.41 crane,+pub.big "crane: pull the large layer" crane_big

  check 3.50 oras "oras: login; a wrong password is refused" oras_login
  check 3.51 oras,+oras.used,+pub.multi "oras: copy the index to a layout" oras_copy
  check 3.52 oras,+oras.used,+pub.sbom "oras: discover and pull the SBOM" oras_sbom

  check 3.60 helm "helm: login; a wrong password is refused" helm_login
  check 3.61 helm,+helm.used,+pub.chart "helm: pull and show the chart" helm_pull

  check 3.70 cosign,+pub.legacy "cosign: verify a legacy signature; the wrong key fails" cosign_verify legacy
  check 3.71 cosign,+pub.oci11 "cosign: verify an OCI 1.1 signature; the wrong key fails" cosign_verify oci11
  check 3.72 cosign,+pub.bundle "cosign: verify a signature bundle; the wrong key fails" cosign_verify bundle

  CHECK_TIMEOUT=600
  check 3.80 kind,docker "kind: create a cluster" kind_create
  check 3.81 kind,+kind.ready,+runnable,+pub.single "kind: without a pull secret the pod ends in ErrImagePull" kind_refused
  check 3.82 kind,+kind.ready,+runnable,+pub.single "kind: with an imagePullSecret the pod runs" kind_runs
  CHECK_TIMEOUT=""
}

pull_seed() {
  local seeded=0
  if ! has pub.single; then publish narrow pub.single "$WORK/fix/single" "$P/app:1.0.0"; seeded=1; fi
  if ! has pub.multi && has fix.multi; then publish publisher pub.multi "$WORK/fix/multi" "$P/multi:1.2.3"; seeded=1; fi
  if ! has pub.big && has fix.big; then publish publisher pub.big "$WORK/fix/big" "$P/big:1.0.0"; seeded=1; fi
  if ! has pub.chart && has fix.chart; then ( publish_chart ); seeded=1; fi
  local kind
  for kind in sbom legacy oci11 bundle; do
    if ! has "pub.$kind" && has "local.$kind"; then ( publish_copy "$kind" "$kind" ); seeded=1; fi
  done
  [ "$seeded" = 1 ] || skip "everything is there"
}

SINGLE() { printf '%s' "$HOST/$P/app"; }

# login_client CLIENT-COMMAND...: the login of the reader works and a wrong password does not.
# The command reads the password from standard input.
login_client() {
  local user
  user="$(cat "$WORK/cred/reader.user")"
  printf '$ %s --username %s --password-stdin (wrong password)\n' "$*" "$user"
  if printf 'wrong-password' | "$@" --username "$user" --password-stdin; then fail "a wrong password was accepted"; fi
  printf '$ %s --username %s --password-stdin\n' "$*" "$user"
  "$@" --username "$user" --password-stdin < "$WORK/cred/reader.secret" || fail "the login failed"
}

# --- docker --------------------------------------------------------------------------------------------

dockerx() { DOCKER_HOST="$DOCKER_ENDPOINT" docker --config "$WORK/docker" "$@"; }

docker_login() {
  docker_config reader "$WORK/docker"
  put docker.used 1
  note "image store: $(val docker.store || echo unknown)"
  login_client dockerx login "$HOST"
  if grep -q credsStore "$WORK/docker/config.json"; then fail "docker login used a credential store"; fi
}

docker_pull() {
  local ref digest
  ref="$(SINGLE)"
  digest="$(val pub.single)"
  ok dockerx pull "$ref:1.0.0"
  dockerx image inspect --format '{{join .RepoDigests " "}}' "$ref:1.0.0" | tee "$CK/digests"
  grep -q "$ref@$digest" "$CK/digests" || fail "the pulled image does not have the digest $digest"
  ok dockerx image rm -f "$ref:1.0.0"
  ok dockerx pull "$ref@$digest"
}

docker_multi() {
  local ref="$HOST/$P/multi:1.2.3" platform
  for platform in linux/amd64 linux/arm64; do
    ok dockerx pull --platform "$platform" "$ref"
    dockerx image inspect --format '{{join .RepoDigests " "}}' "$ref" | tee "$CK/digests"
    grep -q "$(val pub.multi)" "$CK/digests" || fail "the pulled image does not have the digest of the index"
    ok dockerx image rm -f "$ref"
  done
}

docker_run() {
  same "content of the image" \
    "$(dockerx run --rm "$(SINGLE)@$(val pub.single)" cat /fixture/app.txt)" "$P first build"
}

# --- podman ----------------------------------------------------------------------------------------------

podman_login() {
  put podman.used 1
  login_client podman login --authfile "$WORK/podman.json" ${PLAIN_HTTP:+--tls-verify=false} "$HOST"
}

podman_pull() {
  local ref digest
  ref="$(SINGLE)"
  digest="$(val pub.single)"
  ok podman pull --authfile "$WORK/podman.json" ${PLAIN_HTTP:+--tls-verify=false} "$ref:1.0.0"
  same "digest" "$(podman image inspect --format '{{.Digest}}' "$ref:1.0.0")" "$digest"
  ok podman image rm -f "$ref:1.0.0"
  ok podman pull --authfile "$WORK/podman.json" ${PLAIN_HTTP:+--tls-verify=false} "$ref@$digest"
}

# --- skopeo ------------------------------------------------------------------------------------------------

skopeo_login() {
  login_client skopeo login --authfile "$WORK/skopeo.json" ${PLAIN_HTTP:+--tls-verify=false} "$HOST"
  put skopeo.used 1
}

skopeo_inspect() {
  skopeo inspect --authfile "$WORK/skopeo.json" ${PLAIN_HTTP:+--tls-verify=false} --override-os linux \
    --override-arch "$(val arch || echo amd64)" "docker://$(SINGLE):1.0.0" > "$CK/b" || fail "skopeo inspect failed"
  same Digest "$(json Digest)" "$(val pub.single)"
  json RepoTags | grep -qx 1.0.0 || fail "RepoTags has no 1.0.0"
}

skopeo_copy() {
  ok skopeo copy --all --preserve-digests --src-authfile "$WORK/skopeo.json" ${PLAIN_HTTP:+--src-tls-verify=false} \
    "docker://$HOST/$P/multi:1.2.3" "oci:$CK/layout:multi"
  ok h layout verify "$CK/layout" "$(val pub.multi)"
}

# --- crane ---------------------------------------------------------------------------------------------------

cranex() {
  [ -f "$WORK/crane/config.json" ] || docker_config reader "$WORK/crane"
  DOCKER_CONFIG="$WORK/crane" crane "$@"
}

crane_pull() {
  local ref="$HOST/$P/multi"
  same digest "$(cranex digest "$ref:1.2.3")" "$(val pub.multi)"
  same tags "$(cranex ls "$ref" | sort | tr '\n' ' ')" "1 1.2 1.2.3 latest "
  ok cranex pull --format oci "$ref:1.2.3" "$CK/layout"
  ok h layout verify "$CK/layout" "$(val pub.multi)"
}

crane_big() {
  local start
  start="$(h now)"
  ok cranex pull --format oci "$HOST/$P/big:1.0.0" "$CK/layout"
  note "$(val big.bytes || echo '?') bytes pulled in $(seconds $(( $(h now) - start )))"
  ok h layout verify "$CK/layout" "$(val pub.big)"
}

# --- oras ------------------------------------------------------------------------------------------------------

oras_login() {
  login_client oras login --registry-config "$WORK/oras.json" ${PLAIN_HTTP:+--plain-http} "$HOST"
  put oras.used 1
}

oras_copy() {
  ok oras copy --from-registry-config "$WORK/oras.json" ${PLAIN_HTTP:+--from-plain-http} \
    "$HOST/$P/multi:1.2.3" --to-oci-layout "$CK/layout:multi"
  ok h layout verify "$CK/layout" "$(val pub.multi)"
}

oras_sbom() {
  local ref="$HOST/$P/signed/sbom"
  oras discover --registry-config "$WORK/oras.json" ${PLAIN_HTTP:+--plain-http} --format json "$ref:1.0.0" > "$CK/b" ||
    fail "oras discover failed"
  cat "$CK/b"
  grep -q "$(val pub.sbom)" "$CK/b" || fail "oras discover does not list $(val pub.sbom)"
  ok oras pull --registry-config "$WORK/oras.json" ${PLAIN_HTTP:+--plain-http} -o "$CK/pulled" "$ref@$(val pub.sbom)"
  cmp "$CK/pulled/sbom.json" "$WORK/fix/sbom.json" || fail "the pulled SBOM is another file"
}

# --- helm ----------------------------------------------------------------------------------------------------------

helm_login() {
  login_client helm registry login --registry-config "$WORK/helm.json" ${PLAIN_HTTP:+--plain-http} "$HOST"
  put helm.used 1
}

helm_pull() {
  local ref="oci://$HOST/$P/charts/e2e-hello" source
  source="$(val fix.chart)"
  ok helm show chart --registry-config "$WORK/helm.json" ${PLAIN_HTTP:+--plain-http} "$ref" --version 0.1.0
  ok helm pull --registry-config "$WORK/helm.json" ${PLAIN_HTTP:+--plain-http} "$ref" --version 0.1.0 -d "$CK"
  case "$source" in
    *.tgz) cmp "$CK/e2e-hello-0.1.0.tgz" "$source" || fail "the pulled archive is another file" ;;
  esac
  ok helm template x "$CK/e2e-hello-0.1.0.tgz"
}

# --- cosign ---------------------------------------------------------------------------------------------------------

cosignx() { DOCKER_CONFIG="$WORK/cosign" cosign "$@"; }

cosign_verify() { # kind
  local ref="$HOST/$P/signed/$1:1.0.0" flags="" good="$WORK/fix/keys-good/cosign.pub" wrong="$WORK/fix/keys-wrong/cosign.pub"
  docker_config reader "$WORK/cosign"
  case "$1" in
    # cosign 3 and later look for bundles first; older ones do not know the flag.
    legacy|oci11) flags="--new-bundle-format=false" ;;
  esac
  if [ "$1" = oci11 ]; then
    export COSIGN_EXPERIMENTAL=1
    flags="$flags --experimental-oci11"
  fi
  if ! cosignx verify $flags --key "$good" --insecure-ignore-tlog=true "$ref"; then
    flags="${flags#--new-bundle-format=false}"
    ok cosignx verify $flags --key "$good" --insecure-ignore-tlog=true "$ref"
  fi
  expect_rc '!0' cosignx verify $flags --key "$wrong" --insecure-ignore-tlog=true "$ref"
}

# --- kind --------------------------------------------------------------------------------------------------------------

kube() { KUBECONFIG="$WORK/kubeconfig" kubectl --request-timeout=60s "$@"; }

kind_create() {
  put kind.cluster "$P"
  KUBECONFIG="$WORK/kubeconfig" ok kind create cluster --name "$P" --wait 180s
  docker_config reader "$WORK/kube-docker"
  # From a file, so that the password is in no process list.
  ok kube create secret generic registry-pull --type=kubernetes.io/dockerconfigjson \
    "--from-file=.dockerconfigjson=$WORK/kube-docker/config.json"
  local i=0
  while ! kube get serviceaccount default >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -lt 30 ] || fail "the cluster has no default service account"
    sleep 2
  done
  put kind.ready 1
}

kind_refused() {
  local i=0 reason=""
  ok kube run no-secret "--image=$(SINGLE):1.0.0" --image-pull-policy=Always
  while [ "$i" -lt 60 ]; do
    reason="$(kube get pod no-secret -o 'jsonpath={.status.containerStatuses[0].state.waiting.reason}')"
    case "$reason" in ErrImagePull|ImagePullBackOff) break ;; esac
    i=$((i + 1))
    sleep 2
  done
  kube describe pod no-secret | tail -n 12
  case "$reason" in ErrImagePull|ImagePullBackOff) ;; *) fail "the pod is in '$reason'" ;; esac
}

kind_runs() {
  ok kube run with-secret "--image=$(SINGLE):1.0.0" --image-pull-policy=Always \
    '--overrides={"spec":{"imagePullSecrets":[{"name":"registry-pull"}]}}'
  if ! kube wait --for=condition=Ready pod/with-secret --timeout=180s --request-timeout=200s; then
    kube describe pod with-secret | tail -n 20
    fail "the pod is not ready"
  fi
}
